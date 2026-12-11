/**
 * Current Terms of Service / Privacy Policy versions, read from core.
 * Refs #2368, AINative-Studio/core#11496.
 *
 * WHY FETCH INSTEAD OF HARDCODING
 * -------------------------------
 * core#11496 made the backend the single source of truth: `CURRENT_TERMS_VERSIONS`
 * lives in core's settings and is published read-only at
 * GET /api/v1/public/terms/current. core's `validate_terms_acceptance` REJECTS a
 * `terms_version` that is not current (error code TERMS_VERSION_STALE).
 *
 * Note this deliberately does NOT reuse `app/terms/page.tsx`'s `LAST_UPDATED`
 * constant, tempting as that is. That date describes Builder's own rendering of
 * the document; core's version string is what core validates against. Coupling
 * them would mean a Builder copy edit could silently start failing every signup.
 *
 * FAIL-SOFT, DELIBERATELY
 * -----------------------
 * On any failure this returns null and the caller sends no acceptance fields.
 * core's TERMS_REQUIRED_AT_SIGNUP flag currently defaults to false, so the
 * signup still completes — simply unrecorded, exactly as before this change.
 * Taking the signup funnel down over an unrelated network blip would be a
 * self-inflicted outage.
 *
 * Browser-side: hits core directly (the endpoint is public and unauthenticated),
 * so no Builder server route is needed just to proxy a constant.
 */

/** Shape of GET /api/v1/public/terms/current, e.g. {"TOS":"3.0.0","PRIVACY":"3.0.0"}. */
export type CurrentTermsVersions = Record<string, string>

/**
 * Core's public API base, as seen from the browser. Mirrors the server routes'
 * AINATIVE_API_URL default so both halves talk to the same core.
 */
const CORE_PUBLIC =
  process.env.NEXT_PUBLIC_AINATIVE_API_URL || 'https://api.ainative.studio'

/**
 * Fetch the full {agreement_type: version} map core currently publishes.
 * Returns null on any failure (never throws) — see "FAIL-SOFT" above.
 */
export async function fetchCurrentTermsVersions(): Promise<CurrentTermsVersions | null> {
  try {
    const res = await fetch(`${CORE_PUBLIC}/api/v1/public/terms/current`, {
      cache: 'no-store',
    })
    if (!res.ok) return null
    const data = (await res.json()) as CurrentTermsVersions
    if (!data || typeof data !== 'object') return null
    const usable = Object.values(data).filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    )
    if (usable.length === 0) return null
    return data
  } catch {
    return null
  }
}

/**
 * The single version string to send as `terms_version`.
 *
 * core accepts any value present in CURRENT_TERMS_VERSIONS.values(), and today
 * TOS and PRIVACY share one version. TOS is preferred so the sent value is
 * deterministic rather than dependent on object key order, with a fallback in
 * case the documents are ever renamed server-side.
 */
export async function fetchCurrentTermsVersion(): Promise<string | null> {
  const versions = await fetchCurrentTermsVersions()
  if (!versions) return null
  if (typeof versions.TOS === 'string' && versions.TOS) return versions.TOS
  const first = Object.values(versions).find(
    (v) => typeof v === 'string' && v.length > 0,
  )
  return first ?? null
}

/**
 * Normalise a client-supplied acceptance into the exact pair core expects, or
 * `{}` when there is nothing genuine to report.
 *
 * Used by the server register routes, which rebuild their core request body
 * field by field. Keeping this in one helper means both the email and the phone
 * route apply identical rules, and neither can drift into fabricating an
 * acceptance: `accept_terms` must be LITERALLY `true` (not "yes", not 1) and a
 * version must accompany it, or both fields are withheld.
 */
export function termsFieldsForCore(body: unknown): {
  accept_terms?: true
  terms_version?: string
} {
  const b = (body ?? {}) as Record<string, unknown>
  if (b.accept_terms !== true) return {}
  if (typeof b.terms_version !== 'string' || !b.terms_version) return {}
  return { accept_terms: true, terms_version: b.terms_version }
}
