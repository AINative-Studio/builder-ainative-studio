import { describe, it, expect } from 'vitest'
import { looksLikeInternalTestFixture } from '@/lib/build/internal-test-fixture-guard'

/**
 * builder#2812 — several of this repo's own internal verification/test-tool
 * generations leaked into the public showcase because nothing in the
 * committed test scripts sets `skipShowcase`. This guard closes the gap at
 * the read side by excluding entries named after the real fixture-naming
 * conventions found live (#2295, #2720, #2765, #2812).
 */
describe('looksLikeInternalTestFixture (builder#2812)', () => {
  it.each([
    ['cody-final-verify-760b', 'title'],
    ['cody-final-verify-760b-H-nxsb', 'title'],
    ['cody-final-verify-760-NJ4zcG', 'title'],
    ['verify803prod-1790040733468-4fPp0B', 'title'],
    ['issue761-verify-abc123', 'title'],
    ['persist-verify-xyz', 'title'],
  ])('flags the real fixture name found live: %s', (name) => {
    expect(looksLikeInternalTestFixture(name, null)).toBe(true)
  })

  it('flags the fixture name when it only appears in the prompt, not the title', () => {
    expect(looksLikeInternalTestFixture('Some derived title', 'run verify803prod smoke test')).toBe(true)
  })

  it('treats empty/missing as NOT a fixture (callers handle emptiness themselves)', () => {
    expect(looksLikeInternalTestFixture('', '')).toBe(false)
    expect(looksLikeInternalTestFixture(null, null)).toBe(false)
    expect(looksLikeInternalTestFixture(undefined, undefined)).toBe(false)
  })

  // The false-positive direction matters more: rejecting a real founder's
  // generation from the public showcase is worse than missing a rare fixture.
  it.each([
    'Meridian',
    'VerifyMe App', // contains "verify" but not the narrow fixture pattern
    'a tool to verify insurance claims',
    'issue tracker for contractors',
    'persistent notes app',
    'prod-ready CRM for roofers',
  ])('does NOT flag a real company name or idea: %s', (real) => {
    expect(looksLikeInternalTestFixture(real, real)).toBe(false)
  })
})
