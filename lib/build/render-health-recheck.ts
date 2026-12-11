/**
 * Pure, read-only re-verification of a company's CURRENT persisted generation
 * against this repo's own real completeness/validity detectors.
 *
 * Why this exists (#2164): this repo's overnight render-integrity loop keeps
 * finding real companies whose generated app is broken (missing local
 * import, truncated file, undefined-variable reference, …), filing an issue,
 * and — once a fix for the DETECTOR lands — closing it. But nothing ever
 * goes back and checks whether that SPECIFIC company's own persisted
 * generation actually got repaired. #1990 ("Agentive") was closed as
 * completed while its own chatId was, confirmed, still broken 5+ days later.
 * This module (and scripts/recheck-known-render-issues.ts, which uses it) is
 * a one-command way to re-check a tracked list of chatIds instead of
 * resampling the whole public showcase blindly every run.
 *
 * Read-only: only ever inspects an already-fetched `files` map with pure
 * detector functions. Never mutates ZeroDB, the backlog, or Gitea, and needs
 * no credentials — the caller is responsible for fetching
 * `GET /api/generation/{chatId}/files` (a public endpoint).
 */

import {
  findMissingLocalImports,
  findTruncatedFiles,
  findUndeclaredJsxComponents,
  findMissingDefaultExports,
  findMissingReactHookImports,
  findShadcnComponentsImportedFromLucide,
} from './completeness-gate'
import { validateJavaScriptCode } from '../code-validator'
import { buildSandpackFiles, isNoEntrypointFallback } from '../sandpack/build-files'
import { getBuiltinFiles } from '../sandpack/setup'
import { shouldUseSandpack } from './preview-engine'

const CODE_FILE = /\.(t|j)sx?$/

/**
 * Next.js App Router special files (`app/robots.ts`, `app/sitemap.ts`,
 * `app/layout.tsx`, `app/**\/route.ts`, …) live alongside a company's
 * Sandpack-bound `src/` component tree in the persisted `files` map (the
 * AEO/SEO primitives added since #2170-#2180), but they are ONLY consumed by
 * the separate Railway/Gitea deploy path (`lib/build/company-scaffold.ts`) —
 * never by `buildSandpackFiles()` (confirmed: no `app/` reference anywhere in
 * `lib/sandpack/build-files.ts`) and never by `flattenMultiFile()`'s
 * App.tsx-reachability walk (`app/api/preview/[id]/route.ts`'s single-file
 * preview only inlines what App.tsx actually imports — `app/robots.ts` isn't
 * one of its local imports). So they are excluded here too: this blob exists
 * to mirror what that real preview-time `validateJavaScriptCode()` call
 * actually validates.
 *
 * Real false-positive found live this run (overnight render-integrity loop):
 * without this exclusion, `ridgeline`/`shingle`'s real `app/robots.ts`
 * (`export default function robots(): MetadataRoute.Robots`) and
 * `app/sitemap.ts` (`changeFrequency: 'weekly' as const`) — ordinary,
 * correct Next.js TypeScript, never fed through this plain-JS-oriented
 * validator in production — got concatenated into the blob and threw a
 * catastrophic "Unexpected token" parse error, which this module's
 * `validationError` field then reported as if it were a real live-crash
 * finding for two genuinely healthy companies.
 */
const APP_ROUTER_FILE = /^\/?app\//

/**
 * Reassemble a parsed `files` map into the `// --- FILE: path ---`-marked
 * blob `findUndefinedReferences()`/`validateJavaScriptCode()` (via
 * lib/code-validator.ts's FILE_MARKER) and `completeness-gate.ts`'s own
 * `splitMarkerBlob()` both expect — the same convention
 * `task-implementer.ts`'s `buildImplementationUserPrompt()` uses to produce
 * this shape at generation time in the first place.
 */
export function buildFileMarkerBlob(files: Record<string, string>): string {
  return Object.entries(files)
    .filter(
      ([path, content]) =>
        CODE_FILE.test(path) && !path.endsWith('.d.ts') && !APP_ROUTER_FILE.test(path) && typeof content === 'string',
    )
    .map(([path, content]) => `// --- FILE: ${path.replace(/^\//, '')} ---\n${content}`)
    .join('\n\n')
}

export interface RenderHealthResult {
  /** False when there's no usable files map at all — nothing could be checked. */
  hasFilesMap: boolean
  missingImports: string[]
  truncatedFiles: string[]
  /**
   * #2261 follow-up — the other 3 of completeness-gate.ts's 6 real
   * detectors (`findUndeclaredJsxComponents`, `findMissingDefaultExports`,
   * `findMissingReactHookImports`, `findShadcnComponentsImportedFromLucide`)
   * were never run here, only `findMissingLocalImports`/`findTruncatedFiles`
   * — a bare JSX-undeclared/hook-import/shadcn-from-lucide defect with no
   * accompanying missing-import or truncated-file hit read as a false
   * `clean`/no-raw-defect verdict (validateJavaScriptCode's general check
   * happens to catch SOME but not all of these symptoms, confirmed for
   * #2261's own 41-company sweep: its 9 `findMissingDefaultExports`/
   * `findMissingReactHookImports`/`findShadcnComponentsImportedFromLucide`
   * hits weren't independently re-derivable from validationError alone).
   * Added so `clean`/`hadRawDefect` below reflect the full 6-detector set
   * #2261 itself used, not a narrower 2-detector-plus-validator subset.
   */
  undeclaredJsx: string[]
  missingDefaultExports: string[]
  missingReactHookImports: string[]
  shadcnFromLucide: string[]
  /** validateJavaScriptCode()'s error (duplicate decl / unresolved component / object-as-child / undefined reference / fatal parse), or null when clean. */
  validationError: string | null
  /**
   * #2220 — same validateJavaScriptCode() error, but re-run against
   * buildSandpackFiles()'s self-healed output instead of the raw persisted
   * blob. missingImports/truncatedFiles already got this treatment from
   * #2198 (builtMissingImports/builtTruncatedFiles below); validationError
   * did not, which let a bare-undeclared-JSX-identifier case the sibling-
   * import injector already resolves (e.g. #2026/#2029's revela/younova,
   * both genuinely fixed on main) still read as "confirmed render-breaking"
   * here. Null whenever the self-healed pipeline itself throws (left at the
   * raw value in that case — see the try/catch below) or when it's clean.
   */
  builtValidationError: string | null
  /** True only when hasFilesMap and every check below passed. */
  clean: boolean
  /**
   * #2198 — missingImports/truncatedFiles above describe the RAW persisted
   * generation; they say nothing about what a real visitor's browser
   * actually receives, because `main` runs every raw file through
   * lib/sandpack/build-files.ts's `buildSandpackFiles()` before Sandpack
   * ever sees it, and that pipeline self-heals exactly these two defect
   * classes (stubTruncatedFiles(), stubMissingLocalComponents()) by
   * replacing a truncated file / synthesizing a missing one with an inert
   * `return null` stub. A raw hit that disappears after that pipeline runs
   * is a real generation-quality defect worth feeding the completeness-
   * backfill sweep, but it is NOT a live render-breaking crash — conflating
   * the two produced false "confirmed render-breaking" claims for #2169's
   * `silo`/`f4k20l` companies and #2159's `dispatch`/footer repro (corrected
   * via comment in #2198, not re-filed).
   *
   * builtMissingImports/builtTruncatedFiles are the same two raw detectors
   * re-run against `buildSandpackFiles(files)`'s output instead of the raw
   * `files` map. `confirmedRenderBreaking` is true only when a raw defect
   * exists AND survives self-heal — i.e. a REAL gap in the self-heal nets,
   * worth its own issue per #2198's own suggested framing. `selfHealed` is
   * true when a raw defect existed but every one of it was repaired by the
   * time it reaches the real pipeline.
   */
  builtMissingImports: string[]
  builtTruncatedFiles: string[]
  /** Self-heal-aware re-runs of the 4 additional detectors above — same fail-open-to-raw philosophy as builtMissingImports/builtTruncatedFiles. */
  builtUndeclaredJsx: string[]
  builtMissingDefaultExports: string[]
  builtMissingReactHookImports: string[]
  builtShadcnFromLucide: string[]
  confirmedRenderBreaking: boolean
  selfHealed: boolean
  /**
   * #2221 — true when `shouldUseSandpack(files)` is false, i.e. this
   * company's REAL serving path is `app/api/preview/[id]/route.ts`'s
   * single-file flatten of `gen.generatedCode` (a separate text blob), not
   * the `files` map this function validates via `buildSandpackFiles()`.
   * Confirmed live for `driftly` (#2151/#2221): `checkRenderHealth()`
   * reported `clean: true` from a genuinely-clean `files` map while the
   * real page stayed broken, because `generatedCode` had drifted from
   * `files` (#1994/#2153) and this function never looks at `generatedCode`
   * at all. A `clean`/`selfHealed` verdict on a result with
   * `singleFileFlowUncovered: true` is NOT a real-page confirmation —
   * callers (e.g. scripts/recheck-known-render-issues.ts) should surface
   * this rather than suggest closing a tracking issue on it alone.
   */
  singleFileFlowUncovered: boolean
  /**
   * #2416 — true when the real, served `/App.tsx` (post-`buildSandpackFiles()`)
   * is exactly the `NO_ENTRYPOINT_FALLBACK` stub, i.e. this generation never
   * produced an App.tsx/page.tsx at all and the pipeline is only not crashing
   * because this placeholder is standing in for a real page. `clean` is always
   * false and `confirmedRenderBreaking` always true when this is true — a
   * stub "this page hasn't been generated yet" screen is not a healthy company
   * page, even though neither raw detector (missingImports/truncatedFiles) nor
   * validateJavaScriptCode() has anything to flag on that stub's own content.
   */
  noEntrypoint: boolean
}

/**
 * Re-run this repo's real structural detectors (`findMissingLocalImports`,
 * `findTruncatedFiles`) plus the real end-to-end validity check
 * (`validateJavaScriptCode`, the same one `app/api/preview/[id]/route.ts`
 * runs at read time) against an already-fetched generation `files` map.
 *
 * `importsStripped: false` because this checks the real persisted source
 * (not the import-stripped preview-renderer path); `lenient: true` because
 * a strict-parse-only failure that only Sandpack's bundler (not the preview
 * renderer) would reject is a narrower, separate concern from this check's
 * purpose (confirming whether a PREVIOUSLY-reported defect is still live).
 */
export function checkRenderHealth(files: Record<string, string> | undefined): RenderHealthResult {
  if (!files || Object.keys(files).length === 0) {
    return {
      hasFilesMap: false,
      missingImports: [],
      truncatedFiles: [],
      undeclaredJsx: [],
      missingDefaultExports: [],
      missingReactHookImports: [],
      shadcnFromLucide: [],
      validationError: null,
      builtValidationError: null,
      clean: false,
      builtMissingImports: [],
      builtTruncatedFiles: [],
      builtUndeclaredJsx: [],
      builtMissingDefaultExports: [],
      builtMissingReactHookImports: [],
      builtShadcnFromLucide: [],
      confirmedRenderBreaking: false,
      selfHealed: false,
      singleFileFlowUncovered: false,
      noEntrypoint: false,
    }
  }

  const appEntry = Object.entries(files).find(([path]) => /App\.(t|j)sx?$/.test(path))
  const primaryCode = appEntry ? appEntry[1] : Object.values(files)[0] || ''

  const missingImports = findMissingLocalImports(primaryCode, files)
  const truncatedFiles = findTruncatedFiles(files)

  const blob = buildFileMarkerBlob(files)
  const undeclaredJsx = findUndeclaredJsxComponents(blob, files)
  const missingDefaultExports = findMissingDefaultExports(files)
  const missingReactHookImports = findMissingReactHookImports(blob, files)
  const shadcnFromLucide = findShadcnComponentsImportedFromLucide(files)

  const validation = validateJavaScriptCode(blob, { importsStripped: false, lenient: true })
  const validationError = validation.valid ? null : validation.error || 'invalid'

  const clean =
    missingImports.length === 0 &&
    truncatedFiles.length === 0 &&
    undeclaredJsx.length === 0 &&
    missingDefaultExports.length === 0 &&
    missingReactHookImports.length === 0 &&
    shadcnFromLucide.length === 0 &&
    validation.valid

  // #2198: re-run the same two raw detectors against what actually reaches
  // a visitor's browser (self-healed), not the raw persisted files, so a
  // defect this pipeline already repairs is never reported as a confirmed
  // live crash. Fail-open to the raw result (same "pure detector never
  // blocks on its own failure" philosophy as completeness-gate.ts) if the
  // real pipeline itself throws on this payload — that's its own, separate
  // finding, not something this re-check should hide a crash behind.
  let builtMissingImports = missingImports
  let builtTruncatedFiles = truncatedFiles
  let builtUndeclaredJsx = undeclaredJsx
  let builtMissingDefaultExports = missingDefaultExports
  let builtMissingReactHookImports = missingReactHookImports
  let builtShadcnFromLucide = shadcnFromLucide
  // #2220: starts as the raw validationError (same fail-open fallback as
  // builtMissingImports/builtTruncatedFiles above) — if the self-heal
  // pipeline throws before this gets overwritten below, a raw validation
  // failure is never silently treated as resolved.
  let builtValidationError: string | null = validationError
  let noEntrypoint = false
  try {
    const built = buildSandpackFiles(files)
    const builtinPaths = new Set(Object.keys(getBuiltinFiles()))
    const builtAppCode = built['/App.tsx'] ?? primaryCode
    noEntrypoint = isNoEntrypointFallback(builtAppCode)
    builtMissingImports = findMissingLocalImports(builtAppCode, built)
    builtTruncatedFiles = findTruncatedFiles(built).filter((p) => !builtinPaths.has(p))

    const builtCompanyFiles = Object.fromEntries(
      Object.entries(built).filter(([path]) => !builtinPaths.has(path)),
    )
    const builtBlob = buildFileMarkerBlob(builtCompanyFiles)
    builtUndeclaredJsx = findUndeclaredJsxComponents(builtBlob, builtCompanyFiles)
    builtMissingDefaultExports = findMissingDefaultExports(builtCompanyFiles)
    builtMissingReactHookImports = findMissingReactHookImports(builtBlob, builtCompanyFiles)
    builtShadcnFromLucide = findShadcnComponentsImportedFromLucide(builtCompanyFiles)
    const builtValidation = validateJavaScriptCode(builtBlob, { importsStripped: false, lenient: true })
    builtValidationError = builtValidation.valid ? null : builtValidation.error || 'invalid'
  } catch {
    // leave built* fields at their raw fallbacks set above the try block
  }

  const hadRawDefect =
    missingImports.length > 0 ||
    truncatedFiles.length > 0 ||
    undeclaredJsx.length > 0 ||
    missingDefaultExports.length > 0 ||
    missingReactHookImports.length > 0 ||
    shadcnFromLucide.length > 0 ||
    validationError !== null
  // survivesSelfHeal deliberately does NOT fold in
  // builtUndeclaredJsx/builtMissingDefaultExports/builtMissingReactHookImports/
  // builtShadcnFromLucide directly, unlike builtMissingImports/
  // builtTruncatedFiles. Confirmed live (lumenware-tagline company,
  // 2026-11-29): all 4 of those raw detectors are purely import-shape
  // checks — none of them confirm the flagged binding is ever actually
  // RENDERED as JSX. A real company had `CardHeader`/`CardTitle`/
  // `CardDescription`/`CardFooter` imported from `lucide-react` in `App.tsx`
  // but genuinely never used as a JSX tag anywhere in that file — dead,
  // harmless imports (an unused `undefined` binding never throws; it only
  // crashes if actually rendered). `buildSandpackFiles()`'s own detach/
  // re-import safety nets deliberately only touch a name when it matches
  // `<Name[\s/>]` for exactly this reason (see the `usedAikit`/`used`
  // filters above) — importing them here as an automatic "still crashing"
  // signal would have produced a false positive this detector's own raw
  // persistence doesn't actually prove. `builtValidationError` (the real
  // validateJavaScriptCode pass against the self-healed output) already
  // catches every one of these 4 classes WHEN the flagged name is actually
  // rendered as JSX — same bar the self-heal pipeline itself uses — so it's
  // the correct, already-proven-accurate signal for those cases instead.
  const survivesSelfHeal =
    builtMissingImports.length > 0 || builtTruncatedFiles.length > 0 || builtValidationError !== null || noEntrypoint
  const confirmedRenderBreaking = (hadRawDefect && survivesSelfHeal) || noEntrypoint
  const selfHealed = hadRawDefect && !survivesSelfHeal

  return {
    hasFilesMap: true,
    missingImports,
    truncatedFiles,
    undeclaredJsx,
    missingDefaultExports,
    missingReactHookImports,
    shadcnFromLucide,
    validationError,
    builtValidationError,
    clean: clean && !noEntrypoint,
    builtMissingImports,
    builtTruncatedFiles,
    builtUndeclaredJsx,
    builtMissingDefaultExports,
    builtMissingReactHookImports,
    builtShadcnFromLucide,
    confirmedRenderBreaking,
    selfHealed,
    singleFileFlowUncovered: !shouldUseSandpack(files),
    noEntrypoint,
  }
}
