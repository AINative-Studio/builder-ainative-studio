/**
 * One-shot Gitea-issue backfill for backlog tasks that never got a real
 * Gitea issue opened for them and have sat with `giteaIssueNumber: null`
 * ever since (#2660's luminary finding, found during the overnight
 * render/dashboard-integrity loop's governing-priority-2d check).
 *
 * THE GAP THIS REPAIRS
 * `openIssueForNewTask()` (task-resolver.ts, #1928) is the only thing that
 * ever retroactively opens a Gitea issue for a task outside `resolveTask()`'s
 * own pipeline, and it's only ever CALLED from a handful of `createTask()`
 * call sites (chat-ws's `obFinal` block, completeness-backfill.ts,
 * obedience-backfill.ts, metadata-backfill.ts — all wired in by #1928/#1973/
 * #2032). A task created through any OTHER path, or one whose best-effort
 * creation-time call simply failed (dropped Gitea request, or the company
 * wasn't git-provisioned *yet* at creation time but is now), stays with
 * `giteaIssueNumber: null` forever — nothing else ever revisits it. #2660
 * found exactly this: 2 real `luminary` tasks created ~6h before #2032
 * landed, still sitting in `todo`, still issue-less.
 *
 * WHAT THIS SWEEP DOES
 * For every live, git-provisioned (`gitOrg` set) registered company, lists
 * its current NON-TERMINAL tasks (`todo`/`recurring`/`in_progress` — the
 * ones a founder still expects to see tracked) and calls
 * `openIssueForNewTask()` for any that still have `giteaIssueNumber: null`.
 * `openIssueForNewTask()` is itself idempotent (no-ops immediately if
 * `giteaIssueNumber` is already set or `gitOrg` is absent) and best-effort
 * (never throws), so this sweep adds no new failure mode on top of it — it
 * just reaches tasks nothing else ever revisits. A `completed`/`rejected`/
 * `failed` task is deliberately left alone: retroactively opening an issue
 * for work that's already over is noise, not a founder-visible gap.
 *
 * SAFETY — same posture as every other backfill sweep in this repo
 * (zerodb-key-backfill.ts, obedience-backfill.ts, completeness-backfill.ts):
 *  - DRY RUN BY DEFAULT. A real run opens real Gitea issues on real
 *    founders' repos — `apply: false` (dryRun default true) skips every
 *    write.
 *  - NEVER RE-CHECKS A DELETED COMPANY.
 *  - SKIPS a company with no `gitOrg` on record — `openIssueForNewTask()`
 *    would no-op anyway (not git-provisioned), no sense making the real
 *    per-company task-list call for it.
 *  - A FAILED REGISTRY READ IS NOT "NOTHING TO BACKFILL" (core#7395's exact
 *    failure mode) — reported as `registryOk: false`, sweep does nothing.
 *  - CAPPED per run, globally across companies — each backfilled task is a
 *    real Gitea issue-creation call, not free.
 */

import { listAllAppsWithStatus, type AppEntry } from '@/lib/build/app-registry'
import { listTasksForCompany, type BuildTask, type TaskStage } from '@/lib/build/task-store'
import { openIssueForNewTask } from '@/lib/build/task-resolver'
import { chatScopeKey } from '@/lib/build/chat-store'

/** Same posture as MAX_TASKS_FILED_PER_RUN in obedience-backfill.ts. */
export const MAX_ISSUES_OPENED_PER_RUN = 50

/** The stages a founder still expects to see tracked — see module doc above. */
const NON_TERMINAL_STAGES: readonly TaskStage[] = ['todo', 'recurring', 'in_progress']

export type GiteaIssueBackfillDisposition =
  /** No `gitOrg` on record — not git-provisioned, openIssueForNewTask() would no-op. */
  | 'not_git_provisioned'
  /** No non-terminal task with `giteaIssueNumber: null` for this company. */
  | 'clean'
  /** Has a gap, and a real run WOULD open an issue for it (dry-run only). */
  | 'would_open_issue'
  /** A real issue was opened for at least one of this company's tasks. */
  | 'opened_issue'
  /** Tried to open an issue but `openIssueForNewTask()` left it unset (Gitea failure). */
  | 'open_failed'
  /** Would have opened an issue, but the per-run cap was already reached. */
  | 'capped'

export interface GiteaIssueBackfillCompanyResult {
  slug: string
  disposition: GiteaIssueBackfillDisposition
  /** Task ids with giteaIssueNumber: null this run found/acted on. */
  taskIds?: string[]
}

export interface GiteaIssueBackfillSweepResult {
  ok: boolean
  dryRun: boolean
  registryOk: boolean
  checked: number
  gapsFound: number
  issuesOpened: number
  failed: number
  byDisposition: Record<string, number>
  results: GiteaIssueBackfillCompanyResult[]
}

function isDeleted(app: { lifecycleStatus?: string }): boolean {
  return (app.lifecycleStatus || 'active') === 'deleted'
}

function needsBackfill(task: BuildTask): boolean {
  return task.giteaIssueNumber == null && NON_TERMINAL_STAGES.includes(task.stage)
}

/**
 * Run the Gitea-issue backlog backfill sweep.
 *
 * `dryRun` defaults to TRUE — same posture as every other backfill sweep in
 * this repo: an accidental call must never open real Gitea issues against
 * real founders' repos.
 *
 * `onlySlugs` scopes the run to named companies, matching the same `--only`
 * contract `scripts/backfill-zerodb-keys-args.ts` and the obedience/
 * completeness backfills use.
 */
export async function runGiteaIssueBackfillSweep(
  opts: { dryRun?: boolean; onlySlugs?: string[] } = {},
): Promise<GiteaIssueBackfillSweepResult> {
  const dryRun = opts.dryRun !== false
  const only = (opts.onlySlugs || []).map((s) => (s || '').trim()).filter(Boolean)
  const onlySet = only.length ? new Set(only) : null

  const empty = (registryOk: boolean): GiteaIssueBackfillSweepResult => ({
    ok: true,
    dryRun,
    registryOk,
    checked: 0,
    gapsFound: 0,
    issuesOpened: 0,
    failed: 0,
    byDisposition: {},
    results: [],
  })

  const { apps, ok: registryOk } = await listAllAppsWithStatus()
  if (!registryOk) {
    console.error(
      '[gitea-issue-backfill] ABORTED — company registry read failed. ' +
        'An empty result here is NOT "no tasks need backfilling"; re-run once the read recovers.',
    )
    return empty(false)
  }

  const results: GiteaIssueBackfillCompanyResult[] = []
  const byDisposition: Record<string, number> = {}
  let checked = 0
  let gapsFound = 0
  let issuesOpened = 0
  let failed = 0
  let capped = false

  const record = (r: GiteaIssueBackfillCompanyResult) => {
    results.push(r)
    byDisposition[r.disposition] = (byDisposition[r.disposition] || 0) + 1
  }

  for (const app of apps as AppEntry[]) {
    const slug = app.slug
    if (onlySet && !onlySet.has(slug)) continue
    if (isDeleted(app)) continue

    if (!app.gitOrg) {
      record({ slug, disposition: 'not_git_provisioned' })
      continue
    }

    checked++

    const tasks = await listTasksForCompany(slug).catch(() => [] as BuildTask[])
    const gaps = tasks.filter(needsBackfill)

    if (gaps.length === 0) {
      record({ slug, disposition: 'clean' })
      continue
    }

    gapsFound += gaps.length

    if (dryRun) {
      record({ slug, disposition: 'would_open_issue', taskIds: gaps.map((t) => t.id) })
      continue
    }

    const scopeKey = chatScopeKey(app.ownerEmail || 'guest:anon', slug)
    const openedIds: string[] = []
    let anyFailed = false
    let anyCapped = false

    for (const task of gaps) {
      if (issuesOpened >= MAX_ISSUES_OPENED_PER_RUN) {
        anyCapped = true
        capped = true
        continue
      }

      const result = await openIssueForNewTask(scopeKey, app.gitOrg, slug, task)
      if (result.giteaIssueNumber != null) {
        issuesOpened++
        openedIds.push(task.id)
      } else {
        anyFailed = true
        failed++
      }
    }

    const disposition: GiteaIssueBackfillDisposition =
      openedIds.length > 0 ? 'opened_issue' : anyFailed ? 'open_failed' : anyCapped ? 'capped' : 'clean'
    record({ slug, disposition, taskIds: openedIds.length > 0 ? openedIds : gaps.map((t) => t.id) })

    if (capped) break
  }

  return {
    ok: true,
    dryRun,
    registryOk: true,
    checked,
    gapsFound,
    issuesOpened,
    failed,
    byDisposition,
    results,
  }
}
