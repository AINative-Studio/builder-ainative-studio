import { describe, it, expect } from 'vitest'
import { sanitizeForSandpack } from '@/lib/code-validator'

/**
 * Regression (#2310): autoFixCode's "Fix 10" single-h1 AX rule (AX-5) was
 * made comment-blind by #1826/#1917, but still scanned raw, unmasked
 * string/template-literal CONTENT for `<h1`/`</h1>` occurrences. A
 * docs/blog/SEO-tool company's generated page literally displaying
 * `"<h1>Example</h1>"` as instructional/example text — inside a quoted
 * string or a template literal, not a comment — still counted as a real
 * heading, with the same two failure modes #1917 fixed for comments: either
 * demoting the page's only genuine <h1> to <h2>, or desyncing the
 * independent open/close counters into mismatched `<h2>...</h1>` JSX.
 */
describe('autoFixCode AX-5 single-h1 rule is string/template-blind', () => {
  it('does not touch the only real <h1> because of a quoted-string <h1> mention', () => {
    const code = [
      "import React from 'react'",
      'export default function App() {',
      '  const demo = "<h1>Example</h1>"',
      '  return (',
      '    <div>',
      '      <h1>Real Title</h1>',
      '      <p>{demo}</p>',
      '    </div>',
      '  )',
      '}',
    ].join('\n')

    const fixed = sanitizeForSandpack(code)

    expect(fixed).toContain('<h1>Real Title</h1>')
    expect(fixed).toContain('"<h1>Example</h1>"')
    expect(fixed).not.toMatch(/<h2>Real Title<\/h1>/)
    expect(fixed).not.toMatch(/<h1>Real Title<\/h2>/)
  })

  it('does not touch the only real <h1> because of a template-literal <h1> mention', () => {
    const code = [
      "import React from 'react'",
      'export default function App() {',
      '  const demo = `<h1>Example</h1>`',
      '  return (',
      '    <div>',
      '      <h1>Real Title</h1>',
      '      <p>{demo}</p>',
      '    </div>',
      '  )',
      '}',
    ].join('\n')

    const fixed = sanitizeForSandpack(code)

    expect(fixed).toContain('<h1>Real Title</h1>')
    expect(fixed).not.toMatch(/<h2>Real Title<\/h1>/)
    expect(fixed).not.toMatch(/<h1>Real Title<\/h2>/)
  })

  it('still converts a genuine second real h1 to h2 alongside a string mention', () => {
    const code = [
      "import React from 'react'",
      'export default function App() {',
      '  const demo = "<h1>Example</h1>"',
      '  return (',
      '    <div>',
      '      <h1>First</h1>',
      '      <h1>Second</h1>',
      '      <p>{demo}</p>',
      '    </div>',
      '  )',
      '}',
    ].join('\n')

    const fixed = sanitizeForSandpack(code)

    expect(fixed).toContain('<h1>First</h1>')
    expect(fixed).toContain('<h2>Second</h2>')
    expect(fixed).toContain('"<h1>Example</h1>"')
  })
})
