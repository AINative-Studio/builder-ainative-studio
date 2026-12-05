import { describe, it, expect } from 'vitest'
import { maskCommentsAndStrings } from '@/lib/build/bracket-scanner'

/**
 * #2311 — maskCommentsAndStrings is a deliberate, separate opt-in from
 * maskComments (not a change to it, per that function's own doc comment and
 * #1893's audit): it ALSO blanks string/template-literal content, not just
 * comments. Added for output-validator.ts's countH1Tags() so a <h1>
 * mentioned inside a quoted string or template literal doesn't inflate the
 * single-h1 count, same bug class #1826 already fixed for comments alone.
 */
describe('maskCommentsAndStrings', () => {
  it('blanks a line comment, keeping length and newlines', () => {
    const out = maskCommentsAndStrings('const a = 1 // comment\nconst b = 2')
    expect(out).not.toContain('comment')
    expect(out).toContain('\n')
    expect(out.length).toBe('const a = 1 // comment\nconst b = 2'.length)
  })

  it('blanks a block comment', () => {
    const out = maskCommentsAndStrings('a /* hidden */ b')
    expect(out).not.toContain('hidden')
  })

  it('blanks a double-quoted string', () => {
    const out = maskCommentsAndStrings('const demo = "<h1>Example</h1>"')
    expect(out).not.toContain('<h1>')
  })

  it('blanks a single-quoted string', () => {
    const out = maskCommentsAndStrings("const demo = '<h1>Example</h1>'")
    expect(out).not.toContain('<h1>')
  })

  it('blanks a template literal, preserving internal newlines', () => {
    const code = 'const demo = `<h1>\nExample</h1>`'
    const out = maskCommentsAndStrings(code)
    expect(out).not.toContain('<h1>')
    expect(out).not.toContain('Example')
    expect(out.length).toBe(code.length)
  })

  it('leaves real (non-string, non-comment) code untouched', () => {
    const code = '<div><h1>Real Title</h1></div>'
    expect(maskCommentsAndStrings(code)).toBe(code)
  })
})
