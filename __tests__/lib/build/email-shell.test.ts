import { describe, it, expect } from 'vitest'
import { renderEmailShell, htmlToText, POSTAL_ADDRESS, BRAND_ACCENT } from '@/lib/build/email-shell'

/**
 * core#11174 — Builder's transactional emails ("Daily activity" etc.) had no
 * branding: monospace body, a bare orange button, no logo/header/footer, no
 * unsubscribe/postal address, no text/plain alternative. This shared shell is
 * Builder's OWN chrome (TypeScript/Resend, not core's Python/Jinja2 — the two
 * stacks can't share a literal module across repos), pinned to the exact
 * design tokens of core's `builder_base.html` (#11185/#11196's per-app email
 * registry) so the two cannot visually drift: same #ec3013 accent, same
 * "AI Native Lab, Inc." + postal address, same BUILDER wordmark convention.
 */

describe('renderEmailShell (core#11174)', () => {
  const base = {
    title: 'Daily activity',
    bodyHtml: '<p>Hello world</p>',
  }

  it('uses a real sans-serif font stack, never monospace, for the body', () => {
    const html = renderEmailShell(base)
    expect(html).toContain('Archivo')
    // The old bug: font-family led with a monospace stack for the body copy.
    expect(html).not.toMatch(/font-family:\s*['"]?IBM Plex Mono['"]?,ui-monospace,monospace/)
  })

  it('carries the BUILDER wordmark as a real header (#11174: "no logo, no header")', () => {
    const html = renderEmailShell(base)
    expect(html).toMatch(/BUILDER/)
    expect(html).toMatch(/by AINative/)
  })

  it('is bounded to 600px with a mobile breakpoint media query', () => {
    const html = renderEmailShell(base)
    expect(html).toContain('600')
    expect(html).toMatch(/@media[^{]*max-width:\s*620px/)
  })

  it('carries a real footer: legal entity + postal address (#11174 CAN-SPAM gap)', () => {
    const html = renderEmailShell(base)
    expect(html).toContain('AI Native Lab, Inc.')
    expect(html).toContain(POSTAL_ADDRESS)
    expect(POSTAL_ADDRESS).toBe('424 Clay St, San Francisco, CA 94111')
  })

  it('pins the accent color to the shared #ec3013 used by core\'s builder_base.html', () => {
    expect(BRAND_ACCENT).toBe('#ec3013')
    const html = renderEmailShell(base)
    expect(html).toContain(BRAND_ACCENT)
  })

  it('includes the unsubscribe link only when one is passed (transactional vs. marketing opt-in)', () => {
    const withUnsub = renderEmailShell({ ...base, unsubscribeUrl: 'https://builder.ainative.studio/unsub?e=a@x.com' })
    expect(withUnsub.toLowerCase()).toContain('unsubscribe')
    expect(withUnsub).toContain('https://builder.ainative.studio/unsub?e=a@x.com')

    const withoutUnsub = renderEmailShell(base)
    expect(withoutUnsub.toLowerCase()).not.toContain('unsubscribe')
  })

  it('renders a CTA button with the real url and label when provided', () => {
    const html = renderEmailShell({ ...base, ctaUrl: 'https://builder.ainative.studio/x', ctaLabel: 'See it live →' })
    expect(html).toContain('href="https://builder.ainative.studio/x"')
    expect(html).toContain('See it live')
  })

  it('passes body HTML through unescaped (caller owns escaping of dynamic content)', () => {
    const html = renderEmailShell({ ...base, bodyHtml: '<p>Hi <strong>Acme</strong></p>' })
    expect(html).toContain('<p>Hi <strong>Acme</strong></p>')
  })

  it('accepts a custom postal address override (matches core\'s render_transactional signature)', () => {
    const html = renderEmailShell({ ...base, postalAddress: '1 Test St, Testville' })
    expect(html).toContain('1 Test St, Testville')
    expect(html).not.toContain(POSTAL_ADDRESS)
  })
})

describe('htmlToText (core#11174 text/plain alternative, mirrors core #11159)', () => {
  it('strips tags and collapses the shell down to readable plain text', () => {
    const html = renderEmailShell({ title: 'T', bodyHtml: '<p>Hello <strong>world</strong></p>', ctaUrl: 'https://x.test/a', ctaLabel: 'Go' })
    const text = htmlToText(html)
    expect(text).toContain('Hello world')
    expect(text).toContain('https://x.test/a')
    expect(text).not.toContain('<p>')
    expect(text).not.toContain('<strong>')
  })

  it('carries the unsubscribe link and postal address into the plain part (CAN-SPAM, both MIME parts)', () => {
    const html = renderEmailShell({
      title: 'T',
      bodyHtml: '<p>Hi</p>',
      unsubscribeUrl: 'https://builder.ainative.studio/unsub?e=a@x.com',
    })
    const text = htmlToText(html)
    expect(text.toLowerCase()).toContain('unsubscribe')
    expect(text).toContain('https://builder.ainative.studio/unsub?e=a@x.com')
    expect(text).toContain(POSTAL_ADDRESS)
  })
})
