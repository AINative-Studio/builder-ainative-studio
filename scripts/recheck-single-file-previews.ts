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
  note?: string
}

/**
 * Companies confirmed, via `GET /api/generation/{chatId}/files` returning
 * 404 `{files:null}`, to be on the single-file preview path — sampled fresh
 * from a random 25-company showcase pull (#2226). All 9 came back `HTTP 200`
 * with a real bundle and no reliable broken-build signal on 2026-11-24.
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
  // Confirmed BROKEN (retries-exhausted "Preview Unavailable" terminal page,
  // real chat ids from this loop's own live sampling, 2026-11-30) — the
  // single-signal checkSingleFilePreviewHealth previously had no way to
  // recognize this shape at all (see that module's doc comment), so these
  // were misreported as merely "inconclusive" in every prior sweep.
  {
    label: 'a-waitlist-landing-page-for-a-premium-coffee',
    chatId: 'O--VwEOMHsMreNsqWQ-Pn',
    issueRef: '#2245',
    note: 'Same chat_id #2245 already named as one of its own two root-cause repro cases.',
  },
  { label: 'cody-final-verify-760b', chatId: '7mFvBJ--dcZSJHgIEYg5t', issueRef: '#2245' },
  { label: 'saas-pricing-page', chatId: '4MDi2dImsZkZKUkHQbQmV', issueRef: '#2245' },
  { label: 'saas-landing-page', chatId: 'xHwI2DuPcL7x9otyI6a-m', issueRef: '#2245' },
]

// `?_r=` rides past the route's own retry-count gate (MAX_RETRIES=20 as of
// `app/api/preview/[id]/route.ts`) in a single request instead of waiting
// through ~20 real meta-refresh cycles (~60s) a browser would take to get
// there. This is a pure read of current state, not a speed-up of anything:
// if `content` already exists the route serves it unconditionally regardless
// of `_r`, so a genuinely-healthy or still-generating-but-recoverable company
// renders identically either way — only a company truly stuck forever (no
// content at any `_r`) reaches the real terminal "Preview Unavailable" page
// this fetch needs to see to tell the two apart (#2245 repro, 2026-11-30).
const RETRY_PARAM_PAST_MAX = 25

async function fetchPreviewHtml(chatId: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/preview/${chatId}?_r=${RETRY_PARAM_PAST_MAX}`, {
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
      const html = await fetchPreviewHtml(company.chatId)
      const result = checkSingleFilePreviewHealth(html)
      if (result.brokenServerSide) {
        confirmedBroken++
        console.log(`${prefix} CONFIRMED BROKEN — real server-side terminal failure page served (${result.reason})`)
      } else if (result.looksLikeRealBundle) {
        healthy++
        console.log(`${prefix} no reliable broken-build signal (real bundle served) — NOT full browser confirmation, see module doc`)
      } else {
        inconclusive++
        console.log(`${prefix} INCONCLUSIVE — response didn't match either known shape, inspect manually`)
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
