import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * builder#2806 — lib/zerodb-store.ts sent every request with an empty
 * X-API-Key when ZERODB_API_KEY wasn't set, instead of skipping the call.
 * The API counted each as a refusal-by-address: ~50,500 in one week on the
 * `generations` table alone, burying real problems in log noise. A caller
 * running without the key configured (a build step, a scheduled job, a
 * script) never found out its requests were doing nothing.
 */

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

function okResponse(payload: unknown = {}) {
  return { ok: true, json: async () => payload, text: async () => '' }
}

const ORIGINAL_KEY = process.env.ZERODB_API_KEY

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockResolvedValue(okResponse({ data: [] }))
  delete process.env.ZERODB_API_KEY
  vi.resetModules()
})

afterEach(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.ZERODB_API_KEY
  else process.env.ZERODB_API_KEY = ORIGINAL_KEY
})

describe('zerodb-store makes no request when ZERODB_API_KEY is missing (#2806)', () => {
  it('saveGeneration never calls fetch and returns false', async () => {
    const { saveGeneration } = await import('@/lib/zerodb-store')
    const ok = await saveGeneration({
      chatId: 'chat-no-key',
      prompt: 'build something',
      generatedCode: 'export default function App(){ return <div/> }',
      model: 'test-model',
      codeLength: 40,
    })
    expect(ok).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('loadGeneration never calls fetch and returns null', async () => {
    const { loadGeneration } = await import('@/lib/zerodb-store')
    const result = await loadGeneration('chat-no-key')
    expect(result).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('listGenerations never calls fetch and returns an empty list', async () => {
    const { listGenerations } = await import('@/lib/zerodb-store')
    const rows = await listGenerations()
    expect(rows).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('warns about the missing key only once across many calls in the same process', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { loadGeneration } = await import('@/lib/zerodb-store')
    await loadGeneration('chat-a')
    await loadGeneration('chat-b')
    await loadGeneration('chat-c')
    const missingKeyWarnings = warnSpy.mock.calls.filter((args) =>
      String(args[0] || '').includes('ZERODB_API_KEY is not set'),
    )
    expect(missingKeyWarnings.length).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })
})

describe('zerodb-store still makes requests once a key is configured (#2806 regression guard)', () => {
  it('saveGeneration calls fetch when ZERODB_API_KEY is set', async () => {
    process.env.ZERODB_API_KEY = 'a-real-key'
    vi.resetModules()
    const { saveGeneration } = await import('@/lib/zerodb-store')
    const ok = await saveGeneration({
      chatId: 'chat-with-key',
      prompt: 'build something',
      generatedCode: 'export default function App(){ return <div/> }',
      model: 'test-model',
      codeLength: 40,
    })
    expect(ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
