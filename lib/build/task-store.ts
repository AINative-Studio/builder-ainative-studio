/**
 * Build task/backlog persistence (#55) — the company's REAL, stateful work queue
 * with lifecycle stages, surviving reload and re-login, keyed per {owner, company}.
 *
 * WHY: `components/build/screens/Live.tsx` shipped a hardcoded `tonight` array —
 * three display-only strings with no statuses and no lifecycle. Meanwhile the
 * swarm DOES dispatch real `task_id`s (`/api/build/swarm`, nightly-loop) but
 * nothing surfaced them as a managed backlog the founder could see/track. Polsia
 * has a full Tasks manager (status tabs + task cards + VIEW). We didn't. This
 * module backs a first-class Tasks list with our own primitive — a ZeroDB
 * `build_tasks` table — so it's durable and owned, mirroring the `build_chat`
 * store that just landed (see lib/build/chat-store.ts).
 *
 * SCOPE KEY: each task is keyed by {ownerKey}::{companySlug}, exactly like the
 * chat store — the authenticated user's email when signed in, else a stable
 * guest key. So a guest's backlog survives reload; once they log in, the migrate
 * flow re-owns their companies and future tasks key by email.
 *
 * The heavy I/O (ZeroDB) is isolated from the pure logic (stage normalization,
 * filtering, swarm-status → stage mapping, sort/dedup) so the pure core is
 * unit-testable without a network — same split as chat-store.
 */

import { deriveOwnerKey, chatScopeKey } from '@/lib/build/chat-store'
import { getAinativeApiKey } from '@/lib/build/env-keys'
import { estimateStoryPoints, isFibonacciPoint, type FibonacciPoint } from '@/lib/build/story-estimator'

const ZERODB_API = process.env.ZERODB_API_URL || 'https://api.ainative.studio/api'
const PROJECT_ID = process.env.ZERODB_PROJECT_ID || '5dfbc60c-7463-4e21-ac68-9bbe536f9adf'
const TABLE_NAME = 'build_tasks'

/**
 * The six lifecycle stages a task can be in (Toby-specified). These are the
 * filter tabs and the badge on every task card.
 *  - todo:       queued, not started.
 *  - recurring:  scheduled/repeating work — the nightly loop, scheduled media.
 *  - in_progress the swarm/agent is actively working it (dispatched → running).
 *  - completed:  finished successfully.
 *  - rejected:   the founder or a gate declined it.
 *  - failed:     the agent tried and could not complete it.
 */
export const TASK_STAGES = [
  'todo',
  'recurring',
  'in_progress',
  'completed',
  'rejected',
  'failed',
] as const

export type TaskStage = (typeof TASK_STAGES)[number]

/** Where a task originated. Drives the source label on the card. */
export type TaskSource = 'cody' | 'swarm' | 'recurring'

/** Human labels for the stages (UI tabs + badges). */
export const STAGE_LABELS: Record<TaskStage, string> = {
  todo: 'To Do',
  recurring: 'Recurring',
  in_progress: 'In Progress',
  completed: 'Completed',
  rejected: 'Rejected',
  failed: 'Failed',
}

/** A single persisted build task. */
export interface BuildTask {
  /** Stable id (client-generated or platform task_id). */
  id: string
  /** Owner+company scope key this task belongs to. */
  scopeKey: string
  /** Short human title of the work. */
  title: string
  /** Longer detail — what the agent should do / did. Optional. */
  detail?: string
  /** Current lifecycle stage. */
  stage: TaskStage
  /** Where the task came from. */
  source: TaskSource
  /** The REAL platform task id once dispatched to the swarm (if any). */
  taskId?: string | null
  /** Agent output / result text once it runs (shown in VIEW). */
  output?: string
  /**
   * Fibonacci story-point size (#902 · .ainative/RULES.MD §2: 0,1,2,3,5,8).
   * Set via a best-effort LLM estimation call at creation time
   * (lib/build/story-estimator.ts). `null` means unestimated — either an old
   * row created before #902, or the estimation call failed; both degrade
   * gracefully (no sizing shown) rather than blocking task creation.
   */
  storyPoints: number | null
  /** One-line rationale for `storyPoints`, from the same estimation call. `null` alongside `storyPoints: null`. */
  estimateRationale: string | null
  /**
   * The real Gitea issue number opened on the company's own repo before
   * resolveTask() began implementing this task (#905 — "No Code Without An
   * Issue", per .ainative/ISSUE_TRACKING_ENFORCEMENT.md). Null when no issue
   * has been opened yet (not started) or the open attempt failed (best-effort
   * — never blocks resolution, see task-resolver.ts).
   */
  giteaIssueNumber?: number | null
  /**
   * The browsable URL for `giteaIssueNumber` on the company's own Gitea repo.
   * Computed at read time by `GET /api/build/tasks` (`issueWebUrl()`, from the
   * company's `AppEntry.gitRepoUrl` — never persisted on the stored row, since
   * it's derivable and the clone URL can change). `null`/absent when there's
   * no issue number yet, or the company has no `gitRepoUrl` on record.
   */
  giteaIssueUrl?: string | null
  /**
   * The reason the LAST `openIssueForNewTask()` attempt for this task did not
   * result in a real Gitea issue (#2704) — e.g. `'no-git-org'` when the
   * company isn't git-provisioned (or its registry row's `gitOrg` is falsy),
   * or the `createIssue()` failure reason otherwise. `null`/absent once a
   * real `giteaIssueNumber` is set, or for a task that has never had an open
   * attempt yet. Before this field, a company whose tasks all went
   * issue-less (#2234, #2704) was indistinguishable — from the public
   * `/api/build/tasks` response alone — from one simply not git-provisioned
   * yet; this makes the real reason queryable without server-log access.
   */
  giteaIssueError?: string | null
  /**
   * The id of the oversized parent task this task was decomposed FROM (#904,
   * epic #900, depends on #903's `needsSplit`). Set only on a child task
   * created by `lib/build/task-splitter.ts`'s `splitTask()` — `null`/absent
   * for every normal task (chat/swarm/recurring-originated, or a re-split
   * child's own children, which carry their own parent's id, not the
   * original root's). Lets the UI/trace trail a decomposition back to the
   * task it replaced; the parent itself never becomes `completed` without a
   * real reference to these children (see task-splitter.ts).
   */
  parentTaskId?: string | null
  /**
   * The Gitea task branch (`task/{taskId}` or `task/{issueNumber}-{taskId}`,
   * see `taskBranchName` in lib/git/gitea-client.ts) this task's work landed
   * on, once a PR has been opened for it (#1086). Set by
   * `lib/git/task-sync-from-git.ts` as PR webhook events arrive — absent for
   * a task with no linked branch/PR yet. This is the merge key the read path
   * uses to match a Gitea-sourced synthetic row back to a real task row
   * (same branch → same unit of work, never duplicated).
   */
  giteaBranch?: string | null
  /**
   * Whether this row was synthesized FROM a Gitea PR with no matching
   * `task/{taskId}` branch — i.e. work created directly in Gitea, not through
   * this app's own chat/swarm/nightly flows (#1086). `false`/absent for every
   * normal task. A synthetic row's `taskId` is null (there is no platform
   * task_id backing it); its identity is the PR/branch, not a dispatched
   * task.
   */
  giteaSynthetic?: boolean
  /**
   * Whether a `completed` task shipped real work or was merely decomposed
   * into smaller sub-tasks (#904/#925's splitter — see task-splitter.ts —
   * marks an oversized PARENT `completed` the moment it is split, before any
   * child has done anything). #2115 (real companies sampled live: beacon,
   * lumeo, tidemark) found 47/47 sampled `completed` tasks across 3
   * companies were pure decomposition, with zero shipped-code evidence, and
   * `GET /api/build/tasks`'s response had no field distinguishing the two —
   * so a founder (or this loop) reading "Completed: N" had no way to tell
   * real ships from decomposition noise. Computed at read time from the
   * task's own `output` (see `completionKind()` below), never persisted —
   * `null`/absent for a non-`completed` task.
   */
  completionKind?: 'shipped' | 'decomposed' | null
  /**
   * How many times task-resolution-loop.ts's stale-`in_progress` reaper has
   * already requeued this task back to `todo` after finding it orphaned by
   * a killed/crashed resolution run (see `isStaleInProgress`). `null`/absent
   * (treated as 0) for a task that has never been reaped. Bounds the
   * requeue so a row that reliably crashes the resolution process every
   * time (a poison task) eventually lands on a terminal `failed` instead of
   * being requeued forever with no operator signal.
   */
  retryCount?: number | null
  /** ISO timestamp created. */
  createdAt: string
  /** ISO timestamp last updated (stage change, output). */
  updatedAt: string
}

/** Hard cap on how many tasks a single load returns (defends payload size). */
export const MAX_LOAD_TASKS = 200

function getApiKey(): string {
  return getAinativeApiKey()
}

// ---------------------------------------------------------------------------
// PURE LOGIC (no I/O) — unit-testable directly
// ---------------------------------------------------------------------------

/**
 * Resolve the durable scope key for a task list from a session + company slug.
 * Reuses the chat store's owner-key derivation + scope composition so a founder's
 * tasks and chat key identically (same owner, same company). Pure.
 */
export function taskScopeKey(
  session: Parameters<typeof deriveOwnerKey>[0],
  companySlug: string,
): string {
  return chatScopeKey(deriveOwnerKey(session), companySlug)
}

/**
 * Normalize an arbitrary stage-ish value to a valid TaskStage. Accepts common
 * aliases so external callers (and the platform swarm) can use loose vocabulary.
 * Unknown values fall back to 'todo'. Pure.
 */
export function normalizeStage(value: unknown): TaskStage {
  const s = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  if ((TASK_STAGES as readonly string[]).includes(s)) return s as TaskStage
  switch (s) {
    case 'in_progress':
    case 'inprogress':
    case 'running':
    case 'active':
    case 'dispatched':
    case 'queued_run':
      return 'in_progress'
    case 'done':
    case 'complete':
    case 'success':
    case 'succeeded':
      return 'completed'
    case 'error':
    case 'errored':
    case 'cancelled':
    case 'canceled':
      return 'failed'
    case 'declined':
    case 'skipped':
      return 'rejected'
    case 'scheduled':
    case 'repeating':
    case 'nightly':
      return 'recurring'
    case 'backlog':
    case 'queued':
    case 'new':
    case 'pending':
      return 'todo'
    default:
      return 'todo'
  }
}

/**
 * Map a platform swarm/nightly status string to a lifecycle stage. The swarm
 * reports dispatched/queued/running/completed/failed; the nightly loop records
 * 'dispatched'. Pure — so the wiring in the routes is testable.
 */
export function stageFromSwarmStatus(status: unknown): TaskStage {
  const s = String(status || '').trim().toLowerCase()
  if (!s) return 'in_progress'
  if (/(complete|done|success|succeed)/.test(s)) return 'completed'
  if (/(fail|error|cancel)/.test(s)) return 'failed'
  if (/(reject|declin)/.test(s)) return 'rejected'
  // dispatched / queued / running / in_progress → actively being worked
  return 'in_progress'
}

/** Is `value` one of the six real stages? Pure. Used to validate filter input. */
export function isTaskStage(value: unknown): value is TaskStage {
  return (TASK_STAGES as readonly string[]).includes(String(value))
}

/**
 * Does a task sized at `storyPoints` exceed the split threshold? (#903, epic
 * #900, depends on #902.) `.ainative/RULES.MD` §2: "3/5/8: large — split into
 * smaller stories first." Pure derivation from `BuildTask.storyPoints` —
 * deliberately NOT a persisted field on the row. `storyPoints` is already the
 * single source of truth for a task's size; a second stored boolean could
 * drift out of sync with it (a manual row edit, or a future re-estimate,
 * changing storyPoints without remembering to also flip a stored flag), while
 * a pure function derived from it every time it's checked cannot. `null`
 * (unestimated — a pre-#902 row, or a failed/best-effort estimation call)
 * and any value outside the real Fibonacci set both return false — this is
 * detection-only (#903); the actual decomposition is #904, and an oversized
 * flag should never silently appear on data that was never actually sized.
 */
export function needsSplit(storyPoints: number | null): boolean {
  return isFibonacciPoint(storyPoints) && (storyPoints === 3 || storyPoints === 5 || storyPoints === 8)
}

/**
 * Filter a task list by stage. A falsy / 'all' stage returns everything. An
 * unknown stage returns []. Pure.
 */
export function filterByStage(tasks: BuildTask[], stage?: string | null): BuildTask[] {
  const list = Array.isArray(tasks) ? tasks : []
  if (!stage || stage === 'all') return list
  if (!isTaskStage(stage)) return []
  return list.filter((t) => t.stage === stage)
}

/**
 * Count tasks per stage (for the tab badges), always returning a full record so
 * every tab shows a number (0 when empty). Pure.
 */
export function countByStage(tasks: BuildTask[]): Record<TaskStage, number> {
  const counts = Object.fromEntries(TASK_STAGES.map((s) => [s, 0])) as Record<TaskStage, number>
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (isTaskStage(t?.stage)) counts[t.stage] += 1
  }
  return counts
}

/**
 * Matches the exact `output` string `splitTask()` (task-splitter.ts) writes
 * on the oversized parent it decomposes — `Split into N smaller sub-task(s):
 * id, id, ...`. This is the ONLY place a 'completed' task's output takes this
 * shape; every real resolveTask() implementation writes a different kind of
 * output (a summary of what shipped, or a defer reason). Pure.
 */
const DECOMPOSITION_OUTPUT_RE = /^Split into \d+ smaller sub-task\(s\):/

/**
 * Classify a `completed` task as having shipped real work ('shipped') vs.
 * merely having been split into smaller sub-tasks ('decomposed') — #2115's
 * suggested fix, so `GET /api/build/tasks` and the dashboard can stop
 * conflating "completed" with "shipped." `null` for any non-completed task
 * (the distinction is meaningless until a task is actually done). Pure —
 * derives entirely from the task's own stored `stage`/`output`, never a
 * separate source of truth that could drift out of sync with it.
 */
export function completionKind(task: Pick<BuildTask, 'stage' | 'output'>): 'shipped' | 'decomposed' | null {
  if (task?.stage !== 'completed') return null
  return DECOMPOSITION_OUTPUT_RE.test(task.output || '') ? 'decomposed' : 'shipped'
}

/**
 * Count `completed` tasks by `completionKind` (for a dashboard breakdown
 * alongside `countByStage`'s raw per-stage counts). Non-completed tasks are
 * ignored. Pure.
 */
export function countCompletedByKind(tasks: BuildTask[]): { shipped: number; decomposed: number } {
  const out = { shipped: 0, decomposed: 0 }
  for (const t of Array.isArray(tasks) ? tasks : []) {
    const kind = completionKind(t)
    if (kind) out[kind] += 1
  }
  return out
}

/**
 * Among 'completed'-but-'decomposed' parent tasks (see `completionKind`
 * above), find the ones whose children have made zero real progress N+ days
 * after the split — #2238's suggested staleness check. #2238 found a real
 * company (shiphive) whose parent task read `stage: 'completed'` the moment
 * it was split, while both of its real children sat at `todo`, untouched,
 * for 2+ days — nothing in the existing model distinguishes that from a
 * healthy decomposition whose children are about to run. A parent only
 * counts as stale once at least one child is tracked (an untracked/empty
 * split is a different, already-visible bug, not this one) AND none of its
 * children have themselves shipped (`completionKind(child) === 'shipped'`)
 * AND the threshold has elapsed since the parent's own `updatedAt` (the
 * moment `splitTask()` wrote `completed`, since a decomposed parent is never
 * touched again). Pure — derives entirely from the task list's own stage/
 * parentTaskId/timestamps, no new stored field to drift out of sync.
 */
export function staleDecomposedParents(
  tasks: BuildTask[],
  staleDays = 2,
  now: Date = new Date(),
): BuildTask[] {
  const list = Array.isArray(tasks) ? tasks : []
  const thresholdMs = Math.max(0, staleDays) * 24 * 60 * 60 * 1000
  const nowMs = now.getTime()
  const childrenByParent = new Map<string, BuildTask[]>()
  for (const t of list) {
    if (!t?.parentTaskId) continue
    const siblings = childrenByParent.get(t.parentTaskId) || []
    siblings.push(t)
    childrenByParent.set(t.parentTaskId, siblings)
  }
  return list.filter((parent) => {
    if (completionKind(parent) !== 'decomposed') return false
    const decomposedAtMs = Date.parse(parent.updatedAt || parent.createdAt || '')
    if (!Number.isFinite(decomposedAtMs) || nowMs - decomposedAtMs < thresholdMs) return false
    const children = childrenByParent.get(parent.id) || []
    if (children.length === 0) return false
    return !children.some((c) => completionKind(c) === 'shipped')
  })
}

/**
 * Coerce a raw ZeroDB row (or a partial input) into a valid BuildTask, filling
 * defaults and normalizing the stage/source. Returns null when the row has no
 * usable title (so garbage rows are dropped). Pure.
 */
export function coerceTask(raw: any, scopeKey = ''): BuildTask | null {
  const rd = raw?.row_data || raw
  if (!rd) return null
  const title = String(rd.title || '').trim()
  if (!title) return null
  const createdAt = String(rd.created_at || rd.createdAt || new Date().toISOString())
  const source: TaskSource =
    rd.source === 'swarm' || rd.source === 'recurring' ? rd.source : 'cody'
  // #902: old rows (pre-estimation) and a failed estimation call both have no
  // usable story_points — coerce anything that isn't a valid Fibonacci number
  // to null (unestimated) rather than persisting/propagating garbage.
  const rawPoints = rd.story_points ?? rd.storyPoints
  const storyPoints: number | null = isFibonacciPoint(rawPoints) ? (rawPoints as FibonacciPoint) : null
  const rationale = rd.estimate_rationale ?? rd.estimateRationale
  const estimateRationale: string | null =
    storyPoints !== null && rationale ? String(rationale).slice(0, 300) : null
  return {
    id: String(rd.id || rd.task_id || `t_${createdAt}_${title.slice(0, 12)}`),
    scopeKey: String(rd.scope_key || rd.scopeKey || scopeKey),
    title: title.slice(0, 400),
    detail: rd.detail ? String(rd.detail).slice(0, 4000) : undefined,
    stage: normalizeStage(rd.stage),
    source,
    taskId: rd.task_id || rd.taskId || null,
    output: rd.output ? String(rd.output).slice(0, 8000) : undefined,
    storyPoints,
    estimateRationale,
    giteaIssueNumber:
      typeof rd.gitea_issue_number === 'number'
        ? rd.gitea_issue_number
        : typeof rd.giteaIssueNumber === 'number'
          ? rd.giteaIssueNumber
          : null,
    parentTaskId:
      typeof rd.parent_task_id === 'string'
        ? rd.parent_task_id
        : typeof rd.parentTaskId === 'string'
          ? rd.parentTaskId
          : null,
    giteaBranch:
      typeof rd.gitea_branch === 'string'
        ? rd.gitea_branch
        : typeof rd.giteaBranch === 'string'
          ? rd.giteaBranch
          : null,
    giteaSynthetic: Boolean(rd.gitea_synthetic ?? rd.giteaSynthetic),
    giteaIssueError:
      typeof rd.gitea_issue_error === 'string'
        ? rd.gitea_issue_error
        : typeof rd.giteaIssueError === 'string'
          ? rd.giteaIssueError
          : null,
    retryCount:
      typeof rd.retry_count === 'number'
        ? rd.retry_count
        : typeof rd.retryCount === 'number'
          ? rd.retryCount
          : null,
    createdAt,
    updatedAt: String(rd.updated_at || rd.updatedAt || createdAt),
  }
}

/**
 * Build the synthetic "Recurring" task that reflects the REAL nightly autonomous
 * loop for a company (#55 req 5). This is NOT fabricated: it's derived from the
 * enrollment/last-run signal the loop actually records. Returns null when the
 * company is not enrolled (honest — no recurring row appears). Pure so the
 * synthesis is unit-testable without hitting the loop store.
 *
 * @param scopeKey   the {owner, company} scope the task belongs to.
 * @param enrolled   whether the company is enrolled in the nightly loop.
 * @param lastRun    the most recent recorded run (taskId/status/runAt), if any.
 */
export function recurringTaskFromLoop(
  scopeKey: string,
  enrolled: boolean,
  lastRun: { lastTaskId?: string | null; lastStatus?: string; lastRunAt?: string } | null,
): BuildTask | null {
  if (!scopeKey || !enrolled) return null
  const runAt = lastRun?.lastRunAt || ''
  const nowIso = new Date().toISOString()
  const ranBefore = Boolean(runAt)
  const detail = ranBefore
    ? `The nightly autonomous loop last ran ${runAt} (status: ${lastRun?.lastStatus || 'dispatched'}). ` +
      `Each night Cody evaluates the company, picks the highest-leverage task, and dispatches it to the swarm.`
    : `Scheduled: each night Cody evaluates the company, picks the highest-leverage task, and dispatches it to the swarm. First run is scheduled tonight.`
  return {
    id: 'recurring:nightly-loop',
    scopeKey,
    title: 'Nightly autonomous loop',
    detail,
    stage: 'recurring',
    source: 'recurring',
    taskId: lastRun?.lastTaskId || null,
    output: ranBefore ? `Last dispatch: ${lastRun?.lastTaskId || 'n/a'} · ${lastRun?.lastStatus || 'dispatched'}` : undefined,
    // #902: the synthetic recurring-loop row is not an estimable unit of work
    // (it's a standing scheduled process, not a sized task) — unestimated by
    // design, same as any pre-#902 row.
    storyPoints: null,
    estimateRationale: null,
    createdAt: runAt || nowIso,
    updatedAt: runAt || nowIso,
  }
}

/**
 * Merge the synthetic recurring loop task into a persisted list, de-duplicated by
 * id (the synthetic recurring task always uses a stable id, so it never doubles
 * on repeated loads). The recurring task is placed first when present. Pure.
 */
export function withRecurringTask(tasks: BuildTask[], recurring: BuildTask | null): BuildTask[] {
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.id !== 'recurring:nightly-loop')
  return recurring ? [recurring, ...list] : list
}

/**
 * Sort tasks newest-updated first, so the freshest work is on top. Pure &
 * non-mutating.
 */
export function sortTasks(tasks: BuildTask[]): BuildTask[] {
  return [...(Array.isArray(tasks) ? tasks : [])].sort((a, b) =>
    (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''),
  )
}

/**
 * Does a persisted `scope_key` (`{ownerKey}::{companySlug}`, see
 * `chatScopeKey`) belong to `companySlug`? Pure. #1086 — the company-wide
 * read path (`listTasksForCompany`) needs this to recognize every owner's
 * rows for a company, not just the viewing session's own scope key, since
 * `chatScopeKey` joins owner and slug with a literal `::` separator that
 * never appears inside a normalized slug (`repoNameForSlug`/the chat-store's
 * own slug normalization both strip non `[a-z0-9-]` characters). Case/
 * whitespace-insensitive to match `chatScopeKey`'s own slug normalization.
 */
export function scopeKeyBelongsToCompany(scopeKey: string, companySlug: string): boolean {
  const slug = String(companySlug || '').trim().toLowerCase()
  if (!scopeKey || !slug) return false
  return scopeKey.toLowerCase().endsWith(`::${slug}`)
}

/**
 * Merge a persisted task list with Gitea-sourced synthetic rows, de-duplicating
 * by `giteaBranch` so the SAME PR/branch never appears twice (#1086 req 3 — "no
 * duplicate rows for the same unit of work"). When a real (non-synthetic) task
 * and a synthetic row share a `giteaBranch`, the real task wins (it has a
 * platform `taskId` and the founder-facing title/detail the synthetic row
 * can't carry) and the synthetic duplicate is dropped — this is the safety net
 * for the rare race where the webhook's own update-vs-create matching ran
 * before the real task row existed yet. Pure.
 */
export function mergeGiteaTasks(tasks: BuildTask[]): BuildTask[] {
  const list = Array.isArray(tasks) ? tasks : []
  const byBranch = new Map<string, BuildTask>()
  const unbranched: BuildTask[] = []
  for (const t of list) {
    if (!t) continue
    const branch = t.giteaBranch ? String(t.giteaBranch) : ''
    if (!branch) {
      unbranched.push(t)
      continue
    }
    const existing = byBranch.get(branch)
    if (!existing) {
      byBranch.set(branch, t)
      continue
    }
    // Prefer the non-synthetic row; if both/neither are synthetic, prefer
    // whichever was updated most recently (freshest Gitea signal wins).
    const existingSynthetic = Boolean(existing.giteaSynthetic)
    const thisSynthetic = Boolean(t.giteaSynthetic)
    if (existingSynthetic && !thisSynthetic) {
      byBranch.set(branch, t)
    } else if (existingSynthetic === thisSynthetic) {
      const newer = (t.updatedAt || t.createdAt || '') > (existing.updatedAt || existing.createdAt || '')
      if (newer) byBranch.set(branch, t)
    }
  }
  return [...unbranched, ...byBranch.values()]
}

// ---------------------------------------------------------------------------
// ZeroDB I/O — isolated from the pure logic above
// ---------------------------------------------------------------------------

async function zerodbRequest(
  method: string,
  path: string,
  body?: unknown,
  opts: { timeoutMs?: number; retries?: number } = {},
): Promise<any> {
  const url = `${ZERODB_API}${path}`
  const timeoutMs = opts.timeoutMs ?? 12_000
  const retries = opts.retries ?? 0
  let lastErr: unknown = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: { 'X-API-Key': getApiKey(), 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        if (attempt < retries && (res.status === 401 || res.status === 429 || res.status >= 500)) continue
        return null
      }
      return await res.json()
    } catch (e) {
      lastErr = e
    }
  }
  if (lastErr) throw lastErr
  return null
}

/**
 * Create a task for a scope. Best-effort: returns the created BuildTask on
 * success, null on any failure (never throws) so a persistence hiccup can't
 * break the request. The stage/source are normalized before write.
 */
export async function createTask(
  scopeKey: string,
  input: {
    title: string
    detail?: string
    stage?: string
    source?: TaskSource
    taskId?: string | null
    output?: string
    giteaIssueNumber?: number | null
    /** #904 — links a split child task back to the oversized parent it was decomposed from. */
    parentTaskId?: string | null
    /** #1086 — the Gitea task branch backing this row, once known. */
    giteaBranch?: string | null
    /** #1086 — true only for a row synthesized from a Gitea PR with no matching task branch. */
    giteaSynthetic?: boolean
    /**
     * Skip the LLM sizing call (#1086). The Gitea webhook sync creates
     * synthetic rows on every PR event for a repo that may have no AINative
     * API key configured in some test contexts, and a sizing judgment call
     * adds latency to a webhook response path for a case where the row is
     * about process bookkeeping, not real backlog planning. Defaults to
     * false (unchanged behavior for every existing caller).
     */
    skipEstimate?: boolean
  },
): Promise<BuildTask | null> {
  const title = String(input?.title || '').trim()
  if (!scopeKey || !title) return null
  const now = new Date().toISOString()
  const id = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const source: TaskSource =
    input.source === 'swarm' || input.source === 'recurring' ? input.source : 'cody'
  // #902: size every newly-created task via a small, fast best-effort LLM call.
  // estimateStoryPoints() never throws — a missing key, a failed/timed-out call,
  // or an unparseable reply all resolve to null, which we persist as
  // unestimated (identical to a pre-#902 row) rather than ever blocking
  // task creation on an estimation hiccup. #1086: skipped entirely when the
  // caller opts out (synthetic Gitea-sourced rows).
  const estimate = input.skipEstimate ? null : await estimateStoryPoints(title, input.detail)
  const row = {
    id,
    scope_key: scopeKey,
    title: title.slice(0, 400),
    detail: input.detail ? String(input.detail).slice(0, 4000) : '',
    stage: normalizeStage(input.stage),
    source,
    task_id: input.taskId || null,
    output: input.output ? String(input.output).slice(0, 8000) : '',
    story_points: estimate?.storyPoints ?? null,
    estimate_rationale: estimate?.estimateRationale ?? null,
    gitea_issue_number: typeof input.giteaIssueNumber === 'number' ? input.giteaIssueNumber : null,
    parent_task_id: typeof input.parentTaskId === 'string' ? input.parentTaskId : null,
    gitea_branch: typeof input.giteaBranch === 'string' ? input.giteaBranch : null,
    gitea_synthetic: Boolean(input.giteaSynthetic),
    created_at: now,
    updated_at: now,
  }
  try {
    const result = await zerodbRequest(
      'POST',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows`,
      { row_data: row },
    )
    if (!result) return null
    return coerceTask(row, scopeKey)
  } catch (e) {
    console.warn('[task-store] createTask failed:', (e as Error)?.name || e)
    return null
  }
}

/**
 * Hard safety bound on how many PAGES `fetchTaskRowsPaged` below will ever
 * fetch for one filter — 10 * MAX_LOAD_TASKS = 2000 rows, comfortably above
 * the largest real per-company row count confirmed live so far (castlo,
 * ~1616, per #2302) while still keeping a pathological scope_key bounded
 * rather than truly unbounded.
 */
const MAX_TASK_SCAN_PAGES = 10

/**
 * Page through the real `/query` endpoint for `filters`, instead of trusting
 * a single `limit: MAX_LOAD_TASKS` request (#2312 — that endpoint gives no
 * confirmed ordering guarantee, so for any scope_key/regex matching MORE
 * rows than one page, which rows land inside that page is undefined: a
 * company's `listTasksForCompany` result could silently miss its own most
 * recent tasks — confirmed live, vesto's "Fix CTA button handlers and add
 * visitor-tracking beacon" task vanished from the 200-row window entirely).
 *
 * This repo has no confirmed evidence either way for whether the `/query`
 * endpoint honors a `skip` offset the way the plain `/rows` endpoint does
 * (proven in app-registry.ts/loop-enrollment.ts) — this sandbox has no live
 * ZeroDB credentials to test it directly. So this pages defensively: each
 * page after the first is deduped by row id against everything already
 * collected, and paging stops the moment a page adds zero NEW rows. That
 * makes both possible realities safe:
 *   - if `skip` is honored, this genuinely walks every row (up to the
 *     MAX_TASK_SCAN_PAGES safety bound);
 *   - if `skip` is silently ignored, page 2 just re-returns page 1 verbatim,
 *     0 new rows, and this stops after exactly one wasted extra call — the
 *     exact same single-page result callers got before this change, no
 *     regression either way.
 *
 * Only the FIRST page's failure propagates (so an existing caller's
 * fallback-on-throw behavior is unchanged); a later page failing just stops
 * pagination with whatever real rows were already collected, rather than
 * discarding them.
 *
 * #2240/#2241 — `zerodbRequest()` returns `null` (does NOT throw) once a
 * non-ok HTTP response exhausts its retry budget. The first page explicitly
 * throws on that `null` rather than silently reading it as "zero rows", so
 * a transient 500/429 still reaches a caller's own fallback-on-throw path
 * (e.g. listTasksForCompany's single-page rows scan) instead of a real
 * idempotency check like hasOpenTaskForReason() mistaking "query failed" for
 * "no existing task" and filing a duplicate backlog item.
 */
// A single page-0 attempt returning a well-formed, non-null, genuinely EMPTY
// row array is indistinguishable at this point from a real empty backlog —
// but confirmed LIVE (this run) that it is sometimes neither: querying the
// exact same scope_key regex for the exact same real company, seconds apart,
// returned 392, then 200, then 0, then 0 rows across four consecutive calls
// (ridgeline), and 322, then 200, then 0 on a second company (groundwork).
// `zerodbRequest`'s own `retries` option only retries a non-2xx HTTP status
// or a thrown network error — a 200 response whose BODY is transiently wrong
// sails straight through untouched, which is exactly this failure. #2753's
// `failed` flag can't catch it either, since no call here ever throws or
// returns null. Retrying page 0 specifically when it comes back empty fixes
// most of this without slowing down the one case that must stay fast: a
// genuinely new, empty company, where every attempt correctly returns [] and
// the couple of extra round trips are wasted but cheap. No artificial delay
// between attempts — this runs on a live, founder-facing dashboard request
// (and a fire-and-forget webhook sync, see gitea-task-sync-e2e-1086.test.ts),
// so a real page-0 retry gets its spacing for free from the actual network
// round trip rather than from an added sleep that would only cost latency
// a real visitor/webhook caller would feel.
//
// Bumped 2 -> 3 (#2758/#2759/#2762 follow-up): live-reconfirmed this run
// that the underlying per-call transient-empty rate on this `/query`
// endpoint is high enough that even the page-0 retry budget PLUS the
// fallback-scan corroboration below still landed on a false empty for
// finio/fieldwright/lumenware across repeated requests seconds apart (e.g.
// finio flapped 0 -> 0 -> 0 -> 12 -> 0 -> 0 across 6 back-to-back calls).
// One more retry attempt materially lowers the chance every attempt in the
// chain independently lands on the same transient-empty window.
const EMPTY_FIRST_PAGE_RETRY_ATTEMPTS = 3
const EMPTY_FIRST_PAGE_RETRY_DELAY_MS = 0

async function queryTaskPage(filters: Record<string, unknown>, skip: number, isFirstPage: boolean): Promise<any[]> {
  const result: any = isFirstPage
    ? await (async () => {
        const r = await zerodbRequest(
          'POST',
          `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/query`,
          { filters, limit: MAX_LOAD_TASKS, skip },
          { retries: 1 },
        )
        if (r === null) {
          throw new Error('[task-store] fetchTaskRowsPaged /query returned null (request failed)')
        }
        return r
      })()
    : await (async () => {
        try {
          return await zerodbRequest(
            'POST',
            `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/query`,
            { filters, limit: MAX_LOAD_TASKS, skip },
            { retries: 1 },
          )
        } catch {
          return null
        }
      })()
  return Array.isArray(result) ? result : result?.data || result?.rows || []
}

async function fetchTaskRowsPaged(filters: Record<string, unknown>): Promise<any[]> {
  const seen = new Set<string>()
  const all: any[] = []
  for (let page = 0; page < MAX_TASK_SCAN_PAGES; page++) {
    const skip = page * MAX_LOAD_TASKS
    let rows = await queryTaskPage(filters, skip, page === 0)
    if (page === 0) {
      for (let attempt = 0; attempt < EMPTY_FIRST_PAGE_RETRY_ATTEMPTS && rows.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, EMPTY_FIRST_PAGE_RETRY_DELAY_MS))
        rows = await queryTaskPage(filters, skip, true)
      }
    }
    let newCount = 0
    for (const r of rows) {
      const key = String(r?.row_id ?? r?.row_data?.id ?? JSON.stringify(r))
      if (seen.has(key)) continue
      seen.add(key)
      all.push(r)
      newCount++
    }
    if (rows.length === 0 || newCount === 0 || rows.length < MAX_LOAD_TASKS) break
  }
  return all
}

/**
 * List tasks for a scope, newest-updated first, capped at `limit`. Returns [] on
 * empty / failure — an honest empty state for a new company, never fabricated.
 */
export async function listTasks(
  scopeKey: string,
  limit: number = MAX_LOAD_TASKS,
): Promise<BuildTask[]> {
  if (!scopeKey) return []
  const cap = Math.min(Math.max(1, limit), MAX_LOAD_TASKS)
  try {
    const result = await zerodbRequest(
      'POST',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/query`,
      { filters: { scope_key: scopeKey }, limit: cap },
      { retries: 1 },
    )
    const rows: any[] = result?.data || []
    const tasks = rows
      .map((r) => coerceTask(r, scopeKey))
      .filter((t): t is BuildTask => t !== null)
    return sortTasks(tasks).slice(0, cap)
  } catch (e) {
    console.warn('[task-store] listTasks failed:', (e as Error)?.name || e)
    return []
  }
}

/**
 * List EVERY task for a company, across every owner's scope key (#1086 req
 * 4 — Gitea-sourced task state must be visible to any authorized viewer of a
 * company, not gated by which session originally created the task). This
 * only widens the READ path; `createTask`/`updateTask` stay owner-scoped
 * writes (unchanged provenance for the swarm/nightly/resolver/splitter
 * pipelines that already depend on `{owner}::{company}` scope keys).
 *
 * QUERY STRATEGY (#2026 rewrite): this used to fetch the plain rows endpoint
 * capped at a single `limit=1000` page and filter client-side — the ONLY
 * approach the original author trusted, having previously been burned by an
 * unconfirmed server-side filter key silently returning an empty result
 * (`app-registry.ts`'s `resolveAppByZeroVoiceNumber`). That caution was sound
 * at the time, but `build_tasks` has since grown to 280k+ rows (confirmed
 * live), so a single 1000-row page almost never contains a given company's
 * actual rows — `hasOpenTaskForReason()`'s idempotency check in
 * obedience-backfill.ts/completeness-backfill.ts silently saw an empty list
 * on most calls and re-filed duplicate backlog tasks for the same company
 * across repeated --apply runs (confirmed live: "axiom" ended up with 2
 * identical "Fix generation compliance gap" rows after two runs).
 *
 * Now uses the real `/query` endpoint's MongoDB-style `$regex` operator on
 * `scope_key` (confirmed working live: a direct `{"scope_key": {"$regex":
 * "::<slug>$"}}` filter against this exact table returns the correct,
 * complete row set with its own accurate `total`/`has_more`), matching the
 * same `/query` convention `updateTask()` below already uses for an exact
 * scope-key match. Falls back to the old full-scan-first-page behavior (same
 * honest-empty-on-failure posture as before) if the query call itself
 * throws or returns a non-ok response, so a real outage still fails safe
 * rather than crashing a caller — it just can't claim the behavior above was
 * confirmed in that fallback path.
 *
 * Returns [] on empty / failure — an honest empty state, never fabricated.
 *
 * #2240 follow-up: `zerodbRequest()` returns `null` (it does not throw) once
 * a non-ok HTTP response (e.g. a transient 500/429) exhausts its retry
 * budget. That `null` used to fall straight through to "zero rows" here —
 * identical to a genuinely empty result — which skipped the fallback scan
 * below entirely, even though the fallback exists for exactly this case.
 * `hasOpenTaskForReason()`'s idempotency check in completeness-backfill.ts/
 * obedience-backfill.ts calls this function immediately before filing a
 * backlog task, so a transient query failure read as "no existing task" is
 * a real, confirmed mechanism for the duplicate "Fix generation completeness
 * gap" tasks #2240 found on company "luminary" — not the only possible one,
 * but a provable one. Now treated the same as a thrown network error: falls
 * through to the single-page scan instead of silently reporting zero.
 */
export async function listTasksForCompany(companySlug: string): Promise<BuildTask[]> {
  return (await listTasksForCompanyWithStatus(companySlug)).tasks
}

/**
 * Same query/fallback strategy as `listTasksForCompany`, but reports whether
 * BOTH attempts genuinely failed instead of collapsing that into the same
 * `[]` a real empty backlog returns. `listTasksForCompany`'s "honest empty
 * state, never fabricated" doc comment above was only ever honest about one
 * of the two cases it actually returns `[]` for — a brand-new company with
 * no tasks yet, and a ZeroDB outage mid-read — and every existing caller
 * (backfill idempotency checks, the PATCH lookup, etc.) correctly wants the
 * fail-safe `[]` either way. The founder-facing Tasks dashboard does NOT:
 * confirmed live (`wrench`, a company with ~200 real tasks) that this read
 * can intermittently fail both the `/query` call and the single-page
 * fallback scan while the tasks genuinely exist, and the GET route
 * swallowing that into `{tasks: [], counts: {...all zero}}` is a well-formed
 * 200 response indistinguishable from a real empty backlog — #1440's
 * load-error fix on the panel only catches a non-ok response or a thrown
 * fetch, neither of which this is, so the panel renders "No tasks yet"
 * for what's actually a read failure.
 */
/** The independent single-page `/rows` scan used as a corroborating signal
 *  below — a different endpoint/shape than the paged `/query` regex scan,
 *  so the two don't share a failure mode. Throws on a genuine transport
 *  failure (fetch itself throwing); returns [] for a well-formed empty or
 *  failed-but-non-throwing response, same as every other read path here. */
async function fallbackScanForCompany(slug: string): Promise<BuildTask[]> {
  const result = await zerodbRequest(
    'GET',
    `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows?limit=1000`,
    undefined,
    { retries: 1 },
  )
  const rows: any[] = Array.isArray(result) ? result : result?.data || result?.rows || []
  return rows
    .filter((r) => scopeKeyBelongsToCompany(String(r?.row_data?.scope_key || ''), slug))
    .map((r) => coerceTask(r))
    .filter((t): t is BuildTask => t !== null)
}

/**
 * Live-reconfirmed this run (finio/fieldwright/lumenware, each with a real,
 * populated backlog): a single `fallbackScanForCompany` call used to be
 * trusted as the final corroborating word once the primary `/query` path
 * came back empty — but that single call is subject to the exact same
 * transient-empty-body failure mode as the primary path (it hits the same
 * backing store, just a different endpoint/shape), and was observed to land
 * on an empty result itself often enough that the *combined* primary+
 * fallback chain still reported a false empty backlog on repeated real
 * requests seconds apart (not a one-off: 4/6 consecutive finio requests via
 * the live GET /api/build/tasks route came back 0 tasks despite the company
 * having a real, non-empty backlog). Retrying the fallback scan the same way
 * `fetchTaskRowsPaged` already retries page 0 — immediate, no artificial
 * delay — lowers the chance every independent read in the chain lands on
 * the same transient-empty window at once.
 */
const EMPTY_FALLBACK_SCAN_RETRY_ATTEMPTS = 2

async function fallbackScanForCompanyWithRetry(slug: string): Promise<BuildTask[]> {
  let tasks: BuildTask[] = []
  for (let attempt = 0; attempt < 1 + EMPTY_FALLBACK_SCAN_RETRY_ATTEMPTS && tasks.length === 0; attempt++) {
    tasks = await fallbackScanForCompany(slug)
  }
  return tasks
}

export async function listTasksForCompanyWithStatus(
  companySlug: string,
): Promise<{ tasks: BuildTask[]; failed: boolean }> {
  const slug = String(companySlug || '').trim().toLowerCase()
  if (!slug) return { tasks: [], failed: false }
  try {
    const rows = await fetchTaskRowsPaged({ scope_key: { $regex: `::${slug}$` } })
    const tasks = rows
      .filter((r) => scopeKeyBelongsToCompany(String(r?.row_data?.scope_key || ''), slug))
      .map((r) => coerceTask(r))
      .filter((t): t is BuildTask => t !== null)
    if (tasks.length === 0) {
      // Live-confirmed this run (wrench/lumeo/tidemark, each with a real,
      // populated backlog): fetchTaskRowsPaged's own page-0 retry — 2 extra
      // immediate re-queries, no delay — does NOT catch every transient-empty
      // window; querying the SAME company via separate HTTP requests several
      // seconds apart returned 200 -> 199 -> 0 real rows. Before trusting a
      // well-formed-but-empty `/query` result (indistinguishable, on its
      // own, from a real empty backlog), cross-check the independent `/rows`
      // fallback scan already used below for a *thrown* failure — now also
      // triggered for a quietly-wrong empty one, since it's a different
      // endpoint/shape and the two haven't been observed to flap in lockstep.
      // Retried itself (fallbackScanForCompanyWithRetry, see above) since a
      // single corroboration attempt is subject to the same transient-empty
      // failure mode and was live-reconfirmed to land on empty often enough
      // to still produce a false empty backlog even with this corroboration
      // step in place.
      try {
        const fallbackTasks = await fallbackScanForCompanyWithRetry(slug)
        if (fallbackTasks.length > 0) {
          return { tasks: sortTasks(mergeGiteaTasks(fallbackTasks)).slice(0, MAX_LOAD_TASKS), failed: false }
        }
      } catch (eFallback) {
        // The primary read already came back a well-formed [], and only
        // this corroboration attempt itself failed to even respond — keep
        // reporting the honest empty state rather than flag a real company
        // `failed` off a probe that was never the source of truth.
        console.warn('[task-store] listTasksForCompany empty-result corroboration scan failed:', (eFallback as Error)?.name || eFallback)
      }
    }
    // #2312 — no further re-slice to MAX_LOAD_TASKS here: fetchTaskRowsPaged
    // already bounds the real scan to MAX_TASK_SCAN_PAGES pages, and sorting
    // happens AFTER collecting every page, so a company with >200 real rows
    // still gets its true newest tasks, not a second arbitrary truncation
    // back down to one page's worth.
    return { tasks: sortTasks(mergeGiteaTasks(tasks)), failed: false }
  } catch (e) {
    // #2787 — this branch (the primary /query call THROWING, e.g. a
    // non-retryable status or a thrown network error on page 0) used to fall
    // back to a single, un-retried fallbackScanForCompany() call, while the
    // sibling "well-formed-but-empty" branch above gets a 3-attempt retried
    // scan (fallbackScanForCompanyWithRetry, #2758/#2759/#2762 follow-up).
    // That asymmetry is a real gap: a live re-probe this run of the exact
    // #2787 repro company (6 requests, seconds apart) showed the "0 tasks"
    // responses split into two distinct timing clusters — ~3.3-4s (the full
    // 7-call retry+fallback chain genuinely exhausting into empty, same
    // shape the existing fix already covers) and ~0.3-0.4s (far too fast for
    // that chain to have run at all — consistent with THIS branch firing
    // instead: the /query call throwing quickly, then only one un-retried
    // fallback attempt). Using the same retried scan here closes that gap
    // without touching any retry *count* (the thing the last 3 fix attempts
    // already tuned without resolving this).
    console.warn('[task-store] listTasksForCompany /query failed, falling back to a single-page scan:', (e as Error)?.name || e)
    try {
      const tasks = await fallbackScanForCompanyWithRetry(slug)
      return { tasks: sortTasks(mergeGiteaTasks(tasks)).slice(0, MAX_LOAD_TASKS), failed: false }
    } catch (e2) {
      console.warn('[task-store] listTasksForCompany fallback scan also failed:', (e2 as Error)?.name || e2)
      return { tasks: [], failed: true }
    }
  }
}

/**
 * Update a task's stage and/or output by id within a scope. Best-effort: returns
 * true on success, false on any failure (never throws).
 *
 * Real bug found live (issue #698 follow-up, discovered verifying #582's
 * edit-app pipeline end-to-end): the real ZeroDB rows API does not support a
 * bulk `PUT .../rows` filtered by an arbitrary combination of row_data keys —
 * confirmed directly: `{filters: {scope_key, id}}` against a row that
 * genuinely has both fields returns 0 matches (only `scope_key` alone
 * matches), and the bulk PUT verb on `.../rows` (no row id in the path)
 * returns a real 405. Every resolveTask() stage transition (todo →
 * in_progress → completed/failed) was therefore silently never persisted —
 * a task could genuinely succeed (real PR merged, real redeploy) and still
 * show as 'todo' forever in the founder's own Tasks panel.
 *
 * Fixed: query by `scope_key` alone (confirmed working — this is what
 * listTasks already does), find the matching row by `id` in application
 * code, then PUT the FULL merged row_data to the real per-row endpoint
 * `.../rows/{row_id}` (confirmed working directly against production) —
 * that endpoint replaces the whole row_data, so unrelated fields are
 * preserved by merging into the existing row first.
 */
export async function updateTask(
  scopeKey: string,
  id: string,
  patch: {
    stage?: string
    output?: string
    taskId?: string | null
    giteaIssueNumber?: number | null
    /** #1086 — set/refresh the Gitea branch backing this row. */
    giteaBranch?: string | null
    /** #2704 — set/clear the reason the last open-issue attempt didn't land a real Gitea issue (see BuildTask.giteaIssueError). */
    giteaIssueError?: string | null
    /** How many times the stale-in_progress reaper has requeued this row (see BuildTask.retryCount). */
    retryCount?: number | null
  },
): Promise<boolean> {
  if (!scopeKey || !id) return false
  const patchFields: Record<string, unknown> = {}
  // #2751 — task-resolution-loop.ts's hasBeenAttempted()/isStarved() treat
  // `updatedAt > createdAt` as proof a task has had a real resolveTask()
  // attempt (every genuine attempt does change stage and/or output). This
  // function used to stamp a fresh updated_at on EVERY patch, including the
  // metadata-only ones task-resolver.ts's openIssueForNewTask() and the
  // Gitea-issue-backfill sweep make (giteaIssueNumber/giteaIssueError,
  // neither touching stage/output) — confirmed live on driftly's own #2157
  // repro task (t_mxlhjpiu_mt6646): its updatedAt jumped to 2026-12-24
  // alongside 4 sibling tasks' updatedAt, all ~2s apart, with stage still
  // `todo` — a bulk metadata sweep, not a resolution attempt — which then
  // permanently misclassified it as "already attempted" and dropped it
  // behind every fresh task in the nightly FIFO queue, matching #2304's
  // "tasks created but never completed" pattern on a specific, reproducible
  // example. Only a patch that actually represents a resolution-loop touch
  // (a stage transition, or new output) may advance updated_at now.
  const isResolutionAttemptTouch = patch.stage != null || patch.output != null
  if (isResolutionAttemptTouch) patchFields.updated_at = new Date().toISOString()
  if (patch.stage != null) patchFields.stage = normalizeStage(patch.stage)
  if (patch.output != null) patchFields.output = String(patch.output).slice(0, 8000)
  if (patch.taskId !== undefined) patchFields.task_id = patch.taskId
  if (patch.giteaIssueNumber !== undefined) patchFields.gitea_issue_number = patch.giteaIssueNumber
  if (patch.giteaBranch !== undefined) patchFields.gitea_branch = patch.giteaBranch
  if (patch.giteaIssueError !== undefined) patchFields.gitea_issue_error = patch.giteaIssueError
  if (patch.retryCount !== undefined) patchFields.retry_count = patch.retryCount
  // Nothing to change at all → treat as a no-op success.
  if (Object.keys(patchFields).length === 0) return true
  try {
    // #2312 — a company/owner scope with >MAX_LOAD_TASKS real rows could
    // have `id` sitting outside whichever arbitrary 200-row window the
    // unordered /query endpoint happened to return, making this lookup
    // silently miss a real task and drop its stage/output update on the
    // floor (e.g. a genuinely-completed task staying "todo"/"in_progress"
    // forever in the founder's own Tasks panel). Pages the same way
    // listTasksForCompany now does.
    let rows: any[] = await fetchTaskRowsPaged({ scope_key: scopeKey })
    let row = rows.find((r) => r?.row_data?.id === id)
    // #2718 — confirmed live on real post-deploy data: a row created
    // moments ago by the SAME decomposition burst that's about to patch it
    // (e.g. task-splitter.ts filing several sibling children in a tight
    // loop, each immediately followed by its own full-scope re-fetch) can
    // still miss the scan above — consistent with #2312's finding that the
    // `/query` endpoint gives no ordering guarantee at all, i.e. two calls
    // against the same scope can return different row sets even with no
    // real replication delay. One independent re-query catches exactly that
    // transient miss without masking a genuinely nonexistent id (a second
    // miss still returns false below, now logged rather than silently
    // discarded by every call site).
    if (!row?.row_id) {
      rows = await fetchTaskRowsPaged({ scope_key: scopeKey })
      row = rows.find((r) => r?.row_data?.id === id)
    }
    if (!row?.row_id) {
      console.warn(
        `[task-store] updateTask: no row found for id=${id} scopeKey=${scopeKey} after retry — patch dropped:`,
        Object.keys(patchFields),
      )
      return false
    }
    const merged = { ...row.row_data, ...patchFields }
    const updated = await zerodbRequest(
      'PUT',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows/${row.row_id}`,
      { row_data: merged },
      { retries: 1 },
    )
    return !!updated
  } catch (e) {
    console.warn('[task-store] updateTask failed:', (e as Error)?.name || e)
    return false
  }
}
