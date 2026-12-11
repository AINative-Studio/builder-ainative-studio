/**
 * #2331 — fixes the methodology gap this loop's own fresh-sample
 * render-correctness sweeps kept hitting: treating `GET
 * /api/generation/{chatId}/files` returning `{"files":null}` (HTTP 404) as
 * sufficient evidence to call a company "confirmed broken."
 *
 * That response is the BY-DESIGN, expected shape for any company on the
 * single-file preview path (`app/api/preview/[id]`) — roughly a third of a
 * fresh showcase sample. `lib/build/single-file-preview-health.ts` (#2227)
 * already exists to give that path its own reliable broken/healthy signal
 * via the real `GET /api/preview/{chatId}` HTML, but every ad-hoc "sample N
 * fresh companies" sweep in this loop kept skipping it and calling a bare
 * files-404 "confirmed broken" directly (#2330, corrected by #2331's own
 * re-check: all 6 of #2330's "confirmed broken" companies served a real
 * bundle once actually checked against `checkSingleFilePreviewHealth`).
 *
 * This module is the single place that combines both checks into one
 * verdict, so a future sweep can't reintroduce the same mistake just by
 * forgetting the second fetch.
 */

import { checkRenderHealth, type RenderHealthResult } from './render-health-recheck'
import { checkSingleFilePreviewHealth, type SingleFilePreviewHealth } from './single-file-preview-health'

export type FreshSampleVerdict =
  /** Multi-file path, `buildSandpackFiles()` output has no real defect. */
  | 'clean'
  /** Multi-file path, had a raw defect but the pipeline already repairs it before Sandpack renders it. */
  | 'self_healed'
  /** Multi-file path, still broken after the pipeline's own repair step. */
  | 'confirmed_broken'
  /** Single-file path, the reliable server-side pre-validation failure page was served. */
  | 'confirmed_broken_single_file'
  /** Single-file path, a real bundle was served with no reliable failure signal — NOT confirmed broken. */
  | 'likely_healthy_single_file'
  /**
   * Neither a files map nor (when on the single-file path) a conclusive
   * preview response — e.g. a non-200/empty preview, or the preview was
   * never fetched at all. Must never be reported as "confirmed broken."
   */
  | 'inconclusive'

export interface FreshSampleResult {
  verdict: FreshSampleVerdict
  /** True when this chatId is on the single-file (`generatedCode`) serving path, i.e. the files map was absent. */
  isSingleFileFlow: boolean
  renderHealth?: RenderHealthResult
  singleFilePreviewHealth?: SingleFilePreviewHealth
}

/**
 * @param filesMapPresent Whether `GET /api/generation/{chatId}/files` returned a non-null `files` map.
 * @param files The `files` map itself (only meaningful when `filesMapPresent` is true).
 * @param singleFilePreviewHtml Raw body of `GET /api/preview/{chatId}`, required to reach any
 *   verdict other than `inconclusive` when `filesMapPresent` is false. Pass `undefined` if that
 *   fetch was skipped or failed — the result is `inconclusive`, never `confirmed_broken_single_file`.
 */
export function classifyFreshSampleCompany(
  filesMapPresent: boolean,
  files: Record<string, string> | undefined,
  singleFilePreviewHtml: string | undefined | null,
): FreshSampleResult {
  if (filesMapPresent) {
    const renderHealth = checkRenderHealth(files)
    const verdict: FreshSampleVerdict = renderHealth.clean
      ? 'clean'
      : renderHealth.selfHealed
        ? 'self_healed'
        : 'confirmed_broken'
    return { verdict, isSingleFileFlow: false, renderHealth }
  }

  if (!singleFilePreviewHtml) {
    return { verdict: 'inconclusive', isSingleFileFlow: true }
  }

  const singleFilePreviewHealth = checkSingleFilePreviewHealth(singleFilePreviewHtml)
  const verdict: FreshSampleVerdict = singleFilePreviewHealth.brokenServerSide
    ? 'confirmed_broken_single_file'
    : singleFilePreviewHealth.looksLikeRealBundle
      ? 'likely_healthy_single_file'
      : 'inconclusive'

  return { verdict, isSingleFileFlow: true, singleFilePreviewHealth }
}

/** True for every verdict this module considers an actual, reportable "confirmed broken" finding. */
export function isConfirmedBroken(verdict: FreshSampleVerdict): boolean {
  return verdict === 'confirmed_broken' || verdict === 'confirmed_broken_single_file'
}
