// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { stripTypeScriptInterfaces } from '@/app/api/preview/[id]/route'

/**
 * stripTypeScriptInterfaces's `headRe` (`/interface\s+\w+\s*\{/g`) used to
 * run against the raw, unmasked component source — same comment/string-
 * blindness class #1947 already fixed for stripExportsAndBasicTypes, but
 * never applied here. A generated page's own displayed copy showing
 * `"interface Foo { ... }"` as instructional text (e.g. a docs/SDK demo
 * page) false-matched as a real interface declaration. Worse: when that
 * decoy has no closing `}` inside the string itself (e.g. `"...write
 * interface Config { in your types file"`), the scanner walks forward past
 * the string into real code looking for a matching `}`, deleting
 * everything up to the next real one it finds — typically the component's
 * own closing brace — truncating an otherwise-valid component into
 * dangling, unparseable JS.
 */
describe('stripTypeScriptInterfaces — decoy head match inside displayed copy', () => {
  it('leaves a displayed string containing "interface Name { ... }" untouched', () => {
    const code = [
      'function DocsPage() {',
      '  const codeSample = "Example: interface Props { name: string } defines the shape."',
      '  return <pre>{codeSample}</pre>',
      '}',
    ].join('\n')
    const out = stripTypeScriptInterfaces(code)
    expect(out).toContain('interface Props { name: string } defines the shape.')
  })

  it('does not delete real code past an unterminated decoy interface shown in a string', () => {
    const code = [
      'function DocsPage() {',
      '  const tip = "Tip: write interface Config { in your types file to define props."',
      '  return <div>{tip}</div>',
      '}',
    ].join('\n')
    const out = stripTypeScriptInterfaces(code)
    expect(out).toContain('return <div>{tip}</div>')
    expect(out.trim().endsWith('}')).toBe(true)
  })

  it('leaves interface-shaped text inside a comment untouched', () => {
    const code = [
      '// docs: interface Example { foo: string }',
      'function App() { return <div /> }',
    ].join('\n')
    const out = stripTypeScriptInterfaces(code)
    expect(out).toContain('function App() { return <div /> }')
  })

  it('still strips a real top-level interface declaration (no regression)', () => {
    const code = `interface Props {\n  name: string\n}\nfunction App() { return <div /> }`
    const out = stripTypeScriptInterfaces(code)
    expect(out).not.toContain('interface')
    expect(out.trim()).toBe('function App() { return <div /> }')
  })
})
