// @vitest-environment node
/**
 * lib/build/terms unit tests. Refs #2368, AINative-Studio/core#11496.
 *
 * `termsFieldsForCore` is the single chokepoint both server register routes use
 * to decide what reaches core, so its "never fabricate an acceptance" rule is
 * worth pinning directly rather than only through the routes.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  fetchCurrentTermsVersion,
  fetchCurrentTermsVersions,
  termsFieldsForCore,
} from '@/lib/build/terms'

function mockFetchJson(body: unknown, ok = true, status = 200) {
  const f = vi.fn(async () => ({ ok, status, json: async () => body }) as any)
  vi.stubGlobal('fetch', f)
  return f
}

describe('termsFieldsForCore (#2368, core#11496)', () => {
  it('returns the pair when accept_terms is literally true with a version', () => {
    expect(termsFieldsForCore({ accept_terms: true, terms_version: '3.0.0' })).toEqual({
      accept_terms: true,
      terms_version: '3.0.0',
    })
  })

  it('returns {} when there is no acceptance at all', () => {
    expect(termsFieldsForCore({ email: 'a@b.com' })).toEqual({})
  })

  it('returns {} for a truthy-but-not-true accept_terms', () => {
    // core must never be told someone accepted because a client sent "yes"/1.
    expect(termsFieldsForCore({ accept_terms: 'yes', terms_version: '3.0.0' })).toEqual({})
    expect(termsFieldsForCore({ accept_terms: 1, terms_version: '3.0.0' })).toEqual({})
  })

  it('returns {} when accept_terms is explicitly false', () => {
    expect(termsFieldsForCore({ accept_terms: false, terms_version: '3.0.0' })).toEqual({})
  })

  it('returns {} when the version is missing or empty', () => {
    // An acceptance with no version is meaningless to core's validator.
    expect(termsFieldsForCore({ accept_terms: true })).toEqual({})
    expect(termsFieldsForCore({ accept_terms: true, terms_version: '' })).toEqual({})
    expect(termsFieldsForCore({ accept_terms: true, terms_version: 3 })).toEqual({})
  })

  it('tolerates null/undefined bodies without throwing', () => {
    expect(termsFieldsForCore(null)).toEqual({})
    expect(termsFieldsForCore(undefined)).toEqual({})
  })
})

describe('fetchCurrentTermsVersions (#2368, core#11496)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns the published map', async () => {
    mockFetchJson({ TOS: '3.0.0', PRIVACY: '3.0.0' })
    await expect(fetchCurrentTermsVersions()).resolves.toEqual({
      TOS: '3.0.0',
      PRIVACY: '3.0.0',
    })
  })

  it('requests core\'s public endpoint with no-store', async () => {
    const f = mockFetchJson({ TOS: '3.0.0' })
    await fetchCurrentTermsVersions()
    const [url, init] = f.mock.calls[0] as any[]
    expect(String(url)).toContain('/api/v1/public/terms/current')
    expect(init).toMatchObject({ cache: 'no-store' })
  })

  it('returns null on a non-2xx EVEN IF the body looks valid', async () => {
    // A gateway error page can still carry parseable JSON. Handing the caller a
    // version core never published would make core reject every signup with
    // TERMS_VERSION_STALE, so only the status may distinguish these cases.
    mockFetchJson({ TOS: '1.0.0', PRIVACY: '1.0.0' }, false, 503)
    await expect(fetchCurrentTermsVersions()).resolves.toBeNull()
  })

  it('returns null when the network throws rather than propagating', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    // Fail-soft: core's TERMS_REQUIRED_AT_SIGNUP is still false, so a blip must
    // leave signup working (merely unrecorded), not dead-end the funnel.
    await expect(fetchCurrentTermsVersions()).resolves.toBeNull()
  })

  it('returns null for a body with no usable version strings', async () => {
    mockFetchJson({ TOS: '', PRIVACY: null })
    await expect(fetchCurrentTermsVersions()).resolves.toBeNull()
  })

  it('returns null for a non-object body', async () => {
    mockFetchJson('nope')
    await expect(fetchCurrentTermsVersions()).resolves.toBeNull()
  })
})

describe('fetchCurrentTermsVersion (#2368, core#11496)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('prefers TOS so the sent value does not depend on key order', async () => {
    mockFetchJson({ PRIVACY: '2.0.0', TOS: '3.0.0' })
    await expect(fetchCurrentTermsVersion()).resolves.toBe('3.0.0')
  })

  it('falls back to the first published version if TOS is renamed', async () => {
    mockFetchJson({ PRIVACY: '4.1.0' })
    await expect(fetchCurrentTermsVersion()).resolves.toBe('4.1.0')
  })

  it('returns null when the versions could not be fetched', async () => {
    mockFetchJson({ TOS: '3.0.0' }, false, 404)
    await expect(fetchCurrentTermsVersion()).resolves.toBeNull()
  })
})
