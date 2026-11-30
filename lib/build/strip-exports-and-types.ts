/**
 * Strip `export` keywords and a handful of basic TypeScript type annotations
 * from a generated component's code before it's injected into the
 * non-module `<script>` tag the legacy single-file preview renderers
 * (app/api/preview/[id]/route.ts, app/api/preview/route.ts) use.
 *
 * Real bug this guards against, same comment/string-blindness class already
 * fixed across obedience-gate.ts / output-validator.ts / jsx-fixer.ts /
 * flatten-multifile.ts / etc.: both routes previously ran
 * `.replace(/export\s+(default\s+)?/g, '')` and, in app/api/preview/[id]/
 * route.ts, `.replace(/:\s*(React\.FC(<.*?>)?|any|string|number|boolean)/g,
 * '')` directly against the RAW, unmasked component source — global regexes
 * with no line anchor, so a match anywhere in the text was rewritten,
 * including inside a quoted string or template literal.
 *
 * A generated landing/docs page routinely displays example code or plain
 * copy as a quoted string or template literal — e.g. a pricing/FAQ string
 * like `"Note: any discount code"` or `` `Invoice #: number pending` ``, or
 * an API-product page's own demo snippet showing `export default function
 * Example() {...}` as literal instructional text. The unmasked regexes
 * above silently mangled that displayed text (stripping the `: any` /
 * `: number` / `export ` substring out of it) while also doing their
 * intended job on the real top-level `export`/type-annotation syntax —
 * corrupting founder-facing content without ever throwing an error.
 *
 * Fixed by masking string/template-literal content and comments before
 * each regex runs, and only applying a match whose exact span is
 * byte-identical between the raw and masked code (i.e. contains no
 * string/comment content at all) — same safeReplace pattern
 * lib/build/flatten-multifile.ts already uses for this file's sibling
 * export-stripping logic.
 */

/** Index of the closing `quote` ending the string starting at `openIdx` (honoring `\`-escapes), or -1 if unterminated. */
function findStringEnd(code: string, openIdx: number, quote: string): number {
  let i = openIdx + 1
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2
      continue
    }
    if (code[i] === quote) return i
    i++
  }
  return -1
}

/** Index of the matching `}` for the `${` interpolation opener at `openIdx` (honoring nested `{}`), or -1 if unbalanced. */
function findMatchingCurly(code: string, openIdx: number): number {
  let depth = 1
  let i = openIdx + 1
  while (i < code.length) {
    if (code[i] === '{') depth++
    else if (code[i] === '}') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

/**
 * #2034/#2053-class guard: true when the `'`/`"` at `idx` can be ruled out
 * as a real string-literal opener — either a JSX-text contraction ("we're")
 * immediately after a word character, or one whose only candidate close
 * (per the already-computed `end`) is past a line break (a real single/
 * double-quoted JS string can never contain a raw newline). See
 * lib/build/bracket-scanner.ts's resolveStringOpen for the canonical
 * write-up of both cases. Without this, maskStringsCommentsAndTemplates()
 * below desyncs on a JSX-text apostrophe anywhere earlier in the file,
 * wrongly masking the real top-level `export default` (or a real `: any`/
 * `: string`/etc. annotation) as "string content" — which makes
 * safeReplace() treat it as a decoy and skip stripping it, leaving
 * `export` in code injected into a non-module `<script>` tag (a hard
 * SyntaxError at render).
 */
function isFakeStringOpen(code: string, idx: number, quote: string, end: number): boolean {
  const prev = code[idx - 1]
  if (quote === "'" && prev !== undefined && /[A-Za-z0-9_$]/.test(prev)) return true
  const nl = code.indexOf('\n', idx)
  if (end === -1) return nl !== -1
  return nl !== -1 && nl < end
}

/** Index of the closing backtick ending the template literal starting at `openIdx`, honoring nested `${}` interpolations. */
function findBacktickEnd(code: string, openIdx: number): number {
  let i = openIdx + 1
  while (i < code.length) {
    const ch = code[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return i
    if (ch === '$' && code[i + 1] === '{') {
      const closeIdx = findMatchingCurly(code, i + 1)
      if (closeIdx === -1) return -1
      i = closeIdx + 1
      continue
    }
    i++
  }
  return -1
}

/**
 * Position-preserving mask: every char inside a single/double-quoted
 * string, a template literal (including its `${}` delimiters, left as-is
 * so a real interpolated identifier is unaffected), or a `//`/`/* *\/`
 * comment becomes a space (newlines left as real newlines), so the regexes
 * below can be safely applied while still reporting correct match offsets.
 */
function maskStringsCommentsAndTemplates(code: string): string {
  let out = ''
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'") {
      const end = findStringEnd(code, i, ch)
      if (isFakeStringOpen(code, i, ch, end)) {
        out += ch
        i++
        continue
      }
      if (end === -1) {
        out += ch + code.slice(i + 1).replace(/[^\n]/g, ' ')
        i = code.length
        continue
      }
      out += ch + code.slice(i + 1, end).replace(/[^\n]/g, ' ') + ch
      i = end + 1
      continue
    }
    if (ch === '`') {
      const end = findBacktickEnd(code, i)
      if (end === -1) {
        out += ch + code.slice(i + 1).replace(/[^\n]/g, ' ')
        i = code.length
        continue
      }
      out += ch + code.slice(i + 1, end).replace(/[^\n]/g, ' ') + ch
      i = end + 1
      continue
    }
    if (ch === '/' && next === '/') {
      let end = code.indexOf('\n', i)
      if (end === -1) end = code.length
      out += '//' + code.slice(i + 2, end).replace(/[^\n]/g, ' ')
      i = end
      continue
    }
    if (ch === '/' && next === '*') {
      const closeIdx = code.indexOf('*/', i + 2)
      if (closeIdx === -1) {
        out += '/*' + code.slice(i + 2).replace(/[^\n]/g, ' ')
        i = code.length
        continue
      }
      out += '/*' + code.slice(i + 2, closeIdx).replace(/[^\n]/g, ' ') + '*/'
      i = closeIdx + 2
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Apply `regex` to `code`, but only actually transform a match whose exact
 * span is byte-identical between `code` and its mask — i.e. contains no
 * string/template-literal/comment content at all. A match that differs
 * under masking is inside (or straddles into) a string/comment and is left
 * untouched.
 */
function safeReplace(code: string, regex: RegExp, replacement: string): string {
  const masked = maskStringsCommentsAndTemplates(code)
  return code.replace(regex, (...args: unknown[]) => {
    const match = args[0] as string
    const offset = args[args.length - 2] as number
    const maskedSlice = masked.slice(offset, offset + match.length)
    if (maskedSlice !== match) return match
    return replacement
  })
}

/**
 * Remove `export`/`export default` keywords and a handful of basic
 * TypeScript type annotations (`: React.FC<...>`, `: React.FC`, `: any`,
 * `: string`, `: number`, `: boolean`) so the code can run as a plain,
 * non-module `<script>` body. Comment/string/template-literal-safe — see
 * this module's doc comment.
 *
 * Real bug confirmed live (driftly, #2151 investigation, 2026-11-25): a
 * UNION type annotation — `(id: number | string) =>`, one of this
 * generator's own common patterns for an id that may come from either a
 * numeric DB row or a string slug — only had its FIRST member stripped by
 * the bare `:\s*number`/`:\s*string` regexes above, leaving the trailing
 * `| string` fragment behind: `(id | string) =>`. That's no longer a type
 * annotation at all — Babel's errorRecovery parses the parenthesized
 * expression as a bitwise-OR of two bare identifiers, and `id` loses its
 * binding as the function's own declared parameter. Every later reference
 * to `id` inside that function body then reads as a genuinely undeclared
 * variable to findUndefinedReferences()'s scope walk — not a false
 * positive in that checker, a real corruption introduced by THIS stripping
 * step, surfacing live as the public "This build needs another pass" page
 * for a company whose actual stored generation is valid TypeScript.
 *
 * Fixed by extending each basic-type regex to also consume a trailing
 * union chain of the SAME basic types (` | any`, ` | string`, ` | number`,
 * ` | boolean`, repeated) immediately after the first match, so the whole
 * annotation — not just its first member — is removed in one span. A
 * union involving a type this function doesn't know how to strip (e.g.
 * `: number | CustomType`) is deliberately left exactly as before (only
 * the matched basic-type member stripped, same partial behavior this
 * function already had) rather than guessed at — over-stripping an unknown
 * type name is a worse failure mode than leaving one known-basic member
 * of a mixed union in place.
 *
 * Real bug confirmed via static analysis (2026-11-30): a TS OPTIONAL
 * parameter/property annotation — `(title?: string)`, `(count?: number,
 * active?: boolean)` — only had its `: string`/`: number`/`: boolean`
 * portion stripped by the bare regexes below, leaving the optional
 * marker dangling on the bare identifier: `(title?)`. `title?` on its
 * own is not valid parameter or destructuring syntax in plain JS
 * (confirmed against `@babel/parser` with no `typescript` plugin — the
 * exact parser shape the non-module `<script>` body this function's
 * output feeds needs to satisfy) — a hard "Unexpected token" SyntaxError,
 * same public "This build needs another pass" page as every other
 * member of this bug family (#2151/#2265/#2267). Optional props are an
 * extremely common pattern for this generator, so this isn't a rare
 * shape.
 *
 * Fixed by having each basic-type regex also consume an immediately
 * preceding `?` when — and only when — it directly follows an identifier
 * character with no whitespace in between (the `name?:` shape, via a
 * lookbehind rather than consuming the identifier itself, so the
 * identifier is left untouched). That excludes a ternary's `?` in every
 * realistic formatted-code case, since a ternary condition is virtually
 * always separated from `?` by a space (`cond ? a : b`), which this
 * lookbehind requires to be absent. An unformatted/minified `cond?a:b`
 * ternary whose "then" branch happens to be exactly `any`/`string`/
 * `number`/`boolean` is a theoretical remaining false-positive this
 * doesn't rule out — not observed in any real generation, and the same
 * class of accepted tradeoff this function's other heuristics already
 * make (see the union-member note above).
 */
const UNION_TAIL = '(?:\\s*\\|\\s*(?:any|string|number|boolean))*'
const OPTIONAL_MARKER = '(?:(?<=[A-Za-z0-9_$])\\?)?'
export function stripExportsAndBasicTypes(code: string): string {
  let out = safeReplace(code, /export\s+default\s+/g, '')
  out = safeReplace(out, /export\s+/g, '')
  out = safeReplace(out, /:\s*React\.FC<.*?>/g, '')
  out = safeReplace(out, /:\s*React\.FC/g, '')
  out = safeReplace(out, new RegExp(`${OPTIONAL_MARKER}:\\s*any${UNION_TAIL}`, 'g'), '')
  out = safeReplace(out, new RegExp(`${OPTIONAL_MARKER}:\\s*string${UNION_TAIL}`, 'g'), '')
  out = safeReplace(out, new RegExp(`${OPTIONAL_MARKER}:\\s*number${UNION_TAIL}`, 'g'), '')
  out = safeReplace(out, new RegExp(`${OPTIONAL_MARKER}:\\s*boolean${UNION_TAIL}`, 'g'), '')
  return out
}
