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
  note?: string
  /**
   * Optional raw query string (no leading `?`) to send with the fetch — use
   * `_r=20` (or higher) to request the route's retry-budget-exhausted state
   * directly in one shot, instead of a bare fetch landing on `_r=0`'s
   * transient "Preparing your preview…" page every time (which reads as
   * inconclusive, not retriesExhaustedNoContent — see
   * single-file-preview-health.ts's doc comment).
   */
  fetchQuery?: string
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
  {
    label: 'a-waitlist-landing-page-for-a-premium-coffee (coffee-waitlist)',
    chatId: 'O--VwEOMHsMreNsqWQ-Pn',
    fetchQuery: '_r=21',
    note:
      '#2245 — confirmed live 2026-11-29 at ?_r=21 (past MAX_RETRIES=20): content never resolves, terminal "Preview Unavailable" page served. #2245 is open; PR #2246 (query-limit raise) is unmerged/unverified against this specific repro.',
  },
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
  let retriesExhausted = 0
  let inconclusive = 0
  let errored = 0

  for (const company of TRACKED_COMPANIES) {
    const prefix = `  ${company.label} (${company.chatId}):`
    try {
      const html = await fetchPreviewHtml(company.chatId, company.fetchQuery)
      const result = checkSingleFilePreviewHealth(html)
      if (result.brokenServerSide) {
        confirmedBroken++
        console.log(`${prefix} CONFIRMED BROKEN — real server-side pre-validation failure page served`)
      } else if (result.retriesExhaustedNoContent) {
        retriesExhausted++
        console.log(
          `${prefix} CONFIRMED BROKEN — retry budget exhausted, generation content never persisted (Preview Unavailable page)`,
        )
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
    `[recheck-single-file-previews] summary: healthy=${healthy} confirmedBroken=${confirmedBroken} retriesExhausted=${retriesExhausted} inconclusive=${inconclusive} errored=${errored} total=${TRACKED_COMPANIES.length}`,
  )
}

main()
