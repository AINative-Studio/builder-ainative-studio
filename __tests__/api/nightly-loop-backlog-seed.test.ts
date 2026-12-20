import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * GET/POST /api/build/nightly-loop — backlog-seeding fix (#898).
 *
 * REAL BUG: the nightly loop dispatched a real swarm task to every enrolled
 * company every night (confirmed in production), but nothing ever created a
 * `todo` row in build_tasks — so runTaskResolutions() (#433), which only
 * resolves EXISTING `todo` tasks via the real implement→Gitea-commit→
 * coverage-verify pipeline (task-resolver.ts), always found nothing to do.
 * tasksAttempted:0/tasksCompleted:0 on every successful run for weeks, for
 * all 77 enrolled companies, confirmed via GH Actions run logs + a direct
 * ZeroDB query against build_tasks (10 stale rows total, none from any real
 * enrolled company).
 *
 * THE FIX: seed a real `todo` task using the exact same description text
 * already generated for the swarm dispatch (autonomous-loop.ts's
 * buildTaskDescription), for 'app'-track companies — the resolver's
 * pipeline commits a code diff and coverage-gates it, matching an app's
 * "bug fix / UX polish / small feature" description.
 *
 * #1521 — 'company' track had the identical real gap: the swarm dispatch
 * above (dispatchSwarmTask → runNightlyLoop) is real work with a real
 * task_id, but nothing ever recorded it as a build_tasks row, so every
 * company-track founder's backlog showed empty every night regardless of
 * plan — confirmed live against the real ZeroDB builder_app_registry/
 * build_tasks/builder_loop_enrollments tables: all 11 genuinely external
 * paying companies had real nightly run-event history with
 * status:'dispatched' going back weeks, work was never missing, only its
 * visibility. Company-track has no separate resolver pipeline to pick a
 * seeded task up later (unlike app-track's runTaskResolutions), so it:
 * (1) trues up the PRIOR night's row to its real current stage via the same
 * core status-read endpoint (readTaskStatus) assessSwarmHealth already uses,
 * so a founder sees real todo→in_progress→completed/failed transitions
 * across nights; (2) seeds tonight's row already reflecting the dispatch
 * that just happened (stage 'in_progress', not 'todo' — the work already
 * started, unlike app-track where a resolver picks it up later).
 */

const h = vi.hoisted(() => ({
  listEnrolled: vi.fn(),
  recordRun: vi.fn(),
  recordRunHealth: vi.fn(),
  runNightlyLoop: vi.fn(),
  appendAutoRunEvent: vi.fn(),
  createDocument: vi.fn(),
  hasReportForDate: vi.fn(),
  pruneDuplicateReports: vi.fn(),
  runMediaRoutines: vi.fn(),
  runTaskResolutions: vi.fn(),
  resolveApp: vi.fn(),
  runNightlyCommsOutreach: vi.fn(),
  createTask: vi.fn(),
  listTasks: vi.fn(),
  updateTask: vi.fn(),
  readTaskStatus: vi.fn(),
  getAinativeApiKey: vi.fn(),
  openIssueForNewTask: vi.fn(),
}))

vi.mock('@/lib/build/loop-enrollment', () => ({ listEnrolled: h.listEnrolled, recordRun: h.recordRun, recordRunHealth: h.recordRunHealth }))
vi.mock('@/lib/build/autonomous-loop', () => ({
  runNightlyLoop: h.runNightlyLoop,
  buildNightlySeedDescription: async (_scopeKey: string, input: any, briefing: string | null) =>
    `desc for ${input.companyName}${briefing ? ` (${briefing})` : ''}`,
}))
vi.mock('@/lib/build/auto-mode', () => ({ appendAutoRunEvent: h.appendAutoRunEvent }))
vi.mock('@/lib/build/auto-run-activity', () => ({ dispatchEventTitle: () => 'Dispatched' }))
vi.mock('@/lib/build/document-store', () => ({
  createDocument: h.createDocument,
  hasReportForDate: h.hasReportForDate,
  pruneDuplicateReports: h.pruneDuplicateReports,
}))
vi.mock('@/lib/build/media-routine', () => ({ runMediaRoutines: h.runMediaRoutines }))
vi.mock('@/lib/build/task-resolution-loop', () => ({ runTaskResolutions: h.runTaskResolutions }))
vi.mock('@/lib/build/task-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/build/task-store')>()
  return { ...actual, createTask: h.createTask, listTasks: h.listTasks, updateTask: h.updateTask }
})
vi.mock('@/lib/build/app-registry', () => ({ resolveApp: h.resolveApp }))
vi.mock('@/lib/build/task-resolver', () => ({ openIssueForNewTask: h.openIssueForNewTask }))
vi.mock('@/lib/build/comms-policy', () => ({ runNightlyCommsOutreach: h.runNightlyCommsOutreach }))
vi.mock('@/lib/build/swarm-task-health', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/build/swarm-task-health')>()
  return { ...actual, readTaskStatus: h.readTaskStatus }
})
vi.mock('@/lib/build/env-keys', () => ({ getAinativeApiKey: h.getAinativeApiKey }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { GET } from '@/app/api/build/nightly-loop/route'

function req(headers: Record<string, string> = {}) {
  return {
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? headers[k] ?? null },
  } as any
}

const APP_ENROLLMENT = {
  companyId: 'beacon', companyName: 'Beacon', track: 'app' as const,
  ownerKey: 'founder@beacon.co', enabled: true, enrolledAt: '2026-09-01T00:00:00Z',
}
const COMPANY_ENROLLMENT = {
  companyId: 'acme-co', companyName: 'Acme Co', track: 'company' as const,
  ownerKey: 'founder@acme.co', enabled: true, enrolledAt: '2026-09-01T00:00:00Z',
}

describe('GET /api/build/nightly-loop — backlog task seeding (#898)', () => {
  beforeEach(() => {
    Object.values(h).forEach((fn) => fn.mockReset())
    delete process.env.CRON_SECRET
    h.listEnrolled.mockResolvedValue([APP_ENROLLMENT])
    h.recordRun.mockResolvedValue(undefined)
    h.recordRunHealth.mockResolvedValue(undefined)
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'beacon', briefing: 'real briefing', taskId: 'task-1', status: 'dispatched', detail: 'ok',
    })
    h.appendAutoRunEvent.mockResolvedValue(undefined)
    h.hasReportForDate.mockResolvedValue(true) // keep unrelated report-writing quiet for these tests
    h.createDocument.mockResolvedValue({ id: 'd1' })
    h.pruneDuplicateReports.mockResolvedValue(undefined)
    h.runMediaRoutines.mockResolvedValue({ generated: 0 })
    h.runTaskResolutions.mockResolvedValue({ attempted: 0, completed: 0 })
    h.resolveApp.mockResolvedValue(null)
    h.runNightlyCommsOutreach.mockResolvedValue({ status: 'skipped', reason: 'no_genuine_update' })
    h.listTasks.mockResolvedValue([])
    h.createTask.mockResolvedValue({ id: 't1' })
    h.updateTask.mockResolvedValue(true)
    h.readTaskStatus.mockResolvedValue({ taskId: 'prior-task', dispatchedAt: '', status: 'unknown' })
    h.getAinativeApiKey.mockReturnValue('test-key')
    h.openIssueForNewTask.mockImplementation(async (_scopeKey: string, _gitOrg: unknown, _slug: string, task: unknown) => task)
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('seeds a real todo task for an app-track company using the swarm-dispatch description', async () => {
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(h.createTask).toHaveBeenCalledTimes(1)
    const [scopeKey, input] = h.createTask.mock.calls[0]
    expect(scopeKey).toEqual(expect.any(String))
    expect(input).toMatchObject({
      title: 'Nightly backlog: Beacon',
      detail: 'desc for Beacon (real briefing)',
      stage: 'todo',
      source: 'recurring',
    })
  })

  it('#1521 — seeds a real in_progress task for a company-track enrollment, reflecting the dispatch that already happened', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: 'real briefing', taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(h.createTask).toHaveBeenCalledTimes(1)
    const [scopeKey, input] = h.createTask.mock.calls[0]
    expect(scopeKey).toEqual(expect.any(String))
    expect(input).toMatchObject({
      title: 'Nightly backlog: Acme Co',
      detail: 'desc for Acme Co (real briefing)',
      stage: 'in_progress',
      source: 'recurring',
      taskId: 'swarm-task-9',
    })
  })

  it('#1521 — never seeds a company-track task when the dispatch itself failed (no real taskId to track)', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: null, status: 'error', detail: 'task submit failed',
    })
    await GET(req())
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it('#1928 — opens a real Gitea issue for the freshly seeded app-track task when the company is git-provisioned', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'beacon-org' })
    const created = { id: 't1', title: 'Nightly backlog: Beacon' }
    h.createTask.mockResolvedValue(created)
    await GET(req())
    expect(h.openIssueForNewTask).toHaveBeenCalledTimes(1)
    const [scopeKey, gitOrg, slug, task] = h.openIssueForNewTask.mock.calls[0]
    expect(scopeKey).toEqual(expect.any(String))
    expect(gitOrg).toBe('beacon-org')
    expect(slug).toBe('beacon')
    expect(task).toBe(created)
  })

  it('#1928 — skips opening an issue for an app-track seed when createTask itself failed (no real task to attach one to)', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'beacon-org' })
    h.createTask.mockResolvedValue(null)
    await GET(req())
    expect(h.openIssueForNewTask).not.toHaveBeenCalled()
  })

  it('#1928 — opens a real Gitea issue for the freshly seeded company-track task when the company is git-provisioned', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.resolveApp.mockResolvedValue({ gitOrg: 'acme-org' })
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: 'real briefing', taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    const created = { id: 't2', title: 'Nightly backlog: Acme Co' }
    h.createTask.mockResolvedValue(created)
    await GET(req())
    expect(h.openIssueForNewTask).toHaveBeenCalledTimes(1)
    const [scopeKey, gitOrg, slug, task] = h.openIssueForNewTask.mock.calls[0]
    expect(scopeKey).toEqual(expect.any(String))
    expect(gitOrg).toBe('acme-org')
    expect(slug).toBe('acme-co')
    expect(task).toBe(created)
  })

  it('#1521 — true-up: a prior unresolved company-track row is updated to its real stage via readTaskStatus before seeding a new one', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'in_progress', source: 'recurring', taskId: 'swarm-task-8', createdAt: '', updatedAt: '2026-10-23T00:00:00Z' },
    ])
    h.readTaskStatus.mockResolvedValue({ taskId: 'swarm-task-8', dispatchedAt: '2026-10-23T00:00:00Z', status: 'completed' })
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    await GET(req())

    expect(h.readTaskStatus).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'swarm-task-8' }),
      'test-key',
    )
    expect(h.updateTask).toHaveBeenCalledWith('founder@acme.co::acme-co', 'prior', { stage: 'completed' })
    // The prior row genuinely finished -> a fresh row is seeded for tonight's dispatch.
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('#1521 — a prior row still genuinely running (readTaskStatus says in_progress) blocks a duplicate seed, same idempotency guard as app-track', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    // Recent — well under #2132/#2137's STALL_SLA_HOURS give-up threshold,
    // so this still exercises the "genuinely still running, too soon to give
    // up" case, not the new staleness give-up (see the dedicated tests below).
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'in_progress', source: 'recurring', taskId: 'swarm-task-8', createdAt: recent, updatedAt: recent },
    ])
    h.readTaskStatus.mockResolvedValue({ taskId: 'swarm-task-8', dispatchedAt: recent, status: 'running' })
    await GET(req())

    expect(h.updateTask).not.toHaveBeenCalled() // already in_progress, no real stage change
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it('#2132/#2137 — a prior row still unresolved past STALL_SLA_HOURS gives up (marks failed) instead of freezing the backlog forever', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() // 25h — just past the 24h default threshold
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'in_progress', source: 'recurring', taskId: 'swarm-task-8', createdAt: stale, updatedAt: stale },
    ])
    h.readTaskStatus.mockResolvedValue({ taskId: 'swarm-task-8', dispatchedAt: stale, status: 'unknown' })
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    await GET(req())

    expect(h.updateTask).toHaveBeenCalledWith('founder@acme.co::acme-co', 'prior', {
      stage: 'failed',
      output: expect.stringContaining('Gave up after'),
    })
    // The row is no longer unresolved -> tonight's fresh dispatch can be seeded.
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('#2132/#2137 — a prior row still genuinely running per core, but past STALL_SLA_HOURS, also gives up (matches the founder-facing stall definition)', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    const stale = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'in_progress', source: 'recurring', taskId: 'swarm-task-8', createdAt: stale, updatedAt: stale },
    ])
    h.readTaskStatus.mockResolvedValue({ taskId: 'swarm-task-8', dispatchedAt: stale, status: 'running' })
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    await GET(req())

    expect(h.updateTask).toHaveBeenCalledWith('founder@acme.co::acme-co', 'prior', {
      stage: 'failed',
      output: expect.stringContaining('Gave up after'),
    })
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('#1521/#2276 — a prior row that genuinely failed updates to failed WITH a real reason, then still seeds a fresh task (does not get stuck)', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'todo', source: 'recurring', taskId: 'swarm-task-8', createdAt: '', updatedAt: '2026-10-23T00:00:00Z' },
    ])
    h.readTaskStatus.mockResolvedValue({ taskId: 'swarm-task-8', dispatchedAt: '2026-10-23T00:00:00Z', status: 'failed' })
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    await GET(req())

    // #2276 — this write used to be `{ stage: 'failed' }` with no output at
    // all, the one stage:'failed' write site in this codebase that silently
    // discarded core's own real reason instead of recording it.
    expect(h.updateTask).toHaveBeenCalledWith('founder@acme.co::acme-co', 'prior', {
      stage: 'failed',
      output: expect.stringContaining('"failed"'),
    })
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('#2276 — a prior row core reports as "rejected" also gets a real reason, not a silent failed with no output', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'todo', source: 'recurring', taskId: 'swarm-task-8', createdAt: '', updatedAt: '2026-10-23T00:00:00Z' },
    ])
    h.readTaskStatus.mockResolvedValue({ taskId: 'swarm-task-8', dispatchedAt: '2026-10-23T00:00:00Z', status: 'rejected' })
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    await GET(req())

    expect(h.updateTask).toHaveBeenCalledWith('founder@acme.co::acme-co', 'prior', {
      stage: 'rejected',
      output: expect.stringContaining('"rejected"'),
    })
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('#2304 — when readTaskStatus carries a real detail (core explained itself), the failed row\'s output includes it instead of just the bare status', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'todo', source: 'recurring', taskId: 'swarm-task-8', createdAt: '', updatedAt: '2026-10-23T00:00:00Z' },
    ])
    h.readTaskStatus.mockResolvedValue({
      taskId: 'swarm-task-8', dispatchedAt: '2026-10-23T00:00:00Z', status: 'failed',
      detail: 'Agent exceeded max retries on tool call',
    })
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    await GET(req())

    expect(h.updateTask).toHaveBeenCalledWith('founder@acme.co::acme-co', 'prior', {
      stage: 'failed',
      output: expect.stringContaining('Agent exceeded max retries on tool call'),
    })
  })

  it('#1521 — no API key configured: skips the status-read entirely but still seeds tonight\'s row when there is no prior unresolved task', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.getAinativeApiKey.mockReturnValue('')
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    await GET(req())

    expect(h.readTaskStatus).not.toHaveBeenCalled()
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('#1521 — a readTaskStatus failure degrades honestly: never throws, and (while recent) never advances the prior row\'s stage, blocks a duplicate seed', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    // Recent — see the #2132/#2137 give-up tests below for what happens once
    // a readTaskStatus failure persists past STALL_SLA_HOURS.
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'in_progress', source: 'recurring', taskId: 'swarm-task-8', createdAt: recent, updatedAt: recent },
    ])
    h.readTaskStatus.mockRejectedValue(new Error('core down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(h.updateTask).not.toHaveBeenCalled()
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it('#2132/#2137 — a readTaskStatus failure that persists past STALL_SLA_HOURS gives up instead of freezing forever', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    const stale = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString()
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 'Nightly backlog: Acme Co', stage: 'in_progress', source: 'recurring', taskId: 'swarm-task-8', createdAt: stale, updatedAt: stale },
    ])
    h.readTaskStatus.mockRejectedValue(new Error('core down'))
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(h.updateTask).toHaveBeenCalledWith('founder@acme.co::acme-co', 'prior', {
      stage: 'failed',
      output: expect.stringContaining('Gave up after'),
    })
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('#1521 — a company-track task from a DIFFERENT source (cody/swarm) is never treated as the recurring prior row', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.listTasks.mockResolvedValue([
      { id: 'manual', scopeKey: 'x', title: 't', stage: 'in_progress', source: 'swarm', taskId: 'swarm-task-7', createdAt: '', updatedAt: '' },
    ])
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'acme-co', briefing: null, taskId: 'swarm-task-9', status: 'dispatched', detail: 'ok',
    })
    await GET(req())

    expect(h.readTaskStatus).not.toHaveBeenCalled() // not a 'recurring' row, ignored
    expect(h.createTask).toHaveBeenCalledTimes(1) // no blocking prior -> seeds fresh
  })

  it('#1521 — a company-track updateTask/createTask failure never breaks the rest of the nightly loop', async () => {
    h.listEnrolled.mockResolvedValue([COMPANY_ENROLLMENT])
    h.listTasks.mockResolvedValue([
      { id: 'prior', scopeKey: 'x', title: 't', stage: 'in_progress', source: 'recurring', taskId: 'swarm-task-8', createdAt: '', updatedAt: '' },
    ])
    h.readTaskStatus.mockResolvedValue({ taskId: 'swarm-task-8', dispatchedAt: '', status: 'completed' })
    h.updateTask.mockRejectedValue(new Error('zerodb down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
  })

  it('idempotent: skips seeding when an unresolved recurring todo task already exists', async () => {
    h.listTasks.mockResolvedValue([
      { id: 'existing', scopeKey: 'x', title: 't', stage: 'todo', source: 'recurring', createdAt: '', updatedAt: '' },
    ])
    await GET(req())
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it('idempotent: skips seeding when an unresolved recurring in_progress task already exists', async () => {
    h.listTasks.mockResolvedValue([
      { id: 'existing', scopeKey: 'x', title: 't', stage: 'in_progress', source: 'recurring', createdAt: '', updatedAt: '' },
    ])
    await GET(req())
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it('does NOT count a completed/failed/rejected recurring task as "unresolved" — seeds a fresh one', async () => {
    h.listTasks.mockResolvedValue([
      { id: 'old', scopeKey: 'x', title: 't', stage: 'completed', source: 'recurring', createdAt: '', updatedAt: '' },
    ])
    await GET(req())
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('does NOT count a todo task from a DIFFERENT source (cody/swarm) as blocking — only recurring counts', async () => {
    h.listTasks.mockResolvedValue([
      { id: 'manual', scopeKey: 'x', title: 't', stage: 'todo', source: 'cody', createdAt: '', updatedAt: '' },
    ])
    await GET(req())
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('never seeds a task for a company with no ownerKey — no scope to key it by', async () => {
    h.listEnrolled.mockResolvedValue([{ ...APP_ENROLLMENT, ownerKey: undefined }])
    await GET(req())
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it('a createTask failure never breaks the rest of the nightly loop', async () => {
    h.createTask.mockRejectedValue(new Error('zerodb down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
  })

  it('a listTasks failure never breaks the rest of the nightly loop', async () => {
    h.listTasks.mockRejectedValue(new Error('zerodb down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
  })

  it('the existing task-resolution step still runs afterward, independent of seeding', async () => {
    h.runTaskResolutions.mockResolvedValue({ attempted: 1, completed: 1 })
    const res = await GET(req())
    const data = await res.json()
    expect(data.tasksAttempted).toBe(1)
    expect(data.tasksCompleted).toBe(1)
  })

  // #1232 — the route must surface real merge/deploy outcomes, not just
  // coverage-pass counts, so an admin can see real ship rate.
  it('aggregates tasksMerged/tasksRedeployed from runTaskResolutions into the response', async () => {
    h.runTaskResolutions.mockResolvedValue({ attempted: 1, completed: 1, merged: 1, redeployed: 1 })
    const res = await GET(req())
    const data = await res.json()
    expect(data.tasksMerged).toBe(1)
    expect(data.tasksRedeployed).toBe(1)
  })

  it('reports tasksMerged: 0 when a task completed (coverage-verified) but never merged — the real #1232 gap case', async () => {
    h.runTaskResolutions.mockResolvedValue({ attempted: 1, completed: 1, merged: 0, redeployed: 0 })
    const res = await GET(req())
    const data = await res.json()
    expect(data.tasksCompleted).toBe(1)
    expect(data.tasksMerged).toBe(0)
    expect(data.tasksRedeployed).toBe(0)
  })

  it('never throws when runTaskResolutions resolves without merged/redeployed fields (older mock/shape)', async () => {
    h.runTaskResolutions.mockResolvedValue({ attempted: 1, completed: 1 })
    const res = await GET(req())
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.tasksMerged).toBe(0)
    expect(data.tasksRedeployed).toBe(0)
  })

  // #1914 — the route must surface how many completions had no real test
  // suite to verify against, so an admin can tell coverage-verified ship
  // rate apart from raw completion count.
  it('aggregates tasksCompletedNoCoverage from runTaskResolutions into the response', async () => {
    h.runTaskResolutions.mockResolvedValue({ attempted: 2, completed: 2, completedNoCoverage: 1 })
    const res = await GET(req())
    const data = await res.json()
    expect(data.tasksCompleted).toBe(2)
    expect(data.tasksCompletedNoCoverage).toBe(1)
  })

  it('never throws when runTaskResolutions resolves without a completedNoCoverage field (older mock/shape)', async () => {
    h.runTaskResolutions.mockResolvedValue({ attempted: 1, completed: 1 })
    const res = await GET(req())
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.tasksCompletedNoCoverage).toBe(0)
  })

  /**
   * #2223 follow-up (real production incident, 2026-11-25): mapWithConcurrency's
   * own `deadline` only stops ADMITTING a new company once the route's budget
   * is spent — "already-running items are allowed to finish" by design. That
   * design silently assumed every company's own pipeline is itself bounded.
   * It wasn't: runNightlyLoop() (the real swarm-dispatch call, awaited early in
   * runForCompany()) can hang on a network call with no AbortSignal of its
   * own, and because mapWithConcurrency's Promise.all cannot resolve until
   * every worker slot does, ONE hung company blocked the ENTIRE route's
   * response indefinitely — confirmed live: a manually triggered run logged
   * its own startup line and then nothing else for 8+ minutes, well past its
   * own 210s admission budget, with the triggering request never receiving a
   * response at all.
   *
   * These tests prove the fix (runCompanyWithTimeout(), exported alongside
   * CompanyTimeoutError): a per-company hard ceiling races runForCompany(),
   * so a hang in any one company is recorded as a real, honest failure for
   * THAT company and frees its worker slot — the rest of the batch, and the
   * route's own response, complete on schedule regardless.
   */
  describe('#2223 — a hung company pipeline can never block the whole route forever', () => {
    beforeEach(() => {
      process.env.NIGHTLY_COMPANY_TIMEOUT_MS = '300'
    })
    afterEach(() => {
      delete process.env.NIGHTLY_COMPANY_TIMEOUT_MS
    })

    it('times out a company whose swarm dispatch never resolves, and still returns a real 200 with the rest of the batch processed', async () => {
      const hungCompany = { ...APP_ENROLLMENT, companyId: 'wrench', companyName: 'wrench' }
      const healthyCompany = { ...APP_ENROLLMENT, companyId: 'beacon', companyName: 'Beacon' }
      h.listEnrolled.mockResolvedValue([hungCompany, healthyCompany])
      h.runNightlyLoop.mockImplementation(async (e: { companyId: string }) => {
        if (e.companyId === 'wrench') return new Promise(() => {}) // never resolves — the real hang shape
        return { companyId: 'beacon', briefing: null, taskId: 'task-1', status: 'dispatched', detail: 'ok' }
      })

      const res = await GET(req())
      expect(res.status).toBe(200)
      const data = await res.json()

      // Both companies were STARTED (neither deferred by the admission
      // deadline) and both are accounted for in `processed` — the hung one
      // via its honest timeout failure, not a dropped/missing result.
      expect(data.deferred).toBe(0)
      expect(data.processed).toBe(2)
      expect(data.failed).toBeGreaterThanOrEqual(1)
      // The healthy company's own dispatch still shows up — proof the hang
      // in wrench's worker slot did not also sink beacon's real result.
      expect(data.results).toEqual(
        expect.arrayContaining([expect.objectContaining({ companyId: 'beacon', status: 'dispatched' })]),
      )
    })
  })

  /**
   * #2325 — runTaskResolutions() was given only the route-wide `deadline`
   * (the shared 210s budget), never anything derived from this company's
   * OWN, much tighter companyTimeoutMs() ceiling (#2223's
   * runCompanyWithTimeout, racing independently alongside runForCompany).
   * That let a task be admitted into raceTaskResolution() with its full 90s
   * internal safety net still assumed available, even when the outer
   * per-company timeout — already ticking since before any of this
   * company's work started — had far less than that left to give. These
   * tests prove runForCompany() now passes runTaskResolutions() whichever
   * deadline is tighter: the route's, or this company's own ceiling.
   */
  describe('#2325 — task admission respects the tighter per-company ceiling, not just the route deadline', () => {
    afterEach(() => {
      delete process.env.NIGHTLY_COMPANY_TIMEOUT_MS
    })

    it('caps the deadline passed to runTaskResolutions at this company\'s own (tighter) ceiling', async () => {
      process.env.NIGHTLY_COMPANY_TIMEOUT_MS = '5000' // far tighter than the ~210s route budget
      const before = Date.now()

      const res = await GET(req())
      expect(res.status).toBe(200)

      expect(h.runTaskResolutions).toHaveBeenCalledTimes(1)
      const effectiveDeadline = h.runTaskResolutions.mock.calls[0][3]
      expect(typeof effectiveDeadline).toBe('number')

      // Tight bound around now + companyTimeoutMs(), NOT anywhere near the
      // route's own ~210s-out deadline.
      expect(effectiveDeadline).toBeGreaterThanOrEqual(before + 5000 - 1000)
      expect(effectiveDeadline).toBeLessThan(before + 5000 + 5000)
    })

    it('uses the route deadline instead when this company\'s own ceiling is the looser of the two', async () => {
      // Default companyTimeoutMs() (90s) is far looser than this run's
      // deliberately tiny route-wide budget — Math.min should pick the
      // route's deadline here, not the company's.
      process.env.NIGHTLY_LOOP_BUDGET_MS = '3000'
      const before = Date.now()

      const res = await GET(req())
      expect(res.status).toBe(200)

      const effectiveDeadline = h.runTaskResolutions.mock.calls[0][3]
      expect(effectiveDeadline).toBeGreaterThanOrEqual(before + 3000 - 1000)
      expect(effectiveDeadline).toBeLessThan(before + 3000 + 5000)
      delete process.env.NIGHTLY_LOOP_BUDGET_MS
    })
  })
})
