import { describe, it, expect } from 'vitest'
import { stripExportsAndBasicTypes } from '@/lib/build/strip-exports-and-types'

/**
 * Real bug: app/api/preview/[id]/route.ts and app/api/preview/route.ts used
 * to run `.replace(/export\s+.../g, '')` and the `: any`/`: string`/
 * `: number`/`: boolean`/`: React.FC` type-strip regexes directly against
 * the raw, unmasked component source — a generated page's own displayed
 * copy (a quoted string or template literal showing a code snippet, or
 * ordinary text that happens to contain `: any`/`: number`/etc.) had that
 * text silently mangled alongside the real export/type-annotation syntax.
 */
describe('stripExportsAndBasicTypes', () => {
  it('strips a real top-level export default and basic TS type annotations', () => {
    const code = [
      'export default function App() {',
      '  const label: string = "hi"',
      '  const count: number = 1',
      '  const flag: any = true',
      '  return <div>{label}{count}{flag}</div>',
      '}',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).not.toMatch(/export/)
    expect(out).not.toMatch(/:\s*string/)
    expect(out).not.toMatch(/:\s*number/)
    expect(out).not.toMatch(/:\s*any/)
    expect(out).toContain('function App()')
  })

  it('leaves a displayed price/FAQ string containing ": any" or ": number" untouched', () => {
    const code = [
      'function App() {',
      '  const note = "Note: any discount code applies at checkout"',
      '  const label = "Invoice #: number pending approval"',
      '  return <div>{note}{label}</div>',
      '}',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).toContain('Note: any discount code applies at checkout')
    expect(out).toContain('Invoice #: number pending approval')
  })

  it('leaves a demo code snippet shown in a template literal untouched (not treated as real export syntax)', () => {
    const code = [
      'function App() {',
      '  const snippet = `export default function Example() {',
      '  return <div>Example</div>',
      '}`',
      '  return <pre>{snippet}</pre>',
      '}',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).toContain('export default function Example()')
  })

  it('leaves export-shaped text inside a comment untouched', () => {
    const code = [
      '// export default function Old() { return null }',
      'function App() { return <div/> }',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).toContain('// export default function Old() { return null }')
  })

  it('still strips export default even when a decoy export appears in a string earlier in the file', () => {
    const code = [
      'const note = "export default example"',
      'export default function App() { return <div>{note}</div> }',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).toContain('export default example') // decoy preserved
    expect(out).toMatch(/^function App\(\)/m) // real export default stripped
  })

  // #2034/#2053/#2057/#2059/#2061/#2063/#2064-class bug ported to this
  // file's own local findStringEnd()-based maskStringsCommentsAndTemplates,
  // which never got the contraction/newline-boundary guard every other
  // masking helper in this bug class now has.
  it('still strips a real top-level "export default" that appears after a JSX-text contraction earlier in the file', () => {
    const code = [
      "function Hero() { return <p>We're building something great.</p> }",
      'export default function App() {',
      '  return <Hero />',
      '}',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).not.toMatch(/export/)
    expect(out).toContain('function App()')
  })

  it('still strips a real top-level "export default" that appears after a decade-style apostrophe earlier in the file', () => {
    const code = [
      "function Hero() { return <p>Retro styles from the '90s are back.</p> }",
      'export default function App() {',
      '  return <Hero />',
      '}',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).not.toMatch(/export/)
    expect(out).toContain('function App()')
  })

  /**
   * Real bug confirmed live (driftly, #2151 investigation, 2026-11-25): a
   * UNION type parameter annotation — `(id: number | string) =>`, a common
   * pattern for an id that may be numeric or a string slug — only had its
   * FIRST member stripped by the old bare `:\s*number` regex, leaving the
   * trailing `| string` fragment behind: `(id | string) =>`. That's no
   * longer a parameter annotation at all — Babel parses the parenthesized
   * expression as a bitwise-OR of two bare identifiers, and `id` loses its
   * binding as the function's own declared parameter. Every later
   * reference to `id` inside that function body then reads as a genuinely
   * undeclared variable to findUndefinedReferences()'s scope walk — surfacing
   * live as the public "This build needs another pass" page for a company
   * whose actual stored generation was valid TypeScript all along.
   */
  it('#2151 — strips a UNION type annotation completely, not just its first member', () => {
    const code = 'const deleteAudience = async (id: number | string) => {\n  return id;\n};'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('const deleteAudience = async (id) => {\n  return id;\n};')
    expect(out).not.toMatch(/\|/)
  })

  it('#2151 — strips a 3-member union of known basic types completely', () => {
    const code = 'const f = (x: string | number | boolean) => x;'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('const f = (x) => x;')
  })

  it('#2151 — a union mixing a KNOWN basic type with an unrecognized custom type is left otherwise unmangled (only the known member stripped, same as before this fix for a union it cannot safely resolve)', () => {
    const code = 'const h = (z: SomeCustomType | number) => z;'
    const out = stripExportsAndBasicTypes(code)
    // Deliberately unchanged — stripping only a member of a union this
    // function cannot fully resolve would risk leaving an equally broken
    // dangling fragment on the OTHER side; leaving it untouched is the
    // documented, safe fallback.
    expect(out).toBe(code)
  })

  /**
   * Real bug confirmed live (#2267 investigation, 2026-11-29, `K_q91O`
   * repro): an array-typed basic annotation on a `reduce()` accumulator —
   * `(acc: number[], a) => {...}` — only had `: number` stripped, leaving
   * `acc[]` behind: `(acc[], a) => {...}`, a hard SyntaxError ("Unexpected
   * token") since `acc[]` is neither a valid parameter nor a valid
   * destructuring pattern.
   */
  it('#2267 — strips an ARRAY-typed basic annotation completely, not leaving a dangling "[]" behind', () => {
    const code = 'const regionData = alliances.reduce((acc: number[], a) => {\n  return acc;\n}, []);'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('const regionData = alliances.reduce((acc, a) => {\n  return acc;\n}, []);')
  })

  it('#2267 — strips a UNION of array-typed basic annotations completely', () => {
    const code = 'const f = (x: number[] | string[]) => x;'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('const f = (x) => x;')
  })

  /**
   * Real bug confirmed via static analysis (2026-11-30): an optional
   * parameter/property annotation (`title?: string`) only had its
   * `: string` portion stripped, leaving the optional marker dangling on
   * the bare identifier — `title?` — which is not valid parameter or
   * destructuring syntax in plain JS and throws "Unexpected token" at
   * parse time.
   */
  it('#2271 — strips a dangling "?" optional-parameter marker along with its basic-type annotation', () => {
    const code = 'function Foo(title?: string) { return title; }'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('function Foo(title) { return title; }')
  })

  it('#2271 — strips the optional marker on multiple optional basic-typed params in one signature', () => {
    const code = 'function Foo(count?: number, active?: boolean, label?: any) { return count; }'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('function Foo(count, active, label) { return count; }')
  })

  it('#2271 — strips the optional marker together with a union of known basic types', () => {
    const code = 'function Foo(id?: number | string) { return id; }'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('function Foo(id) { return id; }')
  })

  it('#2271 — does not mistake a ternary\'s "? ... :" (space before "?") for an optional-parameter marker', () => {
    const code = 'const x = isReady ? "a" : "b";'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe(code)
  })

  it('#2271 — leaves a decoy "title?: string" sequence inside a string literal untouched', () => {
    const code = 'const snippet = "title?: string";'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe(code)
  })

  /**
   * Combined case (#2267 + #2271 composing): an OPTIONAL, ARRAY-typed
   * parameter — `items?: string[]` — is the shape left unverified by
   * either individual fix's own test suite. Both the leading `?` and the
   * trailing `[]` must be consumed together with the type name in one
   * span, or either a dangling `?` or a dangling `[]` is left behind.
   */
  it('#2267 + #2271 combined — strips an OPTIONAL ARRAY-typed basic annotation completely, leaving neither "?" nor "[]" dangling', () => {
    const code = 'function Foo(items?: string[]) { return items; }'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('function Foo(items) { return items; }')
  })

  it('#2267 + #2271 combined — strips a UNION of optional array-typed basic annotations completely', () => {
    const code = 'function Foo(items?: number[] | string[]) { return items; }'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('function Foo(items) { return items; }')
  })
  /**
   * Real bug confirmed live (a generated "B2B Sales CRM for Roofing
   * Contractors" company, 2026-11-29): a `React.FC<{...}>` prop type whose
   * object literal contains a function-typed member — `onMove: (deal: any,
   * stage: string) => void` — has a `>` INSIDE the generic (the arrow's
   * `=>`) before the generic's real closing `>`. The old lazy `<.*?>`
   * regex stopped at that first `>`, leaving ` void }>` dangling:
   * `const DealCard void }> = (...) => {` — a hard SyntaxError that
   * blanked the whole live /build/{slug} preview.
   */
  it('strips a React.FC<{...}> generic whose object type contains a function member with "=>" (does not stop at the arrow\'s ">")', () => {
    const code =
      'const DealCard: React.FC<{ deal: any; stages: string[]; onMove: (deal: any, stage: string) => void }> = ({ deal, stages, onMove }) => {\n  return null;\n};'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('const DealCard = ({ deal, stages, onMove }) => {\n  return null;\n};')
  })

  it('still strips a simple React.FC<Props> named-type generic (no inline object, no "=>" ambiguity)', () => {
    const code = 'const Header: React.FC<Props> = ({ title }) => <h1>{title}</h1>;'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('const Header = ({ title }) => <h1>{title}</h1>;')
  })

  /**
   * Overnight render/dashboard-integrity loop, 2026-12-02: the old lazy
   * `<.*?>` regex this PR's stripReactFCObjectGenerics() replaces couldn't
   * match at all across a newline (`.` never matches `\n` without the `s`
   * flag), so a multi-line prop-object generic — a common formatting style
   * for a component with 2+ props — was left completely unstripped,
   * producing `const Foo<{ ... }> = (...)`, a hard SyntaxError in the
   * non-module `<script>` tag (`<{` reads as a comparison, not a generic).
   * stripReactFCObjectGenerics()'s brace-matching is character-based, not
   * line-based, so it should already handle this; asserting it explicitly
   * here guards against a future regression back to a single-line-only
   * regex.
   */
  it('strips a React.FC<{...}> generic whose object type spans multiple lines', () => {
    const code = [
      'export const Foo: React.FC<{',
      '  title: string',
      '  count: number',
      '}> = ({ title, count }) => {',
      '  return null;',
      '};',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe(['const Foo = ({ title, count }) => {', '  return null;', '};'].join('\n'))
  })

  /**
   * Real bug confirmed live ("A Subscription Box Service For Artisanal
   * Coffee Beans" company, 2026-11-29): a destructured parameter's inline
   * object-type annotation — `({ title, subtitle, onMenuToggle, ...rest }:
   * { title: string; subtitle?: string; onMenuToggle?: () => void; [key:
   * string]: any })` — had its MEMBERS individually mangled by the bare
   * `:\s*string`/`:\s*any` regexes (which don't know they're inside a type
   * literal's property list), producing invalid syntax Babel's
   * errorRecovery could only "fix" by dropping the whole declaration's
   * value — the live "Unexpected token ... const AIKitHeader = ;" crash
   * that blanked the entire preview.
   */
  it('strips a destructured parameter\'s inline object-type annotation as one unit, not member-by-member', () => {
    const code = [
      'function AIKitHeader({ title, subtitle, onMenuToggle, ...rest }: {',
      '  title: string',
      '  subtitle?: string',
      '  onMenuToggle?: () => void',
      '  [key: string]: any',
      '}) {',
      '  return title;',
      '}',
    ].join('\n')
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe('function AIKitHeader({ title, subtitle, onMenuToggle, ...rest }) {\n  return title;\n}')
  })

  it('does not mistake a nested object literal VALUE (identifier before ":") for a destructured-parameter type annotation', () => {
    const code = 'const config = { a: { b: 1 }, c: { d: 2 } };'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toBe(code)
  })

  it('leaves a decoy "}: {" sequence inside a string/template literal untouched', () => {
    const code = 'function App() {\n  const snippet = "}: { foo: string }"\n  return snippet;\n}'
    const out = stripExportsAndBasicTypes(code)
    expect(out).toContain('"}: { foo: string }"')
  })
})
