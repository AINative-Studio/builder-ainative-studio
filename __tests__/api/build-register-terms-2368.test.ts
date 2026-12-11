// @vitest-environment node
/**
 * The /api/build/register and /api/build/register-phone server routes must
 * FORWARD terms acceptance to core. Refs #2368, AINative-Studio/core#11496.
 *
 * WHY THIS EXISTS
 * ---------------
 * Builder's signup goes through its own Next route, which rebuilds the body it
 * sends to core field by field rather than spreading the client's. So a
 * checkbox on the screen is not enough on its own: if these routes drop
 * accept_terms/terms_version, the signup still succeeds and nothing visibly
 * breaks — it is simply never recorded, which is precisely the silent gap
 * core#11496 was filed to close. This file makes that regression loud.
 *
 * Also guards the ordering concern that already bit the Turnstile gate: the
 * action sub-handlers (resend, login-check, OTP) must NOT be gated on terms.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({
  turnstileEnabled: vi.fn(() => false),
  verifyTurnstileToken: vi.fn(async () => ({ success: true })),
}))

// These modules are imported at route load, so they must be mocked with their
// REAL export names — a missing export makes vitest throw before the route body
// ever runs, which would make these tests pass/fail for the wrong reason.
vi.mock('@/lib/build/conversions', () => ({
  reportConversion: vi.fn(async () => true),
  gclidFromRequest: () => undefined,
}))
vi.mock('@/lib/build/meta-capi', () => ({
  reportMetaConversion: vi.fn(async () => true),
  fbcFromRequest: () => undefined,
  fbpFromRequest: () => undefined,
  metaCapiEnabled: () => false,
}))
vi.mock('@/lib/build/otp', () => ({
  sendOtp: vi.fn(async () => ({ ok: true })),
  sendOtpEmail: vi.fn(async () => ({ ok: true })),
  verifyOtp: vi.fn(async () => ({ ok: true })),
  toE164: (p: string) => (p.startsWith('+') ? p : `+1${p.replace(/\D/g, '')}`),
  checkOtpRateLimit: vi.fn(async () => ({ allowed: true })),
}))
vi.mock('@/lib/build/founder-phones', () => ({
  recordFounderPhone: vi.fn(async () => undefined),
  markFounderPhoneVerified: vi.fn(async () => undefined),
}))
vi.mock('@/lib/build/anon-drafts', () => ({
  loadAnonDraft: vi.fn(async () => null),
  deleteAnonDraft: vi.fn(async () => undefined),
}))
vi.mock('@/lib/turnstile', () => ({
  turnstileEnabled: h.turnstileEnabled,
  verifyTurnstileToken: h.verifyTurnstileToken,
}))

function req(body: unknown, cookie = '', ip = '1.2.3.4') {
  return {
    json: async () => body,
    headers: {
      get: (k: string) => {
        const key = k.toLowerCase()
        if (key === 'cookie') return cookie
        if (key === 'x-forwarded-for') return ip
        return null
      },
    },
  } as any
}

/** A successful core register response. */
function coreOk() {
  return { ok: true, status: 201, json: async () => ({ email_verification_required: true }) } as any
}

describe('/api/build/register forwards terms acceptance (#2368, core#11496)', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    h.turnstileEnabled.mockReturnValue(false)
    fetchMock = vi.fn(async () => coreOk())
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** The body this route actually sent to core. */
  function sentToCore() {
    const call = fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes('/api/v1/auth/register'))
    return call ? JSON.parse((call as any[])[1].body) : undefined
  }

  it('forwards accept_terms and terms_version through to core', async () => {
    const { POST } = await import('@/app/api/build/register/route')
    await POST(
      req({
        email: 'dana@example.com',
        password: 'Terms11496x',
        accept_terms: true,
        terms_version: '3.0.0',
      }),
    )
    const body = sentToCore()
    expect(body).toBeDefined()
    expect(body.accept_terms).toBe(true)
    expect(body.terms_version).toBe('3.0.0')
    // The pre-existing contract must be intact alongside the new fields.
    expect(body.signup_source).toBe('builder')
  })

  it('omits both fields when the client sent no acceptance', async () => {
    const { POST } = await import('@/app/api/build/register/route')
    await POST(req({ email: 'dana@example.com', password: 'Terms11496x' }))
    const body = sentToCore()
    // Never fabricated: core must not be told someone accepted when they did not.
    expect('accept_terms' in body).toBe(false)
    expect('terms_version' in body).toBe(false)
  })

  it('omits both fields when accept_terms is not literally true', async () => {
    const { POST } = await import('@/app/api/build/register/route')
    await POST(
      req({
        email: 'dana@example.com',
        password: 'Terms11496x',
        accept_terms: 'yes',
        terms_version: '3.0.0',
      }),
    )
    const body = sentToCore()
    expect('accept_terms' in body).toBe(false)
  })

  it('does not gate the non-register actions (resend) on terms', async () => {
    // Same ordering hazard the Turnstile gate had: these sub-handlers run
    // before the register path and must not acquire a consent requirement.
    const { POST } = await import('@/app/api/build/register/route')
    const res = await POST(req({ action: 'resend', email: 'dana@example.com' }))
    const data = await res.json()
    expect(data.error).not.toBe('terms_not_accepted')
  })
})

describe('/api/build/register-phone forwards terms acceptance (#2368, core#11496)', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    h.turnstileEnabled.mockReturnValue(false)
    fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'tok', refresh_token: 'ref', expires_in: 3600 }),
    }) as any)
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function sentToCore() {
    const call = fetchMock.mock.calls.find((c: any[]) =>
      String(c[0]).includes('/api/v1/auth/register-phone'),
    )
    return call ? JSON.parse((call as any[])[1].body) : undefined
  }

  it('forwards accept_terms and terms_version through to core', async () => {
    const { POST } = await import('@/app/api/build/register-phone/route')
    await POST(
      req({
        phone: '+15125551234',
        otp_code: '123456',
        accept_terms: true,
        terms_version: '3.0.0',
      }),
    )
    const body = sentToCore()
    expect(body).toBeDefined()
    expect(body.accept_terms).toBe(true)
    expect(body.terms_version).toBe('3.0.0')
    expect(body.signup_source).toBe('builder')
  })

  it('omits both fields when the client sent no acceptance', async () => {
    const { POST } = await import('@/app/api/build/register-phone/route')
    await POST(req({ phone: '+15125551234', otp_code: '123456' }))
    const body = sentToCore()
    expect('accept_terms' in body).toBe(false)
    expect('terms_version' in body).toBe(false)
  })
})
