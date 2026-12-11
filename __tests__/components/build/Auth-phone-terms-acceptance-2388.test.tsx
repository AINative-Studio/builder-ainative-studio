// @vitest-environment jsdom
/**
 * Terms-acceptance consent on the PHONE-PRIMARY signup/login form. Refs #2388
 * (follow-up to #2368), AINative-Studio/core#11496.
 *
 * WHY THIS EXISTS
 * ----------------
 * #2368 gated the main email/password signup form (Auth-terms-acceptance-
 * 2368.test.tsx) but explicitly left the phone-primary form ungated — it
 * rendered with no terms copy at all and register-phone was never sent
 * accept_terms/terms_version. That gap matters even though the phone form's
 * checkbox lives next to login copy too: submitPrimaryPhoneCode tries
 * login-phone FIRST and only falls back to register-phone on a core
 * NO_SUCH_PHONE_ACCOUNT response (proven by the pre-existing
 * Auth-phone-form.test.tsx 'falls back from login to register...' test,
 * which runs with mode="login"). So a brand-new account can be created
 * through this form from the LOGIN screen, not just the signup screen —
 * gating the checkbox on mode==='signup' (as the email form does) would
 * leave that exact path still ungated. This file pins:
 *
 *   1. a required, unchecked, labelled checkbox inside the phone form,
 *      present in BOTH login and signup mode
 *   2. "Send code" is blocked until it is checked
 *   3. the eventual register-phone request (reached via the login->register
 *      fallback) carries accept_terms:true and the SERVER-published version
 *      — never a hardcoded constant
 *   4. a login that resolves via login-phone (no registration) never needs
 *      to carry an acceptance at all
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, type Mock } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'

beforeAll(() => {
  ;(globalThis as any).React = React
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
})

const h = vi.hoisted(() => ({ dispatch: vi.fn(), signIn: vi.fn() }))

vi.mock('@/contexts/build-context', () => ({
  useBuild: () => ({
    state: { appSub: null, pendingBuild: null, track: 'app' },
    dispatch: h.dispatch,
  }),
}))
vi.mock('next-auth/react', () => ({ signIn: h.signIn }))
vi.mock('@/components/analytics/google-analytics', () => ({ trackEvent: vi.fn() }))
vi.mock('@/components/analytics/meta-pixel', () => ({ trackMeta: vi.fn() }))
vi.mock('@/lib/build/guest-migration', () => ({ migrateGuestWork: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/build/attribution', () => ({ getRefCode: () => null }))
vi.mock('@/lib/build/value-moment', () => ({ decideLimitAction: vi.fn() }))
vi.mock('@/components/turnstile-widget', () => ({ TurnstileWidget: () => null }))

import { Auth } from '@/components/build/screens/Auth'

/**
 * Deliberately NOT "3.0.0": this is what proves the form echoes back what
 * core published rather than a constant hardcoded in this repo (same
 * technique as Auth-terms-acceptance-2368.test.tsx).
 */
const SERVER_TERMS_VERSION = '9.9.9'

function mockCoreFetch(extra: (url: string, body: any) => any) {
  return vi.fn(async (url: any, init?: any) => {
    const u = String(url)
    if (u.includes('/terms/current')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ TOS: SERVER_TERMS_VERSION, PRIVACY: SERVER_TERMS_VERSION }),
      } as any
    }
    const body = init?.body ? JSON.parse(init.body) : null
    const result = extra(u, body)
    if (result) return result
    return { ok: true, status: 200, json: async () => ({ ok: true }) } as any
  })
}

describe('Auth phone form — terms acceptance (#2388, core#11496)', () => {
  let fetchMock: Mock

  beforeEach(() => {
    vi.clearAllMocks()
    h.signIn.mockReset().mockResolvedValue({ error: null })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function phoneBox() {
    return screen.getByTestId('auth-phone-accept-terms') as HTMLInputElement
  }

  function sendCodeButton() {
    return screen.getByTestId('phone-send-code') as HTMLButtonElement
  }

  it('renders an unchecked terms checkbox inside the phone form on signup', () => {
    fetchMock = mockCoreFetch(() => null)
    vi.stubGlobal('fetch', fetchMock)
    render(<Auth mode="signup" />)
    const box = phoneBox()
    expect(box.type).toBe('checkbox')
    // Unchecked by default — same rationale as the email form's checkbox: a
    // pre-checked box makes the affirmative act a fiction.
    expect(box.checked).toBe(false)
    expect(box.required).toBe(true)
  })

  it('also renders the checkbox in login mode, because this form can still register', () => {
    fetchMock = mockCoreFetch(() => null)
    vi.stubGlobal('fetch', fetchMock)
    render(<Auth mode="login" />)
    // Unlike the email form's checkbox (signup-only), this one is NOT
    // mode-gated: submitPrimaryPhoneCode's login->register fallback can
    // create an account while this screen is in 'login' mode.
    expect(screen.getByTestId('auth-phone-accept-terms')).toBeTruthy()
  })

  it('lives inside the phone form, scoped the same way the escape-hatch tests scope their assertions', () => {
    fetchMock = mockCoreFetch(() => null)
    vi.stubGlobal('fetch', fetchMock)
    render(<Auth mode="signup" />)
    const phoneForm = screen.getByTestId('auth-phone-form')
    expect(phoneForm.contains(phoneBox())).toBe(true)
  })

  it('keeps "Send code" disabled until the box is checked', () => {
    fetchMock = mockCoreFetch(() => null)
    vi.stubGlobal('fetch', fetchMock)
    render(<Auth mode="signup" />)
    fireEvent.change(screen.getByPlaceholderText('(512) 555-1234'), { target: { value: '5125551234' } })
    expect(sendCodeButton().disabled).toBe(true)
    fireEvent.click(phoneBox())
    expect(sendCodeButton().disabled).toBe(false)
  })

  it('re-disables "Send code" when the box is unchecked again', () => {
    fetchMock = mockCoreFetch(() => null)
    vi.stubGlobal('fetch', fetchMock)
    render(<Auth mode="signup" />)
    fireEvent.click(phoneBox())
    expect(sendCodeButton().disabled).toBe(false)
    fireEvent.click(phoneBox())
    expect(sendCodeButton().disabled).toBe(true)
  })

  it('does not call register-phone or login-phone while consent is missing', async () => {
    fetchMock = mockCoreFetch(() => null)
    vi.stubGlobal('fetch', fetchMock)
    render(<Auth mode="signup" />)
    fireEvent.change(screen.getByPlaceholderText('(512) 555-1234'), { target: { value: '5125551234' } })
    fireEvent.click(sendCodeButton())
    await act(async () => { await Promise.resolve() })
    const urls = fetchMock.mock.calls.map((c: any[]) => String(c[0]))
    expect(urls.some((u: string) => u.includes('register-phone'))).toBe(false)
    expect(urls.some((u: string) => u.includes('login-phone'))).toBe(false)
  })

  it(
    'sends accept_terms and the SERVER-published terms_version on the ' +
    'login->register fallback, reached from LOGIN mode',
    async () => {
      let registerBody: any = null
      fetchMock = mockCoreFetch((url, body) => {
        if (url.includes('register-phone') && body?.action === 'send-otp') {
          return { ok: true, status: 200, json: async () => ({ ok: true }) } as any
        }
        if (url.includes('login-phone')) {
          return { ok: true, status: 200, json: async () => ({ ok: false, errorCode: 'NO_SUCH_PHONE_ACCOUNT' }) } as any
        }
        if (url.includes('register-phone')) {
          registerBody = body
          return {
            ok: true, status: 200,
            json: async () => ({ ok: true, accessToken: 'tok', refreshToken: 'ref', expiresIn: 3600 }),
          } as any
        }
        return null
      })
      vi.stubGlobal('fetch', fetchMock)
      render(<Auth mode="login" />)
      // The version is fetched from core on mount and lands in state
      // asynchronously — flush before interacting, same as the email-form test.
      await act(async () => { await Promise.resolve() })
      fireEvent.change(screen.getByPlaceholderText('(512) 555-1234'), { target: { value: '5125551234' } })
      fireEvent.click(phoneBox())
      await act(async () => { fireEvent.click(sendCodeButton()) })
      await screen.findByTestId('phone-submit-code')
      fireEvent.change(screen.getByPlaceholderText('123456'), { target: { value: '000000' } })
      await act(async () => { fireEvent.click(screen.getByTestId('phone-submit-code')) })

      await vi.waitFor(() => expect(registerBody).not.toBeNull())
      expect(registerBody.accept_terms).toBe(true)
      // A hardcoded '3.0.0' in the component fails here — that is the point.
      expect(registerBody.terms_version).toBe(SERVER_TERMS_VERSION)
    },
  )

  it('never sends an acceptance on a plain login-phone success (no registration happened)', async () => {
    // Explicit mock for this one case: login-phone succeeds outright, so
    // register-phone's account-creation branch is never reached.
    fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url)
      if (u.includes('/terms/current')) {
        return { ok: true, status: 200, json: async () => ({ TOS: SERVER_TERMS_VERSION }) } as any
      }
      if (u.includes('login-phone')) {
        return {
          ok: true, status: 200,
          json: async () => ({ ok: true, accessToken: 'tok', refreshToken: 'ref', expiresIn: 3600 }),
        } as any
      }
      if (u.includes('register-phone')) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) } as any
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as any
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<Auth mode="login" />)
    await act(async () => { await Promise.resolve() })
    fireEvent.change(screen.getByPlaceholderText('(512) 555-1234'), { target: { value: '5125551234' } })
    fireEvent.click(phoneBox())
    await act(async () => { fireEvent.click(sendCodeButton()) })
    await screen.findByTestId('phone-submit-code')
    fireEvent.change(screen.getByPlaceholderText('123456'), { target: { value: '000000' } })
    await act(async () => { fireEvent.click(screen.getByTestId('phone-submit-code')) })

    await vi.waitFor(() => expect(h.signIn).toHaveBeenCalled())
    const registerCalls = fetchMock.mock.calls.filter((c: any[]) => String(c[0]).includes('register-phone'))
    // register-phone's send-otp action is still called to deliver the code —
    // that is not a registration. The point is no SECOND register-phone call
    // (the actual account-creation one) ever fires once login-phone succeeds.
    expect(registerCalls.length).toBeLessThanOrEqual(1)
  })

  it('fetches /terms/current on mount in login mode too (needed before the fallback can fire)', async () => {
    fetchMock = mockCoreFetch(() => null)
    vi.stubGlobal('fetch', fetchMock)
    render(<Auth mode="login" />)
    await vi.waitFor(() => {
      const urls = fetchMock.mock.calls.map((c: any[]) => String(c[0]))
      expect(urls.some((u: string) => u.includes('/terms/current'))).toBe(true)
    })
  })
})
