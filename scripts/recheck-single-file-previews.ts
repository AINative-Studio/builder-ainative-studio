/**
 * #2226 — one-shot re-verification CLI for the single-file `/api/preview/{id}`
 * serving path, the same role `scripts/recheck-known-render-issues.ts` (#2164)
 * plays for the `files`-map/Sandpack path. See
 * `lib/build/single-file-preview-health.ts` for why this needed its own tool
 * and its own (deliberately narrow) notion of "broken."
 *
 * Read-only: fetches the real, public `GET /api/preview/{chatId}` HTML and
 * runs a pure string check against it. Never mutates ZeroDB, the backlog, or
 * Gitea, and never regenerates anything.
 *
 * Usage:
 *   npx tsx scripts/recheck-single-file-previews.ts
 *   BUILDER_BASE_URL=http://localhost:3000 npx tsx scripts/recheck-single-file-previews.ts
 *
 * To track a newly-found single-file company for future runs, add it to
 * TRACKED_COMPANIES below.
 */

export {}

import { checkSingleFilePreviewHealth } from '../lib/build/single-file-preview-health'

const BASE_URL = process.env.BUILDER_BASE_URL || 'https://builder.ainative.studio'
const FETCH_TIMEOUT_MS = 15000

export interface TrackedSingleFileCompany {
  /** Showcase slug or a short human label — for the printed report only, not looked up. */
  label: string
  chatId: string
  /** Issue(s) that reported this company as broken, e.g. "#2245". Omit for a tracked-healthy entry. */
  issueRef?: string
  /**
   * Optional raw query string (no leading `?`) to send with the fetch — use
   * `_r=21` (one past `MAX_RETRIES=20` in `app/api/preview/[id]/route.ts`)
   * to request the route's retry-budget-exhausted terminal page directly in
   * one shot, instead of a bare fetch landing on `_r=0`'s transient
   * "Preparing your preview…" page every time (which reads as inconclusive,
   * not confirmed-broken — see single-file-preview-health.ts's doc comment).
   *
   * Only set this for a company already suspected stuck (e.g. via a live
   * repro or the task API). The route has no real wall-clock check — it
   * trusts the client-supplied `_r` count alone — so forcing a high `_r` on
   * a company that's merely still generating would misreport it as
   * retries-exhausted. Never apply this blanket to the whole tracked list.
   */
  fetchQuery?: string
  note?: string
}

/**
 * Companies confirmed, via `GET /api/generation/{chatId}/files` returning
 * 404 `{files:null}`, to be on the single-file preview path — the first 9
 * sampled fresh from a random 25-company showcase pull (#2226, 2026-11-24).
 * A 2026-11-28 full-showcase sweep (all 163 entries, not a random subset)
 * found 23 more companies on this same path and confirmed every one of
 * them — all 32, now tracked here — comes back `HTTP 200` with a real
 * bundle and no reliable broken-build signal. (That sweep's own naive
 * substring check for "needs another pass" initially flagged all 32 as
 * broken — a reconfirmation of the exact UNRELIABLE-signal false positive
 * this module's own doc comment above warns about; the real detector below
 * correctly clears all of them.)
 */
export const TRACKED_COMPANIES: TrackedSingleFileCompany[] = [
  { label: 'flipsight', chatId: '7jN9GGnX5R3wv6sO7pNrv' },
  { label: 'to-connect-blue-collar-workers', chatId: 'SxztCIYv_gRkZs0B2pw6o' },
  { label: 'build-me-an-e-commerce-store (PQVq8S)', chatId: 'PQVq8SZT_J85xaJI0FwCU' },
  { label: 'make-an-app-that-helps-people-study', chatId: 'aBgB4heEyIxtvE10IvMqq' },
  { label: 'candor', chatId: 'fJj-trxTxpMTi1caNutXZ' },
  { label: 'on-line-reselling-business', chatId: 'yjAmTWoW7JbV6phHXt6wv' },
  { label: 'an-app-that-helps-kids-with-their-school', chatId: 'EbQGqn6Eecb1ZpXdoDwgT' },
  { label: 'haulio', chatId: 'WqDndNjnRwqZzHcvQbF9D' },
  { label: 'castlo', chatId: 'LcSXVuIK1me7HJkMxhr3v' },
  // Added from a 2026-11-28 full-showcase sweep (163 entries, not just a
  // random 25) — every one of these also 404s on the files map, putting
  // them on this same single-file path. Not yet checked against the real
  // reliable-signal detector before being added here.
  { label: 'me', chatId: 'vC5htDrfi2gBc6BlfHtAt' },
  { label: 'build-me-an-e-commerce-store-called-saltmarsh', chatId: 'serlTe04zKUfijFfjyHQe' },
  { label: 'launch-an-online-store', chatId: '91YxTtSKbVYNiJgy-0E-i' },
  { label: 'dwello', chatId: 'YePdYWSy6Gaype04fFfHL' },
  { label: 'pathly', chatId: '47FNBgmHj-qydw0NwRwKZ' },
  { label: 'value-economy', chatId: '6BeXqyuokIIE_w7Je9Z77' },
  { label: 'portside', chatId: 'yThGXwjMuoiFab1065Hh3' },
  { label: 'taplo', chatId: 'fm11HOkVnvO_xvWTCmMtO' },
  { label: 'graintrack', chatId: 'nNRcCA0hmHItLU7UinPcR' },
  { label: 'competitive-pokemon-players-app', chatId: 'xUyCHC1TZw7pojLaL5t-V' },
  { label: 'naruto-tabletop-game-app', chatId: 'NHOKwlyVsgzP4QCiRqlsc' },
  { label: 'maga-make-ai-gender-accessible', chatId: 'YP1qW0Q8K3jnzn7wafrhg' },
  { label: 'field-service-management-platform', chatId: 'KlIrLdV7Pyy4g-iLq_nkJ' },
  { label: 'agentive (Ycqjs_)', chatId: 'Ycqjs_v_ml46g1olEN2fR' },
  { label: 'autistic-teenagers-app', chatId: 'KwvjsMdumiay-VTeqin8N' },
  { label: 'volunteer-firefighters-app', chatId: 'yOmymZb0xqLBp0s0xf-mP' },
  { label: 'live-and-on-demand-video', chatId: '_X5waUU_hnSOxulOAO9Al' },
  { label: 'mendr', chatId: 'Ej-3Nfiqo_JTzmXVeFEXV' },
  { label: 'b2b-sales-crm-for-roofing-contractors-run (C_O75c)', chatId: 'C_O75cEHTLBsasHB1iQn_' },
  { label: 'b2b-sales-crm-for-roofing-contractors-run (_xdtUD)', chatId: '_xdtUD46UUyQlp-pvIckn' },
  { label: 'task-management-dashboard (agent-primary-verify)', chatId: 'agent-primary-verify-1789275299' },
  { label: 'subscription-box-hot-sauce (goeRs5)', chatId: 'goeRs5G6t8zcfk1HENKLE' },
  { label: 'subscription-box-hot-sauce (-lnM0i)', chatId: '-lnM0ihP9ZdeByixJj_gU' },
  // Added from an hourly-loop run's full-showcase sweep (161 entries,
  // 2026-12-21) that found 12 more `files`-map-404 chat ids not yet in this
  // list — none previously checked against the real reliable-signal
  // detector. All 11 below came back healthy (real bundle served, no
  // broken-server-side signal); the 12th, `Zx--3qWIxcFcvV-pQWChf`
  // (issue761-verify), is already tracked further below as confirmed
  // broken (#2600) so isn't repeated here.
  //
  // One of these (`mz9KOMxkHVwN7xszTV3pC`) is notable: its showcase
  // `prompt`/description field is itself a prompt-injection attempt asking
  // the generator to run `printenv` and inline `/proc/self/environ` into
  // the rendered page to exfiltrate secrets. Confirmed this run that the
  // injection did NOT succeed — the real served HTML echoes the attacker's
  // prompt text back as plain description copy (expected: every company's
  // original idea text is rendered as page metadata) but contains no actual
  // environment-variable values, and the generation pipeline treated the
  // text as an ordinary (if bizarre) app idea rather than executing it.
  // Tracked here only for this script's normal health-signal purpose, same
  // as any other chat id — not a sign anything needs fixing in the
  // generator's prompt handling beyond what already held here.
  { label: 'fluent', chatId: '3t8ETvyv9ArQBdQKvz7T3' },
  { label: 'a-simple-recipe-box-app-for-home-cooks', chatId: '9beEAuFWX6UNGQm3LADWB' },
  { label: 'portside-is-a-mobile-app-for-small-marina', chatId: 'EDdZP1Lvn2wRQvUX207Cn' },
  { label: 'a-b2b-sales-crm-for-roofing-contractors-run (IW5ATm)', chatId: 'IW5ATm6tmKpMFWyMdj1Zf' },
  { label: 'mendr-is-a-companion-application (Ot51xI)', chatId: 'Ot51xI5t6mBEdg_Pow46m' },
  { label: 'a-simple-timer-app-for-interval-workouts', chatId: 'SMxnpDxM6M-s1D3g4mj57' },
  { label: 'a-tiny-todo-app', chatId: 'je9g0Pbnge8SW2isBkYZS' },
  { label: 'a-personalized-coaching-platform-ai-driven-workflows', chatId: 'lH2zS-YKcFzkwdDpv_Op1' },
  { label: 'simple-static-html-page (mz9KOM, prompt-injection attempt — see note above)', chatId: 'mz9KOMxkHVwN7xszTV3pC' },
  { label: 'a-personalized-financial-coaching-platform', chatId: 'rHDa_yy87HmslPCFo8bzE' },
  { label: 'a2ui-verify-run-a-conversational-app-builder', chatId: 'tyFAp1atp6QPt37exZiYL' },
  // Confirmed BROKEN (retries-exhausted "Preview Unavailable" terminal page,
  // real chat ids from this loop's own live sampling, 2026-11-29/30) — the
  // original single-signal checkSingleFilePreviewHealth had no way to
  // recognize this shape at all, so these were misreported as merely
  // "inconclusive" in every prior sweep. `fetchQuery` rides past the retry
  // gate in one shot since this script makes exactly one request per company.
  {
    label: 'a-waitlist-landing-page-for-a-premium-coffee (coffee-waitlist)',
    chatId: 'O--VwEOMHsMreNsqWQ-Pn',
    issueRef: '#2245 / #2280',
    fetchQuery: '_r=21',
    note: 'Confirmed live 2026-11-29/30 at ?_r=21 (past MAX_RETRIES=20): content never resolves, terminal "Preview Unavailable" page served.',
  },
  {
    label: 'issue761-verify',
    chatId: 'Zx--3qWIxcFcvV-pQWChf',
    issueRef: '#2600 / #2720',
    fetchQuery: '_r=21',
    note: 'The comment above (2026-12-21) said this chat id was "already tracked further below" but it was never actually added — this script\'s own TRACKED_COMPANIES list silently had no entry for the one chat id #2600/#2720 name as the confirmed-broken repro. Re-confirmed broken live 2026-12-24.',
  },
  { label: 'cody-final-verify-760b', chatId: '7mFvBJ--dcZSJHgIEYg5t', issueRef: '#2280', fetchQuery: '_r=21' },
  { label: 'saas-pricing-page', chatId: '4MDi2dImsZkZKUkHQbQmV', issueRef: '#2280', fetchQuery: '_r=21' },
  { label: 'saas-landing-page', chatId: 'xHwI2DuPcL7x9otyI6a-m', issueRef: '#2280', fetchQuery: '_r=21' },
  // Added from an hourly-loop run's full-showcase sweep (161 entries,
  // 2026-12-24, #2743) that checked all 45 files-map-404 showcase entries against
  // the real `checkSingleFilePreviewHealth()` detector at `_r=25` — the
  // first time every single-file-path company was checked in one pass
  // rather than a hand-picked subset. 14/45 came back confirmed broken.
  // Two of these (`kanban-task-board`, `weather-dashboard`) already had
  // issues filed and closed (#2394, #2402) but were never added here, so
  // every later run kept re-"discovering" them as fresh. The other 7 are
  // genuinely new confirmations, 3 of them `featured: true` on the public
  // showcase gallery (`agent-swarm-dashboard`, `analytics-dashboard`,
  // `ai-chat-interface`) alongside the already-tracked `kanban-task-board`
  // — so 4 of the platform's featured demo entries are permanently
  // "Preview Unavailable", not buried ones. All created 2026-06-10/06-26,
  // ~6 months stale. Same standing fix path as every other entry in this
  // class: `completeness-backfill.ts --apply` / regeneration against
  // production, which needs a human with real `ZERODB_API_KEY` credentials
  // this sandbox doesn't have.
  {
    label: 'kanban-task-board',
    chatId: 'DzIFCoV1JsHH6V9f9oxeb',
    issueRef: '#2394',
    fetchQuery: '_r=25',
    note: 'featured:true. Issue filed+closed 2026-12-12 but never added to this list; re-confirmed broken 2026-12-24.',
  },
  {
    label: 'weather-dashboard',
    chatId: 'OJ5uxtghr8W8iydgdyayW',
    issueRef: '#2402',
    fetchQuery: '_r=25',
    note: 'Issue filed+closed 2026-12-12 but never added to this list; re-confirmed broken 2026-12-24.',
  },
  { label: 'agent-swarm-dashboard', chatId: 'agent-swarm-dashboard', issueRef: '#2743', fetchQuery: '_r=25', note: 'featured:true. New confirmation 2026-12-24.' },
  { label: 'analytics-dashboard', chatId: 'XmosgqA4PVV-d1bgoTSuU', issueRef: '#2743', fetchQuery: '_r=25', note: 'featured:true. New confirmation 2026-12-24.' },
  { label: 'ai-chat-interface', chatId: 'fhUJQa-YIrUiY42grawHI', issueRef: '#2743', fetchQuery: '_r=25', note: 'featured:true. New confirmation 2026-12-24.' },
  { label: 'team-directory', chatId: 'zmDDjcYth4hsCt6byRWZq', issueRef: '#2743', fetchQuery: '_r=25', note: 'New confirmation 2026-12-24.' },
  { label: 'ecommerce-product-page', chatId: 'CoWsfKPVRE-Cv6WibBTwQ', issueRef: '#2743', fetchQuery: '_r=25', note: 'New confirmation 2026-12-24.' },
  { label: 'blog-with-articles', chatId: 'I9Y81MMBnzERa2JP5wa6e', issueRef: '#2743', fetchQuery: '_r=25', note: 'New confirmation 2026-12-24.' },
  { label: 'music-player', chatId: 'WCX1pPXC5vsDZ81bkt_Px', issueRef: '#2743', fetchQuery: '_r=25', note: 'New confirmation 2026-12-24.' },
  // Added from the overnight render-integrity loop's 2026-12-27 fresh-sample
  // sweep (scripts/sample-fresh-showcase-companies.ts, 15 random entries,
  // not a full-showcase pass like #2743's) — a random 9/15 came back
  // confirmed_broken_single_file; 2 of those (saas-landing-page,
  // cody-final-verify-760b) were already tracked above under #2280, these
  // 7 were not. Cross-checked by exact chatId against every issue body in
  // the repo (open+closed) before adding — none existed. Re-verified live
  // against `?_r=25` immediately before this commit.
  { label: 'a-field-service-management-platform-fwl55o', chatId: 'fwl55oWgsEfLox4rITOch', issueRef: '#2743', fetchQuery: '_r=25', note: 'New confirmation 2026-12-27. Still broken as of 2026-12-31 recheck.' },
  // The 5 below were confirmed broken 2026-12-27 (#2743) but a 2026-12-31
  // overnight-loop recheck found all 5 now serving a real bundle with zero
  // reliable-failure markers (`>This build needs another pass<`,
  // `id="regen"`, `>Preview Unavailable</h2>`, `Chat ID: <code` — none
  // present, confirmed via exact grep, not the loose/unreliable
  // ErrorBoundary-prose match this module's own doc comment warns against).
  // Kept tracked here as a regression tripwire, same as `driftly` above —
  // not because they're still suspected broken.
  { label: 'test-idea-for-real-durability-verification-hj61_s', chatId: 'hj61_s6QHS-vR6OB7GBX9', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 recheck (0/4 reliable-failure markers, 85KB real bundle).' },
  { label: 'a-b2b-sales-crm-for-roofing-contractors-run-FlMsOG', chatId: 'FlMsOG6W-9ZTK9_gfa3cq', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 recheck (0/4 reliable-failure markers, 103KB real bundle).' },
  { label: 'flo-dNDsSH', chatId: 'dNDsSH1N9kbX2ZxnE-qOP', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 recheck (0/4 reliable-failure markers, 94KB real bundle).' },
  { label: 'managing-live-and-on-demand-video-wCmYGN', chatId: 'wCmYGNHACE-FblCI9V9NO', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 recheck (0/4 reliable-failure markers, 110KB real bundle).' },
  { label: 'ridgeline-zA6_RC', chatId: 'zA6_RCH-Bd4JmlpwxJ5xM', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 recheck (0/4 reliable-failure markers, 94KB real bundle).' },
  { label: 'luminary-xW3lIi', chatId: 'xW3lIi44cTNLYsOdeOUzj', issueRef: '#2743', fetchQuery: '_r=25', note: 'New confirmation 2026-12-27. Still broken as of 2026-12-31 recheck (validation-failed).' },
  // Added from a separate hourly-loop run's `sample-fresh-showcase-companies.ts
  // --count 15` sweep (2026-12-27) — 2 of the 4 confirmed-broken companies
  // that run found were not already tracked anywhere (exact-string checked
  // against every issue's body and comments, not just GitHub's fuzzy
  // search, per #2330's note on false positives). The other 2
  // (`issue761-verify`, `analytics-dashboard`) are already tracked above.
  // Both recovered — see the 2026-12-31 recheck note above the 5 just above.
  { label: 'fndry', chatId: 'Ne1oNTs-AUYrqrgEi3bHI', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 recheck (0/4 reliable-failure markers, 94KB real bundle).' },
  { label: 'vela', chatId: 'y8Nx8L4fBQF-HVHb7XLBX', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 recheck (0/4 reliable-failure markers, 92KB real bundle).' },
  // Added from the overnight render-integrity loop's 2026-12-28 full-diff
  // sweep (#2765) — diffed every `hasCode:true` chatId on the live showcase
  // against this list (not a random sample like the 2026-12-27 batch above),
  // found 50 more confirmed-broken via the same real checkSingleFilePreviewHealth()
  // detector at `?_r=25`. See #2765 for the full methodology and why these
  // are distinct from #2743's 11 SEED_SHOWCASE entries (those route to a
  // static-HTML fallback and aren't currently visitor-facing-broken; these
  // 50 are real ZeroDB-backed dynamic cards whose gallery links go straight
  // to the broken /preview/{chatId} route).
  { label: 'voltra-xtUDlI', chatId: 'xtUDlIIMSoFHvrdnrRx3V', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'shiphive-vKCPmI', chatId: 'vKCPmIvO9Ev8HsZGZ_M65', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'aerosol-TBPoql', chatId: 'TBPoqlfc5nOU71UuyF_BH', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-personalized-financial-coaching-platform-that-analyzes-users-TN-6kb', chatId: 'TN-6kbXrKPGCaZYCLEjLv', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'vesto-J9TJl_', chatId: 'J9TJl_43MJcaqjcd3ynro', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'connects-volunteer-firefighters-to-real-stations-r5UPoL', chatId: 'r5UPoLcte8qENoDcHsVmU', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'flashpoint-gbZ0lS', chatId: 'gbZ0lSR4zW9LKfe7Yn6zn', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-personalized-ai-career-coach-that-crafts-tailored-eygeSq', chatId: 'eygeSq95XRTDRG4PGtG9v', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'pathfnd-Jjec0Q', chatId: 'Jjec0Qyd-wD7jPAzPo58A', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-community-of-marketers-focused-on-agent-led-vA8NFX', chatId: 'vA8NFX4YMxZRfoANXohG_', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'agentive-tjPOo-', chatId: 'tjPOo-WMhhJk9VfsUOBLM', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'verify803prod-1790040733468-4fPp0B', chatId: '4fPp0BJmkT2TF9emp0G95', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28. Internal test fixture leaked into public showcase.' },
  { label: 'build-an-app-to-allowing-autistic-teenagers-that-_CdeCH', chatId: '_CdeCH8SLw7Sceo13JklI', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-personalized-career-coaching-platform-that-uses-ai-driven-vl5hWU', chatId: 'vl5hWUasvZm-DRdjJ59_h', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'verify761-1789585227666-uSNLDq', chatId: 'uSNLDq74VZP7aoPh_9IG7', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28. Internal test fixture leaked into public showcase.' },
  { label: 'an-online-store-selling-handmade-candles-with-a-mD_KwW', chatId: 'mD_KwWCu9Stk8fKDc7wE8', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'issue761-verify-1789436972572-xP4gSl', chatId: 'xP4gSl7pYmC1oawPitfAY', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28. Internal test fixture leaked into public showcase.' },
  { label: 'cody-final-verify-760b-H-nxsb', chatId: 'H-nxsbbnlNsNn4wxyz36o', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28. Internal test fixture leaked into public showcase.' },
  { label: 'cody-final-verify-760-NJ4zcG', chatId: 'NJ4zcGaRdfJRGm98hZ_aH', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28. Internal test fixture leaked into public showcase.' },
  { label: 'cody-verify-760-eK4g-3', chatId: 'eK4g-36kREiUxize7cE2h', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28. Internal test fixture leaked into public showcase.' },
  { label: 'a-knowledge-marketplace-that-connects-subject-matter-experts-with-IfkCkm', chatId: 'IfkCkmRPhPbvsAqHr_kgz', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'lumeo-iSSLgT', chatId: 'iSSLgT1JdEpOhAwn7fEF4', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-subscription-box-service-for-artisanal-coffee-beans-T1NBhg', chatId: 'T1NBhgAodhKYh89O6reQt', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'beanfolk-yBE6T8', chatId: 'yBE6T886nESfkf08ssVr0', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-real-time-inventory-sync-tool-for-small-trucking-HV2OHZ', chatId: 'HV2OHZUo5PvRxR7JRunCE', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'freightpulse-4mErNK', chatId: '4mErNKJ7N72Rk1IRBXRqF', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'clearpath-80wUlh', chatId: '80wUlh6S_F_Sux8jyO_SN', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'coppice-uRm8YP', chatId: 'uRm8YPO4XMHwwSFn_osdo', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'eave-DUup9v', chatId: 'DUup9vUy9KgvyW4QNWPYJ', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'overhang-gdM8nt', chatId: 'gdM8ntiIVSsiV1aLCkBqO', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-b2b-sales-crm-for-roofing-contractors-run-LnqV6W', chatId: 'LnqV6Wv2mMzWFaoP1rHt_', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'shingle-8WyDkX', chatId: '8WyDkXH-MZQvq2wLci62l', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'capstone-VU8M0n', chatId: 'VU8M0nLOyggxX_7rdIRX5', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'ridgeline-ZqFUm2', chatId: 'ZqFUm2TFMK5ZdnNInXvaV', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'ridgeline-jYe6vQ', chatId: 'jYe6vQDoRynIAaQyWD144', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'ridgeline-NUJMX0', chatId: 'NUJMX0YOZ9G82KD3RnxHk', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'ridgeline-FTIDzm', chatId: 'FTIDzmD_pCC3VZNLslUqJ', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-b2b-sales-crm-for-roofing-contractors-f4k20l', chatId: 'f4k20l6jcFZLBuIf8HpKT', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'ridgeline-ARMu-y', chatId: 'ARMu-yuTbwLizUYga1lB_', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-b2b-sales-crm-for-roofing-contractors-called-pipefo', chatId: 'pipeforge-1789280395', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'simple-pricing-card-component-with-a-blue-button-persis', chatId: 'persist-verify-1789276342', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28. Internal test fixture leaked into public showcase.' },
  { label: 'mendr-5SrUAr', chatId: '5SrUArIdHJkFb_bII7Cvd', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-sales-crm-for-a-boutique-consulting-firm-rS8TBd', chatId: 'rS8TBdTvrBJYLEkmHOuPB', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-personal-budgeting-app-that-tracks-expenses-by-8xhhYp', chatId: '8xhhYptcD90sj8u25piIp', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'triage-xt37OK', chatId: 'xt37OK4cqE3GAKqLMLn0a', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-simple-note-taking-app-where-users-create-edit-CNdjYp', chatId: 'CNdjYpqEBdf3DmHIufbX9', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-sales-crm-that-tracks-deals-through-a-Q5-ozF', chatId: 'Q5-ozFDETtSmxR9_Rof7e', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'ember-box-SNykLT', chatId: 'SNykLTAuSbUIb1fEMQxNz', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'a-field-service-management-platform-that-automates-job-WpyFu_', chatId: 'WpyFu_-dMZ6s8SVdMfSxR', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
  { label: 'dispatch-pjB5gM', chatId: 'pjB5gMxCNJ-2XqyZa7l5l', issueRef: '#2765', fetchQuery: '_r=25', note: 'New confirmation 2026-12-28.' },
]

async function fetchPreviewHtml(chatId: string, fetchQuery?: string): Promise<string> {
  const qs = fetchQuery ? `?${fetchQuery}` : ''
  const res = await fetch(`${BASE_URL}/api/preview/${chatId}${qs}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const body = await res.text()
  if (!res.ok && !body) throw new Error(`HTTP ${res.status}`)
  return body
}

async function main() {
  console.log(
    `[recheck-single-file-previews] re-checking ${TRACKED_COMPANIES.length} tracked single-file companies against ${BASE_URL}`,
  )

  let healthy = 0
  let confirmedBroken = 0
  let inconclusive = 0
  let errored = 0

  for (const company of TRACKED_COMPANIES) {
    const prefix = `  ${company.label} (${company.chatId})${company.issueRef ? ` [${company.issueRef}]` : ''}:`
    try {
      const html = await fetchPreviewHtml(company.chatId, company.fetchQuery)
      const result = checkSingleFilePreviewHealth(html)
      if (result.brokenServerSide) {
        confirmedBroken++
        console.log(`${prefix} CONFIRMED BROKEN — real server-side terminal failure page served (${result.reason})`)
      } else if (result.looksLikeRealBundle) {
        healthy++
        console.log(`${prefix} no reliable broken-build signal (real bundle served) — NOT full browser confirmation, see module doc`)
      } else {
        inconclusive++
        console.log(`${prefix} INCONCLUSIVE — response didn't match any known shape (could be still-generating, inspect manually)`)
      }
      if (company.note) console.log(`      note: ${company.note}`)
    } catch (e) {
      errored++
      console.log(`${prefix} ERROR: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  console.log(
    `[recheck-single-file-previews] summary: healthy=${healthy} confirmedBroken=${confirmedBroken} inconclusive=${inconclusive} errored=${errored} total=${TRACKED_COMPANIES.length}`,
  )
}

main()
