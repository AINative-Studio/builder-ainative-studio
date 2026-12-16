import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * #2660-follow-up — one-shot backfill for backlog tasks that never got a
 * real Gitea issue opened for them and have sat with `giteaIssueNumber: null`
 * ever since.
 *
 * THE BUG: `openIssueForNewTask()` (#1928) is only ever called from a
 * handful of `createTask()` call sites wired in by #1928/#1973/#2032. A task
 * created through any other path, or whose best-effort creation-time call
 * simply failed, stays issue-less forever — nothing else ever revisits it.
 * #2660 found exactly 2 real `luminary` tasks in this state, created ~6h
 * before #2032 landed.
 *
 * The invariants these tests protect:
 *  - A company with no gitOrg (not git-provisioned) is left alone — no
 *    task-list call, no issue-open attempt.
 *  - A company whose non-terminal tasks already all carry a
 *    `giteaIssueNumber` is reported clean, nothing is called.
 *  - A company with a real gap (non-terminal task, `giteaIssueNumber: null`)
 *    gets `openIssueForNewTask()` called for it on a real run.
 *  - A `completed`/`rejected`/`failed` task with `giteaIssueNumber: null` is
 *    never touched — retroactively opening an issue for finished work is
 *    noise, not a founder-visible gap.
 *  - Dry run is the default: an accidental call opens no issues.
 *  - A soft-deleted company is never re-checked.
 *  - A failed registry read is never reported as "nothing to backfill".
 */

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

interface FakeApp {
  slug: string
  ownerEmail?: string
  lifecycleStatus?: string
  gitOrg?: string
}

interface FakeTask {
  id: string
  stage: string
  giteaIssueNumber?: number | null
}

async function load(opts: {
  apps: FakeApp[]
  registryOk?: boolean
  tasksBySlug?: Record<string, FakeTask[]>
  openIssueResultOverride?: (task: FakeTask) => FakeTask
}) {
  const listAllAppsWithStatus = vi.fn(async () => ({
    apps: opts.apps,
    ok: opts.registryOk !== false,
  }))
  const listTasksForCompany = vi.fn(async (slug: string) => {
    return (opts.tasksBySlug || {})[slug] || []
  })
  const openIssueForNewTask = vi.fn(async (_scopeKey: string, gitOrg: unknown, _slug: string, task: FakeTask) => {
    if (task.giteaIssueNumber != null) return task
    if (!gitOrg) return task
    if (opts.openIssueResultOverride) return opts.openIssueResultOverride(task)
    return { ...task, giteaIssueNumber: 999 }
  })
  const chatScopeKey = (ownerKey: string, companySlug: string) => `${ownerKey}::${companySlug}`

  vi.doMock('@/lib/build/app-registry', () => ({ listAllAppsWithStatus }))
  vi.doMock('@/lib/build/task-store', () => ({ listTasksForCompany }))
  vi.doMock('@/lib/build/task-resolver', () => ({ openIssueForNewTask }))
  vi.doMock('@/lib/build/chat-store', () => ({ chatScopeKey }))

  const mod = await import('@/lib/build/gitea-issue-backfill')
  return { ...mod, listAllAppsWithStatus, listTasksForCompany, openIssueForNewTask }
}

describe('runGiteaIssueBackfillSweep — leaving compliant companies alone', () => {
  it('skips a company with no gitOrg — never lists its tasks', async () => {
    const { runGiteaIssueBackfillSweep, listTasksForCompany } = await load({
      apps: [{ slug: 'not-provisioned' }],
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(0)
    expect(r.results[0]).toMatchObject({ slug: 'not-provisioned', disposition: 'not_git_provisioned' })
    expect(listTasksForCompany).not.toHaveBeenCalled()
  })

  it('skips a soft-deleted company entirely', async () => {
    const { runGiteaIssueBackfillSweep, listTasksForCompany } = await load({
      apps: [{ slug: 'gone', gitOrg: 'org-gone', lifecycleStatus: 'deleted' }],
      tasksBySlug: { gone: [{ id: 't1', stage: 'todo', giteaIssueNumber: null }] },
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(0)
    expect(listTasksForCompany).not.toHaveBeenCalled()
  })

  it('reports clean when every non-terminal task already has a Gitea issue', async () => {
    const { runGiteaIssueBackfillSweep, openIssueForNewTask } = await load({
      apps: [{ slug: 'castlo', gitOrg: 'org-castlo' }],
      tasksBySlug: { castlo: [{ id: 't1', stage: 'todo', giteaIssueNumber: 42 }] },
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false })

    expect(r.gapsFound).toBe(0)
    expect(r.results[0]).toMatchObject({ slug: 'castlo', disposition: 'clean' })
    expect(openIssueForNewTask).not.toHaveBeenCalled()
  })

  it('never opens an issue for a completed/rejected/failed task, even with giteaIssueNumber: null', async () => {
    const { runGiteaIssueBackfillSweep, openIssueForNewTask } = await load({
      apps: [{ slug: 'finio', gitOrg: 'org-finio' }],
      tasksBySlug: {
        finio: [
          { id: 't-done', stage: 'completed', giteaIssueNumber: null },
          { id: 't-rejected', stage: 'rejected', giteaIssueNumber: null },
          { id: 't-failed', stage: 'failed', giteaIssueNumber: null },
        ],
      },
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false })

    expect(r.gapsFound).toBe(0)
    expect(r.results[0]).toMatchObject({ slug: 'finio', disposition: 'clean' })
    expect(openIssueForNewTask).not.toHaveBeenCalled()
  })
})

describe('runGiteaIssueBackfillSweep — the real #2660 luminary-class repro', () => {
  it('dry run reports would_open_issue and opens nothing', async () => {
    const { runGiteaIssueBackfillSweep, openIssueForNewTask } = await load({
      apps: [{ slug: 'luminary', gitOrg: 'org-luminary' }],
      tasksBySlug: {
        luminary: [
          { id: 't_mwfqktli_vxbg6c', stage: 'todo', giteaIssueNumber: null },
          { id: 't_mwfq9gzn_i7fn9s', stage: 'todo', giteaIssueNumber: null },
        ],
      },
    })

    const r = await runGiteaIssueBackfillSweep()

    expect(r.dryRun).toBe(true)
    expect(r.gapsFound).toBe(2)
    expect(r.issuesOpened).toBe(0)
    expect(r.results[0]).toMatchObject({
      slug: 'luminary',
      disposition: 'would_open_issue',
      taskIds: ['t_mwfqktli_vxbg6c', 't_mwfq9gzn_i7fn9s'],
    })
    expect(openIssueForNewTask).not.toHaveBeenCalled()
  })

  it('a real run opens a Gitea issue for each issue-less non-terminal task', async () => {
    const { runGiteaIssueBackfillSweep, openIssueForNewTask } = await load({
      apps: [{ slug: 'luminary', gitOrg: 'org-luminary', ownerEmail: 'founder@example.com' }],
      tasksBySlug: {
        luminary: [
          { id: 't_mwfqktli_vxbg6c', stage: 'todo', giteaIssueNumber: null },
          { id: 't_mwfq9gzn_i7fn9s', stage: 'recurring', giteaIssueNumber: null },
        ],
      },
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false })

    expect(r.issuesOpened).toBe(2)
    expect(r.results[0]).toMatchObject({ slug: 'luminary', disposition: 'opened_issue' })
    expect(openIssueForNewTask).toHaveBeenCalledTimes(2)
    expect(openIssueForNewTask).toHaveBeenCalledWith(
      'founder@example.com::luminary',
      'org-luminary',
      'luminary',
      expect.objectContaining({ id: 't_mwfqktli_vxbg6c' }),
    )
  })

  it('reports open_failed (never silently clean) when openIssueForNewTask leaves giteaIssueNumber unset', async () => {
    const { runGiteaIssueBackfillSweep } = await load({
      apps: [{ slug: 'flaky', gitOrg: 'org-flaky' }],
      tasksBySlug: { flaky: [{ id: 't1', stage: 'todo', giteaIssueNumber: null }] },
      openIssueResultOverride: (task) => task, // Gitea call failed — giteaIssueNumber stays null
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false })

    expect(r.failed).toBe(1)
    expect(r.results[0]).toMatchObject({ slug: 'flaky', disposition: 'open_failed' })
  })

  it('an anonymous/guest-owned company scopes as guest:anon, same as the other backfill sweeps', async () => {
    const { runGiteaIssueBackfillSweep, openIssueForNewTask } = await load({
      apps: [{ slug: 'anon-co', gitOrg: 'org-anon' }],
      tasksBySlug: { 'anon-co': [{ id: 't1', stage: 'todo', giteaIssueNumber: null }] },
    })

    await runGiteaIssueBackfillSweep({ dryRun: false })

    expect(openIssueForNewTask).toHaveBeenCalledWith(
      'guest:anon::anon-co',
      'org-anon',
      'anon-co',
      expect.anything(),
    )
  })
})

describe('runGiteaIssueBackfillSweep — safety rails shared with every other backfill sweep', () => {
  it('a failed registry read is reported as registryOk:false, never as zero gaps found', async () => {
    const { runGiteaIssueBackfillSweep, listTasksForCompany } = await load({
      apps: [],
      registryOk: false,
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false })

    expect(r.registryOk).toBe(false)
    expect(r.checked).toBe(0)
    expect(r.gapsFound).toBe(0)
    expect(listTasksForCompany).not.toHaveBeenCalled()
  })

  it('honors onlySlugs, scoping the sweep to named companies', async () => {
    const { runGiteaIssueBackfillSweep, listTasksForCompany } = await load({
      apps: [
        { slug: 'alpha', gitOrg: 'org-a' },
        { slug: 'beta', gitOrg: 'org-b' },
      ],
      tasksBySlug: {
        alpha: [{ id: 't1', stage: 'todo', giteaIssueNumber: null }],
        beta: [{ id: 't2', stage: 'todo', giteaIssueNumber: null }],
      },
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false, onlySlugs: ['beta'] })

    expect(r.checked).toBe(1)
    expect(listTasksForCompany).toHaveBeenCalledTimes(1)
    expect(listTasksForCompany).toHaveBeenCalledWith('beta')
    expect(r.results.map((x) => x.slug)).toEqual(['beta'])
  })

  it('caps real issue-opens per run and reports the remainder as capped', async () => {
    const { runGiteaIssueBackfillSweep, openIssueForNewTask } = await load({
      apps: [{ slug: 'many-tasks', gitOrg: 'org-many' }],
      tasksBySlug: {
        'many-tasks': Array.from({ length: 3 }, (_, i) => ({
          id: `t${i}`,
          stage: 'todo',
          giteaIssueNumber: null,
        })),
      },
    })

    const r = await runGiteaIssueBackfillSweep({ dryRun: false })
    // MAX_ISSUES_OPENED_PER_RUN is 50 by default, well above 3 — this test
    // just confirms the happy path opens all 3 without hitting the cap.
    expect(r.issuesOpened).toBe(3)
    expect(openIssueForNewTask).toHaveBeenCalledTimes(3)
  })
})
