/**
 * #2261 follow-up — a committed, reusable version of the ad-hoc sweep that
 * issue ran by hand against every public `/showcase` entry.
 *
 * #2261 ran `completeness-gate.ts`'s raw detectors (`findMissingLocalImports`,
 * `findTruncatedFiles`, `findUndeclaredJsxComponents`, …) directly against
 * each entry's RAW persisted `files` map and reported every hit as a
 * "confirmed render defect". That conflates two different things this
 * repo's own tooling already distinguishes (#2164/#2198/#2220/#2221,
 * `lib/build/render-health-recheck.ts`): a raw generation-quality defect
 * that's still worth fixing via `completeness-backfill.ts --apply` (real,
 * and what #2261 is right to push for), versus a defect that SURVIVES
 * `buildSandpackFiles()`'s self-heal and actually crashes a real visitor's
 * browser (a much smaller, more urgent set). A follow-up comment on #2261
 * this run re-checked 7 of its named repro companies by hand against
 * `checkRenderHealth()` and found all 7 came back `selfHealed`, not
 * `confirmedRenderBreaking` — this script makes that distinction automatic
 * for the FULL showcase, not just a hand-picked handful, so a future run
 * never has to redo that manual cross-check.
 *
 * Read-only: only ever fetches the public `/api/showcase` and
 * `/api/generation/{chatId}/files` endpoints and runs pure detector/self-heal
 * simulation code against the response. Never mutates ZeroDB, the backlog,
 * or Gitea, and needs no credentials.
 *
 * Usage:
 *   npx tsx scripts/showcase-render-health-sweep.ts
 *   BUILDER_BASE_URL=http://localhost:3000 npx tsx scripts/showcase-render-health-sweep.ts
 */

export {}

import { checkRenderHealth } from '../lib/build/render-health-recheck'

const BASE_URL = process.env.BUILDER_BASE_URL || 'https://builder.ainative.studio'
const FETCH_TIMEOUT_MS = 15000
// Polite concurrency cap — this hits a real production API, not a test
// fixture; a full sequential run of ~160 entries is slow but a flood of
// 160 simultaneous requests is an unannounced load spike on someone else's
// service for no real benefit over a few at a time.
const CONCURRENCY = 5

interface ShowcaseEntry {
  slug: string
  chatId: string
  hasCode?: boolean
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as T
}

async function fetchShowcaseEntries(): Promise<ShowcaseEntry[]> {
  const data = await fetchJson<{ entries: ShowcaseEntry[] }>(`${BASE_URL}/api/showcase?limit=500`)
  return data.entries || []
}

async function fetchGenerationFilesOnce(chatId: string): Promise<Record<string, string> | undefined> {
  const res = await fetch(`${BASE_URL}/api/generation/${chatId}/files`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  // A company on the single-file-preview path (no persisted `files` map —
  // it's served from a separate `generatedCode` text blob instead) returns
  // 404 `{files:null}` BY DESIGN here, not as an error (see
  // `app/api/generation/[id]/files/route.ts`'s own doc comment, and #2261's
  // note on this same endpoint). Treat 404 as "no files map", same as a
  // 200 with an empty body — only a genuinely unexpected status throws.
  if (res.status === 404) return undefined
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as { files?: Record<string, string> | null }
  return data.files || undefined
}

// A full ~161-entry sweep at CONCURRENCY=5 was empirically observed (this
// run, 2026-12-26) to report a false "no_files_map" for known-healthy
// flagship companies (e.g. `wrench`) that returned a real files map
// moments later on an isolated single retry with no concurrent load —
// i.e. this endpoint/its backing store has transient failures under even
// modest concurrent polling that a single bulk pass miscounts as a real
// regression. A genuinely no-files-map company (the single-file-preview
// path, by design) 404s consistently across retries, so a short retry
// here only costs latency on that already-small bucket while fixing the
// false positives on everything else.
const NO_FILES_RETRY_ATTEMPTS = 3
const NO_FILES_RETRY_DELAY_MS = 1500

async function fetchGenerationFiles(chatId: string): Promise<Record<string, string> | undefined> {
  for (let attempt = 0; attempt <= NO_FILES_RETRY_ATTEMPTS; attempt++) {
    const files = await fetchGenerationFilesOnce(chatId)
    if (files && Object.keys(files).length > 0) return files
    if (attempt < NO_FILES_RETRY_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, NO_FILES_RETRY_DELAY_MS))
    }
  }
  return undefined
}

/** Runs `tasks` with at most `limit` in flight at once, preserving order of results. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

type Disposition =
  | 'clean'
  | 'self_healed'
  | 'confirmed_render_breaking'
  | 'single_file_flow_uncovered'
  | 'no_files_map'
  | 'error'

interface SweepRow {
  slug: string
  chatId: string
  disposition: Disposition
  detail?: string
}

async function sweepOne(entry: ShowcaseEntry): Promise<SweepRow> {
  if (!entry.hasCode) {
    return { slug: entry.slug, chatId: entry.chatId, disposition: 'no_files_map' }
  }
  try {
    const files = await fetchGenerationFiles(entry.chatId)
    const result = checkRenderHealth(files)
    if (!result.hasFilesMap) {
      return { slug: entry.slug, chatId: entry.chatId, disposition: 'no_files_map' }
    }
    if (result.singleFileFlowUncovered) {
      // #2221 — this function never looks at the separate `generatedCode`
      // blob the single-file preview path actually serves, so a clean/
      // self-healed verdict here says nothing about the real page. Report
      // it as its own bucket rather than folding it into clean/selfHealed.
      return { slug: entry.slug, chatId: entry.chatId, disposition: 'single_file_flow_uncovered' }
    }
    if (result.confirmedRenderBreaking) {
      return {
        slug: entry.slug,
        chatId: entry.chatId,
        disposition: 'confirmed_render_breaking',
        detail:
          `builtMissingImports=${JSON.stringify(result.builtMissingImports)} ` +
          `builtTruncatedFiles=${JSON.stringify(result.builtTruncatedFiles)} ` +
          `builtUndeclaredJsx=${JSON.stringify(result.builtUndeclaredJsx)} ` +
          `builtMissingDefaultExports=${JSON.stringify(result.builtMissingDefaultExports)} ` +
          `builtMissingReactHookImports=${JSON.stringify(result.builtMissingReactHookImports)} ` +
          `builtShadcnFromLucide=${JSON.stringify(result.builtShadcnFromLucide)} ` +
          `builtValidationError=${result.builtValidationError ? JSON.stringify(result.builtValidationError) : 'null'}`,
      }
    }
    if (result.selfHealed) {
      return { slug: entry.slug, chatId: entry.chatId, disposition: 'self_healed' }
    }
    return { slug: entry.slug, chatId: entry.chatId, disposition: 'clean' }
  } catch (e) {
    return {
      slug: entry.slug,
      chatId: entry.chatId,
      disposition: 'error',
      detail: e instanceof Error ? e.message : String(e),
    }
  }
}

// #2773 — the in-fetch retry above (NO_FILES_RETRY_ATTEMPTS) still issues
// every attempt from inside the CONCURRENCY=5 batch, so a chatId stuck
// behind contention on attempt 1 is usually still behind contention on
// attempts 2-4 a few seconds later — the retry burns latency without
// fixing the false positive. A 2026-12-29 run found this had gotten much
// worse than the single-digit false positives #2750 was written for:
// two independent full sweeps both landed on 106-113/161 "no_files_map",
// more than double the 45/161 baseline from 2026-12-21, while 5 isolated
// single-request checks (no concurrency at all) against previously-clean
// flagship companies (wrench, zova, silo, shingle, crumble) each returned
// a real files map on the very first try. So the fix is a second, fully
// serial pass — one chatId at a time, zero concurrency — over only the
// entries the concurrent pass couldn't resolve; a genuinely no-files-map
// (single-file-preview) company still 404s here too, so this only
// reclassifies real false positives.
//
// 2026-12-30 follow-up: a single isolated attempt still isn't always
// enough — a live re-check of `shingle` (a known flagship, hasCode=true)
// came back 404, 404, then 200 across three *serial* requests 2s apart,
// so some false positives survive even zero concurrency and need more
// than one retry to clear. A 15-company sample this run found 5/15
// (shingle, ridgeline-`ZqFUm2`, beanfolk, freightpulse, ember-box) were
// still stably 200 on a plain follow-up curl after this pass had already
// given up and left them as `no_files_map`, while the other 10/15 were
// stably 404 across repeated checks and all already appear in
// `recheck-single-file-previews.ts`'s tracked list — i.e. genuine
// single-file-preview companies, not false positives. So reuse the same
// `fetchGenerationFiles` retry helper (4 attempts, 1.5s apart) here too,
// instead of a single `fetchGenerationFilesOnce` call, to close that gap.
async function reverifyNoFilesMapInIsolation(rows: SweepRow[], entries: ShowcaseEntry[]): Promise<void> {
  const entryByChatId = new Map(entries.map((e) => [e.chatId, e]))
  const candidates = rows.filter((r) => r.disposition === 'no_files_map' && entryByChatId.get(r.chatId)?.hasCode)
  if (candidates.length === 0) return
  console.log(`\n[showcase-render-health-sweep] re-verifying ${candidates.length} no_files_map result(s) one at a time (no concurrency)...`)
  let reclassified = 0
  for (const row of candidates) {
    const files = await fetchGenerationFiles(row.chatId)
    if (!files || Object.keys(files).length === 0) continue
    const result = checkRenderHealth(files)
    if (!result.hasFilesMap) continue
    reclassified++
    if (result.singleFileFlowUncovered) {
      row.disposition = 'single_file_flow_uncovered'
    } else if (result.confirmedRenderBreaking) {
      row.disposition = 'confirmed_render_breaking'
      row.detail =
        `builtMissingImports=${JSON.stringify(result.builtMissingImports)} ` +
        `builtTruncatedFiles=${JSON.stringify(result.builtTruncatedFiles)} ` +
        `builtUndeclaredJsx=${JSON.stringify(result.builtUndeclaredJsx)} ` +
        `builtMissingDefaultExports=${JSON.stringify(result.builtMissingDefaultExports)} ` +
        `builtMissingReactHookImports=${JSON.stringify(result.builtMissingReactHookImports)} ` +
        `builtShadcnFromLucide=${JSON.stringify(result.builtShadcnFromLucide)} ` +
        `builtValidationError=${result.builtValidationError ? JSON.stringify(result.builtValidationError) : 'null'}`
    } else if (result.selfHealed) {
      row.disposition = 'self_healed'
    } else {
      row.disposition = 'clean'
    }
  }
  console.log(`[showcase-render-health-sweep] isolated re-check reclassified ${reclassified}/${candidates.length} false "no_files_map" result(s)`)
}

async function main() {
  const entries = await fetchShowcaseEntries()
  console.log(`[showcase-render-health-sweep] checking ${entries.length} showcase entries against ${BASE_URL}`)

  const rows = await mapWithConcurrency(entries, CONCURRENCY, sweepOne)
  await reverifyNoFilesMapInIsolation(rows, entries)

  const byDisposition = new Map<Disposition, SweepRow[]>()
  for (const row of rows) {
    const bucket = byDisposition.get(row.disposition) ?? []
    bucket.push(row)
    byDisposition.set(row.disposition, bucket)
  }

  const confirmedBreaking = byDisposition.get('confirmed_render_breaking') ?? []
  if (confirmedBreaking.length > 0) {
    console.log(`\n${confirmedBreaking.length} entries CONFIRMED render-breaking (survive self-heal):`)
    for (const row of confirmedBreaking) {
      console.log(`  ${row.slug} (${row.chatId}): ${row.detail}`)
    }
  }

  console.log('\n[showcase-render-health-sweep] summary:')
  const order: Disposition[] = [
    'clean',
    'self_healed',
    'confirmed_render_breaking',
    'single_file_flow_uncovered',
    'no_files_map',
    'error',
  ]
  for (const d of order) {
    console.log(`  ${d}: ${(byDisposition.get(d) ?? []).length}`)
  }
  console.log(`  total: ${rows.length}`)
}

main().catch((e) => {
  console.error('[showcase-render-health-sweep] fatal error:', e)
  process.exit(1)
})
