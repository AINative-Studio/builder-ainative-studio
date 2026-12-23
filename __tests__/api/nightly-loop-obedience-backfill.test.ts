import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * GET /api/build/nightly-loop — recurring obedience-gate backfill wiring.
 *
 * REAL GAP (#2238/#1954/#2192-class, re-corroborated live across multiple
 * hourly loop runs on 2026-12-14, e.g. `ridgeline`): `checkObedience()` only
 * ever ran at chat-generation time (#1140's chat-ws createTask() call
 * included). `lib/build/obedience-backfill.ts`'s `runObedienceBackfillSweep`
 * already re-checks a company's CURRENT live code and files a real backlog
 * task per unresolved reason, safely (dry-run default, idempotent per
 * reason, capped per run) — but it was only ever invoked by hand via
 * `scripts/backfill-obedience-gate-tasks.ts --apply`. A company generated
 * after the last manual run sat with a real, live, untracked compliance gap
 * (a waitlist/visitor-tracking form silently dropping every real signup)
 * indefinitely, per #2192's own closing comment.
 *
 * THE FIX: the nightly loop now calls `runObedienceBackfillSweep({ dryRun:
 * false, onlySlugs: <this shard's own batch> })` once per run, scoped to the
 * companies already in scope for this shard — the existing 4 staggered
 * daily shards keep covering the whole enrolled registry once a day, same
 * cadence as everything else in this route. Best-effort: a failure here must
 * never fail the rest of the nightly loop.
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
  runObedienceBackfillSweep: vi.fn(),
  runGiteaIssueBackfillSweep: vi.fn(),
  resolveApp: vi.fn(),
  runNightlyCommsOutreach: vi.fn(),
  createTask: vi.fn(),
  listTasks: vi.fn(),
  updateTask: vi.fn(),
  readTaskStatus: vi.fn(),
  getAinativeApiKey: vi.fn(),
  openIssueForNewTask: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@/lib/build/loop-enrollment', () => ({ listEnrolled: h.listEnrolled, recordRun: h.recordRun, recordRunHealth: h.recordRunHealth }))
vi.mock('@/lib/build/autonomous-loop', () => ({
  runNightlyLoop: h.runNightlyLoop,
  buildNightlySeedDescription: async (_scopeKey: string, input: any) => `desc for ${input.companyName}`,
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
vi.mock('@/lib/build/obedience-backfill', () => ({ runObedienceBackfillSweep: h.runObedienceBackfillSweep }))
vi.mock('@/lib/build/gitea-issue-backfill', () => ({ runGiteaIssueBackfillSweep: h.runGiteaIssueBackfillSweep }))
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
vi.mock('@/lib/logger', () => ({ logger: h.logger }))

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
  companyId: 'ridgeline', companyName: 'Ridgeline', track: 'company' as const,
  ownerKey: 'founder@ridgeline.co', enabled: true, enrolledAt: '2026-09-01T00:00:00Z',
}

describe('GET /api/build/nightly-loop — recurring obedience-gate backfill', () => {
  beforeEach(() => {
    Object.values(h).forEach((v) => {
      if (typeof v === 'function' && 'mockReset' in v) (v as any).mockReset()
    })
    delete process.env.CRON_SECRET
    h.listEnrolled.mockResolvedValue([APP_ENROLLMENT])
    h.recordRun.mockResolvedValue(undefined)
    h.recordRunHealth.mockResolvedValue(undefined)
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'beacon', briefing: 'real briefing', taskId: 'task-1', status: 'dispatched', detail: 'ok',
    })
    h.appendAutoRunEvent.mockResolvedValue(undefined)
    h.hasReportForDate.mockResolvedValue(true)
    h.createDocument.mockResolvedValue({ id: 'd1' })
    h.pruneDuplicateReports.mockResolvedValue(undefined)
    h.runMediaRoutines.mockResolvedValue({ generated: 0 })
    h.runTaskResolutions.mockResolvedValue({ attempted: 0, completed: 0 })
    h.runObedienceBackfillSweep.mockResolvedValue({
      ok: true, dryRun: false, registryOk: true, checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0, byDisposition: {}, results: [],
    })
    h.runGiteaIssueBackfillSweep.mockResolvedValue({
      ok: true, dryRun: false, registryOk: true, checked: 0, gapsFound: 0, issuesOpened: 0, failed: 0, byDisposition: {}, results: [],
    })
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

  it('runs a real (non-dry-run) obedience-gate backfill sweep scoped to this shard\'s own batch', async () => {
    h.listEnrolled.mockResolvedValue([APP_ENROLLMENT, COMPANY_ENROLLMENT])
    h.runNightlyLoop.mockImplementation(async (e: { companyId: string }) => ({
      companyId: e.companyId, briefing: null, taskId: 't', status: 'dispatched', detail: 'ok',
    }))

    const res = await GET(req())
    expect(res.status).toBe(200)

    expect(h.runObedienceBackfillSweep).toHaveBeenCalledTimes(1)
    const [opts] = h.runObedienceBackfillSweep.mock.calls[0]
    expect(opts.dryRun).toBe(false)
    expect(opts.onlySlugs).toEqual(expect.arrayContaining(['beacon', 'ridgeline']))
  })

  it('surfaces the sweep\'s real counts in the response', async () => {
    h.runObedienceBackfillSweep.mockResolvedValue({
      ok: true, dryRun: false, registryOk: true, checked: 5, gapsFound: 2, tasksFiled: 2, failed: 0, byDisposition: {}, results: [],
    })
    const res = await GET(req())
    const data = await res.json()
    expect(data.obedienceBackfill).toMatchObject({ checked: 5, gapsFound: 2, tasksFiled: 2, failed: 0 })
  })

  it('a sweep failure never breaks the rest of the nightly loop, and reports a zeroed-out result', async () => {
    h.runObedienceBackfillSweep.mockRejectedValue(new Error('zerodb down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.obedienceBackfill).toEqual({ checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0 })
    // The rest of the per-company pipeline still ran normally.
    expect(data.dispatched).toBe(1)
  })
})
