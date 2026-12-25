import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * GET /api/build/nightly-loop — recurring completeness-gate and
 * metadata-freshness backfill wiring (overnight-loop finding, sibling of
 * the obedience-gate backfill already wired in via #2625/#2726/#2741).
 *
 * REAL GAP: `lib/build/completeness-backfill.ts`'s
 * `runCompletenessBackfillSweep()`/`runShowcaseCompletenessBackfillSweep()`
 * and `lib/build/metadata-backfill.ts`'s `runMetadataBackfillSweep()`
 * implement the exact same createTask()+openIssueForNewTask() backlog
 * pattern the obedience-gate sweeps use, with their own doc comments
 * explicitly noting they are "one-shot... not a scheduled job until a human
 * decides recurring re-scanning belongs in the nightly loop" — but that
 * decision was never made: this route never called any of the three. A
 * company generated before the completeness/metadata gates existed (or not
 * regenerated since) sat with a truncated file, missing import, undeclared
 * JSX tag, or stale/broken `<title>`/OG metadata indefinitely, invisible to
 * the founder, unless a human manually ran one of the by-hand backfill
 * scripts.
 *
 * THE FIX: the nightly loop now also calls `runCompletenessBackfillSweep()`
 * and `runMetadataBackfillSweep()` (scoped to this shard's own batch, every
 * shard, every run — same cadence as the registry obedience-gate backfill)
 * plus `runShowcaseCompletenessBackfillSweep()` (gated to shard 0 only, same
 * as the showcase obedience-gate backfill, since it has no per-shard batch
 * to scope to).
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
  runCompletenessBackfillSweep: vi.fn(),
  runShowcaseCompletenessBackfillSweep: vi.fn(),
  runMetadataBackfillSweep: vi.fn(),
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
vi.mock('@/lib/build/completeness-backfill', () => ({
  runCompletenessBackfillSweep: h.runCompletenessBackfillSweep,
  runShowcaseCompletenessBackfillSweep: h.runShowcaseCompletenessBackfillSweep,
}))
vi.mock('@/lib/build/metadata-backfill', () => ({ runMetadataBackfillSweep: h.runMetadataBackfillSweep }))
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

const EMPTY_SWEEP = {
  ok: true, dryRun: false, registryOk: true, checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0, byDisposition: {}, results: [],
}

describe('GET /api/build/nightly-loop — recurring completeness-gate and metadata-freshness backfill', () => {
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
    h.runObedienceBackfillSweep.mockResolvedValue(EMPTY_SWEEP)
    h.runShowcaseObedienceBackfillSweep.mockResolvedValue(EMPTY_SWEEP)
    h.runGiteaIssueBackfillSweep.mockResolvedValue({ ...EMPTY_SWEEP, issuesOpened: 0 })
    h.runCompletenessBackfillSweep.mockResolvedValue(EMPTY_SWEEP)
    h.runShowcaseCompletenessBackfillSweep.mockResolvedValue(EMPTY_SWEEP)
    h.runMetadataBackfillSweep.mockResolvedValue(EMPTY_SWEEP)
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

  it('runs a real (non-dry-run) completeness-gate sweep scoped to this shard\'s batch', async () => {
    const res = await GET(req())
    expect(res.status).toBe(200)

    expect(h.runCompletenessBackfillSweep).toHaveBeenCalledTimes(1)
    const [opts] = h.runCompletenessBackfillSweep.mock.calls[0]
    expect(opts.dryRun).toBe(false)
    expect(opts.onlySlugs).toEqual(['beacon'])
  })

  it('runs a real (non-dry-run) metadata-freshness sweep scoped to this shard\'s batch', async () => {
    const res = await GET(req())
    expect(res.status).toBe(200)

    expect(h.runMetadataBackfillSweep).toHaveBeenCalledTimes(1)
    const [opts] = h.runMetadataBackfillSweep.mock.calls[0]
    expect(opts.dryRun).toBe(false)
    expect(opts.onlySlugs).toEqual(['beacon'])
  })

  it('runs the showcase completeness-gate sweep on an unsharded run, with no per-shard batch', async () => {
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(h.runShowcaseCompletenessBackfillSweep).toHaveBeenCalledTimes(1)
    const [opts] = h.runShowcaseCompletenessBackfillSweep.mock.calls[0]
    expect(opts.onlySlugs).toBeUndefined()
  })

  it('runs the showcase completeness-gate sweep on shard 0 of a staggered sweep', async () => {
    const res = await GET(reqWithUrl('https://localhost/api/build/nightly-loop?shard=0&shards=4'))
    expect(res.status).toBe(200)
    expect(h.runShowcaseCompletenessBackfillSweep).toHaveBeenCalledTimes(1)
  })

  it('does NOT run the showcase completeness-gate sweep on a non-zero shard', async () => {
    const res = await GET(reqWithUrl('https://localhost/api/build/nightly-loop?shard=2&shards=4'))
    expect(res.status).toBe(200)
    expect(h.runShowcaseCompletenessBackfillSweep).not.toHaveBeenCalled()
    const data = await res.json()
    expect(data.showcaseCompletenessBackfill).toEqual({ checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0 })
  })

  it('still runs the completeness-gate and metadata sweeps (scoped to the batch) on a non-zero shard', async () => {
    const res = await GET(reqWithUrl('https://localhost/api/build/nightly-loop?shard=2&shards=4'))
    expect(res.status).toBe(200)
    expect(h.runCompletenessBackfillSweep).toHaveBeenCalledTimes(1)
    expect(h.runMetadataBackfillSweep).toHaveBeenCalledTimes(1)
  })

  it('surfaces each sweep\'s real counts in the response', async () => {
    h.runCompletenessBackfillSweep.mockResolvedValue({ ...EMPTY_SWEEP, checked: 10, gapsFound: 1, tasksFiled: 1 })
    h.runMetadataBackfillSweep.mockResolvedValue({ ...EMPTY_SWEEP, checked: 10, gapsFound: 2, tasksFiled: 2 })
    h.runShowcaseCompletenessBackfillSweep.mockResolvedValue({ ...EMPTY_SWEEP, checked: 5, gapsFound: 1, tasksFiled: 1 })
    const res = await GET(req())
    const data = await res.json()
    expect(data.completenessBackfill).toMatchObject({ checked: 10, gapsFound: 1, tasksFiled: 1, failed: 0 })
    expect(data.metadataBackfill).toMatchObject({ checked: 10, gapsFound: 2, tasksFiled: 2, failed: 0 })
    expect(data.showcaseCompletenessBackfill).toMatchObject({ checked: 5, gapsFound: 1, tasksFiled: 1, failed: 0 })
  })

  it('a completeness sweep failure never breaks the rest of the nightly loop, and reports a zeroed-out result', async () => {
    h.runCompletenessBackfillSweep.mockRejectedValue(new Error('completeness sweep down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.completenessBackfill).toEqual({ checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0 })
    expect(data.dispatched).toBe(1)
  })

  it('a metadata sweep failure never breaks the rest of the nightly loop, and reports a zeroed-out result', async () => {
    h.runMetadataBackfillSweep.mockRejectedValue(new Error('metadata sweep down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.metadataBackfill).toEqual({ checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0 })
    expect(data.dispatched).toBe(1)
  })

  it('a showcase completeness sweep failure never breaks the rest of the nightly loop, and reports a zeroed-out result', async () => {
    h.runShowcaseCompletenessBackfillSweep.mockRejectedValue(new Error('showcase completeness sweep down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.showcaseCompletenessBackfill).toEqual({ checked: 0, gapsFound: 0, tasksFiled: 0, failed: 0 })
    expect(data.dispatched).toBe(1)
  })
})
