import { parse } from '@babel/parser'
import { detectRootComponent } from './component-detector'
import {
  findMatchingParen,
  findMatchingBrace as sharedFindMatchingBrace,
  findBacktickEnd,
  resolveStringOpen,
} from './build/bracket-scanner'
import { extractSingleFencedCode } from './build/extract-single-fenced-code'

/**
 * Multi-file output boundary marker — mirrors lib/multi-file-parser.ts.
 * Used to scope duplicate-declaration checks per file, since the same imports
 * and top-level names legitimately repeat across files in one blob.
 *
 * Needs the `m` flag (#1967): without it, `^`/`$` anchor to the start/end of
 * the ENTIRE input, not each line, so `code.split(FILE_MARKER)` against a
 * real multi-file blob never matches at all (the marker is never the whole
 * string) and silently returns the input unsplit. The two call sites that
 * run `.test()`/`.match()` against one already-`split('\n')`-ed line at a
 * time (not affected either way, since a single line has no embedded
 * newline for `^`/`$` to disagree about) stay correct with `m` added too.
 */
const FILE_MARKER = /^\/\/\s*---\s*FILE:\s*(.+?)\s*---\s*$/m

/**
 * Same pattern as FILE_MARKER, non-capturing, for the three `code.split(...)`
 * call sites below. `String.prototype.split()` with a CAPTURING group's
 * regex interleaves each capture into the result array alongside the real
 * content chunks (#1967) — `code.split(FILE_MARKER)` on a 2-file blob
 * returns `["", "App.tsx", "\n...", "Foo.tsx", "\n..."]`, not just the two
 * content chunks. `findUndefinedReferences` below only skips a chunk that is
 * EMPTY after `.trim()`; a bare filename string like `"App.tsx"` is not
 * empty, so it would otherwise get fed straight into the Babel parser as if
 * it were real source — which doesn't throw (it's a valid bare expression
 * statement) but pollutes the declared/referenced-name analysis with noise
 * from tokens that were never real code. Splitting on this non-capturing
 * variant instead yields only the real content chunks.
 */
const FILE_MARKER_SPLIT = /^\/\/\s*---\s*FILE:\s*.+?\s*---\s*$/m

/**
 * Code Validation Result
 */
export interface ValidationResult {
  valid: boolean
  error?: string
  code: string
  autoFixed?: boolean
  fixes?: string[]
}

/**
 * Fix single-quoted string LITERALS that contain an unescaped interior
 * apostrophe (a contraction like "it's" / "you're"), which ends the string
 * early and produces `SyntaxError: Unexpected token, expected ","` (builder#271).
 *
 * Safe by construction: a single char-by-char scanner tracks string/template/
 * comment/regex state, so we ONLY touch genuine single-quoted literals. For each
 * such literal we look at what follows its "natural" close quote — if the next
 * significant char is one that legally continues an expression/statement
 * (`,` `)` `]` `}` `;` `:` `.` `?` `>` `=` `&` `|` `+` operators, newline, EOF),
 * the quote is a real terminator and the literal is well-formed → leave it. If
 * instead more string-like text follows (letters, spaces, etc.), the quote was a
 * stray interior apostrophe → repair the whole run up to the true terminator.
 *
 * Repair strategy (per builder#271): if the literal body contains no `"`, swap
 * the delimiters to double quotes (cleanest). Otherwise escape each interior
 * `'` as `\'`.
 *
 * Does NOT touch: template literals (backticks), double-quoted strings, already
 * escaped `\'`, JSX text, comments, regex literals, or single-quoted JSX
 * ATTRIBUTE values (`<img alt='...'/>`) — inside a JSX opening tag the boundary
 * between a stray-apostrophe run and the next attribute is ambiguous, so we
 * leave those untouched rather than risk corrupting valid multi-attribute tags.
 */
function fixUnescapedApostrophesInSingleQuotes(code: string): { code: string; changed: boolean } {
  let changed = false
  let out = ''
  let i = 0
  const n = code.length
  // True while scanning inside a JSX opening/self-closing tag (`<div ... >`),
  // where single-quoted attribute values live and must be left as-is.
  let inJsxTag = false

  // Characters that, when they follow a single-quote, mean the quote is a
  // legitimate string terminator (so the literal before it was well-formed).
  const isTerminatorContext = (idx: number): boolean => {
    // Skip horizontal whitespace to the next significant char.
    let j = idx
    while (j < n && (code[j] === ' ' || code[j] === '\t')) j++
    if (j >= n) return true // EOF — string closes cleanly
    const c = code[j]
    // Newline/CR → statement or line ended; treat as clean close.
    if (c === '\n' || c === '\r') return true
    // Operators / punctuation that continue an expression after a string value.
    return ',)]};:.?>=&|+*/%!<'.includes(c)
  }

  // Brace depth of `{...}` expression containers opened INSIDE a JSX tag, so a
  // `>` within `attr={a > b}` does not prematurely end the tag.
  let jsxBraceDepth = 0

  while (i < n) {
    const ch = code[i]
    const next = i + 1 < n ? code[i + 1] : ''

    // --- JSX opening-tag boundary tracking (only when not already in a tag) ---
    if (!inJsxTag && ch === '<') {
      // A JSX tag opens on `<Letter`, `</`, or `<>`. A `<` used as a comparison
      // operator is normally `a < b` (space/operand) — treat only the JSX forms.
      const c2 = next
      if (/[A-Za-z]/.test(c2) || c2 === '/' || c2 === '>') {
        inJsxTag = true
        jsxBraceDepth = 0
        out += ch
        i++
        continue
      }
    }
    if (inJsxTag) {
      if (ch === '{') { jsxBraceDepth++; out += ch; i++; continue }
      if (ch === '}') { if (jsxBraceDepth > 0) jsxBraceDepth--; out += ch; i++; continue }
      if (ch === '>' && jsxBraceDepth === 0) { inJsxTag = false; out += ch; i++; continue }
    }

    // Line comment — copy verbatim to end of line.
    if (ch === '/' && next === '/') {
      const eol = code.indexOf('\n', i)
      const end = eol === -1 ? n : eol
      out += code.slice(i, end)
      i = end
      continue
    }
    // Block comment — copy verbatim to closing */.
    if (ch === '/' && next === '*') {
      const close = code.indexOf('*/', i + 2)
      const end = close === -1 ? n : close + 2
      out += code.slice(i, end)
      i = end
      continue
    }
    // Template literal — copy verbatim to matching backtick (respecting escapes).
    // (We don't need to fully parse ${} interpolations; interior single quotes
    // inside a template are already safe, and any nested strings there are not
    // our target.)
    if (ch === '`') {
      out += ch
      i++
      while (i < n) {
        if (code[i] === '\\') { out += code.slice(i, i + 2); i += 2; continue }
        out += code[i]
        if (code[i] === '`') { i++; break }
        i++
      }
      continue
    }
    // Double-quoted string — copy verbatim to matching quote (respecting escapes).
    if (ch === '"') {
      out += ch
      i++
      while (i < n) {
        if (code[i] === '\\') { out += code.slice(i, i + 2); i += 2; continue }
        out += code[i]
        if (code[i] === '"') { i++; break }
        i++
      }
      continue
    }
    // Single-quoted JSX attribute value — copy verbatim (never repair; the
    // stray-apostrophe vs. next-attribute boundary is ambiguous inside a tag).
    if (ch === "'" && inJsxTag) {
      out += ch
      i++
      while (i < n) {
        if (code[i] === '\\') { out += code.slice(i, i + 2); i += 2; continue }
        if (code[i] === '\n' || code[i] === '\r') break // unterminated — bail
        out += code[i]
        if (code[i] === "'") { i++; break }
        i++
      }
      continue
    }
    // Single-quoted string — this is the case we inspect.
    if (ch === "'") {
      const start = i
      i++ // move past opening quote
      let body = ''
      let hadInteriorApostrophe = false
      let bodyHasDoubleQuote = false
      let closed = false

      while (i < n) {
        const c = code[i]
        if (c === '\\') {
          // Preserve escape sequences (including already-escaped \').
          body += code.slice(i, i + 2)
          i += 2
          continue
        }
        if (c === '\n' || c === '\r') {
          // Unterminated single-quoted literal on this line — bail out and let
          // the truncation/quote-balancing logic handle it. Emit verbatim.
          break
        }
        if (c === '"') bodyHasDoubleQuote = true
        if (c === "'") {
          // Candidate close. If the following context is a legit terminator,
          // this is the true end of the string.
          if (isTerminatorContext(i + 1)) {
            closed = true
            i++ // consume closing quote
            break
          }
          // Otherwise it's an interior apostrophe that would have ended the
          // string early — record it and keep scanning for the real close.
          hadInteriorApostrophe = true
          body += c
          i++
          continue
        }
        body += c
        i++
      }

      if (closed && hadInteriorApostrophe) {
        changed = true
        if (!bodyHasDoubleQuote) {
          // Cleanest: convert delimiters to double quotes.
          out += '"' + body + '"'
        } else {
          // Escape every unescaped interior apostrophe.
          out += "'" + body.replace(/(?<!\\)'/g, "\\'") + "'"
        }
      } else {
        // Well-formed literal, unterminated line, or EOF — emit exactly as read.
        out += code.slice(start, i)
      }
      continue
    }

    out += ch
    i++
  }

  return { code: out, changed }
}

/**
 * Auto-fix common code issues
 */
function autoFixCode(code: string): { code: string; fixes: string[] } {
  let fixedCode = code
  const fixes: string[] = []

  // Fix APOSTROPHE-IN-SINGLE-QUOTE (builder#271): a contraction inside a
  // single-quoted content string (e.g. `'it's perfect'`) closes the string
  // early and throws `Unexpected token, expected ","`. Repair BEFORE the
  // quote-counting truncation logic below, since balancing this changes the
  // single-quote parity those heuristics rely on.
  {
    const apos = fixUnescapedApostrophesInSingleQuotes(fixedCode)
    if (apos.changed) {
      fixedCode = apos.code
      fixes.push('Fixed unescaped apostrophe inside single-quoted string literal')
    }
  }

  // Fix TRUNCATION: Close unterminated block comments. The model sometimes
  // emits `/* ... ` with no closing `*/` (often a trailing NOTE banner). Append
  // just `*/` — appending `*/}` (the old behavior) left a stray `}` that itself
  // broke the parse when the comment wasn't inside JSX braces (builder#64).
  const openComments = (fixedCode.match(/\/\*/g) || []).length
  const closeComments = (fixedCode.match(/\*\//g) || []).length
  if (openComments > closeComments) {
    // Was the still-open `/*` opened inside a JSX expression (`{/* ... `)?
    const lastOpen = fixedCode.lastIndexOf('/*')
    const between = fixedCode.slice(Math.max(0, lastOpen - 40), lastOpen)
    const insideJsxBraces = /\{\s*$/.test(between)
    fixedCode += insideJsxBraces ? ' */}' : ' */'
    fixes.push('Closed unterminated block comment from truncation')
  }

  // Fix TRUNCATION: Close unterminated strings and template literals
  // Count unmatched quotes/backticks — if odd number, the last one is unterminated
  const lines = fixedCode.split('\n')
  const lastLines = lines.slice(-5).join('\n')
  // If the last few lines have an unterminated string, chop them
  const singleQuotes = (lastLines.match(/'/g) || []).length
  const doubleQuotes = (lastLines.match(/"/g) || []).length
  const backticks = (lastLines.match(/`/g) || []).length
  if (singleQuotes % 2 !== 0 || doubleQuotes % 2 !== 0 || backticks % 2 !== 0) {
    // Remove last incomplete line(s) until quotes balance
    let trimmedLines = lines.slice()
    while (trimmedLines.length > 10) {
      const lastLine = trimmedLines[trimmedLines.length - 1].trim()
      trimmedLines.pop()
      const remaining = trimmedLines.join('\n')
      const sq = (remaining.match(/'/g) || []).length
      const dq = (remaining.match(/"/g) || []).length
      const bt = (remaining.match(/`/g) || []).length
      if (sq % 2 === 0 && dq % 2 === 0 && bt % 2 === 0) {
        fixedCode = remaining
        fixes.push('Removed truncated lines with unterminated strings')
        break
      }
    }
  }

  // Fix TRUNCATION: If code is truncated mid-expression, find the last complete statement and close from there
  // This handles cases where the LLM output was cut at 512 tokens
  //
  // Counted on a string/comment-MASKED copy (builder#2193): a brace/paren
  // character inside string content — e.g. a model-generated metadata
  // `description` that was itself truncated mid-parenthetical, leaving a
  // dangling unmatched `(` in display text, not code — is not a real
  // code-structure imbalance. Counting the raw text misreads that as
  // "truncated mid-expression" and enters the repair branch below, which
  // then chops real trailing lines off an otherwise 100%-valid file and
  // splices in synthetic closing brackets, actively corrupting it (confirmed
  // live: /app/layout.tsx on two sampled companies, both carrying a
  // truncated-description string ending in an unmatched `(`).
  const maskedForBalance = maskStringsAndBlockCommentsOnly(fixedCode)
  const openBraces = (maskedForBalance.match(/\{/g) || []).length
  const closeBraces = (maskedForBalance.match(/\}/g) || []).length
  const openParens = (maskedForBalance.match(/\(/g) || []).length
  const closeParens = (maskedForBalance.match(/\)/g) || []).length
  const unclosedBraces = openBraces - closeBraces
  const unclosedParens = openParens - closeParens

  if (unclosedBraces > 0 || unclosedParens > 0) {
    // Find the last line that looks like a complete statement
    const lines = fixedCode.split('\n')
    let lastGoodLine = lines.length - 1

    // Walk backwards to find last complete-ish line
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (line.endsWith(',') || line.endsWith('{') || line.endsWith('(') ||
          line.endsWith(':') || line === '' || line.startsWith('//')) {
        continue
      }
      if (line.endsWith('}') || line.endsWith(';') || line.endsWith(')') ||
          line.endsWith('>') || line.endsWith('/>') || line.endsWith('],')) {
        lastGoodLine = i
        break
      }
    }

    // Truncate to last good line and close brackets
    fixedCode = lines.slice(0, lastGoodLine + 1).join('\n')

    // Recount after truncation — same masked-text rule as above.
    const maskedAfterTruncate = maskStringsAndBlockCommentsOnly(fixedCode)
    const ob = (maskedAfterTruncate.match(/\{/g) || []).length
    const cb = (maskedAfterTruncate.match(/\}/g) || []).length
    const op = (maskedAfterTruncate.match(/\(/g) || []).length
    const cp = (maskedAfterTruncate.match(/\)/g) || []).length

    let suffix = ''
    // Close JSX return: need );\n} pattern
    for (let i = 0; i < op - cp; i++) suffix += ')'
    if (suffix) suffix += ';\n'
    // Close unclosed `{` blocks from innermost to outermost. A bare `}` closes
    // most blocks fine, but a `try { ... }` needs a `catch`/`finally` clause —
    // closing it with a bare `}` is its own SyntaxError ("Missing catch or
    // finally clause") even though the brace *count* ends up balanced.
    const unclosedKinds = findUnclosedBraceKinds(fixedCode)
    for (let i = 0; i < ob - cb; i++) {
      const kind = unclosedKinds[unclosedKinds.length - 1 - i]
      suffix += kind === 'try' ? '} catch (e) { /* auto-closed from truncation */ }\n' : '}\n'
    }

    if (suffix) {
      fixedCode += '\n' + suffix
      fixes.push(`Closed ${(ob-cb) + (op-cp)} unclosed brackets from truncation (truncated at line ${lastGoodLine + 1} of ${lines.length})`)
    }
  }

  // Fix ARROW FUNCTION: Remove stray semicolons after => that break arrow functions
  // Model sometimes generates: .filter(item =>; or .map(x =>;
  const beforeArrowFix = fixedCode
  fixedCode = fixedCode.replace(/=>\s*;/g, '=>')
  if (fixedCode !== beforeArrowFix) {
    fixes.push('Removed stray semicolons after arrow function (=>)')
  }


  // Fix TERNARY: Remove stray semicolons before ? in ternary expressions
  // Model sometimes generates: const x = condition ; ? 'yes' : 'no'
  fixedCode = fixedCode.replace(/\s*;\s*\?\s/g, ' ? ')

  // Fix TERNARY (stray semicolon splitting a ?: expression): the model emits a
  // `;` between the condition/true-branch and the following `?` or `:`, which
  // Babel's errorRecovery parse accepts but Sandpack rejects with
  // "Unexpected token, expected ':'". Drop a `;` that directly precedes a line
  // whose first non-space char is `?` or `:` (a dangling ternary continuation).
  const beforeTernBranchFix = fixedCode
  fixedCode = fixedCode.replace(/;\s*(\n\s*[?:]\s)/g, '$1')
  if (fixedCode !== beforeTernBranchFix) {
    fixes.push('Removed stray semicolon splitting a ternary expression')
  }

  // Fix METHOD-CHAIN SPLIT: a stray `;` directly before a line that begins with
  // `.` breaks a multi-line method chain, e.g.
  //   const filtered = items;
  //     .filter(...).map(...)
  // Babel's errorRecovery accepts it but Sandpack rejects with "Unexpected
  // token", which drops the whole app to the validation-fallback screen. Drop a
  // `;` that immediately precedes a continuation line starting with a member
  // access. (builder: multi-line-chain corruption — the #1 cause of complex-app
  // fallbacks: filter/map/reduce chains are everywhere.)
  const beforeChainFix = fixedCode
  fixedCode = fixedCode.replace(/;[ \t]*(\r?\n\s*\.)/g, '$1')
  if (fixedCode !== beforeChainFix) {
    fixes.push('Removed stray semicolon splitting a method chain')
  }

  // Fix CONTINUATION DUPLICATION: Remove duplicate jsx markers from continuation stitching
  // e.g. ```jsx appearing mid-code from continuation
  fixedCode = fixedCode.replace(/```jsx?\s*\n/g, (match, offset) => {
    if (offset === 0) return match // Keep first one
    fixes.push('Removed duplicate jsx marker from continuation')
    return ''
  })
  fixedCode = fixedCode.replace(/\n```\s*\n```jsx?\s*\n/g, '\n')

  // Fix 0: CRITICAL - Add missing parentheses to function declarations
  // Claude sometimes generates: function LandingPage { or function LandingPage{ instead of function LandingPage() {
  // Use a simple, direct global replace that handles all whitespace variations
  const beforeFix = fixedCode
  const matches = [...fixedCode.matchAll(/function\s+([A-Z][a-zA-Z0-9]*)\s*\{/g)]

  fixedCode = fixedCode.replace(
    /function\s+([A-Z][a-zA-Z0-9]*)\s*\{/g,
    'function $1() {'
  )

  if (fixedCode !== beforeFix && matches.length > 0) {
    const funcNames = matches.map(m => m[1])
    fixes.push(`Added missing parentheses to function ${funcNames.join(', ')}()`)
  }

  // Fix 0.5: CRITICAL - Remove semicolons after opening braces/brackets
  // Claude sometimes generates: const data = [{; or useState({; which breaks syntax
  const beforeSemicolonFix = fixedCode
  fixedCode = fixedCode.replace(/([{\[])\s*;/g, '$1')

  if (fixedCode !== beforeSemicolonFix) {
    fixes.push('Removed semicolons after opening braces/brackets')
  }

  // Fix 1: DISABLED — was breaking Tailwind classes like text-5xl, h-14, w-12 by
  // converting them to text-_5xl, h-_14, w-_12. The regex matched numbers inside
  // CSS class strings which are valid in that context. Only actual JS identifiers
  // starting with digits (like "1px" as a variable name) would be invalid, but
  // Claude's generated code rarely has this issue, and the fix caused more harm
  // than good by destroying all Tailwind numeric classes.

  // Window exposure DISABLED — Sandpack uses ESM exports, not window globals
  // The old Babel iframe path needed window.X = X, but Sandpack doesn't

  // Fix 3: Remove trailing commas in function calls (not in objects/arrays)
  fixedCode = fixedCode.replace(/,(\s*\))/g, '$1')

  // Fix 4: Fix common JSX issues - self-closing tags
  fixedCode = fixedCode.replace(/<(\w+)([^>]*[^/])>\s*<\/\1>/g, '<$1$2 />')

  // Fix 5: Remove empty function calls like () or ""()
  // These cause "" is not a function errors at runtime
  // BUT DON'T remove () from function declarations!
  fixedCode = fixedCode.replace(/['""]?\s*\(\s*\)(?!\s*=>)/g, (match, offset) => {
    const before = fixedCode.substring(Math.max(0, offset - 20), offset)

    // Keep if it's an arrow function definition
    if (before.match(/\w+\s*=\s*$/)) {
      return match
    }

    // Keep if it's a function declaration (function Name() {)
    if (before.match(/function\s+\w+$/)) {
      return match
    }

    // Keep if it's after an identifier (like functionName())
    if (before.match(/\w$/)) {
      return match
    }

    // Only remove if it's a standalone empty call
    fixes.push('Removed empty function call that would cause runtime error')
    return ''
  })

  // Fix 6: Remove template literals that evaluate to empty strings in call position
  fixedCode = fixedCode.replace(/`\s*`\s*\(/g, () => {
    fixes.push('Removed empty template literal call')
    return ''
  })

  // Fix 7: Convert multi-line template literals in JSX attributes to single line
  // This is CRITICAL - prevents Babel from failing on line breaks in className={`...`}
  const classNameRegex = /(className|style)=\{`([^`]*)`\}/g
  fixedCode = fixedCode.replace(
    classNameRegex,
    (_match, attr, content) => {
      // Replace newlines and multiple spaces with single space
      const singleLine = content.replace(/\s+/g, ' ').trim()
      if (content.includes('\n')) {
        fixes.push(`Converted multi-line ${attr} template literal to single line to prevent Babel errors`)
      }
      return `${attr}={\`${singleLine}\`}`
    }
  )

  // Fix 9: Ensure all statements end with semicolon or newline (helps Babel parser)
  // Add semicolons after const/let/var declarations if missing.
  // BUT DON'T add a semicolon when the declaration's value CONTINUES on the next
  // line — a multi-line method chain (`const x = items\n  .filter(...)`) or an
  // unbalanced/open expression (`const m = arr.filter(node =>` … on the next
  // line). Appending `;` there splits the expression and produces "Unexpected
  // token" — which then fails validation and drops the whole app to the
  // fallback screen. (builder: multi-line-chain corruption.)
  {
    const declRe = /^(\s*(?:const|let|var)\s+[^=]+=\s*[^;\n{[\]]+)$/
    // Tokens that, at the START of the following line, mean the expression is
    // still going: member access, ternary/label, closers, binary operators,
    // template/comma continuation, or an opening paren (call continuation).
    const continuationRe = /^\s*[.?:)\]}&|+\-*/=,`(]/
    const dfLines = fixedCode.split('\n')
    for (let i = 0; i < dfLines.length; i++) {
      const m = dfLines[i].match(declRe)
      if (!m) continue
      // Balance check: if this line has more opens than closes, the expression
      // spills onto later lines — never terminate it here.
      const opens = (dfLines[i].match(/[([{]/g) || []).length
      const closes = (dfLines[i].match(/[)\]}]/g) || []).length
      if (opens > closes) continue
      // Trailing binary/arrow operator also means "to be continued".
      if (/(=>|[+\-*/%&|<>=?:.,])\s*$/.test(dfLines[i])) continue
      // Peek at the next non-blank line; if it continues the expression, skip.
      let j = i + 1
      while (j < dfLines.length && dfLines[j].trim() === '') j++
      if (j < dfLines.length && continuationRe.test(dfLines[j])) continue
      dfLines[i] = m[1] + ';'
    }
    fixedCode = dfLines.join('\n')
  }

  // Fix 11: DUPLICATE IMPORTS — the model sometimes imports the same identifier
  // twice (e.g. `import { Card } from './ui/card'` plus `Card,` inside another
  // destructured import), which Babel's error-recovery parser silently accepts
  // but Sandpack/browser rejects with "Identifier 'X' has already been declared".
  // De-dupe named import specifiers, keeping the first occurrence of each name.
  {
    // Collapse multi-line named imports onto a single line first so the
    // per-line de-dupe below can see the whole specifier list. The model
    // frequently emits `import {\n  Card,\n  ...\n} from '...'`.
    // Only collapse the specifier block itself — the pre-part must not contain
    // `from` or a newline-crossing `import`, otherwise a preceding
    // semicolon-less import (e.g. `import React from 'react'`) gets swallowed
    // onto the same line (builder#64).
    fixedCode = fixedCode.replace(
      /import\s+((?:[A-Za-z_$][\w$]*\s*,\s*)?)\{([^}]*)\}(\s*)from(\s*)(['"][^'"]+['"])/g,
      (_m: string, pre: string, specs: string, _s1: string, _s2: string, source: string) => {
        const flatSpecs = specs.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim().replace(/,\s*$/, '')
        const flatPre = pre.replace(/\s+/g, ' ').trim()
        return `import ${flatPre ? flatPre + ' ' : ''}{ ${flatSpecs} } from ${source}`
      },
    )

    let seenImportNames = new Set<string>()
    // The leading `type\s+` of a type-only import (`import type { X } from
    // 'y'`) must be captured and consumed on its own -- it is NOT a default
    // import binding. Without the dedicated group below, the old regex let
    // `type` satisfy the default-name group (the comma after it is
    // optional), so every single type-only import got unconditionally
    // rebuilt a few lines down as `import type, { X } from 'y'` -- the
    // exact malformed syntax reported live in #1099 item 6, on every file
    // that used this completely ordinary TS import form, dupes or not.
    const importLineRegex = /^\s*import\s+(type\s+)?(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s*(?:from\s+)?['"][^'"]+['"];?\s*$/
    const outLines: string[] = []
    let removedDupNames: string[] = []
    // Mask comments/strings before matching (#1912-class — same bug family as
    // #1910/#1885): without this, a decoy `import { X } from '...'` sitting
    // inside a `/* ... */` block comment (a disabled draft, an old import kept
    // "for reference") matched importLineRegex just as well as real code, so
    // the REAL import for the same name got dropped as the "duplicate" —
    // leaving every usage of X with no binding at all.
    const rawLines = fixedCode.split('\n')
    const maskedLines = maskCommentsPreservingLines(fixedCode).split('\n')
    for (let li = 0; li < rawLines.length; li++) {
      const rawLine = rawLines[li]
      // Reset per-file: multi-file output (// --- FILE: x --- markers) legitimately
      // repeats the same imports in each file — only de-dupe within one file.
      // Checked against the ORIGINAL line: the marker itself is a `//` comment,
      // so masking it would blank it out and this reset would never fire again.
      if (FILE_MARKER.test(rawLine.trim())) { seenImportNames = new Set(); outLines.push(rawLine); continue }
      const m = maskedLines[li].match(importLineRegex)
      if (!m) { outLines.push(rawLine); continue }
      const isTypeOnly = !!m[1]
      const defaultName = m[2]
      const named = m[3]
      // Track/strip a duplicate default import
      let keepDefault = true
      if (defaultName) {
        if (seenImportNames.has(defaultName)) { keepDefault = false; removedDupNames.push(defaultName) }
        else seenImportNames.add(defaultName)
      }
      if (named !== undefined) {
        const specs = named.split(',').map(s => s.trim()).filter(Boolean)
        const keptSpecs: string[] = []
        for (const spec of specs) {
          // handle `X as Y` — the bound name is Y (or X if no alias)
          const bound = spec.split(/\s+as\s+/i).pop()!.trim()
          if (seenImportNames.has(bound)) { removedDupNames.push(bound); continue }
          seenImportNames.add(bound)
          keptSpecs.push(spec)
        }
        // Rebuild the import line without the duplicate specifiers
        if (keptSpecs.length === 0 && (!defaultName || !keepDefault)) {
          // entire import became redundant — drop the line
          continue
        }
        const fromMatch = rawLine.match(/from\s+(['"][^'"]+['"])/)
        const source = fromMatch ? fromMatch[1] : (rawLine.match(/(['"][^'"]+['"])\s*;?\s*$/)?.[1] || "''")
        const parts: string[] = []
        if (defaultName && keepDefault) parts.push(defaultName)
        if (keptSpecs.length > 0) parts.push(`{ ${keptSpecs.join(', ')} }`)
        outLines.push(`import ${isTypeOnly ? 'type ' : ''}${parts.join(', ')} from ${source};`)
      } else {
        // default-only (or side-effect) import
        if (defaultName && !keepDefault) continue
        outLines.push(rawLine)
      }
    }
    if (removedDupNames.length > 0) {
      fixedCode = outLines.join('\n')
      fixes.push(`Removed duplicate import(s): ${[...new Set(removedDupNames)].join(', ')}`)
    }
  }

  // Fix LOCAL DECL SHADOWS IMPORT: the model sometimes both imports a name and
  // re-defines it locally (e.g. `import { Button }` plus `function Button(){}`).
  // Strict @babel/parser accepts it, but Sandpack's scope analysis rejects it
  // with `Duplicate declaration "Button"`. The local definition is the real
  // component, so drop the conflicting named import specifier (builder#64).
  {
    // #2220-root-cause: multi-file output (`// --- FILE: x ---` markers, the
    // same convention Fix 11 above already respects) legitimately has file A
    // `export const Icon = ...` and file B `import { Icon } from './A'` —
    // that is a normal cross-file import, NOT a same-file shadow. Scanning
    // `fixedCode` as one undivided blob (the original form of this fix) put
    // every file's top-level declarations into one global `localDecls` set,
    // so file B's perfectly legitimate import of file A's real export read
    // as "shadowed by a local declaration" and got silently stripped —
    // confirmed live for `revela` (XIcon/MenuIcon from './Icons') and
    // `younova` (TaskList from './components/TaskList'), both re-flagged as
    // "Element type is invalid" by validateJavaScriptCode's downstream
    // findUnresolvedComponents() check purely because of this strip, not
    // because either company's real code was ever broken. Scope the
    // declaration scan AND the strip to one file segment at a time — a
    // single-file (no-marker) payload is just one segment, so that path is
    // unchanged.
    const FILE_MARKER_GLOBAL = /^\/\/\s*---\s*FILE:\s*.+?\s*---\s*$/gm
    const markerIndices: number[] = []
    let fmMatch: RegExpExecArray | null
    while ((fmMatch = FILE_MARKER_GLOBAL.exec(fixedCode)) !== null) markerIndices.push(fmMatch.index)
    const boundaries = markerIndices.length === 0 || markerIndices[0] !== 0 ? [0, ...markerIndices] : markerIndices
    const removedShadowed: string[] = []
    const segments = boundaries.map((start, i) => fixedCode.slice(start, boundaries[i + 1] ?? fixedCode.length))

    const fixedSegments = segments.map((segment) => {
      const localDecls = new Set<string>()
      const declRe = /^(?:export\s+(?:default\s+)?)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)/gm
      // Scan a comment/string-masked view (see maskCommentsAndStringsForShadowScan's
      // own doc comment) — a declaration-shaped line inside a disabled comment or a
      // template-literal demo snippet must never register as a real local
      // declaration here, or the import rewrite below strips the file's only real
      // binding for that name as "shadowed".
      const maskedForShadowScan = maskCommentsAndStringsForShadowScan(segment)
      let dm: RegExpExecArray | null
      while ((dm = declRe.exec(maskedForShadowScan)) !== null) localDecls.add(dm[1])

      if (localDecls.size === 0) return segment

      return segment.replace(
        // Same `type\s+` pitfall as Fix 11 above (#1099 item 6): it must be
        // its own capture group, consumed before the optional default-name
        // group, or `import type { X } from 'y'` gets `type` mistaken for a
        // default binding and rebuilt as the invalid `import type, { X }...`.
        /^(\s*import\s+)(type\s+)?(?:([A-Za-z_$][\w$]*)\s*,?\s*)?\{([^}]*)\}(\s*from\s*['"][^'"]+['"];?)\s*$/gm,
        (full, pre: string, typeKeyword: string | undefined, def: string | undefined, specs: string, tail: string) => {
          const kept = specs.split(',').map(s => s.trim()).filter(Boolean).filter(spec => {
            const bound = spec.split(/\s+as\s+/i).pop()!.trim()
            if (localDecls.has(bound)) { removedShadowed.push(bound); return false }
            return true
          })
          const defShadowed = def && localDecls.has(def)
          if (defShadowed) removedShadowed.push(def!)
          const keepDef = def && !defShadowed
          if (kept.length === 0 && !keepDef) return '' // whole import removed
          const parts: string[] = []
          if (keepDef) parts.push(def!)
          if (kept.length > 0) parts.push(`{ ${kept.join(', ')} }`)
          return `${pre}${typeKeyword || ''}${parts.join(', ')}${tail}`
        },
      )
    })

    if (removedShadowed.length > 0) {
      fixedCode = fixedSegments.join('')
      fixes.push(`Removed import(s) shadowed by local declaration: ${[...new Set(removedShadowed)].join(', ')}`)
    }
  }

  // Fix 10: AX Standard — Enforce single h1 per page
  // Convert all <h1> after the first one to <h2> (and </h1> to </h2>)
  // Masked against comments AND string/template-literal content (#2310):
  // an unmasked scan counts a `<h1>` mentioned inside a `//`/`/* */` comment
  // (e.g. a leftover draft or JSDoc example) — or inside a quoted string /
  // template literal, e.g. a docs/blog/SEO-tool company's generated page
  // literally displaying `"<h1>Example</h1>"` as instructional text — as a
  // real heading. Either shape can demote the page's only real <h1> to
  // <h2>, or — when the mentioned snippet has an opening tag with no
  // matching closing tag in the same masked region — desync the
  // independent open/close counters below and emit mismatched
  // `<h2>...</h1>` JSX, a guaranteed Babel/Sandpack parse error.
  // maskCommentsForUnresolvedScan alone only blanked comments, missing the
  // string/template case; maskCommentsAndStringsForShadowScan (already used
  // elsewhere in this file for exactly this reason) blanks both.
  const maskedForH1 = maskCommentsAndStringsForShadowScan(fixedCode)
  let h1Count = 0
  fixedCode = fixedCode.replace(/<h1(\s|>)/g, (match, _p1, offset: number) => {
    if (maskedForH1.slice(offset, offset + match.length).trim() === '') return match
    h1Count++
    if (h1Count > 1) {
      fixes.push('Converted extra <h1> to <h2> (AX-5: single h1 rule)')
      return '<h2' + match.slice(3)
    }
    return match
  })
  if (h1Count > 1) {
    // Also fix closing tags — convert extra </h1> to </h2>
    let closeCount = 0
    fixedCode = fixedCode.replace(/<\/h1>/g, (match, offset: number) => {
      if (maskedForH1.slice(offset, offset + match.length).trim() === '') return match
      closeCount++
      return closeCount > 1 ? '</h2>' : '</h1>'
    })
  }

  // Fix OPEN-PAREN SEMICOLON (run LAST so nothing re-inserts it): the model
  // emits a stray `;` immediately after an opening `(` with the real content on
  // the following line(s) — e.g. `=> (;`, `return (;`, `useState(;`,
  // `.reduce(;`. Babel errorRecovery throws → Sandpack "Unexpected token"
  // (builder#64). We only match `(` + optional inline spaces + `;` + a NEWLINE,
  // which a `for(;;)` / `for(;` loop never produces (its `;` is followed by the
  // loop condition on the same line, not a newline), so loops stay intact.
  const beforeOpenParenSemi = fixedCode
  fixedCode = fixedCode.replace(/\(([ \t]*);([ \t]*\r?\n)/g, '($1$2')
  if (fixedCode !== beforeOpenParenSemi) {
    fixes.push('Removed stray semicolon after open paren ((;)')
  }

  // Runs `pattern` against a comment-masked view of `code` (so a `//`/`/* */`
  // comment that merely MENTIONS a matching shape can never trigger a match)
  // and splices `replacer`'s output into the corresponding offsets of the
  // real, unmasked `code` — never running `pattern` directly against raw
  // text. `maskCommentsForUnresolvedScan` is offset-preserving (comments are
  // blanked to same-length spaces, everything else copied verbatim), so a
  // match found in the masked view always has identical text at the same
  // offset in `code`, and splicing is safe. See #1926 (same bug class as
  // #1872-#1923): without this, UNGUARDED PROPERTY ACCESS / NATIVE BLOCKING
  // DIALOGS below used to rewrite comment text that only mentions their
  // target call shape.
  const replaceOutsideComments = (
    code: string,
    pattern: RegExp,
    replacer: (...args: any[]) => string,
  ): string => {
    const masked = maskCommentsForUnresolvedScan(code)
    let out = ''
    let lastIndex = 0
    for (const m of masked.matchAll(pattern)) {
      const start = m.index as number
      out += code.slice(lastIndex, start) + replacer(...m, start, masked)
      lastIndex = start + m[0].length
    }
    out += code.slice(lastIndex)
    return out
  }

  // Fix UNGUARDED PROPERTY ACCESS: the #1 runtime crash class in generated apps
  // is calling a string/number method on a possibly-undefined field — e.g.
  // `row.name.toLowerCase()` where a row loaded from /api/db is missing `name`,
  // throwing "Cannot read properties of undefined (reading 'toLowerCase')" and
  // killing the whole list. Guard the common string/number coercions so a single
  // bad row can't crash the render. Only rewrites the specific unsafe shape
  // `<ident>.<prop>.<method>(` — optional-chained (`?.`) and already-guarded
  // (`|| ''`) accesses are left untouched. Scanned outside comments only (#1926):
  // a comment merely mentioning this call shape must not have its text rewritten.
  const beforeGuards = fixedCode
  // String methods → default to '' :  a.b.toLowerCase()  ->  (a.b || '').toLowerCase()
  fixedCode = replaceOutsideComments(
    fixedCode,
    /(?<![.\w?])([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\.(toLowerCase|toUpperCase|trim|includes|startsWith|endsWith|split|charAt|slice|replace|match|padStart|padEnd)\(/g,
    (m, obj, prop, method) => `(${obj}.${prop} || '').${method}(`,
  )
  // Number methods → default to 0 :  a.b.toFixed(2)  ->  (a.b || 0).toFixed(2)
  fixedCode = replaceOutsideComments(
    fixedCode,
    /(?<![.\w?])([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\.(toFixed|toLocaleString|toPrecision)\(/g,
    (m, obj, prop, method) => `(${obj}.${prop} || 0).${method}(`,
  )
  if (fixedCode !== beforeGuards) {
    fixes.push('Guarded unsafe property access (|| default) to prevent undefined-method crashes')
  }

  // Applies `pattern` to the Tailwind class VALUE inside a literal
  // `className="..."` / `className={`...`}` attribute only, never to the
  // surrounding file text. Each of the four MOBILE-* fixes below used to run
  // its own replace() against the raw, whole-file `fixedCode` directly — so a
  // comment or rendered text/copy that merely MENTIONS a matching utility
  // (e.g. a CSS-tutorial app's own on-page copy: "use grid-cols-4 for a
  // dashboard", "our sidebar uses min-w-[400px]") got silently rewritten into
  // nonsense visible/comment text, even though it was never a real className
  // at all. The MOBILE FLEX ROW fix already scoped itself this way; the other
  // three did not. Scoping only NARROWS what already matched inside a real
  // className value, so it changes nothing about the intended mobile-fix
  // behavior — see #1904/#1897 for the same bug class elsewhere.
  const replaceInClassNameAttr = (
    code: string,
    pattern: RegExp,
    replacer: (...args: any[]) => string,
  ): string =>
    code.replace(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g, (full, dq, tpl) => {
      const cls = dq !== undefined ? dq : tpl
      if (cls === undefined) return full
      const newCls = cls.replace(pattern, replacer)
      if (newCls === cls) return full
      return dq !== undefined ? `className="${newCls}"` : `className={\`${newCls}\`}`
    })

  // Fix MOBILE OVERFLOW: fixed pixel widths larger than a phone viewport are the
  // #1 UX defect — they force horizontal scroll on mobile (builder#196). Rewrite
  // Tailwind arbitrary fixed widths `w-[NNNpx]` where NNN > 375 into a responsive
  // `w-full max-w-[NNNpx]` (full width on mobile, capped on desktop). This is
  // safe: it never makes a layout wider, only lets it shrink on small screens.
  // Skip min-w-/max-w- (already constraints) and values <= 375 (fit on mobile).
  const beforeWidthFix = fixedCode
  fixedCode = replaceInClassNameAttr(
    fixedCode,
    /(?<![-\w])w-\[(\d+)px\]/g,
    (m, px) => (parseInt(px, 10) > 375 ? `w-full max-w-[${px}px]` : m),
  )
  if (fixedCode !== beforeWidthFix) {
    fixes.push('Made fixed pixel widths responsive (w-full max-w-*) to prevent mobile overflow')
  }

  // Fix MOBILE GRID: a fixed multi-column grid (`grid-cols-N`, N >= 2) with NO
  // responsive breakpoint prefix forces N columns even on a 375px phone,
  // overflowing (builder#196). Rewrite the bare `grid-cols-N` to
  // `grid-cols-1 md:grid-cols-N` (single column on mobile, N from md up).
  // Conservative: the negative lookbehind `(?<![-:\w])` skips any breakpoint- or
  // hyphen-prefixed variant (`sm:grid-cols-3`, `md:grid-cols-3`, `lg:grid-cols-3`).
  const beforeGridFix = fixedCode
  fixedCode = replaceInClassNameAttr(fixedCode, /(?<![-:\w])grid-cols-(\d+)\b/g, (m, n) => {
    const cols = parseInt(n, 10)
    if (cols < 2) return m
    return `grid-cols-1 md:grid-cols-${cols}`
  })
  if (fixedCode !== beforeGridFix) {
    fixes.push('Added mobile grid base (grid-cols-1 md:grid-cols-N) to prevent mobile overflow')
  }

  // Fix MOBILE FLEX ROW: an explicit horizontal `flex-row` with NO breakpoint
  // prefix keeps children side-by-side on a phone, overflowing when there are more
  // than a couple. Rewrite the bare `flex-row` to `flex-col md:flex-row` (stacked
  // on mobile, row from md up). Conservative: the negative lookbehind skips
  // breakpoint-prefixed variants (`md:flex-row`), and we only apply this per class
  // string that does NOT already contain `flex-col` anywhere (already handling its
  // own mobile stacking).
  const beforeFlexFix = fixedCode
  fixedCode = replaceInClassNameAttr(fixedCode, /(?<![-:\w])flex-row\b/g, (m, _offset, cls: string) => {
    // Skip if a flex-col is already present anywhere in this class string
    // (author handles mobile stacking). No capture groups on this pattern, so
    // String.replace()'s callback args are (match, offset, wholeString) —
    // `cls` here is that third arg, the full className value being scanned.
    if (/(?:^|[\s:])flex-col\b/.test(cls)) return m
    return 'flex-col md:flex-row'
  })
  if (fixedCode !== beforeFlexFix) {
    fixes.push('Stacked bare flex rows on mobile (flex-col md:flex-row) to prevent mobile overflow')
  }

  // Fix MOBILE MIN-WIDTH: a `min-w-[NNNpx]` hard floor larger than a phone
  // viewport forces horizontal scroll no matter what its container does. Rewrite
  // `min-w-[NNNpx]` (NNN > 375) to `min-w-0 md:min-w-[NNNpx]` — drop the floor on
  // mobile, restore it from md up. Values <= 375 fit on a phone and are left
  // alone. The negative lookbehind `(?<![-:\w])` avoids matching `max-w-`/`w-` and
  // the `md:min-w-[...]` variant, mirroring the width fix above.
  const beforeMinWidthFix = fixedCode
  fixedCode = replaceInClassNameAttr(fixedCode, /(?<![-:\w])min-w-\[(\d+)px\]/g, (m, px) =>
    parseInt(px, 10) > 375 ? `min-w-0 md:min-w-[${px}px]` : m,
  )
  if (fixedCode !== beforeMinWidthFix) {
    fixes.push('Dropped oversized min-width on mobile (min-w-0 md:min-w-*) to prevent mobile overflow')
  }

  // Fix MOBILE TABLE OVERFLOW: a multi-column <table> (even `w-full`) is wider
  // than a 375px phone whenever its columns + padding don't fit, pushing the
  // WHOLE PAGE wide (horizontal scroll). The standard fix is to wrap the table in
  // an `overflow-x-auto` container so it scrolls WITHIN its box instead. Wrap any
  // bare `<table ...>` that is NOT already immediately preceded by an element
  // whose className contains `overflow-x`/`overflow-auto`. Conservative: only
  // wraps `<table` opening tags, matches the corresponding `</table>` for that
  // opener via a simple non-nested assumption (generated tables aren't nested),
  // and skips ones already inside an overflow wrapper. (builder#196)
  //
  // #1923: this used to regex-scan the raw, unmasked `fixedCode` — a `<table>`
  // merely MENTIONED in a comment (or, worse, a comment whose own `<table>`
  // mention has no matching `</table>` before a real, unrelated `<table>...
  // </table>` later in the file) got treated as real JSX. In the worst case the
  // non-greedy `[\s\S]*?` then spans from inside the comment, across its
  // closing delimiter and any real code in between, to that real `</table>`,
  // and the wrap corrupts all of it — broken JSX, not just a corrupted comment.
  // Mask comments first (this file's existing maskCommentsForUnresolvedScan(),
  // already reused by #1904/#1918/#1922's sibling fixes in this same function)
  // and skip any match whose opening `<table` tag falls inside a masked
  // (blanked) region.
  const beforeTableFix = fixedCode
  const maskedForTableFix = maskCommentsForUnresolvedScan(fixedCode)
  fixedCode = fixedCode.replace(
    /(<table\b[^>]*>)([\s\S]*?<\/table>)/g,
    (full, open, rest, offset, str) => {
      // Skip if the opening <table> tag itself is inside a comment (masked
      // region reads as blank space there, so it no longer contains "<table").
      if (!maskedForTableFix.slice(offset, offset + open.length).includes('<table')) return full
      // Skip if the ~80 chars before this <table> already set up horizontal scroll.
      const before = str.slice(Math.max(0, offset - 90), offset)
      if (/overflow-x|overflow-auto|overflow-scroll/.test(before)) return full
      return `<div className="overflow-x-auto">${open}${rest}</div>`
    },
  )
  if (fixedCode !== beforeTableFix) {
    fixes.push('Wrapped table(s) in overflow-x-auto to prevent mobile page overflow')
  }

  // NOTE: inline `style={{ width: NNN }}` fixed widths are intentionally NOT
  // auto-fixed — inline-style shapes are too varied to rewrite safely with regex
  // (percentages, calc(), computed values, non-px units) and a wrong rewrite would
  // corrupt a valid app. Left for the LLM prompt / manual review instead.

  // RESPONSIVE FLOOR (builder#188): simpler prompts ("build a counter app") often
  // come back with ZERO breakpoint classes — a fixed layout identical at 375px and
  // 1440px. The prompt asks for mobile-first but the model applies it
  // inconsistently. Guarantee a baseline deterministically: if the app has real
  // layout structure (a grid or a horizontal flex) yet uses NO sm:/md:/lg:
  // breakpoint anywhere, rewrite the highest-leverage layout classes to be
  // mobile-first. Skipped entirely for apps that already use any breakpoint (they
  // opted into their own responsive design — never second-guess that).
  //
  // #1904: both this check and `hadStructure` below used to scan the raw,
  // unmasked `fixedCode` — a comment merely MENTIONING a breakpoint prefix
  // (e.g. "// use sm: or md: prefixes if needed") made `hasBreakpoints` true
  // and silently skipped the whole floor-fix for an app with zero real
  // responsive classes, exactly the regression #188 exists to prevent. Mask
  // comments first (real breakpoint usage legitimately lives inside
  // className STRING literals, so only comments — not strings — are
  // blanked, reusing this file's existing findUnresolvedComponents() helper
  // rather than adding a new masking copy, #1893).
  const maskedForBreakpointCheck = maskCommentsForUnresolvedScan(fixedCode)
  const hasBreakpoints = /(?:^|[\s"'`])(?:sm|md|lg|xl):/.test(maskedForBreakpointCheck)
  if (!hasBreakpoints) {
    let floored = fixedCode
    const flooredFixes: string[] = []

    // 1) Multi-column grids -> single column on mobile, N from md up. Scoped to
    // className attribute values (replaceInClassNameAttr, defined above) — this
    // used to run against the whole raw file, so a comment or on-page copy
    // merely mentioning e.g. "grid-cols-4" was rewritten into nonsense text
    // even though it was never a real className (same bug class as #1904's
    // fix to this block's own entry-gate checks above, just in the body).
    floored = replaceInClassNameAttr(floored, /(?<![-:\w])grid-cols-(\d+)\b/g, (m, n) => {
      const cols = parseInt(n, 10)
      if (cols < 2) return m
      flooredFixes.push('grid')
      return `grid-cols-1 md:grid-cols-${cols}`
    })

    // 2) Bare horizontal flex containers -> stack on mobile, row from md up.
    //    Only class strings that have flex-row (or flex without a direction is left
    //    alone — default row is usually fine for small nav bars).
    floored = floored.replace(/className\s*=\s*(["'`])((?:(?!\1).)*)\1/g, (full, q, cls) => {
      if (/(?<![-:\w])flex-row\b/.test(cls) && !/flex-col\b/.test(cls)) {
        flooredFixes.push('flex')
        return full.replace(/(?<![-:\w])flex-row\b/, 'flex-col md:flex-row')
      }
      return full
    })

    // 3) Oversized fixed heading text (text-4xl/5xl/6xl/7xl with no breakpoint)
    //    -> scale up from a mobile-friendly base. Scoped to className values for
    //    the same reason as step 1 — on-page copy can legitimately say
    //    "text-5xl" (a design-tool/CSS-reference landing page describing its
    //    own utility classes) without that being a real Tailwind class.
    const headScale: Record<string, string> = {
      'text-7xl': 'text-4xl sm:text-5xl lg:text-7xl',
      'text-6xl': 'text-4xl sm:text-5xl lg:text-6xl',
      'text-5xl': 'text-3xl sm:text-4xl lg:text-5xl',
      'text-4xl': 'text-2xl sm:text-3xl lg:text-4xl',
    }
    floored = replaceInClassNameAttr(floored, /(?<![-:\w])text-([4567])xl\b/g, (m) => {
      const repl = headScale[m]
      if (repl) { flooredFixes.push('text'); return repl }
      return m
    })

    // Only accept the rewrite if it actually introduced responsiveness AND the app
    // had enough structure to warrant it (avoid touching trivial single-widget UIs
    // where it makes no difference but adds churn). Uses the same comment-masked
    // text as `hasBreakpoints` above (#1904) — a comment mentioning "grid" or
    // "flex-row" shouldn't count as real layout structure either.
    const hadStructure =
      /grid\b/.test(maskedForBreakpointCheck) ||
      /flex-row\b/.test(maskedForBreakpointCheck) ||
      /(?<![-:\w])text-[4567]xl\b/.test(maskedForBreakpointCheck)
    if (flooredFixes.length > 0 && hadStructure) {
      fixedCode = floored
      fixes.push('Added mobile-first responsive classes (grid/flex/heading breakpoints) to a layout that had none (#188)')
    }
  }

  // Fix /api/db RESPONSE-ENVELOPE UNWRAP (builder#671): /api/db/{table}'s real
  // response is NEVER a bare array — success is `{ data: [...], total, ... }`,
  // an error is `{ error, detail }` — yet the model routinely writes
  // `.then(data => setX(data))`, passing the whole envelope straight into
  // state. The correct pattern (`setX(data.data || [])`) is already in this
  // app's own system prompt (lib/professional-prompt.ts's `.data || []`
  // example) — this is a real, live-confirmed prompt-ADHERENCE gap, not a
  // documentation gap (found live: Ember Box's generated ember-box-product
  // app, both its ember_ratings AND ember_sauces loads had this exact bug,
  // crashing the whole app on load with "TypeError: ratings is not iterable"
  // the moment either table was empty/nonexistent — the NORMAL first-run
  // state for a freshly generated app, not an edge case). Scoped tightly to
  // GET /api/db/{table} (no ?filter=/?search=, which have their own,
  // already-different shapes) and only rewrites a bare `setter(ident)` call
  // that never already accesses `ident.data` anywhere in the same statement.
  {
    const dbFetchThenSetter =
      /fetch\(\s*(['"`])\/api\/db\/[^'"`?]+\1\s*\)\s*\.then\(\s*(\w+)\s*=>\s*\2\.json\(\)\s*\)\s*\.then\(\s*(\w+)\s*=>\s*(\w+)\(\s*\3\s*\)\s*\)/g
    fixedCode = fixedCode.replace(dbFetchThenSetter, (full, _q, _respIdent, dataIdent, setterName) => {
      // Already unwrapped somewhere in this exact statement? Leave it alone.
      if (new RegExp(`${dataIdent}\\s*\\.\\s*data\\b`).test(full)) return full
      fixes.push(`Unwrapped /api/db response envelope before ${setterName}() — the route never returns a bare array (#671)`)
      return full.replace(
        new RegExp(`${setterName}\\(\\s*${dataIdent}\\s*\\)`),
        `${setterName}(Array.isArray(${dataIdent}?.data) ? ${dataIdent}.data : [])`,
      )
    })
  }

  // Fix NATIVE BLOCKING DIALOGS (#1559/#1565 real bug, ported from the Sandpack
  // pipeline's fixNativeDialogCalls in lib/sandpack/build-files.ts — this is the
  // SINGLE-FILE preview's equivalent of that fix): a generated handler's native,
  // synchronous alert()/confirm()/prompt() call blocks the ENTIRE page's main
  // thread until a human manually dismisses it. Confirmed live on `flipsight`'s
  // single-file preview specifically (app/api/preview/[id]/route.ts, NOT
  // Sandpack) — #1565 only patched buildSandpackFiles(), leaving this call path
  // uncovered; the exact same company still hangs here. A server-side query
  // found 82 generations using alert() somewhere in their code, so this is a
  // recurring content-generation pattern. Rewrites each call in-place to a
  // same-signature, non-blocking shim (confirm() returns true — the least-
  // surprising default for a founder clicking through their own happy path;
  // prompt() returns its default-value argument or ''). The negative lookbehind
  // keeps this from rewriting an unrelated method call sharing one of these
  // names (e.g. toast.alert(...)).
  {
    const dialogCallRe = /(?<![.\w$])(?:window\.)?(alert|confirm|prompt)\s*\(/
    const globalDialogCallRe = /(?<![.\w$])(?:window\.)?(alert|confirm|prompt)\s*\(/g
    // Scanned outside comments only (#1921/#1926): a comment merely mentioning
    // alert(/confirm(/prompt( must not trigger the shim injection or have
    // its own text rewritten to the internal __previewSafe* shim name.
    // Reuses replaceOutsideComments (see its own doc comment above), which is
    // offset-preserving against this file's existing maskCommentsForUnresolvedScan,
    // so the splice below still lands at the correct offsets in the real code.
    if (dialogCallRe.test(maskCommentsForUnresolvedScan(fixedCode))) {
      const SHIM = [
        "function __previewSafeAlert(message) { if (typeof console !== 'undefined') console.info('[preview alert]', message) }",
        "function __previewSafeConfirm(message) { if (typeof console !== 'undefined') console.info('[preview confirm]', message); return true }",
        "function __previewSafePrompt(message, defaultValue) { if (typeof console !== 'undefined') console.info('[preview prompt]', message); return defaultValue !== undefined ? defaultValue : '' }",
      ].join('\n')
      fixedCode = replaceOutsideComments(fixedCode, globalDialogCallRe, (_match: string, fn: string) => {
        const capitalized = fn.charAt(0).toUpperCase() + fn.slice(1)
        return `__previewSafe${capitalized}(`
      })
      const directiveMatch = fixedCode.match(/^(['"]use (?:client|strict)['"];?\s*\n)/)
      fixedCode = directiveMatch
        ? directiveMatch[1] + SHIM + '\n' + fixedCode.slice(directiveMatch[1].length)
        : SHIM + '\n' + fixedCode
      fixes.push('Neutralized blocking native alert()/confirm()/prompt() call(s) — a real browser dialog freezes the entire preview tab until manually dismissed (#1559)')
    }
  }

  return { code: fixedCode, fixes }
}

/**
 * Apply the syntactic auto-fixes (duplicate-import de-dupe, malformed-ternary
 * repair, arrow/brace fixes, etc.) to a single file's code. The main
 * validateJavaScriptCode runs on the whole raw LLM output, but the multi-file
 * pipeline splits + injects imports AFTER that, so each rendered file must be
 * re-sanitized before it reaches Sandpack or pre-existing per-file defects
 * survive to the preview (builder#64).
 */
export function sanitizeForSandpack(code: string): string {
  return autoFixCode(code).code
}

/**
 * Line indices (0-based) of `code` that sit INSIDE a still-open backtick
 * template literal or block comment (`/* ... *\/`) carried over from an
 * earlier line, rather than at real top-level module scope. A
 * single/double-quoted string or a `//` line comment can never contain a
 * literal newline in valid JS, so they can't hide an embedded line this way
 * — only these two multi-line constructs can (same helper shape as
 * multi-file-parser.ts's `linesInsideMultilineConstruct`, #1939/PR #1942).
 *
 * Real bug this guards against: `findDuplicateTopLevelDeclaration` below
 * matched its decl/import regexes against every RAW line of the file, with
 * no awareness of a line sitting inside another declaration's own block
 * comment or backtick template literal. A column-0 line showing a discarded
 * earlier attempt inside a `/* ... *\/` comment — an ordinary thing for an
 * LLM to leave behind after an incremental edit — had that embedded
 * `const Foo = ...` mistaken for a second, real top-level declaration of a
 * name declared exactly once, forcing an unnecessary (and non-deterministic)
 * regeneration of an otherwise-valid app (builder#64's retry path).
 */
function linesInsideMultilineConstructForDuplicateDeclScan(code: string): Set<number> {
  const inside = new Set<number>()
  const markSpan = (from: number, to: number, line: number): number => {
    for (let j = from; j < to; j++) if (code[j] === '\n') { line++; inside.add(line) }
    return line
  }
  let line = 0
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '\\') { i += 2; continue }
    if (ch === '"' || ch === "'") {
      // #2034/#2053-class guard: a contraction's apostrophe (or a lone
      // decade-style `'` with no same-line close) is never a real string
      // open — without this, the raw scan below would treat it as one and
      // skip to whatever quote character happens to appear next, crossing
      // real newlines without ever advancing `line`/`inside`, desyncing
      // every subsequent line number for the rest of the file.
      const resolved = resolveStringOpen(code, i, ch)
      if (resolved === null) { i++; continue }
      i = (resolved.end === -1 ? code.length - 1 : resolved.end) + 1
      continue
    }
    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i)
      i = end === -1 ? code.length : end
      continue
    }
    if (ch === '`') {
      let j = i + 1
      while (j < code.length && code[j] !== '`') { if (code[j] === '\\') j++; j++ }
      const stop = j >= code.length ? code.length : j + 1
      line = markSpan(i, stop, line)
      i = stop
      continue
    }
    if (ch === '/' && next === '*') {
      const closeIdx = code.indexOf('*/', i + 2)
      const stop = closeIdx === -1 ? code.length : closeIdx + 2
      line = markSpan(i, stop, line)
      i = stop
      continue
    }
    if (ch === '\n') { line++; i++; continue }
    i++
  }
  return inside
}

/**
 * Detect duplicate top-level identifier declarations that Babel's
 * error-recovery parser silently accepts but the browser/Sandpack transform
 * rejects (e.g. "Identifier 'Card' has already been declared").
 *
 * Scans module-scope import bindings and top-level const/let/function/class
 * declarations. Returns the first duplicated name, or null if none.
 */
export function findDuplicateTopLevelDeclaration(code: string): string | null {
  let seen = new Set<string>()

  const add = (name: string): string | null => {
    const n = name.trim()
    if (!n) return null
    if (seen.has(n)) return n
    seen.add(n)
    return null
  }

  const hiddenLines = linesInsideMultilineConstructForDuplicateDeclScan(code)
  const codeLines = code.split('\n')
  for (let idx = 0; idx < codeLines.length; idx++) {
    if (hiddenLines.has(idx)) continue
    const raw = codeLines[idx]
    const line = raw.trim()

    // Reset scope at each file boundary — multi-file output repeats top-level
    // names (App, imports) legitimately across files.
    if (FILE_MARKER.test(line)) { seen = new Set(); continue }

    // import bindings: default + named specifiers. The optional leading
    // `type\s+` group must be consumed explicitly and separately from the
    // default-name group below -- without it, `import type { Incident } from
    // '...'` matches `type` itself as a "default import name" (since the
    // comma between them is optional in the regex), so a file with two or
    // more type-only imports falsely reports `type` as a duplicate
    // identifier here (#1099 item 6).
    const imp = line.match(/^import\s+(?:type\s+)?(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s*(?:from\s+)?['"][^'"]+['"];?$/)
    if (imp) {
      if (imp[1]) { const d = add(imp[1]); if (d) return d }
      if (imp[2] !== undefined) {
        for (const spec of imp[2].split(',')) {
          const s = spec.trim()
          if (!s) continue
          const bound = s.split(/\s+as\s+/i).pop()!.trim()
          const d = add(bound); if (d) return d
        }
      }
      continue
    }

    // top-level declarations (only match at column 0 — real module scope,
    // not nested block bodies which legitimately reuse names)
    const decl = raw.match(/^(?:export\s+(?:default\s+)?)?(?:const|let|function|class)\s+([A-Za-z_$][\w$]*)/)
    if (decl) { const d = add(decl[1]); if (d) return d }
  }

  return null
}

/**
 * Components/identifiers that are available to generated apps WITHOUT an explicit
 * import — React built-ins plus every AIKit / shadcn-UI primitive the system
 * prompt promises and the preview runtime provides. Used to distinguish a
 * genuine hallucinated component (e.g. `<Header/>`) from a legitimately-available
 * one, so we don't false-flag the latter (builder#76).
 */
const KNOWN_AVAILABLE_COMPONENTS = new Set<string>([
  // React built-ins
  'Fragment', 'Suspense', 'StrictMode', 'Profiler',
  // ErrorBoundary — the preview runtime declares the class AND binds it as a
  // bare-resolvable global (`var ErrorBoundary = window.ErrorBoundary`) in the
  // compiled-app script (app/api/preview/[id]/route.ts, builder#79). A generated
  // app that references <ErrorBoundary> is therefore runtime-available and must
  // NOT be flagged as an unresolved/hallucinated component.
  'ErrorBoundary',
  // shadcn UI set (promised in the system prompt, provided by the preview shim)
  'Button', 'Card', 'CardHeader', 'CardTitle', 'CardDescription', 'CardContent',
  'CardFooter', 'Input', 'Label', 'Badge', 'Avatar', 'AvatarImage', 'AvatarFallback',
  'Table', 'TableHeader', 'TableBody', 'TableRow', 'TableHead', 'TableCell', 'Separator',
  'Dialog', 'DialogContent', 'DialogHeader', 'DialogTitle', 'DialogDescription', 'DialogFooter',
  'Select', 'SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem',
  'Tabs', 'TabsList', 'TabsTrigger', 'TabsContent', 'Progress', 'Checkbox',
  'Accordion', 'AccordionItem', 'AccordionTrigger', 'AccordionContent',
  'Alert', 'AlertTitle', 'AlertDescription', 'Textarea', 'Switch', 'Slider', 'Tooltip',
  'TooltipTrigger', 'TooltipContent', 'TooltipProvider',
  'RadioGroup', 'RadioGroupItem', 'Popover', 'PopoverTrigger', 'PopoverContent',
  'DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem',
  'DropdownMenuLabel', 'DropdownMenuSeparator',
  // 'SheetTrigger'/'SheetContent'/'Toggle' deliberately NOT listed here (#1304):
  // unlike 'Sheet'/'Command' (real lucide icon names, rescued by the preview
  // runtime's catch-all `window[name] = icon` loop even with no explicit
  // const), these three are neither real shadcn exports (not in
  // lib/sandpack/shadcn-bundle.ts) nor lucide icons nor in the preview
  // route's own knownComponents safety net -- component-verifier.ts's
  // COMPONENT_REPLACEMENTS already judges 'Sheet'/'Command' to need
  // replacement, but this set's claim that they're "available" suppressed
  // that judgment, so a generated app using them got a silent dead
  // placeholder div (not a crash, but not the real UI either) instead of
  // the retry-on-unresolved-component path everything else here gets.
  'Sheet', 'ScrollArea', 'ScrollBar', 'Command',
  // Drifted out of sync with lib/sandpack/shadcn-bundle.ts's real exports
  // (same root-cause class as #1277/#1278/#1281/#1283/#1285) -- already
  // fixed in component-verifier.ts's AVAILABLE_COMPONENTS and
  // component-detector.ts's NON_ROOT_NAMES, but not here.
  'DialogOverlay', 'CircularProgress', 'Toast', 'ToastTitle', 'ToastDescription',
  // AIKit primitives
  'MetricCard', 'AIKitPriceCard', 'AIKitRating', 'AgentCard', 'SwarmView', 'SafetyBadge',
  'GuardrailPanel', 'ChatBubble', 'StreamingIndicator', 'CodeDisplay', 'TokenUsageBar',
  'ConnectionStatus', 'AIKitHeader', 'AIKitSidebar', 'AIKitTable', 'AIKitTimeline',
  'AIKitBanner', 'AIKitAvatar', 'Skeleton', 'SkeletonCard', 'EmptyState', 'AIKitProductCard',
  'AIKitPagination', 'AIKitBreadcrumb', 'AIKitStepper', 'AgentTimeline',
  'VideoPlayer', 'StreamingText', 'MediaGallery',
  // recharts (real names + the "Re"-prefixed aliases the prompt uses) — the
  // import injector resolves all of these, so they are effectively available.
  'ResponsiveContainer', 'LineChart', 'Line', 'BarChart', 'Bar', 'PieChart', 'Pie', 'Cell',
  'AreaChart', 'Area', 'RadarChart', 'Radar', 'RadialBarChart', 'RadialBar', 'ComposedChart',
  'Scatter', 'ScatterChart', 'Treemap', 'Funnel', 'FunnelChart', 'XAxis', 'YAxis',
  'CartesianGrid', 'Legend', 'PolarGrid', 'PolarAngleAxis', 'PolarRadiusAxis',
  'ReLineChart', 'ReBarChart', 'RePieChart', 'ReAreaChart', 'RechartsTooltip',
  // lucide-react icons (used as JSX, injected on demand). MUST stay in sync with
  // the icon constants the preview runtime declares in app/api/preview/[id]/route.ts
  // (`const X = _getIcon("X")`) — a name the runtime provides but this set omits is
  // a FALSE POSITIVE that rejects a valid app (the quad "MessageCircle" defect,
  // builder#77: MessageCircle was runtime-available but missing here, so a working
  // college-social app was flagged "unresolved component" and shipped broken).
  'Activity', 'AlertCircle', 'AlertTriangle', 'Archive', 'ArrowDown', 'ArrowDownRight',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowUpRight', 'AtSign', 'Award', 'BarChart3',
  'Bell', 'BookOpen', 'Bookmark', 'Bot', 'Box', 'Boxes', 'Brain', 'Briefcase', 'Brush',
  'Building2', 'Calendar', 'Camera', 'Check', 'CheckCircle', 'CheckCircle2', 'ChevronDown',
  'ChevronFirst', 'ChevronLast', 'ChevronLeft', 'ChevronRight', 'ChevronUp', 'Circle',
  'CircleDot', 'CircuitBoard', 'Clipboard', 'Clock', 'Cloud', 'Code', 'Cog', 'Compass',
  'Copy', 'Cpu', 'CreditCard', 'Crosshair', 'Database', 'DollarSign', 'Download', 'Edit',
  'Edit2', 'ExternalLink', 'Eye', 'EyeOff', 'Facebook', 'File', 'FileCheck', 'FilePlus',
  'FileText', 'FileX', 'Filter', 'Fingerprint', 'Flag', 'Flame', 'FolderClosed',
  'FolderOpen', 'Gauge', 'Gear', 'Gift', 'GitBranch', 'Github', 'Globe', 'GraduationCap',
  'Grid', 'Grip', 'HardDrive', 'Hash', 'Headphones', 'Heart', 'HelpCircle', 'Hexagon',
  'Home', 'Image', 'Inbox', 'Info', 'Instagram', 'Laptop', 'Layers', 'Layout', 'Lightbulb',
  'Link', 'Linkedin', 'List', 'Lock', 'LogIn', 'LogOut', 'Mail', 'MapPin', 'Maximize',
  'Maximize2', 'Menu', 'MessageCircle', 'MessageSquare', 'Mic', 'MicOff', 'Minimize',
  'Minimize2', 'Minus', 'MinusCircle', 'Monitor', 'Moon', 'MoreHorizontal', 'MoreVertical',
  'MousePointer', 'Move', 'Music', 'Navigation', 'Network', 'Newspaper', 'Octagon',
  'Package', 'Palette', 'Paperclip', 'Pause', 'Pen', 'Pencil', 'Pentagon', 'Phone', 'Play',
  'Plus', 'PlusCircle', 'Printer', 'QrCode', 'RefreshCw', 'Repeat', 'Rocket', 'RotateCcw',
  'Route', 'Save', 'ScanLine', 'Search', 'Send', 'Server', 'Settings', 'Share2', 'Shield',
  'ShoppingCart', 'Shuffle', 'SkipBack', 'SkipForward', 'SlidersHorizontal', 'Smartphone',
  'Sparkles', 'Square', 'Star', 'Sun', 'Table2', 'Tag', 'Target', 'Terminal', 'Trash2',
  'TrendingDown', 'TrendingUp', 'Triangle', 'Trophy', 'Truck', 'Twitter', 'Unlock',
  'Upload', 'UserCheck', 'UserMinus', 'UserPlus', 'Users', 'Users2', 'Video', 'Volume2',
  'VolumeX', 'Wand2', 'Wifi', 'Workflow', 'X', 'XCircle', 'Youtube', 'Zap',
])

/**
 * Detect capitalized JSX components that are USED but never resolved — not
 * defined locally, not imported, and not in the known-available set. These are
 * model hallucinations (e.g. `<Header/>`) that render as
 * "Element type is invalid: … got: undefined" in Sandpack — a runtime/scope
 * error the Babel parse cannot catch. Returns the list of unresolved names,
 * scoped per file so multi-file output isn't cross-contaminated (builder#76).
 *
 * Deliberately conservative: only flags PascalCase JSX tags (custom components),
 * never lowercase HTML tags or dotted members (Foo.Bar), and treats any name
 * that appears anywhere as defined/imported as resolved.
 */
/** Index of the closing `` ` `` that ends the template literal starting at `openIdx`, honoring nested `${}` interpolations. Scoped to findUnresolvedComponents' destructuring check below. */
function findTemplateLiteralEndInDestructureCheck(code: string, openIdx: number): number {
  let i = openIdx + 1
  while (i < code.length) {
    const ch = code[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return i
    if (ch === '$' && code[i + 1] === '{') {
      const closeIdx = findMatchingBraceInDestructureCheck(code, i + 1)
      if (closeIdx === -1) return -1
      i = closeIdx + 1
      continue
    }
    i++
  }
  return -1
}

/**
 * Length-preserving comment mask: `//` and `/* ... *\/` content becomes
 * spaces, with newlines kept intact so a caller doing a per-line scan sees
 * the same line count/positions as the original. Skips over string/template-
 * literal content first so a `//`/`/*` INSIDE a string is never mistaken for
 * a real comment start. Reuses this file's existing string/template boundary
 * scanners. Used by Fix 11 (duplicate imports) so a decoy import sitting in a
 * block comment never gets mistaken for a real, duplicate-worthy declaration.
 */
function maskCommentsPreservingLines(code: string): string {
  let out = ''
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'") {
      // #2034/#2053-class guard — see resolveStringOpen's doc. A contraction
      // apostrophe in JSX text is never a real string open; without this a
      // decoy `// import { X } from '...'` living after one in the file
      // never gets blanked, so maskCommentsPreservingLines' import-dedup
      // caller (#1912) can mistake the decoy for a real duplicate import and
      // drop the genuine one.
      const resolved = resolveStringOpen(code, i, ch)
      if (resolved === null) { out += ch; i++; continue }
      const realEnd = resolved.end === -1 ? code.length - 1 : resolved.end
      out += code.slice(i, realEnd + 1)
      i = realEnd + 1
      continue
    }
    if (ch === '`') {
      const end = findTemplateLiteralEndInDestructureCheck(code, i)
      const realEnd = end === -1 ? code.length - 1 : end
      out += code.slice(i, realEnd + 1)
      i = realEnd + 1
      continue
    }
    if (ch === '/' && next === '/') {
      let end = code.indexOf('\n', i)
      if (end === -1) end = code.length
      out += ' '.repeat(end - i)
      i = end
      continue
    }
    if (ch === '/' && next === '*') {
      let end = code.indexOf('*/', i + 2)
      end = end === -1 ? code.length : end + 2
      out += code.slice(i, Math.min(end, code.length)).replace(/[^\n]/g, ' ')
      i = Math.min(end, code.length)
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Index of the `}` that closes the `{` at `openIdx` (honoring arbitrarily
 * nested braces), or -1 if unbalanced.
 *
 * Delegates to the shared, centrally-tested lib/build/bracket-scanner.ts
 * utility (#1710) instead of this file's own copy — this function's own
 * depth-counter used to hand-roll the identical string/template/comment
 * opacity, which meant it never inherited that module's later regex-
 * literal-opacity fix (2026-11-08: an unescaped bracket-shaped character
 * inside a regex literal, e.g. a destructured default value like
 * `{ pattern = /^[{]/ }`, could desync the depth count and wrongly return
 * -1 for a perfectly valid destructuring pattern).
 */
function findMatchingBraceInDestructureCheck(code: string, openIdx: number): number {
  return sharedFindMatchingBrace(code, openIdx)
}

/**
 * Blanks out `//` and `/* *\/` comments (replacing their characters with
 * spaces, preserving length/newlines) while leaving string/template-literal
 * CONTENTS untouched. Without this, findUnresolvedComponents' available-name
 * collectors and its JSX-usage scan ran their regexes over the WHOLE file
 * including comments: a comment merely mentioning `const Foo = ...` /
 * `import { Foo }` / a destructured name made an actually-unresolved
 * component look "available" (false negative — a real broken render slips
 * past the gate), while a comment merely mentioning `<Foo/>` could flag a
 * component nothing in the real code renders (false positive — a working
 * app gets rejected). Same bug class as #1654/#1675/#1686/#1688/#1690/
 * #1715/#1729/#1733/#1744/#1745, just this function's own call site. Reuses
 * this file's existing string/template-literal boundary scanners rather
 * than re-deriving them.
 */
function maskCommentsForUnresolvedScan(code: string): string {
  let out = ''
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'") {
      // #2034/#2053-class guard — see resolveStringOpen's doc.
      const resolved = resolveStringOpen(code, i, ch)
      if (resolved === null) { out += ch; i++; continue }
      const realEnd = resolved.end === -1 ? code.length - 1 : resolved.end
      out += code.slice(i, realEnd + 1)
      i = realEnd + 1
      continue
    }
    if (ch === '`') {
      const end = findTemplateLiteralEndInDestructureCheck(code, i)
      const realEnd = end === -1 ? code.length - 1 : end
      out += code.slice(i, realEnd + 1)
      i = realEnd + 1
      continue
    }
    if (ch === '/' && next === '/') {
      let end = code.indexOf('\n', i)
      if (end === -1) end = code.length
      out += ' '.repeat(end - i)
      i = end
      continue
    }
    if (ch === '/' && next === '*') {
      let end = code.indexOf('*/', i + 2)
      end = end === -1 ? code.length : end + 2
      out += ' '.repeat(Math.min(end, code.length) - i)
      i = Math.min(end, code.length)
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Length-preserving mask of `//` / `/* *\/` comments AND string/template
 * literal CONTENTS (all become spaces, newlines kept) — used by the LOCAL
 * DECL SHADOWS IMPORT fix in autoFixCode() below.
 *
 * Real bug this guards against: that fix's `declRe` scan used to run
 * directly against raw, unmasked `fixedCode` with a `^...$`-anchored,
 * multiline regex. A commented-out declaration whose text happens to start
 * at the beginning of a line inside a `/* ... *\/` block comment (e.g. a
 * disabled draft kept "for reference") — or a multi-line template-literal
 * demo snippet showing example source (an ordinary thing for an API/SDK
 * landing page's code sample, same real-world shape already called out in
 * lib/build/flatten-multifile.ts's own doc comment) — registered as a REAL
 * local declaration. The fix then stripped the matching named import
 * specifier as "shadowed", even though the import was the file's ONLY real
 * binding for that name — "X is not defined" the moment the component
 * renders, a strictly worse outcome than the duplicate-declaration crash
 * this fix exists to prevent. Unlike maskCommentsForUnresolvedScan above,
 * this ALSO blanks string/template content (not just comments), since a
 * declaration-shaped line inside a template-literal demo snippet is exactly
 * as fake as one inside a comment for this specific line-anchored scan.
 *
 * Exported (#2310) so the AX-5 single-h1 scan below, and its unmasked
 * sibling copy in app/api/preview/[id]/route.ts's `enforceSingleH1()`, can
 * reuse the same string-and-comment-blind view instead of each hand-rolling
 * their own partial mask.
 */
export function maskCommentsAndStringsForShadowScan(code: string): string {
  let out = ''
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'") {
      // #2034/#2053-class guard — see resolveStringOpen's doc.
      const resolved = resolveStringOpen(code, i, ch)
      if (resolved === null) { out += ch; i++; continue }
      const realEnd = resolved.end === -1 ? code.length - 1 : resolved.end
      out += code.slice(i, realEnd + 1).replace(/[^\n]/g, ' ')
      i = realEnd + 1
      continue
    }
    if (ch === '`') {
      const end = findTemplateLiteralEndInDestructureCheck(code, i)
      const realEnd = end === -1 ? code.length - 1 : end
      out += code.slice(i, realEnd + 1).replace(/[^\n]/g, ' ')
      i = realEnd + 1
      continue
    }
    if (ch === '/' && next === '/') {
      let end = code.indexOf('\n', i)
      if (end === -1) end = code.length
      out += ' '.repeat(end - i)
      i = end
      continue
    }
    if (ch === '/' && next === '*') {
      let end = code.indexOf('*/', i + 2)
      end = end === -1 ? code.length : end + 2
      out += code.slice(i, Math.min(end, code.length)).replace(/[^\n]/g, ' ')
      i = Math.min(end, code.length)
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Scans comment/string-masked code with a brace stack and returns, in open
 * order (outermost first), the kind of each `{` that is still unclosed at
 * end-of-input. Used by autoFixCode's truncation-recovery path: an unclosed
 * `try { ... }` needs a synthetic `catch` appended when it's closed, not a
 * bare `}` (see builder#1975).
 */
function findUnclosedBraceKinds(code: string): Array<'try' | 'other'> {
  const masked = maskCommentsAndStringsForShadowScan(code)
  const stack: Array<'try' | 'other'> = []
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]
    if (ch === '{') {
      let j = i - 1
      while (j >= 0 && /\s/.test(masked[j])) j--
      const precededByTry =
        j >= 2 &&
        masked.slice(j - 2, j + 1) === 'try' &&
        !/[A-Za-z0-9_$]/.test(j - 3 >= 0 ? masked[j - 3] : '')
      stack.push(precededByTry ? 'try' : 'other')
    } else if (ch === '}') {
      stack.pop()
    }
  }
  return stack
}

export function findUnresolvedComponents(code: string): string[] {
  const unresolved = new Set<string>()

  for (const rawFile of code.split(FILE_MARKER_SPLIT)) {
    const file = maskCommentsForUnresolvedScan(rawFile)
    // Names available in this file: known globals + local decls + imports.
    const available = new Set<string>(KNOWN_AVAILABLE_COMPONENTS)

    // local declarations (function/const/let/class Foo)
    for (const m of file.matchAll(/(?:function|const|let|class)\s+([A-Z][A-Za-z0-9]*)/g)) {
      available.add(m[1])
    }
    // TypeScript type/interface declarations (interface Foo, type Foo = …). These
    // are NOT components, but they DO appear in generic positions (useState<Contact>,
    // forwardRef<HTMLButtonElement, ButtonProps>) that the JSX regex below matches —
    // register them as available so idiomatic multi-file TS isn't false-flagged as
    // an "unresolved component" (builder#293: decomposed apps kept getting rejected).
    for (const m of file.matchAll(/(?:interface|type)\s+([A-Z][A-Za-z0-9]*)/g)) {
      available.add(m[1])
    }
    // imports: default + named (with aliases)
    for (const m of file.matchAll(/import\s+(?:([A-Z][A-Za-z0-9]*)\s*,?\s*)?(?:\{([^}]*)\})?/g)) {
      if (m[1]) available.add(m[1])
      if (m[2]) {
        for (const spec of m[2].split(',')) {
          const bound = spec.trim().split(/\s+as\s+/i).pop()?.trim()
          if (bound && /^[A-Z]/.test(bound)) available.add(bound)
        }
      }
    }
    // destructured from something (const { Foo } = ...) — treat as available.
    // A flat `[^}]*` here can't balance a NESTED destructuring pattern (e.g.
    // `const { theme: { Icon } } = useTheme()`): it stops at the first `}`
    // (the inner pattern's own close), so `\}\s*=` right after never matches
    // and the whole clause is skipped — Icon never becomes "available" and a
    // perfectly real `<Icon/>` gets flagged as an unresolved component. Scan
    // brace depth to find the destructuring pattern's real matching `}`, then
    // just collect every PascalCase identifier inside it: over-collecting is
    // harmless here (this function only needs to avoid false positives), so
    // there's no need to also replicate the per-binding alias/rename logic.
    //
    // That brace-depth scan is itself string/template-literal-blind: a
    // destructured default value containing a lone, unmatched `}` (e.g.
    // `const { label = 'Status }', Icon } = props`) gets mistaken for the
    // pattern's real close, truncating the slice before any binding that
    // comes after it — same bug class as #1654/#1675/#1686/#1688/#1690's
    // string-blind depth-counters, just this function's own call site.
    const destructureOpenRe = /(?:const|let|var)\s*\{/g
    let dm: RegExpExecArray | null
    while ((dm = destructureOpenRe.exec(file))) {
      const openIdx = dm.index + dm[0].length - 1
      const closeIdx = findMatchingBraceInDestructureCheck(file, openIdx)
      if (closeIdx === -1) continue
      const body = file.slice(openIdx + 1, closeIdx)
      for (const idMatch of body.matchAll(/[A-Z][A-Za-z0-9]*/g)) {
        available.add(idMatch[0])
      }
      destructureOpenRe.lastIndex = closeIdx
    }

    // components used in JSX: <Foo ...> or <Foo/> — PascalCase only, skip dotted
    for (const m of file.matchAll(/<([A-Z][A-Za-z0-9]*)(?=[\s/>])/g)) {
      const name = m[1]
      // Skip TypeScript GENERIC type arguments, not JSX. A `<Foo` that is a generic
      // (useState<Contact>, useRef<HTMLDivElement>, forwardRef<HTMLButtonElement,
      // ButtonProps>) is preceded by an identifier/`)`/`,` — real JSX `<Foo>` is
      // preceded by `(`, `{`, `>`, `return`, `&&`, `?`, `:`, whitespace, or start.
      const before = file.slice(Math.max(0, m.index! - 24), m.index!)
      // Generic type-arg position = preceded by an identifier/`)`/`]`/`,` — BUT not
      // when that "identifier" is a JS keyword that introduces JSX (return/yield/etc.),
      // which would otherwise mask a real unresolved component like `return <Foo/>`.
      const isGeneric = /[A-Za-z0-9_)\],]\s*$/.test(before) &&
        !/\b(return|yield|default|typeof|in|of|do|else|case)\s*$/.test(before)
      // Also skip DOM/native TS types that are never components.
      const isDomType = /^HTML[A-Z]|Element$|EventTarget$/.test(name)
      if (isGeneric || isDomType) continue
      // skip dotted member access like <Foo.Bar> (the base Foo is what matters)
      if (!available.has(name)) unresolved.add(name)
    }
  }

  return [...unresolved]
}

/**
 * Detect the "Objects are not valid as a React child" crash class (#184): a bare
 * `{identifier}` used as a JSX child where the identifier is very likely a plain
 * object, so React throws at render time with e.g.
 *   "Objects are not valid as a React child (found: object with keys {...})".
 *
 * This is a RUNTIME error the Babel parse cannot catch, so — like
 * findUnresolvedComponents (#76) — we FLAG it (validation gate → retry) rather
 * than trying to rewrite it, because a wrong rewrite (dropping the real field a
 * child should show) is worse than a caught error.
 *
 * DELIBERATELY CONSERVATIVE — far better to miss cases than to false-flag valid
 * code. We only flag `{x}` as a child when BOTH hold:
 *   1. `x` is a bare identifier (no `.prop`, no `(...)` call, no operators,
 *      no `&&`/`?:`/template — those are handled/rendered fine), AND
 *   2. `x` is bound in this file to a PLAIN OBJECT LITERAL (`const x = { ... }`)
 *      and is NOT also bound to an array or a `.map(...)`/`.filter(...)` result
 *      (those render fine / are arrays of elements).
 * A child that is a `.map()` return, `item.name`, `count`, a function call, or a
 * conditional is never flagged. Returns the first offending identifier, or null.
 */
/**
 * Find the index of the `)` that closes the `(` at `openIdx`, honoring
 * arbitrarily nested parens (braces don't affect paren depth, so a
 * `.find(i => { ... })` callback body is crossed correctly), and skipping
 * over string/template-literal/comment content (#1710 — delegates to the
 * shared bracket-scanner so a stray unmatched paren inside a callback's
 * string content is never mistaken for the real close). Returns -1 if
 * unbalanced. Scoped to findObjectRenderedAsChild's SHAPE 2 check below.
 */
function findMatchingParenIdxInChildCheck(code: string, openIdx: number): number {
  return findMatchingParen(code, openIdx)
}

/**
 * Length-preserving string/template-literal/comment mask shared by BOTH
 * findObjectRenderedAsChild shapes below — every masked character becomes
 * one-for-one whitespace so a match's byte offset against this mask still
 * lines up with the same offset in the real `code`. Built from the shared
 * bracket-scanner string/backtick-end primitives (#1893) rather than a new
 * from-scratch copy.
 *
 * Real bug this guards against (originally found and fixed for SHAPE 2
 * only, #1902): a `.find()`/`.findLast()` call, or a `const x = {...}`
 * declaration plus a bare `>{x}<` mention, inside a `//`/`/* *\/` comment
 * (a "how this works" aside, a disabled draft) or inside a string/template
 * literal (a demo code snippet rendered in a <pre>/syntax-highlighter — an
 * ordinary thing for an API/SDK product landing page, the same real-world
 * shape already called out in lib/build/flatten-multifile.ts's own doc
 * comment) was indistinguishable from the REAL JSX-child shape. Confirmed
 * via direct repro against this exact function before this fix: both
 * `// example: <div>{items.find(i => i.id === x)}</div>` and `` const demo
 * = `<div>{items.find(i => i.id === x)}</div>` `` made SHAPE 2 return the
 * matched text as if it were live code; SHAPE 1 had the identical gap —
 * `` const demo = `<div>{config}</div>` `` with a real `const config = {
 * a: 1 }` elsewhere in the file also false-flagged. Both are a
 * false-positive "Objects are not valid as a React child" validation
 * failure on genuinely valid generated code, triggering a needless
 * regeneration retry (#1908).
 */
function maskForObjectChildChecks(code: string): string {
  let out = ''
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'") {
      // #2034/#2053-class guard — see resolveStringOpen's doc.
      const resolved = resolveStringOpen(code, i, ch)
      if (resolved === null) { out += ch; i++; continue }
      const stop = resolved.end === -1 ? code.length : resolved.end + 1
      out += ' '.repeat(stop - i)
      i = stop
      continue
    }
    if (ch === '`') {
      const end = findBacktickEnd(code, i)
      const stop = end === -1 ? code.length : end + 1
      out += ' '.repeat(stop - i)
      i = stop
      continue
    }
    if (ch === '/' && next === '/') {
      let end = code.indexOf('\n', i)
      if (end === -1) end = code.length
      out += ' '.repeat(end - i)
      i = end
      continue
    }
    if (ch === '/' && next === '*') {
      let end = code.indexOf('*/', i + 2)
      end = end === -1 ? code.length : end + 2
      out += ' '.repeat(end - i)
      i = end
      continue
    }
    out += ch
    i++
  }
  return out
}

export function findObjectRenderedAsChild(code: string): string | null {
  for (const file of code.split(FILE_MARKER_SPLIT)) {
    // Scan a comment/string-masked copy (#1908) so a declaration or JSX-child
    // mention that only appears inside a comment or a demo string/template
    // literal (e.g. a landing page showing its own code as text) can never be
    // mistaken for the real thing — see maskForObjectChildChecks above.
    const maskedFile = maskForObjectChildChecks(file)

    // Identifiers bound to a plain object literal at declaration:
    //   const x = { ... }   /   let x = {   (multi-line object opener)
    // The char after `=` `{` must NOT be `}` on the same token in a way that
    // makes it a destructure — we already require `=` BEFORE `{`, so this is an
    // object literal value, not a `const { a } = obj` destructure.
    const objectVars = new Set<string>()
    // Allow the declaration to follow line-start, newline, `{`, or `;` so
    // inline/minified forms like `function App(){const x={...}` are caught too
    // (not just newline-formatted code). The `\b` keeps it a word boundary.
    for (const m of maskedFile.matchAll(
      /(?:^|[\n{;])\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g,
    )) {
      objectVars.add(m[1])
    }

    if (objectVars.size === 0) continue

    // Remove any identifier that is ALSO (re)bound to an array literal, a call
    // result, or a map/filter chain anywhere in the file — then it's ambiguous
    // and we must NOT flag it (safety first). Also drop names reassigned to a
    // non-object so we don't false-flag shadowed/reused names.
    for (const name of [...objectVars]) {
      const reArrayOrCall = new RegExp(
        `\\b${name}\\s*=\\s*(?:\\[|[A-Za-z_$][\\w$.]*\\s*\\(|[A-Za-z_$][\\w$.]*\\.(?:map|filter|reduce|slice|concat)\\b)`,
      )
      if (reArrayOrCall.test(maskedFile)) objectVars.delete(name)
    }

    if (objectVars.size === 0) continue

    // JSX child slot: `>` then optional whitespace, then `{ ident }` (a BARE
    // identifier only — no dot, call, operator, or whitespace-separated tokens),
    // then optional whitespace and `<`. This is the exact "render an object"
    // shape. `{item.name}`, `{items.map(...)}`, `{a && b}`, `{cond ? x : y}`,
    // `{count}` (a number) all fail the "bound to an object literal" test above,
    // and anything with a `.`/`(`/operator fails this regex's bare-ident group.
    for (const m of maskedFile.matchAll(/>\s*\{\s*([A-Za-z_$][\w$]*)\s*\}\s*</g)) {
      if (objectVars.has(m[1])) return m[1]
    }
  }

  // HIGH-CONFIDENCE SHAPE 2 (builder#195): a `.find(...)` / `.findLast(...)` result
  // rendered directly as a JSX child. `.find` returns a SINGLE array element — for
  // the data these apps generate that element is almost always an OBJECT, so
  // `>{items.find(i => i.id === x)}<` renders an object and throws "Objects are not
  // valid as a React child". This is distinct from `.map(...)` (returns an array of
  // elements, renders fine). We match the whole expression as the offending child.
  // Conservative: requires the child to be EXACTLY a `.find(...)` call with nothing
  // else after it (no `?.name`, no `&&`, no `?:` — those access a field or guard and
  // render fine). Scans a comment/string-masked copy of the whole code (find-chains
  // don't cross FILE_MARKER) — see maskForObjectChildChecks above.
  //
  // A flat `\([^{}]*\)` for the call's arguments can't cross any `{`/`}`, so a
  // callback with a real body (`.find(i => { return i.id === x })`) or an
  // object-literal arrow shorthand (`.find(i => ({ id: i.id }))`) never lines
  // up with its true closing `)` — the whole occurrence silently fails to
  // match, missing this exact crash. Find the call's true closing paren by
  // depth-counting instead (braces don't affect paren depth), matching the
  // same fix already applied to output-validator.ts's analogous
  // findSecretLoggingCalls (PR #1630).
  const findCallHead = /[A-Za-z_$][\w$.]*\.(?:find|findLast)\s*\(/g
  const maskedForFindChain = maskForObjectChildChecks(code)
  let fm: RegExpExecArray | null
  while ((fm = findCallHead.exec(maskedForFindChain)) !== null) {
    const openIdx = fm.index + fm[0].length - 1
    const closeIdx = findMatchingParenIdxInChildCheck(code, openIdx)
    if (closeIdx === -1) continue
    const before = code.slice(Math.max(0, fm.index - 24), fm.index)
    const after = code.slice(closeIdx + 1, closeIdx + 24)
    if (/>\s*\{\s*$/.test(before) && /^\s*\}\s*</.test(after)) {
      return code.slice(fm.index, closeIdx + 1)
    }
  }

  return null
}

/**
 * JavaScript/DOM/preview globals that are ALWAYS in scope in the preview runtime
 * but are NOT React/AIKit/shadcn components — so they'd be missed by
 * KNOWN_AVAILABLE_COMPONENTS (which is PascalCase-only). These are the standard
 * built-ins plus the React hooks and a few browser globals the preview injects
 * (see app/api/preview/[id]/route.ts). Used ONLY by findUndefinedReferences so a
 * legitimate `useState(...)`, `Math.round(...)`, `JSON.parse(...)`, `console.log`
 * etc. is never flagged as an undefined variable (builder#191).
 */
const KNOWN_RUNTIME_GLOBALS = new Set<string>([
  // Core JS globals / built-ins
  'React', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean',
  'Date', 'RegExp', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Symbol',
  'Proxy', 'Reflect', 'Error', 'TypeError', 'RangeError', 'BigInt',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
  'decodeURIComponent', 'encodeURI', 'decodeURI', 'structuredClone',
  'Intl', 'NaN', 'Infinity', 'undefined', 'globalThis', 'JSX',
  // Browser globals injected/available in the preview iframe
  'window', 'document', 'console', 'navigator', 'location', 'history',
  'localStorage', 'sessionStorage', 'fetch', 'URL', 'URLSearchParams',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'alert', 'confirm', 'prompt',
  'FormData', 'Blob', 'File', 'FileReader', 'Image', 'Audio', 'atob', 'btoa',
  'CustomEvent', 'Event', 'AbortController', 'IntersectionObserver',
  'ResizeObserver', 'MutationObserver', 'crypto', 'performance', 'process',
  'module', 'exports', 'require', 'globalReactErrorHandler',
  // Real bug found live (shoplo repair, 2026-11-04): this file's OWN
  // sanitizeForSandpack (below, #1559) rewrites raw alert()/confirm()/
  // prompt() calls into __previewSafeAlert/__previewSafeConfirm/
  // __previewSafePrompt (defined once by the preview scaffold at render
  // time — app/api/preview/[id]/route.ts), but this allowlist never
  // learned the new names — so isRenderable() rejected its OWN rewriter's
  // output as an undefined-reference error, a false positive on
  // perfectly valid, already-correctly-sanitized code.
  '__previewSafeAlert', '__previewSafeConfirm', '__previewSafePrompt',
  // React hooks (exposed on window in the preview; imported in Sandpack)
  'useState', 'useEffect', 'useCallback', 'useMemo', 'useRef', 'useContext',
  'createContext', 'useReducer', 'useLayoutEffect', 'useId', 'useTransition',
  'useDeferredValue', 'useImperativeHandle', 'useSyncExternalStore',
  'createElement', 'cloneElement', 'createRef', 'forwardRef', 'memo', 'lazy',
  // shadcn util the preview exposes
  'cn',
])

/**
 * Detect references to identifiers that are USED but NEVER declared anywhere in
 * the file — the "ReferenceError: X is not defined" crash class (#191), e.g. the
 * model renders `{sensorData}` / `{kanbanTasks.map(...)}` or calls
 * `getDealsByStageData()` without ever declaring the variable/function. This is a
 * RUNTIME crash the Babel parse can't catch, so — like findUnresolvedComponents
 * (#76) and findObjectRenderedAsChild (#184) — we FLAG it (validation gate →
 * retry) rather than rewrite it. Returns the first offending name, or null.
 *
 * Uses Babel's real scope analysis (path.scope.hasBinding) rather than regex, so
 * function params, destructuring, catch clauses, closures, hoisted functions and
 * imports are all correctly treated as "declared" — the hard cases a regex would
 * get wrong. A reference is flagged ONLY when Babel finds no binding in ANY
 * enclosing scope AND the name is not a known runtime global / injected component.
 *
 * DELIBERATELY CONSERVATIVE — a false positive rejects a valid app. To stay safe:
 *   - Only camelCase/lower-initial data identifiers are flagged (the real crash
 *     shape: sensorData, kanbanTasks, getDealsByStageData). PascalCase names are
 *     NEVER flagged here — they're components/icons covered by #76, and the
 *     preview exposes the entire lucide icon set on window (hundreds of names we
 *     can't fully enumerate), so flagging a PascalCase name risks breaking valid
 *     icon usage.
 *   - If the code can't be parsed to an AST at all, we return null (no flag) and
 *     let the existing syntax-error path handle it.
 *   - Multi-file blobs are analyzed per file (bindings don't cross FILE markers).
 */
export function findUndefinedReferences(code: string): string | null {
  // Uses ONLY @babel/parser (a direct, bundleable dep already imported above).
  // NOT @babel/core (Node-only `fs`, unbundleable) and NOT @babel/traverse/types
  // (not direct deps — unresolvable in the Next build). We build the AST with
  // parse() and do a manual two-pass walk: (1) collect every DECLARED name
  // (const/let/var/function/class/params/destructure/import/catch), (2) collect
  // every referenced lower-initial identifier; flag a reference that is neither
  // declared nor a known runtime global/component. Fail-open on any error.
  for (const file of code.split(FILE_MARKER_SPLIT)) {
    if (!file.trim()) continue

    let ast: any
    try {
      ast = parse(file, {
        sourceType: 'module',
        plugins: ['jsx', 'typescript'],
        errorRecovery: true,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowSuperOutsideMethod: true,
      })
    } catch {
      // Unparseable — leave it to the syntax-error path, don't false-flag.
      continue
    }

    const declared = new Set<string>()
    const referenced = new Set<string>()

    // Recursively collect declared binding names from any node/pattern.
    const collectPattern = (node: any) => {
      if (!node || typeof node !== 'object') return
      switch (node.type) {
        case 'Identifier':
          declared.add(node.name)
          break
        case 'ObjectPattern':
          for (const p of node.properties || []) {
            if (p.type === 'RestElement') collectPattern(p.argument)
            else collectPattern(p.value || p.argument)
          }
          break
        case 'ArrayPattern':
          for (const el of node.elements || []) collectPattern(el)
          break
        case 'AssignmentPattern':
          collectPattern(node.left)
          break
        case 'RestElement':
          collectPattern(node.argument)
          break
      }
    }

    // Walk the whole tree once, gathering declarations AND references. We track
    // whether we're in a "reference position" vs skip positions (member .prop,
    // object keys, JSX attribute/element names, type annotations, declarations).
    const visit = (node: any, parent: any, key: string) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const c of node) visit(c, parent, key)
        return
      }
      if (typeof node.type !== 'string') return

      // --- collect DECLARED names ---
      switch (node.type) {
        case 'VariableDeclarator':
          collectPattern(node.id)
          break
        case 'FunctionDeclaration':
        case 'FunctionExpression':
        case 'ArrowFunctionExpression':
          if (node.id) declared.add(node.id.name)
          for (const p of node.params || []) collectPattern(p)
          break
        case 'ClassDeclaration':
        case 'ClassExpression':
          if (node.id) declared.add(node.id.name)
          break
        case 'CatchClause':
          if (node.param) collectPattern(node.param)
          break
        case 'ImportDefaultSpecifier':
        case 'ImportNamespaceSpecifier':
        case 'ImportSpecifier':
          if (node.local) declared.add(node.local.name)
          break
      }

      // --- collect a REFERENCE (value-position identifier) ---
      if (node.type === 'Identifier' && parent) {
        const inSkipPosition =
          // member access `.prop` (but obj in obj.prop IS a reference)
          (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) ||
          (parent.type === 'OptionalMemberExpression' && key === 'property' && !parent.computed) ||
          // object literal key (non-computed)
          (parent.type === 'ObjectProperty' && key === 'key' && !parent.computed) ||
          (parent.type === 'ObjectMethod' && key === 'key' && !parent.computed) ||
          // any declaration id / param handled above
          (parent.type === 'VariableDeclarator' && key === 'id') ||
          (parent.type === 'FunctionDeclaration' && key === 'id') ||
          (parent.type === 'ClassDeclaration' && key === 'id') ||
          ((parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ArrowFunctionExpression') && key === 'params') ||
          // JSX names (elements & attributes) — components handled by #76 check
          parent.type === 'JSXAttribute' ||
          parent.type === 'JSXOpeningElement' ||
          parent.type === 'JSXClosingElement' ||
          (parent.type === 'JSXMemberExpression') ||
          // labels
          parent.type === 'LabeledStatement' ||
          parent.type === 'BreakStatement' ||
          parent.type === 'ContinueStatement' ||
          // TS type positions
          (typeof parent.type === 'string' && parent.type.startsWith('TS'))
        if (!inSkipPosition) referenced.add(node.name)
      }

      // recurse into children
      for (const k of Object.keys(node)) {
        if (k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'leadingComments' || k === 'trailingComments') continue
        const child = (node as any)[k]
        if (child && typeof child === 'object') visit(child, node, k)
      }
    }

    try {
      visit(ast.program, null, 'program')
    } catch {
      continue // exotic tree — fail open
    }

    // Flag the first referenced-but-undeclared lower-initial data identifier.
    for (const name of referenced) {
      if (declared.has(name)) continue
      if (KNOWN_RUNTIME_GLOBALS.has(name)) continue
      if (KNOWN_AVAILABLE_COMPONENTS.has(name)) continue
      // CONSERVATIVE: only flag lower-initial data idents (the #191 shape).
      // PascalCase components/icons are covered by findUnresolvedComponents (#76).
      if (!/^[a-z_$][\w$]*$/.test(name)) continue
      if (name.length < 2) continue
      return name
    }
  }

  return null
}

/**
 * Detect `await` used inside a nested function/arrow expression that is
 * NOT itself `async` (#1963). `await` is only legal inside an `async`
 * function (or at true module top level) — this is standard JS syntax, a
 * hard SyntaxError in any strict parser (Sandpack's bundler included), not
 * a Babel quirk. validateJavaScriptCode's two parse() calls both set
 * `allowAwaitOutsideFunction: true` so legitimate module-top-level `await`
 * can parse — but that option doesn't just permit the top-level case, it
 * globally disables Babel's "await only valid in async function" check for
 * the ENTIRE file, including `await` nested inside any non-async callback
 * anywhere in the tree (e.g. `tasks.map(async (t) => ...)`'s sibling
 * mistake, a plain non-async `.map()` callback that still awaits inside
 * it). Neither parse call, nor findUndefinedReferences' own AST walk above
 * (same flags), can ever catch this shape by construction.
 *
 * Same manual-walk style as findUndefinedReferences above (this file
 * deliberately avoids @babel/traverse — not a direct/bundleable dep).
 * Tracks the nearest enclosing function's `async` flag; flags an
 * AwaitExpression whose nearest enclosing function has `async: false`. An
 * AwaitExpression with NO enclosing function (true top-level await) stays
 * allowed, preserving the option's original intent. FLAGS rather than
 * rewrites — there's no safe automatic fix: adding `async` to the
 * enclosing callback can silently change its return type (e.g. `.map()`
 * returning `Promise<T>[]` instead of `T[]`), a different bug.
 */
export function findAwaitOutsideAsyncFunction(code: string): boolean {
  for (const file of code.split(FILE_MARKER_SPLIT)) {
    if (!file.trim()) continue

    let ast: any
    try {
      ast = parse(file, {
        sourceType: 'module',
        plugins: ['jsx', 'typescript'],
        errorRecovery: true,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowSuperOutsideMethod: true,
      })
    } catch {
      continue // Unparseable — leave it to the syntax-error path.
    }

    let found = false

    const visit = (node: any, enclosingAsync: boolean | null): void => {
      if (found || !node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const c of node) visit(c, enclosingAsync)
        return
      }
      if (typeof node.type !== 'string') return

      if (node.type === 'AwaitExpression') {
        if (enclosingAsync === false) {
          found = true
          return
        }
        // Still need to recurse into the awaited expression itself (it
        // could contain its own nested non-async function with its own
        // await — an unlikely but possible compound case).
        visit(node.argument, enclosingAsync)
        return
      }

      const isFunctionNode =
        node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression'
      const nextEnclosing = isFunctionNode ? !!node.async : enclosingAsync

      for (const k of Object.keys(node)) {
        if (k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'leadingComments' || k === 'trailingComments') continue
        const child = (node as any)[k]
        if (child && typeof child === 'object') visit(child, nextEnclosing)
      }
    }

    try {
      // `enclosingAsync: null` = true top-level, no enclosing function yet —
      // an AwaitExpression here is allowed (module-top-level await).
      visit(ast.program, null)
    } catch {
      continue // exotic tree — fail open
    }

    if (found) return true
  }

  return false
}

/**
 * Validate JavaScript/JSX code using Babel parser
 *
 * This catches syntax errors like unterminated strings, missing brackets,
 * invalid JSX, etc. before the code reaches the browser's Babel transformer.
 *
 * @param code - The JavaScript/JSX code to validate
 * @returns Validation result with valid flag and optional error message
 */
export function validateJavaScriptCode(
  code: string,
  opts: { importsStripped?: boolean; lenient?: boolean } = {},
): ValidationResult {
  // First, try to auto-fix common issues (includes duplicate-import de-dupe)
  const { code: fixedCode, fixes } = autoFixCode(code)

  // Catch duplicate top-level declarations the auto-fix couldn't resolve.
  // Babel's errorRecovery parser accepts these, but Sandpack rejects them at
  // runtime with "Identifier 'X' has already been declared". Reject so the
  // caller's retry path re-generates and RLHF logs this as validation_error
  // rather than a false 'success' (builder#64).
  const dupName = findDuplicateTopLevelDeclaration(fixedCode)
  if (dupName) {
    const errorMessage = `Identifier '${dupName}' has already been declared`
    console.error('❌ Code validation failed (duplicate declaration):', errorMessage)
    return {
      valid: false,
      error: errorMessage,
      code: fixedCode,
      autoFixed: fixes.length > 0,
      fixes: fixes.length > 0 ? fixes : undefined,
    }
  }

  // Catch hallucinated components — used in JSX but never defined, imported, or
  // in the known-available set (#76). The /preview/[id] Babel renderer STRIPS
  // all imports and injects components as globals, so on THAT path every
  // component would look "unresolved" — a false positive that wrongly rejected
  // valid apps (#91). That caller passes importsStripped:true to skip the check.
  // The generation path (validateGeneratedCode) does NOT strip, so it keeps full
  // #76 coverage — a hallucinated component in import-less generated code is
  // still flagged.
  const unresolved = opts.importsStripped ? [] : findUnresolvedComponents(fixedCode)
  if (unresolved.length > 0) {
    const errorMessage = `Element type is invalid: <${unresolved[0]}> is used but not defined or imported`
    console.error('❌ Code validation failed (unresolved component):', unresolved.join(', '))
    return {
      valid: false,
      error: errorMessage,
      code: fixedCode,
      autoFixed: fixes.length > 0,
      fixes: fixes.length > 0 ? fixes : undefined,
    }
  }

  // Catch "Objects are not valid as a React child" (#184) — a bare `{obj}` used
  // as a JSX child where `obj` is a plain object literal. React throws this at
  // render time ("Objects are not valid as a React child …"), a runtime crash
  // the Babel parse can't catch. We FLAG rather than rewrite (a wrong rewrite —
  // dropping the field the child should show — is worse than a caught error);
  // the caller's retry path re-generates and RLHF logs it as a validation error.
  const objChild = findObjectRenderedAsChild(fixedCode)
  if (objChild) {
    const errorMessage = `Objects are not valid as a React child (found: object rendered directly as '{${objChild}}'). Render its fields instead (e.g. {${objChild}.name}).`
    console.error('❌ Code validation failed (object rendered as React child):', objChild)
    return {
      valid: false,
      error: errorMessage,
      code: fixedCode,
      autoFixed: fixes.length > 0,
      fixes: fixes.length > 0 ? fixes : undefined,
    }
  }

  // Catch "ReferenceError: X is not defined" (#191) — the model references a
  // variable/function it never declared (e.g. renders `{sensorData}` or calls
  // `getDealsByStageData()` with no matching declaration). This is a runtime
  // crash the Babel parse can't catch. We FLAG rather than rewrite (there's no
  // safe automatic value to substitute); the caller's retry path re-generates
  // and RLHF logs it as a validation error. The check uses Babel scope analysis
  // and is deliberately conservative (lower-initial data idents only), so valid
  // hooks/components/icons/locals are never flagged. It runs on BOTH paths —
  // an undefined data reference crashes regardless of whether imports are
  // stripped, so importsStripped does NOT suppress it (unlike the #76 check).
  const undefRef = findUndefinedReferences(fixedCode)
  if (undefRef) {
    const errorMessage = `Reference to undefined variable '${undefRef}' — declare it or remove the reference.`
    console.error('❌ Code validation failed (undefined reference):', undefRef)
    return {
      valid: false,
      error: errorMessage,
      code: fixedCode,
      autoFixed: fixes.length > 0,
      fixes: fixes.length > 0 ? fixes : undefined,
    }
  }

  // Catch `await` used inside a non-async nested function (#1963) — a hard
  // SyntaxError in Sandpack's strict bundler that this file's own
  // `allowAwaitOutsideFunction: true` parse option (needed for legitimate
  // module-top-level await) structurally can't catch, since it disables
  // the async-function check for the whole file, not just the top level.
  // Runs on both paths, same as the undefined-reference check above — this
  // is a real crash either way, not an artifact of import stripping.
  if (findAwaitOutsideAsyncFunction(fixedCode)) {
    const errorMessage =
      "'await' is only allowed within async functions — a nested callback uses 'await' without being declared 'async'."
    console.error('❌ Code validation failed (await outside async function)')
    return {
      valid: false,
      error: errorMessage,
      code: fixedCode,
      autoFixed: fixes.length > 0,
      fixes: fixes.length > 0 ? fixes : undefined,
    }
  }

  // CRITICAL: Instead of strict validation, just return the auto-fixed code as valid
  // The browser's Babel transformer is more lenient and will handle minor syntax issues
  // This prevents false positives from blocking valid code

  // Only do a basic check for catastrophic syntax errors
  try {
    // Quick validation with error recovery
    parse(fixedCode, {
      sourceType: 'module',
      plugins: ['jsx', 'typescript'],
      errorRecovery: true,
      strictMode: false,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowSuperOutsideMethod: true,
    })

    // The errorRecovery parse passed. Sandpack (the real runtime) uses a STRICT
    // transform, so run a second strict parse to catch a narrow class of errors
    // that errorRecovery hides but Sandpack rejects — chiefly malformed ternaries
    // (stray `;` splitting `?:`) that render as "Something went wrong". Only these
    // specific errors are rejected, so JSX-recoverable cases still pass (builder#64).
    try {
      parse(fixedCode, {
        sourceType: 'module',
        plugins: ['jsx', 'typescript'],
        errorRecovery: false,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowSuperOutsideMethod: true,
      })
    } catch (strictError) {
      const strictMsg =
        strictError instanceof Error ? strictError.message.replace(/\(\d+:\d+\)/, '').trim() : ''
      const s = strictMsg.toLowerCase()
      // The errorRecovery parse already passed, so the code is *mostly* well
      // formed. If the STRICT parse now trips on an "unexpected token", that is
      // a hard error Sandpack (which parses strictly) will also throw — e.g. a
      // stray `;` splitting a ternary or after `=> (`. Reject so the retry path
      // re-generates. "missing semicolon" is a benign recovery hint Sandpack
      // tolerates, so it's explicitly excluded (builder#64).
      const isSandpackFatal =
        s.includes('unexpected token') && !s.includes('missing semicolon')
      // lenient: the /preview/[id] Babel renderer now parses with errorRecovery,
      // so it can render code that only trips the STRICT (Sandpack) parse. Don't
      // reject those on the preview path — the errorRecovery parse already
      // passed, so the renderer will handle it. (Sandpack path stays strict.)
      if (isSandpackFatal && !opts.lenient) {
        console.error('❌ Code validation failed (strict parse — Sandpack-fatal):', strictMsg)
        return {
          valid: false,
          error: strictMsg,
          code: fixedCode,
          autoFixed: fixes.length > 0,
          fixes: fixes.length > 0 ? fixes : undefined,
        }
      }
      // Any other strict-only error: let it through (browser/Sandpack Babel is
      // lenient enough), preserving the original permissive behavior.
    }

    // Success - return fixed code
    return {
      valid: true,
      code: fixedCode,
      autoFixed: fixes.length > 0,
      fixes: fixes.length > 0 ? fixes : undefined,
    }
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'Unknown syntax error'
    const errorMessage = rawMessage.replace(/\(\d+:\d+\)/, '').trim()

    // Preserve the parser's line:col + the offending source line so the retry can
    // point the model at the EXACT spot (#306: generic "Unexpected token" gave the
    // repair loop nothing to work with, so it kept failing on big complex apps).
    // Babel puts location on err.loc {line,column} and in the message as "(L:C)".
    const loc: { line?: number; column?: number } = (error as any)?.loc || {}
    const locMatch = rawMessage.match(/\((\d+):(\d+)\)/)
    const line = loc.line ?? (locMatch ? parseInt(locMatch[1], 10) : undefined)
    const column = loc.column ?? (locMatch ? parseInt(locMatch[2], 10) : undefined)
    let errorWithLocation = errorMessage
    if (line !== undefined) {
      const srcLines = fixedCode.split('\n')
      const offending = srcLines[line - 1] ?? ''
      errorWithLocation =
        `${errorMessage} at line ${line}${column !== undefined ? `, column ${column}` : ''}` +
        (offending ? `\nThe problem is on this line:\n${offending.trim().slice(0, 200)}` : '')
    }

    // Check if it's a CATASTROPHIC error that will definitely break in browser
    const errorLower = errorMessage.toLowerCase()

    // The runtime is Sandpack (@babel/standalone, strict) — not the old lenient
    // browser-Babel path — so a hard parse error here WILL break the preview.
    // Reject the definite-fatal families so the caller's retry re-generates and
    // RLHF logs validation_error instead of a false 'success' (builder#64).
    const isCatastrophicError =
      errorLower.includes('unexpected end of file') ||
      errorLower.includes('unexpected eof') ||
      errorLower.includes('unterminated string') ||
      errorLower.includes('unterminated template') ||
      // Truncated / incomplete generated code (builder#79): a code stream that was
      // cut off mid-render leaves JSX open and dangling closers (e.g. tangle ended
      // with "<div>\n));\n}\n}"). Babel reports these as "Unterminated JSX
      // contents" / "Unexpected closing tag" / "Expected corresponding JSX closing
      // tag". errorRecovery does NOT recover them (verified) — the real Babel
      // runtime throws the same, blanking the preview or firing the ErrorBoundary
      // ("ErrorBoundary is not defined" surfaced downstream). Reject so the retry
      // path re-generates instead of shipping a truncated app.
      errorLower.includes('unterminated jsx') ||
      errorLower.includes('unexpected closing tag') ||
      errorLower.includes('expected corresponding jsx closing tag') ||
      errorLower.includes('unterminated comment') ||
      errorLower.includes('unterminated regexp') ||
      // "unexpected token" from a full parse failure is Sandpack-fatal (stray
      // `;` in a ternary, `=> (;`, etc.). The benign "missing semicolon"
      // recovery hint is a different message and is not matched here.
      errorLower.includes('unexpected token')

    if (isCatastrophicError) {
      // This will definitely fail in browser - report error
      console.error('❌ Code validation failed (catastrophic):', errorWithLocation)
      return {
        valid: false,
        error: errorWithLocation,
        code: fixedCode,
        autoFixed: fixes.length > 0,
        fixes: fixes.length > 0 ? fixes : undefined,
      }
    }

    // All other errors: treat as warnings and allow them through
    // Browser Babel is more lenient and will often handle these successfully
    console.warn('⚠️ Minor syntax warning (treating as valid):', errorMessage)
    return {
      valid: true,
      code: fixedCode,
      autoFixed: fixes.length > 0,
      fixes: fixes.length > 0 ? fixes : undefined,
    }
  }
}

/**
 * Blank out quoted-string / template-literal content and `/* *\/` block
 * comments (length-preserving: each masked char becomes a space, newlines
 * kept) while leaving `//` line comments untouched — a genuine
 * `// --- FILE:` marker IS a line comment, so masking line comments too
 * would make this indistinguishable from a single-file response. Guards
 * extractCodeFromMarkdown's multi-file-detection test below. Reuses this
 * file's existing string/template boundary scanners.
 *
 * `content` here is the RAW markdown-wrapped response — prose AND fenced
 * code — not bare JS, which rules out running the plain JS string/template
 * scanner over the whole thing: ordinary prose routinely contains an
 * unpaired apostrophe (a contraction like "Here's"), which would be
 * mistaken for the start of a string literal and desync every quote pairing
 * after it (including the real decoy's own quotes), masking the WRONG
 * span and leaving the decoy text exposed. So masking only applies INSIDE
 * a ``` fence (tracked via `inFence`, toggled on each fence delimiter,
 * itself passed through unchanged) — prose outside any fence is passed
 * through completely untouched, exactly where the real decoy risk (a
 * string/template/comment inside someone's generated CODE) can actually
 * occur.
 */
function maskForMarkdownFileMarkerScan(content: string): string {
  let out = ''
  let i = 0
  let inFence = false
  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]

    if (ch === '`') {
      let runEnd = i
      while (content[runEnd] === '`') runEnd++
      if (runEnd - i >= 3) {
        // A markdown fence delimiter (open or close) — pass through
        // unchanged and toggle whether we're inside a fence.
        out += content.slice(i, runEnd)
        i = runEnd
        inFence = !inFence
        continue
      }
      if (!inFence) {
        // A stray backtick in prose, outside any fence — not JS.
        out += ch
        i++
        continue
      }
      const end = findTemplateLiteralEndInDestructureCheck(content, i)
      const realEnd = end === -1 ? content.length - 1 : end
      out += content.slice(i, realEnd + 1).replace(/[^\n]/g, ' ')
      i = realEnd + 1
      continue
    }

    if (!inFence) {
      // Plain prose outside any fence — never mistake its punctuation for
      // JS string/comment syntax.
      out += ch
      i++
      continue
    }

    if (ch === '"' || ch === "'") {
      // #2034/#2053-class guard — see resolveStringOpen's doc. Needed even
      // though prose OUTSIDE a fence is already passed through untouched
      // above: a generated-app ```tsx fence's JSX text routinely contains
      // the same contractions, and this branch only runs INSIDE a fence.
      const resolved = resolveStringOpen(content, i, ch)
      if (resolved === null) { out += ch; i++; continue }
      const realEnd = resolved.end === -1 ? content.length - 1 : resolved.end
      out += content.slice(i, realEnd + 1).replace(/[^\n]/g, ' ')
      i = realEnd + 1
      continue
    }
    if (ch === '/' && next === '*') {
      let end = content.indexOf('*/', i + 2)
      end = end === -1 ? content.length : end + 2
      out += content.slice(i, Math.min(end, content.length)).replace(/[^\n]/g, ' ')
      i = Math.min(end, content.length)
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Extract code block from markdown-wrapped code
 * Handles code wrapped in ```jsx, ```javascript, or ```tsx blocks
 * Also handles malformed wrappers like ""`jsx, ```jsx", etc.
 */
export function extractCodeFromMarkdown(content: string): string {
  // MULTI-FILE (#296): when the model emits `// --- FILE: … ---` markers (a real
  // multi-file app), the whole thing may be split across MANY ```jsx fences. The
  // single-fence regex below would return only the FIRST file (a ~1KB App.tsx
  // shell), silently discarding 95% of a complex app — the #1 cause of shallow,
  // non-interactive complex builds. When markers are present, return the full
  // content with the fences stripped so validation/preview see the ENTIRE app.
  //
  // Real bug (this loop's overnight comment/string-blindness sweep): this
  // test used to run directly against the RAW `content`, with zero awareness
  // of a marker-shaped substring sitting inside a quoted string, backtick
  // template literal, or block comment belonging to a SINGLE fenced file
  // (e.g. a string literal demoing this project's own multi-file convention,
  // like `const note = '// --- FILE: App.tsx'`). A decoy there made a normal,
  // single-fence response take the "strip all ``` markers, return the whole
  // response" branch instead of extracting just the fenced code — so any
  // natural-language preamble/trailing commentary around the fence rode
  // along as part of the "code" and failed to parse, even though the single
  // file itself was perfectly valid. Scanning a masked view (strings/
  // templates/block comments blanked, `//` line comments left alone since a
  // real marker IS one) fixes it without disturbing real multi-file markers.
  if (/\/\/\s*---\s*FILE:/.test(maskForMarkdownFileMarkerScan(content))) {
    return content
      // strip opening ```lang fences and closing ``` fences, keep the code
      .replace(/```(?:jsx|javascript|tsx|js|ts|react|typescript)?\s*\n?/gi, '')
      .replace(/\n?```/g, '')
      .trim()
  }

  // Try proper markdown code blocks first.
  //
  // A markdown fence delimiter is a BLOCK-level construct (CommonMark): it
  // must start at the beginning of a line, with at most a few spaces of
  // leading indentation -- never prefixed by other text. The previous lazy
  // /```lang?\n([\s\S]*?)```/ regex ignored this and happily matched the
  // FIRST "```" found anywhere as the close -- including a decoy ```
  // pair sitting inside the real component's own JSDoc @example block (a
  // routine thing for a docs/SDK-style generated component to include).
  // Same bug class as #2004's lib/sandbox-builder.ts stripMarkdownFence:
  // the decoy's lines are prefixed by `" * "` (JSDoc continuation), so they
  // never actually start at column 0 -- but the old regex didn't check
  // that, so it matched the decoy's inner close and silently discarded the
  // real component declaration that followed it.
  //
  // Fix: require the opening fence to start a line, then take the LAST
  // real (line-starting) closing fence in the content -- not the first
  // "```" found anywhere -- so a decoy pair fully nested inside the real
  // code is skipped over rather than terminating the extraction early.
  const openFenceRe = /(?:^|\n)[ \t]{0,3}```(?:jsx|javascript|tsx|js|ts|react)?[ \t]*\n/
  const openMatch = content.match(openFenceRe)

  if (openMatch) {
    const bodyStart = openMatch.index! + openMatch[0].length
    const closeFenceRe = /\n[ \t]{0,3}```[ \t]*(?=\n|$)/g
    closeFenceRe.lastIndex = bodyStart
    let lastClose: RegExpExecArray | null = null
    let cm: RegExpExecArray | null
    while ((cm = closeFenceRe.exec(content))) lastClose = cm
    if (lastClose) {
      return content.slice(bodyStart, lastClose.index).trim()
    }
  }

  // If no proper markdown found, aggressively clean malformed wrappers
  // Claude sometimes returns: ""`jsx, "`jsx, ```jsx", "```jsx, etc.
  let cleaned = content
    // Remove ALL combinations of quotes/backticks + language identifiers at start
    .replace(/^[\s\n\r]*["'`]{1,10}(?:jsx|javascript|tsx|ts|js|react)?[\s\n\r]*/gi, '')
    // Remove ALL combinations of quotes/backticks at end
    .replace(/[\s\n\r]*["'`]{1,10}[\s\n\r]*$/gi, '')
    // Remove any remaining weird leading characters before 'function' or 'const'
    .replace(/^[^a-zA-Z/\s]+(function|const|import|export)/i, '$1')
    .trim()

  // Return cleaned content
  return cleaned
}

/**
 * Validate code and extract from markdown if needed
 *
 * @param rawContent - Raw content from LLAMA (may include markdown)
 * @returns Validation result with extracted code
 */
export function validateGeneratedCode(rawContent: string): ValidationResult {
  // Extract code from markdown wrapper
  const code = extractCodeFromMarkdown(rawContent)

  // Validate the extracted code
  return validateJavaScriptCode(code)
}

/**
 * Result of the pre-deploy PARSE GATE (builder#77).
 */
export interface ParseGateResult {
  /** True when the app is renderable and safe to mark ready / deploy. */
  ok: boolean
  /** Machine-readable reason when ok === false (for honest UI + RLHF logging). */
  reason?:
    | 'empty'
    | 'no_renderable_code'
    | 'no_renderable_component'
    | 'syntax_error'
    | 'duplicate_declaration'
    | 'unresolved_component'
    | 'object_as_child'
    | 'undefined_reference'
    | 'missing_local_import'
    | 'missing_hook_import'
    | 'truncated_file'
    | 'duplicate_landmark'
    | 'generated_tests_failed'
    | 'unedited_scaffold'
  /** Human-readable error (the validator's message), when ok === false. */
  error?: string
}

/**
 * PRE-SAVE / PRE-DEPLOY PARSE GATE (builder#77).
 *
 * The single, authoritative "is this generated app safe to mark ready / register /
 * deploy?" check. Before the "quad" fix, a slug could be registered + deployed to
 * its wildcard host with code that fails to parse (or references a hallucinated
 * component) — users then saw a Syntax-Error panel or an empty frame instead of a
 * working app. This gate is the hard stop: run it at the "mark ready" seam
 * (register-app / deploy) and, if it fails, DO NOT mark the app ready — surface an
 * honest "generation failed, retrying" state instead of shipping a broken app.
 *
 * It reuses the exact same static analysis the generation path uses
 * (validateJavaScriptCode with imports NOT stripped and NOT lenient — the strict,
 * Sandpack-fatal configuration), so the gate rejects precisely the class of defect
 * that breaks the real preview runtime:
 *   - hard syntax errors (Unexpected token / unterminated string / EOF)
 *   - duplicate top-level declarations
 *   - hallucinated components used-but-not-defined (the quad "MessageCircle"/#76 class)
 *   - objects rendered as React children (#184)
 *   - undefined variable references (#191)
 *
 * The input is the RAW stored preview content (markdown / multi-file blob / raw
 * code) — it extracts the renderable code the same way the preview renderer does,
 * so the gate's verdict matches what the browser will actually try to run.
 *
 * DELIBERATELY MIRRORS the preview renderer's extraction so a false "ok:false"
 * (which would wrongly block a valid app) is avoided: empty/non-code content is
 * reported as no_renderable_code (its own honest state), never as a syntax error.
 */
export function isRenderable(rawContent: string): ParseGateResult {
  const content = (rawContent || '').trim()
  if (!content) return { ok: false, reason: 'empty', error: 'No generated content' }

  // Extract the renderable code exactly as the preview renderer does: prefer a
  // multi-file main file, then a markdown code block, else the raw content.
  const code = extractRenderableCode(content)

  // Must contain actual code (matches the /api/preview "No renderable code found"
  // guard) — otherwise there is nothing to parse and it's not a syntax failure.
  if (!/function\s|const\s|return\b/.test(code)) {
    return { ok: false, reason: 'no_renderable_code', error: 'No renderable code found' }
  }

  // builder#82: the code parses as *code*, but does it contain a renderable ROOT
  // component the preview runtime can identify? A truncated / component-less app
  // (e.g. only helper functions, or a default export that got cut off) would slip
  // past the code check above and then show "Component Not Found" at preview time.
  // Reject it here — the same robust detection the renderer uses — so the caller
  // regenerates instead of shipping an app that can't render.
  if (detectRootComponent(code).name === null) {
    return {
      ok: false,
      reason: 'no_renderable_component',
      error: 'No renderable default export or component found',
    }
  }

  // Run the FULL strict validation (imports NOT stripped → keeps #76 unresolved-
  // component coverage; NOT lenient → keeps Sandpack-fatal syntax coverage).
  const result = validateJavaScriptCode(code, { importsStripped: false, lenient: false })
  if (result.valid) return { ok: true }

  // Map the validator's error message to a machine-readable reason.
  const msg = result.error || 'Validation failed'
  const lower = msg.toLowerCase()
  let reason: ParseGateResult['reason'] = 'syntax_error'
  if (lower.includes('has already been declared')) reason = 'duplicate_declaration'
  else if (lower.includes('element type is invalid')) reason = 'unresolved_component'
  else if (lower.includes('not valid as a react child')) reason = 'object_as_child'
  else if (lower.includes('undefined variable')) reason = 'undefined_reference'

  return { ok: false, reason, error: msg }
}

/**
 * Length-preserving mask of string/template-literal content AND `/* *\/`
 * block comments — deliberately NOT `//` line comments, unlike this file's
 * other mask* helpers. Built for extractRenderableCode's FILE_MARKER split
 * below (#1962): that marker (`// --- FILE: path ---`) IS ITSELF a `//`
 * line comment, so a mask that also blanks line comments would hide every
 * REAL marker exactly as effectively as it hides a decoy one, making it
 * impossible to tell them apart. Hiding only strings/templates/block
 * comments still defeats a decoy marker sitting inside one of those (the
 * actual real-world shape — a `<pre>`/syntax-highlighted code sample, or a
 * backtick template literal demoing this project's own multi-file
 * convention), while leaving every genuine top-level marker intact to
 * match against.
 */
function maskStringsAndBlockCommentsOnly(code: string): string {
  let out = ''
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'") {
      // #2034/#2053-class guard — see resolveStringOpen's doc.
      const resolved = resolveStringOpen(code, i, ch)
      if (resolved === null) { out += ch; i++; continue }
      const realEnd = resolved.end === -1 ? code.length - 1 : resolved.end
      out += code.slice(i, realEnd + 1).replace(/[^\n]/g, ' ')
      i = realEnd + 1
      continue
    }
    if (ch === '`') {
      const end = findTemplateLiteralEndInDestructureCheck(code, i)
      const realEnd = end === -1 ? code.length - 1 : end
      out += code.slice(i, realEnd + 1).replace(/[^\n]/g, ' ')
      i = realEnd + 1
      continue
    }
    if (ch === '/' && next === '*') {
      const closeIdx = code.indexOf('*/', i + 2)
      const stop = closeIdx === -1 ? code.length : closeIdx + 2
      out += code.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Extract the renderable component code from raw stored preview content, mirroring
 * the extraction in app/api/preview/[id]/route.ts so the parse gate parses the SAME
 * code the preview renderer will run. Handles multi-file blobs (// --- FILE: ---),
 * markdown code fences, and raw code. Exported so the gate and any caller stay in
 * lockstep with the renderer.
 */
export function extractRenderableCode(content: string): string {
  // Multi-file output — pick App.tsx, else the largest file with a component.
  //
  // #1962: this used to call `content.includes('// --- FILE:')` and
  // `content.split(/\/\/\s*---\s*FILE:\s*/i)` directly against the raw,
  // unmasked content — a 4th, independent FILE_MARKER call site with the
  // same bug class as #1933/#1939/#1949, just not caught by any of their
  // individual fixes (each covers a different file). A generated landing
  // page displaying this project's own multi-file convention as example
  // text (e.g. an SDK/docs-style product page showing `// --- FILE:
  // src/App.tsx ---` inside a <pre>/syntax-highlighted code sample, or
  // inside a backtick template literal) gets its decoy mistaken for a real
  // file boundary, so the App.tsx-name/largest-file heuristics below pick
  // the wrong "file" and feed corrupted content into validation/repair.
  // Locate real marker positions in `maskStringsAndBlockCommentsOnly(content)`
  // — deliberately NOT a mask that also blanks `//` line comments: the real
  // marker IS itself a `//` line comment, so blanking those too would hide
  // every real marker exactly as effectively as it hides a decoy, making
  // this check unable to tell them apart. Masking only strings/template
  // literals/block comments still hides the decoy case (it lives inside
  // one of those), while leaving every real top-level marker line intact
  // to match against. Then split the ORIGINAL content at those verified
  // offsets so real file contents (including their own genuine quoted/
  // templated strings) survive intact.
  const maskedForFileSplit = maskStringsAndBlockCommentsOnly(content)
  if (/\/\/\s*---\s*FILE:\s*/i.test(maskedForFileSplit)) {
    const splitRe = /\/\/\s*---\s*FILE:\s*/gi
    const files: string[] = []
    let lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = splitRe.exec(maskedForFileSplit))) {
      files.push(content.slice(lastIndex, m.index))
      lastIndex = m.index + m[0].length
    }
    files.push(content.slice(lastIndex))
    let mainFile = files.find((f) => /^src\/App\.tsx|^App\.tsx/i.test(f.trim()))
    if (!mainFile) {
      let bestFile = ''
      let bestSize = 0
      for (const f of files) {
        const fileContent = f.replace(/^.*?---\s*\n?/, '').trim()
        if (
          fileContent.length > bestSize &&
          (fileContent.includes('function ') || fileContent.includes('const ')) &&
          fileContent.includes('return')
        ) {
          bestFile = f
          bestSize = fileContent.length
        }
      }
      if (bestFile) mainFile = bestFile
    }
    if (!mainFile && files.length > 1) mainFile = files[1]
    if (mainFile) return mainFile.replace(/^.*?---\s*\n?/, '').trim()
  }

  // Markdown code block (decoy-nested-fence-aware — see extractSingleFencedCode).
  const fenced = extractSingleFencedCode(content)
  if (fenced !== null) return fenced

  // Raw content — strip stray quote/backtick wrappers.
  return content
    .replace(/^[\s\n\r]*["'`]{1,10}(?:jsx|javascript|tsx|ts|js|react)?[\s\n\r]*/gi, '')
    .replace(/[\s\n\r]*["'`]{1,10}[\s\n\r]*$/gi, '')
    .trim()
}
