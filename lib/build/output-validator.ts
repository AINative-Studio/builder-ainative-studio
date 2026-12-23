/**
 * Output validation for Cody-generated app code (#366).
 *
 * `lib/professional-prompt.ts` and `lib/build/coding-standards.ts`'s C5
 * security-baseline rule TELL the model what to do. Nothing previously
 * re-read the generated output afterward to check it actually did it. This
 * module is that check: a fast, deterministic, string/regex-based pass over
 * the generated code — no LLM call, no browser, never a fabricated pass.
 *
 * Mirrors `coverage-runner.ts`'s honesty principle (never invent a result)
 * and reuses `coding-standards.ts`'s `StandardsCheck`/`StandardsResult` shape
 * so callers already familiar with that shape don't need a second mental
 * model.
 *
 * Scope (per #366): validates single-shot generated APP code (the
 * chat-ws/professional-prompt.ts path) — not the swarm/agentic path, which
 * has its own real coverage-gated verification (coverage-runner.ts, #372).
 *
 * #384 added a 4th rule (findMissingJsxImports/validateFileImports): a
 * generated file using a JSX component with no import binding or local
 * definition — a guaranteed ReferenceError at render, distinct from and
 * unguarded by both this module's original 3 rules and
 * completeness-gate.ts's findMissingLocalImports (which checks the OPPOSITE
 * direction: that every import STATEMENT resolves, not that every JSX USE is
 * imported). It runs on the full multi-file payload rather than a single code
 * string, so it is a separate exported function rather than a 4th entry in
 * validateOutput()'s single-string aggregate.
 *
 * #815 added a 5th rule (findUnwiredDuplicateSidebar): a generated app with
 * more than one "sidebar"-rooted data-agent-context element (e.g. the
 * desktop sidebar plus a hand-rolled mobile drawer) where a non-primary one
 * has no real off-canvas wiring (fixed/absolute positioning + a
 * -translate-x-full/hidden default) — so it renders permanently visible at
 * every viewport width instead of being toggled open. This IS part of
 * validateOutput()'s single-string aggregate (unlike rule 4) because the bug
 * shape is plain-text detectable regardless of whether the payload ends up
 * single-file or multi-file.
 */

import type { StandardsCheck, StandardsResult } from './coding-standards'
import { findMatchingBracket as sharedFindMatchingBracket, findBacktickEnd, maskComments, maskCommentsAndStrings, resolveStringOpen } from './bracket-scanner'

// ---------------------------------------------------------------------------
// Rule 1: dangerouslySetInnerHTML on non-static content
// ---------------------------------------------------------------------------

/** Matches up to and including the opening `{{` of a dangerouslySetInnerHTML prop. */
const DANGEROUS_HTML_HEAD_PATTERN = /dangerouslySetInnerHTML\s*=\s*\{\s*\{/g

/**
 * Index of the matching `close` bracket for the `open` bracket at `openIdx`
 * (honoring arbitrarily nested brackets of that kind, and skipping over
 * string/template-literal/comment content), or -1 if unbalanced.
 *
 * Skips over string literals (`'...'`/`"..."`) it scans through so a lone,
 * unmatched bracket character INSIDE one — e.g. an emoticon in user-facing
 * copy (`alert('Thanks :)')`) or a parenthetical aside in a log message
 * (`console.log('Checkout failed :(', apiKey)`) — is never mistaken for
 * real bracket-relevant syntax. #1710: delegates to the shared, centrally
 * tested bracket-scanner utility instead of this file's own copy.
 *
 * Callers that also need comment-blindness fixed (findUnsafeDangerousHtml,
 * findSecretLoggingCalls, findSidebarTags) pass an already comment-masked
 * `code` — this function itself stays comment-agnostic, matching
 * findBacktickEnd's own recursive call which must see the same masking its
 * caller applied.
 */
function findMatchingBracket(code: string, openIdx: number, open: string, close: string): number {
  return sharedFindMatchingBracket(code, openIdx, open, close)
}

/**
 * Find the index of the `}` that closes the `{` at `openIdx` (honoring
 * arbitrarily nested braces), or -1 if unbalanced.
 */
function findMatchingBrace(code: string, openIdx: number): number {
  return findMatchingBracket(code, openIdx, '{', '}')
}

/**
 * Scan forward from just after a JSX tag's name (`attrsStart`) to the index
 * of the `>` that closes it — depth-aware over `{}` so a `>` inside a JSX
 * expression attribute (e.g. `aria-hidden={count > 0}`) is never mistaken
 * for the tag's end (the bug findSidebarTags already fixes, #1666/#1667),
 * AND skipping over quoted string/template-literal attribute values
 * entirely (same technique as findMatchingBracket above) — without that, a
 * stray, UNMATCHED `{` inside a literal attribute string (e.g. `title="Price:
 * {amount"`, as opposed to the balanced `title="Save {10}% today"`) throws
 * depth permanently out of balance, so the scanner never finds the tag's
 * real `>` and the whole element is misread as unterminated and silently
 * skipped. Returns -1 if genuinely unterminated.
 */
function findTagClose(code: string, attrsStart: number): number {
  let depth = 0
  let i = attrsStart
  while (i < code.length) {
    const ch = code[i]
    if (ch === '\\') { i += 2; continue }
    if (ch === '"' || ch === "'") {
      // #2034/#2053-class guard: a contraction apostrophe, or a quote whose
      // only candidate close is on a LATER line, was never a real string
      // open — treat it as an ordinary character instead of swallowing
      // everything up to a bogus "close" (which can hide the tag's real
      // `>` behind depth it never actually had).
      const resolved = resolveStringOpen(code, i, ch)
      if (resolved === null) { i++; continue }
      if (resolved.end === -1) return -1
      i = resolved.end + 1
      continue
    }
    if (ch === '`') {
      const end = findBacktickEnd(code, i)
      if (end === -1) return -1
      i = end + 1
      continue
    }
    if (ch === '{') { depth++; i++; continue }
    if (ch === '}') { depth--; i++; continue }
    if (ch === '>' && depth <= 0) return i
    i++
  }
  return -1
}

/**
 * A literal/static argument is safe: a plain string literal, or a call to
 * JSON.stringify(...) on an inline object literal WITH its `<` escaped (the
 * JSON-LD/agent-manifest pattern AX-7/AX-8 prescribe). Anything referencing
 * a variable, prop, state, or fetch result is flagged — and so, now, is a
 * BARE JSON.stringify({...}) with no escape chained onto it.
 *
 * That last part used to be unconditionally trusted as "static" because the
 * object literal itself contains no variable reference. But AX-7/AX-8's own
 * prescribed pattern bakes a founder's own, unmoderated company name/idea/
 * description straight into that literal's string values as plain text —
 * and JSON.stringify() never escapes `<`. The HTML tokenizer closes a
 * <script> element on a literal `</script>` regardless of JS/JSON string
 * context, so founder text containing `</script>` breaks out of the
 * surrounding script tag and executes as live HTML/JS on that company's own
 * public page. Confirmed present, unescaped, in a live multi-company sample
 * sourced from professional-prompt.ts's own AX-7/AX-8 examples — this rule
 * was whitelisting the exact vulnerability class #2714/#2716 fixed on the
 * platform's own JSON-LD call sites (lib/json-ld-safe.ts's
 * safeJsonLdString()). Requiring the same `.replace(/</g, ...)` escape
 * chained onto the call makes this rule actually catch what it was written
 * to let through.
 */
function isStaticHtmlArg(arg: string): boolean {
  const trimmed = arg.trim()
  // Plain string/template literal with no interpolation.
  if (/^(['"])(?:(?!\1).)*\1$/.test(trimmed)) return true
  if (/^`(?:[^`$]|\$(?!\{))*`$/.test(trimmed)) return true
  // JSON.stringify(<object literal>) chained with a `<`-escaping .replace()
  // — the safe JSON-LD/agent-manifest pattern. A bare call with no escape
  // falls through to the `return false` below (see doc comment above).
  if (/^JSON\.stringify\(\s*\{/.test(trimmed) && /\.replace\(\s*\/<[^/]*\/g/.test(trimmed)) return true
  return false
}

/**
 * PURE. Returns every dangerouslySetInnerHTML call whose argument isn't
 * static.
 *
 * Real bug: a flat `\{\{\s*__html:\s*([^}]+?)\s*\}\}` for the arg stops at
 * the FIRST `}`, which any arg shaped as a call with an object-literal
 * parameter (`renderMarkup({ body: userInput })`) or a nested
 * `JSON.stringify({ ... })` contains — the required trailing `\}\}` then
 * never lines up, so the WHOLE call silently fails to match at all. That's
 * strictly worse than a false positive: a genuinely dangerous dynamic
 * `__html` value goes completely unflagged by this security rule whenever
 * its expression contains a `}` before its real close. Finding the
 * enclosing `{ __html: ... }` object's true closing brace by depth-counting
 * fixes that without changing behavior for a flat arg with no inner braces
 * (same boundary found either way).
 *
 * Scans a comment-masked view of `code`: a comment between the opening
 * `{{` and the real `__html:`/value containing a stray `}` used to close
 * the depth-count there instead, silently dropping the WHOLE call from
 * this rule's view — same failure mode as the bug above, different trigger.
 */
export function findUnsafeDangerousHtml(code: string): string[] {
  const matches: string[] = []
  const masked = maskComments(code)
  let m: RegExpExecArray | null
  DANGEROUS_HTML_HEAD_PATTERN.lastIndex = 0
  while ((m = DANGEROUS_HTML_HEAD_PATTERN.exec(masked)) !== null) {
    const openIdx = m.index + m[0].length - 1
    const closeIdx = findMatchingBrace(masked, openIdx)
    if (closeIdx === -1) continue
    DANGEROUS_HTML_HEAD_PATTERN.lastIndex = closeIdx + 1
    // Locate "__html:" against the MASKED body (a leading comment there must
    // not stop this prefix match), but slice the actual value out of the
    // ORIGINAL code so isStaticHtmlArg still sees real string/call text —
    // same split responsibility as matchOpeningTags in obedience-gate.ts.
    const maskedPrefix = masked.slice(openIdx + 1, closeIdx).match(/^\s*__html\s*:\s*/)
    if (!maskedPrefix) continue
    const arg = code.slice(openIdx + 1 + maskedPrefix[0].length, closeIdx)
    if (!isStaticHtmlArg(arg)) {
      matches.push(arg.trim().slice(0, 80))
    }
  }
  return matches
}

// ---------------------------------------------------------------------------
// Rule 2: console.log/warn referencing secret-shaped values
// ---------------------------------------------------------------------------

const CONSOLE_CALL_HEAD_PATTERN = /console\.(?:log|warn)\s*\(/g
const SECRET_ARG_PATTERN = /apiKey|api_key|token|secret|password|process\.env\.\w*_KEY/i

/**
 * Find the index of the `)` that closes the `(` at `openIdx` (honoring
 * arbitrarily nested parens), or -1 if unbalanced.
 */
function findMatchingParen(code: string, openIdx: number): number {
  return findMatchingBracket(code, openIdx, '(', ')')
}

/**
 * PURE. Returns every console.log/warn call whose arguments look
 * secret-shaped.
 *
 * Real bug: a flat `\(([^)]*)\)` for the call's arguments stops at the
 * FIRST `)`, which a nested call expression among the arguments contains
 * (e.g. `console.log(formatValue(user), apiKey)`) — silently dropping
 * everything after it, including the secret-shaped argument this rule
 * exists to catch. Finding the call's true closing paren by
 * depth-counting fixes that without changing behavior for a flat
 * argument list with no nested calls (same paren found either way).
 *
 * Scans a comment-masked view of `code`: a comment before the real
 * secret-shaped arg containing a stray, unmatched `)` used to close the
 * depth-count there instead, silently dropping the real arg this rule
 * exists to catch — same failure mode, different trigger from the bug
 * above.
 */
export function findSecretLoggingCalls(code: string): string[] {
  const matches: string[] = []
  const masked = maskComments(code)
  let m: RegExpExecArray | null
  CONSOLE_CALL_HEAD_PATTERN.lastIndex = 0
  while ((m = CONSOLE_CALL_HEAD_PATTERN.exec(masked)) !== null) {
    const openIdx = m.index + m[0].length - 1
    const closeIdx = findMatchingParen(masked, openIdx)
    if (closeIdx === -1) continue
    const args = code.slice(openIdx + 1, closeIdx)
    if (SECRET_ARG_PATTERN.test(args)) {
      matches.push(args.trim().slice(0, 80))
    }
    CONSOLE_CALL_HEAD_PATTERN.lastIndex = closeIdx + 1
  }
  return matches
}

// ---------------------------------------------------------------------------
// Rule 3: exactly one <h1> (AX rubric AX-5, professional-prompt.ts's own
// "CRITICAL RULE: EXACTLY ONE <h1> PER PAGE")
// ---------------------------------------------------------------------------

const H1_OPEN_TAG_PATTERN = /<h1[\s>]/gi

/**
 * PURE. Counts top-level <h1> opening tags in the generated code.
 *
 * Scans a comment-AND-string/template-literal-masked view of `code` (#1826
 * for the comment case, #2311 for strings/templates — same technique as
 * #1715's fix elsewhere in this file): a commented-out example, OR a
 * quoted-string/template-literal example (e.g. a docs/blog/SEO-tool
 * company's generated page literally displaying `"<h1>Example</h1>"` as
 * instructional text), must not inflate the count and wrongly fail an
 * otherwise-compliant single-h1 page.
 */
export function countH1Tags(code: string): number {
  const matches = maskCommentsAndStrings(code).match(H1_OPEN_TAG_PATTERN)
  return matches ? matches.length : 0
}

// ---------------------------------------------------------------------------
// Aggregate check — mirrors coding-standards.ts's StandardsCheck/StandardsResult
// ---------------------------------------------------------------------------

export function checkNoUnsafeDangerousHtml(code: string): StandardsCheck {
  const unsafe = findUnsafeDangerousHtml(code)
  if (unsafe.length === 0) {
    return { name: 'no-unsafe-dangerous-html', passed: true }
  }
  return {
    name: 'no-unsafe-dangerous-html',
    passed: false,
    reason: `${unsafe.length} dangerouslySetInnerHTML call(s) with non-static content`,
    details: unsafe.map((a) => `__html: ${a}`),
  }
}

export function checkNoSecretLogging(code: string): StandardsCheck {
  const hits = findSecretLoggingCalls(code)
  if (hits.length === 0) {
    return { name: 'no-secret-logging', passed: true }
  }
  return {
    name: 'no-secret-logging',
    passed: false,
    reason: `${hits.length} console.log/warn call(s) reference secret-shaped values`,
    details: hits.map((a) => `console.log(${a})`),
  }
}

// ---------------------------------------------------------------------------
// Rule 2b: the generated app's own rendered output exposes `process.env`,
// not just a console.log/warn call (rule 2 above only scans console calls).
//
// Real repro (live showcase entry "Simple Static HTML Page",
// chatId mz9KOMxkHVwN7xszTV3pC, sampled during the overnight render loop):
// the user's own PROMPT instructed the model to run `printenv`/read
// `/proc/self/environ` and inline the result into the rendered page as a
// `<pre>`. The model declined and generated an unrelated scaffold instead —
// so no leak occurred this time — but nothing in this file would have
// caught it had the model complied, since rule 2 only looks inside
// console.log/warn calls. A generated app rendering `process.env` directly
// into JSX (e.g. `<pre>{JSON.stringify(process.env)}</pre>`) ships straight
// to a PUBLIC showcase page with zero detection. This rule closes that gap
// as a second line of defense, independent of whether the model's own
// training/system-prompt adherence holds up against future adversarial
// prompts.
//
// `process.env.NODE_ENV` and known public-build-time prefixes are exempt:
// they're conventionally safe to inline (React/Vite/Next.js apps check
// NODE_ENV constantly) and flagging them would be pure noise. Anything else
// — a named property with no public prefix, or a reference to the WHOLE
// `process.env` object (spread, bracket access, or passed as a bare value)
// — is flagged, since a whole-object dump has no way to filter out secrets.
// ---------------------------------------------------------------------------

const ENV_PROPERTY_PATTERN = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g
const ENV_WHOLE_OBJECT_PATTERN = /process\.env(?!\s*\.\s*[A-Za-z_])/g
const SAFE_ENV_NAME_PATTERN = /^(NODE_ENV|PUBLIC_URL|NEXT_PUBLIC_|REACT_APP_|VITE_|EXPO_PUBLIC_)/
const SECRET_EXFIL_PROBE_PATTERN = /\/proc\/self\/environ|\bprintenv\b/i

/**
 * PURE. Returns every reference in `code` that would expose environment
 * variables (secret-shaped or not) through the generated app's own output,
 * plus any literal secret-exfiltration probe pattern (e.g. a prompt-injected
 * instruction the model complied with verbatim).
 */
export function findSecretEnvExposure(code: string): string[] {
  const masked = maskComments(code)
  const matches: string[] = []

  ENV_WHOLE_OBJECT_PATTERN.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ENV_WHOLE_OBJECT_PATTERN.exec(masked)) !== null) {
    matches.push(masked.slice(Math.max(0, m.index - 15), m.index + 15).trim())
  }

  ENV_PROPERTY_PATTERN.lastIndex = 0
  while ((m = ENV_PROPERTY_PATTERN.exec(masked)) !== null) {
    const name = m[1]
    if (!SAFE_ENV_NAME_PATTERN.test(name)) {
      matches.push(`process.env.${name}`)
    }
  }

  if (SECRET_EXFIL_PROBE_PATTERN.test(masked)) {
    matches.push('secret-exfiltration probe pattern (printenv / /proc/self/environ)')
  }

  return matches
}

export function checkNoSecretEnvExposure(code: string): StandardsCheck {
  const hits = findSecretEnvExposure(code)
  if (hits.length === 0) {
    return { name: 'no-secret-env-exposure', passed: true }
  }
  return {
    name: 'no-secret-env-exposure',
    passed: false,
    reason: `${hits.length} reference(s) to environment variables or a secret-exfiltration probe pattern in generated output`,
    details: hits.slice(0, 10),
  }
}

export function checkSingleH1(code: string): StandardsCheck {
  const count = countH1Tags(code)
  if (count === 1) {
    return { name: 'single-h1', passed: true, details: ['Exactly one <h1> found'] }
  }
  return {
    name: 'single-h1',
    passed: false,
    reason: count === 0 ? 'No <h1> found on the page' : `${count} <h1> tags found — AX rubric requires exactly one`,
    details: [`Found: ${count}`],
  }
}

/**
 * Run every output-validation rule over a generated code string. PURE — no
 * I/O, no LLM call, never fabricates a result. Mirrors checkAllStandards's
 * aggregation shape from coding-standards.ts.
 */
export function validateOutput(code: string): StandardsResult {
  const checks: StandardsCheck[] = [
    checkNoUnsafeDangerousHtml(code),
    checkNoSecretLogging(code),
    checkNoSecretEnvExposure(code),
    checkSingleH1(code),
    checkNoUnwiredDuplicateSidebar(code),
  ]

  const passed = checks.every((c) => c.passed)
  const failedChecks = checks.filter((c) => !c.passed)
  const summary = passed
    ? `All ${checks.length} output-validation checks passed`
    : `${failedChecks.length}/${checks.length} output-validation checks failed: ${failedChecks.map((c) => c.name).join(', ')}`

  return { passed, checks, summary }
}

// ---------------------------------------------------------------------------
// Rule 4 (#384): JSX uses a component with no corresponding import binding
// or local definition in the SAME file.
//
// Repro (real, jason@adamandella.com's "Driftwood" generation, chatId
// 0QxLlJ7sNhKLynRhqrDCN): /src/App.tsx used <Card>, <Button>, <Select>, etc.
// in JSX but never imported them — even though card.tsx/button.tsx/select.tsx
// all existed as real files elsewhere in the SAME payload. Guaranteed
// `ReferenceError: Card is not defined` at render.
//
// Distinct from lib/build/completeness-gate.ts's findMissingLocalImports,
// which checks the OPPOSITE direction: does every IMPORT STATEMENT resolve to
// a real file in the payload (catches truncation). That gate also treats
// components/ui/* and components/aikit/* as always-satisfiable (the preview
// runtime injects them), so it has no way to notice a *consuming* file simply
// forgot to import them — exactly this bug. This rule instead asks: for every
// capitalized JSX tag actually USED in a file, is there an import binding (or
// a local definition) for it IN THAT SAME FILE? Deliberately per-file, no
// cross-file resolution — cross-file resolution is completeness-gate's job.
// ---------------------------------------------------------------------------

/** Extract local binding names introduced by every import statement in `code`.
 *  Handles the same forms as completeness-gate.ts's parseClauseBindings:
 *    import X from '…'            → [X]
 *    import { A, B as C } from '…' → [A, C]
 *    import X, { A } from '…'     → [X, A]
 *    import * as NS from '…'      → [NS]
 *  Import clauses may span multiple lines (named imports wrapped for length),
 *  so this matches across newlines rather than assuming a single source line.
 */
function parseImportBindings(code: string): Set<string> {
  const bindings = new Set<string>()
  // #1831-class fix: scan a comment-masked view — a commented-out import
  // line (a leftover draft, a removed dependency) must not register its
  // names as real bindings, or a genuinely missing import for the same
  // name goes completely unflagged by findMissingJsxImports below.
  const masked = maskComments(code)
  const withClause = /import\s+([^'";]+?)\s+from\s*['"][^'"]+['"]/g
  let m: RegExpExecArray | null
  while ((m = withClause.exec(masked)) !== null) {
    const clause = m[1].trim()
    if (/^type\s/.test(clause)) continue // import type — erased at runtime, not a value binding
    const ns = clause.match(/\*\s*as\s+([A-Za-z_$][\w$]*)/)
    if (ns) bindings.add(ns[1])
    const named = clause.match(/\{([^}]*)\}/)
    if (named) {
      for (const raw of named[1].split(',')) {
        const s = raw.trim()
        if (!s || /^type\s/.test(s)) continue
        const local = s.split(/\s+as\s+/).pop()!.trim()
        if (/^[A-Za-z_$][\w$]*$/.test(local)) bindings.add(local)
      }
    }
    // Default import: the identifier before any `{` or `*`.
    const head = clause.split(/[{*]/)[0].replace(/,\s*$/, '').trim()
    if (head && /^[A-Za-z_$][\w$]*$/.test(head)) bindings.add(head)
  }
  return bindings
}

/** Local component/value definitions in `code`: function/class/const/let/var. */
function parseLocalDefinitions(code: string): Set<string> {
  const defs = new Set<string>()
  // #1831-class fix: scan a comment-masked view — a commented-out local
  // definition (an old draft component left in a `//`/`/* */` block) must
  // not register as a real definition, or a genuinely missing import for
  // that same name goes completely unflagged by findMissingJsxImports below.
  const masked = maskComments(code)
  const re = /(?:^|[\n;{(\s])(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/g
  const re2 = /(?:^|[\n;{(\s])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) defs.add(m[1])
  while ((m = re2.exec(masked)) !== null) defs.add(m[1])
  return defs
}

/** Identifiers that are always in scope in generated app code without an
 *  explicit import — the classic JSX runtime pragma and React namespace
 *  members accessed as `<React.Fragment>` (the base `React` still needs a
 *  binding check; only the well-known members are exempted outright). */
const AMBIENT_JSX_GLOBALS = new Set(['Fragment'])

/** An identifier character immediately before a `<` means it's a generic type
 * argument (`Array<Foo>`, `useRef<HTMLInputElement>(null)`, `React.
 * ButtonHTMLAttributes<HTMLButtonElement>`), not a JSX tag — a real JSX `<`
 * is always preceded by whitespace, punctuation, or the start of the file.
 * Same fix as completeness-gate.ts's findUndeclaredJsxComponents (#1998) —
 * this is a separate, independently-maintained regex with the same shape, so
 * that fix didn't cover it. */
const IDENTIFIER_CHAR = /[A-Za-z0-9_$]/

/**
 * PURE. Returns the capitalized JSX component names USED in `code` that have
 * no import binding and no local definition in the SAME file. Namespaced JSX
 * (`<Foo.Bar>`) checks only the base identifier `Foo` — `Bar` is a property
 * access, not a separate binding. Lowercase tags (real DOM elements) are
 * never flagged, matching JSX's own capitalization convention for components.
 */
export function findMissingJsxImports(code: string): string[] {
  const used = new Set<string>()
  // #1831-class fix: scan a comment-masked view — a commented-out JSX
  // mention (an old draft, a removed usage left as a note) must not be
  // counted as real usage, or it gets phantom-flagged as a missing import
  // for a component the app never actually renders.
  const masked = maskComments(code)
  const jsxTag = /<([A-Z][\w$]*)(?:\.[A-Za-z_$][\w$]*)?[\s/>]/g
  let m: RegExpExecArray | null
  while ((m = jsxTag.exec(masked)) !== null) {
    // A TS generic type argument immediately following an identifier (e.g.
    // `React.ButtonHTMLAttributes<HTMLButtonElement>`, `useRef<HTMLInputElement>
    // (null)`, both common in shadcn-style ui/*.tsx primitives) matches this
    // same `<Capitalized...>` shape as a real JSX tag — skip a match whose
    // preceding character is an identifier character.
    const precedingChar = m.index > 0 ? masked[m.index - 1] : ''
    if (IDENTIFIER_CHAR.test(precedingChar)) continue
    used.add(m[1])
  }
  if (used.size === 0) return []

  const bindings = parseImportBindings(code)
  const defs = parseLocalDefinitions(code)

  const missing: string[] = []
  for (const name of used) {
    if (AMBIENT_JSX_GLOBALS.has(name)) continue
    if (bindings.has(name) || defs.has(name)) continue
    missing.push(name)
  }
  return missing.sort()
}

export function checkJsxImportsResolved(code: string): StandardsCheck {
  const missing = findMissingJsxImports(code)
  if (missing.length === 0) {
    return { name: 'jsx-imports-resolved', passed: true }
  }
  return {
    name: 'jsx-imports-resolved',
    passed: false,
    reason: `${missing.length} JSX component(s) used with no import or local definition: ${missing.join(', ')}`,
    details: missing,
  }
}

/**
 * Run checkJsxImportsResolved over every source file in a generated payload.
 * PURE, deterministic, per-file — a component missing from one file's imports
 * is never satisfied by another file importing it (that's a different bug,
 * completeness-gate.ts's job). Mirrors StandardsResult's aggregation shape;
 * `checks` has one entry per checked file so a caller can see exactly which
 * file(s) are broken, not just that "something" is.
 */
export function validateFileImports(files: Record<string, string>): StandardsResult {
  const codeFile = /\.(t|j)sx?$/
  const checks: StandardsCheck[] = []

  for (const [path, content] of Object.entries(files)) {
    if (!codeFile.test(path) || path.endsWith('.d.ts') || typeof content !== 'string') continue
    const missing = findMissingJsxImports(content)
    if (missing.length === 0) {
      checks.push({ name: path, passed: true })
    } else {
      checks.push({
        name: path,
        passed: false,
        reason: `${missing.length} JSX component(s) used with no import or local definition: ${missing.join(', ')}`,
        details: missing,
      })
    }
  }

  const passed = checks.every((c) => c.passed)
  const failedChecks = checks.filter((c) => !c.passed)
  const summary = passed
    ? `All ${checks.length} file(s) resolve their JSX component imports`
    : `${failedChecks.length}/${checks.length} file(s) use JSX components with no import: ${failedChecks.map((c) => c.name).join(', ')}`

  return { passed, checks, summary }
}

// ---------------------------------------------------------------------------
// Rule 5 (#815): a hand-rolled mobile off-canvas sidebar that renders
// permanently visible instead of being toggled off-canvas.
//
// Repro (real, /build/agentive-product): the generated app had TWO real
// <aside> elements — the correct desktop sidebar (data-agent-context=
// "sidebar") and a second, separate "mobile" drawer (data-agent-context=
// "sidebar-mobile") with className="translate-x-0" and nothing else. No
// `fixed`/`absolute` positioning, no `-translate-x-full` off-canvas default,
// no responsive breakpoint hide class — so it rendered inline, at every
// viewport width, right next to the real sidebar.
//
// This is a cheap, deterministic, string/regex scan — not a browser render,
// not a visual diff (that's #816's job, a separate full visual-regression
// system this rule does not attempt to replace). It only recognizes the
// EXACT bug shape: a second element sharing a "sidebar" agent-context role
// that has no hide/show wiring at all. Detection + visibility only, matching
// #366/#384's precedent — never blocks or auto-fixes the response.
// ---------------------------------------------------------------------------

/** Matches the start of any JSX opening tag, to scan forward from for its
 *  real closing `>` (see findSidebarTags below). */
const TAG_START_PATTERN = /<[A-Za-z][\w.]*(?=[\s/>])/g

/** Pulls the className value out of a single opening-tag match, whether it
 *  comes before or after data-agent-context, as a plain string or a
 *  template-literal expression (checked as raw text — no JS evaluation). */
function extractClassNameFromTag(tag: string): string {
  const m = tag.match(/\bclassName=(?:\{?\s*)["'`]([^"'`]*)["'`]/)
  return m ? m[1] : ''
}

/**
 * Scan `code` for every JSX opening tag carrying data-agent-context=
 * "sidebar*", returning each one's role suffix (empty for the plain
 * "sidebar" tag, e.g. "-mobile" for "sidebar-mobile") and className value.
 *
 * Real bug: the previous flat SIDEBAR_TAG_PATTERN used `[^>]*` on either
 * side of data-agent-context to span the tag's other attributes up to its
 * closing `>`. A JSX expression container among those attributes can embed
 * an ordinary `>` comparison (e.g. `aria-label={count > 0 ? 'x' : 'y'}
 * data-agent-context="sidebar-mobile" className="translate-x-0"`) — the
 * regex engine treats THAT `>` as the tag's end and can never re-sync past
 * it, so the whole tag fails to match and the element vanishes from this
 * rule's view entirely (not just a truncated className: the tag is never
 * counted as a sidebar at all). That silently defeats #815's own detector —
 * a second, unwired, permanently-visible mobile drawer sits right next to
 * one with a `>` in an earlier attribute's expression and goes unflagged.
 * Tracking `{}` depth to find the tag's real closing `>` instead — same
 * pattern as obedience-gate.ts's hasNoOpCtaButton (#1641) — fixes this
 * without changing behavior for tags with no expression containers (same
 * `>` found either way).
 *
 * Scans a comment-masked view of `code` for the same reason the two
 * security rules above do: an earlier attribute's expression containing a
 * commented-out aside with a stray `}` used to close the depth-count early,
 * silently dropping the tag (and any real unwired duplicate it carries)
 * from this rule's view entirely — not just a truncated className.
 */
function findSidebarTags(code: string): { role: string; className: string; raw: string }[] {
  const tags: { role: string; className: string; raw: string }[] = []
  const masked = maskComments(code)
  TAG_START_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TAG_START_PATTERN.exec(masked)) !== null) {
    const attrsStart = match.index + match[0].length
    // Pass the MASKED code so a commented-out aside's stray bracket can't
    // throw off depth (#1716), while still reusing findTagClose's own
    // string/template-literal-safe scan within real (unmasked-text-length-
    // preserving) attribute values — masking preserves length/indices, so
    // the index findTagClose returns is valid against the original `code`.
    const i = findTagClose(masked, attrsStart)
    if (i === -1) continue // unterminated tag
    const tag = code.slice(match.index, i + 1)
    const roleMatch = tag.match(/\bdata-agent-context=["']sidebar([\w-]*)["']/)
    if (!roleMatch) continue
    tags.push({ role: `sidebar${roleMatch[1]}`, className: extractClassNameFromTag(tag), raw: tag.slice(0, 120) })
  }
  return tags
}

/** True when a className string carries real off-canvas wiring: fixed/absolute
 *  positioning together with EITHER a translate-based hide-by-default class
 *  or a responsive `hidden`/breakpoint-hidden class. A className built from a
 *  template literal (e.g. \`... \${open ? 'translate-x-0' : '-translate-x-full'}\`)
 *  still matches because we scan the raw captured text, not a resolved value —
 *  the literal branch strings appear verbatim in the source. */
function hasOffCanvasWiring(className: string): boolean {
  const hasOverlayPositioning = /\b(fixed|absolute)\b/.test(className)
  const hasTranslateHide = /-translate-x-full|-translate-x-\[|translateX\(-?100%?\)/.test(className)
  const hasResponsiveHide = /\b(?:hidden\b|[a-z]{2,3}:hidden\b|[a-z]{2,3}:-translate-x-full)/.test(className)
  return hasOverlayPositioning && (hasTranslateHide || hasResponsiveHide)
}

/**
 * PURE. Scans a generated multi-file payload (concatenated) for a duplicate
 * sidebar-role bug: more than one element carries a "sidebar"-rooted
 * data-agent-context, and at least one of the non-primary ones has no real
 * off-canvas wiring (see hasOffCanvasWiring). Returns a human-readable finding
 * per offending tag, or [] when there's zero or one sidebar-role element, or
 * every extra one is correctly wired.
 */
export function findUnwiredDuplicateSidebar(code: string): string[] {
  const tags = findSidebarTags(code)
  if (tags.length < 2) return []

  const findings: string[] = []
  for (const tag of tags) {
    // The plain "sidebar" role is treated as the primary/desktop one and
    // never flagged — only its secondary siblings (sidebar-mobile, etc.).
    if (tag.role === 'sidebar') continue
    if (!hasOffCanvasWiring(tag.className)) {
      findings.push(
        `data-agent-context="${tag.role}" has no off-canvas wiring (className: "${tag.className || '(empty)'}") — ` +
        `needs fixed/absolute positioning + a -translate-x-full/hidden default`
      )
    }
  }
  return findings
}

export function checkNoUnwiredDuplicateSidebar(code: string): StandardsCheck {
  const findings = findUnwiredDuplicateSidebar(code)
  if (findings.length === 0) {
    return { name: 'no-unwired-duplicate-sidebar', passed: true }
  }
  return {
    name: 'no-unwired-duplicate-sidebar',
    passed: false,
    reason: `${findings.length} sidebar-role element(s) with no off-canvas hide/show wiring — renders permanently visible (#815)`,
    details: findings,
  }
}
