import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// app-registry.ts captures API_KEY + PROJECT_ID at MODULE LOAD (const), so they must
// be set BEFORE the import executes (see app-registry-railway.test.ts).
vi.hoisted(() => {
  process.env.AINATIVE_API_KEY = 'test-key'
  process.env.ZERODB_PROJECT_ID = 'proj-abc'
})

import { setAppTrack, __resetRegistryCacheForTests } from '@/lib/build/app-registry'

/**
 * #2232/#2287 — setAppTrack corrects a company's `track` classification, e.g.
 * repairing a company corrupted to `track: 'app'` pre-#2150 (middleware.ts
 * then permanently 307-redirects its public /build/{slug} to /login).
 * Idempotent: re-writing the SAME track is a no-op (returns true, no POST).
 */
function rowsResponse(rows: any[]): Response {
  return {
    ok: true, status: 200,
    text: async () => JSON.stringify({ data: rows.map((r) => ({ row_data: r })) }),
  } as unknown as Response
}
function okResponse(): Response {
  return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' } as unknown as Response
}

describe('setAppTrack (#2232/#2287)', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); __resetRegistryCacheForTests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('no-op (false) when the slug is not registered', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(rowsResponse([]))
    const ok = await setAppTrack('ghost', 'company')
    expect(ok).toBe(false)
  })

  it('writes a row correcting track:app to track:company', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([{ slug: 'tidemark', chatId: 'chat-1', createdAt: '2026-08-01T00:00:00Z', track: 'app' }]),
    )
    fetchMock.mockResolvedValueOnce(okResponse())
    const ok = await setAppTrack('tidemark', 'company')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    const body = JSON.parse(String(postCall?.[1]?.body || '{}'))
    expect(body.row_data.track).toBe('company')
    // every other field on the existing row is preserved, not dropped (#2235-class risk)
    expect(body.row_data.chatId).toBe('chat-1')
  })

  it('is idempotent — re-setting the same track writes NO new row', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([{ slug: 'tidemark', chatId: 'chat-1', createdAt: '2026-08-01T00:00:00Z', track: 'company' }]),
    )
    const ok = await setAppTrack('tidemark', 'company')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    expect(postCall).toBeUndefined()
  })

  it('treats an absent track as "app" when re-setting to app (idempotent)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      rowsResponse([{ slug: 'wrench', chatId: 'chat-2', createdAt: '2026-08-01T00:00:00Z' }]),
    )
    const ok = await setAppTrack('wrench', 'app')
    expect(ok).toBe(true)
    const postCall = fetchMock.mock.calls.find((c: any[]) => c[1]?.method === 'POST')
    expect(postCall).toBeUndefined()
  })
})
