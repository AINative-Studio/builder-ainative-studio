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
 * This module checks two RELIABLE signals — never the UNRELIABLE embedded
 * fallback above. It makes no claim at all when neither signal is present —
 * the only honest statement a tool with no real browser can make. It does
 * not run a Babel/React bundle; it does not mutate anything; it needs no
 * credentials (the preview route is public).
 *
 * The second reliable signal (overnight render-integrity loop, 2026-11-29,
 * confirmed live on #2245's own "coffee-waitlist" repro,
 * `O--VwEOMHsMreNsqWQ-Pn`): `app/api/preview/[id]/route.ts`'s OTHER
 * terminal failure page — served once its `_r=` retry budget (`MAX_RETRIES
 * = 20`, ~60s of client-side `<meta http-equiv="refresh">` polling) is
 * exhausted with `content` still null, i.e. the generation never persisted
 * at all, as opposed to persisting-but-invalid. Its heading is the literal
 * string "Preview Unavailable", and it always includes a "Chat ID:" label —
 * both absent from every transient "Preparing your preview…" /
 * "Generating your app…" polling page (which never show a chat id) and
 * from the OTHER failure page above (which never says "Preview
 * Unavailable"). Before this addition, curling this exact page mid-retry-
 * budget was indistinguishable from a company that was simply still
 * generating — `looksLikeRealBundle: false` either way — so a caller
 * couldn't tell a genuinely still-generating company from one that had
 * already, verifiably, permanently failed without also replaying the full
 * ~60s retry sequence itself (`?_r=20`+) on every check.
 */

const RELIABLE_FAILURE_HEADING = '>This build needs another pass<'
const RELIABLE_FAILURE_REGEN_BUTTON = 'id="regen"'

const RELIABLE_NO_CONTENT_HEADING = '>Preview Unavailable<'
const RELIABLE_NO_CONTENT_CHATID_LABEL = 'Chat ID:'

export interface SingleFilePreviewHealth {
  /** True when the real server-side pre-validation failure page was served. */
  brokenServerSide: boolean
  /**
   * True when the route's OTHER terminal failure page was served: its
   * bounded `_r=` retry budget for a never-persisted generation was
   * exhausted. Distinct from `brokenServerSide` (that one means real but
   * invalid code; this one means no code ever arrived) — kept as a
   * separate field rather than folded into `brokenServerSide` so a caller
   * can tell which failure mode it is.
   */
  retriesExhaustedNoContent: boolean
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
    return { brokenServerSide: false, retriesExhaustedNoContent: false, looksLikeRealBundle: false }
  }

  const brokenServerSide =
    html.includes(RELIABLE_FAILURE_HEADING) && html.includes(RELIABLE_FAILURE_REGEN_BUTTON)

  const retriesExhaustedNoContent =
    !brokenServerSide &&
    html.includes(RELIABLE_NO_CONTENT_HEADING) &&
    html.includes(RELIABLE_NO_CONTENT_CHATID_LABEL)

  // A real bundle response is a full HTML document with a script tag that
  // loads React (the same crossorigin unpkg.com React UMD build every
  // genuine single-file preview loads) — present whether or not the
  // component code inside it later throws at runtime. Absence of this is
  // itself a signal worth surfacing (e.g. a non-200, or a totally different
  // kind of error page this module doesn't yet know about).
  const looksLikeRealBundle =
    !brokenServerSide && !retriesExhaustedNoContent && /react(-dom)?@18\/umd\/react/.test(html)

  return { brokenServerSide, retriesExhaustedNoContent, looksLikeRealBundle }
}
