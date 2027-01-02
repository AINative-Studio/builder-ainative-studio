/**
 * ZeroDB allows a caller 60 requests a minute unless its User-Agent says it is
 * a program, then 300. All of Builder shares one key, so at 60 about 110,000
 * requests a week were refused and pages came back empty (#2802).
 *
 * instrumentation.ts installs this around the server's fetch, so every ZeroDB
 * call says so without each of its many callers having to.
 */
export const ZERODB_USER_AGENT = 'AINative Builder zerodb client'

const INSTALLED = Symbol.for('builder.zerodb-user-agent')

function isZeroDbRequest(url: string): boolean {
  try {
    const { hostname, pathname } = new URL(url)
    return hostname === 'api.ainative.studio' && /\/(database|zerodb)(\/|$)/.test(pathname)
  } catch {
    return false // a relative address
  }
}

export function installZeroDbUserAgent(target: { fetch: typeof fetch } = globalThis): void {
  const inner = target.fetch as typeof fetch & { [INSTALLED]?: true }
  if (inner[INSTALLED]) return

  const wrapped = ((input: RequestInfo | URL, init?: RequestInit) => {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request
    if (!isZeroDbRequest(isRequest ? input.url : String(input))) return inner(input, init)
    const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined))
    if (!headers.has('user-agent')) headers.set('user-agent', ZERODB_USER_AGENT)
    return inner(input, { ...init, headers })
  }) as typeof inner

  // Next.js keeps its own marks on fetch and looks for them later
  target.fetch = Object.assign(wrapped, inner, { [INSTALLED]: true as const })
}
