/**
 * Option B — nightly autonomous loop cron (#207). Fires nightly (schedule via
 * the same cron mechanism as app/api/cron/alerts). Iterates enrolled companies
 * and runs one autonomous iteration each (brief → dispatch to agent swarm).
 * CRON_SECRET-secured, same pattern as the existing cron routes.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * #1055 — WALL-CLOCK BUDGET (the reason this route is no longer a serial loop)
 * ─────────────────────────────────────────────────────────────────────────────
 * This route used to run the full per-company pipeline — swarm dispatch, comms
 * outreach, daily report, media routine, backlog seed, task resolution, every
 * one of them a real network or LLM call — for all ~77 enrolled companies in a
 * plain `for (const e of enrolled)`, inside this route's single 300s
 * `maxDuration`. The nightly GitHub Action POSTs here with `--max-time 300`:
 * the SAME number, so the two raced, and the client lost. Nine of the last
 * fifteen scheduled runs died with
 * `curl: (28) Operation timed out after 300001 milliseconds with 0 bytes
 * received` — and because the platform kills the function at maxDuration, the
 * companies the sweep had not reached yet simply never ran, with no response
 * and no record of how far it got.
 *
 * Three changes, all needed together (raising the Action's timeout alone would
 * only have hidden the slowness):
 *
 *   1. BOUNDED CONCURRENCY. Per-company work now runs through
 *      mapWithConcurrency() at NIGHTLY_COMPANY_CONCURRENCY. The pipeline is
 *      almost entirely I/O-wait, so this cuts wall clock by roughly the
 *      concurrency factor. The cap is finite and small on purpose — an
 *      unbounded Promise.all over 77 companies would fire 77 concurrent LLM
 *      implementations and coverage runs at core and at this one Node process,
 *      trading a timeout for an OOM or a rate-limit outage.
 *
 *   2. AN INTERNAL DEADLINE well below maxDuration (NIGHTLY_LOOP_BUDGET_MS).
 *      The sweep stops ADMITTING new companies when the budget is spent and
 *      returns a real 200 reporting exactly how many were deferred to the next
 *      tick — instead of being killed mid-company with the response lost.
 *
 *   3. SHARDING (`?shard=N&shards=M`). The Action can split one sweep into
 *      several independently-timed calls, so the per-call budget stays
 *      comfortable as the enrolled-company count keeps growing. Every company
 *      lands in exactly one shard (see selectShard).
 *
 *   4. FAIRNESS ROTATION (#2137). A bounded budget plus a STABLE batch order
 *      means a shard whose batch is longer than its budget/concurrency can
 *      clear defers the exact same tail companies every single night,
 *      forever — not a crash, plain positional starvation, and it exactly
 *      explains #2137's "same handful of companies stuck `in_progress`,
 *      never reseeded" symptom. `rotateForFairness` changes which item the
 *      batch starts admitting from each day, so no company is permanently
 *      stuck past the cutoff (see concurrent-map.ts's doc comment).
 *
 * The Action's own `--max-time` is also raised past this route's budget so the
 * client can no longer time out before the server has finished and answered.
 */

import { NextRequest, NextResponse } from 'next/server'
import { listEnrolled, recordRun, listRecentRuns, recordRunHealth, syncEnrollmentOwnerKey } from '@/lib/build/loop-enrollment'
import { runNightlyLoop, buildNightlySeedDescription, type NightlyRunResult } from '@/lib/build/autonomous-loop'
import { appendAutoRunEvent } from '@/lib/build/auto-mode'
import { dispatchEventTitle } from '@/lib/build/auto-run-activity'
import { chatScopeKey } from '@/lib/build/chat-store'
import { createDocument, hasReportForDate, pruneDuplicateReports } from '@/lib/build/document-store'
import { buildDailyReport, dailyReportTitle } from '@/lib/build/document-prompts'
import { runMediaRoutines } from '@/lib/build/media-routine'
import { createTask, listTasks, updateTask, stageFromSwarmStatus } from '@/lib/build/task-store'
import { runTaskResolutions } from '@/lib/build/task-resolution-loop'
import { runObedienceBackfillSweep, runShowcaseObedienceBackfillSweep } from '@/lib/build/obedience-backfill'
import { runGiteaIssueBackfillSweep } from '@/lib/build/gitea-issue-backfill'
import { runCompletenessBackfillSweep, runShowcaseCompletenessBackfillSweep } from '@/lib/build/completeness-backfill'
import { runMetadataBackfillSweep } from '@/lib/build/metadata-backfill'
import { openIssueForNewTask } from '@/lib/build/task-resolver'
import { resolveApp } from '@/lib/build/app-registry'
import { runNightlyCommsOutreach } from '@/lib/build/comms-policy'
import { fetchPlanByEmail, type AdminPlanLookup } from '@/lib/ainative/admin-plan-lookup'
import { getAinativeApiKey } from '@/lib/build/env-keys'
import { normalizeTier } from '@/lib/ainative/plan'
import { mapWithConcurrency, selectShard, rotateForFairness } from '@/lib/build/concurrent-map'
import { assessSwarmHealth, readTaskStatus, hoursSince, MAX_TASKS_CHECKED, STALL_SLA_HOURS, type SwarmHealthVerdict } from '@/lib/build/swarm-task-health'
import { logger } from '@/lib/logger'
import type { LoopEnrollment } from '@/lib/build/loop-enrollment'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * How many companies' pipelines run at once. Exported so the cap the nightly
 * sweep actually depends on is directly assertable in tests rather than being
 * a magic number buried in a call.
 *
 * Eight, not more: each slot can hold a real LLM implementation call plus a
 * coverage run (coverage-runner's own timeout is 120s — see
 * task-resolution-loop.ts), so this is also a concurrent-load ceiling on
 * core, not just a local scheduling knob. Eight takes the ~77-company sweep
 * from serial to roughly an eighth of the wall clock, which is a large enough
 * margin under the budget below that a few slow companies no longer put the
 * whole run at risk.
 */
export const NIGHTLY_COMPANY_CONCURRENCY = Number(process.env.NIGHTLY_COMPANY_CONCURRENCY || 8)

/**
 * Per-company hard ceiling (#2223 follow-up) — mapWithConcurrency's own
 * `deadline` only stops ADMITTING a new company once the route's wall-clock
 * budget is spent; by its own documented design, "already-running items are
 * allowed to finish." That design only holds if every company's own
 * pipeline is itself bounded — it wasn't. Confirmed live: a manually
 * triggered run (2026-11-25, investigating #2223) started
 * (`count=100, batch=100, budgetMs=210000`), logged nothing else for 8+
 * minutes — past its own 210s admission budget — and the triggering request
 * never got a response at all (not even a 5xx; the connection just never
 * resolved). One company's pipeline step with no timeout of its own (a
 * network/LLM call missing an AbortSignal) can occupy its
 * mapWithConcurrency worker slot forever, and because `Promise.all` over
 * all workers cannot resolve until every slot does, that single stuck
 * company blocks the ENTIRE route's response — not just its own result —
 * indefinitely. No other per-step timeout in this pipeline (dispatch,
 * comms, media, task resolution) adds up to a bound on the company's TOTAL
 * time, so this needs its own explicit ceiling, same pattern as
 * coverage-runner.ts's 120s RUN_TIMEOUT_MS and task-resolution-loop.ts's
 * per-task deadline (#2105).
 *
 * Set well under NIGHTLY_COMPANY_CONCURRENCY workers' fair share of
 * nightlyLoopBudgetMs() (210s / a few sequential admissions per worker) so
 * a timed-out company frees its slot with room for the worker to pick up
 * more real work before the route's own deadline, rather than merely
 * capping the damage at exactly the budget boundary.
 */
function companyTimeoutMs(): number {
  return Number(process.env.NIGHTLY_COMPANY_TIMEOUT_MS || 90_000)
}

/** Thrown by runCompanyWithTimeout() when a company's pipeline exceeds companyTimeoutMs() — distinguishes a real hang from any other per-company error. */
export class CompanyTimeoutError extends Error {
  constructor(companyId: string, timeoutMs: number) {
    super(`company "${companyId}" exceeded its ${timeoutMs}ms pipeline ceiling — one or more steps never resolved`)
    this.name = 'CompanyTimeoutError'
  }
}

/**
 * Races runForCompany() against companyTimeoutMs() so one hung company can
 * never occupy a mapWithConcurrency worker slot forever. On timeout, throws
 * CompanyTimeoutError — mapWithConcurrency's own try/catch around worker()
 * already captures any throw as `{ done: true, error }` for that one item
 * and continues the batch, so this needs no change to concurrent-map.ts
 * itself, only an honest failure signal for THIS company.
 *
 * Deliberately does not abort whatever is still in flight inside
 * runForCompany() (no AbortController threaded through) — the real fix for
 * an individual hanging network call is giving THAT call its own
 * AbortSignal.timeout at its own call site; this is the backstop that keeps
 * the rest of tonight's run moving even when some such call is missing one,
 * not a replacement for giving every I/O call its own bound.
 */
async function runCompanyWithTimeout(
  e: LoopEnrollment,
  resolvePlanTier: (ownerKey: string | undefined) => Promise<string | null>,
  deadline: number | undefined,
  timeoutMs: number = companyTimeoutMs(),
): Promise<CompanyOutcome> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CompanyTimeoutError(e.companyId, timeoutMs)), timeoutMs)
  })
  try {
    return await Promise.race([runForCompany(e, resolvePlanTier, deadline), timeout])
  } finally {
    clearTimeout(timer!)
  }
}

/**
 * The route's self-imposed wall-clock budget for ADMITTING new companies —
 * deliberately well under `maxDuration` (300s) so in-flight companies have
 * room to finish, the response can be serialized, and the function is never
 * killed with its result lost. 210s leaves ~90s of headroom.
 *
 * Read at CALL time, not frozen at module scope: a top-level const captures
 * whatever the env was at first import, which both misses a real env change
 * without a full process restart and is untestable per-test (module import
 * happens once, before any beforeEach). Same lazy-read convention
 * lib/build/autonomous-loop.ts and media-schedule.ts already follow for
 * exactly this reason.
 */
function nightlyLoopBudgetMs(): number {
  return Number(process.env.NIGHTLY_LOOP_BUDGET_MS || 210_000)
}

/** Per-company outcome the sweep collects. */
interface CompanyOutcome {
  result: NightlyRunResult
  reportWritten: boolean
  mediaGenerated: number
  tasksAttempted: number
  tasksCompleted: number
  /** #1232 — real ship rate alongside coverage-pass rate; see runTaskResolutions(). */
  tasksMerged: number
  tasksRedeployed: number
  /** How many orphaned `in_progress` tasks were recovered this run — see task-resolution-loop.ts's isStaleInProgress. */
  tasksReaped: number
  /** #1914 — of tasksCompleted, how many had no test suite to verify against; see runTaskResolutions(). */
  tasksCompletedNoCoverage: number
  /** #2105 — attempted but ran out of this run's shared time budget before finishing; see runTaskResolutions()'s `deadline` param. Returned to `todo` for an immediate retry next run, not left `in_progress` for a day-later reap. */
  tasksDeferred: number
  commsSent: boolean
  stalled: boolean
}

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization')
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const startedAt = Date.now()
  const budgetMs = nightlyLoopBudgetMs()
  const deadline = startedAt + budgetMs

  // Read before the try block (pure URL parsing, cannot throw on its own)
  // so a crash during listEnrolled() or anything else below still lets the
  // catch block record WHICH shard went down, not just that one did.
  const params = new URL(request.url ?? 'https://localhost/').searchParams
  const rawShard = params.get('shard')
  const rawShards = params.get('shards')

  try {
    const enrolled = await listEnrolled()

    // Sharding (#1055): the Action may split the sweep across several smaller
    // calls. A malformed/out-of-range spec degrades to the whole list — see
    // selectShard; processing everyone is the safe failure mode for a nightly
    // cron, processing nobody would silently skip a night.
    // #2137 — rotate the batch's starting point by a day index, so a shard
    // whose batch doesn't fully fit this run's budget doesn't defer the SAME
    // tail companies every night forever (see concurrent-map.ts's doc
    // comment on rotateForFairness). Pure reordering: shard membership,
    // concurrency, and deadline semantics below are all unchanged.
    const dayIndex = Math.floor(startedAt / 86_400_000)
    const batch = rotateForFairness(selectShard(enrolled, rawShard, rawShards), dayIndex)
    const sharded = batch.length !== enrolled.length

    logger.info('Nightly autonomous loop starting', {
      count: enrolled.length, batch: batch.length, sharded,
      concurrency: NIGHTLY_COMPANY_CONCURRENCY, budgetMs,
    })

    // #908 (epic #900): plan-tier-aware nightly backlog throughput. This cron
    // has no founder session to resolve a plan from (resolveActivePlan()
    // needs one — see task-resolution-loop.ts's doc comment), so plan tier is
    // looked up by owner email via the same admin-scoped, offline-safe path
    // lib/build/loop-backfill.ts already established for this exact gap
    // (fetchPlanByEmail → normalizeTier). Cached per owner email: one founder
    // commonly owns several enrolled companies, so this keeps the sweep to
    // ~N core calls for N distinct owners rather than one per company.
    //
    // #1055: the cache now stores the in-flight PROMISE, not the resolved
    // value. With the sweep parallelized, several companies owned by the same
    // founder start at the same instant, so a resolved-value cache would miss
    // every time (nothing is in it yet) and fire N duplicate core lookups for
    // one owner — quietly undoing the very saving the cache was added for.
    const planCache = new Map<string, Promise<AdminPlanLookup>>()
    async function resolvePlanTier(ownerKey: string | undefined): Promise<string | null> {
      const email = (ownerKey || '').trim().toLowerCase()
      // A guest scope key (see deriveOwnerKey) is never a real account email —
      // skip the lookup entirely and let maxTasksForTier degrade to free-tier.
      if (!email || !email.includes('@')) return null
      let pending = planCache.get(email)
      if (!pending) {
        pending = fetchPlanByEmail(email).catch(
          (err: unknown): AdminPlanLookup => ({
            plan: null, email: null, verified: false,
            reason: `threw:${err instanceof Error ? err.name : 'unknown'}`,
          }),
        )
        planCache.set(email, pending)
      }
      const lookup = await pending
      // verified:false must never be treated as a real tier — degrade to the
      // free-tier limit (maxTasksForTier's own null/undefined handling), same
      // invariant loop-backfill.ts's toActivePlan() enforces for enrollment.
      if (!lookup.verified) return null
      return normalizeTier(lookup.plan)
    }

    const outcomes = await mapWithConcurrency(
      batch,
      NIGHTLY_COMPANY_CONCURRENCY,
      (e) => runCompanyWithTimeout(e, resolvePlanTier, deadline),
      { deadline },
    )

    const completed = outcomes.filter((o) => o.done)
    const deferred = outcomes.length - completed.length
    const results = completed.map((o) => o.value?.result).filter((r): r is NightlyRunResult => Boolean(r))

    const dispatched = results.filter((r) => r.status === 'dispatched').length
    const failedCompanies = completed.filter((o) => o.error).length
    const reportsWritten = completed.filter((o) => o.value?.reportWritten).length
    const mediaGenerated = completed.reduce((n, o) => n + (o.value?.mediaGenerated || 0), 0)
    const tasksAttempted = completed.reduce((n, o) => n + (o.value?.tasksAttempted || 0), 0)
    const tasksCompleted = completed.reduce((n, o) => n + (o.value?.tasksCompleted || 0), 0)
    const tasksMerged = completed.reduce((n, o) => n + (o.value?.tasksMerged || 0), 0)
    const tasksRedeployed = completed.reduce((n, o) => n + (o.value?.tasksRedeployed || 0), 0)
    const tasksReaped = completed.reduce((n, o) => n + (o.value?.tasksReaped || 0), 0)
    const tasksCompletedNoCoverage = completed.reduce((n, o) => n + (o.value?.tasksCompletedNoCoverage || 0), 0)
    const tasksDeferred = completed.reduce((n, o) => n + (o.value?.tasksDeferred || 0), 0)
    const commsSent = completed.filter((o) => o.value?.commsSent).length
    const stalledCompanies = completed.filter((o) => o.value?.stalled).length

    const elapsedMs = Date.now() - startedAt
    const budgetExhausted = deferred > 0

    // #1055 — operator-visible aggregate. `stalledCompanies` is the number
    // that was previously invisible everywhere: companies whose dispatched
    // tasks are accepted by core's swarm and then never finish. A non-zero
    // value here means the swarm's own executor needs attention; this route is
    // doing its job correctly either way.
    logger.info('Nightly autonomous loop complete', {
      dispatched, total: results.length, processed: completed.length, deferred,
      failedCompanies, reportsWritten, mediaGenerated, tasksAttempted, tasksCompleted,
      tasksMerged, tasksRedeployed, tasksReaped, tasksCompletedNoCoverage, tasksDeferred,
      commsSent, stalledCompanies, elapsedMs, budgetExhausted,
    })
    if (stalledCompanies > 0) {
      logger.warn('Nightly loop: companies with a stalled agent swarm', {
        stalledCompanies, of: completed.length,
      })
    }
    if (tasksReaped > 0) {
      // A non-zero reap count means a PRIOR run was killed mid-resolution
      // (task-resolution-loop.ts's isStaleInProgress) — worth its own log
      // line so this doesn't just blend into the aggregate above.
      logger.warn('Nightly loop: recovered orphaned in_progress tasks from a prior crashed/killed run', {
        tasksReaped,
      })
    }

    // Recurring obedience-gate backfill (closes the #2238/#1954/#2192-class
    // gap: checkObedience() only ever ran at chat-generation time, #1140's
    // chat-ws createTask() call included — so a company whose last chat turn
    // predates that fix, or that simply hasn't had a new turn since a real
    // compliance gap appeared (a waitlist/visitor-tracking form that silently
    // drops every real signup), sat with the gap live and untracked
    // indefinitely. lib/build/obedience-backfill.ts already has a safe,
    // idempotent, capped sweep for this (MAX_TASKS_FILED_PER_RUN) — it was
    // only ever invoked by hand via scripts/backfill-obedience-gate-tasks.ts.
    // Scoped to THIS shard's own batch, so the existing 4 staggered daily
    // shards keep covering the whole enrolled registry once a day, same
    // cadence as everything else in this route. Best-effort: a failure here
    // must never fail the rest of the nightly loop (same posture as the
    // comms/media/report steps inside runForCompany()).
    let obedienceBackfill: { checked: number; gapsFound: number; tasksFiled: number; failed: number } = {
      checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0,
    }
    try {
      const sweep = await runObedienceBackfillSweep({
        dryRun: false,
        onlySlugs: batch.map((e) => e.companyId),
      })
      obedienceBackfill = {
        checked: sweep.checked, gapsFound: sweep.gapsFound, tasksFiled: sweep.tasksFiled, failed: sweep.failed,
      }
      if (sweep.tasksFiled > 0) {
        logger.warn('Nightly loop: obedience-gate backfill filed new compliance-gap tasks', obedienceBackfill)
      }
    } catch (err) {
      logger.warn('Nightly loop: obedience-gate backfill sweep failed', { err: (err as Error)?.message })
    }

    // Gitea-issue backfill (#2726): `runGiteaIssueBackfillSweep()`
    // (lib/build/gitea-issue-backfill.ts) was written, tested and
    // safety-gated (dry-run default, capped, idempotent) specifically to
    // repair backlog tasks stuck with `giteaIssueNumber: null` forever
    // (#2660), but — unlike its sibling `runObedienceBackfillSweep` right
    // above — it was never actually invoked from any scheduled path, only
    // by hand via scripts/backfill-gitea-issue-numbers.ts. Live confirmation
    // (#2726): aerosol/flashpoint/dwello each show 0 real Gitea issues
    // across 1600-2000+ tasks, including hundreds marked `completed` — the
    // founder's own Gitea repo shows no backlog at all for the great
    // majority of work done on their app. Same scoping/cadence/best-effort
    // posture as the obedience-gate backfill above (this shard's own batch,
    // never fails the rest of the nightly loop).
    let giteaIssueBackfill: { checked: number; gapsFound: number; issuesOpened: number; failed: number } = {
      checked: 0, gapsFound: 0, issuesOpened: 0, failed: 0,
    }
    try {
      const sweep = await runGiteaIssueBackfillSweep({
        dryRun: false,
        onlySlugs: batch.map((e) => e.companyId),
      })
      giteaIssueBackfill = {
        checked: sweep.checked, gapsFound: sweep.gapsFound, issuesOpened: sweep.issuesOpened, failed: sweep.failed,
      }
      if (sweep.issuesOpened > 0) {
        logger.warn('Nightly loop: Gitea-issue backfill opened issues for previously-untracked tasks', giteaIssueBackfill)
      }
    } catch (err) {
      logger.warn('Nightly loop: Gitea-issue backfill sweep failed', { err: (err as Error)?.message })
    }

    // Showcase obedience-gate backfill (overnight-loop finding, follow-up to
    // #2126/#1954): `runShowcaseObedienceBackfillSweep()`
    // (lib/build/obedience-backfill.ts) checks the SAME real `checkObedience()`
    // compliance gate as `runObedienceBackfillSweep` above, but against
    // anonymous/unregistered `/showcase` generations instead of the enrolled
    // registry — these never go through `registerApp()`, so the registry
    // sweep above structurally cannot see them even though `/showcase` links
    // real visitors to their live `/build/{slug}` pages. Confirmed live: a
    // random showcase sample found real generated apps missing BOTH the
    // mandatory visitor-tracking beacon and (for one without a waitlist form
    // at all) any `/api/db` write whatsoever — and the sweep that exists
    // specifically to catch this was, like `runGiteaIssueBackfillSweep`
    // before #2726, never invoked from any scheduled path, only by hand via
    // `scripts/backfill-obedience-gate-tasks.ts --showcase`.
    //
    // Unlike the two sweeps above, this one has no per-shard batch to scope
    // to — it walks `listAllGenerations()` directly, not `listEnrolled()` —
    // so running it from every staggered shard would repeat the same
    // whole-table sweep up to 4x a day for no benefit. Restrict it to the
    // shard that owns index 0 (or the single unsharded run) to keep the
    // "once a day" cadence the other recurring backfills already have.
    // Same best-effort posture: a failure here must never fail the rest of
    // the nightly loop.
    //
    // #2760-class fix: this used to defer to the registry sweep above for
    // EVERY registered company (`if (entry) continue`), but that sweep is
    // itself scoped to `listEnrolled()` — "Hire the swarm" enrollment, a
    // separate action from registration. A company that is registered,
    // verified and publicly live on /build/{slug} but never enrolled in the
    // nightly loop was therefore invisible to BOTH sweeps forever (confirmed
    // live on ridgeline/groundwork/lumeo/shiphive and others — registered
    // months ago, zero backlog tasks ever). Passing the full enrolled set
    // lets the showcase sweep defer ONLY for companies the registry sweep
    // will actually reach, and pick up every other registered company
    // itself, routed to its real owner/gitOrg (see obedience-backfill.ts).
    let showcaseObedienceBackfill: { checked: number; gapsFound: number; tasksFiled: number; failed: number } = {
      checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0,
    }
    if (!sharded || Number(rawShard) === 0) {
      try {
        const sweep = await runShowcaseObedienceBackfillSweep({
          dryRun: false,
          enrolledSlugs: new Set(enrolled.map((e) => e.companyId)),
        })
        showcaseObedienceBackfill = {
          checked: sweep.checked, gapsFound: sweep.gapsFound, tasksFiled: sweep.tasksFiled, failed: sweep.failed,
        }
        if (sweep.tasksFiled > 0) {
          logger.warn('Nightly loop: showcase obedience-gate backfill filed new compliance-gap tasks', showcaseObedienceBackfill)
        }
      } catch (err) {
        logger.warn('Nightly loop: showcase obedience-gate backfill sweep failed', { err: (err as Error)?.message })
      }
    }

    // Completeness-gate backlog backfill (overnight-loop finding, sibling of
    // the obedience-gate backfill above): `runCompletenessBackfillSweep()`
    // (lib/build/completeness-backfill.ts) re-runs the real
    // findMissingLocalImports()/findUndeclaredJsxComponents()/
    // findTruncatedFiles()/validateJavaScriptCode() detectors against a
    // company's CURRENT durable code — catching a truncated file, a missing
    // local import, or an undeclared JSX tag that predates this gate's
    // rollout (or any code path that doesn't re-check it) and would
    // otherwise sit broken indefinitely with zero backlog task. Like
    // `runObedienceBackfillSweep` above, this sweep was only ever invoked by
    // hand via scripts/backfill-completeness-gate-tasks.ts, never from any
    // scheduled path. Same scoping/cadence/best-effort posture (this shard's
    // own batch, never fails the rest of the nightly loop).
    let completenessBackfill: { checked: number; gapsFound: number; tasksFiled: number; failed: number } = {
      checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0,
    }
    try {
      const sweep = await runCompletenessBackfillSweep({
        dryRun: false,
        onlySlugs: batch.map((e) => e.companyId),
      })
      completenessBackfill = {
        checked: sweep.checked, gapsFound: sweep.gapsFound, tasksFiled: sweep.tasksFiled, failed: sweep.failed,
      }
      if (sweep.tasksFiled > 0) {
        logger.warn('Nightly loop: completeness-gate backfill filed new tasks', completenessBackfill)
      }
    } catch (err) {
      logger.warn('Nightly loop: completeness-gate backfill sweep failed', { err: (err as Error)?.message })
    }

    // Metadata-freshness backlog backfill (overnight-loop finding, sibling of
    // the completeness-gate backfill above): `runMetadataBackfillSweep()`
    // (lib/build/metadata-backfill.ts) re-runs checkMetadataFreshness()
    // against a company's CURRENT `/app/layout.tsx`, catching a broken
    // `<title>`/OG/Twitter metadata block left over from a since-fixed
    // generator bug (#1952/#2024) that a company generated before the fix
    // (and not regenerated since) never gets re-checked for otherwise. Same
    // posture as every sweep above: was only ever invoked by hand via
    // scripts/backfill-metadata-gate-tasks.ts, scoped to this shard's own
    // batch, best-effort.
    let metadataBackfill: { checked: number; gapsFound: number; tasksFiled: number; failed: number } = {
      checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0,
    }
    try {
      const sweep = await runMetadataBackfillSweep({
        dryRun: false,
        onlySlugs: batch.map((e) => e.companyId),
      })
      metadataBackfill = {
        checked: sweep.checked, gapsFound: sweep.gapsFound, tasksFiled: sweep.tasksFiled, failed: sweep.failed,
      }
      if (sweep.tasksFiled > 0) {
        logger.warn('Nightly loop: metadata-freshness backfill filed new tasks', metadataBackfill)
      }
    } catch (err) {
      logger.warn('Nightly loop: metadata-freshness backfill sweep failed', { err: (err as Error)?.message })
    }

    // Showcase completeness-gate backfill (overnight-loop finding, sibling of
    // the showcase obedience-gate backfill above):
    // `runShowcaseCompletenessBackfillSweep()` (lib/build/completeness-backfill.ts)
    // checks the SAME completeness detectors against anonymous/unregistered
    // `/showcase` generations, which the registry sweep above structurally
    // cannot see. No per-shard batch to scope to (walks listAllGenerations()
    // directly), so — same as the showcase obedience-gate backfill — restrict
    // it to the shard that owns index 0 (or the single unsharded run) to keep
    // the "once a day" cadence the other recurring backfills already have.
    let showcaseCompletenessBackfill: { checked: number; gapsFound: number; tasksFiled: number; failed: number } = {
      checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0,
    }
    if (!sharded || Number(rawShard) === 0) {
      try {
        const sweep = await runShowcaseCompletenessBackfillSweep({ dryRun: false })
        showcaseCompletenessBackfill = {
          checked: sweep.checked, gapsFound: sweep.gapsFound, tasksFiled: sweep.tasksFiled, failed: sweep.failed,
        }
        if (sweep.tasksFiled > 0) {
          logger.warn('Nightly loop: showcase completeness-gate backfill filed new tasks', showcaseCompletenessBackfill)
        }
      } catch (err) {
        logger.warn('Nightly loop: showcase completeness-gate backfill sweep failed', { err: (err as Error)?.message })
      }
    }

    // #1130: give this aggregate a persisted home, not just the log line
    // above and the HTTP response below — neither reachable once Railway cron
    // (not a GitHub Actions matrix) is what's calling this route.
    await recordRunHealth({
      shardIndex: sharded ? Number(rawShard) : null,
      shardCount: sharded ? Number(rawShards) : null,
      enrolled: enrolled.length,
      processed: completed.length,
      deferred,
      budgetExhausted,
      dispatched,
      failed: failedCompanies,
      tasksAttempted,
      tasksCompleted,
      tasksMerged,
      tasksRedeployed,
      tasksReaped,
      tasksCompletedNoCoverage,
      tasksDeferred,
      stalledCompanies,
      elapsedMs,
    })

    return NextResponse.json({
      ok: true,
      enrolled: enrolled.length,
      processed: completed.length,
      deferred,
      budgetExhausted,
      elapsedMs,
      concurrency: NIGHTLY_COMPANY_CONCURRENCY,
      shard: sharded ? { index: Number(rawShard), count: Number(rawShards) } : null,
      dispatched,
      failed: failedCompanies,
      reportsWritten,
      mediaGenerated,
      tasksAttempted,
      tasksCompleted,
      tasksMerged,
      tasksRedeployed,
      tasksReaped,
      tasksCompletedNoCoverage,
      tasksDeferred,
      commsSent,
      stalledCompanies,
      obedienceBackfill,
      giteaIssueBackfill,
      showcaseObedienceBackfill,
      completenessBackfill,
      metadataBackfill,
      showcaseCompletenessBackfill,
      results,
    })
  } catch (error) {
    logger.error('Nightly autonomous loop failed', error as Error)

    // Real gap (#1141 follow-up): this catch previously returned 500 with
    // no call to recordRunHealth() at all -- a shard that crashes outright
    // (not merely degraded: budget-exhausted, stalled companies, etc, all
    // captured by the success path above) left ZERO trace in the run-health
    // history. A human reading listRecentRunHealth()/the #1142 health API
    // would see only ever-healthy-looking runs and have no way to tell a
    // totally silent, never-even-started shard apart from one that simply
    // never fired. Record what's known (shard identity, elapsed time) with
    // crashed: true so a true crash is visible instead of invisible.
    await recordRunHealth({
      shardIndex: rawShard !== null ? Number(rawShard) : null,
      shardCount: rawShards !== null ? Number(rawShards) : null,
      enrolled: 0,
      processed: 0,
      deferred: 0,
      budgetExhausted: false,
      dispatched: 0,
      failed: 0,
      tasksAttempted: 0,
      tasksCompleted: 0,
      tasksMerged: 0,
      tasksRedeployed: 0,
      tasksReaped: 0,
      tasksCompletedNoCoverage: 0,
      tasksDeferred: 0,
      stalledCompanies: 0,
      elapsedMs: Date.now() - startedAt,
      crashed: true,
      errorMessage: error instanceof Error ? error.message : String(error),
    })

    return NextResponse.json({ error: 'Nightly loop failed' }, { status: 500 })
  }
}

/**
 * The full per-company pipeline — unchanged in behaviour and order from the
 * serial version, just extracted so the worker pool can run several companies
 * at once. Every inner step keeps its original best-effort posture: a hiccup
 * in comms, the report, media, the backlog seed, or task resolution must never
 * break the rest of THIS company's pipeline, and (now via the pool's own
 * error capture) never the other companies' either.
 */
async function runForCompany(
  e: LoopEnrollment,
  resolvePlanTier: (ownerKey: string | undefined) => Promise<string | null>,
  deadline?: number,
): Promise<CompanyOutcome> {
  // #2325 — a same-process approximation of runCompanyWithTimeout()'s own
  // independent companyTimeoutMs() race, which starts ticking the instant
  // THIS function is called (skew between the two is just the synchronous
  // call overhead, negligible). Needed below so task admission can respect
  // the tighter per-company ceiling, not only the much looser route-wide
  // `deadline` — see the doc comment at the task-resolution call site.
  const companyDeadline = Date.now() + companyTimeoutMs()

  const outcome: CompanyOutcome = {
    result: { companyId: e.companyId, briefing: null, taskId: null, status: 'error', detail: 'not run' },
    reportWritten: false, mediaGenerated: 0, tasksAttempted: 0, tasksCompleted: 0,
    tasksMerged: 0, tasksRedeployed: 0, tasksReaped: 0, tasksCompletedNoCoverage: 0,
    tasksDeferred: 0,
    commsSent: false, stalled: false,
  }

  // Best-effort: a registry lookup hiccup must never block dispatch — the
  // task still runs, it just surfaces no Gitea link in its result (core#8656).
  const registryEntry = await resolveApp(e.companyId).catch(() => null)

  // #2291 — self-heal a stale enrollment `ownerKey` THIS run, instead of
  // waiting on a human to re-run scripts/backfill-enrollment-ownerkey.ts.
  // syncEnrollmentOwnerKey() (#2113/#2114) already closes this gap going
  // forward for register-app/subscription-verify/provision, and a one-shot
  // sweep closes it retroactively for companies already stuck — but
  // ownership can still drift through some OTHER path between sweeps, and
  // every per-company step below (media routine, backlog seed, and most
  // importantly runTaskResolutions()) is gated behind `if (ownerKey)` and
  // scoped by `chatScopeKey(ownerKey, e.companyId)`. A stale key there
  // either skips that work entirely or does it under the WRONG scope —
  // invisible to any task filed against the company's real, CURRENT
  // ownerEmail scope. Confirmed live (#2291): capstone/coppice/funnelr/
  // fieldwright's #2108-filed compliance tasks sat in `todo` with ZERO
  // resolution attempts for 14 days, the exact shape this produces.
  // `registryEntry.ownerEmail` (the registry's own source of truth) wins
  // whenever it resolves and differs from the enrollment's `ownerKey` — the
  // REST of this run uses the corrected value immediately, not just the
  // next one; the sync write itself is best-effort (a failure just leaves
  // the stored row stale for next time, never worse than before this fix).
  const registryOwnerEmail = (registryEntry?.ownerEmail || '').trim().toLowerCase()
  const effectiveOwnerKey = registryOwnerEmail || e.ownerKey
  if (registryOwnerEmail && registryOwnerEmail !== (e.ownerKey || '').trim().toLowerCase()) {
    await syncEnrollmentOwnerKey(e.companyId, registryOwnerEmail).catch(() => {})
  }

  const r = await runNightlyLoop({
    companyId: e.companyId, companyName: e.companyName, track: e.track, goal: e.goal,
    giteaRepoUrl: registryEntry?.gitRepoUrl,
  })
  outcome.result = r
  await recordRun(e.companyId, r.taskId, r.status)

  // Founder comms outreach (#742) — the policy layer that decides
  // whether tonight's run is worth proactively emailing the founder
  // about at all. Runs the SAME decision (real signal, frequency cap,
  // opt-out) regardless of the swarm-dispatch outcome above; see
  // lib/build/comms-policy.ts for the full policy writeup. Best-effort:
  // a comms hiccup must never break the rest of this company's pipeline
  // or the loop over other companies.
  try {
    const comms = await runNightlyCommsOutreach(e.companyId, e.companyName, r)
    if (comms.status === 'sent') outcome.commsSent = true
  } catch (err) {
    logger.warn('Nightly comms outreach failed', { companyId: e.companyId, err: (err as Error)?.message })
  }

  // Event trail (#340): when an Auto Mode run is ACTIVE for this company,
  // append this dispatch to its recentEvents ring so the founder's Live
  // dashboard shows the run's real activity. No-op for plain nightly
  // enrollments (appendAutoRunEvent only writes to an active run).
  if (r.status !== 'skipped') {
    await appendAutoRunEvent(e.companyId, {
      ts: new Date().toISOString(),
      title: dispatchEventTitle({ track: e.track, taskId: r.taskId }),
      status: r.status === 'dispatched' ? 'dispatched' : 'failed',
    }).catch(() => {})
  }

  // #1055 — read back what the swarm ACTUALLY did with this company's recent
  // dispatched task ids, so the report below can tell the aggregate truth
  // instead of only this run's dispatch status. The swarm's executor is
  // core's (see lib/build/swarm-task-health.ts); this is a read of its real
  // task-status endpoint, and every failure mode degrades to "not assessed"
  // rather than to a fabricated verdict in either direction.
  let swarmHealth: SwarmHealthVerdict | null = null
  try {
    const recent = await listRecentRuns(e.companyId, MAX_TASKS_CHECKED)
    const refs = recent
      .filter((run) => run.lastTaskId)
      .map((run) => ({ taskId: String(run.lastTaskId), dispatchedAt: run.lastRunAt || new Date().toISOString() }))
    if (refs.length) {
      swarmHealth = await assessSwarmHealth(refs)
      outcome.stalled = Boolean(swarmHealth?.stalled)
    }
  } catch (err) {
    logger.warn('Swarm health check failed', { companyId: e.companyId, err: (err as Error)?.message })
    swarmHealth = null
  }

  // Append a dated daily operational report to the company's Documents library
  // (#64 req 4). Grounded ENTIRELY in this run's REAL result (task id, status,
  // briefing, detail) — never fabricated. Best-effort: a persistence hiccup
  // must not break the loop. Keyed to the same {owner, company} scope the
  // Documents panel reads (falls back to companyId-only for pre-#64 enrollments).
  //
  // IDEMPOTENCY (real bug: "Daily Operational Report — Sep 5, 2026" appeared
  // 10x): the primary fix is deduping the enrollment list itself so a company
  // is iterated once per run (loop-enrollment.ts `dedupeByCompany`), but this
  // is a second, independent layer — skip the write entirely if a 'daily'
  // report already exists for THIS scope on today's calendar date, so a
  // duplicate dispatch (a manual workflow_dispatch re-run, a future caller
  // that re-triggers this route same-day) still can't double-write.
  if (effectiveOwnerKey) {
    try {
      const runAt = new Date().toISOString()
      const scopeKey = chatScopeKey(effectiveOwnerKey, e.companyId)
      const alreadyReported = await hasReportForDate(scopeKey, 'daily', runAt)
      if (!alreadyReported) {
        const input = {
          companyName: e.companyName,
          runAt,
          taskId: r.taskId,
          status: r.status,
          briefing: r.briefing,
          detail: r.detail,
          // #1055 — the aggregate swarm verdict. See document-prompts.ts.
          swarmHealth,
        }
        const doc = await createDocument(scopeKey, {
          title: dailyReportTitle(input),
          content: buildDailyReport(input),
          type: 'daily',
        })
        if (doc) outcome.reportWritten = true
      }
      // Self-healing cleanup (real bug: 20 duplicate reports landed in one
      // scope for a single company BEFORE hasReportForDate existed, and
      // nothing ever retroactively collapsed them — the write-time guard
      // only stops NEW duplicates). Runs every pass, alongside the guard
      // above, so any stray duplicate (this backlog, or a future one from
      // a cause not yet found) self-heals on the very next nightly tick
      // instead of silently accumulating forever. Best-effort: never
      // blocks the loop.
      await pruneDuplicateReports(scopeKey).catch(() => {})
    } catch (err) {
      logger.warn('Daily report append failed', { companyId: e.companyId, err: (err as Error)?.message })
    }
  }

  // Media routine (#54): alongside the swarm dispatch, run any DUE on-brand
  // media routines for this company and persist the assets to its own storage.
  // Best-effort + fully gated: inert (no-op) when media generation isn't
  // configured, and a hiccup here must never break the nightly loop.
  //
  // BRAND GROUNDING (real bug — off-brand auto-generated images): this used to
  // pass ONLY companyName, so buildBrandPrompt() had no tagline, no brand
  // color, and — most importantly — no idea/business-description at all for
  // every auto-fired (Once/Daily/Weekly/Monthly) media routine, which is
  // exactly what produced a generic, ungrounded stock-photo image for a real
  // company ("Beacon"). What IS durably persisted and was being silently
  // dropped is the registry entry's tagline + brand color (set at
  // registration / brand step) — resolving it here grounds the recurring
  // prompt in the founder's real brand tagline and color instead of a bare
  // company name every time.
  //
  // REMAINING GAP (flagged honestly, not worked around): the company's real
  // `idea` text is only ever held in front-end React state (Live.tsx
  // `state.idea`) and is never persisted server-side against the company's
  // slug/registry entry — so a nightly, server-only cron genuinely has no
  // durable source to read it from. `LoopEnrollment.goal` looked like a
  // plausible substitute but is NOT: Live.tsx wires it as
  // `goal: state.answers?.privacy` (a leftover from an unrelated onboarding
  // question, not the idea) — using it here would inject wrong/misleading
  // content into the prompt, worse than leaving it empty. Passing real idea
  // grounding through to the nightly loop needs a real fix (persist `idea` on
  // the app registry at registration time) — out of scope for this prompt-
  // leak fix; tracked as a follow-up rather than silently faked here.
  if (effectiveOwnerKey) {
    try {
      const scopeKey = chatScopeKey(effectiveOwnerKey, e.companyId)
      const app = await resolveApp(e.companyId).catch(() => null)
      const m = await runMediaRoutines(scopeKey, {
        companyName: e.companyName,
        tagline: app?.tagline,
        color: app?.color,
      })
      outcome.mediaGenerated += m.generated
    } catch (err) {
      logger.warn('Media routine run failed', { companyId: e.companyId, err: (err as Error)?.message })
    }

    // Backlog seeding (#898): runTaskResolutions() below only resolves
    // tasks that ALREADY exist with stage:'todo' — nothing in the nightly
    // loop ever created one, so the swarm dispatch above and the real
    // implement→Gitea-commit→coverage-verify pipeline (task-resolver.ts)
    // were two working but completely disconnected systems. Seed a real
    // todo task from the SAME description already sent to the swarm, so
    // there is something concrete for the resolver to actually implement.
    //
    // 'app' track: the resolver's pipeline commits a code diff to the
    // company's Gitea repo and coverage-gates it — meaningful for an app's
    // "bug fix / UX polish / small feature" description.
    //
    // IDEMPOTENT: skip if this company already has an unresolved nightly
    // task (todo or in_progress, source:'recurring') so a slow/failing
    // resolver doesn't accumulate a new duplicate every night — same
    // pattern as hasReportForDate above, applied to the task queue
    // instead of the documents list.
    if (e.track === 'app') {
      try {
        const scopeKey = chatScopeKey(effectiveOwnerKey, e.companyId)
        const existing = await listTasks(scopeKey)
        const hasUnresolved = existing.some(
          (t) => t.source === 'recurring' && (t.stage === 'todo' || t.stage === 'in_progress'),
        )
        if (!hasUnresolved) {
          // PRD feature priority (#901, epic #900): prefer naming the
          // company's real highest-priority (P0 else P1 else P2) PRD
          // feature over the generic "ship the highest-leverage thing"
          // prose, when that company has a `prd` document in its scope.
          // Falls back to buildTaskDescription() (today's behavior, and
          // still the universal case until #532's write-side lands) with
          // no regression — see autonomous-loop.ts's buildNightlySeedDescription().
          const detail = await buildNightlySeedDescription(
            scopeKey,
            { companyId: e.companyId, companyName: e.companyName, track: e.track, goal: e.goal },
            r.briefing,
          )
          const created = await createTask(scopeKey, {
            title: `Nightly backlog: ${e.companyName}`,
            detail,
            stage: 'todo',
            source: 'recurring',
          })
          // #1928 — open this task's Gitea issue now, not only if/when a
          // future nightly run's resolveTask() happens to reach it (a
          // hobbyist/pro-tier company's nightly task cap means most
          // recurring seed tasks never get there at all).
          if (created) {
            const seedApp = await resolveApp(e.companyId).catch(() => null)
            await openIssueForNewTask(scopeKey, seedApp?.gitOrg, e.companyId, created)
          }
        }
      } catch (err) {
        logger.warn('Nightly backlog task seed failed', { companyId: e.companyId, err: (err as Error)?.message })
      }
    } else if (e.track === 'company') {
      // #1521 — 'company' track had NO backlog visibility at all: the swarm
      // dispatch above (dispatchSwarmTask → runNightlyLoop) IS real work —
      // real task_id, real agent_types ['architect','data','docs'] — but
      // nothing ever recorded it as a build_tasks row, so a company-track
      // founder's Live dashboard / Tasks panel showed an empty backlog every
      // night even while Cody was genuinely working. Confirmed live: every
      // enrolled company-track company (paid and free) has real nightly
      // run-event history with status:'dispatched', going back weeks — the
      // work was never missing, only its visibility.
      //
      // Unlike 'app' track, there is no separate resolver pipeline to pick
      // this up later — the swarm dispatch already happened above, in THIS
      // same request. So: (1) first, true up LAST night's row (if one
      // exists and carries a real swarm task_id) to its real current stage
      // via the same core status-read endpoint swarmHealth already used
      // this run, so a founder sees real todo→in_progress→completed/failed
      // transitions across nights instead of a pile of rows stuck at
      // 'in_progress' forever; (2) then seed tonight's row already
      // reflecting what just happened (stage from r.status, same
      // stageFromSwarmStatus() mapping app/api/build/swarm/route.ts already
      // uses for this exact swarm-dispatch-outcome → BuildTask-stage shape).
      try {
        const scopeKey = chatScopeKey(effectiveOwnerKey, e.companyId)
        const existing = await listTasks(scopeKey)
        const priorUnresolved = existing.find(
          (t) => t.source === 'recurring' && t.taskId && (t.stage === 'todo' || t.stage === 'in_progress'),
        )

        // Step 1: true up last night's row (if any) to its real current stage.
        let priorStageAfterUpdate = priorUnresolved?.stage ?? null
        const key = getAinativeApiKey()
        if (priorUnresolved && key) {
          const state = await readTaskStatus(
            { taskId: String(priorUnresolved.taskId), dispatchedAt: priorUnresolved.updatedAt },
            key,
          ).catch(() => null)
          const resolvedStage = state ? stageFromSwarmStatus(state.status) : null

          // #2132/#2137 — core's own status endpoint reporting `unknown` (a
          // timeout, a non-OK response, or a task_id core can no longer
          // resolve) maps via stageFromSwarmStatus() to 'in_progress' —
          // identical to "still genuinely running" — and a readTaskStatus
          // failure (caught above to `null`) leaves `resolvedStage` at
          // `null`, falling through to that same unresolved state. With no
          // give-up, a single permanently-unresolvable task_id freezes this
          // company's nightly backlog FOREVER: every future run re-checks
          // the same taskId, gets the same non-answer, and step 2 below
          // never seeds a fresh row. Confirmed live: tidemark has been stuck
          // `in_progress` since 2026-11-15 (3+ nights and counting); wrench
          // resumed once per #2132's own table, then froze again the very
          // next cycle the same way — see #2132's comment thread. Give up,
          // honestly, once the row has been unresolved for STALL_SLA_HOURS —
          // the SAME threshold assessSwarmHealth() already uses to call this
          // a founder-facing stall, so this isn't a new arbitrary number,
          // and a company is never blocked past the point this codebase
          // already considers the task dead. The founder's TasksPanel gets a
          // real `failed` with an honest reason instead of a silent,
          // permanent freeze, and tonight's cycle can seed fresh work
          // instead of waiting forever on a task_id that may never resolve.
          const stillUnresolved = resolvedStage == null || resolvedStage === 'todo' || resolvedStage === 'in_progress'
          const priorAgeHours = hoursSince(priorUnresolved.updatedAt || priorUnresolved.createdAt || '')
          const giveUp = stillUnresolved && priorAgeHours >= STALL_SLA_HOURS

          const realStage = giveUp ? 'failed' : resolvedStage
          if (realStage != null && realStage !== priorUnresolved.stage) {
            // #2276 — a GENUINE core-reported failure (stageFromSwarmStatus()
            // mapping state.status, e.g. "error"/"cancelled", straight to
            // 'failed'/'rejected') used to write only `{ stage: realStage }`
            // here, with no `output` at all — the one stage:'failed' write
            // site in this codebase that discarded its own reason instead of
            // recording it (every other one, including the giveUp branch
            // right below, always attaches a human-readable output).
            // Confirmed live: shingle/silo/pathly's failed rows are ~90%+
            // missing `output` entirely, making a genuine core failure
            // indistinguishable from any other silent gap. `state` is always
            // set here when `giveUp` is false and `realStage` is a terminal
            // stage (resolvedStage only comes from `stageFromSwarmStatus(state.status)`).
            const output = giveUp
              ? `Gave up after ${Math.round(priorAgeHours)}h — core's swarm status endpoint never confirmed this task finished. This task was not completed; it will need to be re-queued to retry.`
              : (realStage === 'failed' || realStage === 'rejected') && state
                ? `Core's swarm reported this task as "${state.status}"${state.detail ? ` (${state.detail})` : ''} — it did not complete. This task was not completed; it will need to be re-queued to retry.`
                : undefined
            await updateTask(scopeKey, priorUnresolved.id, {
              stage: realStage,
              ...(output ? { output } : {}),
            })
          }
          if (realStage != null) priorStageAfterUpdate = realStage
        }

        // Step 2: seed tonight's row — only once the prior one has actually
        // finished (completed/failed/rejected), same no-duplicate-while-
        // unresolved guard the app-track branch uses above.
        const priorStillUnresolved = priorStageAfterUpdate === 'todo' || priorStageAfterUpdate === 'in_progress'
        if (!priorStillUnresolved && r.status === 'dispatched' && r.taskId) {
          const detail = await buildNightlySeedDescription(
            scopeKey,
            { companyId: e.companyId, companyName: e.companyName, track: e.track, goal: e.goal },
            r.briefing,
          )
          const created = await createTask(scopeKey, {
            title: `Nightly backlog: ${e.companyName}`,
            detail,
            stage: 'in_progress',
            source: 'recurring',
            taskId: r.taskId,
          })
          // #1928 — same as the app-track branch above: this track has no
          // separate resolver pass to open the issue later, so without this
          // call a company-track recurring task never gets one at all.
          if (created) {
            const seedApp = await resolveApp(e.companyId).catch(() => null)
            await openIssueForNewTask(scopeKey, seedApp?.gitOrg, e.companyId, created)
          }
        }
      } catch (err) {
        logger.warn('Company-track nightly backlog seed/update failed', { companyId: e.companyId, err: (err as Error)?.message })
      }
    }

    // Task resolution (#433, epic #371): resolveTask() had zero real
    // callers anywhere in the app until this — alongside the media
    // routine and swarm dispatch, resolve any DUE (`todo`) backlog tasks
    // for this company via the real coverage-gated pipeline. Best-effort
    // + fully bounded per the company's real plan tier (#908 — see
    // resolvePlanTier above and task-resolution-loop.ts's
    // maxTasksForTier): a hiccup here must never break the nightly loop,
    // and one company's backlog must never starve the shared route's
    // maxDuration budget.
    //
    // #2325 — the route-wide `deadline` alone isn't tight enough: by the
    // time execution reaches here, this company has already spent part of
    // its OWN companyTimeoutMs() ceiling (runCompanyWithTimeout's separate
    // race, started before runForCompany was even called) on the dispatch/
    // comms/report/media/backlog-seed steps above. runTaskResolutions()'s
    // own admission check only compares against whichever deadline it's
    // given — passing the plain route deadline let it admit a task whose
    // own 90s internal safety net (raceTaskResolution's PER_TASK_TIMEOUT_MS)
    // could be preempted by the OUTER per-company timeout firing first,
    // abandoning the task mid-flight in an orphaned, un-awaited promise
    // whose eventual revert-to-`todo` write may never get to run. Capping
    // at whichever deadline is tighter means a task is only ever admitted
    // if it can also finish (or safely self-revert) before THIS company's
    // own ceiling, not just the shared route's.
    try {
      const scopeKey = chatScopeKey(effectiveOwnerKey, e.companyId)
      const planTier = await resolvePlanTier(effectiveOwnerKey).catch(() => null)
      const effectiveDeadline = deadline != null ? Math.min(deadline, companyDeadline) : companyDeadline
      const t = await runTaskResolutions(scopeKey, e.companyId, planTier, effectiveDeadline)
      outcome.tasksAttempted += t.attempted
      outcome.tasksCompleted += t.completed
      outcome.tasksMerged += t.merged || 0
      outcome.tasksRedeployed += t.redeployed || 0
      outcome.tasksReaped += t.reaped || 0
      outcome.tasksCompletedNoCoverage += t.completedNoCoverage || 0
      outcome.tasksDeferred += t.deferred || 0
    } catch (err) {
      logger.warn('Task resolution run failed', { companyId: e.companyId, err: (err as Error)?.message })
    }
  }

  return outcome
}

export async function POST(request: NextRequest) {
  return GET(request)
}
