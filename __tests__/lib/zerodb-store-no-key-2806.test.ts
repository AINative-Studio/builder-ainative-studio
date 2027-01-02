import { afterEach, describe, expect, it, vi } from 'vitest'

// Our own test runs called the live ZeroDB without a key, about 50,000
// refusals a week (#2806).
describe('zerodb-store without a key', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('makes no request, returns nothing, and says so once', async () => {
    vi.resetModules()
    vi.stubEnv('ZERODB_API_KEY', '')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { listAllGenerations, listGenerations } = await import('@/lib/zerodb-store')

    expect(await listAllGenerations()).toEqual([])
    expect(await listGenerations()).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn.mock.calls.filter(([m]) => String(m).includes('ZERODB_API_KEY is not set'))).toHaveLength(1)
  })
})
