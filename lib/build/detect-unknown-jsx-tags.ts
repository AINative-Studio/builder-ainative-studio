/**
 * Find PascalCase JSX tags in `componentCode` that aren't in `knownComponents`,
 * so the legacy single-file preview route (app/api/preview/[id]/route.ts) can
 * inject a plain-div fallback for each one and avoid a Babel "X is not
 * defined" crash.
 *
 * Same comment/generic-type-arg-blindness bug class already fixed in
 * lib/build/completeness-gate.ts's findUndeclaredJsxComponents (#1998) and
 * lib/code-validator.ts's findUnresolvedComponents: the naive
 * `/<([A-Z][a-zA-Z0-9]+)[\s/>]/` regex matches a TypeScript generic type
 * argument immediately following an identifier (e.g.
 * `React.ButtonHTMLAttributes<HTMLButtonElement>`, the standard shadcn
 * `ui/button.tsx`/`ui/input.tsx` prop typing shipped in nearly every
 * generated app) just as happily as a real JSX opening tag, since the `>`
 * closing the generic satisfies `[\s/>]`. Here that false "unknown tag"
 * match used to get a fallback stub injected as
 * `window.HTMLButtonElement = function HTMLButtonElement(props) {...}` —
 * clobbering the real global DOM constructor with a fake React component,
 * for a tag that was never real JSX usage in the first place.
 *
 * #2365-class guard: a `,` immediately before the matched `<Tag` (optionally
 * with whitespace) is NEVER a real generic type-argument position for this
 * regex — a new TS type argument always starts with an identifier/keyword/
 * bracket, so a bare `<` can't follow a comma directly inside a generic's
 * argument list. The only real-world source of `,<Tag` is a genuine JSX
 * element used as a non-first array entry or function-call argument (e.g.
 * `const icons = [<Check/>, <Ghost/>]` or `createPortal(<Modal/>, el)`), a
 * common pattern for an icon/step list. Treating `,` as a generic signal
 * silently skipped every such tag from unknown-tag detection — including a
 * genuinely hallucinated component — letting its "X is not defined" crash
 * through the exact fallback-stub gate this function exists to close.
 *
 * Real gap, confirmed live (pathly-47FNBg, chatId 47FNBgmHj-qydw0NwRwKZ):
 * the "icon map" idiom — `const features = [{ icon: Brain, ... }, { icon:
 * Users, ... }]` rendered later via `<feature.icon />` — references the
 * icon component as a BARE identifier value, never as `<Users`. The regex
 * above only ever matches text immediately following a literal `<`, so an
 * icon that's only ever used this way (never also as a direct `<Users`
 * JSX tag elsewhere in the file) is invisible to it: no fallback gets
 * generated, `Users` stays undefined, and evaluating the `features` array
 * throws `ReferenceError: Users is not defined` synchronously on first
 * render — a guaranteed, reproducible crash, not a transient one. `Brain`/
 * `Target` happened to also appear as plain `<Brain`/`<Target` tags
 * elsewhere in this same file and got caught; `Users` only ever appears as
 * an `icon:` value, so it didn't. `detectIconMapIdentifiers` below closes
 * that gap by also matching the `icon:`/`icon={...}` key pattern directly,
 * independent of whether the same name also shows up as a real JSX tag.
 */
export function detectUnknownJsxTags(componentCode: string, knownComponents: Set<string>): string[] {
  const jsxTagRe = /<([A-Z][a-zA-Z0-9]+)[\s/>]/g
  const tags = new Set<string>()
  for (const m of componentCode.matchAll(jsxTagRe)) {
    const name = m[1]
    const idx = m.index ?? 0
    const before = componentCode.slice(Math.max(0, idx - 24), idx)
    // Generic type-arg position = preceded by an identifier/`)`/`]` — BUT not
    // when that "identifier" is a JS keyword that introduces JSX (return/yield/etc.),
    // which would otherwise mask a real unresolved component like `return <Foo/>`.
    // Deliberately excludes `,`: see the #2365-class guard above.
    const isGeneric = /[A-Za-z0-9_)\]]\s*$/.test(before) &&
      !/\b(return|yield|default|typeof|in|of|do|else|case)\s*$/.test(before)
    // Also skip DOM/native TS types that are never components.
    const isDomType = /^HTML[A-Z]|Element$|EventTarget$/.test(name)
    if (isGeneric || isDomType) continue
    tags.add(name)
  }
  for (const name of detectIconMapIdentifiers(componentCode)) {
    tags.add(name)
  }
  return [...tags].filter((tag) => !knownComponents.has(tag))
}

/**
 * Catch icon-map values the `<Tag` scan above can't see: `icon: Brain`,
 * `icon:Users`, `icon = Target`, or the JSX-prop form `icon={Star}`. These
 * assign a PascalCase identifier as a plain value, later rendered via a
 * member-expression tag (`<feature.icon />`) that the `<([A-Z]...)` regex
 * doesn't match either (it starts with a lowercase variable name). Scoped
 * narrowly to the literal `icon` key, case-insensitive, so it can't pick up
 * unrelated PascalCase identifiers elsewhere in the file.
 */
function detectIconMapIdentifiers(componentCode: string): string[] {
  const iconValueRe = /\bicon\s*[:=]\s*\{?\s*([A-Z][a-zA-Z0-9]+)\b/gi
  const names = new Set<string>()
  for (const m of componentCode.matchAll(iconValueRe)) {
    const name = m[1]
    if (/^HTML[A-Z]|Element$|EventTarget$/.test(name)) continue
    names.add(name)
  }
  return [...names]
}
