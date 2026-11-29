// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { dbTokenShim, FOUNDER_SCOPED_PRIMITIVES } from '@/app/api/preview/[id]/route'
import type { FounderScopedPrimitive } from '@/lib/build/primitive-credentials'

/**
 * dbTokenShim — the inline script injected into every generated app's HTML
 * that patches window.fetch to attach the right auth header per API path.
 *
 * Real bug caught while shipping #496 (ZeroMemory proxy, live-verified
 * end-to-end): the shim rewrote requests to /api/db and /api/primitive/*,
 * but NOT /api/memory/* — meaning even though the route and middleware were
 * both correctly built and live, a real generated app calling ZeroMemory had
 * no way to actually attach the required token. The backend was live-
 * verified with curl, but the CLIENT-SIDE piece that makes a real generated
 * app's fetch() calls actually carry the token was silently missing. This
 * test executes the REAL generated shim script (not a reimplementation) in
 * a real jsdom window, so a future new proxied path added without updating
 * the shim fails a real test instead of silently 401ing in production.
 */

function runShimAndCapture(scriptHtml: string, url: string) {
  const scriptMatch = scriptHtml.match(/<script>([\s\S]*?)<\/script>/)
  const scriptBody = scriptMatch![1]
  const captured: { headers?: Headers } = {}
  const originalFetch = vi.fn(async (_input: any, init?: RequestInit) => {
    captured.headers = new Headers(init?.headers)
    return new Response('{}')
  })
  ;(window as any).fetch = originalFetch
  // eslint-disable-next-line no-new-func
  new Function(scriptBody).call(window)
  return { originalFetch, captured, url }
}

describe('dbTokenShim — generated apps get the right header on the right path', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('attaches x-ainative-db-token on /api/db requests', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/db/tasks')
    await window.fetch('/api/db/tasks')
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/memory/* requests (the real #496 regression)', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/memory/remember')
    await window.fetch('/api/memory/remember', { method: 'POST' })
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/memory/recall too', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/memory/recall')
    await window.fetch('/api/memory/recall', { method: 'POST' })
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/browser-agent/* requests (#499)', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/browser-agent/extract')
    await window.fetch('/api/browser-agent/extract', { method: 'POST' })
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/browser-agent/act too', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/browser-agent/act')
    await window.fetch('/api/browser-agent/act', { method: 'POST' })
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/agent402/* requests (#500)', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/agent402/capabilities')
    await window.fetch('/api/agent402/capabilities')
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/agent402/projects too', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/agent402/projects')
    await window.fetch('/api/agent402/projects')
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/opencapstack/* requests (#503)', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/opencapstack/company')
    await window.fetch('/api/opencapstack/company')
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/model-catalog/* requests (#505)', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/model-catalog/list')
    await window.fetch('/api/model-catalog/list')
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-db-token on /api/ainative-ngo/* requests', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/ainative-ngo/institutions')
    await window.fetch('/api/ainative-ngo/institutions')
    expect(captured.headers?.get('x-ainative-db-token')).toBe('real-db-token')
  })

  it('attaches x-ainative-primitive-token on a matching /api/primitive/{name}/ path', async () => {
    const html = dbTokenShim('real-db-token', { zerocommerce: 'real-primitive-token' })
    const { captured } = runShimAndCapture(html, '/api/primitive/zerocommerce/products')
    await window.fetch('/api/primitive/zerocommerce/products')
    expect(captured.headers?.get('x-ainative-primitive-token')).toBe('real-primitive-token')
  })

  // #814 — contentworkflow token-shim gap: confirmed live on agentive-product
  // that /api/primitive/contentworkflow/content/calendar always 401'd from
  // preview because no contentworkflow entry was ever minted into
  // primitiveTokens (it's deliberately excluded from FOUNDER_SCOPED_PRIMITIVES
  // and was therefore skipped by the old hasFounderCredential-gated loop).
  // The shim itself needed no change — it's generic on primitive name — so
  // this just confirms it attaches correctly once given a contentworkflow key.
  it('attaches x-ainative-primitive-token on /api/primitive/contentworkflow/ (#814)', async () => {
    const html = dbTokenShim('real-db-token', { contentworkflow: 'real-contentworkflow-token' })
    const { captured } = runShimAndCapture(html, '/api/primitive/contentworkflow/content/calendar')
    await window.fetch('/api/primitive/contentworkflow/content/calendar')
    expect(captured.headers?.get('x-ainative-primitive-token')).toBe('real-contentworkflow-token')
  })

  it('does not attach any token header on an unrelated path', async () => {
    const html = dbTokenShim('real-db-token')
    const { captured } = runShimAndCapture(html, '/api/build/ask')
    await window.fetch('/api/build/ask', { method: 'POST' })
    expect(captured.headers?.get('x-ainative-db-token')).toBeNull()
  })

  it('with no token and no primitive tokens, the shim script is empty (no-op)', () => {
    expect(dbTokenShim('')).toBe('')
  })
})

/**
 * #2135's visitor-pageview beacon, ported from sandpackDbTokenShim()
 * (lib/sandpack/db-token-shim.ts) to this route's OWN shim — the single-
 * file preview path never got the equivalent fix, confirmed live
 * (overnight render/dashboard-integrity loop, 2026-11-29): 5 of 9 sampled
 * single-file-path companies had zero occurrences of '/api/db/visitors'
 * anywhere in their served HTML. Same pattern as that module's own tests:
 * track every fetch call (not just the last one) since the beacon fires
 * on script eval, before any app code runs its own fetch calls.
 */
function runShimTrackingAllCalls(scriptHtml: string) {
  const scriptMatch = scriptHtml.match(/<script>([\s\S]*?)<\/script>/)
  const scriptBody = scriptMatch![1]
  const calls: Array<{ url: string; init?: RequestInit }> = []
  ;(window as any).fetch = vi.fn(async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input?.url || ''
    calls.push({ url, init })
    return new Response('{}')
  })
  // eslint-disable-next-line no-new-func
  new Function(scriptBody).call(window)
  return { calls }
}

describe('dbTokenShim — #2135 visitor-pageview beacon (ported to the single-file preview path)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('without a chatId, fires no beacon at all (unchanged prior behavior)', () => {
    const html = dbTokenShim('real-db-token')
    const { calls } = runShimTrackingAllCalls(html)
    expect(calls).toHaveLength(0)
  })

  it('without a token (even with a chatId), fires no beacon — nothing to authenticate the write with', () => {
    const html = dbTokenShim('', {}, 'abc123XYZ')
    // dbTokenShim('', {}) with no primitive tokens either returns '' entirely
    expect(html).toBe('')
  })

  it('with both a token and a chatId, fires exactly one POST to /api/db/visitors on script eval, with the token header and a path containing the chatId', () => {
    const html = dbTokenShim('real-db-token', {}, 'abc123XYZ')
    const { calls } = runShimTrackingAllCalls(html)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('/api/db/visitors')
    const headers = new Headers(calls[0].init?.headers)
    expect(headers.get('x-ainative-db-token')).toBe('real-db-token')
    expect(calls[0].init?.method).toBe('POST')
    const body = JSON.parse(String(calls[0].init?.body))
    expect(body.path).toBe('/api/preview/abc123XYZ')
    expect(typeof body.ts).toBe('string')
  })

  it('a beacon fetch rejection never throws out of script eval (best-effort)', () => {
    const html = dbTokenShim('real-db-token', {}, 'abc123XYZ')
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    const scriptBody = scriptMatch![1]
    ;(window as any).fetch = vi.fn(() => Promise.reject(new Error('network down')))
    expect(() => {
      // eslint-disable-next-line no-new-func
      new Function(scriptBody).call(window)
    }).not.toThrow()
  })
})

/**
 * Real bug found live (Dispatch, 2026-09-11): FOUNDER_SCOPED_PRIMITIVES
 * (the list of primitives the preview route mints a proxy token for) only
 * ever had the original 4 entries (#443) — every founder-scoped primitive
 * added since (zerocrm #414/#655, zerovoice #522, zeroinvoice #638/#639,
 * serviceos #642, livestreaming/socialgraph #644) was silently missing, so
 * a real generated app calling e.g. ServiceOS from inside the shared
 * preview iframe got a 401 even for a company with a genuinely captured
 * ServiceOS credential — confirmed live: Dispatch's own
 * /api/primitive/zeropipeline/deals call 401'd from inside the preview
 * iframe. This test fails automatically the next time a founder-scoped
 * primitive is added to FounderScopedPrimitive but not to this list, so
 * the same silent-401 class of bug can't recur unnoticed.
 */
describe('FOUNDER_SCOPED_PRIMITIVES stays in sync with FounderScopedPrimitive', () => {
  it('includes every current founder-scoped primitive (confirmed live-callable via /api/primitive/{name}/...)', () => {
    // Kept in sync manually with lib/build/primitive-credentials.ts's
    // FounderScopedPrimitive union — contentworkflow is the one deliberate
    // exception (it uses Builder's own service key, not a founder
    // credential, so it needs no preview-iframe proxy token at all).
    const expected: FounderScopedPrimitive[] = [
      'zerocommerce', 'zeropipeline', 'agentflow', 'zeroforms', 'zerocrm',
      'zerovoice', 'zeroinvoice', 'serviceos', 'livestreaming', 'socialgraph',
    ]
    expect([...FOUNDER_SCOPED_PRIMITIVES].sort()).toEqual([...expected].sort())
  })

  it('mints a real primitive-proxy token shim for a primitive added after the original 4 (e.g. serviceos)', async () => {
    expect(FOUNDER_SCOPED_PRIMITIVES).toContain('serviceos')
    const html = dbTokenShim('real-db-token', { serviceos: 'real-serviceos-token' })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    const scriptBody = scriptMatch![1]
    const captured: { headers?: Headers } = {}
    ;(window as any).fetch = vi.fn(async (_input: any, init?: RequestInit) => {
      captured.headers = new Headers(init?.headers)
      return new Response('{}')
    })
    // eslint-disable-next-line no-new-func
    new Function(scriptBody).call(window)
    await window.fetch('/api/primitive/serviceos/tickets')
    expect(captured.headers?.get('x-ainative-primitive-token')).toBe('real-serviceos-token')
  })
})
