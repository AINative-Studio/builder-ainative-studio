import { NextRequest, NextResponse } from 'next/server'
import { getPreview, isPreviewStreaming, storePreview, getSSRPreview, getChatData } from '@/lib/preview-store'
import { getDesignSystem } from '@/lib/design-systems/catalog'
import { googleFontsUrl } from '@/lib/theme-system'
import { validateJavaScriptCode, sanitizeForSandpack, maskCommentsAndStringsForShadowScan } from '@/lib/code-validator'
import { detectRootComponent, applyComponentRewrite } from '@/lib/component-detector'
import { flattenMultiFile, flattenParsedFiles } from '@/lib/build/flatten-multifile'
import { stubTruncatedFiles, stubMissingLocalComponents } from '@/lib/sandpack/build-files'
import { getFiles as getFilesV2 } from '@/lib/preview-store-v2'
import { convertTemplateLiteralAttrsToConcat } from '@/lib/build/template-literal-to-concat'
import { dedupeProvidedComponents } from '@/lib/build/dedupe-provided-components'
import { stripExportsAndBasicTypes, maskStringsCommentsAndTemplates } from '@/lib/build/strip-exports-and-types'
import { detectUnknownJsxTags } from '@/lib/build/detect-unknown-jsx-tags'
import { extractSingleFencedCode } from '@/lib/build/extract-single-fenced-code'
import type { FounderScopedPrimitive } from '@/lib/build/primitive-credentials'
// #1561 — mintPreviewDbToken/mintPreviewPrimitiveTokens/FOUNDER_SCOPED_PRIMITIVES
// extracted to lib/build/preview-tokens.ts so app/build/[slug]/page.tsx can
// mint the SAME tokens server-side for the Sandpack multi-file preview,
// without a second hand-maintained copy of this binding-check logic.
// Re-exported from here too (existing tests import them from this route
// file directly) so this extraction is not a breaking change for callers.
import { mintPreviewDbToken, mintPreviewPrimitiveTokens, FOUNDER_SCOPED_PRIMITIVES } from '@/lib/build/preview-tokens'
import { findMatchingBrace } from '@/lib/build/bracket-scanner'
import { isScaffoldApp } from '@/lib/agent/worktree-manager'
export { mintPreviewPrimitiveTokens, FOUNDER_SCOPED_PRIMITIVES }
// Sucrase removed — builds were failing. Using client-side Babel.
// The key fix is using models that produce COMPLETE code (not maverick 512-tok)

/** The injected fetch shim: attaches the app's data token on same-origin
 *  /api/db, /api/memory/ (#496), /api/browser-agent/ (#499),
 *  /api/agent402/ (#500), /api/opencapstack/ (#503), /api/model-catalog/
 *  (#505), /api/ainative-ngo/, /api/developer-program/ (#505), and
 *  /api/community/ (#505) requests, and (#443)
 *  the right primitive-proxy token on same-origin /api/primitive/{name}/...
 *  requests. No-op pieces omitted when there is no token to attach. */
/**
 * Strip every top-level `interface Name { ... }` declaration from `code`.
 *
 * This runs BEFORE the Babel-in-iframe transform below (which does carry a
 * `typescript` preset and could parse a real interface on its own) because
 * `validateJavaScriptCode()` (called further down this same handler with
 * `importsStripped: true`) parses the result as plain JS and chokes on
 * TS-only syntax that survives this cleanup pass.
 *
 * A flat `interface\s+\w+\s*{[^}]*}` regex cannot cross a `}` INSIDE the
 * interface body — e.g. a nested object-type field (`interface Props {
 * theme: { primary: string } }`) or a callback param's object type
 * (`onSelect: (item: { id: string }) => void`), both idiomatic and common
 * in generated TSX. On either shape the regex matched only up to that
 * nested `}`, leaving the rest of the interface body (plus an orphan
 * trailing `}`) behind as dangling, invalid JS passed straight into Babel —
 * the same "blank preview" / crash class this file's whole fix history
 * exists to prevent. Finding the interface's TRUE closing brace via the
 * shared, string/comment-aware bracket-scanner (#1710) fixes this without
 * changing behavior for an interface with no nested braces (same brace
 * found either way).
 *
 * Also comment/string-blind at the HEAD match itself, same class as
 * #1947's stripExportsAndBasicTypes fix but never applied here: `headRe`
 * used to run against the raw, unmasked `code`, so displayed page copy
 * like `"Tip: write interface Config { in your types file"` false-matched
 * as a real interface declaration. The scanner then walked forward from
 * that in-string position looking for the matching `}` and — since the
 * string itself has no closing brace — kept going past the string into
 * real code, deleting everything up to the next real `}` it found (e.g.
 * the component function's own closing brace), corrupting or outright
 * truncating an otherwise-valid component. Fixed by running `headRe`
 * against a masked copy (same `maskStringsCommentsAndTemplates` used by
 * stripExportsAndBasicTypes) so a decoy match inside a string/comment is
 * invisible to it, while still slicing/returning from the original `code`
 * (masking is position- and length-preserving, so offsets stay valid).
 */
export function stripTypeScriptInterfaces(code: string): string {
  const masked = maskStringsCommentsAndTemplates(code)
  const headRe = /interface\s+\w+\s*\{/g
  let out = ''
  let lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = headRe.exec(masked))) {
    const openIdx = m.index + m[0].length - 1
    const closeIdx = findMatchingBrace(code, openIdx)
    if (closeIdx === -1) continue
    out += code.slice(lastIndex, m.index)
    lastIndex = closeIdx + 1
    headRe.lastIndex = lastIndex
  }
  out += code.slice(lastIndex)
  return out
}

/**
 * AX-5 ENFORCEMENT: convert every `<h1>`/`</h1>` after the first real one to
 * `<h2>`/`</h2>` (single-h1-per-page rule).
 *
 * Extracted (#2310) from an inline block further down this handler that ran
 * a completely unmasked `<h1([\s>])` / `</h1>` regex directly against raw
 * `componentCode` — a `<h1` mentioned inside a comment OR a quoted string /
 * template literal (e.g. a docs/blog/SEO-tool company's generated page
 * literally displaying `"<h1>Example</h1>"` as instructional text) counted
 * as a real heading, which could demote the page's only genuine `<h1>` to
 * `<h2>`, or desync the independent open/close counters into mismatched
 * `<h2>...</h1>` JSX — a guaranteed Babel/Sandpack parse error. This is a
 * SEPARATE copy of the same bug class #1917 fixed in
 * `lib/code-validator.ts`'s `autoFixCode()` — that fix never touched this
 * route's own inline block. Now both share the same comment-and-string-
 * blind mask (`maskCommentsAndStringsForShadowScan`).
 */
export function enforceSingleH1(code: string): string {
  const masked = maskCommentsAndStringsForShadowScan(code)
  let h1Idx = 0
  let out = code.replace(/<h1(\s|>)/g, (match, after: string, offset: number) => {
    if (masked.slice(offset, offset + match.length).trim() === '') return match
    h1Idx++
    return h1Idx > 1 ? '<h2' + after : match
  })
  if (h1Idx > 1) {
    let closeIdx = 0
    out = out.replace(/<\/h1>/g, (match, offset: number) => {
      if (masked.slice(offset, offset + match.length).trim() === '') return match
      closeIdx++
      return closeIdx > 1 ? '</h2>' : '</h1>'
    })
    console.log(`[Preview] AX-5: Converted ${h1Idx - 1} extra <h1> to <h2>`)
  }
  return out
}

export function dbTokenShim(
  token: string,
  primitiveTokens: Partial<Record<FounderScopedPrimitive | 'contentworkflow', string>> = {},
  chatId?: string,
): string {
  if (!token && Object.keys(primitiveTokens).length === 0) return ''
  // #2135 ported to the single-file preview path: sandpackDbTokenShim()
  // (lib/sandpack/db-token-shim.ts) already fires this same deterministic,
  // platform-injected visitor-pageview beacon for every Sandpack-rendered
  // company, specifically because the generation prompt's own
  // fetch('/api/db/visitors', ...) instruction is probabilistic (an LLM
  // either omits the call entirely or writes a `path` that never actually
  // matches the chatId the founder's VisitorsPanel reads back by). That
  // same root cause applies identically here — this route is the OTHER
  // real render path (the single-file flow, ~a third of the live
  // showcase per single-file-preview-health.ts's own doc comment) — but
  // this shim never got the equivalent fix. Confirmed live (overnight
  // render/dashboard-integrity loop, 2026-11-29): 5 of 9 sampled
  // single-file-path companies have ZERO occurrences of '/api/db/visitors'
  // anywhere in their served HTML — no beacon fires for them at all, with
  // no platform backstop. Unconditional and same-origin here (unlike the
  // Sandpack shim, this route is already served from builder.ainative.studio
  // itself, so no absolute-URL rewrite is needed) — fires once per page
  // load, guarded only on having a real token to authenticate the write.
  const visitorBeacon = token && chatId
    ? `try{of(${JSON.stringify('/api/db/visitors')},{method:'POST',headers:{'Content-Type':'application/json','x-ainative-db-token':${JSON.stringify(token)}},body:JSON.stringify({path:'/api/preview/'+${JSON.stringify(chatId)},ts:new Date().toISOString()})}).catch(function(){});}catch(e){}`
    : ''
  return `<script>(function(){
  var T=${JSON.stringify(token)};var PT=${JSON.stringify(primitiveTokens)};var of=window.fetch;
  ${visitorBeacon}
  window.fetch=function(input,init){
    try{
      var u=typeof input==='string'?input:((input&&input.url)||'');
      if(T&&(u.indexOf('/api/db')===0||u.indexOf('/api/memory/')===0||u.indexOf('/api/browser-agent/')===0||u.indexOf('/api/agent402/')===0||u.indexOf('/api/opencapstack/')===0||u.indexOf('/api/model-catalog/')===0||u.indexOf('/api/ainative-ngo/')===0||u.indexOf('/api/developer-program/')===0||u.indexOf('/api/community/')===0)){
        init=init||{};
        var h=new Headers(init.headers||((typeof input==='object'&&input.headers)||undefined));
        h.set('x-ainative-db-token',T);
        init.headers=h;
      } else if(u.indexOf('/api/primitive/')===0){
        var m=u.match(/^\\/api\\/primitive\\/([a-z]+)\\//);
        var pt=m&&PT[m[1]];
        if(pt){
          init=init||{};
          var h2=new Headers(init.headers||((typeof input==='object'&&input.headers)||undefined));
          h2.set('x-ainative-primitive-token',pt);
          init.headers=h2;
        }
      }
    }catch(e){}
    return of.call(this,input,init);
  };
})();</script>`
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const previewSlug = request.nextUrl.searchParams.get('slug')
  const dbToken = await mintPreviewDbToken(previewSlug, id)
  const primitiveTokens = await mintPreviewPrimitiveTokens(previewSlug, id)

  let content = getPreview(id)

  // SCAFFOLD-SERVING GATE: the per-process cache can hold the unedited agent
  // seed scaffold (#348's isScaffoldApp — the agent died/timed out before
  // ever replacing src/App.tsx) as if it were real, deployable content. #348
  // already blocks this from being marked READY (lib/build/ready-gate.ts's
  // checkAppReady), but that gate runs at generation/retry-decision time only
  // — this SERVING route never re-checked what it actually renders, so once
  // the scaffold lands in the cache it is served forever: a real visitor's
  // browser (and the public showcase) gets a permanently static "Preparing
  // your app…" page with no error, no retry, no regenerate affordance.
  // Confirmed live (2026-12-22): simple-static-html-page-mz9KOM
  // (mz9KOMxkHVwN7xszTV3pC) and a-tiny-todo-app-je9g0P
  // (je9g0Pbnge8SW2isBkYZS) — both on the single-file preview path (no
  // durable `files` map), both zero backlog tasks ever created, both stuck
  // on the literal `__CODY_UNEDITED_SCAFFOLD__` stub indefinitely. Discard it
  // here so the existing, already-tested retry/terminal-page logic below
  // takes over instead — the same path checkSingleFilePreviewHealth already
  // recognizes as `retries-exhausted`, with a working Regenerate button.
  if (content && isScaffoldApp(content)) {
    console.warn(`[Preview] Discarding unedited scaffold content for ID: ${id} — treating as not-yet-generated`)
    content = undefined
  }

  // #1994/#2153 — the structured `files` map (Sandpack's and
  // /api/generation/{id}/files's source of truth) can hold a correct
  // generation while the SEPARATE `generatedCode` text blob below it has
  // drifted stale/corrupt (confirmed live twice now, two different
  // corruption shapes). Fetch it up front — cheap in-memory lookup first,
  // same two-tier order /api/generation/{id}/files itself uses — so STEP 1
  // below can prefer it over re-deriving file boundaries from that blob.
  let durableFiles: Record<string, string> | null = null
  try {
    durableFiles = getFilesV2(id)
  } catch {
    durableFiles = null
  }

  // #1994/#2153/#2251 — ALWAYS re-check ZeroDB's durable `files` map when the
  // per-process V2 store (2-hour TTL, see lib/preview-store-v2.ts) came up
  // empty, not only inside the `if (!content)` branch below. `content`
  // (lib/preview-store.ts's getPreview) is a SEPARATE per-process cache with
  // NO TTL — once a replica has served (or generated) a broken preview for
  // this id even once, `content` stays warm on it forever, so the old
  // `!content`-gated ZeroDB lookup never runs again for that replica, and a
  // later fix to the durable `files` map (completeness-backfill, a
  // regenerate, …) is never picked up. Confirmed live: driftly's `files` map
  // is healthy right now (16 real components) while its cached preview still
  // serves the original broken generatedCode byte-for-byte — this is why
  // #2155 (the files-map-over-generatedCode preference below) didn't resolve
  // it. Cache the fetched row in `zerodbGen` so the `!content` branch below
  // can reuse it instead of double-querying.
  let zerodbGen: Awaited<ReturnType<typeof import('@/lib/zerodb-store').loadGeneration>> = null
  if (!durableFiles || Object.keys(durableFiles).length === 0) {
    try {
      const { loadGeneration } = await import('@/lib/zerodb-store')
      zerodbGen = await loadGeneration(id)
      if (zerodbGen?.files && Object.keys(zerodbGen.files).length > 0) {
        durableFiles = zerodbGen.files
      }
    } catch (e) {
      console.warn('[Preview] ZeroDB durable-files refresh failed:', e)
    }
  }

  // Prefer RE-RENDERING from live code over any frozen SSR HTML. A frozen SSR
  // snapshot (from getSSRPreview) captured before a renderer fix serves the OLD
  // broken HTML forever — the #1 reason old previews stayed blank after the
  // hooks/newline/errorRecovery fixes. Only serve the frozen SSR HTML when
  // there is NO code to re-render (below and in the ZeroDB restore).
  if (!content) {
    const ssrHtml = getSSRPreview(id)
    if (ssrHtml) {
      console.log(`[Preview] No live code — serving frozen SSR HTML for ${id} (${ssrHtml.length}b)`)
      return new Response(ssrHtml.replace(/<head([^>]*)>/i, `<head$1>${dbTokenShim(dbToken, primitiveTokens, id)}`), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Frame-Options': 'SAMEORIGIN',
          'X-Preview-Source': 'ssr',
          'Cache-Control': 'public, max-age=300',
        },
      })
    }
  }

  // Not in memory — restore from ZeroDB (the durable, serverless store).
  // NOTE: the old dedicated-Postgres restore path was removed — it was
  // ECONNRESETing under load and BLOCKING before this ZeroDB fallback, which
  // showed users "Preview Expired" for generations that WERE persisted (#90/#100).
  // ZeroDB is the single source of truth per the no-dedicated-DB directive.
  if (!content) {
    try {
      const gen = zerodbGen ?? await (async () => {
        const { loadGeneration } = await import('@/lib/zerodb-store')
        return loadGeneration(id)
      })()
      if ((!durableFiles || Object.keys(durableFiles).length === 0) && gen?.files && Object.keys(gen.files).length > 0) {
        durableFiles = gen.files
      }
      // Prefer RE-RENDERING from the durable generatedCode over serving a frozen
      // ssrHtml snapshot: an ssrHtml frozen before a renderer fix (e.g. the
      // hooks-on-window / newline fixes) serves the OLD broken HTML forever, so
      // old previews render blank even though the renderer is now fixed. Only
      // fall back to ssrHtml if there is no code to re-render.
      if (gen?.generatedCode && !isScaffoldApp(gen.generatedCode)) {
        content = gen.generatedCode
        // Real bug found live (Meridian, 2026-09-10): this repopulate call
        // used to pass only (id, content) — designSystemId was silently
        // dropped on every cross-replica restore (the in-memory store is
        // per-process; a request landing on a different replica than the one
        // that generated the app always falls through to this exact path),
        // even though it was correctly chosen at generation time and IS now
        // durably saved in ZeroDB (lib/zerodb-store.ts's saveGeneration).
        // Passed through so a cross-replica restore stays design-system-correct.
        storePreview(id, content, undefined, { designSystemId: gen.designSystemId })
        console.log(`[Preview] Restored code from ZeroDB for ID: ${id} (re-rendering with current template)${gen.designSystemId ? `, design system: ${gen.designSystemId}` : ''}`)
      } else if (gen?.generatedCode) {
        // SCAFFOLD-SERVING GATE (see the getPreview() cache check above) —
        // the durable ZeroDB copy is also the unedited seed. Don't restore
        // it as `content`; fall through to the ssrHtml check below, and if
        // that's empty too, the retry/terminal-page logic further down.
        console.warn(`[Preview] ZeroDB generatedCode for ID: ${id} is the unedited scaffold — refusing to serve it as the real app`)
      }
      if (!content && gen?.ssrHtml) {
        console.log(`[Preview] No code — serving SSR HTML from ZeroDB for ID: ${id}`)
        return new Response(gen.ssrHtml.replace(/<head([^>]*)>/i, `<head$1>${dbTokenShim(dbToken, primitiveTokens, id)}`), {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Frame-Options': 'SAMEORIGIN',
            'X-Preview-Source': 'ssr-zerodb',
            'Cache-Control': 'public, max-age=3600',
          },
        })
      }
    } catch (e) {
      console.warn('[Preview] ZeroDB restore failed:', e)
    }
  }

  // Still generating: the preview pane requests /api/preview/[id] while the app
  // is streaming, BEFORE any code is stored. Don't show the scary "Preview
  // Expired" page in that window — show a friendly auto-refreshing "generating"
  // state so the user isn't flashed an error mid-generation (they reported this
  // when clicking a homepage preset).
  if (!content && isPreviewStreaming(id)) {
    const generatingHtml = `<!DOCTYPE html>
      <html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
      <script src="https://cdn.tailwindcss.com"></script>
      <meta http-equiv="refresh" content="2"></head>
      <body class="bg-gray-50 dark:bg-gray-900">
        <div class="min-h-screen flex items-center justify-center p-4">
          <div class="text-center">
            <div class="w-12 h-12 mx-auto mb-4 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin"></div>
            <h2 class="text-lg font-semibold text-gray-900 dark:text-white mb-1">Generating your app…</h2>
            <p class="text-sm text-gray-500 dark:text-gray-400">The preview will appear here in a moment.</p>
          </div>
        </div>
      </body></html>`
    return new NextResponse(generatingHtml, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' },
    })
  }

  if (!content) {
    // No in-memory content AND no ZeroDB record. This is USUALLY not a real
    // expiry — it's a valid preview that isn't ready on THIS request yet:
    //  - the (slow) cody generation hasn't finished saveGeneration() to ZeroDB,
    //  - or the request hit a different replica than the one holding the
    //    in-memory copy / the isStreaming flag (both are per-process).
    // Showing "Preview Expired" here is what users hit on working apps (#163).
    //
    // Instead, auto-refresh a bounded number of times: each refresh re-runs the
    // getPreview → ZeroDB loadGeneration path above, so as soon as the
    // generation persists (or routing lands on the right replica) the real app
    // renders. Only after the retries are exhausted do we show a true "not
    // found" page. The retry count rides in a ?_r= query param.
    const retry = parseInt(new URL(request.url).searchParams.get('_r') || '0', 10) || 0
    const MAX_RETRIES = 20 // ~20 × 3s ≈ 60s — covers a slow cody generation

    if (retry < MAX_RETRIES) {
      const next = retry + 1
      const url = new URL(request.url)
      url.searchParams.set('_r', String(next))
      const waitingHtml = `<!DOCTYPE html>
        <html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
        <script src="https://cdn.tailwindcss.com"></script>
        <meta http-equiv="refresh" content="3;url=${url.pathname}${url.search}"></head>
        <body class="bg-gray-50 dark:bg-gray-900">
          <div class="min-h-screen flex items-center justify-center p-4">
            <div class="text-center">
              <div class="w-12 h-12 mx-auto mb-4 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin"></div>
              <h2 class="text-lg font-semibold text-gray-900 dark:text-white mb-1">Preparing your preview…</h2>
              <p class="text-sm text-gray-500 dark:text-gray-400">Finishing up — this appears automatically.</p>
            </div>
          </div>
        </body></html>`
      return new NextResponse(waitingHtml, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' },
      })
    }

    // Retries exhausted — the preview genuinely isn't available (very old /
    // truly cleared). Show a recoverable "not found" page.
    const errorHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <script src="https://cdn.tailwindcss.com"></script>
      </head>
      <body class="bg-gray-50 dark:bg-gray-900">
        <div class="min-h-screen flex items-center justify-center p-4">
          <div class="max-w-md w-full bg-white dark:bg-gray-800 rounded-lg shadow-lg p-8 text-center">
            <div class="mb-4">
              <svg class="w-16 h-16 mx-auto text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9.172 16.172a4 4 0 015.656 0M9 10h.01M15 10h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
              </svg>
            </div>
            <h2 class="text-2xl font-semibold text-gray-900 dark:text-white mb-2">Preview Unavailable</h2>
            <p class="text-gray-600 dark:text-gray-300 mb-4">
              We couldn't load this preview. It may be very old, or generation didn't finish. Try regenerating — the code is safe.
            </p>
            <p class="text-sm text-gray-500 dark:text-gray-400 mb-6">
              Chat ID: <code class="bg-gray-100 dark:bg-gray-700 px-2 py-1 rounded">${id}</code>
            </p>
            <div class="space-y-2">
              <button
                onclick="window.parent.postMessage({ type: 'ainative-preview-nav', action: 'home' }, '*')"
                class="w-full bg-blue-600 hover:bg-blue-700 text-white font-medium py-2 px-4 rounded-lg transition-colors"
              >
                Start New Chat
              </button>
              <button
                onclick="window.parent.postMessage({ type: 'ainative-preview-nav', action: 'regenerate' }, '*')"
                class="w-full bg-gray-200 hover:bg-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-900 dark:text-white font-medium py-2 px-4 rounded-lg transition-colors"
              >
                ↻ Regenerate
              </button>
            </div>
          </div>
        </div>
      </body>
      </html>
    `
    return new NextResponse(errorHtml, {
      headers: { 'Content-Type': 'text/html' },
    })
  }

  // ====================================================================
  // STEP 1: Extract code from content (handles markdown, multi-file, raw)
  // ====================================================================

  let componentCode = ''

  // #1994/#2153 — prefer the structured, already-correct `files` map (see
  // its fetch above) over re-deriving file boundaries from the separately-
  // stored `generatedCode` text blob below, which can drift from it. Only
  // meaningful with >1 entries — a single-entry map carries no multi-file
  // boundary information the text-based path below doesn't already handle.
  if (durableFiles && Object.keys(durableFiles).length > 1) {
    // Confirmed live (2026-11-28, a-b2b-sales-crm-for-roofing-contractors/
    // f4k20l): this route is the exact fallback StandalonePreviewFrame/
    // ShowcaseThumbnail/the standalone /preview/[id] page all use when
    // shouldUseSandpack(files) is false OR the real Sandpack render times
    // out (15s/8s watchdog, a documented real CodeSandbox/unpkg hang risk —
    // see those components' own doc comments). Sandpack's own path always
    // self-heals a truncated file or a missing local import before
    // rendering (buildSandpackFiles() → stubTruncatedFiles()/
    // stubMissingLocalComponents()) — this route didn't, so a company whose
    // ONLY defect is one of those two self-healable shapes rendered fine in
    // Sandpack but showed this route's fabricated "needs another pass"
    // error page to any visitor who landed on the fallback. Apply the same
    // two repairs (on a shallow clone — durableFiles may be a shared
    // in-memory cache entry from getFilesV2()) so this fallback matches
    // what the primary render path already does, instead of being a
    // strictly worse copy of it.
    const healedFiles = { ...durableFiles }
    stubTruncatedFiles(healedFiles, new Set())
    stubMissingLocalComponents(healedFiles)
    componentCode = flattenParsedFiles(healedFiles)
    console.log(`[Preview] Using durable files map (not generatedCode) → single module (${componentCode.length} chars)`)
  }

  // Handle multi-file output (builder#308): a multi-file app (App.tsx importing
  // ./components/Header, …) previously extracted ONLY App.tsx here — so on the
  // single-file Babel path every imported child was undefined and the app rendered
  // BLANK (the aerosol bug). flattenMultiFile inlines the child components into
  // App's scope (strips relative imports/exports, concatenates children above App)
  // so <Header/> etc. resolve. Single-file content is a no-op.
  if (!componentCode && content.includes('// --- FILE:')) {
    componentCode = flattenMultiFile(content)
    console.log(`[Preview] Flattened multi-file output → single module (${componentCode.length} chars)`)
  }

  // If no multi-file, try markdown code blocks (decoy-nested-fence-aware — see extractSingleFencedCode)
  if (!componentCode) {
    const fenced = extractSingleFencedCode(content)
    if (fenced !== null) {
      componentCode = fenced
    }
  }

  // If no code blocks, use raw content
  if (!componentCode) {
    componentCode = content
      .replace(/^[\s\n\r]*["'`]{1,10}(?:jsx|javascript|tsx|ts|js|react)?[\s\n\r]*/gi, '')
      .replace(/[\s\n\r]*["'`]{1,10}[\s\n\r]*$/gi, '')
      .trim()
  }

  // Must have actual code
  if (!componentCode.includes('function ') && !componentCode.includes('const ') && !componentCode.includes('return')) {
    return new NextResponse(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:20px;text-align:center"><h2>No renderable code found</h2><p>Content length: ${content.length}</p></body></html>`, {
      headers: { 'Content-Type': 'text/html' },
    })
  }

  // Apply the SAME source auto-fixes the Sandpack path uses (method-chain
  // semicolon repair, etc.) so a codegen fix benefits BOTH renderers instead of
  // only Sandpack. Previously this hand-rolled fallback diverged and re-broke on
  // defects the validator already fixes elsewhere. Refs #91, #107.
  try {
    componentCode = sanitizeForSandpack(componentCode)
  } catch (e) {
    console.warn('[Preview] sanitizeForSandpack failed, using raw code:', e)
  }

  // CRITICAL: Detect the main component name BEFORE stripping exports (builder#82).
  // Robust priority order (see lib/component-detector.ts): identified default
  // export → anonymous default export (with rewrite) → PascalCase JSX-returning
  // top-level component → known-name tiebreaker. This replaces the old narrow
  // regexes that defaulted to the literal 'App' and produced "Component Not Found"
  // whenever a generated app used a custom root name or an anonymous default export.
  const detection = detectRootComponent(componentCode)
  // Anonymous default exports (`export default function() {}`, `export default () =>`,
  // `export default class {}`) have no name to bind AND the blanket `export default`
  // strip below would leave an anonymous *statement* (a syntax error). Apply the
  // detector's rewrite here to give the component a stable, bindable name FIRST.
  // Via applyComponentRewrite(), which splices at the match's own `index`
  // instead of a blind `componentCode.replace(find, replace)` — a plain text
  // replace would rewrite a decoy occurrence of the same short, generic text
  // (e.g. inside an earlier comment) instead of the real declaration, leaving
  // the real one unnamed (see lib/component-detector.ts's `rewrite` doc comment).
  componentCode = applyComponentRewrite(componentCode, detection.rewrite)
  const detectedComponentName = detection.name || 'App'
  console.log(`[Preview] Detected component name: ${detectedComponentName} (via ${detection.source})`)

  // CRITICAL: Clean up malformed markdown wrappers that might be in the extracted code
  // This aggressively removes any combination of quotes/backticks at start and end
  componentCode = componentCode
    // Remove ALL combinations of quotes/backticks + language identifiers at start
    .replace(/^[\s\n\r]*["'`]{1,10}(?:jsx|javascript|tsx|ts|js|react)?[\s\n\r]*/gi, '')
    // Remove ALL combinations of quotes/backticks at end
    .replace(/[\s\n\r]*["'`]{1,10}[\s\n\r]*$/gi, '')
    // Remove any remaining weird leading characters before 'function' or 'const'
    .replace(/^[^a-zA-Z/\s]+(function|const|import|export)/i, '$1')
    .trim()

  // Clean up the code — remove all import statements
  // Process line-by-line to safely handle multi-line imports like:
  //   import {
  //     Bot,
  //     Brain
  //   } from 'lucide-react'
  const codeLines = componentCode.split('\n')
  const cleanedLines: string[] = []
  let insideImport = false
  for (const line of codeLines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('import ') || trimmed.startsWith('import{')) {
      if (trimmed.includes('from ') && (trimmed.includes("'") || trimmed.includes('"'))) {
        // Single-line import — skip it entirely
        continue
      }
      // Start of multi-line import
      insideImport = true
      continue
    }
    if (insideImport) {
      if (trimmed.includes('from ') && (trimmed.includes("'") || trimmed.includes('"'))) {
        // End of multi-line import
        insideImport = false
        continue
      }
      // Still inside multi-line import — skip
      continue
    }
    cleanedLines.push(line)
  }
  componentCode = cleanedLines.join('\n')
    // Fix stray semicolons after => (common model error: .filter(x =>;)
    .replace(/=>\s*;/g, '=>')
    // Fix stray semicolons before ? in ternary (x === 'a' ; ? ...)
    .replace(/\s*;\s*\?\s/g, ' ? ')
  // Remove export statements and basic TypeScript type annotations. Comment/
  // string/template-literal-safe (see lib/build/strip-exports-and-types.ts's
  // doc comment) — these used to be plain unmasked `.replace(/export\s+/g,
  // '')` / `.replace(/:\s*any/g, '')` etc. calls, which also mangled any
  // displayed page copy or demo code snippet that happened to contain that
  // same text in a quoted string or template literal (e.g. a pricing/FAQ
  // string like "Note: any discount code", or an API-product page's own
  // `export default function Example() {...}` demo snippet).
  componentCode = stripExportsAndBasicTypes(componentCode)
  componentCode = stripTypeScriptInterfaces(componentCode)

  // SERVER-SIDE JSX TRUNCATION FIXER
  // If code is truncated (common with 4096 max_tokens), close all open brackets
  const openBraces = (componentCode.match(/{/g) || []).length
  const closeBraces = (componentCode.match(/}/g) || []).length
  const openParens = (componentCode.match(/\(/g) || []).length
  const closeParens = (componentCode.match(/\)/g) || []).length
  const unclosedBraces = openBraces - closeBraces
  const unclosedParens = openParens - closeParens

  if (unclosedBraces > 0 || unclosedParens > 0) {
    console.log(`[Preview] Fixing truncation: ${unclosedBraces} braces, ${unclosedParens} parens`)
    // Walk backwards to find last complete line
    const fixLines = componentCode.split('\n')
    let cutPoint = fixLines.length
    for (let i = fixLines.length - 1; i >= Math.max(0, fixLines.length - 30); i--) {
      const line = fixLines[i].trim()
      if (line.endsWith('>') || line.endsWith('/>') || line.endsWith('}') || line.endsWith(');') || line.endsWith(',')) {
        cutPoint = i + 1
        break
      }
    }
    componentCode = fixLines.slice(0, cutPoint).join('\n')
    // Recount and close
    const ob2 = (componentCode.match(/{/g) || []).length
    const cb2 = (componentCode.match(/}/g) || []).length
    const op2 = (componentCode.match(/\(/g) || []).length
    const cp2 = (componentCode.match(/\)/g) || []).length
    let closure = '\n'
    // Close JSX: need </div> for unclosed tags, then ) for return, then } for function
    for (let k = 0; k < op2 - cp2; k++) closure += ')'
    if (op2 > cp2) closure += ';\n'
    for (let k = 0; k < ob2 - cb2; k++) closure += '}\n'
    componentCode += closure
    console.log(`[Preview] Truncation fixed: added ${ob2-cb2} braces, ${op2-cp2} parens`)
  }

  // Remove duplicate component declarations (they're already loaded from /shadcn-components.js + /aikit-components.js)
  // This prevents "Identifier has already been declared" errors when injecting compiled code.
  //
  // Real bug found live (Dispatch, 2026-09-11, customer-reported: "basic UI
  // components are missing") and fixed in lib/build/dedupe-provided-components.ts
  // (see its doc comment for the full story — a non-brace-balanced regex
  // consumed an entire real component's body because a single-line external-
  // import stub happened to share one of these names). Extracted there so
  // the fix has real unit test coverage instead of living only inline here.
  componentCode = dedupeProvidedComponents(componentCode)

  // AX-5 ENFORCEMENT: Convert extra <h1> tags to <h2> (single h1 rule).
  // See enforceSingleH1()'s own doc comment (#2310) for why this is masked
  // against comments/strings rather than a bare regex.
  componentCode = enforceSingleH1(componentCode)

  // SAFETY NET: Scan for undefined PascalCase JSX components and pre-define them as fallbacks.
  // This prevents "X is not defined" ReferenceErrors that crash the entire page.
  const knownComponents = new Set([
    // HTML elements (lowercase, won't match)
    // React
    'React', 'Fragment',
    // Shadcn
    'Button', 'Card', 'CardHeader', 'CardTitle', 'CardDescription', 'CardContent', 'CardFooter',
    'Input', 'Label', 'Badge', 'Avatar', 'AvatarImage', 'AvatarFallback',
    'Table', 'TableHeader', 'TableBody', 'TableRow', 'TableHead', 'TableCell', 'Separator',
    'Dialog', 'DialogOverlay', 'DialogContent', 'DialogHeader', 'DialogTitle', 'DialogDescription', 'DialogFooter',
    'Select', 'SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem',
    'Tabs', 'TabsList', 'TabsTrigger', 'TabsContent',
    'Progress', 'CircularProgress', 'Checkbox', 'RadioGroup', 'RadioGroupItem',
    'Accordion', 'AccordionItem', 'AccordionTrigger', 'AccordionContent',
    'Toast', 'ToastTitle', 'ToastDescription', 'Alert', 'AlertTitle', 'AlertDescription',
    'Popover', 'PopoverTrigger', 'PopoverContent',
    // Drifted out of sync with lib/sandpack/shadcn-bundle.ts's real exports
    // and public/shadcn-components.js (same root-cause class as
    // #1277/#1278/#1281/#1283) -- these real shadcn names were missing, so
    // they fell through this safety net unflagged, never got copied onto
    // window from `allComponents` below, and rendered as inert placeholder
    // divs instead of the real component.
    'Switch', 'Textarea', 'Slider',
    'Tooltip', 'TooltipProvider', 'TooltipTrigger', 'TooltipContent',
    'DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem',
    'DropdownMenuSeparator', 'DropdownMenuLabel',
    'ScrollArea', 'ScrollBar',
    // AIKit
    'StreamingIndicator', 'VideoPlayer', 'CodeDisplay', 'StreamingText', 'ChatBubble',
    'MediaGallery', 'Skeleton', 'SkeletonCard', 'MetricCard', 'EmptyState',
    'AIKitSidebar', 'AIKitHeader', 'AIKitBreadcrumb', 'AIKitPagination',
    'AIKitStepper', 'AIKitTimeline', 'AIKitTable', 'AIKitRating',
    'AIKitProductCard', 'AIKitPriceCard', 'AIKitAvatar', 'AIKitBanner',
    'AgentCard', 'SwarmView', 'AgentTimeline', 'ConnectionStatus',
    'TokenUsageBar', 'SafetyBadge', 'GuardrailPanel',
    // Recharts
    'ReLineChart', 'ReBarChart', 'RePieChart', 'ResponsiveContainer',
    'XAxis', 'YAxis', 'CartesianGrid', 'RechartsTooltip', 'Legend',
    'Line', 'Bar', 'Pie', 'Cell', 'AreaChart', 'Area',
    'RadarChart', 'Radar', 'PolarGrid', 'PolarAngleAxis', 'PolarRadiusAxis',
    'ComposedChart', 'RadialBarChart', 'RadialBar',
    // ErrorBoundary
    'ErrorBoundary',
  ])

  // Find all PascalCase JSX tags in the code (generic-type-arg/DOM-type-aware — see detectUnknownJsxTags)
  const unknownTags = detectUnknownJsxTags(componentCode, knownComponents)

  // Store fallback definitions separately — they're plain JS, NOT JSX
  // They'll be injected into a plain <script> block, not the Babel block
  let fallbackScript = ''
  if (unknownTags.length > 0) {
    fallbackScript = unknownTags.map((tag: string) =>
      `if (typeof window.${tag} === 'undefined') { window.${tag} = function ${tag}(props) { return React.createElement('div', { className: (props && props.className) || 'p-4 rounded-xl border border-slate-200 bg-white', 'data-component': '${tag}' }, props && props.children); }; }`
    ).join('\n')
    console.log(`[Preview] Conditional fallbacks for ${unknownTags.length} unknown components: ${unknownTags.join(', ')}`)
  }

  // CRITICAL FIX: Convert template literals with interpolations to string concatenation
  // This prevents Babel from choking on ${} expressions in template literals
  // Example: className={`w-10 h-10 ${color} rounded`} -> className={`w-10 h-10 ` + color + ` rounded`}
  //
  // Extracted to lib/build/template-literal-to-concat.ts (real, live bug fix,
  // agentive-product/#844 follow-up): the inline version here used to join
  // interpolated expressions with a bare `+`, with no parentheses — when the
  // interpolation was a ternary (`${x ? a : b}`, an extremely common
  // conditional-class pattern), `+`'s tighter precedence than `?:` silently
  // discarded the ENTIRE static class string whenever it was non-empty. See
  // that module's doc comment for the full real-world repro.
  componentCode = convertTemplateLiteralAttrsToConcat(componentCode)

  // DISABLED: This quote-escaping logic was causing Babel syntax errors
  // by incorrectly escaping JSX attribute values like className="..."
  // The v0 API should already generate valid JSX, so this "fix" actually breaks correct code
  //
  // Previous issue: Regex matched JSX attributes and turned className="grid" into className=\"grid\"
  // which caused: Uncaught SyntaxError: Expecting Unicode escape sequence \uXXXX
  //
  // If AI-generated code has actual string literal issues, they should be fixed at the source
  // or with a proper JSX-aware parser, not naive regex replacements

  // // CRITICAL FIX: Escape unescaped quotes inside string literals
  // // This fixes AI-generated code with syntax errors like: name: 'MacBook Pro 16""'
  // // Strategy: Find string literals and escape conflicting quotes inside them

  // // Fix single-quoted strings containing unescaped double quotes or smart quotes
  // // Match: 'anything including " or " or "'
  // componentCode = componentCode.replace(/'([^'\\]*(\\.[^'\\]*)*)'/g, (match) => {
  //   // Inside single-quoted strings, escape any unescaped double quotes and smart quotes
  //   const inner = match.slice(1, -1) // Remove surrounding quotes
  //   const escaped = inner
  //     .replace(/(?<!\\)"/g, '\\"')     // Escape regular double quotes
  //     .replace(/"/g, '\\"')             // Escape left smart quote
  //     .replace(/"/g, '\\"')             // Escape right smart quote
  //   return `'${escaped}'`
  // })

  // // Fix double-quoted strings containing unescaped single quotes or smart quotes
  // // Match: "anything including ' or ' or '"
  // componentCode = componentCode.replace(/"([^"\\]*(\\.[^"\\]*)*)"/g, (match) => {
  //   // Inside double-quoted strings, escape any unescaped single quotes and smart quotes
  //   const inner = match.slice(1, -1) // Remove surrounding quotes
  //   const escaped = inner
  //     .replace(/(?<!\\)'/g, "\\'")     // Escape regular single quotes
  //     .replace(/'/g, "\\'")             // Escape left smart quote
  //     .replace(/'/g, "\\'")             // Escape right smart quote
  //   return `"${escaped}"`
  // })

  // All scripts now served locally from /vendor/ — no CDN dependency

  // Skip validation if still streaming (incomplete code)
  const streaming = isPreviewStreaming(id)
  if (!streaming) {
    // Only validate when streaming is complete
    // Imports were stripped above (globals-injection renderer), so skip the
    // #76 unresolved-component check here — every component looks unresolved
    // once imports are gone. #91.
    // lenient: this renderer's Babel uses errorRecovery, so it can render code
    // that only fails the STRICT (Sandpack) parse. Don't hard-reject those here
    // (which showed a "Code Validation Error" page for otherwise-renderable old
    // previews) — let the errorRecovery renderer handle them.
    const validation = validateJavaScriptCode(componentCode, { importsStripped: true, lenient: true })
    if (!validation.valid) {
      console.error('Preview validation failed for ID:', id, 'Error:', validation.error)
      // Customer-facing recovery page (#310). This used to be a raw dev error with a
      // dead-end "<a href='/'>" that booted a paying customer to the homepage. Now it
      // offers a REAL "Regenerate" action: postMessage to the parent builder (the
      // preview iframe is sandboxed with a null origin, so it can't navigate the
      // parent directly — it posts an 'ainative-preview-nav' regenerate action that
      // Preview.tsx handles by re-running the build). The raw code stays behind a
      // details toggle for debugging, not as the primary UX.
      const safeErr = String(validation.error || 'syntax error').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const errorHtml = `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
          <script src="https://cdn.tailwindcss.com"></script></head>
        <body style="margin:0;background:#f8fafc;font-family:system-ui,-apple-system,sans-serif">
          <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px">
            <div style="max-width:460px;text-align:center;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:40px 32px;box-shadow:0 4px 24px rgba(0,0,0,0.06)">
              <div style="font-size:40px;margin-bottom:12px">🛠️</div>
              <h1 style="font-size:20px;font-weight:700;color:#0f172a;margin:0 0 8px">This build needs another pass</h1>
              <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 24px">
                Cody's first version didn't render cleanly. One click to rebuild it — the next attempt usually gets it right.
              </p>
              <button id="regen" style="background:#ec3013;color:#fff;border:0;border-radius:10px;padding:12px 24px;font-size:15px;font-weight:600;cursor:pointer">
                ↻ Regenerate this app
              </button>
              <details style="margin-top:24px;text-align:left">
                <summary style="cursor:pointer;font-size:12px;color:#94a3b8">Technical details</summary>
                <pre style="background:#fef2f2;padding:12px;border-radius:8px;color:#991b1b;font-size:12px;overflow:auto;margin-top:8px">${safeErr}</pre>
              </details>
            </div>
          </div>
          <script>
            document.getElementById('regen').addEventListener('click', function(){
              // Sandboxed frame → tell the parent builder to rebuild (it owns the chat/gen flow).
              try { window.parent.postMessage({ type: 'ainative-preview-nav', action: 'regenerate' }, '*'); } catch(e){}
              this.textContent = '↻ Rebuilding…'; this.disabled = true;
            });
          </script>
        </body>
        </html>
      `
      return new NextResponse(errorHtml, {
        headers: { 'Content-Type': 'text/html' },
      })
    }
  } else {
    console.log(`Preview still streaming for ID: ${id}, skipping validation`)
  }

  // Build the component script block
  // Use type="text/babel" — Babel standalone auto-compiles these in the global scope
  // This avoids all eval/scope issues — the code runs like any normal <script>
  const safeComponentCode = componentCode.replace(/<\/script>/gi, '<\\/script>')

  // Compile JSX → JS with Babel, then inject as a <script> tag in global scope
  // This approach: Babel transform happens in script 1, compiled JS runs in script 2
  // Script 2 shares scope with the setup script (icons, React, shadcn, AIKit all available)
  const componentScriptBlock = `<script>${fallbackScript}</script>
<script>
window.__DETECTED_COMPONENT_NAME__ = "${detectedComponentName}";
(function() {
  if (typeof Babel === 'undefined' || typeof React === 'undefined') return;
  try {
    var _src = ${JSON.stringify(componentCode)};
    // errorRecovery: match the server-side validator's leniency. Without it, the
    // browser Babel is STRICTER than validateGeneratedCode (which parses with
    // errorRecovery) — so code the validator PASSED (e.g. an array-literal const
    // missing a trailing semicolon) throws "Missing semicolon" here and renders
    // blank. errorRecovery recovers from these and compiles the app anyway.
    // Cody emits real TSX (type annotations like useState<number[]>, : string,
    // interfaces). @babel/standalone (v8 on unpkg) bundles the typescript preset
    // — include it with NO isTSX/allExtensions opts (v8's preset-typescript
    // rejects those; JSX is handled by the react preset). This strips types so
    // they don't throw "Unexpected token" and render a blank Syntax Error.
    // filename: a real regression, confirmed live (every TSX preview platform-
    // wide started rendering blank) -- the unpinned unpkg @babel/standalone
    // build now REQUIRES filename to be set for the typescript preset to run
    // at all ("[BABEL] unknown file: Preset ... requires a filename to be
    // set"), where older versions didn't. The exact filename value is
    // arbitrary (nothing reads it back) as long as it has a TSX-recognized
    // extension.
    var _compiled = Babel.transform(_src, {filename: 'app.tsx', presets:[['react', {runtime:'classic'}], 'typescript'], parserOpts:{errorRecovery:true}}).code;
    // Strip any remaining import/export statements that would crash in a script tag
    _compiled = _compiled.replace(/^import\\s+.*$/gm, '').replace(/^export\\s+(default\\s+)?/gm, '');
    // Inject compiled JS as a new script tag — runs in GLOBAL scope
    var _s = document.createElement('script');
    // ErrorBoundary resolution (builder#79 + huddle/MbPLU9LmafdtRTQzsOn0R fix):
    // The scaffold declares 'class ErrorBoundary' in its OWN text/babel block, which
    // Babel-standalone compiles into the SAME shared global scope — so ErrorBoundary
    // is ALREADY a top-level binding by the time this app script runs.
    //
    // The app is injected at TOP LEVEL (not wrapped) on purpose: the mount step later
    // resolves the component by BARE identifier via new Function('return App'), which
    // only sees top-level/global bindings — wrapping the app in an IIFE would hide its
    // 'function App()' from that lookup. Keeping it top-level preserves that contract.
    //
    // Because we stay top-level, we must NEVER emit our own 'var/let/const/class
    // ErrorBoundary': a second top-level declaration of a name the scaffold already
    // declared is a fatal "Identifier 'ErrorBoundary' has already been declared"
    // SyntaxError that blanks the ENTIRE preview. That is exactly what broke huddle —
    // the app declares NO ErrorBoundary, so the old code injected 'var ErrorBoundary'
    // which collided with the scaffold's class.
    //
    // Fix: only when the app REFERENCES a bare <ErrorBoundary> but does NOT declare
    // one, alias it via a NON-declaring assignment to the global (globalThis.
    // ErrorBoundary = globalThis.ErrorBoundary). Since the scaffold's class is already
    // global, this is a harmless self-assign that guarantees the bare identifier
    // resolves, with zero redeclaration risk. If the app declares its own, we inject
    // nothing.
    var _appDeclaresEB = /\\b(?:class|function|const|let|var)\\s+ErrorBoundary\\b/.test(_compiled);
    var _usesEB = /<ErrorBoundary[\\s/>]/.test(_compiled) || /\\bErrorBoundary\\b/.test(_compiled);
    var _ebPrefix = (!_appDeclaresEB && _usesEB)
      ? 'if (typeof globalThis !== "undefined" && typeof globalThis.ErrorBoundary === "undefined") { globalThis.ErrorBoundary = function(p){ return p.children; }; }\\n'
      : '';
    _s.textContent = _ebPrefix + _compiled + ';\\nif(typeof ${detectedComponentName}!=="undefined")window.${detectedComponentName}=${detectedComponentName};';
    document.body.appendChild(_s);
    console.log('[Preview] ✓ Compiled and injected: ${detectedComponentName}, exists:', typeof window['${detectedComponentName}']);
    // NOTE: the loading indicator is intentionally NOT hidden here. This is
    // only the Babel-COMPILE step — the compiled script has been injected
    // but not yet executed, React has not mounted, and Tailwind has nothing
    // to style yet. Hiding the loader this early left a visible gap of
    // neither loader nor styled content. The real mount (later script block)
    // keeps the loader visible until styling is CONFIRMED applied — see its
    // own doc comment for the full Tailwind load-order race writeup.
  } catch(e) {
    console.error('[Preview] Babel error:', e.message);
    window.__BABEL_FAILED__ = true;
    document.getElementById('loading-indicator').innerHTML = '<div style="text-align:center;padding:40px"><h3 style="color:#dc2626">Syntax Error</h3><pre style="background:#fef2f2;padding:16px;border-radius:8px;max-width:600px;margin:12px auto;overflow:auto;font-size:12px;color:#991b1b;text-align:left">' + String(e.message||e).replace(/</g,'&lt;').substring(0,500) + '</pre></div>';
  }
})();
</script>`

  // Design System Picker (#593): if the founder chose a system, this preview's
  // real HTML <head> must load ITS fonts — the model's generated App.tsx can
  // only reference font-family names inline; it has no <head> of its own to
  // inject a <link> into (single-file mode). Falls back to the prior hardcoded
  // Inter+Poppins for every preview that never had a chosen system.
  const chosenPreviewSystem = getDesignSystem(getChatData(id)?.designSystemId || '')
  const previewFontsLink = chosenPreviewSystem
    ? `<link href="${googleFontsUrl(chosenPreviewSystem)}" rel="stylesheet">`
    : `<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800;900&family=Poppins:wght@300;400;500;600;700;800;900&display=swap" rel="stylesheet">`
  // Computed server-side (not inline in the tailwind.config template literal —
  // that block is literal browser-side JS text, so a bare ternary written
  // there without ${} is emitted verbatim instead of evaluated; see the
  // comment at its use site below).
  const previewColorsJson = chosenPreviewSystem
    ? JSON.stringify({
        'brand-primary': chosenPreviewSystem.palette.accent,
        'dark-1': chosenPreviewSystem.palette.bg,
        'dark-2': chosenPreviewSystem.palette.surface,
        'dark-3': chosenPreviewSystem.palette.accent2,
      })
    : JSON.stringify({
        'brand-primary': '#5867EF',
        'dark-1': '#131726',
        'dark-2': '#22263c',
        'dark-3': '#31395a',
      })

  // Create simple HTML with the component
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Preview</title>
    ${dbTokenShim(dbToken, primitiveTokens, id)}
    <!-- Google Fonts: the founder's chosen design system, or Inter+Poppins default -->
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    ${previewFontsLink}
    <!-- Core: React 18 -->
    <!-- React 18 from CDN -->
    <script crossorigin src="https://unpkg.com/react@18/umd/react.development.js"></script>
    <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.development.js"></script>
    <!-- Pinned (was unpinned -- caused a real, platform-wide regression: a
         newer @babel/standalone release started requiring a filename option
         for the typescript preset, which broke every TSX preview with no
         warning until this exact version was traced down live). Also fixed
         at the call site below with an explicit filename option, so an
         unrelated future Babel change is defended twice, not just by
         staying pinned forever. -->
    <script src="https://unpkg.com/@babel/standalone@7.29.9/babel.min.js"></script>
    <script src="https://unpkg.com/lucide@0.344.0/dist/umd/lucide.min.js"></script>
    <script crossorigin src="https://unpkg.com/prop-types@15/prop-types.min.js"></script>
    <script src="https://unpkg.com/recharts@2.15.0/umd/Recharts.js"></script>
    <script src="https://cdn.tailwindcss.com"></script>
    <script>
      tailwind.config = {
        theme: {
          extend: {
            fontFamily: {
              sans: ${chosenPreviewSystem
                ? JSON.stringify([chosenPreviewSystem.fonts.body.family, chosenPreviewSystem.fonts.heading.family, 'system-ui', 'sans-serif'])
                : JSON.stringify(['Inter', 'Poppins', 'system-ui', 'sans-serif'])},
            },
            colors: ${previewColorsJson},
            boxShadow: {
              'ds-sm': '0 2px 4px rgba(19, 23, 38, 0.1), 0 1px 2px rgba(19, 23, 38, 0.06)',
              'ds-md': '0 4px 8px rgba(19, 23, 38, 0.12), 0 2px 4px rgba(19, 23, 38, 0.08)',
              'ds-lg': '0 12px 24px rgba(19, 23, 38, 0.15), 0 4px 8px rgba(19, 23, 38, 0.1)',
            },
            keyframes: {
              'fade-in': { from: { opacity: '0', transform: 'translateY(10px)' }, to: { opacity: '1', transform: 'translateY(0)' } },
              'slide-in': { from: { opacity: '0', transform: 'translateX(-10px)' }, to: { opacity: '1', transform: 'translateX(0)' } },
              'float': { '0%, 100%': { transform: 'translateY(0px)' }, '50%': { transform: 'translateY(-10px)' } },
            },
            animation: {
              'fade-in': 'fade-in 0.5s ease-out',
              'slide-in': 'slide-in 0.4s ease-out',
              'float': 'float 3s ease-in-out infinite',
            },
          },
        },
      }
    </script>
    <script src="/shadcn-components.js"></script>
    <script src="/aikit-components.js"></script>
    <!-- id'd so _tailwindStyleInjected() below can tell this static shell
         style apart from Tailwind's own injected one (#1881) -->
    <style id="ainative-base-styles">
      body { margin: 0; font-family: ${chosenPreviewSystem
        ? `'${chosenPreviewSystem.fonts.body.family}', '${chosenPreviewSystem.fonts.heading.family}', system-ui, sans-serif`
        : `'Inter', 'Poppins', system-ui, sans-serif`}; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
      *, *::before, *::after { box-sizing: border-box; }
      html { scroll-behavior: smooth; }
      h1, h2, h3, h4, h5, h6 { text-wrap: balance; }
      p { text-wrap: pretty; }
      /* Loading spinner shown until React renders */
      #loading-indicator {
        position: fixed; inset: 0; display: flex; flex-direction: column;
        align-items: center; justify-content: center; background: #f8fafc; z-index: 9999;
      }
      #loading-indicator .spinner {
        width: 40px; height: 40px; border: 3px solid #e2e8f0; border-top-color: #3b82f6;
        border-radius: 50%; animation: spin 0.8s linear infinite;
      }
      @keyframes spin { to { transform: rotate(360deg); } }
      #loading-indicator p { margin-top: 16px; color: #64748b; font-size: 14px; }
    </style>
    <script>
      // Timeout: if React doesn't render within 15s, show error
      setTimeout(function() {
        var root = document.getElementById('root');
        var loader = document.getElementById('loading-indicator');
        if (root && (!root.innerHTML || root.innerHTML.trim() === '') && loader) {
          loader.innerHTML = '<div style="text-align:center;padding:40px;"><h3 style="color:#1e293b;font-size:18px;">Preview Loading Slowly</h3><p style="color:#64748b;margin:8px 0;">CDN scripts are still loading. Try refreshing.</p><button onclick="location.reload()" style="background:#3b82f6;color:white;border:none;padding:10px 24px;border-radius:8px;cursor:pointer;font-size:14px;margin-top:12px;">Refresh</button></div>';
        }
      }, 15000);
    </script>
</head>
<body>
    <div id="loading-indicator"><div class="spinner"></div><p>Loading preview...</p></div>
    <!-- #root starts hidden — see the reveal script right before </body> for
         why (Tailwind CDN load-order race, found live 2026-10-19, same bug
         fixed in lib/sandpack/setup.ts for the Sandpack preview path). -->
    <div id="root" style="opacity: 0;"></div>
    <!-- Setup script: icons, hooks, libraries (plain JS, no Babel needed) -->
    <script>
      console.log('[Preview] Starting preview initialization...');

      // AX-5 ENFORCEMENT: Intercept React.createElement to ensure single h1
      // This works WITH React instead of fighting it
      const _originalCreateElement = React.createElement;
      let _h1Count = 0;
      // A bare component OBJECT (forwardRef/memo/lazy — shape { $$typeof, render })
      // placed in a CHILD position, e.g. {SomeIcon} or {chart} instead of
      // <SomeIcon/>, makes React throw the fatal "Objects are not valid as a
      // React child (found: object with keys {$$typeof, render})" crash overlay,
      // killing the whole preview. This happens for Recharts/forwardRef refs the
      // model references as values. Detect such a child and render it as an
      // element (if it's a component) or drop it — turning a hard crash into a
      // graceful, mostly-correct render.
      function _sanitizeChild(c) {
        if (c && typeof c === 'object' && c.$$typeof && c.type === undefined) {
          // It's a component definition object, not a React element. If it's
          // renderable (forwardRef/memo/function), mount it; else drop it.
          try {
            if (typeof c === 'function' || typeof c.render === 'function' || c.$$typeof) {
              return _originalCreateElement(c, null);
            }
          } catch (e) {}
          return null;
        }
        return c;
      }
      function _sanitizeChildren(v) {
        return Array.isArray(v) ? v.map(_sanitizeChild) : _sanitizeChild(v);
      }
      React.createElement = function(type) {
        var args = Array.prototype.slice.call(arguments);
        if (type === 'h1') {
          _h1Count++;
          if (_h1Count > 1) args[0] = 'h2'; // Convert extra h1 to h2
        }
        // Sanitize positional children (args[2..]) so a stray component object
        // can't crash the whole preview with "Objects are not valid as a React
        // child". Handles <div>{Icon}</div> and {list.map(...)} cases.
        if (args.length > 2) {
          for (var _i = 2; _i < args.length; _i++) args[_i] = _sanitizeChildren(args[_i]);
        }
        // Also sanitize a children PROP (arg[1].children) — components that
        // receive a component-object via the children prop rather than a
        // positional arg (e.g. AIKit stubs that spread props).
        if (args[1] && typeof args[1] === 'object' && 'children' in args[1]) {
          try { args[1] = Object.assign({}, args[1], { children: _sanitizeChildren(args[1].children) }); } catch (e) {}
        }
        return _originalCreateElement.apply(React, args);
      };

      // Make React hooks available. CRITICAL: the compiled App runs in a
      // SEPARATE global-scope <script>, so these must be on window — a plain
      // const here is script-scoped and the App would throw "useState is not
      // defined" and render blank (the #1 cause of blank previews).
      const { useState, useEffect, useCallback, useMemo, useRef, useContext, createContext, Fragment } = React;
      window.useState = useState; window.useEffect = useEffect;
      window.useCallback = useCallback; window.useMemo = useMemo;
      window.useRef = useRef; window.useContext = useContext;
      window.createContext = createContext; window.Fragment = Fragment;
      // Also expose the less-common hooks apps sometimes use.
      window.useReducer = React.useReducer; window.useLayoutEffect = React.useLayoutEffect;
      window.useId = React.useId; window.useTransition = React.useTransition;
      window.useDeferredValue = React.useDeferredValue; window.useImperativeHandle = React.useImperativeHandle;
      console.log('[Preview] React hooks loaded + exposed on window:', { useState: !!window.useState, useEffect: !!window.useEffect });

      // Create React components from Lucide vanilla SVG icon definitions
      // lucide (vanilla) exports icons as ["svg", {svgAttrs}, [[tag, attrs], ...]]
      const _lucideIcons = window.lucide || {};
      function _createLucideIcon(name) {
        const iconData = _lucideIcons[name];
        if (!iconData || !Array.isArray(iconData)) return function FallbackIcon(props) {
          return React.createElement('span', { className: props.className || '', style: props.style }, '');
        };
        // iconData[0] = "svg", iconData[1] = svg attrs, iconData[2] = children array
        const children = iconData[2] || [];
        return function LucideIcon({ className = 'w-4 h-4', size, color, strokeWidth, fill, style, ...rest }) {
          const s = size || undefined;
          return React.createElement('svg', {
            xmlns: 'http://www.w3.org/2000/svg',
            width: s || 24,
            height: s || 24,
            viewBox: '0 0 24 24',
            fill: fill || 'none',
            stroke: color || 'currentColor',
            strokeWidth: strokeWidth || 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            className: className,
            style: style,
            ...rest
          }, ...children.map(function(child, i) {
            // child is [tagName, attributes]
            var tag = child[0];
            var attrs = Object.assign({}, child[1] || {}, { key: i });
            // Convert hyphenated attrs to camelCase for React
            if (attrs['stroke-width']) { attrs.strokeWidth = attrs['stroke-width']; delete attrs['stroke-width']; }
            if (attrs['stroke-linecap']) { attrs.strokeLinecap = attrs['stroke-linecap']; delete attrs['stroke-linecap']; }
            if (attrs['stroke-linejoin']) { attrs.strokeLinejoin = attrs['stroke-linejoin']; delete attrs['stroke-linejoin']; }
            if (attrs['fill-rule']) { attrs.fillRule = attrs['fill-rule']; delete attrs['fill-rule']; }
            if (attrs['clip-rule']) { attrs.clipRule = attrs['clip-rule']; delete attrs['clip-rule']; }
            return React.createElement(tag, attrs);
          }));
        };
      }

      // Create all icon components
      const _iconNames = Object.keys(_lucideIcons);
      const _iconComponents = {};
      _iconNames.forEach(function(name) {
        _iconComponents[name] = _createLucideIcon(name);
      });

      // Safe icon accessor — returns fallback circle for unknown icons
      // All returned functions are tagged with _isLucideIcon for detection
      function _getIcon(name) {
        if (_iconComponents[name]) {
          _iconComponents[name]._isLucideIcon = true;
          return _iconComponents[name];
        }
        var fallback = function UnknownIcon(props) {
          var cn = (props && props.className) || 'w-4 h-4';
          var sz = (props && props.size) || 24;
          var clr = (props && props.color) || 'currentColor';
          return React.createElement('svg', {
            xmlns: 'http://www.w3.org/2000/svg', width: sz, height: sz,
            viewBox: '0 0 24 24', fill: 'none', stroke: clr, strokeWidth: 2,
            strokeLinecap: 'round', strokeLinejoin: 'round', className: cn
          }, React.createElement('circle', { cx: '12', cy: '12', r: '10' }));
        };
        fallback._isLucideIcon = true;
        return fallback;
      }

      // Create all common icon constants using safe accessor
      const Search = _getIcon("Search");
      const Menu = _getIcon("Menu");
      const X = _getIcon("X");
      const ChevronDown = _getIcon("ChevronDown");
      const ChevronRight = _getIcon("ChevronRight");
      const ChevronLeft = _getIcon("ChevronLeft");
      const ChevronUp = _getIcon("ChevronUp");
      const Home = _getIcon("Home");
      const Settings = _getIcon("Settings");
      const Users = _getIcon("Users");
      const BarChart3 = _getIcon("BarChart3");
      const FileText = _getIcon("FileText");
      const Bell = _getIcon("Bell");
      const Mail = _getIcon("Mail");
      const Star = _getIcon("Star");
      const Heart = _getIcon("Heart");
      const ShoppingCart = _getIcon("ShoppingCart");
      const Plus = _getIcon("Plus");
      const Minus = _getIcon("Minus");
      const Edit = _getIcon("Pencil");
      const Edit2 = _getIcon("Pencil");
      const Pencil = _getIcon("Pencil");
      const Trash2 = _getIcon("Trash2");
      const Eye = _getIcon("Eye");
      const EyeOff = _getIcon("EyeOff");
      const Check = _getIcon("Check");
      const AlertCircle = _getIcon("AlertCircle");
      const Info = _getIcon("Info");
      const HelpCircle = _getIcon("HelpCircle");
      const ArrowRight = _getIcon("ArrowRight");
      const ArrowLeft = _getIcon("ArrowLeft");
      const ArrowUp = _getIcon("ArrowUp");
      const ArrowDown = _getIcon("ArrowDown");
      const ExternalLink = _getIcon("ExternalLink");
      const Download = _getIcon("Download");
      const Upload = _getIcon("Upload");
      const Share2 = _getIcon("Share2");
      const Filter = _getIcon("Filter");
      const Calendar = _getIcon("Calendar");
      const Clock = _getIcon("Clock");
      const MapPin = _getIcon("MapPin");
      const Phone = _getIcon("Phone");
      const Globe = _getIcon("Globe");
      const Lock = _getIcon("Lock");
      const Unlock = _getIcon("Unlock");
      const Shield = _getIcon("Shield");
      const Zap = _getIcon("Zap");
      const TrendingUp = _getIcon("TrendingUp");
      const TrendingDown = _getIcon("TrendingDown");
      const Activity = _getIcon("Activity");
      const DollarSign = _getIcon("DollarSign");
      const CreditCard = _getIcon("CreditCard");
      const Package = _getIcon("Package");
      const Truck = _getIcon("Truck");
      const Gift = _getIcon("Gift");
      const Sun = _getIcon("Sun");
      const Moon = _getIcon("Moon");
      const Laptop = _getIcon("Laptop");
      const Smartphone = _getIcon("Smartphone");
      const Code = _getIcon("Code");
      const Terminal = _getIcon("Terminal");
      const GitBranch = _getIcon("GitBranch");
      const Send = _getIcon("Send");
      const MessageSquare = _getIcon("MessageSquare");
      const MessageCircle = _getIcon("MessageCircle");
      const Bookmark = _getIcon("Bookmark");
      const Tag = _getIcon("Tag");
      const Copy = _getIcon("Copy");
      const Save = _getIcon("Save");
      const RefreshCw = _getIcon("RefreshCw");
      const MoreHorizontal = _getIcon("MoreHorizontal");
      const MoreVertical = _getIcon("MoreVertical");
      const Layers = _getIcon("Layers");
      const Layout = _getIcon("Layout");
      const Grid = _getIcon("Grid3x3");
      const List = _getIcon("List");
      // NOTE: BarChart / LineChart / PieChart are intentionally NOT bound to
      // lucide icons here — they collide with the Recharts chart component names
      // that generated apps use for real charts (144 chart-uses vs 7 icon-uses
      // across generations). Binding them to icons made a chart element resolve
      // to a 24x24 icon and render an empty panel. They are assigned to the
      // Recharts components in the recharts setup below. Apps needing the ICON
      // use the 3-suffixed variant (BarChart3 etc.). (#197)
      const Target = _getIcon("Target");
      const Award = _getIcon("Award");
      const Sparkles = _getIcon("Sparkles");
      const Rocket = _getIcon("Rocket");
      const Building2 = _getIcon("Building2");
      const Briefcase = _getIcon("Briefcase");
      const BookOpen = _getIcon("BookOpen");
      const Bot = _getIcon("Bot");
      const Brain = _getIcon("Brain");
      const LogOut = _getIcon("LogOut");
      const LogIn = _getIcon("LogIn");
      const UserPlus = _getIcon("UserPlus");
      const Users2 = _getIcon("Users2");
      const FolderOpen = _getIcon("FolderOpen");
      const File = _getIcon("File");
      const Box = _getIcon("Box");
      const Inbox = _getIcon("Inbox");
      const CircleDot = _getIcon("CircleDot");
      const Wand2 = _getIcon("Wand2");
      const Palette = _getIcon("Palette");
      const Lightbulb = _getIcon("Lightbulb");
      const Newspaper = _getIcon("Newspaper");
      const GraduationCap = _getIcon("GraduationCap");
      const Hexagon = _getIcon("Hexagon");
      const Maximize = _getIcon("Maximize");
      const Minimize = _getIcon("Minimize");
      const Maximize2 = _getIcon("Maximize2");
      const Minimize2 = _getIcon("Minimize2");
      // Additional commonly-used icons
      const Play = _getIcon("Play");
      const Pause = _getIcon("Pause");
      const SkipForward = _getIcon("SkipForward");
      const SkipBack = _getIcon("SkipBack");
      const Volume2 = _getIcon("Volume2");
      const VolumeX = _getIcon("VolumeX");
      const Mic = _getIcon("Mic");
      const MicOff = _getIcon("MicOff");
      const Camera = _getIcon("Camera");
      const Video = _getIcon("Video");
      const Image = _getIcon("Image");
      const Music = _getIcon("Music");
      const Wifi = _getIcon("Wifi");
      const Cloud = _getIcon("Cloud");
      const Database = _getIcon("Database");
      const Server = _getIcon("Server");
      const HardDrive = _getIcon("HardDrive");
      const Monitor = _getIcon("Monitor");
      const Cpu = _getIcon("Cpu");
      const Github = _getIcon("Github");
      const Twitter = _getIcon("Twitter");
      const Linkedin = _getIcon("Linkedin");
      const Facebook = _getIcon("Facebook");
      const Instagram = _getIcon("Instagram");
      const Youtube = _getIcon("Youtube");
      const Hash = _getIcon("Hash");
      const AtSign = _getIcon("AtSign");
      const Paperclip = _getIcon("Paperclip");
      const Link = _getIcon("Link");
      const Clipboard = _getIcon("Clipboard");
      const Printer = _getIcon("Printer");
      const RotateCcw = _getIcon("RotateCcw");
      const Move = _getIcon("Move");
      const Grip = _getIcon("Grip");
      const Table2 = _getIcon("Table2");
      const Trophy = _getIcon("Trophy");
      const Flag = _getIcon("Flag");
      const Flame = _getIcon("Flame");
      const Brush = _getIcon("Brush");
      const Pen = _getIcon("Pen");
      const Network = _getIcon("Network");
      const Workflow = _getIcon("Workflow");
      const Route = _getIcon("Route");
      const Compass = _getIcon("Compass");
      const Navigation = _getIcon("Navigation");
      const UserMinus = _getIcon("UserMinus");
      const UserCheck = _getIcon("UserCheck");
      const FolderClosed = _getIcon("FolderClosed");
      const FilePlus = _getIcon("FilePlus");
      const FileCheck = _getIcon("FileCheck");
      const FileX = _getIcon("FileX");
      const Boxes = _getIcon("Boxes");
      const Archive = _getIcon("Archive");
      const Circle = _getIcon("Circle");
      const Square = _getIcon("Square");
      const Triangle = _getIcon("Triangle");
      const Octagon = _getIcon("Octagon");
      const Pentagon = _getIcon("Pentagon");
      const Crosshair = _getIcon("Crosshair");
      const MousePointer = _getIcon("MousePointer");
      const Fingerprint = _getIcon("Fingerprint");
      const QrCode = _getIcon("QrCode");
      const ScanLine = _getIcon("ScanLine");
      const CircuitBoard = _getIcon("CircuitBoard");
      const Headphones = _getIcon("Headphones");
      const AlertTriangle = _getIcon("AlertTriangle");
      const CheckCircle = _getIcon("CheckCircle");
      const CheckCircle2 = _getIcon("CheckCircle2");
      const XCircle = _getIcon("XCircle");
      const MinusCircle = _getIcon("MinusCircle");
      const PlusCircle = _getIcon("PlusCircle");
      const ArrowUpRight = _getIcon("ArrowUpRight");
      const ArrowDownRight = _getIcon("ArrowDownRight");
      const ChevronFirst = _getIcon("ChevronFirst");
      const ChevronLast = _getIcon("ChevronLast");
      const Repeat = _getIcon("Repeat");
      const Shuffle = _getIcon("Shuffle");
      const SlidersHorizontal = _getIcon("SlidersHorizontal");
      const Cog = _getIcon("Settings"); // alias
      const Gear = _getIcon("Settings"); // alias

      // Make ALL lucide icons available as window globals so any icon name works in JSX.
      // The component detector's _isIconWrapper check prevents these from being picked as page components.
      _iconNames.forEach(function(name) {
        var icon = _getIcon(name);
        if (!window[name]) window[name] = icon;
      });

      console.log('[Preview] Lucide icons loaded:', _iconNames.length, 'icons available on window');

      // Make Recharts available globally
      const recharts = window.Recharts || {};
      const {
        LineChart: ReLineChart, Line, BarChart: ReBarChart, Bar,
        PieChart: RePieChart, Pie, Cell, AreaChart, Area,
        RadarChart, Radar, PolarGrid, PolarAngleAxis, PolarRadiusAxis,
        ComposedChart, Scatter, ScatterChart,
        XAxis, YAxis, CartesianGrid, Tooltip: RechartsTooltip,
        Legend, ResponsiveContainer, RadialBarChart, RadialBar,
        Treemap, Funnel, FunnelChart
      } = recharts;
      // Bind the BARE chart names to the Recharts components (the icon consts for
      // these 3 were intentionally NOT declared above, so there is no collision).
      // Generated apps use <BarChart>/<LineChart>/<PieChart> for real charts;
      // these consts are what the compiled app resolves in global scope. (#197)
      const BarChart = ReBarChart, LineChart = ReLineChart, PieChart = RePieChart;
      // CRITICAL: the compiled app runs in a SEPARATE global-scope <script>, so
      // these block-scoped consts are invisible to it — using <RePieChart>,
      // <Pie>, <ResponsiveContainer> etc. would throw "Element type is invalid:
      // ...got undefined". Expose every Recharts component on window so the app
      // script can resolve them. Do NOT clobber the lucide icon names already on
      // window (PieChart/LineChart/BarChart are icons); only add the Re* aliases
      // and the recharts-only names.
      var _rechartsGlobals = {
        ReLineChart: ReLineChart, ReBarChart: ReBarChart, RePieChart: RePieChart,
        Line: Line, Bar: Bar, Pie: Pie, Cell: Cell, Area: Area, AreaChart: AreaChart,
        RadarChart: RadarChart, Radar: Radar, PolarGrid: PolarGrid,
        PolarAngleAxis: PolarAngleAxis, PolarRadiusAxis: PolarRadiusAxis,
        ComposedChart: ComposedChart, Scatter: Scatter, ScatterChart: ScatterChart,
        XAxis: XAxis, YAxis: YAxis, CartesianGrid: CartesianGrid,
        RechartsTooltip: RechartsTooltip, Legend: Legend,
        ResponsiveContainer: ResponsiveContainer, RadialBarChart: RadialBarChart,
        RadialBar: RadialBar, Treemap: Treemap, Funnel: Funnel, FunnelChart: FunnelChart
      };
      Object.keys(_rechartsGlobals).forEach(function(k) {
        if (_rechartsGlobals[k] && !window[k]) window[k] = _rechartsGlobals[k];
      });
      // NAME COLLISION FIX (builder#197): the bare names BarChart / LineChart /
      // PieChart are ALSO lucide icon names, and the icons were assigned to
      // window first, so a generated chart element using those bare names
      // resolved to the tiny static ICON, not the Recharts chart, silently
      // rendering an empty panel. Generated apps overwhelmingly use these names
      // for CHARTS (with data and Bar/Line/Pie children), so the Recharts
      // component must win for the bare name. The icon stays reachable via its
      // 3-suffixed variant (BarChart3 etc., already exposed) for the rare icon
      // use. Only override when Recharts actually provides the chart.
      if (ReBarChart) window.BarChart = ReBarChart;
      if (ReLineChart) window.LineChart = ReLineChart;
      if (RePieChart) window.PieChart = RePieChart;
      // Tooltip is commonly imported bare from recharts; only set it if a lucide
      // icon named Tooltip isn't already occupying the slot.
      if (RechartsTooltip && !window.Tooltip) window.Tooltip = RechartsTooltip;
      console.log('[Preview] Recharts loaded:', !!recharts.LineChart, '| exposed on window:', Object.keys(_rechartsGlobals).filter(function(k){return !!window[k]}).length);

      // Make AIKit / AINative Primitive components available
      const aikit = window.AIKitComponents || {};
      const {
        StreamingIndicator, VideoPlayer, CodeDisplay, StreamingText,
        ChatBubble, MediaGallery, Skeleton, SkeletonCard,
        MetricCard, EmptyState,
        AIKitSidebar, AIKitHeader, AIKitBreadcrumb, AIKitPagination,
        AIKitStepper, AIKitTimeline, AIKitTable, AIKitRating,
        AIKitProductCard, AIKitPriceCard, AIKitAvatar, AIKitBanner,
        AgentCard, SwarmView, AgentTimeline, ConnectionStatus,
        TokenUsageBar, SafetyBadge, GuardrailPanel
      } = aikit;
      console.log('[Preview] AIKit loaded:', Object.keys(aikit).length, 'components');

      // Make shadcn components available
      const { Button, Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter,
              Input, Label, Badge, Avatar, AvatarImage, AvatarFallback, Table, TableHeader,
              TableBody, TableRow, TableHead, TableCell, Separator,
              Dialog, DialogOverlay, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
              Select, SelectTrigger, SelectValue, SelectContent, SelectItem,
              Tabs, TabsList, TabsTrigger, TabsContent,
              Progress, CircularProgress, Checkbox, RadioGroup, RadioGroupItem,
              Accordion, AccordionItem, AccordionTrigger, AccordionContent,
              Toast, ToastTitle, ToastDescription,
              Alert, AlertTitle, AlertDescription,
              Popover, PopoverTrigger, PopoverContent,
              // Drifted out of sync with lib/sandpack/shadcn-bundle.ts's real
              // exports (same root-cause class as #1277/#1278/#1281/#1283) --
              // these were never destructured here, so they never got copied
              // onto window by the Object.keys(allComponents) loop below and
              // stayed undefined for the compiled app's separate script scope.
              Switch, Textarea, Slider,
              Tooltip, TooltipProvider, TooltipTrigger, TooltipContent,
              DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem,
              DropdownMenuSeparator, DropdownMenuLabel,
              ScrollArea, ScrollBar,
              cn } = window.ShadcnComponents || {};

      // Check all shadcn components
      const allComponents = {
        Button, Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter,
        Input, Label, Badge, Avatar, AvatarImage, AvatarFallback, Table, TableHeader,
        TableBody, TableRow, TableHead, TableCell, Separator,
        Dialog, DialogOverlay, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
        Select, SelectTrigger, SelectValue, SelectContent, SelectItem,
        Tabs, TabsList, TabsTrigger, TabsContent,
        Progress, CircularProgress, Checkbox, RadioGroup, RadioGroupItem,
        Accordion, AccordionItem, AccordionTrigger, AccordionContent,
        Toast, ToastTitle, ToastDescription,
        Alert, AlertTitle, AlertDescription,
        Popover, PopoverTrigger, PopoverContent,
        Switch, Textarea, Slider,
        Tooltip, TooltipProvider, TooltipTrigger, TooltipContent,
        DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem,
        DropdownMenuSeparator, DropdownMenuLabel,
        ScrollArea, ScrollBar,
        cn
      };

      const missingComponents = Object.entries(allComponents)
        .filter(([name, comp]) => !comp)
        .map(([name]) => name);

      // Real bug found live (Dispatch, 2026-09-11, customer-reported): this
      // destructure only ever created BLOCK-SCOPED consts in the setup
      // script — never assigned onto window. The compiled APP runs in a
      // SEPARATE global-scope <script> tag (same architectural fact #197
      // already fixed for Recharts a few lines above — see that fix's own
      // "CRITICAL: the compiled app runs in a SEPARATE global-scope
      // <script>" comment), so Card/Button/Input/Label/Dialog/etc. were
      // genuinely undefined the instant a generated component (e.g.
      // Dispatch's Customers()) referenced them as JSX tags — a real
      // ReferenceError-class throw, not a hallucinated-import problem.
      // Confirmed live: Customers() (uses Card/CardContent/Button/Dialog/
      // DialogContent/Label/Input/Separator) rendered as a completely blank,
      // empty area; Schedule() (uses none of these) rendered correctly.
      // Same fix as #197: copy every real (non-falsy) shadcn component onto
      // window, mirroring _rechartsGlobals exactly.
      Object.keys(allComponents).forEach(function(k) {
        if (allComponents[k] && !window[k]) window[k] = allComponents[k];
      });

      console.log('[Preview] Shadcn components loaded:', {
        Button: !!Button,
        Card: !!Card,
        Input: !!Input,
        Tabs: !!Tabs,
        TabsList: !!TabsList,
        TabsTrigger: !!TabsTrigger,
        TabsContent: !!TabsContent,
        Separator: !!Separator,
        cn: !!cn
      });

      if (missingComponents.length > 0) {
        console.error('[Preview] ✗ Missing shadcn components:', missingComponents);
      }

      // Sample data for components
      const products = [
        { id: 1, name: 'Product 1', price: 29.99, image: 'https://via.placeholder.com/200' },
        { id: 2, name: 'Product 2', price: 39.99, image: 'https://via.placeholder.com/200' }
      ];

      // Create an error boundary to catch React rendering errors
      class ErrorBoundary extends React.Component {
        constructor(props) {
          super(props);
          this.state = { hasError: false, error: null, errorInfo: null, retries: 0 };
        }

        static getDerivedStateFromError(error) {
          return { hasError: true };
        }

        componentDidCatch(error, errorInfo) {
          console.error('[Preview] React Error Boundary caught error:', error);
          console.error('[Preview] Error info:', errorInfo);
          // Retry once before showing the "Refining" fallback. A transient mount
          // error (e.g. a race where an async ZeroDB fetch resolves mid-render)
          // often renders fine on a second attempt — showing "Refining" on an
          // app that actually works looks broken to users (#145). Re-mount the
          // subtree by clearing hasError; only give up after 1 retry.
          if (this.state.retries < 1) {
            console.log('[Preview] ErrorBoundary retry ' + (this.state.retries + 1) + ' before fallback');
            setTimeout(() => {
              this.setState(function(s) { return { hasError: false, error: null, errorInfo: null, retries: s.retries + 1 }; });
            }, 150);
            return;
          }
          this.setState({ error: error, errorInfo: errorInfo });
        }

        render() {
          if (this.state.hasError) {
            // Graceful fallback — never dump a raw red React error at the user.
            // A runtime render crash (e.g. a component object used as a child)
            // shows a clean "refining" card instead of the scary stack. The raw
            // error is kept in a collapsed <details> for debugging only.
            return React.createElement('div', {
              style: { minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f8fafc', fontFamily: 'system-ui, -apple-system, sans-serif', padding: '24px' }
            }, React.createElement('div', {
              style: { maxWidth: '440px', textAlign: 'center', background: '#fff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '40px 32px', boxShadow: '0 4px 24px rgba(0,0,0,0.06)' }
            }, [
              React.createElement('div', { key: 'icon', style: { fontSize: '40px', marginBottom: '12px' } }, '🛠️'),
              React.createElement('h1', { key: 'title', style: { fontSize: '20px', fontWeight: 700, color: '#0f172a', margin: '0 0 8px' } }, 'Refining your app'),
              React.createElement('p', { key: 'body', style: { fontSize: '14px', color: '#475569', lineHeight: 1.6, margin: '0 0 16px' } }, 'AINative built a first version but it needs another pass to render cleanly. Try regenerating — the next attempt usually gets it.'),
              // #1592 real bug found live (fluent, a React runtime crash — "TypeError:
              // destroy is not a function" — caught by this exact boundary): the copy
              // above has always said "Try regenerating," but no button existed to do
              // it — this boundary only ever rendered the message and a <details>
              // block, a genuine dead end identical in spirit to the #1550/#1560 fix
              // for the OTHER two error pages in this same file (Preview Unavailable,
              // Component Not Found), which this boundary was never given. Posts the
              // same 'ainative-preview-nav'/'regenerate' message StandalonePreviewRegenerate.tsx
              // already listens for everywhere else in this file.
              React.createElement('button', {
                key: 'regenerate',
                onClick: function () {
                  try { window.parent.postMessage({ type: 'ainative-preview-nav', action: 'regenerate' }, '*'); } catch (e) {}
                },
                style: { background: 'rgb(59, 130, 246)', color: '#fff', border: 'none', padding: '10px 24px', borderRadius: '6px', fontWeight: 500, cursor: 'pointer', fontSize: '14px' }
              }, '↻ Regenerate'),
              React.createElement('details', { key: 'details', style: { textAlign: 'left', marginTop: '16px' } }, [
                React.createElement('summary', { key: 'summary', style: { fontSize: '12px', color: '#94a3b8', cursor: 'pointer' } }, 'Technical details'),
                React.createElement('pre', { key: 'stack', style: { fontSize: '11px', color: '#64748b', background: '#f1f5f9', padding: '10px', borderRadius: '8px', overflow: 'auto', marginTop: '8px' } },
                  (this.state.error?.toString() || 'Unknown error') + '\\n\\n' + (this.state.errorInfo?.componentStack || '')
                )
              ])
            ]));
          }
          return this.props.children;
        }
      }
      // The component-render script runs in a SEPARATE script tag (global
      // scope) and references ErrorBoundary as a bare identifier — but a class
      // declaration is script-scoped, not a global. Expose it on window so the
      // renderer can wrap the app in it (fixes "ErrorBoundary is not defined").
      window.ErrorBoundary = ErrorBoundary;

    </script>
    ${componentScriptBlock}
    <!-- Component detection and rendering — wait for Babel to process text/babel scripts -->
    <script>
      // Skip component detection if Babel compilation failed
      if (window.__BABEL_FAILED__) {
        console.log('[Preview] Skipping component detection — Babel failed');
      } else {
      try {

        // Find the main page component to render.
        // Strategy: Check known component name patterns FIRST (most reliable),
        // then fall back to scanning window for anything that looks like a page component.
        let Component = null;

        // Step 1: Try to find component by eval in local scope (Babel scope)
        // These are the most common names Claude generates for page components
        // Page component names to try (NO single-word names that could be Lucide icons!)
        const _pageNames = [
          // Landing pages
          'LandingPage', 'TaskFlowLanding', 'InkFlowLanding', 'ReviewBotLanding',
          'ReviewBotLandingPage', 'CodeLensLanding', 'DevPulseLanding',
          // Dashboards
          'Dashboard', 'ProjectDashboard', 'SalesDashboard', 'AgentOpsDashboard',
          'AdminDashboard', 'AnalyticsDashboard', 'MetricsDashboard',
          'AgentMonitoringDashboard', 'SocialMediaDashboard',
          // Panels
          'AdminPanel', 'ControlPanel',
          // E-commerce
          'EcommercePage', 'EcommerceApp', 'EcommerceSite', 'StorePage',
          'SneakerStore', 'SneakerShop', 'SneakerStorePage',
          'ShoppingApp', 'CartPage', 'ProductListingPage', 'ProductListPage',
          // Content
          'BlogPage', 'BlogLayout',
          // Marketplace / Hub / Docs
          'MarketplacePage', 'AgentHubMarketplace', 'AgentHub',
          'DocsPage', 'DocumentationPage', 'ApiDocsPage',
          'GateForgeDocs', 'GateForgeApp',
          // Apps
          'HomePage', 'MainApp', 'PageLayout',
          'TodoList', 'TodoApp', 'ChatApp', 'ChatInterface',
          // Generic (last resort, icon check will filter)
          'App', 'Main', 'Component', 'Page',
        ];

        // Suffixes that indicate a page-level component
        const _componentSuffixes = ['Page', 'App', 'Dashboard', 'Panel', 'Landing', 'Site', 'View', 'Store', 'Shop', 'Marketplace', 'Hub', 'Docs', 'Portal', 'Interface', 'Platform'];

        console.log('[Preview] Searching for page component...');

        // Check if a function was created by _getIcon (our Lucide wrapper)
        function _isIconWrapper(fn) {
          if (!fn) return false;
          if (fn._isLucideIcon) return true;
          var str = fn.toString();
          return str.length < 600 && (str.includes('viewBox') || str.includes('UnknownIcon') || str.includes('LucideIcon') || str.includes('0 0 24 24'));
        }

        // PRIORITY 1: Use the server-detected component name (most reliable)
        var _detectedName = window.__DETECTED_COMPONENT_NAME__;
        if (_detectedName) {
          try {
            var _detected = new Function('return typeof ' + _detectedName + ' !== "undefined" ? ' + _detectedName + ' : undefined')();
            if (typeof _detected === 'function' && !_isIconWrapper(_detected)) {
              Component = _detected;
              console.log('[Preview] ✓ Found component via server detection: ' + _detectedName);
            }
          } catch(e) {}
        }

        // PRIORITY 2: Build a safe component registry for known names
        if (!Component) {
          var _localComponents = {};
          _pageNames.forEach(function(n) {
            try { _localComponents[n] = new Function('return typeof ' + n + ' !== "undefined" ? ' + n + ' : undefined')(); } catch(e) {}
          });

          for (const name of _pageNames) {
            try {
              const fn = _localComponents[name];
              if (typeof fn === 'function' && !_isIconWrapper(fn)) {
                Component = fn;
                console.log('[Preview] ✓ Found component: ' + name + ' (local scope)');
                break;
              }
            } catch (e) {}
          }
        }

        // Client-side PascalCase fallback (builder#82): the server binds the
        // synthetic name for anonymous default exports — resolve it directly here
        // in case the server-detection path above missed it (e.g. name shadowed).
        if (!Component) {
          try {
            var _anon = new Function('return typeof __PreviewDefault !== "undefined" ? __PreviewDefault : undefined')();
            if (typeof _anon === 'function' && !_isIconWrapper(_anon)) {
              Component = _anon;
              console.log('[Preview] ✓ Found component via synthetic default name');
            }
          } catch(e) {}
        }

        // If not found, search window for names ending with page-like suffixes
        if (!Component) {
          for (const key in window) {
            if (typeof window[key] === 'function' && /^[A-Z]/.test(key)) {
              // Check if name ends with a page suffix
              const matchesSuffix = _componentSuffixes.some(function(s) { return key.endsWith(s); });
              // Also skip known AIKit component names
              const _aikitNames = ['SwarmView', 'AgentCard', 'AgentTimeline', 'ConnectionStatus', 'TokenUsageBar', 'SafetyBadge', 'GuardrailPanel', 'AIKitSidebar', 'AIKitHeader', 'AIKitTable', 'AIKitBreadcrumb', 'AIKitPagination', 'AIKitStepper', 'AIKitTimeline', 'AIKitRating', 'AIKitProductCard', 'AIKitPriceCard', 'AIKitAvatar', 'AIKitBanner', 'MetricCard', 'MediaGallery', 'Skeleton', 'SkeletonCard', 'EmptyState', 'StreamingIndicator', 'VideoPlayer', 'CodeDisplay', 'StreamingText', 'ChatBubble'];
              if (matchesSuffix && key !== 'React' && key !== 'ReactDOM' && !_isIconWrapper(window[key]) && !_aikitNames.includes(key)) {
                Component = window[key];
                console.log('[Preview] ✓ Found component: ' + key + ' (window, suffix match)');
                break;
              }
            }
          }
        }

        // Last resort: find any window function that's NOT a known library component
        if (!Component) {
          // Build a comprehensive set of names to skip
          const _skipNames = new Set([
            'React', 'ReactDOM', 'Babel', 'ErrorBoundary', 'ShadcnComponents',
            'UnknownIcon', 'LucideIcon', 'FallbackIcon',
            // All shadcn component names
            'Button', 'Card', 'CardHeader', 'CardTitle', 'CardDescription', 'CardContent', 'CardFooter',
            'Input', 'Label', 'Badge', 'Avatar', 'AvatarImage', 'AvatarFallback',
            'Table', 'TableHeader', 'TableBody', 'TableRow', 'TableHead', 'TableCell',
            'Separator', 'Dialog', 'DialogOverlay', 'DialogContent', 'DialogHeader',
            'DialogTitle', 'DialogDescription', 'DialogFooter', 'Select', 'SelectTrigger',
            'SelectValue', 'SelectContent', 'SelectItem', 'Tabs', 'TabsList', 'TabsTrigger',
            'TabsContent', 'Progress', 'CircularProgress', 'Checkbox', 'RadioGroup',
            'RadioGroupItem', 'Accordion', 'AccordionItem', 'AccordionTrigger',
            'AccordionContent', 'Toast', 'ToastTitle', 'ToastDescription',
            'Alert', 'AlertTitle', 'AlertDescription', 'Popover', 'PopoverTrigger', 'PopoverContent',
            'Switch', 'Textarea', 'Slider',
            'Tooltip', 'TooltipProvider', 'TooltipTrigger', 'TooltipContent',
            'DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem',
            'DropdownMenuSeparator', 'DropdownMenuLabel',
            'ScrollArea', 'ScrollBar',
            ..._iconNames,
          // AIKit / AINative Primitive components
          'StreamingIndicator', 'VideoPlayer', 'CodeDisplay', 'StreamingText',
          'ChatBubble', 'MediaGallery', 'Skeleton', 'SkeletonCard', 'MetricCard', 'EmptyState',
          'AIKitSidebar', 'AIKitHeader', 'AIKitBreadcrumb', 'AIKitPagination',
          'AIKitStepper', 'AIKitTimeline', 'AIKitTable', 'AIKitRating',
          'AIKitProductCard', 'AIKitPriceCard', 'AIKitAvatar', 'AIKitBanner',
          'AgentCard', 'SwarmView', 'AgentTimeline', 'ConnectionStatus',
          'TokenUsageBar', 'SafetyBadge', 'GuardrailPanel',
          // Recharts
          'ReLineChart', 'ReBarChart', 'RePieChart', 'ResponsiveContainer',
          'XAxis', 'YAxis', 'CartesianGrid', 'RechartsTooltip', 'Legend',
          'Line', 'Bar', 'Pie', 'Cell', 'AreaChart', 'Area',
          'RadarChart', 'Radar', 'PolarGrid', 'PolarAngleAxis', 'PolarRadiusAxis',
          'ComposedChart', 'Scatter', 'ScatterChart', 'RadialBarChart', 'RadialBar',
          'Treemap', 'Funnel', 'FunnelChart',
          ]);
          // Also skip single-word names under 8 chars (likely icons or utils)
          for (const key in window) {
            if (typeof window[key] === 'function' && /^[A-Z]/.test(key) && !_skipNames.has(key)) {
              // Prefer names with 2+ words or longer than 8 chars (page components)
              if ((key.length > 8 || /[a-z][A-Z]/.test(key)) && !_isIconWrapper(window[key])) {
                Component = window[key];
                console.log('[Preview] ✓ Found component: ' + key + ' (window, last resort)');
                break;
              }
            }
          }
        }

        if (Component) {
          console.log('[Preview] Component found, attempting to render...', Component.name || 'Anonymous');
          const rootElement = document.getElementById('root');
          console.log('[Preview] Root element:', rootElement);

          const root = ReactDOM.createRoot(rootElement);
          console.log('[Preview] React root created:', root);

          // Wrap component in ErrorBoundary to catch rendering errors. Resolve
          // it from window (set in the setup script) with a passthrough fallback
          // so a scope miss degrades to rendering the app un-wrapped instead of
          // crashing with "ErrorBoundary is not defined".
          const _EB = (typeof window !== 'undefined' && window.ErrorBoundary)
            ? window.ErrorBoundary
            : (typeof ErrorBoundary !== 'undefined' ? ErrorBoundary : (function(p){ return p.children; }));
          const wrappedElement = React.createElement(_EB, null,
            React.createElement(Component)
          );
          console.log('[Preview] React element created (wrapped in ErrorBoundary)');

          root.render(wrappedElement);
          console.log('[Preview] ✓ Render called successfully!');

          // Found live (2026-10-19): hiding the loader immediately after
          // root.render() revealed the page before Tailwind's CDN script had
          // actually compiled+injected its <style> tag — the script sets
          // window.tailwind SYNCHRONOUSLY on load, but the real CSS
          // generation (scanning the DOM via MutationObserver, compiling via
          // PostCSS) happens ASYNCHRONOUSLY afterward and can only start once
          // real content exists to scan. Result: real content, real
          // Tailwind classNames, zero applied CSS — same bug fixed in
          // lib/sandpack/setup.ts for the Sandpack preview path, independently
          // present here since this route builds its own HTML shell. Fix:
          // only hide the loader / reveal #root once a real <style> tag with
          // actual CSS content is confirmed in <head>. Bounded to 3s so a
          // genuinely blocked/offline Tailwind script still reveals
          // (unstyled) content rather than staying hidden forever.
          var loader = document.getElementById('loading-indicator');
          var rootEl = document.getElementById('root');
          function _tailwindStyleInjected() {
            var styles = document.head.querySelectorAll('style');
            for (var i = 0; i < styles.length; i++) {
              // #1881: this shell's own static <style id="ainative-base-styles">
              // (body font, spinner CSS, etc.) is present from first paint, long
              // before Tailwind's CDN script even starts loading — skip it, or
              // this check is satisfied immediately every time and never
              // actually waits for Tailwind's real, separately-injected style tag.
              if (styles[i].id === 'ainative-base-styles') continue;
              if (styles[i].textContent && styles[i].textContent.length > 0) return true;
            }
            return false;
          }
          function _revealOnceStyled(deadline) {
            if (_tailwindStyleInjected() || Date.now() >= deadline) {
              if (loader) loader.style.display = 'none';
              if (rootEl) rootEl.style.opacity = '1';
              return;
            }
            setTimeout(function() { _revealOnceStyled(deadline); }, 30);
          }
          // Content-scaled bound, not a fixed guess: found live (2026-10-20)
          // that a single giant generated file (vaultn: ~30,000 chars, no
          // separate components) still exceeded a fixed 15s — Tailwind's JIT
          // genuinely takes longer to scan+process that much JSX in one
          // pass, it isn't hung. Scale to this component's real compiled
          // length (componentCode, in scope server-side) instead of guessing
          // one fixed number for every app size — see lib/sandpack/setup.ts's
          // matching logic for the Sandpack preview path.
          _revealOnceStyled(Date.now() + Math.min(30000, 8000 + Math.floor(${componentCode.length} / 3000) * 1000));

          // Recharts <ResponsiveContainer> measures its parent via ResizeObserver
          // at mount; in this dynamically-injected iframe the measure can fire
          // before layout settles, yielding a 0x0 (blank) chart. Dispatching a
          // window resize AFTER layout forces every ResponsiveContainer to
          // re-measure and paint. Fire a few times across frames to cover the
          // race regardless of when React + fonts finish. (builder#197)
          var _forceChartResize = function() {
            try { window.dispatchEvent(new Event('resize')); } catch (e) {}
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(function() { requestAnimationFrame(_forceChartResize); });
          }
          setTimeout(_forceChartResize, 120);
          setTimeout(_forceChartResize, 400);
          setTimeout(_forceChartResize, 900);

          // Add a small delay to check if render actually worked + enforce AX standards
          setTimeout(() => {
            const content = document.getElementById('root').innerHTML;
            console.log('[Preview] Root innerHTML after render (first 200 chars):', content.substring(0, 200));
            if (!content || content.trim() === '') {
              console.error('[Preview] ✗ Root is empty after render! Component may have returned null or errored silently.');
              console.error('[Preview] Check if component is using undefined shadcn components or has syntax errors.');
            }

            // AX-5 POST-RENDER ENFORCEMENT: Convert extra h1 elements to h2
            // Use MutationObserver to catch React re-renders
            function enforceH1Rule() {
              var h1s = document.querySelectorAll('h1');
              if (h1s.length > 1) {
                for (var i = 1; i < h1s.length; i++) {
                  var h2 = document.createElement('h2');
                  for (var j = 0; j < h1s[i].attributes.length; j++) {
                    h2.setAttribute(h1s[i].attributes[j].name, h1s[i].attributes[j].value);
                  }
                  h2.innerHTML = h1s[i].innerHTML;
                  h1s[i].parentNode.replaceChild(h2, h1s[i]);
                }
                console.log('[Preview] AX-5: Converted ' + (h1s.length - 1) + ' extra h1 to h2');
              }
            }
            enforceH1Rule();
            // Re-enforce after React state changes
            var axObserver = new MutationObserver(function() { setTimeout(enforceH1Rule, 50); });
            axObserver.observe(document.getElementById('root'), { childList: true, subtree: true });
            // Stop observing after 10 seconds
            setTimeout(function() { axObserver.disconnect(); }, 10000);
          }, 100);
        } else {
          console.error('[Preview] ✗ Component not found!');
          document.getElementById('root').innerHTML =
            '<div style="padding: 40px; max-width: 600px; margin: 0 auto; font-family: system-ui, sans-serif; text-align: center;">' +
            '<svg style="width: 64px; height: 64px; margin: 0 auto 20px; color: #9ca3af;" fill="none" stroke="currentColor" viewBox="0 0 24 24">' +
            '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>' +
            '</svg>' +
            '<h2 style="font-size: 24px; font-weight: 600; color: #111827; margin-bottom: 12px;">Component Not Found</h2>' +
            '<p style="color: #6b7280; margin-bottom: 20px;">The generated code executed successfully, but no component function could be identified.</p>' +
            '<div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px; margin-bottom: 20px; text-align: left;">' +
            '<p style="font-size: 14px; color: #374151; margin-bottom: 8px; font-weight: 500;">Expected component names:</p>' +
            '<code style="display: block; font-size: 13px; color: #6b7280; line-height: 1.6;">Dashboard, ProjectDashboard, App, Counter, TodoList, ProductList, LandingPage, etc.</code>' +
            '</div>' +
            '<button onclick="window.parent.postMessage({ type: &quot;ainative-preview-nav&quot;, action: &quot;regenerate&quot; }, &quot;*&quot;)" style="background: rgb(59, 130, 246); color: white; border: none; padding: 10px 24px; border-radius: 6px; font-weight: 500; cursor: pointer;">Try Regenerating</button>' +
            '</div>';
        }
      } catch (error) {
        console.error('[Preview] ✗ Error during execution:', error);
        var _esc = function(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); };
        document.getElementById('root').innerHTML =
          '<div style="padding: 20px; color: red;">' +
          '<h3>Error rendering component</h3>' +
          '<pre>' + _esc(error.message) + '</pre>' +
          '</div>';
      }
      } // end else !__BABEL_FAILED__
    </script>
</body>
</html>
  `.trim()

  return new NextResponse(html, {
    headers: {
      'Content-Type': 'text/html',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      // CSP (#10): the app is served into an iframe sandboxed WITHOUT
      // allow-same-origin, so it already runs on a null origin (can't touch our
      // cookies/DOM/same-origin APIs). This CSP is defense-in-depth: 'unsafe-eval'
      // + 'unsafe-inline' are required by Babel-standalone (it compiles the JSX at
      // runtime) and CDN Tailwind, so we scope those to the specific trusted CDNs
      // rather than the whole web. frame-ancestors 'self' keeps the preview
      // embeddable only by our own /build shell. connect-src is left open (https:)
      // because generated apps legitimately fetch their own APIs; the null-origin
      // sandbox is what contains them, not connect-src.
      'Content-Security-Policy': "default-src 'self' 'unsafe-inline' 'unsafe-eval'; script-src 'unsafe-eval' 'unsafe-inline' 'self' https://cdn.tailwindcss.com https://unpkg.com https://cdn.jsdelivr.net; style-src 'unsafe-inline' 'self' https://cdn.tailwindcss.com https://fonts.googleapis.com; img-src 'self' data: https: http:; font-src 'self' data: https: https://fonts.gstatic.com; connect-src 'self' https:; frame-ancestors 'self';",
      // Only our own /build shell may frame this preview.
      'X-Frame-Options': 'SAMEORIGIN',
      'X-Content-Type-Options': 'nosniff',
      'X-XSS-Protection': '1; mode=block',
    },
  })
}// Force redeploy Sat Jun 13 20:27:26 PDT 2026
