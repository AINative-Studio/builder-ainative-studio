/**
 * #2232/#2287 — one-shot `track: 'app'` misclassification backfill, as a CLI.
 *
 * Repairs companies whose registry row was corrupted to `track: 'app'`
 * before #2150 merged, which `middleware.ts` then permanently 307-redirects
 * to `/login` on their public `/build/{slug}` URL. Confirmed live for
 * tidemark, aerosol, castlo and younova — see #2287 for the full finding.
 *
 * All the logic lives in lib/build/app-track-backfill.ts (read its doc
 * comment for the full re-derivation strategy and safety posture). This is
 * a thin, reviewable wrapper — same shape as
 * scripts/backfill-obedience-gate-tasks.ts.
 *
 * SAFETY: dry run by default. `--apply` is required to write anything. A
 * company is only ever flipped when its OWN document history proves it went
 * through company-track generation (a 'thesis'/'wedge'/'businessModel'/
 * 'positioning'/'landing' document on record) — never on a guess, and never
 * on absence of evidence.
 *
 *   Dry run (whole registry):  npx tsx scripts/backfill-app-track-misclassification.ts
 *   Dry run (one company):     npx tsx scripts/backfill-app-track-misclassification.ts --only tidemark
 *   Real run (one company):    npx tsx scripts/backfill-app-track-misclassification.ts --only tidemark --apply
 *   Real run (whole registry): npx tsx scripts/backfill-app-track-misclassification.ts --apply
 *
 * Requires the same ZeroDB/AINative credentials as any other script in this
 * repo that reads the company registry and writes registry rows.
 *
 * STRONGLY RECOMMENDED: do the first real run with `--only <slug>` against
 * ONE already-confirmed-broken company (e.g. `tidemark`), then verify
 * `curl -sI https://builder.ainative.studio/build/tidemark` returns `200`,
 * before running the whole registry.
 */

export {}

import { runAppTrackBackfillSweep } from '../lib/build/app-track-backfill'
import { parseBackfillArgs, BackfillArgsError } from './backfill-zerodb-keys-args'

async function main() {
  const label = 'backfill-app-track-misclassification'

  let args
  try {
    args = parseBackfillArgs(process.argv.slice(2))
  } catch (e) {
    if (e instanceof BackfillArgsError) {
      console.error(`[${label}] ${e.message}`)
      process.exit(1)
    }
    throw e
  }

  const dryRun = !args.apply
  console.log(
    `[${label}] ${dryRun ? 'DRY RUN' : 'REAL RUN'}` +
      (args.onlySlugs.length ? ` — scoped to: ${args.onlySlugs.join(', ')}` : ' — whole registry'),
  )

  const result = await runAppTrackBackfillSweep({ apply: args.apply, onlySlugs: args.onlySlugs })

  if (!result.registryOk) {
    console.error(`[${label}] registry read failed — did NOT run (not treated as "nothing to fix")`)
    process.exit(1)
  }

  for (const r of result.results) {
    const evidence = r.evidence ? ` evidence=[${r.evidence.join(', ')}]` : ''
    console.log(`  ${r.slug}: ${r.disposition}${evidence}`)
  }

  console.log(
    `[${label}] checked=${result.checked} misclassified=${result.misclassified} ` +
      `flipped=${result.flipped} failed=${result.failed}${dryRun ? ' (dry run — nothing written)' : ''}`,
  )

  if (result.failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('[backfill-app-track-misclassification] fatal:', e)
  process.exit(1)
})
