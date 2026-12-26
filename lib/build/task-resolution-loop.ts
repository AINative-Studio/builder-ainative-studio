/**
 * Task resolution loop (#433, epic #371) — the nightly-loop hook that finally
 * gives resolveTask() its first real caller. Sits alongside the media-routine
 * runner in the nightly loop (same convention — see media-routine.ts).
 *
 * #371 built a complete, real, coverage-gated execution pipeline
 * (task-resolver.ts's resolveTask(): LLM-implement → Gitea commit+PR →
 * vitest --coverage verify → honest completed/failed stage, never fabricates
 * a pass) but nothing in the running app ever called it — confirmed via
 * exhaustive search (#433). A `todo` task, regardless of source
 * (cody/swarm/recurring), sat forever with no path to real execution.
 *
 * This runs one resolveTask() attempt per DUE (`stage: 'todo'`) task per
 * company scope, per nightly run. Best-effort throughout, matching every
 * other nightly-loop hook: a per-task failure is swallowed (resolveTask
 * itself already records the real failure reason on the task — see
 * task-resolver.ts — so nothing is silently lost, it just doesn't stop the
 * loop from continuing to the next task/company).
 *
 * #904 (epic #900, depends on #902/#903) — before resolving the DUE list,
 * every `todo` task flagged `needsSplit` (#903: estimated at 3/5/8 points)
 * is now run through `lib/build/task-splitter.ts`'s `splitTask()` instead of
 * being left to sit in the backlog forever. Same best-effort contract: a
 * splitter failure leaves that parent task untouched (still `todo`) for a
 * future nightly retry, and never blocks resolution of this run's other,
 * smaller due tasks.
 */

import { listTasks, updateTask, needsSplit, type BuildTask } from '@/lib/build/task-store'
import { resolveTask } from '@/lib/build/task-resolver'
import { splitTask } from '@/lib/build/task-splitter'
import { resolveApp } from '@/lib/build/app-registry'
import { isGiteaTreeLookupError } from '@/lib/git/gitea-client'

/**
 * Found during an overnight founder-dashboard-integrity sweep: resolveTask()
 * (task-resolver.ts) writes `stage: 'in_progress'` BEFORE any of its real I/O
 * (Gitea read/write, the LLM implement call, `vitest --coverage` — which alone
 * has a 120s RUN_TIMEOUT_MS) and only reaches a terminal `completed`/`failed`
 * write at the very end. If the nightly-loop route's process is killed
 * (its own `maxDuration`/`NIGHTLY_LOOP_BUDGET_MS`, a platform restart, an
 * uncaught crash) in that window, the task is left at `in_progress` forever —
 * runTaskResolutions() below only ever selects `stage === 'todo'` tasks, so a
 * stuck `in_progress` row is invisible to every future nightly run: never
 * retried, never marked failed. The founder's TasksPanel "In Progress" count
 * silently accumulates dead entries with no way to tell a real in-flight task
 * from an abandoned one.
 *
 * Fix: before selecting due `todo` tasks, reap any `in_progress` task whose
 * `updatedAt` (stamped fresh the moment resolveTask set it to in_progress) is
 * older than this threshold — the route's whole shared budget is ~300s, so 30
 * minutes is generous margin against a false-positive reap of a genuinely
 * still-running task, while still recovering within the same night.
 */
export const STALE_IN_PROGRESS_MS = 30 * 60 * 1000

/**
 * Found during a later overnight sweep (governing-priority item 2e): the
 * reap step below had always written `stage: 'failed'` with an output that
 * literally promises "it will need to be re-queued to retry" — but
 * `runTaskResolutions()` only ever selects `stage === 'todo'` tasks (see
 * the `todo` filter a few lines down), so no code ever honored that
 * promise. A task whose whole process got killed before `raceTaskResolution`
 * even had a chance to run (the one case this reaper exists for, as opposed
 * to the timeout/rejection paths `raceTaskResolution` already recovers to
 * `todo` within the same run — see #2105/#2127) was therefore dead forever,
 * even after whatever killed the process (an infra blip, a bad credential,
 * a platform restart) was fixed.
 *
 * Fix: requeue a reaped task back to `todo` (real retry, not just the
 * promise of one), up to this many times — tracked on the row via
 * `retryCount` — before finally giving up and marking it `failed` for good.
 * Bounded so a genuinely poison task (one that crashes the whole process
 * every single time it's attempted) doesn't requeue forever with no
 * operator-visible signal that something is structurally wrong.
 */
export const MAX_REAP_RETRIES = 2

/**
 * PURE — whether a task is an orphaned `in_progress` row that should be
 * reaped rather than left stuck forever. See STALE_IN_PROGRESS_MS's doc.
 */
export function isStaleInProgress(
  task: Pick<BuildTask, 'stage' | 'updatedAt' | 'createdAt'>,
  now: number = Date.now(),
  thresholdMs: number = STALE_IN_PROGRESS_MS,
): boolean {
  if (task.stage !== 'in_progress') return false
  const ts = Date.parse(task.updatedAt || task.createdAt || '')
  if (!Number.isFinite(ts)) return false
  return now - ts > thresholdMs
}

/**
 * #2291 — PURE — whether a task has already had at least one resolution
 * attempt that deferred it back to `todo` (a Gitea-400 "Stuck" repo, a
 * Bedrock/Anthropic failure, a timeout — see raceTaskResolution's defer
 * paths below), as opposed to a task nothing has ever touched.
 * updateTask() (task-store.ts) stamps a fresh `updatedAt` only on a patch
 * that actually touches `stage` and/or `output` — every real resolution
 * attempt does both at least once (todo → in_progress → completed/failed,
 * or a defer-back-to-`todo` with an output explaining why) — so a task that
 * has been attempted at least once always has `updatedAt` strictly after
 * `createdAt`; a genuinely untouched task has them equal.
 *
 * #2751 — this used to say updateTask() stamps `updatedAt` on "every write"
 * unconditionally, which was true but hid a real bug: several legitimate,
 * non-resolution writes (task-resolver.ts's openIssueForNewTask() setting
 * giteaIssueNumber/giteaIssueError, and the Gitea-issue-backfill sweep that
 * now runs inside the nightly loop) also went through updateTask() and so
 * also bumped `updatedAt` — silently marking a task "already attempted" the
 * moment its Gitea issue got backfilled, even though resolveTask() had
 * never run on it. Confirmed live on driftly's own #2157 repro task: its
 * `updatedAt` jumped from a 2026-12-13 Gitea-backfill touch, permanently
 * demoting a real, still-unfixed founder-facing compliance gap behind every
 * fresh task in the FIFO queue. updateTask() now only advances `updatedAt`
 * for a stage/output-bearing patch, so this invariant is actually true.
 */
export function hasBeenAttempted(task: Pick<BuildTask, 'createdAt' | 'updatedAt'>): boolean {
  const created = Date.parse(task.createdAt || '')
  const updated = Date.parse(task.updatedAt || '')
  if (!Number.isFinite(created) || !Number.isFinite(updated)) return false
  return updated > created
}

/**
 * #2238 — how long an already-attempted (see hasBeenAttempted) task may sit
 * untouched before this loop treats it as starved and reclaims one selection
 * slot for it ahead of every never-attempted task, regardless of createdAt.
 *
 * #2291's never-attempted-first ordering fixed one starvation failure mode (a
 * single permanently-failing HEAD task re-occupying every slot forever) but
 * introduced its mirror image: once a task has failed/deferred even ONE time,
 * it permanently drops behind every task filed AFTER that point — including
 * every company's own recurring nightly seed task, which files a fresh
 * never-attempted task on a schedule. For a free/hobbyist-tier company
 * (MAX_TASKS_PER_COMPANY_PER_RUN = 1), that means the single per-run slot
 * goes to the newest recurring seed task forever, and an already-attempted
 * task — however important (a founder-facing compliance gap, say) — never
 * gets a retry again as long as fresh tasks keep arriving, which they always
 * do. Confirmed live on shiphive (#2238): two real compliance-gap tasks sat
 * `updatedAt` 2026-12-10, untouched for 9+ days despite dozens of fresh tasks
 * and nightly runs on the same company scope in that window.
 *
 * 24h matches this loop's own daily-cadence assumption (#908's tier ceilings
 * are a per-run limit, but the product-visible cadence nightly-loop promises
 * is "once a day") — a starved task gets at most one escalated retry per day,
 * enough to guarantee forward progress without displacing fresh work on
 * every run it isn't yet stale.
 */
export const STARVATION_ESCALATION_MS = 24 * 60 * 60 * 1000

/**
 * PURE — whether an already-attempted task has gone at least
 * STARVATION_ESCALATION_MS since its last attempt with no further progress,
 * i.e. is eligible to reclaim a selection slot ahead of never-attempted work
 * (see STARVATION_ESCALATION_MS's doc for why this exists). A task that has
 * never been attempted is never "starved" by this definition — it's simply
 * due, same as always.
 */
export function isStarved(
  task: Pick<BuildTask, 'createdAt' | 'updatedAt'>,
  now: number = Date.now(),
  thresholdMs: number = STARVATION_ESCALATION_MS,
): boolean {
  if (!hasBeenAttempted(task)) return false
  const updated = Date.parse(task.updatedAt || '')
  if (!Number.isFinite(updated)) return false
  return now - updated > thresholdMs
}

/**
 * v1 scope: resolve at most this many `todo` tasks per company per nightly
 * run, for a company whose plan tier could not be resolved (the most
 * conservative case — see maxTasksForTier). Each resolution is a real LLM
 * implementation call + a real coverage run — coverage-runner.ts's own
 * RUN_TIMEOUT_MS is 120s on its own, before the implementation call and git
 * commit are even counted — so an unbounded per-company loop here risks the
 * same maxDuration exposure #404 already flagged for video generation,
 * except worse (nightly-loop iterates EVERY enrolled company's media
 * routines AND task resolutions in one process, all sharing the route's
 * single 300s maxDuration budget). Kept to 1 (not more) so a company that
 * accumulates many todo tasks still makes real forward progress every night
 * without starving every other enrolled company's run.
 *
 * #908 (epic #900): this used to be the ONLY limit, applied identically to
 * every plan tier regardless of what the founder pays for. It now serves
 * strictly as the free/hobbyist-tier ceiling AND the safe fallback a plan-
 * resolution failure degrades to (see maxTasksForTier) — kept as its own
 * exported constant (rather than folded into TASK_LIMIT_BY_TIER.hobbyist)
 * so existing callers/tests that import it directly as "today's effective
 * value" keep working unchanged.
 */
export const MAX_TASKS_PER_COMPANY_PER_RUN = 1

/**
 * #2302 — before this cap existed, EVERY oversized `todo` task was split
 * every run with no limit (see the `oversized` loop below), while real
 * resolution throughput stayed capped at 1-10/run via maxTasksForTier. A
 * company whose recurring nightly seed task happens to estimate oversized
 * (common — confirmed live on castlo/wallkind/vesto/younova/aerosol/
 * tidemark) fans out to up to ~84 new small `todo` tasks in a single run
 * (splitTask()'s own MAX_SUBTASKS=4 × MAX_SPLIT_DEPTH=2 bound), while at
 * most 1-10 of ANY kind get resolved that same run — net-positive backlog
 * growth every single night, confirmed live at 1600+ unresolved tasks for
 * one company (castlo, #2302). This bounds how many oversized parents get
 * split per run, oldest-first, so decomposition can never outpace
 * resolution by more than a small, fixed multiple — the rest wait, still
 * `todo`, for a future run, exactly like any other un-reached due task.
 * Deliberately a flat constant rather than tier-scaled: decomposition
 * itself does no founder-facing work (#904's own invariant — it must never
 * steal a paid tier's real throughput), so there is no product reason to
 * let a higher tier decompose faster than it can also resolve.
 */
export const MAX_OVERSIZED_SPLITS_PER_RUN = 2

/** Alias for MAX_TASKS_PER_COMPANY_PER_RUN under its #908 name — the free-tier
 *  ceiling, and what a plan-resolution failure must degrade to (never
 *  unlimited, for cost control). */
export const FREE_TIER_TASK_LIMIT = MAX_TASKS_PER_COMPANY_PER_RUN

/**
 * Per-plan-tier nightly backlog-resolution ceiling (#908, epic #900).
 *
 * Keys match the normalized tier vocabulary lib/ainative/plan.ts's
 * normalizeTier() and lib/build/build-credits.ts's buildLimitForTier() use
 * elsewhere in this codebase (hobbyist/starter/pro/scale/business/
 * enterprise/cody_vcto) — picking numbers is explicitly a product decision
 * per #908's own acceptance criteria, not an engineering one; these are the
 * issue's own suggested starting values, applied consistently with the
 * existing tier model rather than inventing a new one.
 *
 * Every value is a finite, sane ceiling — including enterprise/cody_vcto.
 * "Unlimited" is deliberately NOT modeled here even for the top tiers: this
 * loop shares one route-level 300s maxDuration budget across every enrolled
 * company (see the comment on FREE_TIER_TASK_LIMIT above), and each
 * resolution is a real LLM call + coverage run, so an actually-unbounded
 * value would let one Enterprise company's backlog starve every other
 * enrolled company's nightly run — a cost/availability risk, not just a
 * cost one. A high-but-finite ceiling delivers the "unlimited in practice"
 * feel from #908's acceptance criteria without that exposure.
 */
export const TASK_LIMIT_BY_TIER: Record<string, number> = {
  hobbyist: FREE_TIER_TASK_LIMIT,
  starter: 3,
  pro: 5,
  scale: 5,
  business: 5,
  enterprise: 10,
  cody_vcto: 10,
}

/** Aliases the core plan catalog sometimes emits for the same underlying
 *  tier — kept in sync with lib/ainative/plan.ts's TIER_ALIASES so a plan id
 *  never means two different nightly-throughput limits depending on which
 *  code path resolved it. */
const TIER_ALIASES: Record<string, string> = {
  launch: 'pro',
  company: 'business',
}

/**
 * Resolve a plan tier string (as returned by resolveActivePlan()/
 * normalizeTier()) to its nightly task-resolution ceiling. PURE — no I/O, so
 * the mapping is directly unit-testable independent of how the tier was
 * obtained.
 *
 * Degrades to FREE_TIER_TASK_LIMIT — the most conservative limit, never
 * unlimited — for: a missing tier (undefined/null), an empty string (the
 * shape resolveActivePlan() returns on either confirmed-unpaid OR a failed
 * verification — see active-plan.ts's `verified` doc), and any tier string
 * this map doesn't recognize. This matters for cost control: a plan-
 * resolution hiccup must never silently grant a founder MORE nightly LLM
 * throughput than they're entitled to.
 */
export function maxTasksForTier(tier: string | null | undefined): number {
  const key = String(tier || '').toLowerCase().trim()
  const normalized = TIER_ALIASES[key] || key
  return TASK_LIMIT_BY_TIER[normalized] ?? FREE_TIER_TASK_LIMIT
}

/**
 * #2105 — how much wall-clock time a single resolveTask() attempt is allowed
 * before this loop gives up waiting on it and defers the task back to `todo`
 * instead of letting the platform's own maxDuration kill discover it a day
 * later. Must stay comfortably under the nightly-loop route's shared 300s
 * maxDuration so there's always room left to serialize the response — see
 * runTaskResolutions()'s `deadline` param doc below for the full mechanism.
 */
export const PER_TASK_TIMEOUT_MS = 90 * 1000

/**
 * Resolve up to this company's plan-tier task ceiling (see maxTasksForTier)
 * `todo` tasks for a company scope, oldest first (matching a simple FIFO —
 * no priority model exists yet). `planTier` is the company's REAL,
 * server-resolved plan — never a client-sent value, per this codebase's
 * hard-learned invariant. The nightly-loop route (a cron context with no
 * founder session to borrow) resolves it via
 * lib/ainative/admin-plan-lookup.ts's fetchPlanByEmail() + normalizeTier(),
 * the same admin-scoped, offline-safe lookup lib/build/loop-backfill.ts
 * already established for this exact "no session, just an owner email"
 * situation; a request-time route with a real session would instead use
 * lib/ainative/active-plan.ts's resolveActivePlan(). Omitted or
 * unresolvable, this degrades to the free-tier limit. Returns how many were
 * attempted + how many completed successfully. Never throws.
 *
 * #2105 — `deadline` (ms, `Date.now()`-comparable) is the route's OWN shared
 * maxDuration deadline, threaded all the way down here. The route's doc
 * comment already claimed "one company's backlog must never starve the
 * shared route's maxDuration budget," but nothing enforced it: a bare
 * `await resolveTask(...)` with no bound meant a single slow company (a real
 * LLM-implement call plus up to a 120s coverage run) could run past the
 * point where the platform hard-kills the whole function — the task stays
 * `in_progress` forever, discovered only a day later by isStaleInProgress's
 * reaper, which is exactly the pattern confirmed live on `wrench` (19
 * consecutive nightly failures, see #2089/#2105). Each attempt now: (a)
 * skips entirely if there isn't at least PER_TASK_TIMEOUT_MS left before the
 * deadline (task stays `todo`, tried again next run — never marked
 * in_progress for nothing), and (b) races the real resolveTask() call
 * against PER_TASK_TIMEOUT_MS, explicitly deferring (not failing) the task
 * on a timeout so the NEXT run retries it immediately rather than waiting
 * for a 30-minute-stale reap that may not even fire before another
 * maxDuration kill. `deadline` is optional and defaults to "no deadline" so
 * existing callers/tests that don't pass one keep today's unbounded
 * behavior.
 *
 * #1232 — `completed` means coverage-verified, decided BEFORE resolveTask()
 * attempts its own best-effort auto-merge + redeploy (#468); a merge/deploy
 * hiccup never flips a completed task back to failed, so `completed` alone
 * cannot tell an admin whether the founder's live app actually changed.
 * `merged`/`redeployed` surface resolveTask()'s own in-memory outcome for
 * that, so the nightly-loop aggregate can report real ship rate, not just
 * coverage-pass rate.
 *
 * `reaped` — how many orphaned `in_progress` rows (see isStaleInProgress's
 * doc above) were recovered to `failed` this run, before any due `todo` task
 * was attempted. A non-zero value is itself an operational signal worth
 * surfacing (it means a prior run was killed mid-resolution), not just an
 * implementation detail.
 *
 * `completedNoCoverage` — #1914: of `completed`, how many were accepted via
 * `decideOutcomeFromCoverage`'s no-test-suite path (`resolveTask()`'s
 * `testable: false`) rather than a real, run test suite — i.e. "the LLM
 * produced files and a Gitea commit succeeded," with zero functional
 * verification, before `mergeTaskPR()`'s unconditional auto-merge. Today
 * this is the common case (generated apps ship with no test script by
 * default), and nothing previously distinguished it from a genuinely
 * coverage-verified `completed` in the nightly aggregate — an admin reading
 * `tasksCompleted` alone could not tell "proven to work" from "merely
 * committed and hoped for." Observability only: does NOT change which tasks
 * get merged/redeployed — that auto-merge policy question is a human
 * decision, out of scope here.
 */
export async function runTaskResolutions(
  scopeKey: string,
  slug: string,
  planTier?: string | null,
  deadline?: number,
): Promise<{ attempted: number; completed: number; merged: number; redeployed: number; reaped: number; completedNoCoverage: number; deferred: number }> {
  if (!scopeKey || !slug) {
    return { attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 }
  }

  const limit = maxTasksForTier(planTier)
  let attempted = 0
  let completed = 0
  let merged = 0
  let redeployed = 0
  let reaped = 0
  let completedNoCoverage = 0
  let deferred = 0
  try {
    const tasks = await listTasks(scopeKey)

    // Reap tasks orphaned by a killed/crashed resolution run — see
    // isStaleInProgress's doc above. Best-effort per task, same contract as
    // every other step in this loop: one reap failure must never block the
    // rest of this run. See MAX_REAP_RETRIES' doc: a reaped row is genuinely
    // requeued to `todo` (bounded), not just marked `failed` with an unkept
    // promise to retry.
    for (const t of tasks) {
      if (!isStaleInProgress(t)) continue
      const priorRetries = t.retryCount || 0
      try {
        if (priorRetries < MAX_REAP_RETRIES) {
          await updateTask(scopeKey, t.id, {
            stage: 'todo',
            retryCount: priorRetries + 1,
            output: `Interrupted — the automated resolution process did not finish (likely a timeout or crash). Re-queued for retry (attempt ${priorRetries + 1}/${MAX_REAP_RETRIES}).`,
          })
        } else {
          await updateTask(scopeKey, t.id, {
            stage: 'failed',
            output: `Interrupted — the automated resolution process did not finish (likely a timeout or crash), and this task has already been re-queued ${MAX_REAP_RETRIES} time(s) with the same result. Not retrying again — needs a human look.`,
          })
        }
        reaped += 1
      } catch {
        /* best-effort — a reap failure leaves the row stuck for another cycle, never throws */
      }
    }

    const todo = tasks.filter((t): t is BuildTask => t.stage === 'todo')

    // #903 (epic #900, depends on #902): a task estimated at 3/5/8 story
    // points is oversized per .ainative/RULES.MD §2 and must be SPLIT before
    // it's implemented directly — never hand one to resolveTask() while
    // it's still oversized.
    //
    // #904 — rather than just filtering these out forever (#903's original
    // scope, detection-only), decompose each one via splitTask(): a
    // best-effort LLM call that breaks it into 2-4 smaller, independently-
    // estimated sub-tasks and marks the oversized parent `completed` with an
    // honest reference to the real children. A splitter failure (the LLM
    // call, parsing, or a child persistence hiccup) leaves the parent
    // untouched — still `todo`, still oversized — for a future nightly
    // retry; it is never silently lost. Oversized tasks are never counted
    // against the tier's resolution limit (whether the split succeeds or
    // not) so they can never steal a paid tier's real nightly throughput
    // from its smaller, resolvable due tasks — matching #903's existing
    // invariant.
    //
    // #2302 — capped to MAX_OVERSIZED_SPLITS_PER_RUN (oldest-first, same FIFO
    // convention as the `due` resolution list below) so decomposition itself
    // can no longer outpace resolution and grow the backlog without bound;
    // see that constant's doc for the full root-cause writeup.
    const oversized = todo
      .filter((t) => needsSplit(t.storyPoints))
      .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime())
      .slice(0, MAX_OVERSIZED_SPLITS_PER_RUN)
    if (oversized.length > 0) {
      // #1928 — resolved once per run (not per task) so every split child
      // this run creates gets its own Gitea issue immediately, the same as
      // resolveTask()'s own tasks below, instead of sitting invisible until
      // a future resolveTask() pass happens to reach it.
      const splitApp = await resolveApp(slug).catch(() => null)
      for (const task of oversized) {
        try {
          await splitTask(scopeKey, task, { gitOrg: splitApp?.gitOrg, slug })
        } catch {
          /* best-effort — a splitter failure (even an unexpected throw) must
           * never break the loop or lose the parent task; splitTask itself
           * already leaves the parent untouched on any internal failure. */
        }
      }
    }

    // #2291 — pure createdAt FIFO means a single permanently-failing HEAD
    // task (e.g. #2202's Gitea-400 class, or any other defer-forever
    // failure) re-occupies every one of this company's limited per-run
    // slots, night after night, forever — so every other `todo` task,
    // however old, gets ZERO resolution attempts, confirmed live on 4
    // companies whose per-company limit is 1 (the free/hobbyist default).
    // Never-yet-attempted tasks (see hasBeenAttempted) are selected before
    // already-attempted-and-deferred ones; FIFO by createdAt still applies
    // within each bucket, so a stuck task still gets retried whenever
    // capacity is left over after every fresh task has had a turn.
    const dueByFreshnessFirst = todo
      .filter((t) => !needsSplit(t.storyPoints))
      .sort((a, b) => {
        const aAttempted = hasBeenAttempted(a)
        const bAttempted = hasBeenAttempted(b)
        if (aAttempted !== bAttempted) return aAttempted ? 1 : -1
        return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
      })

    // #2238 — #2291's bucket ordering above means an already-attempted task
    // never wins a slot back from fresh work, even once its own gap (a
    // Gitea-400, a pre-provisioning defer, anything) has long since become
    // retry-worthy — see STARVATION_ESCALATION_MS's doc. Reclaim exactly one
    // slot (the oldest-stale one, so this is bounded and deterministic) for
    // the single most-overdue starved task, ahead of fresh work, whenever
    // there's at least one; everything else keeps the #2291 ordering above.
    const oldestStarved = dueByFreshnessFirst
      .filter((t) => isStarved(t))
      .sort((a, b) => new Date(a.updatedAt || 0).getTime() - new Date(b.updatedAt || 0).getTime())[0]

    const due = (
      oldestStarved && limit > 0
        ? [oldestStarved, ...dueByFreshnessFirst.filter((t) => t !== oldestStarved)]
        : dueByFreshnessFirst
    ).slice(0, limit)

    for (const task of due) {
      // #2105 — if there isn't enough time left before the route's own
      // maxDuration deadline to even attempt this task safely, stop here
      // rather than starting one more resolveTask() that the platform would
      // kill mid-flight. The task is simply never touched this run (stays
      // `todo`, no in_progress write), so next run picks it up fresh with no
      // stale-reap detour needed.
      if (deadline != null && Date.now() + PER_TASK_TIMEOUT_MS > deadline) break

      attempted += 1
      try {
        const result = await raceTaskResolution(scopeKey, task, slug)
        if (result === 'timed-out') {
          deferred += 1
          continue
        }
        if (result.ok) completed += 1
        if (result.ok && result.testable === false) completedNoCoverage += 1
        if (result.merged) merged += 1
        if (result.redeployed) redeployed += 1
      } catch {
        /* per-task failure is non-fatal — resolveTask already records the
         * real reason on the task itself when it can; keep going either way. */
      }
    }
  } catch {
    /* listing failure is non-fatal */
  }
  return { attempted, completed, merged, redeployed, reaped, completedNoCoverage, deferred }
}

/**
 * #2105 — bounds a single resolveTask() attempt to PER_TASK_TIMEOUT_MS so a
 * genuinely slow resolution (LLM-implement + up to a 120s coverage run) can
 * never be the thing that runs past the nightly-loop route's own maxDuration
 * and gets hard-killed mid-flight. On a timeout, the task is deliberately
 * put back to `todo` with an honest reason — the SAME non-terminal recovery
 * isStaleInProgress's reaper already uses for a crash discovered a day
 * later, just applied immediately instead of waiting a day to find out.
 * resolveTask() itself keeps running in the background after the race loses
 * (Promise.race cannot cancel it) — if it finishes and writes a terminal
 * stage after this function already reset the task to `todo`, that write
 * simply gets overwritten by the next run's attempt, which is the same
 * "last write wins, never fabricates success" behavior this store already
 * has for every other race in this pipeline.
 *
 * Found during an overnight render/dashboard-integrity sweep (#2089's
 * thread): the timeout branch above was the ONLY path that reverted the
 * row. resolveTask() writes `stage: 'in_progress'` as its very first step
 * and only reaches one of its own terminal fail()/defer()/success writes at
 * the end — every one of those writes is wrapped in a try/catch inside
 * resolveTask() itself, EXCEPT the un-wrapped calls in between (Gitea repo
 * reads, the LLM implement call, the coverage run). If any of those threw
 * instead of returning a result object, resolveTask()'s promise rejects
 * with no terminal write ever having happened. The caller
 * (runTaskResolutions' `for (const task of due)` loop) already catches that
 * rejection so the loop survives — confirmed by this file's own existing
 * "never throws when resolveTask itself throws" test — but that catch block
 * never touches the row. The result: a row stuck at `in_progress` with NO
 * recovery until isStaleInProgress's reaper next runs — which in practice is
 * the FOLLOWING night's cron (there is no intra-night retry), not the
 * reaper's nominal 30-minute threshold. Live evidence of exactly this shape
 * (fresh `in_progress` rows, `updatedAt` frozen seconds after creation,
 * unresolved for 15h+) was confirmed on `shingle`/`lumeo`/`beacon` — see
 * #2089's comment thread. Catching the rejection here and reverting
 * immediately, the same way the timeout branch already does, closes that
 * gap without waiting out a whole extra night.
 */
async function raceTaskResolution(
  scopeKey: string,
  task: BuildTask,
  slug: string,
): Promise<Awaited<ReturnType<typeof resolveTask>> | 'timed-out'> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), PER_TASK_TIMEOUT_MS)
  })
  let result: Awaited<ReturnType<typeof resolveTask>> | 'timed-out'
  try {
    result = await Promise.race([resolveTask(scopeKey, task, slug), timeout]).finally(() => {
      clearTimeout(timer!)
    })
  } catch (err) {
    clearTimeout(timer!)
    // resolveTask() rejected before writing any terminal stage — see this
    // function's doc comment above. Revert to `todo` immediately rather
    // than leaving the row stuck at `in_progress` for a full night.
    // Best-effort: if this write itself fails, the row stays `in_progress`
    // and isStaleInProgress's reaper is still the fallback — never worse
    // than before this fix.
    //
    // #2202 — a Gitea tree-lookup 400 (a ref that can't be resolved to any
    // tree at all, e.g. a repo whose default branch never got its auto-init
    // commit) fails identically every single night with no escalation,
    // indistinguishable in this `output` field from any other one-off
    // transient throw. Tagging it "Stuck" when the thrown error says so
    // doesn't change retry behavior (still deferred, still retried next
    // run) — it just makes a permanently-broken repo visible by reading the
    // task's own output, instead of looking exactly like ordinary noise.
    const output =
      isGiteaTreeLookupError(err) && err.status === 400
        ? `Stuck — Gitea's tree lookup for ${err.org}/${err.repo} returned 400 (the repo's ref likely can't be resolved to any tree at all, e.g. a missing/renamed default branch). This will keep failing identically every night until a human checks the repo's real default_branch/branches in Gitea. Will retry next run.`
        : `Deferred — resolution threw an unexpected error (${err instanceof Error ? err.message : String(err)}). Will retry next run.`
    await updateTask(scopeKey, task.id, {
      stage: 'todo',
      output,
    }).catch(() => {})
    return 'timed-out'
  }
  if (result === 'timed-out') {
    // resolveTask() already wrote `in_progress` before starting its real
    // work (see its own doc comment) and keeps running in the background —
    // Promise.race cannot cancel it. Reset the row to `todo` NOW rather than
    // leaving it `in_progress` for isStaleInProgress's 30-minute reaper to
    // discover possibly a full day later. Best-effort: if this write itself
    // fails, the row stays `in_progress` and the existing reaper is still
    // the fallback — never worse than before this fix.
    await updateTask(scopeKey, task.id, {
      stage: 'todo',
      output: `Deferred — resolution did not finish within ${PER_TASK_TIMEOUT_MS / 1000}s, this run's time budget. Will retry next run.`,
    }).catch(() => {})
  }
  return result
}
