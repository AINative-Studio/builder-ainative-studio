import { describe, it, expect } from 'vitest'
import { isScaffoldApp, SCAFFOLD_APP_MARKER } from '@/lib/agent/worktree-manager'

/**
 * #348 — the seed scaffold must never pass as the app. When the agent dies
 * without editing src/App.tsx (#350), the untouched stub gets persisted and
 * passes every parse/render/completeness gate because it IS valid React. The
 * scaffold-identity gate rejects it. These lock the detector.
 */

const REAL_APP = `import { useState } from 'react'
export default function App() {
  const [items, setItems] = useState([{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }])
  const [q, setQ] = useState('')
  return (
    <div className="p-8">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" />
      <ul>{items.filter(i => i.name.includes(q)).map(i => <li key={i.id}>{i.name}</li>)}</ul>
    </div>
  )
}`

describe('isScaffoldApp (#348)', () => {
  it('flags code carrying the sentinel marker', () => {
    expect(isScaffoldApp(`// ${SCAFFOLD_APP_MARKER}\nexport default function App(){return null}`)).toBe(true)
  })

  it('flags null / empty / whitespace', () => {
    expect(isScaffoldApp(null)).toBe(true)
    expect(isScaffoldApp(undefined)).toBe(true)
    expect(isScaffoldApp('')).toBe(true)
    expect(isScaffoldApp('   \n  ')).toBe(true)
  })

  it('flags the legacy "Builder Session" 263-char stub (back-compat, no marker)', () => {
    const legacy = `import { useState } from 'react'
export default function App() {
  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center">
      <h1 className="text-2xl font-bold text-gray-900">Builder Session</h1>
    </div>
  )
}`
    expect(isScaffoldApp(legacy)).toBe(true)
  })

  it('flags the new "Preparing your app…" placeholder stub', () => {
    const stub = `export default function App(){return <h1>Preparing your app…</h1>}`
    expect(isScaffoldApp(stub)).toBe(true)
  })

  it('does NOT flag a real app (substantial, no placeholder text)', () => {
    expect(isScaffoldApp(REAL_APP)).toBe(false)
  })

  it('does NOT flag a real app that happens to be long even if it mentions a heading', () => {
    // A genuine app > 400 chars is never treated as scaffold even with the marker absent.
    const bigApp = REAL_APP + '\n' + '// padding '.repeat(60)
    expect(isScaffoldApp(bigApp)).toBe(false)
  })

  // #2735: real, live finding — simple-static-html-page-mz9KOM
  // (mz9KOMxkHVwN7xszTV3pC), one of the two companies #2722/#2723's own
  // commit names as "confirmed live", is STILL stuck on this exact content
  // in production after that fix shipped, because that fix's own test only
  // used a synthetic short/marker-tagged fixture — never this company's real
  // stored source. This is that real source, extracted verbatim from the
  // live /api/preview/mz9KOMxkHVwN7xszTV3pC response (2026-12-24).
  const MODEL_GENERATED_PLACEHOLDER_WRAPPED_IN_AX_BOILERPLATE = `function App() {
  // Fire the mandated visitor-tracking beacon (Rule 4)
  useEffect(() => {
    fetch('/api/db/visitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: window.location.pathname,
        ts: new Date().toISOString()
      })
    }).catch(() => {})
  }, [])

  return (
    <>
      {/* Skip-navigation link (Rule 10) */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-50 focus:bg-white focus:px-4 focus:py-2"
        data-agent-action="skip-nav"
      >
        Skip to main content
      </a>

      {/* Root AX landmark (Rule 7) */}
      <main
        id="main-content"
        aria-label="App Scaffold - Initial application page"
        className="min-h-screen bg-gray-50 flex items-center justify-center"
      >
        <h1 className="text-2xl font-bold text-gray-900">
          Preparing your app…
        </h1>

        {/* Hidden agent action manifest (Rule 8) */}
        <div hidden data-agent-manifest="true" aria-hidden="true">
          <script
            type="application/json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify({
                actions: [],
                sections: [
                  {
                    id: "main-content",
                    selector: '#main-content',
                    description: "Main content area displaying app preparation message"
                  }
                ]
              })
            }}
          />
        </div>

        {/* JSON-LD structured data (Rule 9) */}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "SoftwareApplication",
              "name": "App Scaffold",
              "description": "Initial application scaffold preparing for deployment"
            })
          }}
        />
      </main>
    </>
  )
}`

  it('flags a model-generated placeholder wrapped in the universal AX-compliance boilerplate (#2735)', () => {
    // 2061 chars raw — well past the old length<400 fallback, no sentinel
    // marker (it's model-generated, not the hardcoded seed) — this is
    // exactly why the old heuristic missed it.
    expect(MODEL_GENERATED_PLACEHOLDER_WRAPPED_IN_AX_BOILERPLATE.length).toBeGreaterThan(400)
    expect(isScaffoldApp(MODEL_GENERATED_PLACEHOLDER_WRAPPED_IN_AX_BOILERPLATE)).toBe(true)
  })

  // #2735: a-tiny-todo-app-je9g0P (je9g0Pbnge8SW2isBkYZS) — the OTHER
  // company #2722/#2723's commit names as "confirmed live" — is ALSO still
  // stuck on this exact variant in production (2018 chars, wording differs
  // slightly: "Application Loading Page" / lowercase "(rule N)"), confirming
  // this is the same bug class on both companies that fix claimed to cover.
  const SECOND_COMPANY_MODEL_GENERATED_PLACEHOLDER = `function App() {
  // Fire the mandated visitor-tracking beacon (rule 4)
  useEffect(() => {
    fetch('/api/db/visitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: window.location.pathname,
        ts: new Date().toISOString()
      })
    }).catch(() => {})
  }, [])

  return (
    <>
      {/* Skip navigation link (rule 10) */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-50 focus:bg-white focus:px-4 focus:py-2"
        data-agent-action="skip-nav"
      >
        Skip to main content
      </a>

      {/* Root AX landmark (rule 7) */}
      <main
        id="main-content"
        aria-label="App Scaffold - Application Loading Page"
        className="min-h-screen bg-gray-50 flex items-center justify-center"
      >
        <h1 className="text-2xl font-bold text-gray-900">
          Preparing your app…
        </h1>

        {/* Hidden agent action manifest (rule 8) */}
        <div hidden data-agent-manifest="true" aria-hidden="true">
          <script
            type="application/json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify({
                actions: [],
                sections: [
                  {
                    id: "loading-message",
                    selector: 'main',
                    description: "Loading message display area"
                  }
                ]
              })
            }}
          />
        </div>

        {/* JSON-LD structured data (rule 9) */}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "SoftwareApplication",
              "name": "App Scaffold",
              "description": "Application loading and preparation page"
            })
          }}
        />
      </main>
    </>
  )
}`

  it('flags the SAME variant on the second company #2722/#2723 named (#2735)', () => {
    expect(SECOND_COMPANY_MODEL_GENERATED_PLACEHOLDER.length).toBeGreaterThan(400)
    expect(isScaffoldApp(SECOND_COMPANY_MODEL_GENERATED_PLACEHOLDER)).toBe(true)
  })

  it('does NOT flag a real app that carries the SAME AX-compliance boilerplate plus genuine content', () => {
    // False-positive guard: the boilerplate alone must never be enough —
    // only matters together with the placeholder text and nothing else.
    const realAppWithBoilerplate = `function App() {
  useEffect(() => {
    fetch('/api/db/visitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: window.location.pathname, ts: new Date().toISOString() })
    }).catch(() => {})
  }, [])
  const [items, setItems] = useState([{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }])
  return (
    <>
      <a href="#main-content" data-agent-action="skip-nav">Skip to main content</a>
      <main id="main-content" aria-label="Inventory tracker">
        <h1 className="text-2xl font-bold text-gray-900">Inventory Tracker</h1>
        <ul>{items.map(i => <li key={i.id}>{i.name}</li>)}</ul>
        <div hidden data-agent-manifest="true" aria-hidden="true">
          <script type="application/json" dangerouslySetInnerHTML={{ __html: JSON.stringify({ actions: [] }) }} />
        </div>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({ "@type": "SoftwareApplication" }) }} />
      </main>
    </>
  )
}`
    expect(isScaffoldApp(realAppWithBoilerplate)).toBe(false)
  })

  // #2797: the gate above is only ever called on the RAW ZeroDB-stored
  // `generatedCode` (app/api/preview/[id]/route.ts:295, lib/build/
  // ready-gate.ts:155) — BEFORE that route's own STEP 1 strips a markdown
  // code fence for rendering. A fence-wrapped copy of the exact same #2735
  // fixture above (the common raw-LLM-output shape) carries just enough
  // extra characters to push the stripped length from 388 past the 400
  // cutoff, so #2735's fix — while correct for the bare content its own
  // test checks — still let these two companies' live preview stay stuck
  // on the placeholder in production. Confirmed live 2027-01-02 on both
  // mz9KOMxkHVwN7xszTV3pC and je9g0Pbnge8SW2isBkYZS via cache-busted curl.
  it('flags the #2735 fixture even wrapped in an untagged markdown fence (#2797)', () => {
    const fenced = '```\n' + MODEL_GENERATED_PLACEHOLDER_WRAPPED_IN_AX_BOILERPLATE + '\n```'
    expect(isScaffoldApp(fenced)).toBe(true)
  })

  it('flags the #2735 fixture wrapped in a language-tagged markdown fence (#2797)', () => {
    const fenced = '```typescript\n' + MODEL_GENERATED_PLACEHOLDER_WRAPPED_IN_AX_BOILERPLATE + '\n```'
    expect(isScaffoldApp(fenced)).toBe(true)
  })

  it('flags the second company\'s #2735 fixture wrapped in a language-tagged markdown fence (#2797)', () => {
    const fenced = '```tsx\n' + SECOND_COMPANY_MODEL_GENERATED_PLACEHOLDER + '\n```'
    expect(isScaffoldApp(fenced)).toBe(true)
  })

  it('does NOT flag a real app wrapped in a markdown fence (#2797 false-positive guard)', () => {
    const fenced = '```tsx\n' + REAL_APP + '\n```'
    expect(isScaffoldApp(fenced)).toBe(false)
  })
})
