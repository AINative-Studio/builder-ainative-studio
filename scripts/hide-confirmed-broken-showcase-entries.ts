/**
 * CLI wrapper for `hideFromShowcase()` (lib/zerodb-store.ts).
 *
 * `hideFromShowcase()` has existed since #2298, and #2601 fixed it to hide
 * EVERY row for a chat_id instead of just the first match (#2402-class
 * append-only-table bug) — but no script or route anywhere in this repo
 * ever actually calls it; it's only exercised by its own unit tests. That
 * means every past "showcase cleanup" issue (#2295/#2296/#2297/#2298,
 * #2402, #2600, …) required a human or an agent with live ZERODB_API_KEY
 * access to invoke it ad hoc, and nothing reruns it once a confirmed-broken
 * chat_id is identified again later (e.g. after #2601's fix landed, the
 * exact chat_id its own test now uses as a fixture, `issue761-verify`'s
 * `Zx--3qWIxcFcvV-pQWChf`, was never actually re-hidden in production —
 * confirmed still live in `/api/showcase` and still serving the
 * "Preview Unavailable" terminal page as of this script's own authoring
 * run).
 *
 * This gives that one-off intervention a committed, reusable, auditable
 * command instead of requiring an ad hoc snippet each time.
 *
 * SAFETY: dry run by default — reports how many rows per chat_id WOULD be
 * hidden without writing anything. `--apply` is required to actually flip
 * `is_showcase: false`.
 *
 *   Dry run:  npx tsx scripts/hide-confirmed-broken-showcase-entries.ts <chatId...>
 *   Real run: npx tsx scripts/hide-confirmed-broken-showcase-entries.ts --apply <chatId...>
 *
 * Requires ZERODB_API_KEY (or AINATIVE_API_KEY) + ZERODB_PROJECT_ID in the
 * env, e.g. via `railway run --service builder-ainative-studio`.
 */

export {}

import { hideFromShowcase } from '../lib/zerodb-store'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const chatIds = args.filter((a) => a !== '--apply')

async function main() {
  if (chatIds.length === 0) {
    console.error('Usage: npx tsx scripts/hide-confirmed-broken-showcase-entries.ts [--apply] <chatId...>')
    process.exit(1)
  }

  console.log(`\nhide-confirmed-broken-showcase-entries — ${APPLY ? 'APPLY (writes!)' : 'DRY RUN (no writes)'}\n`)

  let ok = 0
  let failed = 0
  for (const chatId of chatIds) {
    const result = await hideFromShowcase(chatId, { dryRun: !APPLY })
    if (result) {
      ok++
      console.log(`  ✓ ${chatId}`)
    } else {
      failed++
      console.log(`  ✗ ${chatId} — no matching row found, or the write failed (see warnings above)`)
    }
  }

  console.log('\n--- Summary ---')
  console.log(`  chat ids requested : ${chatIds.length}`)
  console.log(`  ${APPLY ? 'hidden' : 'would hide'}             : ${ok}`)
  console.log(`  failed/not found   : ${failed}`)
  if (!APPLY && ok > 0) {
    console.log('\nDry run only — rerun with --apply to actually hide these.')
  }
}

main().catch((e) => {
  console.error('Script crashed:', e)
  process.exit(1)
})
