import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * #2188's real fix — `listAllGenerations()` pages through the `generations`
 * table with `skip` instead of trusting a single capped `rows?limit=N` fetch,
 * so a row doesn't silently go invisible once the table outgrows one page
 * (see the pagination comment above `fetchAllGenerationRowsUncached()` in
 * lib/zerodb-store.ts for the full reasoning — same `?limit=N&skip=page*N`
 * convention already proven against this same rows API on sibling tables in
 * lib/build/app-registry.ts and lib/build/loop-enrollment.ts).
 *
 * `listGenerations(limit)` itself is untouched by this fix (see its own
 * pinned tests in zerodb-store-list-generations-cap-2188.test.ts) — it keeps
 * single-page behavior for callers that want a genuinely bounded page
 * (`app/api/chats/route.ts`'s `limit: 50`). Only the "I want the whole
 * table" callers (the showcase gallery, the unregistered-company
 * `/build/{slug}` fallback, and the two backfill sweeps) were switched to
 * `listAllGenerations()`.
 */

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

function okResponse(payload: unknown = {}) {
  return { ok: true, json: async () => payload, text: async () => '' }
}

beforeEach(() => {
  fetchMock.mockReset()
  // #2806: zerodbRequest() now skips the network call entirely when no key
  // is configured, so these tests (which exercise the real call path) need
  // a key present.
  process.env.ZERODB_API_KEY = 'test-key'
  vi.resetModules()
})

function rowsOfSize(n: number, startAt = 0) {
  return Array.from({ length: n }, (_, i) => ({
    row_data: { chat_id: `chat-${startAt + i}`, is_showcase: true },
  }))
}

describe('listAllGenerations pages past the 1000-row single-fetch cap (#2188)', () => {
  it('stops after one page when the table has fewer rows than the page size', async () => {
    const { listAllGenerations } = await import('@/lib/zerodb-store')
    fetchMock.mockResolvedValueOnce(okResponse({ data: rowsOfSize(3) }))
    const rows = await listAllGenerations()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(rows).toHaveLength(3)
  })

  it('fetches a second page via skip when the first page comes back full', async () => {
    const { listAllGenerations } = await import('@/lib/zerodb-store')
    fetchMock.mockResolvedValueOnce(okResponse({ data: rowsOfSize(1000, 0) }))
    fetchMock.mockResolvedValueOnce(okResponse({ data: rowsOfSize(7, 1000) }))
    const rows = await listAllGenerations()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[0][0])).toContain('skip=0')
    expect(String(fetchMock.mock.calls[1][0])).toContain('skip=1000')
    expect(rows).toHaveLength(1007)
  })

  it('excludes is_showcase:false rows across every page, same as listGenerations', async () => {
    const { listAllGenerations } = await import('@/lib/zerodb-store')
    fetchMock.mockResolvedValueOnce(
      okResponse({
        data: [
          { row_data: { chat_id: 'keep', is_showcase: true } },
          { row_data: { chat_id: 'drop', is_showcase: false } },
        ],
      }),
    )
    const rows = await listAllGenerations()
    expect(rows.map((r: any) => r.chat_id)).toEqual(['keep'])
  })

  it('falls back to the last-known-good rows when a later page fails after the cache expires', async () => {
    vi.useFakeTimers()
    try {
      const { listAllGenerations } = await import('@/lib/zerodb-store')
      // Warm the cache with a full two-page successful read.
      fetchMock.mockResolvedValueOnce(okResponse({ data: rowsOfSize(1000, 0) }))
      fetchMock.mockResolvedValueOnce(okResponse({ data: rowsOfSize(2, 1000) }))
      const warm = await listAllGenerations()
      expect(warm).toHaveLength(1002)

      // Expire the cache, then fail on the SECOND page of the next read —
      // the first page alone must not be mistaken for the whole table.
      vi.advanceTimersByTime(61_000)
      fetchMock.mockResolvedValueOnce(okResponse({ data: rowsOfSize(1000, 0) }))
      fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}), text: async () => 'boom' })
      const afterFailure = await listAllGenerations()
      expect(afterFailure).toHaveLength(1002)
      expect(afterFailure).toEqual(warm)
    } finally {
      vi.useRealTimers()
    }
  })
})
