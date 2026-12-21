import { describe, it, expect } from 'vitest'
import { safeJsonLdString } from '@/lib/json-ld-safe'

/**
 * #2714 — live stored-XSS: a founder's own company name/idea (unmoderated,
 * live immediately on /build/{slug} and /showcase/{slug}) was embedded into
 * JSON-LD via a plain JSON.stringify(), which never escapes `<`. A name/
 * idea containing `</script>` closes the surrounding script element at the
 * HTML-parser level regardless of JS/JSON string context, letting whatever
 * HTML follows it in the response execute as a live script tag.
 */
describe('safeJsonLdString', () => {
  it('escapes </script> so it cannot close the surrounding script element', () => {
    const payload = { name: '</script><script>alert(1)</script>' }
    const out = safeJsonLdString(payload)
    expect(out).not.toContain('</script>')
    expect(out).toContain('\\u003c/script>')
  })

  it('round-trips unchanged through JSON.parse (structured-data consumers see the real value)', () => {
    const payload = { name: '</script><script>alert(1)</script>', ok: true, n: 3 }
    const out = safeJsonLdString(payload)
    expect(JSON.parse(out)).toEqual(payload)
  })

  it('also escapes <!-- to block an HTML-comment breakout', () => {
    const out = safeJsonLdString({ name: '<!--<script>alert(1)</script>-->' })
    expect(out).not.toMatch(/<!--/)
  })

  it('leaves ordinary text untouched', () => {
    const payload = { name: 'Driftwood Coffee Co.', description: 'A small-batch roaster.' }
    expect(JSON.parse(safeJsonLdString(payload))).toEqual(payload)
  })
})
