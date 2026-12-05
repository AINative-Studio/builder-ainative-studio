import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * GET /api/build/nightly-loop — ownerKey self-heal (#2291).
 *
 * REAL BUG: syncEnrollmentOwnerKey() (#2113/#2114) corrects a stale
 * `builder_loop_enrollments.ownerKey` going forward (register-app,
 * subscription/verify, provision) and a one-shot script
 * (scripts/backfill-enrollment-ownerkey.ts) corrects it retroactively — but
 * nothing closes the gap for a company whose ownership drifts between
 * sweeps through some other path. Every step past the enrollment's
 * `ownerKey` (media routine, backlog seed, and most importantly
 * runTaskResolutions()) is gated behind `if (ownerKey)` and scoped by
 * `chatScopeKey(ownerKey, companyId)` — so a stale key either skips that
 * work entirely or does it under the WRONG scope, invisible to any task
 * filed against the company's real, current ownerEmail scope. Confirmed
 * live: capstone/coppice/funnelr/fieldwright's #2108-filed compliance tasks
 * sat in `todo` with ZERO resolution attempts for 14 days — exactly this
 * shape.
 *
 * THE FIX: resolveApp()'s registry read (already happening every run, for
 * the Gitea link) is also the registry's own current ownerEmail — use it as
 * THIS run's effective owner key whenever it differs from the stale
 * enrollment value, and best-effort sync the enrollment row so future runs
 * start from the corrected key too.
 */

const h = vi.hoisted(() => ({
  listEnrolled: vi.fn(),
  recordRun: vi.fn(),
  recordRunHealth: vi.fn(),
  syncEnrollmentOwnerKey: vi.fn(),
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

vi.mock('@/lib/build/loop-enrollment', () => ({
  listEnrolled: h.listEnrolled,
  recordRun: h.recordRun,
  recordRunHealth: h.recordRunHealth,
  syncEnrollmentOwnerKey: h.syncEnrollmentOwnerKey,
}))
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

const STALE_ENROLLMENT = {
  companyId: 'capstone', companyName: 'Capstone', track: 'app' as const,
  ownerKey: 'old-owner@example.com', enabled: true, enrolledAt: '2026-09-01T00:00:00Z',
}

describe('GET /api/build/nightly-loop — ownerKey self-heal (#2291)', () => {
  beforeEach(() => {
    Object.values(h).forEach((fn) => fn.mockReset())
    delete process.env.CRON_SECRET
    h.listEnrolled.mockResolvedValue([STALE_ENROLLMENT])
    h.recordRun.mockResolvedValue(undefined)
    h.recordRunHealth.mockResolvedValue(undefined)
    h.syncEnrollmentOwnerKey.mockResolvedValue(true)
    h.runNightlyLoop.mockResolvedValue({
      companyId: 'capstone', briefing: null, taskId: 'task-1', status: 'dispatched', detail: 'ok',
    })
    h.appendAutoRunEvent.mockResolvedValue(undefined)
    h.hasReportForDate.mockResolvedValue(true)
    h.createDocument.mockResolvedValue({ id: 'd1' })
    h.pruneDuplicateReports.mockResolvedValue(undefined)
    h.runMediaRoutines.mockResolvedValue({ generated: 0 })
    h.runTaskResolutions.mockResolvedValue({ attempted: 1, completed: 0 })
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

  it('uses the registry\'s CURRENT ownerEmail — not the stale enrollment ownerKey — to scope runTaskResolutions, so a task filed against the real scope is actually reached', async () => {
    h.resolveApp.mockResolvedValue({ ownerEmail: 'new-owner@example.com' })
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(h.runTaskResolutions).toHaveBeenCalledTimes(1)
    const [scopeKey] = h.runTaskResolutions.mock.calls[0]
    expect(scopeKey).toBe('new-owner@example.com::capstone')
  })

  it('best-effort syncs the enrollment row to the corrected ownerKey when it drifted from the registry', async () => {
    h.resolveApp.mockResolvedValue({ ownerEmail: 'new-owner@example.com' })
    await GET(req())
    expect(h.syncEnrollmentOwnerKey).toHaveBeenCalledWith('capstone', 'new-owner@example.com')
  })

  it('never syncs, and keeps the existing ownerKey, when the registry already agrees (case/whitespace-insensitive)', async () => {
    h.resolveApp.mockResolvedValue({ ownerEmail: '  Old-Owner@example.com  ' })
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(h.syncEnrollmentOwnerKey).not.toHaveBeenCalled()
    const [scopeKey] = h.runTaskResolutions.mock.calls[0]
    expect(scopeKey).toBe('old-owner@example.com::capstone')
  })

  it('falls back to the stale enrollment ownerKey (today\'s behavior) when the registry lookup itself fails or has no ownerEmail', async () => {
    h.resolveApp.mockResolvedValue(null)
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(h.syncEnrollmentOwnerKey).not.toHaveBeenCalled()
    const [scopeKey] = h.runTaskResolutions.mock.calls[0]
    expect(scopeKey).toBe('old-owner@example.com::capstone')
  })

  it('a sync failure never blocks the rest of this run — runTaskResolutions still runs under the corrected scope', async () => {
    h.resolveApp.mockResolvedValue({ ownerEmail: 'new-owner@example.com' })
    h.syncEnrollmentOwnerKey.mockRejectedValue(new Error('zerodb write failed'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    const [scopeKey] = h.runTaskResolutions.mock.calls[0]
    expect(scopeKey).toBe('new-owner@example.com::capstone')
  })
})
