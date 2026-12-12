/**
 * Real-signal health check for the single-file `/api/preview/{id}` serving
 * path (#2226) — the path a company takes when it has no persisted `files`
 * map (`GET /api/generation/{id}/files` returns 404 `{files:null}` by design;
 * see that route's own doc comment). Roughly a third of a fresh showcase
 * sample lands here, and nothing in this repo previously checked it at all:
 * any `files`-map-based detector (e.g. a `checkRenderHealth`-style tool) has
 * no map to validate, so these companies were silently skipped rather than
 * confirmed clean or broken.
 *
 * #2222 found two superficially similar but very different signals in this
 * same route's raw HTML:
 *   - RELIABLE: `app/api/preview/[id]/route.ts` (~line 605-620) returns a
 *     small, fully-formed, non-React HTML document DIRECTLY — no bundle,
 *     no React — when `validateJavaScriptCode()` fails before any component
 *     code is ever sent to the browser. That document's own regenerate
 *     button carries `id="regen"`, and its heading is the literal string
 *     "This build needs another pass" (no trailing words). This is a server-
 *     side fact: if curl sees it, a real visitor's browser sees the exact
 *     same thing, no execution required.
 *   - UNRELIABLE: the route ALSO always embeds a client-side `ErrorBoundary`
 *     React component (~line 1390-1410) as literal JS source, present in
 *     EVERY single-file preview bundle whether or not that company is
 *     actually broken — it only renders if a runtime crash fires inside the
 *     browser. Its fallback copy ("Refining your app" / "...needs another
 *     pass to render cleanly") and its regenerate button (a
 *     `React.createElement('button', {key:'regenerate'})` call — no `id`
 *     attribute at all, since it's a JS object literal, not raw HTML) look
 *     similar but are textually distinct from the reliable signal above.
 *     Grepping raw HTML for this one proves nothing either way (confirmed:
 *     it matched 9/9 genuinely-200-and-otherwise-healthy companies in the
 *     sample that led to this module).
 *
 * A SECOND reliable, server-rendered terminal page exists in the same route
 * (~line 253-299): once the `?_r=` retry loop for a missing/not-yet-persisted
 * generation hits `MAX_RETRIES` (20), it returns a plain "Preview Unavailable"
 * document directly — no bundle, no React — showing the chat id back to the
 * visitor. Found live (#2245/#2280's repro chat_ids, 2026-11-29/30) still
 * reading as neither broken-server-side nor looksLikeRealBundle under a
 * single-signal check, so an automated sweep that only ever curls `_r=0`
 * silently reports these as merely "inconclusive" instead of confirmed-
 * broken. The route's `ErrorBoundary` comment block mentions the phrase
 * "Preview Unavailable" in passing (plain prose, no markup) — present in
 * every healthy bundle too — so matching requires the literal heading tag
 * (closing `</h2>` included) AND the `Chat ID: <code` marker that only the
 * real terminal page ever emits, the same two-marker shape as the first
 * reliable signal. This second signal is folded into `brokenServerSide`
 * (not a separate boolean): both pages mean "no app will ever render here
 * without intervention," and a caller that only checks `brokenServerSide`
 * — the obvious thing to do — must not miss this failure mode just because
 * it has a different root cause than the first one. `reason` says which.
 *
 * This module only ever checks these RELIABLE signals. It makes no claim at
 * all when both are absent — the only honest statement a tool with no real
 * browser can make. It does not run a Babel/React bundle; it does not
 * mutate anything; it needs no credentials (the preview route is public).
 */

const RELIABLE_FAILURE_HEADING = '>This build needs another pass<'
const RELIABLE_FAILURE_REGEN_BUTTON = 'id="regen"'

const RELIABLE_RETRIES_EXHAUSTED_HEADING = '>Preview Unavailable</h2>'
const RELIABLE_RETRIES_EXHAUSTED_CHATID_MARKER = 'Chat ID: <code'

export interface SingleFilePreviewHealth {
  /** True when a real server-side terminal failure page was served (pre-validation failure or retries-exhausted). */
  brokenServerSide: boolean
  /**
   * Which terminal failure page matched, when `brokenServerSide` is true —
   * useful for routing each shape to the right root-cause investigation
   * instead of lumping both under one undifferentiated "broken" bucket.
   * Omitted entirely when `brokenServerSide` is false.
   */
  reason?: 'validation-failed' | 'retries-exhausted'
  /**
   * False means this HTML carries neither reliable failure signal nor any
   * sign of a genuine rendered bundle — e.g. an empty or non-HTML response,
   * or (most commonly) a still-in-budget "Preparing your preview…" /
   * "Generating your app…" polling page. Still not proof of health; just
   * that nothing conclusive (good or bad) was found via this static check.
   */
  looksLikeRealBundle: boolean
}

/**
 * @param html Raw response body of `GET /api/preview/{chatId}`.
 */
export function checkSingleFilePreviewHealth(html: string | undefined | null): SingleFilePreviewHealth {
  if (!html) {
    return { brokenServerSide: false, looksLikeRealBundle: false }
  }

  const validationFailed =
    html.includes(RELIABLE_FAILURE_HEADING) && html.includes(RELIABLE_FAILURE_REGEN_BUTTON)
  const retriesExhausted =
    html.includes(RELIABLE_RETRIES_EXHAUSTED_HEADING) &&
    html.includes(RELIABLE_RETRIES_EXHAUSTED_CHATID_MARKER)

  const brokenServerSide = validationFailed || retriesExhausted
  const reason: SingleFilePreviewHealth['reason'] = validationFailed
    ? 'validation-failed'
    : retriesExhausted
      ? 'retries-exhausted'
      : undefined

  // A real bundle response is a full HTML document with a script tag that
  // loads React (the same crossorigin unpkg.com React UMD build every
  // genuine single-file preview loads) — present whether or not the
  // component code inside it later throws at runtime. Absence of this is
  // itself a signal worth surfacing (e.g. a non-200, or a totally different
  // kind of error page this module doesn't yet know about).
  const looksLikeRealBundle = !brokenServerSide && /react(-dom)?@18\/umd\/react/.test(html)

  return { brokenServerSide, ...(reason ? { reason } : {}), looksLikeRealBundle }
}
