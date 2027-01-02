/**
 * ZeroDB Persistent Store for Builder
 *
 * Stores generated previews and showcase entries in ZeroDB NoSQL tables.
 * Survives server restarts, deploys, and scaling events.
 *
 * Project: AINative Builder (5dfbc60c-7463-4e21-ac68-9bbe536f9adf)
 * Table: generations
 */

import { isQualityApp } from '@/lib/showcase-quality'

const ZERODB_API = 'https://api.ainative.studio/api'
// Use env var for project ID — different keys have different projects
const PROJECT_ID = process.env.ZERODB_PROJECT_ID || '5dfbc60c-7463-4e21-ac68-9bbe536f9adf'
const TABLE_NAME = 'generations'

function getApiKey(): string {
  return process.env.ZERODB_API_KEY || ''
}

// #2806 — lib/zerodb-store.ts used to send every request with an empty
// X-API-Key when ZERODB_API_KEY wasn't set, rather than skipping the call.
// The API logged each of those as a refusal-by-address (~50,500/week on this
// table alone), burying real problems in noise without this process (or
// whatever calls it without the key configured) ever finding out its calls
// were doing nothing. Warn once per process — not once per call, which would
// just reproduce the same log-spam shape — then skip the network request
// entirely: it was never going to succeed without a key.
let loggedMissingKeyOnce = false

async function zerodbRequest(
  method: string,
  path: string,
  body?: any,
  opts: { timeoutMs?: number; retries?: number } = {},
): Promise<any> {
  if (!getApiKey()) {
    if (!loggedMissingKeyOnce) {
      loggedMissingKeyOnce = true
      console.warn(
        '[ZeroDB] ZERODB_API_KEY is not set — skipping all ZeroDB requests for this process instead of sending them unauthenticated (#2806).',
      )
    }
    return null
  }

  const url = `${ZERODB_API}${path}`
  // ZeroDB list/query responses on the generations table can take 6–19s
  // (large payloads), so default generously. Reads also retry once to absorb
  // intermittent 401s / 30s timeouts (tracked in issue #58).
  const timeoutMs = opts.timeoutMs ?? 12_000
  const retries = opts.retries ?? 0

  let lastErr: unknown = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'X-API-Key': getApiKey(),
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        console.warn(
          `[ZeroDB] ${method} ${path} failed (attempt ${attempt + 1}/${retries + 1}): ${res.status} ${text.substring(0, 100)}`,
        )
        // Retry on transient server/auth flakes; give up on client errors that won't change.
        if (attempt < retries && (res.status === 401 || res.status === 429 || res.status >= 500)) {
          continue
        }
        return null
      }
      return await res.json()
    } catch (e) {
      lastErr = e
      console.warn(
        `[ZeroDB] ${method} ${path} threw (attempt ${attempt + 1}/${retries + 1}): ${(e as Error)?.name || e}`,
      )
      // Retry on timeout / network errors.
    }
  }
  if (lastErr) throw lastErr
  return null
}

/**
 * Max serialized size of the multi-file map persisted alongside generatedCode
 * (#333). ZeroDB rows have a practical size ceiling — beyond ~800KB we skip the
 * files map (with a logged note) rather than risk failing the whole row write.
 */
const MAX_FILES_JSON_BYTES = 800_000

/**
 * Save a generation to ZeroDB (fire-and-forget)
 */
export async function saveGeneration(data: {
  chatId: string
  prompt: string
  generatedCode: string
  model: string
  codeLength: number
  category?: string
  title?: string
  isShowcase?: boolean
  ssrHtml?: string
  /** Parsed multi-file map (#333) — persisted as files_json so the Sandpack
   *  path works from the durable store, not just the live SSE stream. */
  files?: Record<string, string>
  /**
   * Real bug found live (Meridian, 2026-09-10): the in-memory preview store
   * (lib/preview-store.ts) DOES carry designSystemId, but this durable ZeroDB
   * record never did — so any request whose GET /api/preview/[id] landed on
   * a DIFFERENT Railway replica than the one that ran the generation (the
   * in-memory store is per-process, confirmed via this file's own multi-
   * instance deployment) fell through to THIS restore path, which silently
   * discarded the chosen design system even though it was correctly chosen
   * at generation time. Persisted here so a cross-replica restore is
   * design-system-correct too, not just code-correct.
   */
  designSystemId?: string
  /** Post-generation design conformance result (builder#751) — whether the
   *  generated code actually used the chosen design system's real palette.
   *  See lib/build/design-conformance.ts. Persisted alongside designSystemId
   *  so a dashboard reading a past generation's row (not just a founder
   *  watching it build live over SSE) can surface it too. */
  designConformanceStatus?: 'pass' | 'partial' | 'fail'
  /** See lib/generation-persist.ts's PersistInput.modelDowngraded (builder#2775):
   *  whether the SSE stream announced a Claude/Bedrock generation that actually
   *  failed and silently fell through to the AINative fallback model. */
  modelDowngraded?: boolean
}): Promise<boolean> {
  try {
    const row: Record<string, any> = {
      chat_id: data.chatId,
      prompt: data.prompt,
      generated_code: data.generatedCode,
      model: data.model,
      code_length: data.codeLength,
      category: data.category || 'general',
      title: data.title || '',
      is_showcase: data.isShowcase || false,
      created_at: new Date().toISOString(),
    }
    if (data.ssrHtml) row.ssr_html = data.ssrHtml
    if (data.designSystemId) row.design_system_id = data.designSystemId
    if (data.designConformanceStatus) row.design_conformance_status = data.designConformanceStatus
    if (data.modelDowngraded) row.model_downgraded = true
    if (data.files && Object.keys(data.files).length > 0) {
      try {
        const filesJson = JSON.stringify(data.files)
        if (filesJson.length <= MAX_FILES_JSON_BYTES) {
          row.files_json = filesJson
        } else {
          console.warn(
            `[ZeroDB] files map for ${data.chatId} is ${filesJson.length}B > ${MAX_FILES_JSON_BYTES}B — skipping durable files persist (row size limit); generated_code blob still saved`,
          )
        }
      } catch {
        /* unserializable files map — persist the code without it */
      }
    }

    // Real bug found live (builder#673): this call passed NO retry options,
    // so a single transient 401/429/5xx or timeout meant the generation's
    // code was NEVER durably persisted — permanently, since nothing else
    // ever retries this write. Confirmed live: chili-crate-product's real,
    // successful generation existed only in the in-memory preview store;
    // the durable `generations` table had zero rows for it, hours later.
    // One retry (zerodbRequest's own built-in backoff) turns a single
    // transient failure into a successful save instead of a silent, total
    // loss of the generation.
    const result = await zerodbRequest(
      'POST',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows`,
      { row_data: row },
      { retries: 1 },
    )

    if (result) {
      console.log(`[ZeroDB] Saved generation ${data.chatId} (${data.codeLength} chars)`)
      return true
    }
    // Loud, not console.warn: a generation that reaches here is genuinely
    // unrecoverable — no other path in this codebase ever retries this
    // specific write, so this is the last chance to make the loss visible
    // (builder#673's "silently and permanently loses the generation's
    // durable copy, with zero retry and zero alerting").
    console.error(`[ZeroDB] PERSIST FAILURE — generation ${data.chatId} (${data.codeLength} chars) was NOT saved to the durable store after retry. This generation exists only in-memory and will be lost on restart/replica-switch.`)
    return false
  } catch (e) {
    console.error(`[ZeroDB] PERSIST FAILURE (threw) — generation ${data.chatId} (${data.codeLength} chars) was NOT saved:`, e)
    return false
  }
}

/**
 * Load a generation by chatId from ZeroDB
 */
export async function loadGeneration(chatId: string): Promise<{
  prompt: string
  generatedCode: string
  ssrHtml?: string
  /** Durable multi-file map (#333), when one was persisted. */
  files?: Record<string, string> | null
  /** The founder's chosen design system id, when one was persisted (2026-09-10 fix). */
  designSystemId?: string
  /** Post-generation design conformance result, when one was persisted (builder#751). */
  designConformanceStatus?: 'pass' | 'partial' | 'fail'
  /** Whether this generation was announced as Claude/Bedrock but actually fell
   *  back to the AINative model (builder#2775), when that was recorded. */
  modelDowngraded?: boolean
} | null> {
  try {
    // Use ZeroDB query endpoint with server-side filtering by chat_id.
    //
    // Real bug found live (younova and others, 2026-11-13): saveGeneration()
    // always APPENDS a new row per turn for a given chat_id — it never
    // updates one in place (see its own comment above) — so any chat with
    // more than one saved turn (a regenerate, an edit, a retry) has MULTIPLE
    // rows sharing the same chat_id. This call used to fetch only `limit: 1`
    // with no sort, trusting the query endpoint to hand back the LATEST row.
    // It doesn't: loadChatHistory (below), which hits this exact same table
    // with the exact same chat_id filter, already has to sort its results by
    // created_at client-side for this reason — proof the endpoint gives no
    // ordering guarantee. With `limit: 1`, an early/incomplete turn's row
    // (e.g. one saved before a later regeneration actually produced real
    // code) could be the one returned, while a real, later generation for
    // the same chat_id is sitting in a row this call never sees — serving a
    // permanently stale or empty preview even though good code exists.
    // Fetch a window of rows instead and keep the newest by created_at, same
    // as loadChatHistory.
    // #2138 — this query has no server-side order-by, so for a chat_id with
    // MORE rows than `limit`, which rows come back is undefined (see the
    // "no ordering guarantee" comment above) — a real, older quality row
    // could simply be excluded from the fetched set entirely, indistinguishable
    // from "this chat never produced code." loadChatHistory() below reads this
    // exact same table with this exact same filter and already uses the same
    // limit; kept in sync here too, removing an unexplained asymmetry between
    // the two.
    // #2245 — graintrack and a-waitlist-landing-page-for-a-premium-coffee
    // (#2134's own named repros) are STILL permanently "Preview Unavailable"
    // three days after #2134/#2138 shipped, with the same symptom shape —
    // strong evidence these two chat_ids simply have more rows than the old
    // `limit: 100` window, so the real quality row never entered the fetched
    // set at all (the exposure this function's own comment already flagged
    // as open). Raised to 500 to match the limit several sibling call sites
    // against this exact `/query` endpoint already use without issue
    // (referral.ts's MAX_LOAD_REFERRALS, visitor-metrics.ts,
    // waitlist-metrics.ts) — not a guess at an arbitrary new number. This
    // narrows but does not eliminate the exposure window (a chat_id with
    // >500 rows still has it) — a real fix still needs a server-side sort
    // before the limit, if the ZeroDB query API supports one. The warning
    // below leaves a breadcrumb so a future run with ZeroDB access can tell
    // whether a given chat_id is still being truncated.
    const GENERATION_QUERY_LIMIT = 500
    const result = await zerodbRequest(
      'POST',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/query`,
      { filters: { chat_id: chatId }, limit: GENERATION_QUERY_LIMIT }
    )

    const fetchedRows = result?.data || []
    if (fetchedRows.length === GENERATION_QUERY_LIMIT) {
      console.warn(
        `[ZeroDB] loadGeneration(${chatId}) fetched exactly the ${GENERATION_QUERY_LIMIT}-row limit — this chat_id may have MORE rows than were returned, and a real quality row could be sitting outside this window (#2245).`,
      )
    }
    const rows = fetchedRows
      .map((r: any) => r.row_data || r)
      .sort((a: any, b: any) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
    if (rows.length > 0) {
      // Prefer the newest row that actually has real generated content.
      // saveGeneration() always APPENDS, even on a failed/aborted turn (no
      // "don't save if empty" guard) — so a later retry or edit for the same
      // chat_id can persist an empty/blank row. Blindly trusting the newest
      // timestamp (the #2001 fix above) would then shadow a real, earlier
      // generation with that empty later row, reproducing the exact
      // permanent "Preview Unavailable" symptom #2000 was filed over — live-
      // confirmed still happening post-#2001 for #2000's own repro chat_ids
      // (younova, me-vC5htD, candor, graintrack all still 404 on this route
      // as of 2026-11-14, a day after #2001 deployed). Fall back through
      // older rows until one has non-empty generated_code; if every row for
      // this chat_id is empty, keep the prior behavior (use the newest) so
      // nothing regresses for a chat that genuinely never produced code.
      //
      // #2134 — that "non-empty" bar is weaker than real-world junk: a later
      // turn's row can be non-empty (`trim().length > 0`) without being a
      // real app at all (a short failed-retry error string, an aborted
      // edit's partial reply) — confirmed live for 2/25 sampled showcase
      // entries (graintrack, a-waitlist-landing-page-for-a-premium-coffee),
      // both still showcase-eligible (proving a real, ≥2000-char row exists
      // for that chat_id — app/api/showcase/route.ts's `hasCode` gate
      // requires isQualityApp() to have passed on SOME row) yet permanently
      // "Preview Unavailable" live, because a newer short junk row passed
      // the old `hasContent` check and shadowed the real generation beneath
      // it — the exact #2000 failure shape, one step short of what that fix
      // covered. First pass now prefers a row clearing the SAME bar
      // showcase already uses (isQualityApp — length >= 2000 + structural
      // check) before falling back to the weaker non-empty check, so a
      // short junk row can never outrank a real generation sitting right
      // below it. The weaker fallback stays as the last resort so a chat
      // that only ever produced a short (but genuinely real) single-file
      // app still restores instead of regressing to null.
      const hasContent = (r: any) => typeof r.generated_code === 'string' && r.generated_code.trim().length > 0
      const isQuality = (r: any) => hasContent(r) && isQualityApp(r.generated_code, chatId)
      let row = rows[rows.length - 1]
      let picked = false
      for (let i = rows.length - 1; i >= 0; i--) {
        if (isQuality(rows[i])) {
          row = rows[i]
          picked = true
          break
        }
      }
      if (!picked) {
        for (let i = rows.length - 1; i >= 0; i--) {
          if (hasContent(rows[i])) {
            row = rows[i]
            break
          }
        }
      }
      console.log(`[ZeroDB] Loaded generation ${chatId} (${row.code_length || '?'} chars)`)
      // Rehydrate the durable files map (#333) — tolerate absent/corrupt JSON.
      let files: Record<string, string> | null = null
      if (typeof row.files_json === 'string' && row.files_json.length > 0) {
        try {
          const parsed = JSON.parse(row.files_json)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) files = parsed
        } catch {
          /* corrupt files_json — the generated_code blob is still usable */
        }
      }
      return {
        prompt: row.prompt,
        generatedCode: row.generated_code,
        ssrHtml: row.ssr_html,
        files,
        designSystemId: row.design_system_id || undefined,
        designConformanceStatus: row.design_conformance_status || undefined,
        modelDowngraded: row.model_downgraded === true ? true : undefined,
      }
    }
    return null
  } catch (e) {
    console.warn('[ZeroDB] Load failed:', e)
    return null
  }
}

/**
 * Load the full turn-by-turn history for one chat thread from the durable
 * `generations` table (builder chat persistence fix, 2026-09-13).
 *
 * Real gap: saveGeneration already appends one row per turn (prompt +
 * generated_code) for a given chat_id — it's genuinely durable — but nothing
 * ever read back MORE than the single latest row (loadGeneration uses
 * limit: 1). So the moment the in-memory lib/preview-store.ts Map was empty
 * (any redeploy, restart, or a request landing on a different Railway
 * replica than the one that ran the generation — this is a multi-instance
 * deployment), a chat's message history and continuation context vanished
 * even though every turn's data still existed in ZeroDB. This reconstructs
 * the same `messages` shape lib/preview-store.ts's ChatData carries, oldest
 * row first, from the durable rows that already exist.
 */
export async function loadChatHistory(chatId: string): Promise<{
  messages: Array<{ id: string; role: 'user' | 'assistant'; content: string }>
  createdAt: string
  name?: string
  designSystemId?: string
  designConformanceStatus?: 'pass' | 'partial' | 'fail'
} | null> {
  if (!chatId) return null
  try {
    // #2245 — kept in sync with loadGeneration()'s own query limit above
    // (raised 100 → 500) so the two sibling functions reading this same
    // table/filter don't drift back into the asymmetry #2138 already fixed
    // once.
    const CHAT_HISTORY_QUERY_LIMIT = 500
    const result = await zerodbRequest(
      'POST',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/query`,
      { filters: { chat_id: chatId }, limit: CHAT_HISTORY_QUERY_LIMIT },
      { retries: 1 },
    )
    const rows: any[] = result?.data || []
    if (rows.length === CHAT_HISTORY_QUERY_LIMIT) {
      console.warn(
        `[ZeroDB] loadChatHistory(${chatId}) fetched exactly the ${CHAT_HISTORY_QUERY_LIMIT}-row limit — this chat_id may have more turns than were returned (#2245).`,
      )
    }
    const parsed = rows
      .map((r) => r.row_data || r)
      .filter((rd) => rd && rd.chat_id === chatId)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
    if (!parsed.length) return null

    const messages: Array<{ id: string; role: 'user' | 'assistant'; content: string }> = []
    parsed.forEach((rd, i) => {
      if (rd.prompt) {
        messages.push({ id: `${chatId}-user-${i}`, role: 'user', content: String(rd.prompt) })
      }
      if (rd.generated_code) {
        messages.push({ id: `${chatId}-assistant-${i}`, role: 'assistant', content: String(rd.generated_code) })
      }
    })
    if (!messages.length) return null

    const first = parsed[0]
    const last = parsed[parsed.length - 1]
    return {
      messages,
      createdAt: String(first.created_at || new Date().toISOString()),
      name: first.title || (first.prompt ? String(first.prompt).slice(0, 50) : undefined),
      designSystemId: last.design_system_id || undefined,
      designConformanceStatus: last.design_conformance_status || undefined,
    }
  } catch (e) {
    console.warn('[ZeroDB] loadChatHistory failed:', (e as Error)?.name || e)
    return null
  }
}

/**
 * List showcase entries from ZeroDB
 */
export async function listShowcaseEntries(limit = 50): Promise<any[]> {
  try {
    const result = await zerodbRequest(
      'GET',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows?limit=${limit}&filter_is_showcase=true`
    )
    return (result?.data || []).map((r: any) => r.row_data || r)
  } catch (e) {
    console.warn('[ZeroDB] List showcase failed:', e)
    return []
  }
}

/**
 * List all generations (for showcase community section).
 *
 * The ZeroDB list endpoint is slow (6–19s) and intermittently fails (issue #58),
 * which used to blank the showcase ~75% of loads. To stay resilient we:
 *  - cache the last successful result (per limit) for CACHE_TTL_MS, and
 *  - serve the last-known-good result if a fresh fetch fails.
 *
 * The cache is process-local; a single warm instance keeps the showcase up even
 * while ZeroDB is flaky. Stale-but-present always beats empty.
 */
const CACHE_TTL_MS = 60_000
type GenCacheEntry = { rows: any[]; fetchedAt: number }
const genCache = new Map<number, GenCacheEntry>()

// #2188 raised this default from 1000 to 5000, reasoning that 5000 "matches
// the ceiling already used elsewhere in this codebase" (lib/build/anon-drafts.ts,
// lib/poppy/conversations.ts, app/api/admin/funnel-summary/route.ts). That
// premise was wrong: api.ainative.studio's own public OpenAPI spec
// (GET /api/v1/projects/{id}/database/tables/{table}/rows) declares `limit`'s
// real schema as `{maximum: 1000, minimum: 1, default: 100}` — there is no
// 5000 ceiling anywhere on this endpoint, in this table or any other. Every
// `limit=5000` call has been 422ing in production since #2228 deployed
// (confirmed live via Railway deploy logs), and since 422 is a client error
// zerodbRequest's retry logic correctly does NOT retry it — so the call
// fails immediately and every caller silently got `[]`/stale-cache instead
// of rows. Live impact confirmed: /api/showcase's gallery dropped from ~163
// entries to 11. Reverting to 1000 (the real, confirmed-correct ceiling) to
// stop the active breakage. This does NOT re-fix #2188's original concern
// (rows past 1000 are still invisible as the table grows) — see
// `listAllGenerations()` below, which closes that gap with real `skip`-based
// pagination for the callers that actually need the whole table rather than
// a bounded page.
export async function listGenerations(limit = 1000): Promise<any[]> {
  const cached = genCache.get(limit)
  const now = Date.now()
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.rows
  }

  try {
    const result = await zerodbRequest(
      'GET',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows?limit=${limit}`,
      undefined,
      { timeoutMs: 25_000, retries: 1 },
    )
    // Filter to showcase-flagged rows CLIENT-SIDE. The ZeroDB
    // `filter_is_showcase=true` query param is not honored by the API (returns
    // all rows), so without this the gallery showed EVERY generation regardless
    // of is_showcase — apps flagged is_showcase=false (validation failures,
    // crashing apps) still appeared, and the persist-time `isShowcase` gate had
    // no visible effect. `is_showcase === false` is excluded; legacy rows with
    // the field absent are kept (backwards-compatible). (builder#191)
    const rows = (result?.data || [])
      .map((r: any) => r.row_data || r)
      .filter((rd: any) => rd?.is_showcase !== false)
    if (rows.length > 0) {
      genCache.set(limit, { rows, fetchedAt: now })
      return rows
    }
    // Empty/failed fetch — fall back to last-known-good rather than blanking.
    if (cached) {
      console.warn('[ZeroDB] List generations empty; serving cached rows')
      return cached.rows
    }
    return rows
  } catch (e) {
    console.warn('[ZeroDB] List generations failed:', (e as Error)?.name || e)
    if (cached) {
      console.warn('[ZeroDB] Serving stale cached generations after error')
      return cached.rows
    }
    return []
  }
}

// #2188's real fix: the `generations` table is append-only, has no server-side
// order-by, and `rows?limit=N` is a flat, un-cursored window into however the
// server happens to return rows — NOT guaranteed to be the newest N. A single
// capped fetch (whether limit is 1000 or 5000) can therefore miss real rows —
// including brand-new ones — once the table outgrows one page. Pages through
// with `skip`, the same `?limit=N&skip=page*N` convention already proven
// against this same rows API on sibling tables (lib/build/app-registry.ts's
// `fetchAllRegistryRowsUncached()`, lib/build/loop-enrollment.ts's
// `fetchAllRows()`). Capped at MAX_GENERATIONS_PAGES so a pathological table
// size still can't make a sweep run indefinitely.
//
// Only for callers that actually want the WHOLE table (the showcase gallery,
// the unregistered-company `/build/{slug}` fallback, and the two backfill
// sweeps) — `listGenerations(limit)` above is untouched and keeps its single-
// page behavior for callers like `app/api/chats/route.ts` that explicitly
// want a small, bounded page (`limit: 50`), not a full-table scan.
const GENERATIONS_PAGE_SIZE = 1000
const MAX_GENERATIONS_PAGES = 50
const allGenCache = new Map<string, GenCacheEntry>()
const ALL_GEN_CACHE_KEY = 'all'

async function fetchAllGenerationRowsUncached(): Promise<{ rows: any[]; ok: boolean }> {
  const all: any[] = []
  for (let page = 0; page < MAX_GENERATIONS_PAGES; page++) {
    const skip = page * GENERATIONS_PAGE_SIZE
    const result = await zerodbRequest(
      'GET',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows?limit=${GENERATIONS_PAGE_SIZE}&skip=${skip}`,
      undefined,
      { timeoutMs: 25_000, retries: 1 },
    )
    if (result === null) {
      // zerodbRequest already retried transient failures. On page 0 this
      // matches listGenerations()'s own long-standing posture (a failed GET
      // reads as "no rows", not an error). On a LATER page it's a real
      // failure mid-scan, so report ok:false — not a silently-partial table —
      // so listAllGenerations() prefers its cache over serving a truncated
      // read as if it were the whole table.
      return { rows: all, ok: page === 0 }
    }
    const rows = (result?.data || []) as any[]
    all.push(...rows)
    if (rows.length < GENERATIONS_PAGE_SIZE) break
  }
  return { rows: all, ok: true }
}

/**
 * Same filtering/caching/stale-on-failure resilience as `listGenerations()`,
 * but reads the ENTIRE table (bounded by MAX_GENERATIONS_PAGES) instead of a
 * single page — see the pagination comment above. Use this wherever the
 * caller's intent is "every showcase-eligible generation," not "a page of
 * them."
 */
export async function listAllGenerations(): Promise<any[]> {
  const cached = allGenCache.get(ALL_GEN_CACHE_KEY)
  const now = Date.now()
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.rows
  }

  try {
    const { rows: rawRows, ok } = await fetchAllGenerationRowsUncached()
    const rows = rawRows.map((r: any) => r.row_data || r).filter((rd: any) => rd?.is_showcase !== false)
    if (ok && rows.length > 0) {
      allGenCache.set(ALL_GEN_CACHE_KEY, { rows, fetchedAt: now })
      return rows
    }
    if (cached) {
      console.warn('[ZeroDB] List all generations empty/incomplete; serving cached rows')
      return cached.rows
    }
    return ok ? rows : []
  } catch (e) {
    console.warn('[ZeroDB] List all generations failed:', (e as Error)?.name || e)
    if (cached) {
      console.warn('[ZeroDB] Serving stale cached all-generations after error')
      return cached.rows
    }
    return []
  }
}

/**
 * Remove a generation from the public showcase (#2295/#2296/#2297/#2298/etc. —
 * confirmed-broken companies cluttering the public gallery). Sets
 * `is_showcase: false` on the row(s) by `chat_id` rather than deleting or
 * regenerating it — listGenerations()'s own filter already excludes
 * `is_showcase === false`, so this takes effect as soon as the cache clears.
 *
 * #2402-recurrence (2026-12-13): saveGeneration() always APPENDS a new row
 * per turn for a given chat_id (documented at length above loadGeneration's
 * own query) — a chat_id with more than one saved turn (a regenerate, an
 * edit, a retry) has MULTIPLE rows sharing it. This function used to fetch
 * the row window and `.find()` the FIRST match, flip `is_showcase` on only
 * that ONE row, and stop. `issue761-verify-1789436972572-Zx--3q` — one of
 * #2402's own named/corroborated repros, supposedly remediated by that
 * issue's closing cleanup — was confirmed STILL live in `/api/showcase`
 * (`hasCode: true`) and still permanently "Preview Unavailable" a day after
 * that cleanup ran: the one row `.find()` happened to hit (no ordering
 * guarantee on this table, same caveat `loadGeneration`/`listGenerations`
 * already document) got hidden, while another, still-`is_showcase`-
 * true/undefined row for the SAME chat_id remained — and
 * `combineAndDedupeShowcase` only needs ONE visible row per chat_id to keep
 * surfacing it. Now updates EVERY row for the chat_id, not just the first,
 * and only reports success once all of them are confirmed hidden.
 *
 * None of the confirmed-broken companies found during this cleanup were
 * claimed/paying customers (checked against builder_app_registry's plan/
 * claimedAt fields) — this only ever hides a row from the public showcase,
 * it does not touch the underlying generated app, which stays reachable by
 * anyone who already has its direct /build/{slug} link.
 */
export async function hideFromShowcase(
  chatId: string,
  options: { dryRun?: boolean } = {},
): Promise<boolean> {
  const id = (chatId || '').trim()
  if (!id) return false
  try {
    const result = await zerodbRequest(
      'GET',
      `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows?limit=1000`,
      undefined,
      { timeoutMs: 25_000, retries: 1 },
    )
    const rows = (result?.data || []).filter((r: any) => r?.row_data?.chat_id === id && r?.row_id)
    if (rows.length === 0) {
      console.warn(`[ZeroDB] hideFromShowcase: no generation row found for chat_id ${id}`)
      return false
    }
    if (options.dryRun) {
      console.log(
        `[ZeroDB] hideFromShowcase (dry run): would set is_showcase:false on ${rows.length} row(s) for chat_id ${id}`,
      )
      return true
    }
    const results = await Promise.all(
      rows.map((row: any) =>
        zerodbRequest(
          'PUT',
          `/v1/projects/${PROJECT_ID}/database/tables/${TABLE_NAME}/rows/${row.row_id}`,
          { row_data: { ...row.row_data, is_showcase: false } },
          { retries: 1 },
        ),
      ),
    )
    const allUpdated = results.every(Boolean)
    if (allUpdated) {
      genCache.clear()
    } else {
      console.warn(
        `[ZeroDB] hideFromShowcase: only ${results.filter(Boolean).length}/${rows.length} row(s) updated for chat_id ${id} — it may still be visible in the showcase`,
      )
    }
    return allUpdated
  } catch (e) {
    console.warn('[ZeroDB] hideFromShowcase failed:', (e as Error)?.name || e)
    return false
  }
}

// ============================================================
// RLHF FEEDBACK — stored in ZeroDB (survives deploys)
// ============================================================

const RLHF_TABLE = 'rlhf_feedback'

/**
 * Submit RLHF feedback for a generation (thumbs up/down)
 */
export async function submitRLHFFeedback(data: {
  chatId: string
  rating: number         // 1-5 (1=thumbs down, 5=thumbs up)
  feedback?: string      // optional text
  prompt?: string        // the original prompt
  model?: string         // which model generated it
  theme?: string         // which theme was used
  codeLength?: number    // length of generated code
  passedValidation?: boolean
}): Promise<boolean> {
  try {
    const row = {
      chat_id: data.chatId,
      rating: data.rating,
      feedback_text: data.feedback || '',
      prompt: data.prompt || '',
      model: data.model || '',
      theme: data.theme || '',
      code_length: data.codeLength || 0,
      passed_validation: data.passedValidation !== false,
      created_at: new Date().toISOString(),
    }

    const result = await zerodbRequest(
      'POST',
      `/v1/projects/${PROJECT_ID}/database/tables/${RLHF_TABLE}/rows`,
      { row_data: row }
    )

    if (result) {
      console.log(`[RLHF] Feedback saved: chatId=${data.chatId} rating=${data.rating}`)
      return true
    }
    return false
  } catch (e) {
    console.warn('[RLHF] Feedback save failed:', e)
    return false
  }
}

/**
 * Log a generation event for RLHF tracking
 * Called automatically after every successful generation
 */
export async function logGenerationEvent(data: {
  chatId: string
  prompt: string
  model: string
  theme: string
  codeLength: number
  passedValidation: boolean
  generationTimeMs: number
  retryCount: number
  finishReason: string
}): Promise<boolean> {
  try {
    const row = {
      chat_id: data.chatId,
      prompt: data.prompt,
      model: data.model,
      theme: data.theme,
      code_length: data.codeLength,
      passed_validation: data.passedValidation,
      generation_time_ms: data.generationTimeMs,
      retry_count: data.retryCount,
      finish_reason: data.finishReason,
      created_at: new Date().toISOString(),
      // Auto-categorize for analysis
      category: categorizePrompt(data.prompt),
    }

    const result = await zerodbRequest(
      'POST',
      `/v1/projects/${PROJECT_ID}/database/tables/${RLHF_TABLE}/rows`,
      { row_data: row }
    )

    if (result) {
      console.log(`[RLHF] Generation logged: ${data.chatId} (${data.model}, ${data.codeLength} chars, ${data.passedValidation ? 'PASS' : 'FAIL'})`)
      return true
    }
    return false
  } catch (e) {
    console.warn('[RLHF] Generation log failed:', e)
    return false
  }
}

/**
 * Get RLHF insights — aggregate metrics from feedback
 */
export async function getRLHFInsights(): Promise<{
  totalGenerations: number
  avgRating: number
  passRate: number
  avgCodeLength: number
  modelBreakdown: Record<string, { count: number; avgRating: number; passRate: number }>
  categoryBreakdown: Record<string, { count: number; avgRating: number }>
} | null> {
  try {
    const result = await zerodbRequest(
      'GET',
      `/v1/projects/${PROJECT_ID}/database/tables/${RLHF_TABLE}/rows?limit=500`
    )

    const rows = (result?.data || []).map((r: any) => r.row_data || r)
    if (rows.length === 0) return null

    const totalGenerations = rows.length
    const withRating = rows.filter((r: any) => r.rating > 0)
    const avgRating = withRating.length > 0
      ? withRating.reduce((sum: number, r: any) => sum + r.rating, 0) / withRating.length
      : 0
    const passCount = rows.filter((r: any) => r.passed_validation).length
    const passRate = (passCount / totalGenerations) * 100
    const avgCodeLength = rows.reduce((sum: number, r: any) => sum + (r.code_length || 0), 0) / totalGenerations

    // Model breakdown
    const modelBreakdown: Record<string, { count: number; totalRating: number; passCount: number }> = {}
    rows.forEach((r: any) => {
      const model = r.model || 'unknown'
      if (!modelBreakdown[model]) modelBreakdown[model] = { count: 0, totalRating: 0, passCount: 0 }
      modelBreakdown[model].count++
      if (r.rating > 0) modelBreakdown[model].totalRating += r.rating
      if (r.passed_validation) modelBreakdown[model].passCount++
    })

    const modelResult: Record<string, { count: number; avgRating: number; passRate: number }> = {}
    for (const [model, data] of Object.entries(modelBreakdown)) {
      modelResult[model] = {
        count: data.count,
        avgRating: data.totalRating > 0 ? data.totalRating / data.count : 0,
        passRate: (data.passCount / data.count) * 100,
      }
    }

    // Category breakdown
    const categoryBreakdown: Record<string, { count: number; totalRating: number }> = {}
    rows.forEach((r: any) => {
      const cat = r.category || 'unknown'
      if (!categoryBreakdown[cat]) categoryBreakdown[cat] = { count: 0, totalRating: 0 }
      categoryBreakdown[cat].count++
      if (r.rating > 0) categoryBreakdown[cat].totalRating += r.rating
    })

    const catResult: Record<string, { count: number; avgRating: number }> = {}
    for (const [cat, data] of Object.entries(categoryBreakdown)) {
      catResult[cat] = {
        count: data.count,
        avgRating: data.totalRating > 0 ? data.totalRating / data.count : 0,
      }
    }

    return {
      totalGenerations,
      avgRating,
      passRate,
      avgCodeLength,
      modelBreakdown: modelResult,
      categoryBreakdown: catResult,
    }
  } catch (e) {
    console.warn('[RLHF] Insights failed:', e)
    return null
  }
}

/**
 * Auto-categorize a prompt for RLHF analysis
 */
function categorizePrompt(prompt: string): string {
  const lower = prompt.toLowerCase()
  if (lower.includes('dashboard') || lower.includes('analytics')) return 'dashboard'
  if (lower.includes('landing') || lower.includes('hero') || lower.includes('pricing')) return 'landing'
  if (lower.includes('ecommerce') || lower.includes('store') || lower.includes('shop') || lower.includes('cart')) return 'ecommerce'
  if (lower.includes('chat') || lower.includes('message') || lower.includes('social')) return 'social'
  if (lower.includes('task') || lower.includes('kanban') || lower.includes('todo')) return 'productivity'
  if (lower.includes('crm') || lower.includes('saas') || lower.includes('team')) return 'saas'
  if (lower.includes('blog') || lower.includes('article')) return 'content'
  if (lower.includes('music') || lower.includes('player') || lower.includes('weather')) return 'creative'
  if (lower.includes('fitness') || lower.includes('health') || lower.includes('workout')) return 'health'
  if (lower.includes('food') || lower.includes('restaurant') || lower.includes('recipe')) return 'food'
  return 'general'
}
