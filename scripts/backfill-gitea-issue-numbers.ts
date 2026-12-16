/**
 * #2660-follow-up — one-shot Gitea-issue backfill for backlog tasks that
 * never got a real Gitea issue opened for them, as a CLI.
 *
 * `openIssueForNewTask()` (#1928) is only ever called from the handful of
 * `createTask()` call sites #1928/#1973/#2032 wired it into. A task created
 * through any other path, or whose best-effort creation-time call simply
 * failed, stays with `giteaIssueNumber: null` forever — invisible on the
 * founder's own Gitea issue list. #2660 found exactly 2 real `luminary`
 * tasks in this state (created ~6h before #2032 landed, still `todo`).
 *
 * All the logic lives in lib/build/gitea-issue-backfill.ts (read its doc
 * comment for the full repair strategy and safety posture). This is a thin,
 * reviewable wrapper — a reviewed one-time repair script, not a scheduled
 * job, so running it from a terminal with the output in front of you is the
 * intended way to use it.
 *
 * SAFETY: dry run by default. `--apply` is required to write anything, and a
 * real run opens real Gitea issues on real founders' repos. Review the
 * dry-run output first.
 *
 *   Dry run (whole registry):  npx tsx scripts/backfill-gitea-issue-numbers.ts
 *   Dry run (one company):     npx tsx scripts/backfill-gitea-issue-numbers.ts --only luminary
 *   Real run (one company):    npx tsx scripts/backfill-gitea-issue-numbers.ts --only luminary --apply
 *   Real run (whole backlog):  npx tsx scripts/backfill-gitea-issue-numbers.ts --apply
 *
 * Requires the same ZeroDB/AINative credentials as any other script in this
 * repo that reads the company registry and writes build_tasks.
 *
 * STRONGLY RECOMMENDED: do the first real run with `--only <slug>` against
 * the already-confirmed `luminary` repro, then verify both real Gitea issues
 * actually appear on that company's repo, before running the whole backlog.
 *
 * A `--only` with no slug after it exits 1 before reading or writing
 * anything (same parser/reasoning as scripts/backfill-zerodb-keys.ts).
 */

export {}

import { runGiteaIssueBackfillSweep, MAX_ISSUES_OPENED_PER_RUN } from '../lib/build/gitea-issue-backfill'
import { parseBackfillArgs, BackfillArgsError } from './backfill-zerodb-keys-args'

async function main() {
  const label = 'backfill-gitea-issue-numbers'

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
      (args.onlySlugs.length ? ` — scoped to: ${args.onlySlugs.join(', ')}` : ' — whole registry') +
      ` (cap: ${MAX_ISSUES_OPENED_PER_RUN} issues/run)`,
  )

  const result = await runGiteaIssueBackfillSweep({ dryRun, onlySlugs: args.onlySlugs })

  if (!result.registryOk) {
    console.error(`[${label}] company registry read failed — nothing was checked.`)
    process.exit(1)
  }

  console.log(
    `[${label}] checked=${result.checked} gapsFound=${result.gapsFound} ` +
      `issuesOpened=${result.issuesOpened} failed=${result.failed}`,
  )
  console.log(`[${label}] by disposition:`, JSON.stringify(result.byDisposition, null, 2))

  for (const r of result.results) {
    if (r.disposition === 'clean' || r.disposition === 'not_git_provisioned') continue
    console.log(`  ${r.slug}: ${r.disposition}${r.taskIds ? ` — ${r.taskIds.join(', ')}` : ''}`)
  }

  if (dryRun && result.gapsFound > 0) {
    console.log(
      `\n[${label}] ${result.gapsFound} task${result.gapsFound === 1 ? '' : 's'} ` +
        'with no Gitea issue. Re-run with --apply to open real issues for them.',
    )
  }

  if (result.failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('[backfill-gitea-issue-numbers] fatal error:', e)
  process.exit(1)
})
