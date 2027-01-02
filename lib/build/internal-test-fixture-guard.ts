/**
 * Internal-test-fixture guard (builder#2812).
 *
 * `skipShowcase` (app/api/chat-ws/route.ts, lib/generation-persist.ts) is
 * meant to keep this repo's own verification/test-tool generations out of
 * the public showcase, but nothing in the committed test scripts actually
 * sets it, so several internal fixtures (see #2812) are live, public, and
 * permanently broken. The real creating call site is unknown/uncommitted
 * (#2812), so this closes the gap at the read side instead: any entry whose
 * title or prompt matches one of these internal-fixture naming patterns is
 * excluded from GET /api/showcase, regardless of when it was persisted.
 *
 * Deliberately NARROW — each pattern below is a literal fixture-naming
 * convention observed on a live broken entry (#2295, #2720, #2765, #2812),
 * not a generic word a real founder's company name could plausibly contain.
 */
const INTERNAL_FIXTURE_PATTERNS = [
  /-verify-\d/i, // cody-final-verify-760b, cody-final-verify-760-NJ4zcG
  /verify\d+prod/i, // verify803prod-...
  /persist-verify/i, // persist-verify-*
  /issue\d+-verify/i, // issue761-verify-*
]

export function looksLikeInternalTestFixture(
  title: string | null | undefined,
  prompt: string | null | undefined
): boolean {
  const title_s = (title || '').trim()
  const prompt_s = (prompt || '').trim()
  if (!title_s && !prompt_s) return false
  return INTERNAL_FIXTURE_PATTERNS.some(
    (re) => re.test(title_s) || re.test(prompt_s)
  )
}
