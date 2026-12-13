import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// app-registry.ts captures API_KEY + PROJECT_ID at MODULE LOAD (const), so they
// must be set BEFORE the import executes.
vi.hoisted(() => {
  process.env.AINATIVE_API_KEY = 'test-key'
  process.env.ZERODB_PROJECT_ID = 'proj-abc'
})

import {
  resolveApp,
  listAllAppsWithStatus,
  listRegistryEntriesMissingChatId,
  __resetRegistryCacheForTests,
} from '@/lib/build/app-registry'

/**
 * Every setApp* helper (setAppTrack, setAppPlan, ...) updates a company by
 * spreading `...existing` into registerApp(), which deliberately preserves
 * the ORIGINAL `row_data.createdAt` (#1542) rather than restamping "now" —
 * so an update and the row it replaces share the EXACT SAME createdAt
 * string. Three call sites in this file used to break that tie with a plain
 * `createdAt.localeCompare` sort, which resolves to whichever row happened
 * to come first in the raw (unordered) fetch — not the real, newer write.
 *
 * Confirmed live: `setAppTrack('castlo', 'company')` wrote a real new row,
 * but `/build/castlo` kept 307-redirecting to `/login` as if the write never
 * happened, because resolveAppVerified's tie-broken sort was still picking
 * the old `track:'app'` row.
 *
 * `created_at` — the ZeroDB row's own server-assigned insert timestamp,
 * unique per write — is the real tiebreaker. These tests mock it directly on
 * the raw row (sibling to `row_data`, not inside it) and verify the newer
 * `created_at` wins even when `row_data.createdAt` is identical and even
 * when the newer row appears FIRST in the raw fetch order (the exact
 * ordering that broke the plain-sort version).
 */

function tiedRowsResponse(rows: Array<{ row_data: any; created_at: string }>): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ data: rows }),
  } as unknown as Response
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
  __resetRegistryCacheForTests()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('resolveApp — tied row_data.createdAt tiebreak (castlo regression)', () => {
  it('picks the row with the later created_at even when row_data.createdAt ties and the newer row sorts first in raw fetch order', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    const sameCreatedAt = '2026-10-21T04:43:05.848Z'
    fetchMock.mockResolvedValueOnce(
      tiedRowsResponse([
        // Newer write appears FIRST — this exact order broke the old plain sort.
        {
          row_data: { slug: 'castlo', chatId: 'chat-castlo', createdAt: sameCreatedAt, track: 'company' },
          created_at: '2026-12-12T23:52:43.903469Z',
        },
        {
          row_data: { slug: 'castlo', chatId: 'chat-castlo', createdAt: sameCreatedAt, track: 'app' },
          created_at: '2026-10-21T04:43:05.967547Z',
        },
      ]),
    )
    const result = await resolveApp('castlo')
    expect(result?.track).toBe('company')
  })

  it('still picks the later created_at when the newer row appears LAST in raw fetch order', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    const sameCreatedAt = '2026-10-21T04:43:05.848Z'
    fetchMock.mockResolvedValueOnce(
      tiedRowsResponse([
        {
          row_data: { slug: 'castlo', chatId: 'chat-castlo', createdAt: sameCreatedAt, track: 'app' },
          created_at: '2026-10-21T04:43:05.967547Z',
        },
        {
          row_data: { slug: 'castlo', chatId: 'chat-castlo', createdAt: sameCreatedAt, track: 'company' },
          created_at: '2026-12-12T23:52:43.903469Z',
        },
      ]),
    )
    const result = await resolveApp('castlo')
    expect(result?.track).toBe('company')
  })

  it('still correctly picks the later row_data.createdAt when there is no tie (no regression on the normal case)', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValueOnce(
      tiedRowsResponse([
        {
          row_data: { slug: 'acme', chatId: 'chat-old', createdAt: '2026-07-01T00:00:00Z' },
          created_at: '2026-07-01T00:00:01Z',
        },
        {
          row_data: { slug: 'acme', chatId: 'chat-new', createdAt: '2026-08-10T00:00:00Z' },
          created_at: '2026-08-10T00:00:01Z',
        },
      ]),
    )
    const result = await resolveApp('acme')
    expect(result?.chatId).toBe('chat-new')
  })
})

describe('listAllAppsWithStatus — tied row_data.createdAt tiebreak', () => {
  it('surfaces the latest track for a slug with a tied createdAt update', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    const sameCreatedAt = '2026-10-21T04:43:05.848Z'
    fetchMock.mockResolvedValueOnce(
      tiedRowsResponse([
        {
          row_data: { slug: 'castlo', chatId: 'chat-castlo', createdAt: sameCreatedAt, track: 'company' },
          created_at: '2026-12-12T23:52:43.903469Z',
        },
        {
          row_data: { slug: 'castlo', chatId: 'chat-castlo', createdAt: sameCreatedAt, track: 'app' },
          created_at: '2026-10-21T04:43:05.967547Z',
        },
      ]),
    )
    const { apps, ok } = await listAllAppsWithStatus()
    expect(ok).toBe(true)
    expect(apps).toHaveLength(1)
    expect(apps[0].track).toBe('company')
  })
})

describe('listRegistryEntriesMissingChatId — tied row_data.createdAt tiebreak', () => {
  it('correctly excludes a slug whose latest (tied-createdAt) row has a chatId, even though an older row for the same slug had none', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    const sameCreatedAt = '2026-10-21T04:43:05.848Z'
    fetchMock.mockResolvedValueOnce(
      tiedRowsResponse([
        // Latest write (by created_at) now has a real chatId.
        {
          row_data: { slug: 'flo', chatId: 'chat-flo', createdAt: sameCreatedAt },
          created_at: '2026-12-12T23:52:43.903469Z',
        },
        // Older write, tied row_data.createdAt, no chatId, appears first.
        {
          row_data: { slug: 'flo', chatId: undefined, createdAt: sameCreatedAt },
          created_at: '2026-10-21T04:43:05.967547Z',
        },
      ]),
    )
    const { apps, ok } = await listRegistryEntriesMissingChatId()
    expect(ok).toBe(true)
    expect(apps.find((a) => a.slug === 'flo')).toBeUndefined()
  })
})
