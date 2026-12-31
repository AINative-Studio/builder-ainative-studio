import { describe, it, expect } from 'vitest'
import {
  classifyFreshSampleCompany,
  isConfirmedBroken,
  shouldEscalateInconclusiveRetry,
  shouldReverifyConfirmedBrokenSingleFile,
  RETRY_ESCALATION_STALE_THRESHOLD_MS,
} from '@/lib/build/fresh-sample-classifier'

/**
 * #2331 — the core regression this module exists to prevent: a bare
 * `files:null` 404 must never classify as "confirmed broken" on its own.
 * See #2330 for the live repro (6/6 "confirmed broken" companies turned out
 * to be serving a real bundle once actually checked).
 */

const REAL_FAILURE_PAGE = `
<h1 style="font-size:20px">This build needs another pass</h1>
<button id="regen">Regenerate this app</button>
`

const REAL_BUNDLE_HTML = `
<script crossorigin src="https://unpkg.com/react@18/umd/react.development.js"></script>
<script type="text/babel">function App() { return null }</script>
`

describe('classifyFreshSampleCompany', () => {
  it('a files:null 404 with no preview fetch is inconclusive, never confirmed_broken', () => {
    const result = classifyFreshSampleCompany(false, undefined, undefined)
    expect(result.verdict).toBe('inconclusive')
    expect(isConfirmedBroken(result.verdict)).toBe(false)
  })

  it('a files:null 404 with a real bundle preview is likely_healthy_single_file, not confirmed_broken (#2330 regression)', () => {
    const result = classifyFreshSampleCompany(false, undefined, REAL_BUNDLE_HTML)
    expect(result.verdict).toBe('likely_healthy_single_file')
    expect(isConfirmedBroken(result.verdict)).toBe(false)
  })

  it('a files:null 404 with the real server-side failure page is confirmed_broken_single_file', () => {
    const result = classifyFreshSampleCompany(false, undefined, REAL_FAILURE_PAGE)
    expect(result.verdict).toBe('confirmed_broken_single_file')
    expect(isConfirmedBroken(result.verdict)).toBe(true)
  })

  it('a files:null 404 with a non-conclusive preview response (neither signal) is inconclusive', () => {
    const result = classifyFreshSampleCompany(false, undefined, '<html><body>unrelated</body></html>')
    expect(result.verdict).toBe('inconclusive')
    expect(isConfirmedBroken(result.verdict)).toBe(false)
  })

  it('a present files map with a clean build is clean', () => {
    const result = classifyFreshSampleCompany(true, { 'App.tsx': 'export default function App() { return null }' }, undefined)
    expect(result.verdict).toBe('clean')
    expect(result.isSingleFileFlow).toBe(false)
  })

  it('a present files map with a missing-import defect that self-heals is self_healed', () => {
    const result = classifyFreshSampleCompany(
      true,
      {
        'App.tsx': `import Hero from './Hero'\nexport default function App() { return <Hero /> }`,
        'Hero.tsx': `export default function Hero() { return <div>hi</div> }`,
      },
      undefined,
    )
    expect(['clean', 'self_healed']).toContain(result.verdict)
    expect(result.isSingleFileFlow).toBe(false)
  })
})

/**
 * #2778 — a `confirmed_broken_single_file` verdict can itself be a false
 * positive when the generation-files endpoint's outage outlasts
 * `fetchGenerationFiles`'s own in-fetch retry budget (#2668/#2331's fix).
 * Live repro: `voya` (`PFsgSVlo-cHZkb8Xm22z7`) and a lumenware company
 * (`I_OCP4xBZI-gHBRtWT4Iy`) both "CONFIRMED BROKEN (single-file)" on one
 * run, both a real multi-file bundle on a plain unretried follow-up fetch
 * minutes later.
 */
describe('shouldReverifyConfirmedBrokenSingleFile', () => {
  it('reverifies a confirmed_broken_single_file verdict', () => {
    expect(shouldReverifyConfirmedBrokenSingleFile('confirmed_broken_single_file')).toBe(true)
  })

  it('does not reverify any other verdict', () => {
    expect(shouldReverifyConfirmedBrokenSingleFile('clean')).toBe(false)
    expect(shouldReverifyConfirmedBrokenSingleFile('self_healed')).toBe(false)
    expect(shouldReverifyConfirmedBrokenSingleFile('confirmed_broken')).toBe(false)
    expect(shouldReverifyConfirmedBrokenSingleFile('likely_healthy_single_file')).toBe(false)
    expect(shouldReverifyConfirmedBrokenSingleFile('inconclusive')).toBe(false)
  })
})

/**
 * #2494 — an `inconclusive` single-file verdict is often just the
 * "Preparing your preview…" polling shell, which `app/api/preview/[id]/
 * route.ts` resolves purely by a client-supplied `_r` retry count, not
 * wall-clock time. These tests cover the gate that decides when it's safe
 * to re-check past that cutoff without false-positiving a company that's
 * still genuinely (and recently) generating.
 */
describe('shouldEscalateInconclusiveRetry', () => {
  const NOW = new Date('2026-12-14T00:00:00Z').getTime()
  const OLD_CREATED_AT = new Date(NOW - RETRY_ESCALATION_STALE_THRESHOLD_MS - 1000).toISOString()
  const FRESH_CREATED_AT = new Date(NOW - 5000).toISOString()

  it('escalates an inconclusive single-file verdict on an old-enough entry', () => {
    expect(shouldEscalateInconclusiveRetry('inconclusive', true, OLD_CREATED_AT, NOW)).toBe(true)
  })

  it('does not escalate a fresh entry — it may still be genuinely generating', () => {
    expect(shouldEscalateInconclusiveRetry('inconclusive', true, FRESH_CREATED_AT, NOW)).toBe(false)
  })

  it('does not escalate a non-inconclusive verdict', () => {
    expect(shouldEscalateInconclusiveRetry('likely_healthy_single_file', true, OLD_CREATED_AT, NOW)).toBe(false)
  })

  it('does not escalate the multi-file flow (no `_r` retry mechanism applies there)', () => {
    expect(shouldEscalateInconclusiveRetry('inconclusive', false, OLD_CREATED_AT, NOW)).toBe(false)
  })

  it('does not escalate when createdAt is missing', () => {
    expect(shouldEscalateInconclusiveRetry('inconclusive', true, undefined, NOW)).toBe(false)
  })

  it('does not escalate when createdAt is unparseable', () => {
    expect(shouldEscalateInconclusiveRetry('inconclusive', true, 'not-a-date', NOW)).toBe(false)
  })
})
