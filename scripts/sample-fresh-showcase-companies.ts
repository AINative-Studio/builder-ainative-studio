/**
 * #2331 — fresh-sample render-correctness sweep, methodology-fixed version.
 *
 * Every prior ad-hoc "sample N fresh companies from /api/showcase" sweep in
 * this loop's history (the chain behind #2330, and likely #2134/#2138/#2245/
 * #2257/#2295-#2298/#2318/#2319) called a bare `GET
 * /api/generation/{chatId}/files` -> `{"files":null}` (HTTP 404) "confirmed
 * broken" on its own. That response is the BY-DESIGN shape for the ~third of
 * companies on the single-file preview path — see
 * `lib/build/single-file-preview-health.ts`'s doc comment. #2330's own
 * re-check found all 6 of that run's "confirmed broken" companies were
 * actually serving a real bundle once checked correctly.
 *
 * This script is the replacement for that ad-hoc methodology: it pulls a
 * random sample straight from the real `/api/showcase` endpoint (so no
 * manually-curated list goes stale) and runs every result through
 * `lib/build/fresh-sample-classifier.ts`, which structurally cannot report
 * "confirmed broken" for a single-file-path company without first checking
 * the real `/api/preview/{chatId}` response.
 *
 * Read-only: only ever issues GET requests against public endpoints. Never
 * mutates ZeroDB, the backlog, or Gitea, and never regenerates anything.
 *
 * Usage:
 *   npx tsx scripts/sample-fresh-showcase-companies.ts [--count N] [--seed S]
 *   BUILDER_BASE_URL=http://localhost:3000 npx tsx scripts/sample-fresh-showcase-companies.ts --count 40
 */

export {}

import {
  classifyFreshSampleCompany,
  shouldEscalateInconclusiveRetry,
  shouldReverifyConfirmedBrokenSingleFile,
} from '../lib/build/fresh-sample-classifier'

// Matches app/api/preview/[id]/route.ts's MAX_RETRIES=20 cutoff, safely past it.
const RETRY_EXHAUSTED_QUERY_PARAM = 25

const BASE_URL = process.env.BUILDER_BASE_URL || 'https://builder.ainative.studio'
const FETCH_TIMEOUT_MS = 15000

interface ShowcaseEntry {
  slug: string
  chatId: string
  createdAt?: string
}

function parseArgs(argv: string[]): { count: number; seed: number } {
  let count = 25
  let seed = Date.now()
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--count' && argv[i + 1]) count = parseInt(argv[++i], 10)
    if (argv[i] === '--seed' && argv[i + 1]) seed = parseInt(argv[++i], 10)
  }
  return { count, seed }
}

// Deterministic-if-seeded PRNG so a run can be reproduced by passing --seed.
function mulberry32(seed: number) {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sample<T>(arr: T[], count: number, rand: () => number): T[] {
  const copy = [...arr]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy.slice(0, count)
}

async function fetchAllShowcaseEntries(): Promise<ShowcaseEntry[]> {
  const res = await fetch(`${BASE_URL}/api/showcase?limit=500`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`GET /api/showcase HTTP ${res.status}`)
  const data = await res.json()
  return (data.entries || []).filter((e: ShowcaseEntry) => !!e.chatId)
}

async function fetchGenerationFilesOnce(
  chatId: string,
): Promise<{ present: boolean; files: Record<string, string> | undefined }> {
  const res = await fetch(`${BASE_URL}/api/generation/${chatId}/files`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (res.status === 404) return { present: false, files: undefined }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  return { present: data.files != null, files: data.files }
}

// #2668: this endpoint's backing store has transient read failures that a
// single bulk-sweep pass misreports as "no files map" for companies that are
// actually on the real multi-file path (confirmed live 2026-12-27 — 3 of
// this script's own "CONFIRMED BROKEN (single-file)" verdicts from one run
// resolved to a real files map and a real rendered bundle on a plain re-fetch
// seconds later). A company genuinely on the single-file preview path 404s
// consistently across retries, so this only costs latency on that
// already-small bucket while fixing false "confirmed broken" verdicts on
// everything else — same fix already applied to
// `showcase-render-health-sweep.ts` for the identical symptom (#2750).
const NO_FILES_RETRY_ATTEMPTS = 3
const NO_FILES_RETRY_DELAY_MS = 1500

// #2778 — the longer pause before the final isolated re-verification of a
// `confirmed_broken_single_file` verdict (see shouldReverifyConfirmedBrokenSingleFile
// call site below). Deliberately longer than NO_FILES_RETRY_DELAY_MS: this
// fires only after the in-fetch retry budget above has already been
// exhausted, so it's specifically trying to outlast an outage that budget
// didn't.
const REVERIFY_DELAY_MS = 3000

async function fetchGenerationFiles(
  chatId: string,
): Promise<{ present: boolean; files: Record<string, string> | undefined }> {
  let last: { present: boolean; files: Record<string, string> | undefined } = {
    present: false,
    files: undefined,
  }
  for (let attempt = 0; attempt <= NO_FILES_RETRY_ATTEMPTS; attempt++) {
    last = await fetchGenerationFilesOnce(chatId)
    if (last.present) return last
    if (attempt < NO_FILES_RETRY_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, NO_FILES_RETRY_DELAY_MS))
    }
  }
  return last
}

async function fetchPreviewHtml(chatId: string, forceRetryExhausted = false): Promise<string | undefined> {
  try {
    const qs = forceRetryExhausted ? `?_r=${RETRY_EXHAUSTED_QUERY_PARAM}` : ''
    const res = await fetch(`${BASE_URL}/api/preview/${chatId}${qs}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    const body = await res.text()
    return body || undefined
  } catch {
    return undefined
  }
}

async function main() {
  const { count, seed } = parseArgs(process.argv.slice(2))
  const rand = mulberry32(seed)

  console.log(`[sample-fresh-showcase-companies] fetching /api/showcase from ${BASE_URL}`)
  const all = await fetchAllShowcaseEntries()
  const picked = sample(all, Math.min(count, all.length), rand)
  console.log(
    `[sample-fresh-showcase-companies] sampled ${picked.length}/${all.length} showcase entries (seed=${seed})`,
  )

  let clean = 0
  let selfHealed = 0
  let confirmedBroken = 0
  let likelyHealthySingleFile = 0
  let inconclusive = 0
  let errored = 0

  for (const entry of picked) {
    const prefix = `  ${entry.slug} (${entry.chatId}):`
    try {
      const { present, files } = await fetchGenerationFiles(entry.chatId)
      // Only fetch the preview page when it's actually needed — i.e. when
      // there's no files map to validate. This is the one branch #2330's
      // methodology skipped; skipping it here is the bug this script fixes.
      const previewHtml = present ? undefined : await fetchPreviewHtml(entry.chatId)
      let result = classifyFreshSampleCompany(present, files, previewHtml)
      let escalated = false

      // #2494: an `inconclusive` single-file verdict on an old-enough entry is
      // usually just the "Preparing your preview…" polling shell, which a real
      // client's own retry loop would have already pushed past MAX_RETRIES.
      // Re-check past that cutoff so this doesn't silently hide a real
      // confirmed_broken_single_file behind "inconclusive" every run.
      if (shouldEscalateInconclusiveRetry(result.verdict, result.isSingleFileFlow, entry.createdAt)) {
        const escalatedHtml = await fetchPreviewHtml(entry.chatId, true)
        const escalatedResult = classifyFreshSampleCompany(present, files, escalatedHtml)
        if (escalatedResult.verdict !== 'inconclusive') {
          result = escalatedResult
          escalated = true
        }
      }

      // #2778 — a "confirmed broken" single-file verdict can still be a
      // false positive from a files-endpoint outage that outlasted
      // `fetchGenerationFiles`'s own retry budget. One more isolated
      // re-fetch, after a longer pause, catches that without risking a
      // false negative on a genuinely single-file-path company (it just
      // 404s again).
      if (shouldReverifyConfirmedBrokenSingleFile(result.verdict)) {
        await new Promise((resolve) => setTimeout(resolve, REVERIFY_DELAY_MS))
        const reverified = await fetchGenerationFiles(entry.chatId)
        if (reverified.present) {
          result = classifyFreshSampleCompany(true, reverified.files, undefined)
        }
      }

      switch (result.verdict) {
        case 'clean':
          clean++
          console.log(`${prefix} CLEAN`)
          break
        case 'self_healed':
          selfHealed++
          console.log(`${prefix} RAW DEFECT, SELF-HEALED — not a live crash`)
          break
        case 'confirmed_broken':
          confirmedBroken++
          console.log(`${prefix} CONFIRMED RENDER-BREAKING (multi-file)`)
          break
        case 'confirmed_broken_single_file':
          confirmedBroken++
          console.log(
            `${prefix} CONFIRMED BROKEN (single-file) — real server-side pre-validation failure page served` +
              (escalated ? ' [resolved via _r retry-escalation past MAX_RETRIES, #2494]' : ''),
          )
          break
        case 'likely_healthy_single_file':
          likelyHealthySingleFile++
          console.log(
            `${prefix} likely healthy (single-file, real bundle served, no reliable failure signal)` +
              (escalated ? ' [resolved via _r retry-escalation past MAX_RETRIES, #2494]' : ''),
          )
          break
        case 'inconclusive':
          inconclusive++
          console.log(`${prefix} INCONCLUSIVE — needs manual re-check, do NOT report as confirmed broken`)
          break
      }
    } catch (e) {
      errored++
      console.log(`${prefix} ERROR ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const total = picked.length
  console.log(
    `[sample-fresh-showcase-companies] summary: clean=${clean} selfHealed=${selfHealed} ` +
      `confirmedBroken=${confirmedBroken} likelyHealthySingleFile=${likelyHealthySingleFile} ` +
      `inconclusive=${inconclusive} errored=${errored} total=${total}`,
  )
  if (confirmedBroken > 0) {
    console.log(
      `[sample-fresh-showcase-companies] ${confirmedBroken} confirmed-broken company(ies) this run — ` +
        `cross-check against existing issues (gh api --paginate 'issues?state=all' + exact-string grep, ` +
        `per #2330's own note that GitHub's fuzzy search gives false-positive dedup matches) before filing new ones.`,
    )
  }
}

main().catch((e) => {
  console.error('[sample-fresh-showcase-companies] fatal error:', e)
  process.exit(1)
})
