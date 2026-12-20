import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * #433 (epic #371) — the nightly-loop hook that gives resolveTask() its first
 * real caller. Mocks listTasks + resolveTask at the module boundary (same
 * pattern as task-resolver-io.test.ts) so this orchestration logic is proven
 * independent of the real ZeroDB/Gitea/LLM/coverage I/O those already cover.
 */

const h = vi.hoisted(() => ({
  listTasks: vi.fn(),
  updateTask: vi.fn(),
  resolveTask: vi.fn(),
  splitTask: vi.fn(),
  resolveApp: vi.fn(),
}))

// needsSplit (#903) is a real, pure, no-I/O derivation — keep the real
// implementation in this mock (rather than stubbing it) so these tests prove
// actual behavior, not a re-description of a fake.
vi.mock('@/lib/build/task-store', async () => {
  const actual = await vi.importActual<typeof import('@/lib/build/task-store')>('@/lib/build/task-store')
  return { listTasks: h.listTasks, updateTask: h.updateTask, needsSplit: actual.needsSplit }
})
vi.mock('@/lib/build/task-resolver', () => ({ resolveTask: h.resolveTask }))
vi.mock('@/lib/build/task-splitter', () => ({ splitTask: h.splitTask }))
vi.mock('@/lib/build/app-registry', () => ({ resolveApp: h.resolveApp }))

import {
  runTaskResolutions,
  MAX_TASKS_PER_COMPANY_PER_RUN,
  MAX_OVERSIZED_SPLITS_PER_RUN,
  maxTasksForTier,
  TASK_LIMIT_BY_TIER,
  FREE_TIER_TASK_LIMIT,
  isStaleInProgress,
  MAX_REAP_RETRIES,
  hasBeenAttempted,
  isStarved,
  STARVATION_ESCALATION_MS,
} from '@/lib/build/task-resolution-loop'
import type { BuildTask } from '@/lib/build/task-store'

const task = (over: Partial<BuildTask> = {}): BuildTask => ({
  id: `t_${Math.random().toString(36).slice(2)}`,
  scopeKey: 'a::b',
  title: 'Do a thing',
  stage: 'todo',
  source: 'cody',
  // #902: unestimated by default in this fixture — these orchestration tests
  // don't exercise sizing, same as any pre-#902 row.
  storyPoints: null,
  estimateRationale: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
})

beforeEach(() => {
  h.listTasks.mockReset()
  h.updateTask.mockReset()
  h.updateTask.mockResolvedValue(true)
  h.resolveTask.mockReset()
  h.splitTask.mockReset()
  h.splitTask.mockResolvedValue({ ok: true, childIds: ['c1', 'c2'] })
  h.resolveApp.mockReset()
  h.resolveApp.mockResolvedValue(null)
})

describe('runTaskResolutions (#433)', () => {
  it('returns 0/0 with no scope or slug', async () => {
    expect(await runTaskResolutions('', 'slug')).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
    expect(await runTaskResolutions('a::b', '')).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
    expect(h.listTasks).not.toHaveBeenCalled()
  })

  it('resolves a due todo task and reports it completed on success', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
    expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ stage: 'todo' }), 'my-co')
  })

  it('counts an attempted-but-failed resolution honestly (not completed)', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: false, stage: 'failed', reason: 'coverage below floor' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('skips tasks that are not in the todo stage', async () => {
    h.listTasks.mockResolvedValue([
      // A fresh (not stale — see the dedicated reaping describe below)
      // in_progress task: genuinely still being worked, not orphaned.
      task({ stage: 'in_progress', updatedAt: new Date().toISOString() }),
      task({ stage: 'completed' }),
      task({ stage: 'failed' }),
      task({ stage: 'rejected' }),
    ])
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
    expect(h.resolveTask).not.toHaveBeenCalled()
    expect(h.updateTask).not.toHaveBeenCalled()
  })

  it('caps at MAX_TASKS_PER_COMPANY_PER_RUN (free-tier default) even with more todo tasks available, when no plan tier is given', async () => {
    expect(MAX_TASKS_PER_COMPANY_PER_RUN).toBe(1)
    h.listTasks.mockResolvedValue([task({ id: 't1' }), task({ id: 't2' }), task({ id: 't3' })])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res.attempted).toBe(MAX_TASKS_PER_COMPANY_PER_RUN)
    expect(h.resolveTask).toHaveBeenCalledTimes(MAX_TASKS_PER_COMPANY_PER_RUN)
  })

  it('resolves the OLDEST due task first (FIFO)', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'newer', createdAt: '2026-06-01T00:00:00.000Z' }),
      task({ id: 'older', createdAt: '2026-01-01T00:00:00.000Z' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    await runTaskResolutions('a::b', 'my-co')
    expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'older' }), 'my-co')
  })

  it('#2291 — a never-attempted task is selected over an older task that has already been attempted and deferred back to todo, even though the deferred one is FIFO-older', async () => {
    // Pin "now" close to the fixture's own dates so stuck-oldest is well
    // within STARVATION_ESCALATION_MS (#2238, tested separately below) — this
    // isolates the original #2291 ordering from the newer escalation feature.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T08:00:00.000Z'))
    try {
      h.listTasks.mockResolvedValue([
        // Already attempted at least once (updatedAt moved past createdAt —
        // e.g. a prior night's Gitea-400 "Stuck" defer) — FIFO-oldest, but
        // must not win the single free-tier slot over fresh work. Only 8h
        // stale relative to "now" — not yet starved.
        task({ id: 'stuck-oldest', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }),
        // Never attempted — createdAt === updatedAt — filed after the
        // deferred one but must still go first per #2291.
        task({ id: 'fresh-newer', createdAt: '2026-01-02T06:00:00.000Z', updatedAt: '2026-01-02T06:00:00.000Z' }),
      ])
      h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
      await runTaskResolutions('a::b', 'my-co')
      expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'fresh-newer' }), 'my-co')
      expect(h.resolveTask).not.toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'stuck-oldest' }), 'my-co')
    } finally {
      vi.useRealTimers()
    }
  })

  it('#2291 — still retries an already-attempted task when every fresh task has already had a turn this run (capacity left over)', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'stuck-oldest', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }),
      task({ id: 'fresh-newer', createdAt: '2026-01-15T00:00:00.000Z', updatedAt: '2026-01-15T00:00:00.000Z' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co', 'starter') // limit 3 — both fit
    expect(res.attempted).toBe(2)
    expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'fresh-newer' }), 'my-co')
    expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'stuck-oldest' }), 'my-co')
  })

  describe('#2238 — starvation escalation reclaims a slot for a long-stuck already-attempted task', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('escalates an already-attempted task past STARVATION_ESCALATION_MS ahead of a never-attempted task, reclaiming the single free-tier slot', async () => {
      vi.setSystemTime(new Date('2026-01-03T01:00:01.000Z')) // 25h after stuck-oldest's last attempt
      h.listTasks.mockResolvedValue([
        // Attempted once, then stale for 25h — past STARVATION_ESCALATION_MS.
        task({ id: 'starved', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }),
        // Never attempted, filed after — would normally win the #2291 bucket
        // order, but there is only one slot (hobbyist default) and the
        // starved task reclaims it.
        task({ id: 'fresh-newer', createdAt: '2026-01-02T06:00:00.000Z', updatedAt: '2026-01-02T06:00:00.000Z' }),
      ])
      h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
      const res = await runTaskResolutions('a::b', 'my-co')
      expect(res.attempted).toBe(1)
      expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'starved' }), 'my-co')
      expect(h.resolveTask).not.toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'fresh-newer' }), 'my-co')
    })

    it('still resolves fresh work the same run when capacity allows both the starved task and fresh tasks', async () => {
      vi.setSystemTime(new Date('2026-01-03T01:00:01.000Z'))
      h.listTasks.mockResolvedValue([
        task({ id: 'starved', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }),
        task({ id: 'fresh-newer', createdAt: '2026-01-02T06:00:00.000Z', updatedAt: '2026-01-02T06:00:00.000Z' }),
      ])
      h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
      const res = await runTaskResolutions('a::b', 'my-co', 'starter') // limit 3 — both fit
      expect(res.attempted).toBe(2)
      expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'starved' }), 'my-co')
      expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'fresh-newer' }), 'my-co')
    })

    it('reclaims only ONE slot even with multiple starved tasks — the oldest-stale one — leaving the rest to ordinary #2291 ordering', async () => {
      vi.setSystemTime(new Date('2026-01-05T00:00:01.000Z'))
      h.listTasks.mockResolvedValue([
        // Both starved (well past 24h), but 'starved-newer' went stale more
        // recently than 'starved-oldest' — only the latter should reclaim
        // the single hobbyist-tier slot this run.
        task({ id: 'starved-oldest', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T12:00:00.000Z' }),
        task({ id: 'starved-newer', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T12:00:00.000Z' }),
        task({ id: 'fresh-newest', createdAt: '2026-01-03T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z' }),
      ])
      h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
      const res = await runTaskResolutions('a::b', 'my-co')
      expect(res.attempted).toBe(1)
      expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'starved-oldest' }), 'my-co')
    })

    it('never reclaims a slot when nothing is starved (pure #2291 behavior unchanged)', async () => {
      vi.setSystemTime(new Date('2026-01-02T08:00:00.000Z')) // only 8h stale
      h.listTasks.mockResolvedValue([
        task({ id: 'stuck-oldest', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }),
        task({ id: 'fresh-newer', createdAt: '2026-01-02T06:00:00.000Z', updatedAt: '2026-01-02T06:00:00.000Z' }),
      ])
      h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
      await runTaskResolutions('a::b', 'my-co')
      expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'fresh-newer' }), 'my-co')
      expect(h.resolveTask).not.toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'stuck-oldest' }), 'my-co')
    })
  })

  it('never throws when listing tasks fails', async () => {
    h.listTasks.mockRejectedValue(new Error('zerodb down'))
    await expect(runTaskResolutions('a::b', 'my-co')).resolves.toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('never throws when resolveTask itself throws — continues to the next task, and reverts the row to todo instead of leaving it stuck in_progress', async () => {
    h.listTasks.mockResolvedValue([task({ id: 't1' })])
    h.resolveTask.mockRejectedValue(new Error('llm call exploded'))
    await expect(runTaskResolutions('a::b', 'my-co')).resolves.toEqual({ attempted: 1, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 1 })
    // #2089 — an uncaught resolveTask() rejection must not leave the row
    // stuck at `in_progress` for a full night; it needs the same immediate
    // todo-revert the timeout path already gets.
    expect(h.updateTask).toHaveBeenCalledWith('a::b', 't1', expect.objectContaining({ stage: 'todo' }))
  })

  it('#2202 — tags a Gitea tree-lookup 400 rejection as "Stuck" instead of the generic "unexpected error" message, so a permanently-broken repo is distinguishable from a one-off throw', async () => {
    const { GiteaTreeLookupError } = await import('@/lib/git/gitea-client')
    h.listTasks.mockResolvedValue([task({ id: 't-stuck' })])
    h.resolveTask.mockRejectedValue(new GiteaTreeLookupError('ws-acme', 'acme', 400))
    await expect(runTaskResolutions('a::b', 'my-co')).resolves.toEqual({ attempted: 1, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 1 })
    expect(h.updateTask).toHaveBeenCalledWith('a::b', 't-stuck', expect.objectContaining({
      stage: 'todo',
      output: expect.stringContaining('Stuck'),
    }))
    const [, , payload] = h.updateTask.mock.calls.find(([, id]) => id === 't-stuck')!
    expect(payload.output).toContain('ws-acme/acme')
    expect(payload.output).not.toContain('unexpected error')
  })

  it('#2202 — a non-400 thrown error (e.g. a Gitea 500, or any other throw) keeps the pre-existing generic "unexpected error" message, not the Stuck one', async () => {
    const { GiteaTreeLookupError } = await import('@/lib/git/gitea-client')
    h.listTasks.mockResolvedValue([task({ id: 't-transient' })])
    h.resolveTask.mockRejectedValue(new GiteaTreeLookupError('ws-acme', 'acme', 500))
    await runTaskResolutions('a::b', 'my-co')
    const [, , payload] = h.updateTask.mock.calls.find(([, id]) => id === 't-transient')!
    expect(payload.output).toContain('unexpected error')
    expect(payload.output).not.toContain('Stuck')
  })

  it('returns 0/0 when there are no tasks at all', async () => {
    h.listTasks.mockResolvedValue([])
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })
})

/**
 * #1232 — `completed` alone (coverage-verified) can't tell an admin whether
 * the founder's live app actually changed, since resolveTask()'s own
 * best-effort auto-merge/redeploy (#468) never flips a completed task back
 * to failed on a merge/deploy hiccup. runTaskResolutions() must surface
 * resolveTask()'s real merged/redeployed outcome so the nightly-loop
 * aggregate can report real ship rate, not just coverage-pass rate.
 */
describe('runTaskResolutions surfaces real merge/deploy outcomes (#1232)', () => {
  it('counts merged and redeployed when resolveTask reports both true', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed', merged: true, redeployed: true })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 1, redeployed: 1, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('counts a completed-but-unmerged task honestly (merged: 0) — the real #1232 gap case', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed', merged: false, redeployed: false })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('counts a merged-but-not-redeployed task correctly (deploy was skipped/failed)', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed', merged: true, redeployed: false })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 1, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('never counts merged/redeployed for a failed (not coverage-verified) task', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: false, stage: 'failed', reason: 'coverage below floor', merged: false, redeployed: false })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('aggregates merged/redeployed counts correctly across several resolved tasks in one run', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 't1', createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 't2', createdAt: '2026-01-02T00:00:00.000Z' }),
      task({ id: 't3', createdAt: '2026-01-03T00:00:00.000Z' }),
    ])
    h.resolveTask
      .mockResolvedValueOnce({ ok: true, stage: 'completed', merged: true, redeployed: true })
      .mockResolvedValueOnce({ ok: true, stage: 'completed', merged: false, redeployed: false })
      .mockResolvedValueOnce({ ok: false, stage: 'failed', reason: 'boom' })
    const res = await runTaskResolutions('a::b', 'my-co', 'enterprise')
    expect(res).toEqual({ attempted: 3, completed: 2, merged: 1, redeployed: 1, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('treats a missing merged/redeployed field on the resolver result as false (defensive — never throws on an older mock shape)', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })
})

/**
 * #1914 — `completed` alone cannot tell an admin "proven to work" (a real
 * test suite ran and passed) apart from "merely committed and hoped for" (no
 * test suite exists, decideOutcomeFromCoverage's no-test-suite path accepted
 * it on implementation alone) — today the common case, not the exception.
 * runTaskResolutions() must surface resolveTask()'s real `testable: false`
 * outcome as its own counter so the nightly-loop aggregate can report real
 * coverage-verified ship rate, not just raw completion count.
 */
describe('runTaskResolutions surfaces coverage-verified vs no-test-suite completions (#1914)', () => {
  it('counts a no-test-suite completion separately from a real coverage-verified one', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed', testable: false })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 1, deferred: 0 })
  })

  it('does not count a genuinely coverage-verified completion as no-coverage', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed', testable: true, coveragePercent: 92 })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('never counts a failed task as completedNoCoverage even when testable is false (sandboxRefused path)', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: false, stage: 'failed', testable: false, reason: 'Coverage could not be verified' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('treats a missing testable field on the resolver result as coverage-verified (defensive — never throws on an older mock shape)', async () => {
    h.listTasks.mockResolvedValue([task()])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('aggregates completedNoCoverage correctly across several resolved tasks in one run', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 't1', createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 't2', createdAt: '2026-01-02T00:00:00.000Z' }),
      task({ id: 't3', createdAt: '2026-01-03T00:00:00.000Z' }),
    ])
    h.resolveTask
      .mockResolvedValueOnce({ ok: true, stage: 'completed', testable: false })
      .mockResolvedValueOnce({ ok: true, stage: 'completed', testable: true, coveragePercent: 88 })
      .mockResolvedValueOnce({ ok: true, stage: 'completed', testable: false })
    const res = await runTaskResolutions('a::b', 'my-co', 'enterprise')
    expect(res).toEqual({ attempted: 3, completed: 3, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 2, deferred: 0 })
  })
})

/**
 * #903 (epic #900, depends on #902): a `todo` task estimated at 3/5/8 story
 * points is oversized per `.ainative/RULES.MD` §2 and must be SPLIT (#904)
 * before it's implemented directly — this loop must never hand one to
 * resolveTask() while it's still oversized.
 */
describe('runTaskResolutions skips oversized (needsSplit) tasks (#903)', () => {
  it('never calls resolveTask for a todo task estimated at 3, 5, or 8', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 't3', storyPoints: 3 }),
      task({ id: 't5', storyPoints: 5 }),
      task({ id: 't8', storyPoints: 8 }),
    ])
    const res = await runTaskResolutions('a::b', 'my-co', 'enterprise')
    expect(res).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
    expect(h.resolveTask).not.toHaveBeenCalled()
  })

  it('still resolves a todo task estimated at 0, 1, or 2 (not oversized)', async () => {
    h.listTasks.mockResolvedValue([task({ id: 't1', storyPoints: 1 })])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
    expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 't1' }), 'my-co')
  })

  it('still resolves an unestimated (null storyPoints) todo task — never blocks on a missing estimate', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'tn', storyPoints: null })])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('skips an oversized task but still resolves a smaller due task in the same run, under the tier limit', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'big', storyPoints: 8, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'small', storyPoints: 2, createdAt: '2026-01-02T00:00:00.000Z' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
    expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'small' }), 'my-co')
  })

  it('an oversized task never counts against the per-run tier limit (a paid tier still gets real throughput)', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'big1', storyPoints: 5, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'ok1', storyPoints: 1, createdAt: '2026-01-02T00:00:00.000Z' }),
      task({ id: 'ok2', storyPoints: 2, createdAt: '2026-01-03T00:00:00.000Z' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co', 'starter')
    expect(res.attempted).toBe(2)
    expect(h.resolveTask).not.toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'big1' }), 'my-co')
  })
})

/**
 * #904 (epic #900, depends on #902/#903) — instead of just filtering
 * oversized (`needsSplit`) todo tasks out forever, runTaskResolutions() now
 * calls splitTask() on each one (best-effort) before resolving the rest of
 * the due list.
 */
describe('runTaskResolutions calls splitTask on oversized (needsSplit) tasks (#904)', () => {
  it('calls splitTask for every todo task estimated at 3, 5, or 8, up to the #2302 per-run cap', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 't3', storyPoints: 3 }),
      task({ id: 't5', storyPoints: 5 }),
      task({ id: 't8', storyPoints: 8 }),
    ])
    await runTaskResolutions('a::b', 'my-co')
    // #2302 — only MAX_OVERSIZED_SPLITS_PER_RUN (2) of these 3 oversized
    // tasks get split this run; the 3rd (oldest-first tiebreak: array order)
    // stays untouched for a future run. See the dedicated #2302 describe
    // block below for the cap's own behavior coverage.
    expect(MAX_OVERSIZED_SPLITS_PER_RUN).toBe(2)
    expect(h.splitTask).toHaveBeenCalledTimes(2)
    expect(h.splitTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 't3' }), expect.objectContaining({ slug: 'my-co' }))
    expect(h.splitTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 't5' }), expect.objectContaining({ slug: 'my-co' }))
    expect(h.splitTask).not.toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 't8' }), expect.anything())
  })

  it('#1928 — resolves the company gitOrg once per run and passes it through to splitTask for every oversized child', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 't3', storyPoints: 3 }),
      task({ id: 't5', storyPoints: 5 }),
    ])
    h.resolveApp.mockResolvedValue({ gitOrg: 'acme-org' })
    await runTaskResolutions('a::b', 'my-co')
    expect(h.resolveApp).toHaveBeenCalledWith('my-co')
    expect(h.splitTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 't3' }), { gitOrg: 'acme-org', slug: 'my-co' })
    expect(h.splitTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 't5' }), { gitOrg: 'acme-org', slug: 'my-co' })
  })

  it('#1928 — never resolves the app registry when there are no oversized tasks this run', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'small', storyPoints: 1 })])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    await runTaskResolutions('a::b', 'my-co')
    expect(h.resolveApp).not.toHaveBeenCalled()
  })

  it('never calls splitTask for a non-oversized or unestimated todo task', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'small', storyPoints: 2 }), task({ id: 'ne', storyPoints: null })])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    await runTaskResolutions('a::b', 'my-co')
    expect(h.splitTask).not.toHaveBeenCalled()
  })

  it('still resolves the normal due tasks in the same run after splitting the oversized ones', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'big', storyPoints: 8, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'small', storyPoints: 2, createdAt: '2026-01-02T00:00:00.000Z' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(h.splitTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'big' }), expect.objectContaining({ slug: 'my-co' }))
    expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'small' }), 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('never calls resolveTask directly on an oversized task, even after splitTask runs', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'big', storyPoints: 5 })])
    await runTaskResolutions('a::b', 'my-co')
    expect(h.resolveTask).not.toHaveBeenCalled()
  })

  it('a splitTask failure (ok: false) does not throw and does not count against attempted/completed', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'big', storyPoints: 8 })])
    h.splitTask.mockResolvedValue({ ok: false, childIds: [], reason: 'LLM call failed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('never throws when splitTask itself throws — continues the run (other due tasks still resolve)', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'big', storyPoints: 8, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'small', storyPoints: 1, createdAt: '2026-01-02T00:00:00.000Z' }),
    ])
    h.splitTask.mockRejectedValue(new Error('splitter exploded'))
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    await expect(runTaskResolutions('a::b', 'my-co')).resolves.toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('an oversized task sent to splitTask still never counts against the per-run tier limit', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'big1', storyPoints: 5, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'ok1', storyPoints: 1, createdAt: '2026-01-02T00:00:00.000Z' }),
      task({ id: 'ok2', storyPoints: 2, createdAt: '2026-01-03T00:00:00.000Z' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co', 'starter')
    expect(res.attempted).toBe(2)
  })
})

/**
 * #2302 — before this cap, every oversized `todo` task was split every run
 * with no limit, so decomposition could fan out faster than resolution could
 * ever work the backlog down (confirmed live at 1600+ stuck tasks for one
 * company). MAX_OVERSIZED_SPLITS_PER_RUN bounds how many oversized parents
 * get split per run, oldest-first — the rest stay `todo` for a future run.
 */
describe('runTaskResolutions caps oversized-task splitting per run (#2302)', () => {
  it('never calls splitTask more than MAX_OVERSIZED_SPLITS_PER_RUN times in one run, even with many oversized tasks', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'o1', storyPoints: 5, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'o2', storyPoints: 5, createdAt: '2026-01-02T00:00:00.000Z' }),
      task({ id: 'o3', storyPoints: 5, createdAt: '2026-01-03T00:00:00.000Z' }),
      task({ id: 'o4', storyPoints: 5, createdAt: '2026-01-04T00:00:00.000Z' }),
      task({ id: 'o5', storyPoints: 5, createdAt: '2026-01-05T00:00:00.000Z' }),
    ])
    await runTaskResolutions('a::b', 'my-co')
    expect(h.splitTask).toHaveBeenCalledTimes(MAX_OVERSIZED_SPLITS_PER_RUN)
  })

  it('picks the OLDEST oversized tasks first, leaving newer ones untouched for a future run', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'newest', storyPoints: 5, createdAt: '2026-01-03T00:00:00.000Z' }),
      task({ id: 'oldest', storyPoints: 5, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'middle', storyPoints: 5, createdAt: '2026-01-02T00:00:00.000Z' }),
    ])
    await runTaskResolutions('a::b', 'my-co')
    expect(h.splitTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'oldest' }), expect.anything())
    expect(h.splitTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'middle' }), expect.anything())
    expect(h.splitTask).not.toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'newest' }), expect.anything())
  })

  it('an oversized task left unsplit by the cap is never handed to resolveTask either — it just waits, still todo', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'o1', storyPoints: 5, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'o2', storyPoints: 5, createdAt: '2026-01-02T00:00:00.000Z' }),
      task({ id: 'o3', storyPoints: 5, createdAt: '2026-01-03T00:00:00.000Z' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(h.resolveTask).not.toHaveBeenCalled()
    expect(res.attempted).toBe(0)
  })

  it('the cap applies independently of plan tier — a higher tier does not decompose faster', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'o1', storyPoints: 8, createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'o2', storyPoints: 8, createdAt: '2026-01-02T00:00:00.000Z' }),
      task({ id: 'o3', storyPoints: 8, createdAt: '2026-01-03T00:00:00.000Z' }),
    ])
    await runTaskResolutions('a::b', 'my-co', 'enterprise')
    expect(h.splitTask).toHaveBeenCalledTimes(MAX_OVERSIZED_SPLITS_PER_RUN)
  })
})

/**
 * #908 (epic #900) — plan-tier-aware nightly backlog throughput.
 * MAX_TASKS_PER_COMPANY_PER_RUN was a flat constant applied identically to
 * every plan tier. maxTasksForTier() + TASK_LIMIT_BY_TIER replace it with a
 * real per-tier ceiling, and runTaskResolutions() takes an optional resolved
 * plan tier to pick the right ceiling instead of always using 1.
 */
describe('maxTasksForTier (#908)', () => {
  it('free/hobbyist gets the conservative default — must not regress below today\'s effective value (1)', () => {
    expect(maxTasksForTier('hobbyist')).toBe(FREE_TIER_TASK_LIMIT)
    expect(FREE_TIER_TASK_LIMIT).toBe(1)
  })

  it('starter gets a higher limit than free', () => {
    expect(maxTasksForTier('starter')).toBeGreaterThan(maxTasksForTier('hobbyist'))
  })

  it('pro and business get a higher limit than starter', () => {
    expect(maxTasksForTier('pro')).toBeGreaterThan(maxTasksForTier('starter'))
    expect(maxTasksForTier('business')).toBeGreaterThan(maxTasksForTier('starter'))
  })

  it('enterprise and cody_vcto get the highest ceiling', () => {
    expect(maxTasksForTier('enterprise')).toBeGreaterThanOrEqual(maxTasksForTier('business'))
    expect(maxTasksForTier('cody_vcto')).toBeGreaterThanOrEqual(maxTasksForTier('business'))
  })

  it('every configured tier is a finite, sane ceiling — never literally unlimited (cost control)', () => {
    for (const tier of Object.keys(TASK_LIMIT_BY_TIER)) {
      const limit = maxTasksForTier(tier)
      expect(Number.isFinite(limit)).toBe(true)
      expect(limit).toBeGreaterThan(0)
      expect(limit).toBeLessThanOrEqual(50) // sane ceiling, not Infinity
    }
  })

  it('an unknown/garbage tier string degrades to the free-tier limit (never over-grant)', () => {
    expect(maxTasksForTier('totally-made-up-tier')).toBe(FREE_TIER_TASK_LIMIT)
    expect(maxTasksForTier('')).toBe(FREE_TIER_TASK_LIMIT)
  })

  it('null/undefined (plan-resolution failure) degrades to the free-tier limit — never unlimited', () => {
    expect(maxTasksForTier(null)).toBe(FREE_TIER_TASK_LIMIT)
    expect(maxTasksForTier(undefined)).toBe(FREE_TIER_TASK_LIMIT)
  })

  it('is case-insensitive (tier strings from core are not guaranteed lowercase)', () => {
    expect(maxTasksForTier('ENTERPRISE')).toBe(maxTasksForTier('enterprise'))
    expect(maxTasksForTier('Pro')).toBe(maxTasksForTier('pro'))
  })

  it('accepts the launch/company aliases normalizeTier() folds into pro/business', () => {
    expect(maxTasksForTier('launch')).toBe(maxTasksForTier('pro'))
    expect(maxTasksForTier('company')).toBe(maxTasksForTier('business'))
  })
})

describe('runTaskResolutions with a resolved plan tier (#908)', () => {
  it('a free-tier company is capped at the free-tier limit', async () => {
    h.listTasks.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => task({ id: `t${i}` })),
    )
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co', 'hobbyist')
    expect(res.attempted).toBe(FREE_TIER_TASK_LIMIT)
  })

  it('a paid-tier company gets its tier\'s (higher) limit', async () => {
    h.listTasks.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => task({ id: `t${i}` })),
    )
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co', 'enterprise')
    expect(res.attempted).toBeGreaterThan(FREE_TIER_TASK_LIMIT)
    expect(res.attempted).toBe(maxTasksForTier('enterprise'))
  })

  it('a plan-resolution failure (empty string / unresolved) degrades to the free-tier limit, never unlimited', async () => {
    h.listTasks.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => task({ id: `t${i}` })),
    )
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co', '')
    expect(res.attempted).toBe(FREE_TIER_TASK_LIMIT)
  })

  it('omitting the plan tier entirely (backward compat) still defaults to the free-tier limit', async () => {
    h.listTasks.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => task({ id: `t${i}` })),
    )
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res.attempted).toBe(FREE_TIER_TASK_LIMIT)
  })

  it('still resolves the OLDEST due tasks first (FIFO) under a higher tier limit', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'newest', createdAt: '2026-06-01T00:00:00.000Z' }),
      task({ id: 'oldest', createdAt: '2026-01-01T00:00:00.000Z' }),
      task({ id: 'middle', createdAt: '2026-03-01T00:00:00.000Z' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    await runTaskResolutions('a::b', 'my-co', 'starter')
    const resolvedIds = h.resolveTask.mock.calls.map((c) => c[1].id)
    expect(resolvedIds[0]).toBe('oldest')
  })
})

/**
 * Found during an overnight founder-dashboard-integrity sweep: resolveTask()
 * writes `stage: 'in_progress'` before any of its real I/O and only reaches a
 * terminal stage at the very end. If the nightly-loop process is killed in
 * that window (maxDuration, a crash), the task was left at `in_progress`
 * forever — invisible to every future run (which only ever selects `todo`),
 * and the TasksPanel's "In Progress" count silently accumulated dead rows.
 * isStaleInProgress()/the reap step in runTaskResolutions() recover it to a
 * real, honest `failed` row instead.
 */
describe('hasBeenAttempted (#2291 — FIFO starvation signal)', () => {
  it('is false when createdAt and updatedAt are equal (never attempted)', () => {
    expect(hasBeenAttempted({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' })).toBe(false)
  })

  it('is true when updatedAt is after createdAt (at least one defer write happened)', () => {
    expect(hasBeenAttempted({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' })).toBe(true)
  })

  it('is false when updatedAt is missing (treated as never attempted, never wrongly deprioritized)', () => {
    expect(hasBeenAttempted({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: undefined as unknown as string })).toBe(false)
  })

  it('is false when createdAt is missing (cannot compare, never wrongly deprioritized)', () => {
    expect(hasBeenAttempted({ createdAt: undefined as unknown as string, updatedAt: '2026-01-01T00:00:00.000Z' })).toBe(false)
  })

  it('is false when updatedAt is unexpectedly before createdAt (malformed data, never wrongly deprioritized)', () => {
    expect(hasBeenAttempted({ createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' })).toBe(false)
  })
})

describe('isStarved (#2238 — starvation-escalation signal)', () => {
  it('is false for a never-attempted task regardless of age', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z')
    expect(isStarved({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }, now)).toBe(false)
  })

  it('is false for an attempted task still within STARVATION_ESCALATION_MS', () => {
    const now = Date.parse('2026-01-02T23:00:00.000Z') // 23h after updatedAt
    expect(isStarved({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }, now)).toBe(false)
  })

  it('is true for an attempted task past STARVATION_ESCALATION_MS with no further progress', () => {
    const now = Date.parse('2026-01-03T01:00:01.000Z') // 25h after updatedAt
    expect(isStarved({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }, now)).toBe(true)
  })

  it('is false when updatedAt is missing (cannot compare, never wrongly escalated)', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z')
    expect(isStarved({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: undefined as unknown as string }, now)).toBe(false)
  })

  it('respects a custom thresholdMs', () => {
    // Attempted once, 2h ago — not starved against the real 24h default, but
    // starved against a tighter 1h threshold passed explicitly.
    const attempted = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
    const now = Date.parse('2026-01-01T02:00:00.000Z')
    expect(isStarved(attempted, now)).toBe(false) // never-attempted — always false
    const attemptedOnce = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:05:00.000Z' }
    expect(isStarved(attemptedOnce, now, STARVATION_ESCALATION_MS)).toBe(false)
    expect(isStarved(attemptedOnce, now, 60 * 60 * 1000)).toBe(true)
  })
})

describe('isStaleInProgress (orphaned in_progress recovery)', () => {
  it('is false for a non-in_progress task regardless of age', () => {
    expect(isStaleInProgress(task({ stage: 'todo', updatedAt: '2000-01-01T00:00:00.000Z' }))).toBe(false)
    expect(isStaleInProgress(task({ stage: 'completed', updatedAt: '2000-01-01T00:00:00.000Z' }))).toBe(false)
    expect(isStaleInProgress(task({ stage: 'failed', updatedAt: '2000-01-01T00:00:00.000Z' }))).toBe(false)
  })

  it('is false for an in_progress task updated recently (genuinely still running)', () => {
    const now = Date.parse('2026-06-01T00:10:00.000Z')
    const t = task({ stage: 'in_progress', updatedAt: '2026-06-01T00:00:00.000Z' })
    expect(isStaleInProgress(t, now)).toBe(false)
  })

  it('is true for an in_progress task whose updatedAt is well past the threshold', () => {
    const now = Date.parse('2026-06-01T01:00:00.000Z')
    const t = task({ stage: 'in_progress', updatedAt: '2026-06-01T00:00:00.000Z' })
    expect(isStaleInProgress(t, now, 30 * 60 * 1000)).toBe(true)
  })

  it('falls back to createdAt when updatedAt is missing', () => {
    const now = Date.parse('2026-06-01T01:00:00.000Z')
    const t = task({ stage: 'in_progress', createdAt: '2026-06-01T00:00:00.000Z', updatedAt: '' })
    expect(isStaleInProgress(t, now, 30 * 60 * 1000)).toBe(true)
  })

  it('is false when the timestamp cannot be parsed (never mistakenly reap on bad data)', () => {
    const t = task({ stage: 'in_progress', createdAt: '', updatedAt: '' })
    expect(isStaleInProgress(t)).toBe(false)
  })
})

describe('runTaskResolutions reaps orphaned in_progress tasks', () => {
  it('requeues a stale in_progress task to todo with an honest reason, and does not resolve it in the same run', async () => {
    const stale = task({ id: 'stuck', stage: 'in_progress', updatedAt: '2000-01-01T00:00:00.000Z' })
    h.listTasks.mockResolvedValue([stale])
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 1, completedNoCoverage: 0, deferred: 0 })
    expect(h.updateTask).toHaveBeenCalledWith('a::b', 'stuck', expect.objectContaining({
      stage: 'todo',
      retryCount: 1,
      output: expect.stringMatching(/interrupted/i),
    }))
    expect(h.resolveTask).not.toHaveBeenCalled()
  })

  it('gives up for good once a reaped task has already been requeued MAX_REAP_RETRIES times', async () => {
    const poison = task({
      id: 'poison',
      stage: 'in_progress',
      updatedAt: '2000-01-01T00:00:00.000Z',
      retryCount: MAX_REAP_RETRIES,
    })
    h.listTasks.mockResolvedValue([poison])
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 1, completedNoCoverage: 0, deferred: 0 })
    expect(h.updateTask).toHaveBeenCalledWith('a::b', 'poison', expect.objectContaining({
      stage: 'failed',
      output: expect.stringMatching(/already been re-queued/i),
    }))
    expect(h.resolveTask).not.toHaveBeenCalled()
  })

  it('reaps multiple stale in_progress tasks in one run and still resolves real due todo tasks', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'stuck1', stage: 'in_progress', updatedAt: '2000-01-01T00:00:00.000Z' }),
      task({ id: 'stuck2', stage: 'in_progress', updatedAt: '2000-01-02T00:00:00.000Z' }),
      task({ id: 'fresh', stage: 'todo' }),
    ])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 2, completedNoCoverage: 0, deferred: 0 })
    expect(h.resolveTask).toHaveBeenCalledWith('a::b', expect.objectContaining({ id: 'fresh' }), 'my-co')
  })

  it('never throws when the reap updateTask call itself fails — continues the run', async () => {
    h.listTasks.mockResolvedValue([
      task({ id: 'stuck', stage: 'in_progress', updatedAt: '2000-01-01T00:00:00.000Z' }),
      task({ id: 'fresh', stage: 'todo' }),
    ])
    h.updateTask.mockRejectedValue(new Error('zerodb write failed'))
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')
    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  /**
   * #2223 — real wrench/zova/flo report: 3 company-track companies' "Nightly
   * backlog" row sat `in_progress` for 6-9+ days with no new task seeded,
   * raising the question of whether isStaleInProgress()'s 30-minute reaper
   * (this describe block) actually reaches a COMPANY-track row at all, or
   * only ever exercises an 'app'-track/`source: 'cody'` shape in practice.
   *
   * Confirmed by reading the source: isStaleInProgress() and this reap step
   * check only `stage`/`updatedAt` — never `source` or any track field — so
   * there is no code-level reason a `source: 'recurring'` row (the exact
   * shape nightly-loop/route.ts's company-track branch seeds at
   * `stage: 'in_progress'`) would be treated differently from any other
   * orphaned row. This test makes that explicit and real wrench's actual
   * stuck row shape, rather than leaving it implied by the generic
   * `source: 'cody'` fixture default every other reaper test above uses.
   *
   * (#2223's real root cause turned out to be upstream of this reaper
   * entirely — the company-track branch's OWN true-up step, #2132/#2137's
   * give-up logic, is what actually clears a stuck company-track row once
   * core's swarm status resolves; this reaper is the generic fallback
   * backstop. Both paths independently reaching a company-track row is
   * exactly the redundancy #2223 asked to confirm, not a contradiction.)
   */
  it('#2223 — reaps a stale in_progress company-track seeded row (source: recurring) exactly like any other orphaned task', async () => {
    const stuckCompanyTrackRow = task({
      id: 'wrench-nightly',
      scopeKey: 'admin@ainative.studio::wrench',
      title: 'Nightly backlog: wrench',
      source: 'recurring',
      stage: 'in_progress',
      updatedAt: '2000-01-01T00:00:00.000Z',
    })
    h.listTasks.mockResolvedValue([stuckCompanyTrackRow])
    const res = await runTaskResolutions('admin@ainative.studio::wrench', 'wrench')
    expect(res.reaped).toBe(1)
    expect(h.updateTask).toHaveBeenCalledWith(
      'admin@ainative.studio::wrench',
      'wrench-nightly',
      expect.objectContaining({ stage: 'todo' }),
    )
  })
})

/**
 * #2105 — real root cause behind wrench's 19 consecutive nightly failures
 * (see the issue and GET /api/build/tasks?companyId=wrench live evidence): a
 * bare `await resolveTask(...)` had no bound, so a company whose resolution
 * ran long enough could get hard-killed by the route's own maxDuration with
 * the task stuck `in_progress` — discovered only a day later by
 * isStaleInProgress's reaper. These tests prove the fix: a per-task timeout
 * that defers the task back to `todo` immediately, and a pre-flight deadline
 * check that refuses to even start a task with too little time left.
 */
describe('runTaskResolutions enforces a per-task deadline (#2105)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('defers a task that does not finish within PER_TASK_TIMEOUT_MS, resetting it to todo with an honest reason', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'slow', stage: 'todo' })])
    // resolveTask() never resolves within this test — simulates a genuinely
    // hung LLM-implement/coverage call.
    h.resolveTask.mockReturnValue(new Promise(() => {}))

    const resultPromise = runTaskResolutions('a::b', 'my-co')
    await vi.advanceTimersByTimeAsync(90_000)
    const res = await resultPromise

    expect(res).toEqual({ attempted: 1, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 1 })
    expect(h.updateTask).toHaveBeenCalledWith('a::b', 'slow', expect.objectContaining({
      stage: 'todo',
      output: expect.stringContaining('Deferred'),
    }))
  })

  it('does not start a new task when less than PER_TASK_TIMEOUT_MS remains before the deadline', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'never-attempted', stage: 'todo' })])
    const deadline = Date.now() + 1_000 // far less than the 90s per-task timeout
    const res = await runTaskResolutions('a::b', 'my-co', null, deadline)

    expect(res).toEqual({ attempted: 0, completed: 0, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
    expect(h.resolveTask).not.toHaveBeenCalled()
    // Never touched — stays exactly `todo`, no wasted in_progress write.
    expect(h.updateTask).not.toHaveBeenCalled()
  })

  it('still attempts a task when comfortably more than PER_TASK_TIMEOUT_MS remains before the deadline', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'fine', stage: 'todo' })])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const deadline = Date.now() + 10 * 60 * 1000 // 10 minutes — plenty of room
    const res = await runTaskResolutions('a::b', 'my-co', null, deadline)

    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('with no deadline passed at all, preserves today\'s unbounded behavior for a fast task', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'fast', stage: 'todo' })])
    h.resolveTask.mockResolvedValue({ ok: true, stage: 'completed' })
    const res = await runTaskResolutions('a::b', 'my-co')

    expect(res).toEqual({ attempted: 1, completed: 1, merged: 0, redeployed: 0, reaped: 0, completedNoCoverage: 0, deferred: 0 })
  })

  it('a deferred task does not count as merged/redeployed/completedNoCoverage', async () => {
    h.listTasks.mockResolvedValue([task({ id: 'slow2', stage: 'todo' })])
    h.resolveTask.mockReturnValue(new Promise(() => {}))

    const resultPromise = runTaskResolutions('a::b', 'my-co')
    await vi.advanceTimersByTimeAsync(90_000)
    const res = await resultPromise

    expect(res.merged).toBe(0)
    expect(res.redeployed).toBe(0)
    expect(res.completedNoCoverage).toBe(0)
    expect(res.deferred).toBe(1)
  })
})
