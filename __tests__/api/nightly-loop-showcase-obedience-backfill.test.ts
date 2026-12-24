import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * GET /api/build/nightly-loop — recurring SHOWCASE obedience-gate backfill
 * wiring (overnight-loop finding, follow-up to #2126/#1954/#2726).
 *
 * REAL GAP: `lib/build/obedience-backfill.ts`'s
 * `runShowcaseObedienceBackfillSweep()` checks anonymous/unregistered
 * `/showcase` generations against the same real `checkObedience()` gate the
 * registry sweep uses, but — unlike `runObedienceBackfillSweep`, already
 * wired into this route — it was only ever invoked by hand via
 * `scripts/backfill-obedience-gate-tasks.ts --showcase`. Live confirmation:
 * real showcase-only generated apps sampled from the public `/api/showcase`
 * endpoint were missing the mandatory visitor-tracking beacon entirely (one
 * had no `/api/db` write of any kind), with nothing ever re-checking them.
 *
 * THE FIX: the nightly loop now also calls `runShowcaseObedienceBackfillSweep({
 * dryRun: false })` once per day — gated to the shard that owns index 0 (or
 * the single unsharded run), since this sweep has no per-shard batch to
 * scope to unlike its two siblings.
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
  runShowcaseObedienceBackfillSweep: vi.fn(),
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
vi.mock('@/lib/build/obedience-backfill', () => ({
  runObedienceBackfillSweep: h.runObedienceBackfillSweep,
  runShowcaseObedienceBackfillSweep: h.runShowcaseObedienceBackfillSweep,
}))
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
    url: 'https://localhost/api/build/nightly-loop',
  } as any
}

function reqWithUrl(url: string) {
  return {
    headers: { get: () => null },
    url,
  } as any
}

const APP_ENROLLMENT = {
  companyId: 'beacon', companyName: 'Beacon', track: 'app' as const,
  ownerKey: 'founder@beacon.co', enabled: true, enrolledAt: '2026-09-01T00:00:00Z',
}

describe('GET /api/build/nightly-loop — recurring showcase obedience-gate backfill', () => {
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
    h.runShowcaseObedienceBackfillSweep.mockResolvedValue({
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

  it('runs a real (non-dry-run) showcase obedience-gate sweep on an unsharded run', async () => {
    const res = await GET(req())
    expect(res.status).toBe(200)

    expect(h.runShowcaseObedienceBackfillSweep).toHaveBeenCalledTimes(1)
    const [opts] = h.runShowcaseObedienceBackfillSweep.mock.calls[0]
    expect(opts.dryRun).toBe(false)
    // No per-shard batch to scope to, unlike the registry/Gitea sweeps.
    expect(opts.onlySlugs).toBeUndefined()
  })

  it('runs on shard 0 of a staggered sweep', async () => {
    const res = await GET(reqWithUrl('https://localhost/api/build/nightly-loop?shard=0&shards=4'))
    expect(res.status).toBe(200)
    expect(h.runShowcaseObedienceBackfillSweep).toHaveBeenCalledTimes(1)
  })

  it('does NOT run on a non-zero shard, to avoid repeating the whole-table sweep up to 4x a day', async () => {
    const res = await GET(reqWithUrl('https://localhost/api/build/nightly-loop?shard=2&shards=4'))
    expect(res.status).toBe(200)
    expect(h.runShowcaseObedienceBackfillSweep).not.toHaveBeenCalled()
    const data = await res.json()
    expect(data.showcaseObedienceBackfill).toEqual({ checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0 })
  })

  it('surfaces the sweep\'s real counts in the response', async () => {
    h.runShowcaseObedienceBackfillSweep.mockResolvedValue({
      ok: true, dryRun: false, registryOk: true, checked: 12, gapsFound: 2, tasksFiled: 2, failed: 0, byDisposition: {}, results: [],
    })
    const res = await GET(req())
    const data = await res.json()
    expect(data.showcaseObedienceBackfill).toMatchObject({ checked: 12, gapsFound: 2, tasksFiled: 2, failed: 0 })
  })

  it('a sweep failure never breaks the rest of the nightly loop, and reports a zeroed-out result', async () => {
    h.runShowcaseObedienceBackfillSweep.mockRejectedValue(new Error('showcase sweep down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.showcaseObedienceBackfill).toEqual({ checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0 })
    // The rest of the per-company pipeline still ran normally.
    expect(data.dispatched).toBe(1)
  })
})
