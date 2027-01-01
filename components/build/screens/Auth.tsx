'use client'

/** Auth screens (#227) — two-column, alert-red brand panel + form. 04-SCREENS Auth. */

import { useEffect, useState } from 'react'
import { signIn } from 'next-auth/react'
import { useBuild } from '@/contexts/build-context'
import type { Screen } from '@/lib/build/state'
import { trackEvent } from '@/components/analytics/google-analytics'
import { META_PIXEL_CONFIGURED, trackMeta } from '@/components/analytics/meta-pixel'
import { migrateGuestWork } from '@/lib/build/guest-migration'
import { getRefCode } from '@/lib/build/attribution'
import { decideLimitAction } from '@/lib/build/value-moment'
import { toE164 } from '@/lib/build/phone'
import { TurnstileWidget } from '@/components/turnstile-widget'
import { getOrCreateAnonDraftToken } from '@/lib/build/anon-draft-token'
import { fetchCurrentTermsVersion } from '@/lib/build/terms'

export function BrandPanel() {
  return (
    // #940-follow-up (accessibility audit, 2026-10-05): this tagline is
    // decorative/supplementary brand copy, not a document-outline heading —
    // it rendered as a real <h2> that preceded the screen's actual <h1>
    // ("Welcome back"/"Create account" below), a WCAG 1.3.1/2.4.6 heading-
    // order violation for screen-reader users navigating by heading. Visual
    // styling (m-artifact m-auth-statement) is unchanged; only the element
    // itself changed, since nothing here introduces a real page section.
    <aside className="m-auth-brand">
      <span className="m-eyebrow" style={{ color: '#fff' }}>AINATIVE BUILDER</span>
      <p className="m-artifact m-auth-statement">Describe your idea.</p>
      <p className="m-auth-subhead">Cody builds the website, the plan, and your first customers.</p>
      <span className="m-mono m-auth-domain">builder.ainative.studio</span>
    </aside>
  )
}

/**
 * #651 — persistent exit from the auth flow. Before this, login/signup/forgot
 * had no path back to the landing page short of the browser back button or
 * retyping the URL. The logo and the explicit back control both go straight
 * to 'landing' — a plain GOTO_SCREEN dispatch, never a signIn/register call,
 * so no session is ever created by clicking either.
 */
function AuthHeader({ go }: { go: (s: Screen) => void }) {
  return (
    <div className="m-auth-header m-mono" data-testid="auth-header">
      <button className="m-auth-logo" data-testid="auth-logo-home" onClick={() => go('landing')}>
        BUILDER
      </button>
      <button className="m-back" data-testid="auth-back-home" onClick={() => go('landing')}>
        ← Back to site
      </button>
    </div>
  )
}

export function Auth({ mode }: { mode: Extract<Screen, 'login' | 'signup' | 'forgot' | 'reset'> }) {
  const { state, dispatch } = useBuild()
  const go = (s: Screen) => dispatch({ type: 'GOTO_SCREEN', screen: s })
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // #74 — when the account exists but email isn't verified, we switch the form
  // into a "check your email" state with a resend action instead of silently
  // dead-ending the founder. `verifyEmail` holds the address the resend targets.
  const [verifyEmail, setVerifyEmail] = useState<string | null>(null)
  const [resendNote, setResendNote] = useState<string | null>(null)
  // #734 — phone capture + OTP verification, signup only. Mirrors the
  // verifyEmail/resendNote/resendVerification shape above exactly:
  // `phone` is the raw input; `verifyPhone` (set once an OTP has been sent)
  // holds the E.164-normalized number the code was sent to and gates final
  // signup submission until `phoneVerified` becomes true; `otpNote` mirrors
  // `resendNote`'s inline status-message role.
  const [phone, setPhone] = useState('')
  const [verifyPhone, setVerifyPhone] = useState<string | null>(null)
  const [phoneVerified, setPhoneVerified] = useState(false)
  const [otpCode, setOtpCode] = useState('')
  const [otpNote, setOtpNote] = useState<string | null>(null)
  // #950 — a sendOtp {ok:true} only means Twilio ACCEPTED the send; real
  // carrier delivery is async and untracked (see lib/build/otp.ts), so a
  // real SMS can silently fail delivery after we've already told the
  // founder "Code sent." Without this, they were stuck on the code-entry
  // screen forever with no way out. `otpFallbackDue` flips true once a
  // visible wait has passed with no verification yet, surfacing Resend +
  // Skip. Cleared whenever a fresh code is sent or the phone verifies.
  const [otpFallbackDue, setOtpFallbackDue] = useState(false)
  // #933 — Turnstile token, signup only. Mirrors server-side gating in
  // app/api/build/register/route.ts: submit() blocks until a real token is
  // present, same as phoneVerified above.
  const [turnstileToken, setTurnstileToken] = useState('')
  const turnstileRequired = Boolean(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY)
  // Refs #2368, core#11496: affirmative Terms/Privacy acceptance, signup only.
  // Unchecked by default — a pre-checked box makes the affirmative act a
  // fiction, which is the defect core#11496 was filed to fix. The VERSION comes
  // from core (GET /api/v1/public/terms/current), never a constant here: core
  // rejects a stale terms_version with TERMS_VERSION_STALE, so a hardcoded
  // string would break every signup the day legal publishes a new version while
  // meanwhile recording consent to a document nobody was shown.
  const [acceptedTerms, setAcceptedTerms] = useState(false)
  const [termsVersion, setTermsVersion] = useState<string | null>(null)
  // #944 Part 2 — mobile-first phone-primary login/signup. Fully separate
  // from the phone/verifyPhone/phoneVerified state above (#734's optional
  // verification add-on on the email/password path) — this is a parallel,
  // independent identity path with its own state, per the design spec's
  // explicit non-goal of merging the two.
  const [showPhoneForm, setShowPhoneForm] = useState<'auto' | 'email' | 'phone'>('auto')
  const [primaryPhone, setPrimaryPhone] = useState('')
  const [primaryPhoneStep, setPrimaryPhoneStep] = useState<'enter' | 'code'>('enter')
  const [primaryOtpCode, setPrimaryOtpCode] = useState('')
  const [phoneFormBusy, setPhoneFormBusy] = useState(false)
  const [phoneFormError, setPhoneFormError] = useState<string | null>(null)
  // Refs #2388 (phone-primary gap), core#11496: the phone form's own consent
  // checkbox. NOT shared with `acceptedTerms` above — this form renders in
  // BOTH login and signup mode (submitPrimaryPhoneCode tries login first and
  // only falls back to register-phone on NO_SUCH_PHONE_ACCOUNT, so a brand
  // new account can be created from the "login" screen too). Gating this on
  // mode === 'signup' the way the email form does would leave that fallback
  // path — reachable from mode="login" — completely ungated, reproducing the
  // exact gap this PR exists to close. So it is required whenever the phone
  // form itself is visible, independent of `mode`.
  const [primaryAcceptedTerms, setPrimaryAcceptedTerms] = useState(false)
  // Review finding #2 (2026-10-06): register-phone's route is Turnstile-gated
  // (mirrors /api/build/register's gate), but nothing ever rendered a widget
  // on this path or sent its token, so every phone registration fail-closed
  // with 'verification_failed' whenever Turnstile is configured in prod.
  const [primaryTurnstileToken, setPrimaryTurnstileToken] = useState('')
  // #7698 — real password reset (this used to be a "coming soon" stub that
  // never called anything). `resetSent` switches the forgot screen into a
  // neutral "check your email" confirmation — core deliberately does not reveal
  // whether the account exists, so neither do we. `resetDone` confirms the final
  // token exchange succeeded and points the founder back at log in.
  const [resetSent, setResetSent] = useState(false)
  const [resetDone, setResetDone] = useState(false)
  // Token from the emailed link (…/reset-password?token=…), forwarded into the
  // SPA by app/reset-password/page.tsx. Read once on mount rather than at submit
  // time, because build-context keeps ?screen= in sync with the current screen
  // and can rewrite the URL out from under a later read.
  const [resetToken, setResetToken] = useState('')
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('token')
    if (t) setResetToken(t)
  }, [])

  // Refs #2368, #2388, core#11496: load the terms version core currently
  // publishes. Needed in BOTH 'signup' and 'login' mode: the email form's
  // checkbox only appears on signup, but the phone-primary form below renders
  // in login mode too and can still create a brand-new account there (see
  // primaryAcceptedTerms above), so termsVersion must already be loaded by
  // the time that fallback fires. Fails soft: on a network error termsVersion
  // stays null and no acceptance fields are sent, which is the pre-change
  // behaviour while core's TERMS_REQUIRED_AT_SIGNUP flag is still false. A
  // gateway blip must not take signup down.
  useEffect(() => {
    if (mode !== 'signup' && mode !== 'login') return
    let cancelled = false
    fetchCurrentTermsVersion().then((v) => {
      if (!cancelled) setTermsVersion(v)
    })
    return () => {
      cancelled = true
    }
  }, [mode])

  const copy = {
    login: { h: 'Welcome back', sub: 'Log in to your workspace.', cta: 'Log in' },
    signup: { h: 'Create your account', sub: 'Build free on a 24-hour trial — no card required.', cta: 'Create account' },
    forgot: { h: 'Reset your password', sub: "Enter your email and we'll send a reset link.", cta: 'Send reset link' },
    reset: { h: 'Set a new password', sub: 'Choose a strong password for your account.', cta: 'Update password' },
  }[mode]

  // After auth, resume whatever the founder was doing:
  // - If they hit the auth wall by submitting an idea (#dashboard-ux), a
  //   pendingBuild is stashed — fire the deferred START_BUILD now so generation
  //   begins on their newly-registered account and they land on the workspace
  //   watching Cody build (then the Live dashboard + clickable prototype).
  // - Otherwise return to the company's Live screen (or fork) as before.
  const afterAuth = async () => {
    if (state.pendingBuild) {
      const pb = state.pendingBuild
      // Freemium enforcement (#dashboard-ux): count this newly-registered founder's
      // first build; if somehow already at their limit, route to pricing. Fails OPEN.
      // Value-moment gate (#310/#311): a founder who has never seen a working
      // preview always proceeds to build — never a pay gate before first value.
      // idea/track let the server compute the composed primitives for the
      // ecosystem-runway bonus (#324 GR-15) — server-decided, never client-sent.
      let runwayNote = ''
      try {
        const res = await fetch('/api/build/credits', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug: pb.appSub, idea: pb.idea, track: state.track }),
        })
        if (
          res.status === 402 &&
          decideLimitAction({ limitReached: true, sawPreview: state.sawPreview }) === 'pricing'
        ) { go('pricing'); return }
        const d = await res.json().catch(() => null)
        if (typeof d?.ecosystem?.message === 'string') runwayNote = d.ecosystem.message
      } catch { /* fail open */ }
      dispatch({
        type: 'START_BUILD',
        idea: pb.idea, appSub: pb.appSub, companyName: pb.companyName,
        brandTagline: pb.brandTagline, brandColor: pb.brandColor,
      })
      // Surface the earned runway bonus in the workspace (#324 GR-15).
      dispatch({ type: 'SET_RUNWAY_NOTE', note: runwayNote })
      return
    }
    // Polsia-parity landing (founder direction 2026-08-27): a returning founder
    // logs in and lands on THEIR PROJECTS (My Builds dashboard) — the Fork/new-
    // build funnel is only for accounts with no builder projects yet. An active
    // in-browser build (appSub) still resumes on its Live screen first.
    if (state.appSub) { go('live'); return }
    try {
      const r = await fetch('/api/build/my-companies')
      const d = await r.json().catch(() => null)
      // Real bug found live (2026-09-13, core#7395): a real registry-read
      // failure (d?.ok === false, or a non-ok response) used to be treated
      // identically to "this account genuinely has no companies yet" —
      // routing a returning founder with real, existing companies straight
      // into the "Don't build from scratch" new-user funnel during an
      // infrastructure hiccup, tempting them into starting a duplicate
      // build. Land on My Companies instead, which now shows its own honest
      // "couldn't load right now" state (MyCompanies.tsx) rather than a
      // false empty list — never silently assume zero companies from a
      // failed read.
      if (!r.ok || d?.ok === false) { go('companies'); return }
      if (Array.isArray(d?.companies) && d.companies.length > 0) { go('companies'); return }
    } catch {
      // A thrown fetch is the same real-failure case — land on My
      // Companies so its own honest error state can render, not the
      // new-user funnel.
      go('companies')
      return
    }
    go('fork')
  }

  // #74 — enter the "verify your email" state: stop treating the user as logged
  // in and surface a resend action. Called after register signals
  // verificationRequired, or after a login is rejected with
  // AUTH_EMAIL_NOT_VERIFIED (a silent dead-end before this change).
  const enterVerifyState = (addr: string) => {
    setVerifyEmail(addr)
    setResendNote(null)
    setError(null)
    setBusy(false)
  }

  // #74 — resend the verification link via the builder register route
  // (action:'resend' → core POST /api/v1/auth/resend-verification). Core replies
  // with a neutral message whether or not an unverified account exists, so we
  // show the same reassuring confirmation regardless.
  const resendVerification = async () => {
    if (!verifyEmail) return
    setBusy(true); setResendNote(null); setError(null)
    try {
      const res = await fetch('/api/build/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resend', email: verifyEmail }),
      })
      const d = await res.json().catch(() => null)
      setResendNote(d?.ok ? 'Verification email sent — check your inbox.' : (d?.error || 'Could not resend — try again.'))
    } catch {
      setResendNote('Network error — try again.')
    } finally {
      setBusy(false)
    }
  }

  // #734 — send a phone OTP (signup only). Mirrors resendVerification's shape:
  // fetch, surface an inline note, never throw past the caller. On success,
  // enters the verify-phone state (verifyPhone set) which renders the code
  // input and gates final signup submission.
  const submitOtp = async () => {
    const normalized = toE164(phone)
    if (!normalized) { setError('Enter a valid phone number.'); return }
    setBusy(true); setError(null); setOtpNote(null); setOtpFallbackDue(false)
    try {
      const res = await fetch('/api/build/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'send-otp', phone: normalized }),
      })
      const d = await res.json().catch(() => null)
      if (d?.ok) {
        setVerifyPhone(normalized)
        setOtpNote('Code sent — enter it below.')
      } else if (d?.reason === 'not_configured') {
        // Honest infra gap (see lib/build/otp.ts) — phone verification isn't
        // live yet in this environment. Don't dead-end the founder: let them
        // continue without phone verification rather than block signup on
        // an SMS path that cannot actually send today.
        setVerifyPhone(null)
        setPhoneVerified(true)
        setOtpNote(null)
      } else if (d?.reason?.startsWith('rate_limited')) {
        setError('Too many codes requested — try again in a bit.')
      } else {
        setError('Could not send the verification code — try again.')
      }
    } catch {
      setError('Network error — try again.')
    } finally {
      setBusy(false)
    }
  }

  // #734 — verify the submitted OTP code. On success, marks phoneVerified so
  // submit() can proceed with the actual registration call.
  const confirmOtp = async () => {
    if (!verifyPhone || !otpCode) return
    setBusy(true); setError(null); setOtpNote(null)
    try {
      const res = await fetch('/api/build/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify-otp', phone: verifyPhone, code: otpCode, email }),
      })
      const d = await res.json().catch(() => null)
      if (d?.ok) {
        setPhoneVerified(true)
        setVerifyPhone(null)
        setOtpNote(null)
        setOtpFallbackDue(false)
      } else {
        const reason = d?.reason
        setError(
          reason === 'expired' ? 'That code expired — request a new one.'
          : reason === 'already_used' ? 'That code was already used — request a new one.'
          : 'Incorrect code — try again.',
        )
      }
    } catch {
      setError('Network error — try again.')
    } finally {
      setBusy(false)
    }
  }

  // #950 — a code that never arrives (silent delivery failure — see
  // lib/build/otp.ts) must not dead-end the founder. Arm a one-shot timer
  // whenever a code is freshly sent (verifyPhone becomes truthy); once it
  // fires, surface Resend + Skip. Cleared automatically by the effect's own
  // cleanup whenever verifyPhone changes (a fresh send or a successful
  // verify both reset/clear it via setVerifyPhone above).
  // #BLD-02c — a parallel poll of the real Twilio delivery status alongside
  // the 45s blind timeout above: a CONFIRMED undelivered/failed status
  // surfaces the fallback immediately rather than waiting out the full 45s.
  // The 45s timer stays as the backstop when no status ever lands (e.g.
  // StatusCallback misconfigured, or the number genuinely stays pending).
  useEffect(() => {
    if (!verifyPhone) return
    const timer = setTimeout(() => setOtpFallbackDue(true), 45_000)
    const normalizedPhone = toE164(phone)
    const poll = normalizedPhone ? setInterval(async () => {
      try {
        const res = await fetch(`/api/build/otp-delivery-status?phone=${encodeURIComponent(normalizedPhone)}`)
        const d = await res.json().catch(() => null)
        if (d?.status === 'undelivered' || d?.status === 'failed') {
          setOtpFallbackDue(true)
          clearTimeout(timer)
          clearInterval(poll)
        }
      } catch { /* keep polling — the 45s timer is still the backstop */ }
    }, 5000) : undefined
    return () => { clearTimeout(timer); if (poll) clearInterval(poll) }
  }, [verifyPhone, phone])

  // #950 — Skip: same honest-fallback shape as submitOtp's not_configured
  // branch above (let signup continue unverified rather than dead-end).
  const skipOtpVerification = () => {
    setVerifyPhone(null)
    setPhoneVerified(true)
    setOtpNote(null)
    setOtpFallbackDue(false)
    setError(null)
  }

  // #BLD-02b — a real alternative channel alongside Resend/Skip: send the
  // same 6-digit code by email instead (lib/build/otp.ts's sendOtpEmail,
  // verified through the exact same verifyOtp() the phone code uses).
  const emailOtpFallback = async () => {
    setBusy(true); setError(null)
    try {
      const res = await fetch('/api/build/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'send-otp-email', email }),
      })
      const d = await res.json().catch(() => null)
      if (d?.ok) {
        setOtpNote('Code sent to your email — enter it below.')
        setOtpFallbackDue(false)
      } else {
        setError('Could not send the code by email — try again.')
      }
    } catch {
      setError('Network error — try again.')
    } finally {
      setBusy(false)
    }
  }

  // #7698 — request a reset email from core via the Builder proxy, which passes
  // app:'builder' so the email is Builder-branded and its link returns here
  // instead of ainative.studio. Core answers the same way whether or not the
  // account exists, so the confirmation below is deliberately neutral.
  const submitForgot = async () => {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { setError('Enter a valid email.'); return }
    setBusy(true); setError(null)
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      const d = await res.json().catch(() => null)
      if (d?.ok) setResetSent(true)
      else setError(d?.error || 'Could not send the reset email — try again.')
    } catch {
      setError('Network error — try again.')
    } finally {
      setBusy(false)
    }
  }

  // #7698 — final step: exchange the emailed token + the new password via the
  // same proxy (core POST /auth/reset-password). A missing token means the
  // founder reached this screen without a real reset link.
  const submitReset = async () => {
    if (!resetToken) { setError('This reset link is missing its token — request a new one.'); return }
    if (password.length < 8) { setError('Password must be at least 8 characters.'); return }
    setBusy(true); setError(null)
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reset', token: resetToken, password }),
      })
      const d = await res.json().catch(() => null)
      if (d?.ok) setResetDone(true)
      else setError(d?.error || 'That reset link is invalid or has expired.')
    } catch {
      setError('Network error — try again.')
    } finally {
      setBusy(false)
    }
  }

  const sendPrimaryPhoneCode = async () => {
    setPhoneFormError(null)
    const normalized = toE164(primaryPhone)
    if (!normalized) { setPhoneFormError('Enter a valid phone number.'); return }
    // Refs #2388, core#11496: same belt-and-braces guard as submit()'s
    // acceptedTerms check — the button is already disabled without this, but
    // Enter-to-submit on the phone input bypasses a disabled button.
    if (!primaryAcceptedTerms) {
      setPhoneFormError('Please accept the Terms of Service and Privacy Policy to continue.'); return
    }
    setPhoneFormBusy(true)
    try {
      const res = await fetch('/api/build/register-phone', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'send-otp', phone: normalized }),
      })
      const d = await res.json().catch(() => null)
      if (!d?.ok) { setPhoneFormError('Could not send a code — try again.'); setPhoneFormBusy(false); return }
      setPrimaryPhoneStep('code')
    } catch {
      setPhoneFormError('Network error — try again.')
    } finally {
      setPhoneFormBusy(false)
    }
  }

  const submitPrimaryPhoneCode = async () => {
    setPhoneFormError(null)
    const normalized = toE164(primaryPhone)
    if (!normalized || !primaryOtpCode) { setPhoneFormError('Enter the code we texted you.'); return }
    setPhoneFormBusy(true)
    try {
      // Try login first; a core NO_SUCH_PHONE_ACCOUNT response means this
      // number has never registered, so fall back to register-phone — this
      // is the one request per attempt that decides which path applies,
      // since the UI has no other signal for "is this a new number."
      const loginRes = await fetch('/api/build/login-phone', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: normalized, otp_code: primaryOtpCode }),
      })
      let d = await loginRes.json().catch(() => null)
      if (!d?.ok && d?.errorCode === 'NO_SUCH_PHONE_ACCOUNT') {
        const registerRes = await fetch('/api/build/register-phone', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            phone: normalized, otp_code: primaryOtpCode, turnstileToken: primaryTurnstileToken,
            // Refs #2388, core#11496: this fallback is the one branch of the
            // phone-primary form that actually creates an account, so it is
            // the one that must carry the acceptance. sendPrimaryPhoneCode
            // already refuses to send a code at all unless
            // primaryAcceptedTerms is true, so by the time this runs it is
            // guaranteed true — but the same "never fabricate" discipline as
            // termsFieldsForCore applies: still gated on termsVersion being a
            // real, currently-published string rather than assumed.
            ...(primaryAcceptedTerms && termsVersion
              ? { accept_terms: true, terms_version: termsVersion }
              : {}),
          }),
        })
        d = await registerRes.json().catch(() => null)
      }
      if (!d?.ok) { setPhoneFormError(d?.error || 'Could not verify that code.'); setPhoneFormBusy(false); return }

      const result = await signIn('phone-login', {
        redirect: false,
        accessToken: d.accessToken,
        refreshToken: d.refreshToken,
        expiresIn: d.expiresIn,
      })
      if (result?.error) { setPhoneFormError('Could not sign you in — try again.'); setPhoneFormBusy(false); return }

      await migrateGuestWork(state.appSub).catch(() => {})
      const refCode = getRefCode()
      if (refCode) {
        fetch('/api/build/referral', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: refCode }),
        }).catch(() => {})
      }
      afterAuth()
    } catch {
      setPhoneFormError('Network error — try again.')
      setPhoneFormBusy(false)
    }
  }

  const submit = async () => {
    setError(null); setResendNote(null)
    if (mode === 'forgot') { await submitForgot(); return }
    if (mode === 'reset') { await submitReset(); return }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { setError('Enter a valid email.'); return }
    if (password.length < 8) { setError('Password must be at least 8 characters.'); return }
    // #734 follow-up (2026-10-07): the phone-verification gate is removed
    // for now. Twilio's A2P 10DLC campaign for OTP SMS delivery is still
    // IN_PROGRESS in carrier review (core#8533) -- requiring verification
    // before submit would block every signup that enters a phone number,
    // the same live breakage #944's mobile-default fix addressed. Phone is
    // captured unverified (see normalizedPhone below) and sent to
    // /api/build/register exactly as before; only the hard block is gone.
    if (mode === 'signup' && turnstileRequired && !turnstileToken) {
      setError('Please complete the verification challenge.'); return
    }
    // Refs #2368, core#11496: consent is a hard precondition for creating an
    // account. The submit button is already disabled without it; this guard is
    // the belt-and-braces half, since a disabled button is a UI affordance
    // rather than a control (Enter-to-submit on the inputs also lands here).
    if (mode === 'signup' && !acceptedTerms) {
      setError('Please accept the Terms of Service and Privacy Policy to continue.'); return
    }
    setBusy(true)
    try {
      if (mode === 'signup') {
        // Register against CORE (carries the gclid from the ad-landing cookie so the
        // eventual paid conversion attributes to the Google Ads click). New /build
        // surface — NOT the legacy (auth) actions.
        const normalizedPhone = phone.trim() ? toE164(phone) : null
        // #1466 — carry the anon draft token so register/route.ts can reattach
        // whatever pre-auth idea/kickoff-answers were autosaved under it
        // (lib/build/anon-drafts.ts) to this brand-new account.
        const res = await fetch('/api/build/register', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email, password, phone: normalizedPhone || undefined, turnstileToken,
            anonDraftToken: getOrCreateAnonDraftToken(),
            // Refs #2368, core#11496: the server route forwards these to core,
            // which records one terms_acceptances row per document keyed to the
            // new user. Only sent when the user actually ticked the box AND the
            // server told us the current version — never fabricated.
            ...(acceptedTerms && termsVersion
              ? { accept_terms: true, terms_version: termsVersion }
              : {}),
          }),
        })
        const d = await res.json().catch(() => null)
        if (!d?.ok) {
          setError(d?.error?.includes('already') ? 'That email is already registered — log in instead.' : (d?.error || 'Could not create your account.'))
          setBusy(false); return
        }
        trackEvent('sign_up', 'funnel', state.track)
        // Meta Pixel CompleteRegistration (mirrors GA4 sign_up). No-op if the pixel
        // isn't configured. #465 — the register route now also reports this via
        // server-side CAPI (survives ad-blockers/ITP) and returns the SAME
        // deterministic event id it used, so Meta dedups the Pixel/CAPI pair
        // instead of double-counting the conversion.
        trackMeta('CompleteRegistration', { content_name: state.track }, d.metaEventId)
        // The other ad platforms, plus Meta when trackMeta() above is off.
        window.adConvert?.('signup', { eventId: d.metaEventId, skipMeta: META_PIXEL_CONFIGURED })
        // #1466 — seed the workspace from the reattached anon draft (if any)
        // BEFORE any pendingBuild/afterAuth routing below, so a founder who
        // lost their in-browser state (e.g. a failed-login restart) still
        // lands with their real idea/track/answers restored rather than a
        // blank funnel. Only fills in what pendingBuild doesn't already
        // have — an in-memory pendingBuild (same-session) stays authoritative.
        if (d.draft?.idea && !state.pendingBuild) {
          dispatch({ type: 'SET_IDEA', idea: d.draft.idea })
          if (d.draft.track === 'app' || d.draft.track === 'company') {
            dispatch({ type: 'PICK_TRACK', track: d.draft.track })
          }
          const answers = d.draft.answers && typeof d.draft.answers === 'object' ? d.draft.answers : {}
          for (const key of Object.keys(answers)) {
            dispatch({ type: 'SET_ANSWER', key, value: answers[key] })
          }
        }
        // #74 — if core says email verification is still required, don't pretend
        // the founder is logged in: show the verify-email + resend state instead
        // of auto-signing-in (which would 403 at login and dead-end silently).
        if (d.verificationRequired) { enterVerifyState(email); return }
      }
      // Sign in (both signup + login) via the core-backed next-auth credentials provider.
      const result = await signIn('credentials', { email, password, redirect: false })
      if (result?.error) {
        // #74 — signIn collapses core's error_code into a generic string, so we
        // ask the register route to classify the failure. AUTH_EMAIL_NOT_VERIFIED
        // means the account exists but isn't verified → offer resend, don't show
        // "wrong password". Any other failure is a genuine credential error.
        try {
          const chk = await fetch('/api/build/register', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'login-check', email, password }),
          })
          const cd = await chk.json().catch(() => null)
          if (cd?.errorCode === 'AUTH_EMAIL_NOT_VERIFIED') { enterVerifyState(email); return }
        } catch { /* fall through to the generic message */ }
        setError('Wrong email or password.'); setBusy(false); return
      }
      // Guest → real migration (#49): re-key any in-progress guest company built
      // before this sign-in to the now-authenticated account so no work is lost.
      // Best-effort — never blocks landing the founder back on their build.
      await migrateGuestWork(state.appSub).catch(() => {})
      // Refer & Earn (#59): if this user landed via a shared referral link, attribute
      // their now-authenticated signup to the referrer (creates a PENDING referral;
      // the referrer is credited later when this user subscribes). Best-effort —
      // never blocks landing the founder back on their build. The server derives the
      // referred identity from the session, so we only pass the captured code.
      const refCode = getRefCode()
      if (refCode) {
        fetch('/api/build/referral', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: refCode }),
        }).catch(() => {})
      }
      afterAuth()
    } catch {
      setError('Network error — try again.')
      setBusy(false)
    }
  }

  // "Sign in with AINative" (#49) — starts the OAuth2.1/PKCE flow. The route
  // mints PKCE + state, stashes them in httpOnly cookies, and 302s to core's
  // /oauth/authorize; the callback establishes the session. A full navigation
  // (not fetch) is required so the browser follows the redirect chain and the
  // cookies are set on the top-level document.
  const oauth = () => { window.location.href = '/api/auth/ainative/authorize' }

  // #74 — verification-required state. Reached after signup (when core requires
  // verification) or after a login rejected with AUTH_EMAIL_NOT_VERIFIED. Gives
  // the founder a clear next step + resend, instead of a silent signup→login
  // dead-end. Preserves the guest→account migration story: nothing is signed in
  // or lost here — once verified, the founder logs in and #49 migration runs.
  if (verifyEmail) {
    return (
      <div className="modernist m-auth">
        <BrandPanel />
        <main className="m-auth-form" data-testid="auth-verify-panel">
          <AuthHeader go={go} />
          <p className="m-auth-chip m-mono">✓ Account created</p>
          <h1 className="m-artifact m-auth-h">Check your email to verify</h1>
          <p className="m-sub">
            We sent a verification link to <strong data-testid="auth-verify-email">{verifyEmail}</strong>. Click it to
            activate your account, then come back and log in.
          </p>
          {resendNote && <p className="m-mono" data-testid="auth-resend-note" style={{ color: '#1f7a3d' }}>{resendNote}</p>}
          <button className="btn-primary" data-testid="auth-resend" onClick={resendVerification} disabled={busy}>
            {busy ? 'Sending…' : 'Resend verification email →'}
          </button>
          <div className="m-auth-links m-mono">
            <button className="btn-ghost" data-testid="auth-verify-back" onClick={() => { setVerifyEmail(null); setResendNote(null); go('login') }}>
              ← Back to log in
            </button>
          </div>
        </main>
      </div>
    )
  }

  // #7698 — reset-link-sent confirmation. Mirrors the verify-email panel above.
  // The copy is deliberately conditional-neutral ("if an account exists"): core
  // does not reveal whether the address is registered, and this screen must not
  // become the account-enumeration oracle core carefully avoids being.
  if (resetSent) {
    return (
      <div className="modernist m-auth">
        <BrandPanel />
        <main className="m-auth-form" data-testid="auth-reset-sent-panel">
          <AuthHeader go={go} />
          <p className="m-auth-chip m-mono">✓ Link sent to your email</p>
          <h1 className="m-artifact m-auth-h">Check your email</h1>
          <p className="m-sub">
            If an account exists for <strong data-testid="auth-reset-sent-email">{email}</strong>, we sent it a
            password reset link. It expires in an hour.
          </p>
          <div className="m-auth-links m-mono">
            <button className="btn-ghost" data-testid="auth-reset-sent-back" onClick={() => { setResetSent(false); go('login') }}>
              ← Back to log in
            </button>
          </div>
        </main>
      </div>
    )
  }

  // #7698 — password successfully changed. Nothing is signed in here: core
  // invalidates the reset token and the founder logs in with the new password.
  if (resetDone) {
    return (
      <div className="modernist m-auth">
        <BrandPanel />
        <main className="m-auth-form" data-testid="auth-reset-done-panel">
          <AuthHeader go={go} />
          <p className="m-auth-chip m-mono">✓ Password updated</p>
          <h1 className="m-artifact m-auth-h">You're all set</h1>
          <p className="m-sub">Your password has been changed. Log in with your new password to continue.</p>
          <button className="btn-primary" data-testid="auth-reset-done-login" onClick={() => { setResetDone(false); go('login') }}>
            Log in →
          </button>
        </main>
      </div>
    )
  }

  return (
    <div className={`modernist m-auth ${showPhoneForm === 'email' ? 'm-auth-force-email' : showPhoneForm === 'phone' ? 'm-auth-force-phone' : ''}`}>
      <BrandPanel />
      <main className="m-auth-form">
        <AuthHeader go={go} />
        {mode === 'reset' && <p className="m-auth-chip m-mono">✓ Link sent to your email</p>}
        {/* Auth wall (#dashboard-ux): when the founder was gated here by submitting
            an idea, greet them with the named company so registration reads as the
            next step toward their build — not an interruption. */}
        {mode === 'signup' && state.pendingBuild?.companyName && (
          <p className="m-auth-chip m-mono" data-testid="auth-pending-company">
            ◇ {state.pendingBuild.companyName} is ready to build — create your account to start.
          </p>
        )}
        <h1 className="m-artifact m-auth-h">{copy.h}</h1>
        <p className="m-sub">{copy.sub}</p>
        <div className="m-auth-fields-email">
        <div className="m-auth-fields">
          {(mode === 'login' || mode === 'signup' || mode === 'forgot') && (
            <label className="m-field"><span className="m-mono m-field-l">Email</span>
              <input type="email" inputMode="email" autoComplete="email" data-testid="auth-email" placeholder="you@company.com" value={email}
                onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} /></label>
          )}
          {(mode === 'login' || mode === 'signup' || mode === 'reset') && (
            <label className="m-field"><span className="m-mono m-field-l">{mode === 'reset' ? 'New password' : 'Password'}</span>
              <input type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} data-testid="auth-password" placeholder="••••••••" value={password}
                onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} /></label>
          )}
          {/* #734 follow-up (2026-10-07): OTP verification step removed for
              now — Twilio's A2P 10DLC campaign for OTP SMS delivery is still
              IN_PROGRESS in carrier review (core#8533), so send-otp/verify-otp
              cannot complete for any real user. Plain, unverified capture only:
              the typed number is still sent to /api/build/register and stored
              (see normalizedPhone in submit() above) — just no code round-trip
              gating it. The OTP functions/state (submitOtp, confirmOtp,
              skipOtpVerification, emailOtpFallback, verifyPhone, phoneVerified,
              otpCode, otpNote, otpFallbackDue) are untouched and ready to
              restore by reverting this block once Twilio's campaign clears. */}
          {mode === 'signup' && (
            <label className="m-field"><span className="m-mono m-field-l">Phone (optional)</span>
              <input type="tel" inputMode="tel" autoComplete="tel" data-testid="auth-phone" placeholder="+1 555 000 1111" value={phone}
                onChange={(e) => setPhone(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && submit()} /></label>
          )}
          {mode === 'signup' && (
            <TurnstileWidget onVerify={setTurnstileToken} onExpire={() => setTurnstileToken('')} />
          )}
          {/* Terms of Service / Privacy Policy acceptance (Refs #2368,
              core#11496). Builder had NO terms copy on this screen at all — not
              even the passive "you agree" line the other properties had — so
              this adds both the consent control and the first link to the
              documents. A raw <input> inside a <label> rather than the shadcn
              Radix Checkbox: this file uses no components/ui primitives, and the
              native `required` + implicit label association are what keyboard
              and screen-reader users actually rely on. */}
          {mode === 'signup' && (
            <label className="m-field m-auth-terms" style={{ flexDirection: 'row', alignItems: 'flex-start', gap: '0.5rem' }}>
              <input
                type="checkbox"
                data-testid="auth-accept-terms"
                required
                checked={acceptedTerms}
                onChange={(e) => { setAcceptedTerms(e.target.checked); if (error) setError(null) }}
                style={{ width: 'auto', marginTop: '0.2rem', flex: '0 0 auto', cursor: 'pointer' }}
              />
              <span className="m-mono m-field-hint" style={{ cursor: 'pointer' }}>
                I agree to the{' '}
                <a href="/terms" target="_blank" rel="noopener noreferrer">Terms of Service</a>
                {' '}and{' '}
                <a href="/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>
              </span>
            </label>
          )}
        </div>
        {error && <p className="m-mono m-auth-error" style={{ color: '#e5451f' }}>{error}</p>}
        <button
          className="btn-primary"
          data-testid="auth-submit"
          onClick={submit}
          // Refs #2368: consent gates account creation alongside the existing
          // Turnstile gate. Signup only — login is never blocked (core#11496
          // item 12: this is a signup gate, not a sign-in blocker).
          disabled={
            busy
            || (mode === 'signup' && !acceptedTerms)
            || (mode === 'signup' && turnstileRequired && !turnstileToken)
          }
        >
          {busy ? 'Working…' : `${copy.cta} →`}
        </button>
        {(mode === 'login' || mode === 'signup') && (
          <>
            <div className="m-auth-or m-mono"><span>or</span></div>
            <button className="btn-secondary" data-testid="auth-oauth-ainative" onClick={oauth} disabled={busy}>
              Continue with AINative
            </button>
          </>
        )}
        </div>
        {(mode === 'login' || mode === 'signup') && (
          <div className="m-auth-phone-form" data-testid="auth-phone-form">
            {primaryPhoneStep === 'enter' && (
              <>
                <label className="m-field">
                  <span className="m-mono m-field-l">Phone number</span>
                  <input
                    type="tel"
                    value={primaryPhone}
                    onChange={(e) => setPrimaryPhone(e.target.value)}
                    placeholder="(512) 555-1234"
                  />
                  <p className="m-field-hint">We&apos;ll text you a one-time code to verify this number.</p>
                </label>
                {phoneFormError && <p className="m-auth-error">{phoneFormError}</p>}
                {mode === 'signup' && (
                  <TurnstileWidget onVerify={setPrimaryTurnstileToken} onExpire={() => setPrimaryTurnstileToken('')} />
                )}
                {/* Refs #2388 (phone-primary gap), core#11496: this form's own
                    terms checkbox, mirroring the email form's markup exactly
                    (same raw <input> + implicit <label>, same version source).
                    Rendered regardless of `mode` — see primaryAcceptedTerms
                    above for why: submitPrimaryPhoneCode's login→register
                    fallback can create a brand-new account even when this
                    screen is in 'login' mode, so there is no mode value for
                    which this form is exempt from consent. */}
                <label className="m-field m-auth-terms" style={{ flexDirection: 'row', alignItems: 'flex-start', gap: '0.5rem' }}>
                  <input
                    type="checkbox"
                    data-testid="auth-phone-accept-terms"
                    required
                    checked={primaryAcceptedTerms}
                    onChange={(e) => { setPrimaryAcceptedTerms(e.target.checked); if (phoneFormError) setPhoneFormError(null) }}
                    style={{ width: 'auto', marginTop: '0.2rem', flex: '0 0 auto', cursor: 'pointer' }}
                  />
                  <span className="m-mono m-field-hint" style={{ cursor: 'pointer' }}>
                    I agree to the{' '}
                    <a href="/terms" target="_blank" rel="noopener noreferrer">Terms of Service</a>
                    {' '}and{' '}
                    <a href="/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>
                  </span>
                </label>
                <button
                  type="button"
                  data-testid="phone-send-code"
                  disabled={phoneFormBusy || !primaryAcceptedTerms}
                  onClick={sendPrimaryPhoneCode}
                >
                  Send code
                </button>
              </>
            )}
            {primaryPhoneStep === 'code' && (
              <>
                <label className="m-field">
                  <span className="m-mono m-field-l">Enter the code we texted you</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={primaryOtpCode}
                    onChange={(e) => setPrimaryOtpCode(e.target.value)}
                    placeholder="123456"
                  />
                </label>
                {phoneFormError && <p className="m-auth-error">{phoneFormError}</p>}
                <button
                  type="button"
                  data-testid="phone-submit-code"
                  disabled={phoneFormBusy}
                  onClick={submitPrimaryPhoneCode}
                >
                  Continue
                </button>
              </>
            )}
          </div>
        )}
        {/* Review finding #1 (2026-10-06): these must live OUTSIDE
            .m-auth-phone-form — .m-auth-force-email hides that whole
            container, which previously hid the only control that could
            switch back to the phone form, stranding a founder who tapped
            "Use email instead" by accident. This wrapper is never
            force-hidden by either .m-auth-force-email or .m-auth-force-phone. */}
        {(mode === 'login' || mode === 'signup') && (
          <div className="m-auth-escape-row">
            {showPhoneForm !== 'email' && (
              <button
                type="button"
                className="m-auth-escape"
                data-testid="auth-use-email-instead"
                onClick={() => setShowPhoneForm('email')}
              >
                Use email instead
              </button>
            )}
            {showPhoneForm === 'email' && (
              <button
                type="button"
                className="m-auth-escape"
                data-testid="auth-use-phone-instead"
                onClick={() => setShowPhoneForm('phone')}
              >
                Use phone instead
              </button>
            )}
          </div>
        )}
        <div className="m-auth-links m-mono">
          {mode === 'login' && <><button className="btn-ghost" onClick={() => go('forgot')}>Forgot password?</button><button className="btn-ghost" onClick={() => go('signup')}>Create account</button></>}
          {mode === 'signup' && <button className="btn-ghost" onClick={() => go('login')}>Already have an account? Log in</button>}
          {(mode === 'forgot' || mode === 'reset') && <button className="btn-ghost" onClick={() => go('login')}>← Back to log in</button>}
        </div>
      </main>
    </div>
  )
}
