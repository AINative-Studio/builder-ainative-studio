import { describe, it, expect } from 'vitest'
import { enforceSingleH1 } from '@/app/api/preview/[id]/route'

/**
 * #2310 — app/api/preview/[id]/route.ts had its own SEPARATE copy of the
 * AX-5 single-h1 enforcement block (independent of lib/code-validator.ts's
 * autoFixCode, fixed for comments/strings by #1826/#1917/this same PR), with
 * ZERO masking at all: a bare, unmasked regex over the whole component
 * source. A `<h1` mentioned inside a comment OR a quoted string / template
 * literal counted as a real heading, demoting the page's only genuine <h1>
 * to <h2>, or desyncing the independent open/close counters into mismatched
 * `<h2>...</h1>` JSX. Extracted into `enforceSingleH1()` so it's directly
 * testable, same pattern this file already uses for
 * `stripTypeScriptInterfaces`.
 */
describe('enforceSingleH1', () => {
  it('leaves a single real h1 untouched', () => {
    const code = '<div><h1>Real Title</h1><p>hello</p></div>'
    expect(enforceSingleH1(code)).toBe(code)
  })

  it('converts a genuine second real h1 to h2', () => {
    const code = '<div><h1>First</h1><h1>Second</h1></div>'
    const out = enforceSingleH1(code)
    expect(out).toContain('<h1>First</h1>')
    expect(out).toContain('<h2>Second</h2>')
  })

  it('is blind to a <h1> mentioned inside a comment', () => {
    const code = [
      '// Example usage: <h1 className="hero">',
      '<div><h1>Real Title</h1><p>hello</p></div>',
    ].join('\n')
    const out = enforceSingleH1(code)
    expect(out).toContain('<h1>Real Title</h1>')
    expect(out).not.toMatch(/<h2>Real Title<\/h1>/)
    expect(out).not.toMatch(/<h1>Real Title<\/h2>/)
  })

  it('is blind to a <h1> mentioned inside a quoted string', () => {
    const code = 'const demo = "<h1>Example</h1>"\n<div><h1>Real Title</h1></div>'
    const out = enforceSingleH1(code)
    expect(out).toContain('<h1>Real Title</h1>')
    expect(out).toContain('"<h1>Example</h1>"')
  })

  it('is blind to a <h1> mentioned inside a template literal', () => {
    const code = 'const demo = `<h1>Example</h1>`\n<div><h1>Real Title</h1></div>'
    const out = enforceSingleH1(code)
    expect(out).toContain('<h1>Real Title</h1>')
    expect(out).not.toMatch(/<h2>Real Title<\/h1>/)
  })
})
