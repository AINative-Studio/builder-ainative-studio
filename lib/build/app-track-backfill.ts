/**
 * One-shot `track: 'app'` misclassification backfill (#2232, #2287).
 *
 * THE BUG THIS REPAIRS
 * Before #2150 merged, `registerApp()` could silently flip an already-
 * registered company's `track` back to `'app'` on any regen call that
 * omitted it. middleware.ts gates every `track: 'app'` company's public
 * `/build/{slug}` behind an auth wall (by design — app-track entries have
 * no landing-page step and shouldn't expose raw internal app UI to
 * anonymous visitors). A company that was really built on the company
 * track, but got corrupted to `track: 'app'` pre-#2150, is now permanently
 * 307-redirected to `/login` — a real founder's public landing page URL
 * resolves to a login screen that has nothing to do with their company.
 * #2150 stops this corruption from recurring; it does not repair rows
 * already corrupted before it landed. Confirmed live for at least 4
 * companies (tidemark, aerosol, castlo, younova) — #2287 found this is
 * wider than the original tidemark-only finding (#2232/#2133).
 *
 * RE-DERIVING THE CORRECT TRACK, WITHOUT GUESSING
 * #2232 itself flagged that a human can't always tell a company's intended
 * track with certainty, and a wrong flip just swaps one misclassification
 * for another. Rather than guess, this sweep looks for hard evidence the
 * company's OWN history already generated company-track-only content:
 * `lib/build/state.ts`'s COMPANY_VIEWS includes 'thesis', 'wedge',
 * 'businessModel', 'positioning' and 'landing' — views that only ever run
 * on the company track (APP_VIEWS has no equivalents) — and every
 * generated artifact persists as a `BuildDocument` via
 * `lib/build/document-store.ts` keyed to the company's
 * `{ownerEmail}::{slug}` scope. If ANY such document exists for a
 * `track: 'app'` company, that company unquestionably went through
 * company-track generation at some point — `track: 'app'` is wrong,
 * regardless of what corrupted it. If none exist, this sweep reports the
 * company as unverifiable and leaves it alone rather than assume either way.
 *
 * SAFETY
 *  - DRY RUN BY DEFAULT. `--apply` is required to write anything.
 *  - EVIDENCE-GATED. Only flips a company whose documents prove company-
 *    track generation actually happened. Never flips on absence of evidence.
 *  - NEVER TOUCHES A DELETED COMPANY OR ANY NON-`'app'`-track ENTRY.
 *  - A FAILED REGISTRY READ IS NOT "NOTHING TO FIX" — reported as
 *    `registryOk: false`, sweep does nothing.
 */

import { listAllAppsWithStatus, setAppTrack, type AppEntry } from '@/lib/build/app-registry'
import { listDocuments, type DocType } from '@/lib/build/document-store'
import { chatScopeKey } from '@/lib/build/chat-store'

/** COMPANY_VIEWS-only doc types (lib/build/state.ts) — never produced on the app track. */
export const COMPANY_EXCLUSIVE_DOC_TYPES: readonly DocType[] = [
  'thesis',
  'wedge',
  'businessModel',
  'positioning',
  'landing',
]

export type AppTrackBackfillDisposition =
  /** No `ownerEmail` on record — can't compute a documents scope key to check. */
  | 'no_owner_email'
  /** Checked the company's documents; no company-exclusive evidence found. */
  | 'unverifiable'
  /** Evidence found; a real run WOULD flip this company (dry-run only). */
  | 'would_flip_to_company'
  /** Evidence found; track was flipped to 'company'. */
  | 'flipped_to_company'
  /** Evidence found, but the write failed. */
  | 'flip_failed'

export interface AppTrackBackfillCompanyResult {
  slug: string
  disposition: AppTrackBackfillDisposition
  evidence?: DocType[]
}

export interface AppTrackBackfillSweepResult {
  ok: boolean
  dryRun: boolean
  registryOk: boolean
  checked: number
  misclassified: number
  flipped: number
  failed: number
  results: AppTrackBackfillCompanyResult[]
}

function isDeleted(app: { lifecycleStatus?: string }): boolean {
  return (app.lifecycleStatus || 'active') === 'deleted'
}

/** Pure: does this company's own document history prove company-track generation? Exported for tests. */
export function companyTrackEvidence(docTypes: DocType[]): DocType[] {
  return docTypes.filter((t) => COMPANY_EXCLUSIVE_DOC_TYPES.includes(t))
}

export async function runAppTrackBackfillSweep(opts: {
  apply?: boolean
  onlySlugs?: string[]
} = {}): Promise<AppTrackBackfillSweepResult> {
  const dryRun = !opts.apply
  const onlySlugs = new Set((opts.onlySlugs || []).map((s) => s.trim().toLowerCase()).filter(Boolean))

  const { apps, ok: registryOk } = await listAllAppsWithStatus()
  if (!registryOk) {
    return { ok: false, dryRun, registryOk: false, checked: 0, misclassified: 0, flipped: 0, failed: 0, results: [] }
  }

  const candidates = apps.filter((a: AppEntry) => {
    if (isDeleted(a)) return false
    if ((a.track || 'app') !== 'app') return false
    if (onlySlugs.size && !onlySlugs.has(a.slug.toLowerCase())) return false
    return true
  })

  const results: AppTrackBackfillCompanyResult[] = []
  let misclassified = 0
  let flipped = 0
  let failed = 0

  for (const app of candidates) {
    if (!app.ownerEmail) {
      results.push({ slug: app.slug, disposition: 'no_owner_email' })
      continue
    }

    const scopeKey = chatScopeKey(app.ownerEmail.toLowerCase(), app.slug)
    const docs = await listDocuments(scopeKey).catch(() => [])
    const evidence = companyTrackEvidence(docs.map((d) => d.type))

    if (!evidence.length) {
      results.push({ slug: app.slug, disposition: 'unverifiable' })
      continue
    }

    misclassified++

    if (dryRun) {
      results.push({ slug: app.slug, disposition: 'would_flip_to_company', evidence })
      continue
    }

    const wrote = await setAppTrack(app.slug, 'company').catch(() => false)
    if (wrote) {
      flipped++
      results.push({ slug: app.slug, disposition: 'flipped_to_company', evidence })
    } else {
      failed++
      results.push({ slug: app.slug, disposition: 'flip_failed', evidence })
    }
  }

  return {
    ok: true,
    dryRun,
    registryOk: true,
    checked: candidates.length,
    misclassified,
    flipped,
    failed,
    results,
  }
}
