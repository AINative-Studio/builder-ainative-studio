import { describe, it, expect, vi, afterEach } from 'vitest'

/**
 * lib/build/loop-enrollment -- nightly loop enrollment store (#207/#55).
 *
 * API_KEY, PROJECT_ID, and AINATIVE_API are module-level constants frozen at
 * import time. Every test that needs configured() to return true must call
 * vi.resetModules(), set env vars, then dynamic import in that order.
 * Tests verifying unconfigured no-ops reset modules and unset env first.
 */

function mockFetch(impl: (url: string, init?: RequestInit) => { ok: boolean; status?: number; body?: unknown }) {
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const r = impl(String(url), init)
    return {
      ok: r.ok,
      status: r.status ?? (r.ok ? 200 : 500),
      json: async () => (r.body ?? {}),
      text: async () => JSON.stringify(r.body ?? {}),
    }
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

// Helper: reset modules, set env, then import configured module
async function freshConfigured() {
  vi.resetModules()
  process.env.ZERODB_API_KEY = 'k'
  process.env.ZERODB_PROJECT_ID = 'p'
  process.env.AINATIVE_API_URL = 'https://test-api.ainative.studio'
  return import('@/lib/build/loop-enrollment')
}

// Helper: reset modules, unset env, import unconfigured module
async function freshUnconfigured() {
  vi.resetModules()
  delete process.env.ZERODB_API_KEY
  delete process.env.ZERODB_PROJECT_ID
  delete process.env.AINATIVE_API_URL
  return import('@/lib/build/loop-enrollment')
}

function makeEnrollmentRow(over = {}) {
  return {
    row_data: {
      companyId: 'co-1',
      companyName: 'Co One',
      track: 'app',
      enabled: true,
      enrolledAt: '2026-01-01T00:00:00Z',
      ...over,
    },
  }
}

// ---------- enrollCompany ----------
describe('enrollCompany', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
    delete process.env.AINATIVE_API_URL
  })

  it('returns false without fetch when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { enrollCompany } = await freshUnconfigured()
    expect(await enrollCompany({ companyId: 'co-1', companyName: 'Co', track: 'app' })).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('POSTs a row with enabled=true and enrolledAt timestamp', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { id: 'r1' } }))
    const { enrollCompany } = await freshConfigured()

    const result = await enrollCompany({ companyId: 'co-1', companyName: 'Co One', track: 'company',
      goal: 'Scale to 100 customers', ownerKey: 'founder@co.com' })

    expect(result).toBe(true)
    const [url, init] = fn.mock.calls[0]
    expect(String(url)).toContain('/database/tables/builder_loop_enrollments/rows')
    expect(init!.method).toBe('POST')
    const body = JSON.parse(init!.body as string)
    expect(body.row_data).toMatchObject({ companyId: 'co-1', companyName: 'Co One', track: 'company',
      goal: 'Scale to 100 customers', ownerKey: 'founder@co.com', enabled: true })
    expect(typeof body.row_data.enrolledAt).toBe('string')
  })

  it('returns false when the API responds non-ok', async () => {
    mockFetch(() => ({ ok: false, status: 500 }))
    const { enrollCompany } = await freshConfigured()
    expect(await enrollCompany({ companyId: 'co-1', companyName: 'Co', track: 'app' })).toBe(false)
  })

  it('returns false (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('net') }))
    const { enrollCompany } = await freshConfigured()
    expect(await enrollCompany({ companyId: 'co-1', companyName: 'Co', track: 'app' })).toBe(false)
  })
})

// ---------- setLoopEnabled ----------
describe('setLoopEnabled', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('returns false without fetch when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { setLoopEnabled } = await freshUnconfigured()
    expect(await setLoopEnabled('co-1', 'Co', 'app', true)).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns false when companyId is empty', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { setLoopEnabled } = await freshConfigured()
    expect(await setLoopEnabled('', 'Co', 'app', true)).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('appends a row with enabled=true to re-enroll', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { setLoopEnabled } = await freshConfigured()
    await setLoopEnabled('co-1', 'Co One', 'company', true)
    const body = JSON.parse(fn.mock.calls[0][1]!.body as string)
    expect(body.row_data).toMatchObject({ companyId: 'co-1', companyName: 'Co One', track: 'company', enabled: true })
  })

  it('appends a row with enabled=false to pause', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { setLoopEnabled } = await freshConfigured()
    await setLoopEnabled('co-1', 'Co', 'app', false)
    expect(JSON.parse(fn.mock.calls[0][1]!.body as string).row_data.enabled).toBe(false)
  })

  it('returns false when API responds non-ok', async () => {
    mockFetch(() => ({ ok: false, status: 500 }))
    const { setLoopEnabled } = await freshConfigured()
    expect(await setLoopEnabled('co-1', 'Co', 'app', true)).toBe(false)
  })

  it('returns false (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fail') }))
    const { setLoopEnabled } = await freshConfigured()
    expect(await setLoopEnabled('co-1', 'Co', 'app', false)).toBe(false)
  })
})

// ---------- syncEnrollmentOwnerKey (#2089-adjacent) ----------
describe('syncEnrollmentOwnerKey', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('returns false without fetch when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { syncEnrollmentOwnerKey } = await freshUnconfigured()
    expect(await syncEnrollmentOwnerKey('wrench', 'founder@co.com')).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns false when companyId is empty', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('', 'founder@co.com')).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns false when ownerKey is empty', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', '')).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('is a no-op (true, no write) when the company has no enrollment row at all', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [] } }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', 'founder@co.com')).toBe(true)
    // Only the read (GET) happened, never a POST write.
    expect(fn.mock.calls.every((c) => !c[1] || c[1].method !== 'POST')).toBe(true)
  })

  it('is a no-op (true, no write) when the latest row already carries this ownerKey', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'wrench', ownerKey: 'founder@co.com', enrolledAt: '2026-11-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', 'founder@co.com')).toBe(true)
    expect(fn.mock.calls.every((c) => !c[1] || c[1].method !== 'POST')).toBe(true)
  })

  it('treats ownerKey comparison as case/whitespace-insensitive (no spurious write)', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'wrench', ownerKey: 'Founder@Co.com', enrolledAt: '2026-11-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', '  founder@co.com  ')).toBe(true)
    expect(fn.mock.calls.every((c) => !c[1] || c[1].method !== 'POST')).toBe(true)
  })

  // ---- The real bug this repairs: a company auto-enrolled anonymously
  // (ownerKey undefined/empty) later gets a real founder email at checkout/
  // provisioning, but nothing ever corrected the enrollment row — leaving
  // every nightly-loop per-company step (`if (e.ownerKey)`) permanently
  // gated off, or scoped to the wrong key, for this company forever.
  it('appends a corrected row when the latest enrollment has no ownerKey at all', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'wrench', companyName: 'Wrench', track: 'app', enrolledAt: '2026-10-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', 'founder@co.com')).toBe(true)
    const postCall = fn.mock.calls.find((c) => c[1]?.method === 'POST')
    expect(postCall).toBeTruthy()
    const body = JSON.parse(postCall![1]!.body as string)
    expect(body.row_data).toMatchObject({
      companyId: 'wrench', companyName: 'Wrench', track: 'app', ownerKey: 'founder@co.com', enabled: true,
    })
  })

  it('appends a corrected row when the latest enrollment has a DIFFERENT ownerKey, preserving enabled/track/companyName', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'wrench', companyName: 'Wrench', track: 'company', enabled: false,
        ownerKey: 'guest:old-session-id', enrolledAt: '2026-10-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', 'founder@co.com')).toBe(true)
    const postCall = fn.mock.calls.find((c) => c[1]?.method === 'POST')
    const body = JSON.parse(postCall![1]!.body as string)
    expect(body.row_data).toMatchObject({
      companyId: 'wrench', companyName: 'Wrench', track: 'company', enabled: false, ownerKey: 'founder@co.com',
    })
  })

  it('normalizes the incoming ownerKey (trim + lowercase) before writing', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'wrench', ownerKey: '', enrolledAt: '2026-10-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    await syncEnrollmentOwnerKey('wrench', '  Founder@Co.COM  ')
    const postCall = fn.mock.calls.find((c) => c[1]?.method === 'POST')
    expect(JSON.parse(postCall![1]!.body as string).row_data.ownerKey).toBe('founder@co.com')
  })

  it('picks the LATEST row (by enrolledAt) to compare/correct, not just the first in the list', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'wrench', ownerKey: 'founder@co.com', enrolledAt: '2026-10-01T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'wrench', ownerKey: 'stale@co.com', enrolledAt: '2026-11-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    await syncEnrollmentOwnerKey('wrench', 'founder@co.com')
    const postCall = fn.mock.calls.find((c) => c[1]?.method === 'POST')
    expect(postCall).toBeTruthy() // the LATEST row (stale@co.com) differs, so a correction is written
  })

  it('ignores a different company`s rows', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'other-co', ownerKey: 'someone@co.com', enrolledAt: '2026-11-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', 'founder@co.com')).toBe(true)
    expect(fn.mock.calls.every((c) => !c[1] || c[1].method !== 'POST')).toBe(true)
  })

  it('returns false (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('net') }))
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', 'founder@co.com')).toBe(false)
  })

  it('returns false when the write itself fails (non-ok)', async () => {
    let getCalls = 0
    const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (!init || init.method !== 'POST') {
        getCalls++
        const body = { data: [makeEnrollmentRow({ companyId: 'wrench', enrolledAt: '2026-10-01T00:00:00Z' })] }
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
      }
      return { ok: false, status: 500, json: async () => ({}), text: async () => '{}' }
    })
    vi.stubGlobal('fetch', fn)
    const { syncEnrollmentOwnerKey } = await freshConfigured()
    expect(await syncEnrollmentOwnerKey('wrench', 'founder@co.com')).toBe(false)
    expect(getCalls).toBeGreaterThan(0)
  })
})

// ---------- syncEnrollmentTrack (#2132/#2133-adjacent) ----------
describe('syncEnrollmentTrack', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('returns false without fetch when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { syncEnrollmentTrack } = await freshUnconfigured()
    expect(await syncEnrollmentTrack('tidemark', 'app')).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns false when companyId is empty', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { syncEnrollmentTrack } = await freshConfigured()
    expect(await syncEnrollmentTrack('', 'app')).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('is a no-op (true, no write) when the company has no enrollment row at all', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [] } }))
    const { syncEnrollmentTrack } = await freshConfigured()
    expect(await syncEnrollmentTrack('tidemark', 'app')).toBe(true)
    expect(fn.mock.calls.every((c) => !c[1] || c[1].method !== 'POST')).toBe(true)
  })

  it('is a no-op (true, no write) when the latest row already carries this track', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'tidemark', track: 'app', enrolledAt: '2026-11-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentTrack } = await freshConfigured()
    expect(await syncEnrollmentTrack('tidemark', 'app')).toBe(true)
    expect(fn.mock.calls.every((c) => !c[1] || c[1].method !== 'POST')).toBe(true)
  })

  // ---- The real bug this repairs: a founder pivots a company's track on a
  // later regeneration (register-app writes the fresh track onto the
  // registry row every call), but the append-only enrollment row — which
  // the nightly loop actually branches on — is never touched again after
  // its first enrollment, routing the company through the wrong per-company
  // branch indefinitely.
  it('appends a corrected row when the latest enrollment has a DIFFERENT track, preserving ownerKey/enabled/companyName', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'tidemark', companyName: 'Tidemark', track: 'company', enabled: true,
        ownerKey: 'greg.c.rose@gmail.com', enrolledAt: '2026-09-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentTrack } = await freshConfigured()
    expect(await syncEnrollmentTrack('tidemark', 'app')).toBe(true)
    const postCall = fn.mock.calls.find((c) => c[1]?.method === 'POST')
    expect(postCall).toBeTruthy()
    const body = JSON.parse(postCall![1]!.body as string)
    expect(body.row_data).toMatchObject({
      companyId: 'tidemark', companyName: 'Tidemark', track: 'app', enabled: true, ownerKey: 'greg.c.rose@gmail.com',
    })
  })

  it('picks the LATEST row (by enrolledAt) to compare/correct, not just the first in the list', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'tidemark', track: 'app', enrolledAt: '2026-09-01T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'tidemark', track: 'company', enrolledAt: '2026-11-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentTrack } = await freshConfigured()
    await syncEnrollmentTrack('tidemark', 'app')
    const postCall = fn.mock.calls.find((c) => c[1]?.method === 'POST')
    expect(postCall).toBeTruthy() // the LATEST row (company) differs from 'app', so a correction is written
  })

  it('ignores a different company`s rows', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'other-co', track: 'company', enrolledAt: '2026-11-01T00:00:00Z' }),
    ] } }))
    const { syncEnrollmentTrack } = await freshConfigured()
    expect(await syncEnrollmentTrack('tidemark', 'app')).toBe(true)
    expect(fn.mock.calls.every((c) => !c[1] || c[1].method !== 'POST')).toBe(true)
  })

  it('returns false (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('net') }))
    const { syncEnrollmentTrack } = await freshConfigured()
    expect(await syncEnrollmentTrack('tidemark', 'app')).toBe(false)
  })

  it('returns false when the write itself fails (non-ok)', async () => {
    let getCalls = 0
    const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (!init || init.method !== 'POST') {
        getCalls++
        const body = { data: [makeEnrollmentRow({ companyId: 'tidemark', track: 'company', enrolledAt: '2026-09-01T00:00:00Z' })] }
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
      }
      return { ok: false, status: 500, json: async () => ({}), text: async () => '{}' }
    })
    vi.stubGlobal('fetch', fn)
    const { syncEnrollmentTrack } = await freshConfigured()
    expect(await syncEnrollmentTrack('tidemark', 'app')).toBe(false)
    expect(getCalls).toBeGreaterThan(0)
  })
})

// ---------- recordRun ----------
describe('recordRun', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('does nothing (no fetch) when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { recordRun } = await freshUnconfigured()
    await recordRun('co-1', 'task-1', 'completed')
    expect(fn).not.toHaveBeenCalled()
  })

  it('POSTs a run-event row with kind="run", enabled=false', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { recordRun } = await freshConfigured()
    await recordRun('co-1', 'task-abc', 'completed')
    const body = JSON.parse(fn.mock.calls[0][1]!.body as string)
    expect(body.row_data).toMatchObject({ kind: 'run', companyId: 'co-1',
      lastTaskId: 'task-abc', lastStatus: 'completed', enabled: false })
    expect(typeof body.row_data.lastRunAt).toBe('string')
  })

  it('handles null taskId', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { recordRun } = await freshConfigured()
    await recordRun('co-1', null, 'failed')
    expect(JSON.parse(fn.mock.calls[0][1]!.body as string).row_data.lastTaskId).toBeNull()
  })

  it('is non-fatal -- swallows network errors without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('timeout') }))
    const { recordRun } = await freshConfigured()
    await expect(recordRun('co-1', 't1', 'ok')).resolves.toBeUndefined()
  })
})

// ---------- listEnrolled ----------
describe('listEnrolled', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('returns [] when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { listEnrolled } = await freshUnconfigured()
    expect(await listEnrolled()).toEqual([])
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns enabled enrollment rows, excluding disabled and run-event rows', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'co-1', enabled: true }),    // include
      makeEnrollmentRow({ companyId: 'co-2', enabled: false }),   // disabled -- exclude
      makeEnrollmentRow({ companyId: 'co-3', enabled: true, kind: 'run' }), // run event -- exclude
      makeEnrollmentRow({ companyId: 'co-4', enabled: true }),    // include
    ] } }))
    const { listEnrolled } = await freshConfigured()
    const result = await listEnrolled()
    expect(result.map((r) => r.companyId)).toEqual(['co-1', 'co-4'])
  })

  it('handles raw array response (no data wrapper)', async () => {
    mockFetch(() => ({ ok: true, body: [makeEnrollmentRow({ companyId: 'co-1', enabled: true })] }))
    const { listEnrolled } = await freshConfigured()
    const result = await listEnrolled()
    expect(result).toHaveLength(1)
    expect(result[0].companyId).toBe('co-1')
  })

  it('returns [] on non-ok response', async () => {
    mockFetch(() => ({ ok: false, status: 500 }))
    const { listEnrolled } = await freshConfigured()
    expect(await listEnrolled()).toEqual([])
  })

  it('returns [] (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('net') }))
    const { listEnrolled } = await freshConfigured()
    expect(await listEnrolled()).toEqual([])
  })

  it('fetches with limit=500 param', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [] } }))
    const { listEnrolled } = await freshConfigured()
    await listEnrolled()
    expect(String(fn.mock.calls[0][0])).toContain('limit=500')
  })

  // ---- Real bug: production table has 574 rows (append-only growth from every
  // "Hire the swarm" / START AUTO MODE click) — a single `?limit=500` fetch
  // silently clipped whatever fell past the page boundary, which could drop a
  // real, currently-enrolled company from the nightly loop with zero error or
  // signal. Fixed by paginating through every row (bounded, so a pathological
  // table still can't hang the cron).
  it('paginates past a single 500-row page — a company past the first page is NOT silently dropped', async () => {
    const page0 = Array.from({ length: 500 }, (_, i) => makeEnrollmentRow({ companyId: `co-${i}`, enrolledAt: '2026-09-01T00:00:00Z' }))
    const page1 = [makeEnrollmentRow({ companyId: 'beacon', enrolledAt: '2026-09-05T00:00:00Z' })]
    const fn = vi.fn(async (url: string | URL | Request) => {
      const isPage1 = String(url).includes('skip=500')
      const body = isPage1 ? { data: page1, has_more: false } : { data: page0, has_more: true }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    })
    vi.stubGlobal('fetch', fn)
    const { listEnrolled } = await freshConfigured()
    const result = await listEnrolled()
    expect(result.some((r) => r.companyId === 'beacon')).toBe(true)
    expect(result).toHaveLength(501)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('stops paginating once a page comes back short of the page size (no has_more field)', async () => {
    const fn = mockFetch(() => ({ ok: true, body: { data: [makeEnrollmentRow({ companyId: 'co-1' })] } }))
    const { listEnrolled } = await freshConfigured()
    await listEnrolled()
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('is bounded — a pathological always-full-page response cannot hang the cron forever', async () => {
    const fullPage = Array.from({ length: 500 }, (_, i) => makeEnrollmentRow({ companyId: `co-${i}` }))
    const fn = mockFetch(() => ({ ok: true, body: { data: fullPage, has_more: true } }))
    const { listEnrolled } = await freshConfigured()
    await listEnrolled()
    expect(fn.mock.calls.length).toBeLessThanOrEqual(20)
  })

  it('includes rows without kind field (pure enrollment rows)', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      { row_data: { companyId: 'co-x', companyName: 'Co X', track: 'app', enabled: true, enrolledAt: '2026-01-01' } },
    ] } }))
    const { listEnrolled } = await freshConfigured()
    const result = await listEnrolled()
    expect(result).toHaveLength(1)
    expect(result[0].companyId).toBe('co-x')
  })

  // ---- Real bug repro: "Daily Operational Report" appeared 8-10x for one day ----
  // Root cause confirmed live: this append-only store never deduped a company
  // across multiple enrollment rows (e.g. from repeated "Hire the swarm" clicks
  // before the enroll route itself was guarded — see app/api/build/enroll —
  // or the client's enrollNightly() re-firing on every Live dashboard mount).
  // The nightly-loop route iterates listEnrolled() with a plain `for` loop, so
  // N duplicate rows for one company meant the FULL per-company pipeline
  // (swarm dispatch, daily report append, media routine) ran N times in one
  // cron tick. Deduping here is the durable, root-cause-level fix.
  it('dedupes multiple enrollment rows for the SAME company down to one entry (the confirmed duplicate-report root cause)', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'beacon', enrolledAt: '2026-09-01T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'beacon', enrolledAt: '2026-09-02T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'beacon', enrolledAt: '2026-09-03T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'other-co', enrolledAt: '2026-09-01T00:00:00Z' }),
    ] } }))
    const { listEnrolled } = await freshConfigured()
    const result = await listEnrolled()
    expect(result.map((r) => r.companyId).sort()).toEqual(['beacon', 'other-co'])
  })

  it('keeps the LATEST duplicate row per company (by enrolledAt)', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'beacon', companyName: 'Beacon v1', enrolledAt: '2026-09-01T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'beacon', companyName: 'Beacon v2', enrolledAt: '2026-09-03T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'beacon', companyName: 'Beacon v3 (stale, earlier)', enrolledAt: '2026-09-02T00:00:00Z' }),
    ] } }))
    const { listEnrolled } = await freshConfigured()
    const result = await listEnrolled()
    expect(result).toHaveLength(1)
    expect(result[0].companyName).toBe('Beacon v2')
  })
})

// ---------- dedupeByCompany (pure) ----------
describe('dedupeByCompany', () => {
  it('collapses N rows for one company down to 1, keeping the latest by enrolledAt', async () => {
    const { dedupeByCompany } = await import('@/lib/build/loop-enrollment')
    const rows = [
      { companyId: 'a', companyName: 'A-old', track: 'app' as const, enabled: true, enrolledAt: '2026-01-01T00:00:00Z' },
      { companyId: 'a', companyName: 'A-new', track: 'app' as const, enabled: true, enrolledAt: '2026-01-05T00:00:00Z' },
      { companyId: 'b', companyName: 'B', track: 'company' as const, enabled: true, enrolledAt: '2026-01-01T00:00:00Z' },
    ]
    const result = dedupeByCompany(rows)
    expect(result).toHaveLength(2)
    expect(result.find((r) => r.companyId === 'a')?.companyName).toBe('A-new')
  })

  it('drops rows with no companyId', async () => {
    const { dedupeByCompany } = await import('@/lib/build/loop-enrollment')
    const result = dedupeByCompany([
      { companyId: '', companyName: 'X', track: 'app', enabled: true, enrolledAt: '2026-01-01T00:00:00Z' } as any,
    ])
    expect(result).toEqual([])
  })

  it('handles an empty list', async () => {
    const { dedupeByCompany } = await import('@/lib/build/loop-enrollment')
    expect(dedupeByCompany([])).toEqual([])
  })

  it('ten duplicate rows for the same company collapse to exactly one (the live 10x repro)', async () => {
    const { dedupeByCompany } = await import('@/lib/build/loop-enrollment')
    const rows = Array.from({ length: 10 }, (_, i) => ({
      companyId: 'beacon', companyName: 'Beacon', track: 'app' as const, enabled: true,
      enrolledAt: `2026-09-05T00:0${i}:00Z`,
    }))
    expect(dedupeByCompany(rows)).toHaveLength(1)
  })
})

// ---------- getLastRun ----------
describe('getLastRun', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('returns null when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { getLastRun } = await freshUnconfigured()
    expect(await getLastRun('co-1')).toBeNull()
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns null when companyId is empty', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { getLastRun } = await freshConfigured()
    expect(await getLastRun('')).toBeNull()
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns the most recent run event for the given companyId', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      { row_data: { kind: 'run', companyId: 'co-1', lastTaskId: 'task-old',
        lastStatus: 'completed', lastRunAt: '2026-01-01T00:00:01Z' } },
      { row_data: { kind: 'run', companyId: 'co-1', lastTaskId: 'task-new',
        lastStatus: 'failed', lastRunAt: '2026-01-01T00:00:05Z' } },
      { row_data: { kind: 'run', companyId: 'co-2', lastTaskId: 'task-other',
        lastStatus: 'ok', lastRunAt: '2026-01-01T00:00:10Z' } },
    ] } }))
    const { getLastRun } = await freshConfigured()
    const result = await getLastRun('co-1')
    expect(result).not.toBeNull()
    expect(result!.lastTaskId).toBe('task-new')
    expect(result!.lastStatus).toBe('failed')
  })

  it('returns null when no run events exist for the company', async () => {
    mockFetch(() => ({ ok: true, body: { data: [makeEnrollmentRow({ companyId: 'co-1', enabled: true })] } }))
    const { getLastRun } = await freshConfigured()
    expect(await getLastRun('co-1')).toBeNull()
  })

  it('returns null on non-ok response', async () => {
    mockFetch(() => ({ ok: false, status: 500 }))
    const { getLastRun } = await freshConfigured()
    expect(await getLastRun('co-1')).toBeNull()
  })

  it('returns null (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('net') }))
    const { getLastRun } = await freshConfigured()
    expect(await getLastRun('co-1')).toBeNull()
  })

  it('filters out non-run rows for the same company', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      { row_data: { companyId: 'co-1', companyName: 'Co', track: 'app', enabled: true, enrolledAt: '2026-01-01' } },
      { row_data: { kind: 'run', companyId: 'co-1', lastTaskId: 't1', lastStatus: 'ok', lastRunAt: '2026-01-02' } },
    ] } }))
    const { getLastRun } = await freshConfigured()
    const result = await getLastRun('co-1')
    expect(result!.lastTaskId).toBe('t1')
  })

  // ---- Same real bug as listEnrolled's pagination test, same fix: getLastRun
  // used its own single `?limit=500` fetch instead of the shared fetchAllRows()
  // helper, so a company whose run-event row has aged past the first 500 rows
  // (the append-only table grows by one row per enrolled company per night)
  // silently looked "never run" on the dashboard even though it genuinely ran.
  it('paginates past a single 500-row page — a run event past the first page is NOT silently missed', async () => {
    const page0 = Array.from({ length: 500 }, (_, i) =>
      ({ row_data: { kind: 'run', companyId: `co-${i}`, lastTaskId: `t-${i}`, lastStatus: 'ok', lastRunAt: '2026-09-01T00:00:00Z' } }))
    const page1 = [{ row_data: { kind: 'run', companyId: 'wrench', lastTaskId: 't-wrench', lastStatus: 'dispatched', lastRunAt: '2026-11-14T07:05:00Z' } }]
    const fn = vi.fn(async (url: string | URL | Request) => {
      const isPage1 = String(url).includes('skip=500')
      const body = isPage1 ? { data: page1, has_more: false } : { data: page0, has_more: true }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    })
    vi.stubGlobal('fetch', fn)
    const { getLastRun } = await freshConfigured()
    const result = await getLastRun('wrench')
    expect(result?.lastTaskId).toBe('t-wrench')
    expect(fn).toHaveBeenCalledTimes(2)
  })
})

// ---------- listRecentRuns (#1055) ----------
describe('listRecentRuns', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('returns [] when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { listRecentRuns } = await freshUnconfigured()
    expect(await listRecentRuns('co-1')).toEqual([])
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns runs for the company, newest first, respecting the limit', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      { row_data: { kind: 'run', companyId: 'co-1', lastTaskId: 't1', lastRunAt: '2026-01-01T00:00:00Z' } },
      { row_data: { kind: 'run', companyId: 'co-1', lastTaskId: 't2', lastRunAt: '2026-01-03T00:00:00Z' } },
      { row_data: { kind: 'run', companyId: 'co-1', lastTaskId: 't3', lastRunAt: '2026-01-02T00:00:00Z' } },
      { row_data: { kind: 'run', companyId: 'co-2', lastTaskId: 'other', lastRunAt: '2026-01-05T00:00:00Z' } },
    ] } }))
    const { listRecentRuns } = await freshConfigured()
    const result = await listRecentRuns('co-1', 2)
    expect(result.map((r) => r.lastTaskId)).toEqual(['t2', 't3'])
  })

  it('excludes run rows with no lastTaskId', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      { row_data: { kind: 'run', companyId: 'co-1', lastTaskId: null, lastRunAt: '2026-01-01T00:00:00Z' } },
    ] } }))
    const { listRecentRuns } = await freshConfigured()
    expect(await listRecentRuns('co-1')).toEqual([])
  })

  it('returns [] (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('net') }))
    const { listRecentRuns } = await freshConfigured()
    expect(await listRecentRuns('co-1')).toEqual([])
  })

  // ---- Same real bug/fix as getLastRun/isEnrolled above: listRecentRuns()
  // must see the FULL append-only history, not just the first 500 rows, or
  // its whole purpose (#1055 — "the last N nights in a row all failed") is
  // defeated for any company whose history has aged past the first page.
  it('paginates past a single 500-row page', async () => {
    const page0 = Array.from({ length: 500 }, (_, i) =>
      ({ row_data: { kind: 'run', companyId: `co-${i}`, lastTaskId: `t-${i}`, lastRunAt: '2026-09-01T00:00:00Z' } }))
    const page1 = [{ row_data: { kind: 'run', companyId: 'tidemark', lastTaskId: 't-tidemark', lastRunAt: '2026-11-15T07:17:00Z' } }]
    const fn = vi.fn(async (url: string | URL | Request) => {
      const isPage1 = String(url).includes('skip=500')
      const body = isPage1 ? { data: page1, has_more: false } : { data: page0, has_more: true }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    })
    vi.stubGlobal('fetch', fn)
    const { listRecentRuns } = await freshConfigured()
    const result = await listRecentRuns('tidemark')
    expect(result.map((r) => r.lastTaskId)).toEqual(['t-tidemark'])
    expect(fn).toHaveBeenCalledTimes(2)
  })
})

// ---------- isEnrolled ----------
describe('isEnrolled', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('returns false when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { isEnrolled } = await freshUnconfigured()
    expect(await isEnrolled('co-1')).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns false when companyId is empty', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('')).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns true when an enabled non-run row exists for the company', async () => {
    mockFetch(() => ({ ok: true, body: { data: [makeEnrollmentRow({ companyId: 'co-1', enabled: true })] } }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(true)
  })

  it('returns false when the company has only a disabled row', async () => {
    mockFetch(() => ({ ok: true, body: { data: [makeEnrollmentRow({ companyId: 'co-1', enabled: false })] } }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(false)
  })

  it('returns false when the company only has run-event rows', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      { row_data: { kind: 'run', companyId: 'co-1', enabled: false, lastRunAt: '2026-01-01' } },
    ] } }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(false)
  })

  it('returns false for a different companyId even if another is enrolled', async () => {
    mockFetch(() => ({ ok: true, body: { data: [makeEnrollmentRow({ companyId: 'co-2', enabled: true })] } }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(false)
  })

  it('returns false on non-ok response', async () => {
    mockFetch(() => ({ ok: false, status: 500 }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(false)
  })

  it('returns false (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(false)
  })

  it('handles raw array response (no data wrapper)', async () => {
    mockFetch(() => ({ ok: true, body: [makeEnrollmentRow({ companyId: 'co-1', enabled: true })] }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(true)
  })

  // ---- Real bug: isEnrolled() had its own single `?limit=500` fetch instead
  // of the shared, paginated fetchAllRows() helper listEnrolled() already uses
  // — on the real append-only table (one row per enrolled company per night,
  // confirmed 500+ rows in production), a company's own enrollment row ages
  // past the first page and isEnrolled() silently reports "not enrolled" even
  // though listEnrolled() (what the real nightly cron iterates) still finds
  // it fine. This is exactly what hid the Tasks panel's "Recurring" row for a
  // genuinely-enrolled company (#2089's investigation).
  it('paginates past a single 500-row page — an enrollment row past the first page is NOT silently missed', async () => {
    const page0 = Array.from({ length: 500 }, (_, i) => makeEnrollmentRow({ companyId: `co-${i}`, enrolledAt: '2026-09-01T00:00:00Z' }))
    const page1 = [makeEnrollmentRow({ companyId: 'wrench', enabled: true, enrolledAt: '2026-09-05T00:00:00Z' })]
    const fn = vi.fn(async (url: string | URL | Request) => {
      const isPage1 = String(url).includes('skip=500')
      const body = isPage1 ? { data: page1, has_more: false } : { data: page0, has_more: true }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    })
    vi.stubGlobal('fetch', fn)
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('wrench')).toBe(true)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  // ---- Correctness fix riding along with the pagination fix: isEnrolled()
  // used to check ANY historical row with `.some()`, so on this append-only
  // store an OLD enabled:true row could never be overridden by a later pause
  // (enabled:false) — a paused company still "looked" enrolled forever. Now
  // dedupes to the latest row per company (same rule listEnrolled() already
  // uses) before checking `enabled`.
  it('respects the LATEST row when a company was paused after being enrolled', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'co-1', enabled: true, enrolledAt: '2026-01-01T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'co-1', enabled: false, enrolledAt: '2026-01-05T00:00:00Z' }),
    ] } }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(false)
  })

  it('respects the LATEST row when a paused company was later resumed', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'co-1', enabled: false, enrolledAt: '2026-01-01T00:00:00Z' }),
      makeEnrollmentRow({ companyId: 'co-1', enabled: true, enrolledAt: '2026-01-05T00:00:00Z' }),
    ] } }))
    const { isEnrolled } = await freshConfigured()
    expect(await isEnrolled('co-1')).toBe(true)
  })
})

function makeHealthRow(over: Record<string, unknown> = {}) {
  return {
    row_data: {
      kind: 'run_health',
      recordedAt: '2026-10-20T03:00:00Z',
      shardIndex: 0, shardCount: 4,
      enrolled: 20, processed: 20, deferred: 0, budgetExhausted: false,
      dispatched: 18, failed: 2, tasksAttempted: 40, tasksCompleted: 35,
      stalledCompanies: 1, elapsedMs: 120_000,
      ...over,
    },
  }
}

// ---------- recordRunHealth (#1130) ----------
describe('recordRunHealth', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('does nothing (no fetch) when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { recordRunHealth } = await freshUnconfigured()
    await recordRunHealth({
      shardIndex: 0, shardCount: 4, enrolled: 1, processed: 1, deferred: 0,
      budgetExhausted: false, dispatched: 1, failed: 0, tasksAttempted: 0,
      tasksCompleted: 0, stalledCompanies: 0, elapsedMs: 100,
    })
    expect(fn).not.toHaveBeenCalled()
  })

  it('POSTs a row with kind="run_health", enabled=false, and every aggregate field', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { recordRunHealth } = await freshConfigured()
    await recordRunHealth({
      shardIndex: 2, shardCount: 4, enrolled: 20, processed: 19, deferred: 1,
      budgetExhausted: true, dispatched: 17, failed: 2, tasksAttempted: 40,
      tasksCompleted: 33, stalledCompanies: 3, elapsedMs: 205_000,
    })
    const body = JSON.parse(fn.mock.calls[0][1]!.body as string)
    expect(body.row_data).toMatchObject({
      kind: 'run_health', enabled: false,
      shardIndex: 2, shardCount: 4, enrolled: 20, processed: 19, deferred: 1,
      budgetExhausted: true, dispatched: 17, failed: 2, tasksAttempted: 40,
      tasksCompleted: 33, stalledCompanies: 3, elapsedMs: 205_000,
    })
    expect(typeof body.row_data.recordedAt).toBe('string')
  })

  it('is non-fatal -- swallows network errors without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('timeout') }))
    const { recordRunHealth } = await freshConfigured()
    await expect(recordRunHealth({
      shardIndex: null, shardCount: null, enrolled: 1, processed: 1, deferred: 0,
      budgetExhausted: false, dispatched: 1, failed: 0, tasksAttempted: 0,
      tasksCompleted: 0, stalledCompanies: 0, elapsedMs: 100,
    })).resolves.toBeUndefined()
  })

  it('accepts null shardIndex/shardCount (unsharded run)', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { recordRunHealth } = await freshConfigured()
    await recordRunHealth({
      shardIndex: null, shardCount: null, enrolled: 5, processed: 5, deferred: 0,
      budgetExhausted: false, dispatched: 5, failed: 0, tasksAttempted: 10,
      tasksCompleted: 10, stalledCompanies: 0, elapsedMs: 5_000,
    })
    const body = JSON.parse(fn.mock.calls[0][1]!.body as string)
    expect(body.row_data.shardIndex).toBeNull()
    expect(body.row_data.shardCount).toBeNull()
  })
})

// ---------- listRecentRunHealth (#1130) ----------
describe('listRecentRunHealth', () => {
  afterEach(() => {
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
  })

  it('returns [] when not configured', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    const { listRecentRunHealth } = await freshUnconfigured()
    expect(await listRecentRunHealth()).toEqual([])
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns only run_health rows, excluding enrollment and run-event rows', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      makeEnrollmentRow({ companyId: 'co-1' }),
      { row_data: { kind: 'run', companyId: 'co-1', lastRunAt: '2026-10-20T01:00:00Z' } },
      makeHealthRow({ shardIndex: 0 }),
    ] } }))
    const { listRecentRunHealth } = await freshConfigured()
    const result = await listRecentRunHealth()
    expect(result).toHaveLength(1)
    expect(result[0].shardIndex).toBe(0)
  })

  it('sorts newest first by recordedAt', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      makeHealthRow({ shardIndex: 0, recordedAt: '2026-10-19T03:00:00Z' }),
      makeHealthRow({ shardIndex: 1, recordedAt: '2026-10-20T03:00:00Z' }),
      makeHealthRow({ shardIndex: 2, recordedAt: '2026-10-19T15:00:00Z' }),
    ] } }))
    const { listRecentRunHealth } = await freshConfigured()
    const result = await listRecentRunHealth()
    expect(result.map((r) => r.shardIndex)).toEqual([1, 2, 0])
  })

  it('respects the limit', async () => {
    mockFetch(() => ({ ok: true, body: { data: [
      makeHealthRow({ shardIndex: 0 }), makeHealthRow({ shardIndex: 1 }), makeHealthRow({ shardIndex: 2 }),
    ] } }))
    const { listRecentRunHealth } = await freshConfigured()
    expect(await listRecentRunHealth(2)).toHaveLength(2)
  })

  it('returns [] on non-ok response', async () => {
    mockFetch(() => ({ ok: false, status: 500 }))
    const { listRecentRunHealth } = await freshConfigured()
    expect(await listRecentRunHealth()).toEqual([])
  })

  it('returns [] (never throws) when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('net') }))
    const { listRecentRunHealth } = await freshConfigured()
    expect(await listRecentRunHealth()).toEqual([])
  })

  it('handles raw array response (no data wrapper)', async () => {
    mockFetch(() => ({ ok: true, body: [makeHealthRow({ shardIndex: 3 })] }))
    const { listRecentRunHealth } = await freshConfigured()
    const result = await listRecentRunHealth()
    expect(result).toHaveLength(1)
    expect(result[0].shardIndex).toBe(3)
  })

  // ---- Same real bug/fix as the other readers in this file: a single
  // `?limit=500` fetch could silently miss recent run_health rows once the
  // shared append-only table has grown past one page.
  it('paginates past a single 500-row page', async () => {
    const page0 = Array.from({ length: 500 }, () => makeEnrollmentRow({ enrolledAt: '2026-09-01T00:00:00Z' }))
    const page1 = [makeHealthRow({ shardIndex: 1, recordedAt: '2026-11-16T07:05:00Z' })]
    const fn = vi.fn(async (url: string | URL | Request) => {
      const isPage1 = String(url).includes('skip=500')
      const body = isPage1 ? { data: page1, has_more: false } : { data: page0, has_more: true }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    })
    vi.stubGlobal('fetch', fn)
    const { listRecentRunHealth } = await freshConfigured()
    const result = await listRecentRunHealth()
    expect(result).toHaveLength(1)
    expect(result[0].shardIndex).toBe(1)
    expect(fn).toHaveBeenCalledTimes(2)
  })
})

// ---------- shared reads (#2802) ----------
// Opening one company page read the whole enrollment table twice, which used up
// the ZeroDB allowance and made task lists come back empty.
describe('shared enrollment reads', () => {
  const run = (lastRunAt: string) => ({ row_data: { kind: 'run', companyId: 'co-1', lastRunAt } })
  const reads = (fn: ReturnType<typeof mockFetch>) =>
    fn.mock.calls.filter(([, init]) => !init?.method || init.method === 'GET').length

  afterEach(() => {
    vi.useRealTimers()
    vi.resetModules()
    delete process.env.ZERODB_API_KEY
    delete process.env.ZERODB_PROJECT_ID
    delete process.env.AINATIVE_API_URL
  })

  it('reads the table once for many page loads', async () => {
    const fn = mockFetch(() => ({ ok: true, body: [makeEnrollmentRow(), run('2026-01-02')] }))
    const m = await freshConfigured()
    const all = await Promise.all(
      Array.from({ length: 6 }, () => Promise.all([m.isEnrolled('co-1', { shared: true }), m.getLastRun('co-1')])),
    )
    expect(all.every(([enrolled, last]) => enrolled && last?.lastRunAt === '2026-01-02')).toBe(true)
    expect(reads(fn)).toBe(1)
  })

  it('reads again after 30 seconds', async () => {
    vi.useFakeTimers()
    const fn = mockFetch(() => ({ ok: true, body: [run('2026-01-02')] }))
    const m = await freshConfigured()
    await m.getLastRun('co-1')
    vi.advanceTimersByTime(29_000)
    await m.getLastRun('co-1')
    expect(reads(fn)).toBe(1)
    vi.advanceTimersByTime(2_000)
    await m.getLastRun('co-1')
    expect(reads(fn)).toBe(2)
  })

  it('always reads fresh when isEnrolled guards a write', async () => {
    const fn = mockFetch(() => ({ ok: true, body: [makeEnrollmentRow()] }))
    const m = await freshConfigured()
    await m.isEnrolled('co-1', { shared: true })
    await m.isEnrolled('co-1')
    expect(reads(fn)).toBe(2)
  })

  it.each([
    ['enrollCompany', (m: any) => m.enrollCompany({ companyId: 'co-1', companyName: 'Co One', track: 'app' })],
    ['setLoopEnabled', (m: any) => m.setLoopEnabled('co-1', 'Co One', 'app', false)],
    ['syncEnrollmentOwnerKey', (m: any) => m.syncEnrollmentOwnerKey('co-1', 'new-owner')],
    ['syncEnrollmentTrack', (m: any) => m.syncEnrollmentTrack('co-1', 'company')],
    ['recordRun', (m: any) => m.recordRun('co-1', 't', 'completed')],
  ])('shows a change made by %s straight away', async (_name, write) => {
    const fn = mockFetch(() => ({ ok: true, body: [makeEnrollmentRow()] }))
    const m = await freshConfigured()
    await m.isEnrolled('co-1', { shared: true })
    await write(m)
    const before = reads(fn)
    await m.isEnrolled('co-1', { shared: true })
    expect(reads(fn)).toBe(before + 1)
  })

  it('keeps the last good answer when a read is refused, and tries again next time', async () => {
    vi.useFakeTimers()
    let refused = false
    const fn = mockFetch(() => (refused ? { ok: false, status: 429 } : { ok: true, body: [makeEnrollmentRow()] }))
    const m = await freshConfigured()
    await m.isEnrolled('co-1', { shared: true })
    refused = true
    vi.advanceTimersByTime(31_000)
    expect(await m.isEnrolled('co-1', { shared: true })).toBe(true)
    await m.isEnrolled('co-1', { shared: true })
    expect(reads(fn)).toBe(3)
  })

  it('does not remember a first read that was refused', async () => {
    let refused = true
    mockFetch(() => (refused ? { ok: false, status: 429 } : { ok: true, body: [makeEnrollmentRow()] }))
    const m = await freshConfigured()
    expect(await m.isEnrolled('co-1', { shared: true })).toBe(false)
    refused = false
    expect(await m.isEnrolled('co-1', { shared: true })).toBe(true)
  })
})
