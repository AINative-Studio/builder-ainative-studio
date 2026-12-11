// @vitest-environment jsdom
/**
 * Terms-acceptance consent at signup. Refs #2368, AINative-Studio/core#11496.
 *
 * WHY THIS EXISTS
 * ---------------
 * Builder's signup screen had NO terms copy at all — not even the passive "you
 * agree" line the other properties had — and its register routes forwarded no
 * acceptance to core. core#11496 found the consequence across every property:
 * we take many signups a day with no server-side proof that any user accepted
 * the ToS or Privacy Policy, nor which version.
 *
 * The backend half (core PR #11518) now accepts `accept_terms` + `terms_version`
 * on /register and /register-phone and writes one `terms_acceptances` row per
 * document keyed to the new user. This file pins the frontend contract:
 *
 *   1. a required, unchecked, labelled checkbox on the SIGNUP screen only
 *   2. submit blocked until it is checked
 *   3. the register request carries accept_terms:true and the version core
 *      currently publishes (never a constant in this repo)
 *   4. login and the other modes are untouched
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act, within } from '@testing-library/react'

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
 * Deliberately NOT "3.0.0": this is what proves the screen echoes back what
 * core published rather than a constant hardcoded in this repo.
 */
const SERVER_TERMS_VERSION = '9.9.9'

describe('Auth — terms acceptance at signup (#2368, core#11496)', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    fetchMock = vi.fn(async (url: any) => {
      const u = String(url)
      if (u.includes('/terms/current')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ TOS: SERVER_TERMS_VERSION, PRIVACY: SERVER_TERMS_VERSION }),
        } as any
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, email: 'dana@example.com' }) } as any
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function fillSignupFields() {
    fireEvent.change(screen.getByTestId('auth-email'), {
      target: { value: 'dana@example.com' },
    })
    fireEvent.change(screen.getByTestId('auth-password'), {
      target: { value: 'Terms11496x' },
    })
  }

  function termsBox() {
    return screen.getByTestId('auth-accept-terms') as HTMLInputElement
  }

  function submitButton() {
    return screen.getByTestId('auth-submit') as HTMLButtonElement
  }

  function registerCall() {
    return fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes('/api/build/register'))
  }

  it('renders an unchecked terms checkbox on the signup screen', () => {
    render(<Auth mode="signup" />)
    const box = termsBox()
    expect(box).toBeTruthy()
    expect(box.type).toBe('checkbox')
    // Unchecked by default: a pre-checked box makes the affirmative act a
    // fiction, which is the defect core#11496 set out to fix.
    expect(box.checked).toBe(false)
  })

  it('associates a label with the checkbox for keyboard and screen-reader users', () => {
    render(<Auth mode="signup" />)
    // Scoped to this checkbox's own enclosing <label>: #2388 added a second,
    // visually/textually identical "I agree to the..." checkbox+label inside
    // the phone-primary form on the same screen, so an unscoped
    // getByLabelText across the whole document is now ambiguous by design —
    // both controls are real and independently required.
    const label = termsBox().closest('label') as HTMLElement
    expect(within(label).getByLabelText(/i agree to the/i)).toBe(termsBox())
    expect(termsBox().required).toBe(true)
  })

  it('links to the Terms of Service and the Privacy Policy', () => {
    render(<Auth mode="signup" />)
    // Scoped to this checkbox's enclosing <label>, for the same reason as
    // above — #2388's phone form carries its own identical pair of links.
    const label = termsBox().closest('label') as HTMLElement
    const tos = within(label).getByRole('link', { name: /terms of service/i }) as HTMLAnchorElement
    const privacy = within(label).getByRole('link', { name: /privacy policy/i }) as HTMLAnchorElement
    expect(tos.getAttribute('href')).toBe('/terms')
    expect(privacy.getAttribute('href')).toBe('/privacy')
  })

  it('does NOT render the checkbox on the login screen', () => {
    render(<Auth mode="login" />)
    // core#11496 item 12: this is a signup gate, not a sign-in blocker.
    expect(screen.queryByTestId('auth-accept-terms')).toBeNull()
  })

  it('keeps submit disabled until the box is checked', () => {
    render(<Auth mode="signup" />)
    fillSignupFields()
    expect(submitButton().disabled).toBe(true)
    fireEvent.click(termsBox())
    expect(submitButton().disabled).toBe(false)
  })

  it('re-disables submit when the box is unchecked again', () => {
    render(<Auth mode="signup" />)
    fillSignupFields()
    fireEvent.click(termsBox())
    expect(submitButton().disabled).toBe(false)
    fireEvent.click(termsBox())
    expect(submitButton().disabled).toBe(true)
  })

  it('does not call register while consent is missing', async () => {
    render(<Auth mode="signup" />)
    fillSignupFields()
    fireEvent.click(submitButton())
    await vi.waitFor(() => {
      expect(registerCall()).toBeUndefined()
    })
  })

  it('sends accept_terms and the SERVER-published terms_version to the register route', async () => {
    render(<Auth mode="signup" />)
    // The version is fetched from core on mount and lands in React state
    // asynchronously. Flush that before submitting — otherwise this would
    // assert against the fail-soft path (no acceptance sent) and prove nothing
    // about the happy path.
    await act(async () => { await Promise.resolve() })
    fillSignupFields()
    fireEvent.click(termsBox())
    await act(async () => { fireEvent.click(submitButton()) })

    await vi.waitFor(() => {
      expect(registerCall()).toBeDefined()
    })
    const body = JSON.parse((registerCall() as any[])[1].body)
    expect(body.accept_terms).toBe(true)
    // A hardcoded '3.0.0' in the component fails here — that is the point.
    expect(body.terms_version).toBe(SERVER_TERMS_VERSION)
  })

  it('fetches the current versions from core rather than hardcoding them', async () => {
    render(<Auth mode="signup" />)
    await vi.waitFor(() => {
      const urls = fetchMock.mock.calls.map((c: any[]) => String(c[0]))
      expect(urls.some((u: string) => u.includes('/terms/current'))).toBe(true)
    })
  })

  it('keeps the login screen fully functional (no consent gate on sign-in)', () => {
    render(<Auth mode="login" />)
    fireEvent.change(screen.getByTestId('auth-email'), { target: { value: 'dana@example.com' } })
    fireEvent.change(screen.getByTestId('auth-password'), { target: { value: 'Terms11496x' } })
    // Existing users are never blocked here.
    expect(submitButton().disabled).toBe(false)
  })
})
