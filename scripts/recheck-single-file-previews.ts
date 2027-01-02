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
  // The 5 below were confirmed broken 2026-12-27 (#2743), read healthy at a
  // 2026-12-31 ~09:5x UTC recheck (zero reliable-failure markers —
  // `>This build needs another pass<`, `id="regen"`,
  // `>Preview Unavailable</h2>`, `Chat ID: <code` — confirmed via exact
  // grep, not the loose/unreliable ErrorBoundary-prose match this module's
  // own doc comment warns against), then went BACK to confirmed-broken at a
  // ~20:5x UTC recheck the same day (2 back-to-back runs agreed on broken).
  // That's a real flap for the same chatId+_r=25 fetch, not a one-off flake
  // in this script's own check logic — the underlying preview/build
  // artifact itself is intermittently serving the terminal failure page.
  // Kept tracked here as a known-unstable group; do not mark these "fixed".
  //
  // 2027-01-01 ~01:5x UTC recheck: all 5 BROKEN again (single serial
  // fetch, `_r=25`, exact-string terminal-page match per this module's own
  // convention) — a 4th state reading, still within the same flap pattern.
  { label: 'test-idea-for-real-durability-verification-hj61_s', chatId: 'hj61_s6QHS-vR6OB7GBX9', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; read healthy at the 2026-12-31 ~09:5x UTC recheck; re-confirmed BROKEN again at ~20:5x UTC the same day; still BROKEN at ~22:4x/22:5x UTC the same day (2 more back-to-back runs agreed); BROKEN again at 2027-01-01 ~01:5x UTC — flapping between healthy/broken for this chatId+_r=25, not a one-off flake in this script. Treat as unstable, not fixed.' },
  { label: 'a-b2b-sales-crm-for-roofing-contractors-run-FlMsOG', chatId: 'FlMsOG6W-9ZTK9_gfa3cq', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; read healthy at the 2026-12-31 ~09:5x UTC recheck; re-confirmed BROKEN again at ~20:5x UTC the same day; still BROKEN at ~22:4x/22:5x UTC the same day (2 more back-to-back runs agreed); BROKEN again at 2027-01-01 ~01:5x UTC — flapping, not fixed.' },
  { label: 'flo-dNDsSH', chatId: 'dNDsSH1N9kbX2ZxnE-qOP', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; read healthy at the 2026-12-31 ~09:5x UTC recheck; re-confirmed BROKEN again at ~20:5x UTC the same day; flapped back to HEALTHY again at ~22:4x/22:5x UTC the same day (2 more back-to-back runs agreed, 94KB real bundle); flapped back to BROKEN again at 2027-01-01 ~01:5x UTC — a 4th state flip. Treat as unstable, not fixed either way.' },
  { label: 'managing-live-and-on-demand-video-wCmYGN', chatId: 'wCmYGNHACE-FblCI9V9NO', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; read healthy at the 2026-12-31 ~09:5x UTC recheck; re-confirmed BROKEN again at ~20:5x UTC the same day; flapped back to HEALTHY again at ~22:4x/22:5x UTC the same day (2 more back-to-back runs agreed, 110KB real bundle); flapped back to BROKEN again at 2027-01-01 ~01:5x UTC — a 4th state flip. Treat as unstable, not fixed either way.' },
  { label: 'ridgeline-zA6_RC', chatId: 'zA6_RCH-Bd4JmlpwxJ5xM', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; read healthy at the 2026-12-31 ~09:5x UTC recheck; re-confirmed BROKEN again at ~20:5x UTC the same day; flapped back to HEALTHY again at ~22:4x/22:5x UTC the same day (2 more back-to-back runs agreed, 94KB real bundle); flapped back to BROKEN again at 2027-01-01 ~01:5x UTC — a 4th state flip. Treat as unstable, not fixed either way.' },
  { label: 'luminary-xW3lIi', chatId: 'xW3lIi44cTNLYsOdeOUzj', issueRef: '#2743', fetchQuery: '_r=25', note: 'New confirmation 2026-12-27. Still broken as of 2026-12-31 recheck (validation-failed).' },
  // Added from a separate hourly-loop run's `sample-fresh-showcase-companies.ts
  // --count 15` sweep (2026-12-27) — 2 of the 4 confirmed-broken companies
  // that run found were not already tracked anywhere (exact-string checked
  // against every issue's body and comments, not just GitHub's fuzzy
  // search, per #2330's note on false positives). The other 2
  // (`issue761-verify`, `analytics-dashboard`) are already tracked above.
  // Both recovered 2026-12-31 ~09:5x UTC and, unlike the 5 above, stayed
  // healthy on the ~20:5x UTC recheck too (2 back-to-back runs both healthy)
  // — but a 2027-01-01 ~01:5x UTC recheck (one-shot `_r=25` fetch, then
  // independently re-verified with 2 more serial requests 2s apart against
  // the raw `/api/preview/{chatId}` HTML to rule out a single-request
  // fluke, per this module's own false-positive caution) found BOTH now
  // serving the exact "Preview Unavailable" terminal page too — the same
  // flap that already hit the 5 above has now reached this pair as well.
  { label: 'fndry', chatId: 'Ne1oNTs-AUYrqrgEi3bHI', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 ~09:5x UTC and ~20:5x UTC rechecks (0/4 reliable-failure markers, 94KB real bundle); flapped to BROKEN at 2027-01-01 ~01:5x UTC (confirmed via 2 independent serial re-checks). No longer the exception — now flapping like the 5 above.' },
  { label: 'vela', chatId: 'y8Nx8L4fBQF-HVHb7XLBX', issueRef: '#2743', fetchQuery: '_r=25', note: 'Confirmed broken 2026-12-27; recovered — healthy as of 2026-12-31 ~09:5x UTC and ~20:5x UTC rechecks (0/4 reliable-failure markers, 92KB real bundle); flapped to BROKEN at 2027-01-01 ~01:5x UTC (confirmed via 2 independent serial re-checks). No longer the exception — now flapping like the 5 above.' },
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
