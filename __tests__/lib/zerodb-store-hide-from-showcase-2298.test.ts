import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * hideFromShowcase() — used to clean up confirmed-broken companies found
 * during the #2295/#2296/#2297/#2298 (and related) showcase-sweep issues.
 * Sets `is_showcase: false` on a generation row by `chat_id`, which
 * listGenerations()'s own filter (`is_showcase !== false`) already excludes
 * from the public gallery — no delete, no regeneration, the app itself stays
 * reachable at its direct URL.
 */

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

function okResponse(payload: unknown = {}) {
  return { ok: true, json: async () => payload, text: async () => '' }
}
function errResponse(status: number, text = '') {
  return { ok: false, status, json: async () => ({}), text: async () => text }
}

beforeEach(() => {
  fetchMock.mockReset()
  // #2806: zerodbRequest() now skips the network call entirely when no key
  // is configured, so these tests (which exercise the real call path) need
  // a key present.
  process.env.ZERODB_API_KEY = 'test-key'
})

describe('hideFromShowcase (#2298 showcase cleanup)', () => {
  it('finds the row by chat_id and PUTs is_showcase:false, preserving other fields', async () => {
    const { hideFromShowcase } = await import('@/lib/zerodb-store')
    const existingRow = {
      row_id: 'row-123',
      row_data: {
        chat_id: 'IibBU-lUr2q1spl_oA1kA',
        title: 'Aimigo',
        generated_code: '...',
        is_showcase: true,
      },
    }
    fetchMock.mockResolvedValueOnce(okResponse({ data: [existingRow] }))
    fetchMock.mockResolvedValueOnce(okResponse({ success: true }))

    const result = await hideFromShowcase('IibBU-lUr2q1spl_oA1kA')

    expect(result).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const [putUrl, putOpts] = fetchMock.mock.calls[1]
    expect(String(putUrl)).toContain('/rows/row-123')
    expect(putOpts.method).toBe('PUT')
    const body = JSON.parse(putOpts.body)
    expect(body.row_data.is_showcase).toBe(false)
    expect(body.row_data.title).toBe('Aimigo')
    expect(body.row_data.chat_id).toBe('IibBU-lUr2q1spl_oA1kA')
  })

  it('returns false without writing anything when no row matches the chatId', async () => {
    const { hideFromShowcase } = await import('@/lib/zerodb-store')
    fetchMock.mockResolvedValueOnce(okResponse({ data: [] }))

    const result = await hideFromShowcase('nonexistent-chat-id')

    expect(result).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('returns false on a blank chatId without making any request', async () => {
    const { hideFromShowcase } = await import('@/lib/zerodb-store')
    const result = await hideFromShowcase('  ')
    expect(result).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns false when the PUT fails, without throwing', async () => {
    const { hideFromShowcase } = await import('@/lib/zerodb-store')
    const existingRow = {
      row_id: 'row-456',
      row_data: { chat_id: 'abc123', is_showcase: true },
    }
    fetchMock.mockResolvedValueOnce(okResponse({ data: [existingRow] }))
    fetchMock.mockResolvedValueOnce(errResponse(500, 'server error'))

    const result = await hideFromShowcase('abc123')
    expect(result).toBe(false)
  })

  it('#2402-recurrence: hides EVERY row for a chat_id with multiple append-only rows, not just the first match', async () => {
    const { hideFromShowcase } = await import('@/lib/zerodb-store')
    const olderRow = {
      row_id: 'row-older',
      row_data: { chat_id: 'Zx--3qWIxcFcvV-pQWChf', generated_code: 'short/broken', is_showcase: true },
    }
    const newerRow = {
      row_id: 'row-newer',
      row_data: { chat_id: 'Zx--3qWIxcFcvV-pQWChf', generated_code: 'a'.repeat(2500), is_showcase: true },
    }
    // Table listing has no ordering guarantee — the real repro had the row a
    // naive `.find()` hits first NOT be the one the showcase actually surfaces.
    fetchMock.mockResolvedValueOnce(okResponse({ data: [olderRow, newerRow] }))
    fetchMock.mockResolvedValueOnce(okResponse({ success: true }))
    fetchMock.mockResolvedValueOnce(okResponse({ success: true }))

    const result = await hideFromShowcase('Zx--3qWIxcFcvV-pQWChf')

    expect(result).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const putUrls = fetchMock.mock.calls.slice(1).map(([url]) => String(url))
    expect(putUrls).toContain('https://api.ainative.studio/api/v1/projects/5dfbc60c-7463-4e21-ac68-9bbe536f9adf/database/tables/generations/rows/row-older')
    expect(putUrls).toContain('https://api.ainative.studio/api/v1/projects/5dfbc60c-7463-4e21-ac68-9bbe536f9adf/database/tables/generations/rows/row-newer')
    for (const [, opts] of fetchMock.mock.calls.slice(1)) {
      expect(JSON.parse(opts.body).row_data.is_showcase).toBe(false)
    }
  })

  it('#2402-recurrence: reports failure (not a silent partial success) when only some of a chat_id\'s rows get hidden', async () => {
    const { hideFromShowcase } = await import('@/lib/zerodb-store')
    const rowA = { row_id: 'row-a', row_data: { chat_id: 'multi-1', is_showcase: true } }
    const rowB = { row_id: 'row-b', row_data: { chat_id: 'multi-1', is_showcase: true } }
    fetchMock.mockResolvedValueOnce(okResponse({ data: [rowA, rowB] }))
    fetchMock.mockResolvedValueOnce(okResponse({ success: true })) // row-a PUT succeeds
    fetchMock.mockResolvedValueOnce(errResponse(500, 'server error')) // row-b PUT fails
    fetchMock.mockResolvedValueOnce(errResponse(500, 'server error')) // row-b PUT retry also fails

    const result = await hideFromShowcase('multi-1')

    expect(result).toBe(false)
  })

  it('dry run reports the row count but never PUTs anything (no caller in this repo invokes hideFromShowcase automatically, so a CLI needs a safe preview)', async () => {
    const { hideFromShowcase } = await import('@/lib/zerodb-store')
    const rowA = { row_id: 'row-a', row_data: { chat_id: 'Zx--3qWIxcFcvV-pQWChf', is_showcase: true } }
    const rowB = { row_id: 'row-b', row_data: { chat_id: 'Zx--3qWIxcFcvV-pQWChf', is_showcase: true } }
    fetchMock.mockResolvedValueOnce(okResponse({ data: [rowA, rowB] }))

    const result = await hideFromShowcase('Zx--3qWIxcFcvV-pQWChf', { dryRun: true })

    expect(result).toBe(true)
    // Only the GET ran — no PUT, so nothing was actually hidden.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('dry run still reports failure when no row matches the chatId', async () => {
    const { hideFromShowcase } = await import('@/lib/zerodb-store')
    fetchMock.mockResolvedValueOnce(okResponse({ data: [] }))

    const result = await hideFromShowcase('nonexistent-chat-id', { dryRun: true })

    expect(result).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('clears the generations cache after a successful hide, so the next list reflects it', async () => {
    const { hideFromShowcase, listGenerations } = await import('@/lib/zerodb-store')

    // Warm the cache with a row that's still showcase-visible.
    fetchMock.mockResolvedValueOnce(
      okResponse({ data: [{ row_data: { chat_id: 'warm-1', is_showcase: true } }] }),
    )
    const before = await listGenerations(1000)
    expect(before).toHaveLength(1)

    // Hide a (different) row.
    fetchMock.mockResolvedValueOnce(
      okResponse({ data: [{ row_id: 'row-789', row_data: { chat_id: 'warm-1', is_showcase: true } }] }),
    )
    fetchMock.mockResolvedValueOnce(okResponse({ success: true }))
    await hideFromShowcase('warm-1')

    // A fresh listGenerations call must hit the network again (cache cleared),
    // not serve the stale cached "still visible" snapshot.
    fetchMock.mockResolvedValueOnce(
      okResponse({ data: [{ row_data: { chat_id: 'warm-1', is_showcase: false } }] }),
    )
    const after = await listGenerations(1000)
    expect(after).toHaveLength(0)
  })
})
