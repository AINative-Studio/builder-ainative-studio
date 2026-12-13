import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// app-registry.ts captures API_KEY + PROJECT_ID at MODULE LOAD (const), so they
// must be set BEFORE the import executes. vi.hoisted() runs above imports.
vi.hoisted(() => {
  process.env.AINATIVE_API_KEY = 'test-key'
  process.env.ZERODB_PROJECT_ID = 'proj-abc'
})

const h = vi.hoisted(() => ({ storeCompanyZerodbKey: vi.fn().mockResolvedValue(true) }))
vi.mock('@/lib/build/company-zerodb-credentials', () => ({
  storeCompanyZerodbKey: h.storeCompanyZerodbKey,
}))

import {
  registerApp,
  resolveApp,
  setAppDomain,
  setAppOwner,
  setAppPlan,
  setAppProvisioned,
  setAppLifecycle,
  listAppsForOwner,
  claimCompanyProject,
  reconcilePlanFulfillment,
  __resetRegistryCacheForTests,
} from '@/lib/build/app-registry'

// --------------- helpers ---------------

function rowsResponse(rows: any[]): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ data: rows.map((r) => ({ row_data: r })) }),
  } as unknown as Response
}

function okResponse(): Response {
  return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' } as unknown as Response
}

function failResponse(status = 500): Response {
  return { ok: false, status, json: async () => ({}), text: async () => '' } as unknown as Response
}

function row(slug: string, extra: Record<string, unknown> = {}): any {
  return { slug, chatId: `chat-${slug}`, createdAt: '2026-08-01T00:00:00Z', ...extra }
}

// =======================================
// registerApp
// =======================================
describe('registerApp', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns false when slug is missing', async () => {
    const ok = await registerApp({ slug: '', chatId: 'c1' })
    expect(ok).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns false when chatId is missing', async () => {
    const ok = await registerApp({ slug: 'acme', chatId: '' })
    expect(ok).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('POSTs a row with createdAt when slug + chatId are present', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await registerApp({ slug: 'acme', chatId: 'c1', name: 'Acme Corp' })
    expect(ok).toBe(true)
    const call = fetchMock.mock.calls[0]
    expect(call[1].method).toBe('POST')
    const body = JSON.parse(call[1].body)
    expect(body.row_data.slug).toBe('acme')
    expect(body.row_data.chatId).toBe('c1')
    expect(body.row_data.createdAt).toBeTruthy()
    expect(body.row_data.name).toBe('Acme Corp')
  })

  it('returns false when the POST response is not ok', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(failResponse())
    const ok = await registerApp({ slug: 'acme', chatId: 'c1' })
    expect(ok).toBe(false)
  })

  it('returns false without throwing when fetch rejects', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockRejectedValueOnce(new Error('network error'))
    const ok = await registerApp({ slug: 'acme', chatId: 'c1' })
    expect(ok).toBe(false)
  })
})

// =======================================
// resolveApp
// =======================================
describe('resolveApp', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns null when slug is empty (no fetch)', async () => {
    const result = await resolveApp('')
    expect(result).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns null when the fetch response is not ok', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
      // #2137: a 500 is retryable, so every attempt (not just the first) must
      // resolve to a real failing Response, or the mock queue running dry
      // mid-retry would resolve to undefined.
      fetchMock.mockResolvedValue(failResponse())
      const promise = resolveApp('acme')
      await vi.runAllTimersAsync()
      const result = await promise
      expect(result).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns null when no rows match the slug', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('other')]))
    const result = await resolveApp('acme')
    expect(result).toBeNull()
  })

  it('returns the most recent row (latest-wins) when multiple rows exist', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([
        { slug: 'acme', chatId: 'chat-old', createdAt: '2026-07-01T00:00:00Z' },
        { slug: 'acme', chatId: 'chat-new', createdAt: '2026-08-10T00:00:00Z' },
      ]),
    )
    const result = await resolveApp('acme')
    expect(result?.chatId).toBe('chat-new')
  })

  it('treats lifecycleStatus=deleted as gone (returns null)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { lifecycleStatus: 'deleted' })]))
    const result = await resolveApp('acme')
    expect(result).toBeNull()
  })

  it('returns the entry when lifecycleStatus is "offline" (only deleted is hidden)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { lifecycleStatus: 'offline' })]))
    const result = await resolveApp('acme')
    expect(result?.lifecycleStatus).toBe('offline')
  })

  it('returns null without throwing when fetch rejects', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockRejectedValueOnce(new Error('timeout'))
    const result = await resolveApp('acme')
    expect(result).toBeNull()
  })

  it('handles a top-level array response shape (no .data wrapper)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([{ row_data: row('acme') }]),
    } as unknown as Response)
    const result = await resolveApp('acme')
    expect(result?.slug).toBe('acme')
  })

  it('handles a .rows wrapper instead of .data', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ rows: [{ row_data: row('acme') }] }),
    } as unknown as Response)
    const result = await resolveApp('acme')
    expect(result?.slug).toBe('acme')
  })
})

// =======================================
// setAppDomain
// =======================================
describe('setAppDomain', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns false when slug is not registered', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([]))
    const ok = await setAppDomain('ghost', 'acme.com')
    expect(ok).toBe(false)
  })

  it('writes the domain and preserves existing fields', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { plan: 'pro' })]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppDomain('acme', 'acme.com')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.domain).toBe('acme.com')
    expect(body.row_data.plan).toBe('pro')
    expect(body.row_data.slug).toBe('acme')
  })
})

// =======================================
// setAppOwner
// =======================================
describe('setAppOwner', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns false (no fetch) when email is empty', async () => {
    const ok = await setAppOwner('acme', '')
    expect(ok).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns false when slug is not registered', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([]))
    const ok = await setAppOwner('ghost', 'founder@acme.com')
    expect(ok).toBe(false)
  })

  it('is idempotent — no POST when the same email is already set', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { ownerEmail: 'founder@acme.com' })]))
    const ok = await setAppOwner('acme', 'Founder@Acme.com')
    expect(ok).toBe(true)
    const posts = fetchMock.mock.calls.filter((c: any[]) => c[1]?.method === 'POST')
    expect(posts.length).toBe(0)
  })

  it('writes a row with the lowercased, trimmed owner email', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppOwner('acme', '  FOUNDER@ACME.COM  ')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.ownerEmail).toBe('founder@acme.com')
  })
})

// =======================================
// setAppPlan
// =======================================
describe('setAppPlan', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns false when slug is not registered', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([]))
    const ok = await setAppPlan('ghost', 'pro')
    expect(ok).toBe(false)
  })

  it('writes the plan with enrolled=true for the "pro" tier (#841 — was false)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppPlan('acme', 'pro')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.plan).toBe('pro')
    expect(body.row_data.enrolled).toBe(true)
  })

  it('sets enrolled=true for the "business" plan (auto-enroll into nightly loop)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppPlan('acme', 'business')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.enrolled).toBe(true)
  })

  it('sets enrolled=true for the "enterprise" plan', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppPlan('acme', 'enterprise')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.enrolled).toBe(true)
  })

  it('sets enrolled=true for the "cody_vcto" plan', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppPlan('acme', 'cody_vcto')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.enrolled).toBe(true)
  })
})

// =======================================
// setAppProvisioned
// =======================================
describe('setAppProvisioned', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns false when slug is not registered', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([]))
    const ok = await setAppProvisioned('ghost', { zerodbProjectId: 'proj-1', keyKind: 'tmp' })
    expect(ok).toBe(false)
  })

  it('writes provisioning fields and auto-generates provisionedAt', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppProvisioned('acme', {
      zerodbProjectId: 'proj-1',
      keyKind: 'tmp',
      claimToken: 'tok-abc',
      deployUrl: 'https://preview.ainative.studio/acme',
    })
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.zerodbProjectId).toBe('proj-1')
    expect(body.row_data.keyKind).toBe('tmp')
    expect(body.row_data.claimToken).toBe('tok-abc')
    expect(body.row_data.provisionedAt).toBeTruthy()
  })

  it('uses the caller-supplied provisionedAt when provided (no override)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const customAt = '2026-01-01T00:00:00.000Z'
    await setAppProvisioned('acme', { zerodbProjectId: 'proj-1', provisionedAt: customAt })
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.provisionedAt).toBe(customAt)
  })

  it('writes railwayServiceId + workspaceId when included', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    fetchMock.mockResolvedValueOnce(okResponse())
    await setAppProvisioned('acme', {
      railwayServiceId: 'svc-xyz',
      workspaceId: 'ws-1',
      workspaceFiled: true,
    })
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.railwayServiceId).toBe('svc-xyz')
    expect(body.row_data.workspaceId).toBe('ws-1')
    expect(body.row_data.workspaceFiled).toBe(true)
  })
})

// =======================================
// setAppLifecycle
// =======================================
describe('setAppLifecycle', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns false when slug is not registered', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([]))
    const ok = await setAppLifecycle('ghost', 'offline')
    expect(ok).toBe(false)
  })

  it('is idempotent — no POST when status is already the same', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { lifecycleStatus: 'offline' })]))
    const ok = await setAppLifecycle('acme', 'offline')
    expect(ok).toBe(true)
    const posts = fetchMock.mock.calls.filter((c: any[]) => c[1]?.method === 'POST')
    expect(posts.length).toBe(0)
  })

  it('treats absent lifecycleStatus as "active" for idempotency — no POST when setting "active"', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    const ok = await setAppLifecycle('acme', 'active')
    expect(ok).toBe(true)
    const posts = fetchMock.mock.calls.filter((c: any[]) => c[1]?.method === 'POST')
    expect(posts.length).toBe(0)
  })

  it('writes a new row with the status and a lifecycleAt timestamp when status changes', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { lifecycleStatus: 'active' })]))
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppLifecycle('acme', 'offline')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.lifecycleStatus).toBe('offline')
    expect(body.row_data.lifecycleAt).toBeTruthy()
  })

  it('soft-delete with "deleted" preserves all other fields', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { plan: 'pro', zerodbProjectId: 'proj-1' })]))
    fetchMock.mockResolvedValueOnce(okResponse())
    await setAppLifecycle('acme', 'deleted')
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.lifecycleStatus).toBe('deleted')
    expect(body.row_data.plan).toBe('pro')
    expect(body.row_data.zerodbProjectId).toBe('proj-1')
  })
})

// =======================================
// listAppsForOwner
// =======================================
describe('listAppsForOwner', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns empty array when no email is provided (no fetch)', async () => {
    const result = await listAppsForOwner('')
    expect(result).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns empty array on a non-ok response', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
      fetchMock.mockResolvedValue(failResponse())
      const promise = listAppsForOwner('founder@acme.com')
      await vi.runAllTimersAsync()
      const result = await promise
      expect(result).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns empty array without throwing when fetch rejects', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockRejectedValueOnce(new Error('timeout'))
    const result = await listAppsForOwner('founder@acme.com')
    expect(result).toEqual([])
  })

  it('returns only apps owned by the given email (case-insensitive match)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([
        row('acme', { ownerEmail: 'founder@acme.com' }),
        row('rival', { ownerEmail: 'someone@rival.com' }),
        row('mine2', { ownerEmail: 'FOUNDER@ACME.COM' }),
      ]),
    )
    const result = await listAppsForOwner('founder@acme.com')
    expect(result.map((e) => e.slug).sort()).toEqual(['acme', 'mine2'])
  })

  it('deduplicates using latest-wins per slug (mirrors resolveApp)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([
        { slug: 'acme', chatId: 'chat-old', ownerEmail: 'founder@acme.com', createdAt: '2026-07-01T00:00:00Z' },
        { slug: 'acme', chatId: 'chat-new', ownerEmail: 'founder@acme.com', createdAt: '2026-08-10T00:00:00Z' },
      ]),
    )
    const result = await listAppsForOwner('founder@acme.com')
    expect(result.length).toBe(1)
    expect(result[0].chatId).toBe('chat-new')
  })

  it('sorts results most-recently-created first', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([
        row('old-app', { ownerEmail: 'founder@acme.com', createdAt: '2026-01-01T00:00:00Z' }),
        row('new-app', { ownerEmail: 'founder@acme.com', createdAt: '2026-08-20T00:00:00Z' }),
        row('mid-app', { ownerEmail: 'founder@acme.com', createdAt: '2026-05-01T00:00:00Z' }),
      ]),
    )
    const result = await listAppsForOwner('founder@acme.com')
    expect(result.map((e) => e.slug)).toEqual(['new-app', 'mid-app', 'old-app'])
  })

  it('skips rows with missing slug or chatId', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([
        row('acme', { ownerEmail: 'founder@acme.com' }),
        { ownerEmail: 'founder@acme.com', createdAt: '2026-08-01T00:00:00Z' }, // no slug/chatId
      ]),
    )
    const result = await listAppsForOwner('founder@acme.com')
    expect(result.length).toBe(1)
    expect(result[0].slug).toBe('acme')
  })

  it('handles a top-level array response shape (no .data wrapper)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([{ row_data: row('acme', { ownerEmail: 'founder@acme.com' }) }]),
    } as unknown as Response)
    const result = await listAppsForOwner('founder@acme.com')
    expect(result.length).toBe(1)
    expect(result[0].slug).toBe('acme')
  })
})

// =======================================
// claimCompanyProject
// =======================================
describe('claimCompanyProject', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
    h.storeCompanyZerodbKey.mockClear()
    h.storeCompanyZerodbKey.mockResolvedValue(true)
    __resetRegistryCacheForTests()
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns not_registered when the slug has no entry', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([]))
    const res = await claimCompanyProject('ghost', 'jwt-token')
    expect(res).toEqual({ ok: false, claimed: false, reason: 'not_registered' })
  })

  // #1492: an unverified lookup (the read itself failed) must not be reported
  // as the confirmed-absent `not_registered` — same anti-pattern already fixed
  // on claimSubdomain/fulfillPaidPlan, left out of #1486's setter-only sweep.
  it('#1492: returns lookup_failed (not not_registered) when the registry read itself is unverified', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
      fetchMock.mockResolvedValue(failResponse(500))
      const promise = claimCompanyProject('acme', 'jwt-token')
      await vi.runAllTimersAsync()
      const res = await promise
      expect(res).toEqual({ ok: false, claimed: false, reason: 'lookup_failed' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns not_tmp when there is no zerodbProjectId (never provisioned)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
    const res = await claimCompanyProject('acme', 'jwt-token')
    expect(res.ok).toBe(true)
    expect(res.claimed).toBe(false)
    expect(res.reason).toBe('not_tmp')
  })

  it('returns already_permanent when keyKind is "permanent"', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'permanent' })]),
    )
    const res = await claimCompanyProject('acme', 'jwt-token')
    expect(res.ok).toBe(true)
    expect(res.claimed).toBe(false)
    expect(res.reason).toBe('already_permanent')
  })

  it('returns no_claim_token when keyKind=tmp but claimToken is absent', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'tmp' })]),
    )
    const res = await claimCompanyProject('acme', 'jwt-token')
    expect(res).toEqual({ ok: false, claimed: false, reason: 'no_claim_token' })
  })

  it('returns no_jwt when jwt is empty', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'tmp', claimToken: 'tok-1' })]),
    )
    const res = await claimCompanyProject('acme', '')
    expect(res).toEqual({ ok: false, claimed: false, reason: 'no_jwt' })
  })

  it('successfully claims and flips keyKind to permanent on HTTP 200', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    // 1: resolveApp GET
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'tmp', claimToken: 'tok-1' })]),
    )
    // 2: /api/v1/public/instant-db/claim POST → 200
    fetchMock.mockResolvedValueOnce({
      ok: true, status: 200, json: async () => ({ api_key: 'sk_new' }),
    } as unknown as Response)
    // 3: registerApp POST (flip to permanent)
    fetchMock.mockResolvedValueOnce(okResponse())

    const res = await claimCompanyProject('acme', 'valid-jwt')
    expect(res.ok).toBe(true)
    expect(res.claimed).toBe(true)

    const posts = fetchMock.mock.calls.filter((c: any[]) => c[1]?.method === 'POST')
    const lastPost = posts[posts.length - 1]
    const body = JSON.parse(String(lastPost[1].body))
    expect(body.row_data.keyKind).toBe('permanent')
    expect(body.row_data.claimToken).toBeUndefined()
    expect(body.row_data.claimedAt).toBeTruthy()
  })

  // REAL BUG FIX (found live, agentive/amador@selfpreneur.com, a real paying
  // Pro customer): the claim call above minted a real, permanent sk_ api_key
  // in its response — the test above has ALWAYS mocked `api_key: 'sk_new'` —
  // but nothing downstream ever persisted it anywhere. Every company that
  // ever claimed stayed permanently unable to satisfy #806's per-company key
  // store, so /api/db kept failing closed (502) on every real write for that
  // company regardless of having paid and "successfully" claimed.
  it('THE BUG FIX: persists the claim response\'s permanent api_key via storeCompanyZerodbKey', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('agentive', { zerodbProjectId: 'proj-agentive', keyKind: 'tmp', claimToken: 'tok-1' })]),
    )
    fetchMock.mockResolvedValueOnce({
      ok: true, status: 200, json: async () => ({ api_key: 'sk_permanent_real_key' }),
    } as unknown as Response)
    fetchMock.mockResolvedValueOnce(okResponse())

    const res = await claimCompanyProject('agentive', 'valid-jwt')

    expect(res.ok).toBe(true)
    expect(h.storeCompanyZerodbKey).toHaveBeenCalledWith(
      'proj-agentive', 'sk_permanent_real_key', { slug: 'agentive', keyKind: 'permanent' },
    )
  })

  it('does NOT call storeCompanyZerodbKey when the claim response carries no api_key (nothing new to store)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'tmp', claimToken: 'tok-1' })]),
    )
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) } as unknown as Response)
    fetchMock.mockResolvedValueOnce(okResponse())

    await claimCompanyProject('acme', 'valid-jwt')
    expect(h.storeCompanyZerodbKey).not.toHaveBeenCalled()
  })

  it('a storeCompanyZerodbKey failure never fails the claim itself (best-effort)', async () => {
    h.storeCompanyZerodbKey.mockResolvedValue(false)
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'tmp', claimToken: 'tok-1' })]),
    )
    fetchMock.mockResolvedValueOnce({
      ok: true, status: 200, json: async () => ({ api_key: 'sk_new' }),
    } as unknown as Response)
    fetchMock.mockResolvedValueOnce(okResponse())

    const res = await claimCompanyProject('acme', 'valid-jwt')
    expect(res.ok).toBe(true)
    expect(res.claimed).toBe(true)
  })

  it('treats 409 (already claimed externally) as idempotent success with claimed=false, and does not re-store a key (nothing new in a 409 response)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'tmp', claimToken: 'tok-1' })]),
    )
    fetchMock.mockResolvedValueOnce({
      ok: false, status: 409, json: async () => ({ detail: 'already claimed' }),
    } as unknown as Response)
    fetchMock.mockResolvedValueOnce(okResponse())

    const res = await claimCompanyProject('acme', 'jwt-token')
    expect(res.ok).toBe(true)
    expect(res.claimed).toBe(false)
    expect(h.storeCompanyZerodbKey).not.toHaveBeenCalled()
  })

  it('returns an error reason on a non-ok non-409 response from the claim endpoint', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'tmp', claimToken: 'tok-1' })]),
    )
    fetchMock.mockResolvedValueOnce({
      ok: false, status: 403, json: async () => ({ detail: 'invalid token' }),
    } as unknown as Response)

    const res = await claimCompanyProject('acme', 'bad-jwt')
    expect(res.ok).toBe(false)
    expect(res.claimed).toBe(false)
    expect(res.reason).toBeTruthy()
  })

  it('returns an error reason without throwing when fetch rejects (network error)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'tmp', claimToken: 'tok-1' })]),
    )
    fetchMock.mockRejectedValueOnce(new Error('network error'))

    const res = await claimCompanyProject('acme', 'jwt-token')
    expect(res.ok).toBe(false)
    expect(res.reason).toContain('network error')
  })
})

// =======================================
// reconcilePlanFulfillment (#844 follow-up)
// =======================================
describe('reconcilePlanFulfillment', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
    h.storeCompanyZerodbKey.mockClear()
    h.storeCompanyZerodbKey.mockResolvedValue(true)
    __resetRegistryCacheForTests()
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('is a no-op with missing args', async () => {
    expect(await reconcilePlanFulfillment('', 'pro', 'jwt')).toEqual({ planFixed: false, keyClaimed: false })
    expect(await reconcilePlanFulfillment('agentive', '', 'jwt')).toEqual({ planFixed: false, keyClaimed: false })
    expect(await reconcilePlanFulfillment('agentive', 'pro', '')).toEqual({ planFixed: false, keyClaimed: false })
  })

  it('is a no-op when the slug has no registry entry', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([]))
    const res = await reconcilePlanFulfillment('ghost', 'pro', 'jwt')
    expect(res).toEqual({ planFixed: false, keyClaimed: false })
  })

  // THE BUG (real, live, agentive/amador@selfpreneur.com): registry plan is
  // stale (null) despite the founder being genuinely on Pro right now, AND
  // the project is still on an unclaimed tmp_ key — both get fixed together
  // in a single reconciliation, exactly mirroring what subscription/verify
  // would have done had the Stripe redirect completed.
  it('THE BUG: fixes a stale plan (null) AND claims a still-tmp_ key in one pass — the exact agentive repro', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    // #1172: resolveApp()'s underlying registry read is now cached for a
    // short window and invalidated on every write. reconcilePlanFulfillment's
    // own resolveApp (1) and setAppPlan's internal resolveApp (2) are two
    // reads of the SAME slug back-to-back with no write between them — the
    // second one now HITS the cache rather than issuing its own fetch. So the
    // real sequence is: 1 read (reused for both initial resolveApp calls) →
    // setAppPlan's write (invalidates the cache) → claimCompanyProject's
    // resolveApp is a fresh fetch again (cache just cleared) and must reflect
    // that write (plan: 'pro') → the external claim POST → the final write.
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('agentive', {
        zerodbProjectId: 'proj-agentive', keyKind: 'tmp', claimToken: 'tok-1', plan: undefined,
      })]),
    )
    // registerApp POST (setAppPlan's write)
    fetchMock.mockResolvedValueOnce(okResponse())
    // resolveApp GET (inside claimCompanyProject) — fresh fetch, post-invalidation
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('agentive', {
        zerodbProjectId: 'proj-agentive', keyKind: 'tmp', claimToken: 'tok-1', plan: 'pro',
      })]),
    )
    // /api/v1/public/instant-db/claim POST → 200, real permanent key
    fetchMock.mockResolvedValueOnce({
      ok: true, status: 200, json: async () => ({ api_key: 'sk_agentive_real_key' }),
    } as unknown as Response)
    // registerApp POST (claimCompanyProject's write, flips to permanent)
    fetchMock.mockResolvedValueOnce(okResponse())

    const res = await reconcilePlanFulfillment('agentive', 'pro', 'amadors-real-jwt')

    expect(res.planFixed).toBe(true)
    expect(res.keyClaimed).toBe(true)
    expect(h.storeCompanyZerodbKey).toHaveBeenCalledWith(
      'proj-agentive', 'sk_agentive_real_key', { slug: 'agentive', keyKind: 'permanent' },
    )
  })

  // ── #1022: the guards the doc comment always CLAIMED, now actually enforced ──
  it('#1022: refuses a non-paid plan id outright — never stamps hobbyist/starter/garbage onto a company', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    for (const notPaid of ['hobbyist', 'free', 'starter', 'trial', 'nonsense']) {
      const res = await reconcilePlanFulfillment('acme', notPaid, 'jwt')
      expect(res, notPaid).toEqual({ planFixed: false, keyClaimed: false })
    }
    // Rejected before any I/O at all — not even the initial resolveApp read.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("#1022: NORMALIZES an alias before persisting — 'admin' lands on the row as 'enterprise', the vocabulary every reader expects", async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    // 1: resolveApp (inside reconcilePlanFulfillment), 2: resolveApp (inside setAppPlan)
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('hexlock', { zerodbProjectId: 'proj-h', keyKind: 'permanent', plan: undefined })]),
    )
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('hexlock', { zerodbProjectId: 'proj-h', keyKind: 'permanent', plan: undefined })]),
    )
    fetchMock.mockResolvedValueOnce(okResponse()) // 3: registerApp POST

    const res = await reconcilePlanFulfillment('hexlock', 'admin', 'admins-real-jwt')
    expect(res.planFixed).toBe(true)

    const body = JSON.parse(fetchMock.mock.calls.at(-1)![1].body)
    // Writing the literal 'admin' here would leave deploy.ts's isPaidPlan,
    // claimSubdomain and setAppPlan's `enrolled` all reading the row as UNPAID.
    expect(body.row_data.plan).toBe('enterprise')
    expect(body.row_data.enrolled).toBe(true)
  })

  it("#1022: normalizes core's own paid aliases too (launch ⇒ pro, company ⇒ business)", async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    for (const [alias, canonical] of [['launch', 'pro'], ['company', 'business']] as const) {
      fetchMock.mockReset()
      fetchMock.mockResolvedValueOnce(
        rowsResponse([row('acme', { zerodbProjectId: 'p', keyKind: 'permanent', plan: undefined })]),
      )
      fetchMock.mockResolvedValueOnce(
        rowsResponse([row('acme', { zerodbProjectId: 'p', keyKind: 'permanent', plan: undefined })]),
      )
      fetchMock.mockResolvedValueOnce(okResponse())

      await reconcilePlanFulfillment('acme', alias, 'jwt')
      const body = JSON.parse(fetchMock.mock.calls.at(-1)![1].body)
      expect(body.row_data.plan, alias).toBe(canonical)
    }
  })

  it('#1022: an already-canonical row is still a no-op when reached via its alias (no churn row)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'p', keyKind: 'permanent', plan: 'enterprise' })]),
    )
    const res = await reconcilePlanFulfillment('acme', 'admin', 'jwt')
    expect(res).toEqual({ planFixed: false, keyClaimed: false })
    expect(fetchMock).toHaveBeenCalledTimes(1) // only the initial resolveApp read
  })

  it('does nothing when the registry plan already matches (no drift to fix)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'permanent', plan: 'pro' })]),
    )
    const res = await reconcilePlanFulfillment('acme', 'pro', 'jwt')
    expect(res).toEqual({ planFixed: false, keyClaimed: false })
    expect(fetchMock).toHaveBeenCalledTimes(1) // only the initial resolveApp read
  })

  it('fixes plan drift without touching an already-permanent key', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'permanent', plan: undefined })]),
    )
    fetchMock.mockResolvedValueOnce(
      rowsResponse([row('acme', { zerodbProjectId: 'proj-1', keyKind: 'permanent', plan: undefined })]),
    )
    fetchMock.mockResolvedValueOnce(okResponse())

    const res = await reconcilePlanFulfillment('acme', 'pro', 'jwt')
    expect(res.planFixed).toBe(true)
    expect(res.keyClaimed).toBe(false)
  })

  it('never throws — a claim/setAppPlan failure downgrades to {planFixed:false, keyClaimed:false} silently', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockRejectedValueOnce(new Error('registry unreachable'))
    const res = await reconcilePlanFulfillment('acme', 'pro', 'jwt')
    expect(res).toEqual({ planFixed: false, keyClaimed: false, lookupFailed: true })
  })

  // #1492: a transient registry-read failure must be distinguishable from a
  // confirmed no-op (e.g. "already on the right plan") — both used to collapse
  // to the identical {planFixed:false, keyClaimed:false}.
  it('#1492: marks lookupFailed on an unverified initial registry read (non-ok response, not a rejection)', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
      fetchMock.mockResolvedValue(failResponse(500))
      const promise = reconcilePlanFulfillment('acme', 'pro', 'jwt')
      await vi.runAllTimersAsync()
      const res = await promise
      expect(res).toEqual({ planFixed: false, keyClaimed: false, lookupFailed: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not attempt a claim when there is no zerodbProjectId (never provisioned)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { keyKind: 'tmp', plan: undefined })]))
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { keyKind: 'tmp', plan: undefined })]))
    fetchMock.mockResolvedValueOnce(okResponse())

    const res = await reconcilePlanFulfillment('acme', 'pro', 'jwt')
    expect(res.planFixed).toBe(true)
    expect(res.keyClaimed).toBe(false)
  })
})

/**
 * #1172 — resolveApp()/resolveAppVerified() each independently called
 * fetchAllRegistryRows(), a full-table scan of the append-only
 * builder_app_registry table. The nightly loop resolves ~23 companies at
 * concurrency 8, each calling resolveApp() twice — confirmed live in Railway
 * logs: dozens of concurrent/near-concurrent multi-page fetches blew through
 * ZeroDB's 60 req/min rate limit, every resolveApp() call in that window
 * failed closed (ok:false → null), and a full nightly run completed with
 * tasksCompleted=0 of 31 attempted. No company's Gitea repo ever got an
 * issue opened (task-resolver.ts's createIssue() never reached, since
 * resolveTask() fails before it on a null app.gitOrg). A short-lived shared
 * cache collapses a burst of near-simultaneous resolveApp() calls onto one
 * real fetch, and is invalidated on every registry write (registerApp) so a
 * caller that writes then immediately reads back never sees stale data.
 */
describe('fetchAllRegistryRows caching (#1172)', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('coalesces two near-simultaneous resolveApp calls into a single real fetch', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))

    const [a, b] = await Promise.all([resolveApp('acme'), resolveApp('acme')])
    expect(a?.slug).toBe('acme')
    expect(b?.slug).toBe('acme')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a later call still gets a fresh fetch once the cache window has elapsed (no infinite staleness)', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
      fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { plan: 'pro' })]))
      const first = await resolveApp('acme')
      expect(first?.plan).toBe('pro')

      vi.advanceTimersByTime(6_000) // past REGISTRY_CACHE_MS (5s)
      fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { plan: 'business' })]))
      const second = await resolveApp('acme')
      expect(second?.plan).toBe('business')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failed fetch does not poison the cache — the next call retries for real rather than repeating ok:false', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
      // #2137: a 429 now retries internally (REGISTRY_FETCH_MAX_RETRIES=3)
      // before giving up — mock it failing on every attempt within this one
      // resolveApp() call, so the whole call still ends ok:false/null overall.
      fetchMock.mockResolvedValue(failResponse(429))
      const firstPromise = resolveApp('acme')
      await vi.runAllTimersAsync()
      const first = await firstPromise
      expect(first).toBeNull()

      fetchMock.mockReset()
      fetchMock.mockResolvedValueOnce(rowsResponse([row('acme')]))
      const second = await resolveApp('acme')
      expect(second?.slug).toBe('acme')
    } finally {
      vi.useRealTimers()
    }
  })

  it('#2137: recovers from a transient 429 within the same call via internal retry, never surfacing a false null', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
      // First attempt rate-limited, second attempt (after the internal
      // backoff) succeeds — this is the exact #2137 scenario: a short-lived
      // rate-limit window that clears before the caller gives up.
      fetchMock
        .mockResolvedValueOnce(failResponse(429))
        .mockResolvedValueOnce(rowsResponse([row('acme')]))

      const promise = resolveApp('acme')
      await vi.runAllTimersAsync()
      const result = await promise

      expect(result?.slug).toBe('acme')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a write (registerApp) invalidates the cache so the very next read is never stale', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { plan: undefined })])) // populates the cache
    const before = await resolveApp('acme')
    expect(before?.plan).toBeUndefined()

    fetchMock.mockResolvedValueOnce(okResponse()) // the write itself
    const wrote = await registerApp({ slug: 'acme', chatId: 'chat-acme', plan: 'pro' } as any)
    expect(wrote).toBe(true)

    // Still within the cache's TTL window, but the write must have cleared it.
    fetchMock.mockResolvedValueOnce(rowsResponse([row('acme', { plan: 'pro' })]))
    const after = await resolveApp('acme')
    expect(after?.plan).toBe('pro')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('a rejected (thrown) fetch never produces an unhandled rejection from the cache bookkeeping', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockRejectedValueOnce(new Error('network down'))
    const result = await resolveApp('acme')
    expect(result).toBeNull()
    // If the cache's internal `.then()` chain leaves the rejection
    // unhandled, vitest surfaces it as a separate "Unhandled Rejection"
    // failure for this test even though the assertion above passes —
    // reaching this line at all is the real assertion.
  })
})
