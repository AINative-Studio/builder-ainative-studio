import { afterEach, describe, expect, it, vi } from 'vitest'
import { installZeroDbUserAgent, ZERODB_USER_AGENT } from '@/lib/zerodb-user-agent'
import { register } from '@/instrumentation'

const ROWS = 'https://api.ainative.studio/api/v1/projects/p1/database/tables/build_tasks/rows'

function setup() {
  const inner = vi.fn(async () => new Response('{}'))
  const target = { fetch: inner as unknown as typeof fetch }
  installZeroDbUserAgent(target)
  const sent = () => {
    const [input, init] = inner.mock.calls.at(-1) as unknown as [RequestInfo, RequestInit | undefined]
    return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  }
  return { inner, target, sent }
}

describe('ZeroDB user agent (#2802)', () => {
  it('has a word ZeroDB takes as a program', () => {
    expect(ZERODB_USER_AGENT.toLowerCase()).toContain('zerodb')
  })

  it.each([
    ROWS,
    'https://api.ainative.studio/api/v1/public/zerodb/p1/database/tables/x/query',
  ])('says it is a program to %s and keeps the rest of the request', async (url) => {
    const { target, inner, sent } = setup()
    await target.fetch(url, { method: 'POST', body: '{}', headers: { 'X-API-Key': 'k' } })
    expect(sent().get('user-agent')).toBe(ZERODB_USER_AGENT)
    expect(sent().get('x-api-key')).toBe('k')
    expect(inner.mock.calls.at(-1)).toMatchObject([url, { method: 'POST', body: '{}' }])
  })

  it('works for a Request object and a URL', async () => {
    const { target, sent } = setup()
    await target.fetch(new Request(ROWS, { headers: { 'X-API-Key': 'k' } }))
    expect([sent().get('user-agent'), sent().get('x-api-key')]).toEqual([ZERODB_USER_AGENT, 'k'])
    await target.fetch(new URL(ROWS))
    expect(sent().get('user-agent')).toBe(ZERODB_USER_AGENT)
  })

  it('keeps a user agent the caller chose', async () => {
    const { target, sent } = setup()
    await target.fetch(ROWS, { headers: { 'User-Agent': 'mine' } })
    expect(sent().get('user-agent')).toBe('mine')
  })

  it.each([
    'https://api.ainative.studio/v1/auth/login',
    'https://api.stripe.com/database/x',
    'https://api.ainative.studio.evil.example/database/x',
    '/api/database/x',
  ])('leaves %s alone', async (url) => {
    const { target, inner } = setup()
    const init = { headers: { a: 'b' } }
    await target.fetch(url, init)
    expect(inner.mock.calls.at(-1)).toEqual([url, init])
  })

  it('installs once', () => {
    const { target } = setup()
    const first = target.fetch
    installZeroDbUserAgent(target)
    expect(target.fetch).toBe(first)
  })
})

describe('register', () => {
  const original = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = original
    vi.unstubAllEnvs()
  })

  it.each([['nodejs', true], ['edge', false]])('on %s installs it: %s', async (runtime, installs) => {
    vi.stubEnv('NEXT_RUNTIME', runtime as string)
    await register()
    expect(globalThis.fetch !== original).toBe(installs)
  })
})
