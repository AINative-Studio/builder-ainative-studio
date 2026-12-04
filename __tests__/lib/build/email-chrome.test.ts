import { describe, it, expect } from 'vitest'

/**
 * lib/build/email-chrome — shared branded wrapper for Builder's transactional
 * emails (#11174, core-tracked, "Builder transactional emails have no
 * branding"). Every Builder email in this codebase (winback, trial
 * engagement, company welcome) built its own bare
 * `<div style="font-family:'IBM Plex Mono'...">` with no logo, no header, no
 * footer, no unsubscribe link and no postal address — a CAN-SPAM gap and a
 * brand inconsistency with core's own transactional email (core#11156),
 * which already ships a real header/footer/postal-address chrome
 * (`core_base.html`/`builder_base.html`) for every core-sent email.
 *
 * This wrapper mirrors that same visual contract — wordmark header
 * (BUILDER by AINative, Gmail strips SVG so the mark is type, not an <img>),
 * 2px accent rule, a bounded 600px width, a real footer with PRIVACY +
 * UNSUBSCRIBE links and the AINative Lab, Inc. postal address — for both the
 * HTML and the plain-text part, so neither part regresses to unbranded.
 */
import { wrapBrandedEmailHtml, wrapBrandedEmailText, AINATIVE_POSTAL_ADDRESS } from '@/lib/build/email-chrome'

describe('wrapBrandedEmailHtml', () => {
  it('carries the body HTML through unchanged', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>hello world</p>' })
    expect(html).toContain('<p>hello world</p>')
  })

  it('includes a real header identifying BUILDER by AINative (no bare SVG <img> that Gmail strips)', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>x</p>' })
    expect(html).toContain('BUILDER')
    expect(html).toContain('AINative')
    expect(html).not.toMatch(/<img[^>]+\.svg/i)
  })

  it('is a proper sans/display stack in the chrome, not monospace-only', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>x</p>' })
    expect(html).toMatch(/Archivo|Helvetica|Arial/i)
  })

  it('is bounded to 600px with a mobile breakpoint', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>x</p>' })
    expect(html).toMatch(/width="?600"?/)
    expect(html).toContain('max-width:600px')
    expect(html).toMatch(/@media[^{]*max-width:\s*600px/i)
  })

  it('includes a real footer with company identity, legal entity, and the AINative Lab postal address', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>x</p>' })
    expect(html).toContain('AI Native Lab, Inc.')
    expect(html).toContain(AINATIVE_POSTAL_ADDRESS)
  })

  it('includes a working unsubscribe link when one is provided', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>x</p>', unsubscribeUrl: 'https://builder.ainative.studio/api/cron/winback?unsubscribe=a%40b.com' })
    expect(html.toLowerCase()).toContain('unsubscribe')
    expect(html).toContain('https://builder.ainative.studio/api/cron/winback?unsubscribe=a%40b.com')
  })

  it('omits the unsubscribe link (not a dead/broken one) when none is provided', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>x</p>' })
    expect(html.toLowerCase()).not.toContain('unsubscribe')
  })

  it('includes a dark-mode meta so the chrome does not invert unreadably', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>x</p>' })
    expect(html).toMatch(/color-scheme/i)
  })

  it('renders an optional preheader as a hidden preview-text slot', () => {
    const html = wrapBrandedEmailHtml({ bodyHtml: '<p>x</p>', preheader: 'Your daily activity summary' })
    expect(html).toContain('Your daily activity summary')
    expect(html).toMatch(/display:\s*none/i)
  })
})

describe('wrapBrandedEmailText', () => {
  it('carries the body text through unchanged', () => {
    const text = wrapBrandedEmailText({ bodyText: 'hello world' })
    expect(text).toContain('hello world')
  })

  it('includes the company identity, legal entity, and postal address in the plain-text footer', () => {
    const text = wrapBrandedEmailText({ bodyText: 'x' })
    expect(text).toContain('AI Native Lab, Inc.')
    expect(text).toContain(AINATIVE_POSTAL_ADDRESS)
  })

  it('includes the unsubscribe URL as a plain link when provided', () => {
    const text = wrapBrandedEmailText({ bodyText: 'x', unsubscribeUrl: 'https://builder.ainative.studio/api/cron/winback?unsubscribe=a%40b.com' })
    expect(text.toLowerCase()).toContain('unsubscribe')
    expect(text).toContain('https://builder.ainative.studio/api/cron/winback?unsubscribe=a%40b.com')
  })

  it('omits the unsubscribe line when none is provided', () => {
    const text = wrapBrandedEmailText({ bodyText: 'x' })
    expect(text.toLowerCase()).not.toContain('unsubscribe')
  })
})
