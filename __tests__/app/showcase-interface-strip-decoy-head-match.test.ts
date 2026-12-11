import { describe, it, expect } from 'vitest'
import { buildPreviewHtml } from '@/app/showcase/showcase-client'

/**
 * buildPreviewHtml()'s local stripTypeScriptInterfaces() shared the same
 * comment/string-blind `headRe` gap fixed in app/api/preview/[id]/route.ts
 * (see preview-interface-strip-decoy-head-match.test.ts) — displayed page
 * copy showing `"interface Name { ... }"` as instructional text
 * false-matched as a real declaration, and an unterminated decoy (no `}`
 * before the string closes) made the scanner delete real code past it
 * looking for a matching brace.
 */
describe('buildPreviewHtml interface stripping — decoy head match inside displayed copy', () => {
  it('leaves a displayed string containing "interface Name { ... }" untouched', () => {
    const code = [
      'function DocsPage() {',
      '  const codeSample = "Example: interface Props { name: string } defines the shape."',
      '  return <pre>{codeSample}</pre>',
      '}',
    ].join('\n')
    const html = buildPreviewHtml(code)
    expect(html).toContain('interface Props { name: string } defines the shape.')
  })

  it('does not delete real code past an unterminated decoy interface shown in a string', () => {
    const code = [
      'function DocsPage() {',
      '  const tip = "Tip: write interface Config { in your types file to define props."',
      '  return <div>{tip}</div>',
      '}',
    ].join('\n')
    const html = buildPreviewHtml(code)
    expect(html).toContain('return <div>{tip}</div>')
  })

  it('still strips a flat interface with no string content (no regression)', () => {
    const code = `interface Props {\n  name: string\n}\nfunction App() { return <div /> }`
    const html = buildPreviewHtml(code)
    expect(html).not.toContain('interface Props')
  })
})
