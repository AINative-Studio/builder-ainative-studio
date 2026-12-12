import { describe, it, expect } from 'vitest'
import { buildSandpackFiles, detectSandpackDependencies } from '@/lib/sandpack/build-files'

/**
 * This shadcnMap had drifted out of sync with lib/sandpack/shadcn-bundle.ts's
 * real export surface: Popover, Switch, Textarea, Tooltip, DropdownMenu*,
 * ScrollArea/ScrollBar, Skeleton, Slider, and Toast* were all real exports
 * this map never covered — same unfixed-crash shape as #1248
 * (AIKIT_COMPONENTS missing VideoPlayer/StreamingText/MediaGallery). A model
 * using any of these without an explicit import sailed through this
 * render-time safety net unfixed and crashed with "X is not defined".
 */
describe('buildSandpackFiles — shadcn injection covers the full bundle surface', () => {
  it('injects imports for DropdownMenu, ScrollArea, Slider, Toast, Popover, Switch, Textarea, and Tooltip', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <div><DropdownMenu><DropdownMenuContent/></DropdownMenu><ScrollArea/><Slider/><Toast/><Popover/><Switch/><Textarea/><Tooltip/></div> }",
    })
    expect(built['/App.tsx']).toContain("from './components/ui/dropdown-menu'")
    expect(built['/App.tsx']).toContain("from './components/ui/scroll-area'")
    expect(built['/App.tsx']).toContain("from './components/ui/slider'")
    expect(built['/App.tsx']).toContain("from './components/ui/toast'")
    expect(built['/App.tsx']).toContain("from './components/ui/popover'")
    expect(built['/App.tsx']).toContain("from './components/ui/switch'")
    expect(built['/App.tsx']).toContain("from './components/ui/textarea'")
    expect(built['/App.tsx']).toContain("from './components/ui/tooltip'")
  })

  it('resolves the newly-injected shadcn files for real on disk', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <ScrollArea/> }",
    })
    expect(built['/components/ui/scroll-area.tsx']).toBeDefined()
  })
})

/**
 * Overnight loop (2026-11-29, company 'luminary', chatId
 * xW3lIi44cTNLYsOdeOUzj): both bundle files (shadcn-bundle.ts,
 * aikit-bundle.ts) export every component by name only — zero `export
 * default` in either file. A model that writes `import Button from
 * './ui/Button'` (default-import syntax) ships a broken import: the real
 * named binding never resolves, so `<Button>` crashes the render with
 * "Element type is invalid". The pre-existing wrong-bundle-path safety net
 * (#2016, detachFromWrongPathImport) only recognizes named `import { X }
 * from` syntax and never touched this; worse, the "already imported" guard
 * that gates re-injection is loose enough to match this exact broken
 * default import too, so even the correct named import never got added.
 * Confirmed live on luminary across 5 real files (Button/Card/CardContent/
 * Label/Input/Textarea, plus a default-imported AIKitHeader whose PATH was
 * already correct and still broken for the identical reason).
 */
describe('buildSandpackFiles — default-import of a named-only bundle component is corrected, not left broken (2026-11-29)', () => {
  it('rewrites a bare default import of a shadcn component into the real named import', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import Button from './ui/Button';\n" +
        "export default function App(){ return <Button>Go</Button> }",
    })
    expect(built['/App.tsx']).toContain("import { Button } from './components/ui/button'")
    expect(built['/App.tsx']).not.toMatch(/^import Button from/m)
  })

  it('rewrites a default import even when the written path is already correct (AIKitHeader repro)', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import AIKitHeader from './components/aikit/AIKitHeader';\n" +
        "export default function App(){ return <AIKitHeader title=\"Hi\" /> }",
    })
    expect(built['/App.tsx']).toContain("import { AIKitHeader } from './components/aikit'")
    expect(built['/App.tsx']).not.toMatch(/^import AIKitHeader from/m)
  })

  it('fixes multiple broken default imports across multiple shadcn modules in one file', () => {
    const built = buildSandpackFiles({
      '/src/components/ContactFormSection.tsx':
        "import Label from './ui/Label';\n" +
        "import Input from './ui/Input';\n" +
        "import Textarea from './ui/Textarea';\n" +
        "import Button from './ui/Button';\n" +
        "export default function ContactFormSection(){ return <form><Label/><Input/><Textarea/><Button>Send</Button></form> }",
    })
    const out = built['/src/components/ContactFormSection.tsx']
    expect(out).toContain("import { Label } from './ui/label'")
    expect(out).toContain("import { Input } from './ui/input'")
    expect(out).toContain("import { Textarea } from './ui/textarea'")
    expect(out).toContain("import { Button } from './ui/button'")
    expect(out).not.toMatch(/^import (Label|Input|Textarea|Button) from/m)
  })

  it('does not touch a real default import of a user-authored component with no matching bundle name', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import Hero from './Hero';\n" +
        "export default function App(){ return <Hero/> }",
      '/Hero.tsx': "export default function Hero(){ return <div>hi</div> }",
    })
    expect(built['/App.tsx']).toContain("import Hero from './Hero'")
  })
})

/**
 * Real production bug (found live, 2026-10-15, during issue #1089's
 * overnight spot-check loop): the shadcn/AIKit import-injection safety net
 * always prepended './components/ui/X' (and './components/aikit') to a
 * generated file missing an import for a used component — correct for a
 * file at /App.tsx, but wrong for any file already living inside
 * /src/components/ or /components/ (the common shape for a real multi-file
 * app's sub-components), where it resolves to the nonexistent
 * .../components/components/ui/X and crashes Sandpack with "Cannot find
 * module". Confirmed across multiple real Builder apps (e.g. a "Wallify"
 * app's CollectionManager.tsx/WallGrid.tsx) via the sandpack-bundler's own
 * real error events, not a synthetic repro.
 */
describe('buildSandpackFiles — shadcn/AIKit import-injection path correctness (#1089)', () => {
  it('injects a root-relative shadcn import for a file at /App.tsx', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Button>hi</Button> }",
    })
    expect(built['/App.tsx']).toContain("from './components/ui/button'")
  })

  it('injects a sibling-relative shadcn import for a file inside /src/components/ (the real bug)', () => {
    const built = buildSandpackFiles({
      '/src/App.tsx': "import Sidebar from './components/Sidebar'\nexport default function App(){ return <Sidebar/> }",
      '/src/components/Sidebar.tsx': "export default function Sidebar(){ return <Button>hi</Button> }",
    })
    const sidebar = built['/src/components/Sidebar.tsx']
    expect(sidebar).toContain("from './ui/button'")
    expect(sidebar).not.toContain("from './components/ui/button'")
  })

  it('injects a sibling-relative shadcn import for a file inside /components/ (root-style apps)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "import Sidebar from './components/Sidebar'\nexport default function App(){ return <Sidebar/> }",
      '/components/Sidebar.tsx': "export default function Sidebar(){ return <Input/> }",
    })
    const sidebar = built['/components/Sidebar.tsx']
    expect(sidebar).toContain("from './ui/input'")
    expect(sidebar).not.toContain("from './components/ui/input'")
  })

  it('injects a sibling-relative AIKit import for a file inside /src/components/', () => {
    const built = buildSandpackFiles({
      '/src/App.tsx': "import Dash from './components/Dash'\nexport default function App(){ return <Dash/> }",
      '/src/components/Dash.tsx': "export default function Dash(){ return <MetricCard/> }",
    })
    const dash = built['/src/components/Dash.tsx']
    expect(dash).toContain("from './aikit'")
    expect(dash).not.toContain("from './components/aikit'")
  })

  it('still resolves to a real file on disk for the sibling-relative shadcn import (no dangling import)', () => {
    const built = buildSandpackFiles({
      '/src/components/Sidebar.tsx': "export default function Sidebar(){ return <Separator/> }",
    })
    // getBuiltinFiles() duplicates every shadcn builtin into /src/components/ui/*
    // too — the injected './ui/separator' from /src/components/Sidebar.tsx
    // must resolve to exactly that file.
    expect(built['/src/components/ui/separator.tsx']).toBeDefined()
  })

  it('injects CircleDot from lucide-react when used (confirmed live 2026-10-15 — real app used it, was missing from the safety-net icon list, verified CircleDot exists in the pinned lucide-react@0.344.0)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <CircleDot/> }",
    })
    expect(built['/App.tsx']).toContain("from 'lucide-react'")
    expect(built['/App.tsx']).toMatch(/import\s*\{[^}]*\bCircleDot\b[^}]*\}\s*from\s*['"]lucide-react['"]/)
  })

  it('aliases an injected `<Tool/>` to the real `Wrench` export instead of importing a non-existent `Tool` named export (Tool was renamed to Wrench upstream; it is not a real export of either this repo\'s own lucide-react or the older version pinned for Sandpack preview — importing it literally crashes the render with "Tool is not defined" / "Element type is invalid")', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Tool/> }",
    })
    const app = built['/App.tsx']
    expect(app).toMatch(/import\s*\{[^}]*\bWrench\s+as\s+Tool\b[^}]*\}\s*from\s*['"]lucide-react['"]/)
    const lucideImportLine = app.match(/import\s*\{([^}]*)\}\s*from\s*['"]lucide-react['"]/)?.[1] ?? ''
    // A literal, un-aliased `Tool` specifier is not a real lucide-react
    // export and would crash the render — only `Wrench as Tool` may appear.
    expect(lucideImportLine.replace('Wrench as Tool', '')).not.toMatch(/\bTool\b/)
  })

  it('aliases `Tool` to `Wrench` even when merging into an existing lucide-react import', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Tag } from 'lucide-react'\nexport default function App(){ return <div><Tag/><Tool/></div> }",
    })
    const app = built['/App.tsx']
    expect(app).toMatch(/import\s*\{[^}]*\bWrench\s+as\s+Tool\b[^}]*\}\s*from\s*['"]lucide-react['"]/)
    expect(app.match(/from\s*['"]lucide-react['"]/g)?.length).toBe(1)
  })

  it('merges a missing lucide icon into an EXISTING lucide-react import rather than skipping injection entirely (confirmed live 2026-10-15 — real app imported Tag but used Shield as a value, not JSX, in an object literal)', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Tag } from 'lucide-react'\nimport React from 'react'\nconst items = [{ icon: Shield }]\nexport default function App(){ return <Tag/> }",
    })
    const app = built['/App.tsx']
    // Previously: the whole lucide injection was skipped because the file
    // ALREADY had a lucide-react import (just not a complete one) — Shield
    // never got added, and Sandpack crashed with "Shield is not defined".
    expect(app).toMatch(/import\s*\{[^}]*\bShield\b[^}]*\}\s*from\s*['"]lucide-react['"]/)
    // Tag must still be there too — merging must not drop the existing icon.
    expect(app).toMatch(/import\s*\{[^}]*\bTag\b[^}]*\}\s*from\s*['"]lucide-react['"]/)
    // Only ONE lucide-react import statement — not a duplicate second one.
    expect(app.match(/from\s*['"]lucide-react['"]/g)?.length).toBe(1)
  })

  it('rewrites a MODEL-AUTHORED (not injected) wrong-depth components/ import to the correct relative depth (confirmed live 2026-10-15 — two real apps, "Wallify"\'s Hero.tsx and a second real app\'s Header.tsx, both crashed with "Cannot find module \'/components/components/aikit\'")', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "import Header from './components/Header'\nexport default function App(){ return <Header/> }",
      '/components/Header.tsx':
        "import { MetricCard } from './components/aikit'\nimport { Button } from './components/ui/button'\nexport default function Header(){ return <div><Button/><MetricCard/></div> }",
    })
    const header = built['/components/Header.tsx']
    expect(header).toContain("from './aikit'")
    expect(header).toContain("from './ui/button'")
    expect(header).not.toContain("from './components/aikit'")
    expect(header).not.toContain("from './components/ui/button'")
  })

  it('leaves a model-authored components/ import UNCHANGED when the file is already at the correct depth (root level)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "import { MetricCard } from './components/aikit'\nexport default function App(){ return <MetricCard/> }",
    })
    expect(built['/App.tsx']).toContain("from './components/aikit'")
  })
})

/**
 * Real production bug (#1165, found live on habanero-hub): the shadcn and
 * lucide-react import-injection safety nets both matched a component/icon
 * NAME as a bare word anywhere in the file — including plain English prose,
 * JSX text content, object keys, and unrelated string literals with zero
 * connection to an actual usage. Confirmed live: habanero-hub's real copy
 * ("Select mild, medium, or wild", "Gift Subscriptions" link text, a
 * "Jalapeño Sunrise" flavor name, a "Navigation" JSX comment, "Content-Type"
 * header strings, "Key features"/"Reorder & Share" copy) spuriously injected
 * `Select` (shadcn) and `Gift`/`Key`/`Navigation`/`Share`/`Sunrise`/`Type`
 * (lucide-react) into the generated file, none of them ever actually
 * rendered. Both injections now require a real usage signal: a JSX tag
 * (`<Component`) for shadcn, or a JSX tag OR the documented `icon: Icon` /
 * `icon={Icon}` object-property-reference pattern for lucide-react icons
 * (the AIKit injection a few lines above never had this bug — it already
 * required the strict JSX-tag pattern only).
 */
describe('buildSandpackFiles — import-injection false positives on prose/text content (#1165)', () => {
  it('does NOT inject a shadcn import when the component name only appears as plain text, not JSX', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <p>Select mild, medium, or wild</p> }",
    })
    expect(built['/App.tsx']).not.toContain("from './components/ui/select'")
  })

  it('DOES inject a shadcn import when the component is genuinely used as a JSX tag', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Select><SelectTrigger/></Select> }",
    })
    expect(built['/App.tsx']).toContain("from './components/ui/select'")
  })

  it('does NOT inject lucide-react icons that only appear as prose/text/unrelated identifiers', () => {
    const built = buildSandpackFiles({
      '/App.tsx': `export default function App(){
        return <div>
          <a href="#">Gift Subscriptions</a>
          <p>Key features and benefits</p>
          {/* Navigation */}
          <p>Jalapeño Sunrise</p>
          <p>Reorder & Share</p>
        </div>
      }`,
    })
    const app = built['/App.tsx']
    // The real page CONTENT ("Gift Subscriptions", "Jalapeño Sunrise", etc.)
    // legitimately stays — only a spurious lucide-react import is the bug.
    expect(app).not.toMatch(/\{[^}]*\bGift\b[^}]*\}\s*from\s*'lucide-react'/)
    expect(app).not.toMatch(/\{[^}]*\bNavigation\b[^}]*\}\s*from\s*'lucide-react'/)
    expect(app).not.toMatch(/\{[^}]*\bSunrise\b[^}]*\}\s*from\s*'lucide-react'/)
    expect(app).not.toMatch(/\{[^}]*\bShare\b[^}]*\}\s*from\s*'lucide-react'/)
  })

  it('DOES inject a lucide-react icon used as a real JSX tag', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Flame/> }",
    })
    expect(built['/App.tsx']).toMatch(/import\s*\{[^}]*\bFlame\b[^}]*\}\s*from\s*'lucide-react'/)
  })

  it('DOES inject a lucide-react icon used via the documented icon-property pattern (icon: Icon)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "const items = [{ icon: Flame, title: 'Hot' }]\nexport default function App(){ return <div>{items[0].title}</div> }",
    })
    expect(built['/App.tsx']).toMatch(/import\s*\{[^}]*\bFlame\b[^}]*\}\s*from\s*'lucide-react'/)
  })

  it('DOES inject a lucide-react icon used via icon={Icon}', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "function Row({icon}){ return null }\nexport default function App(){ return <Row icon={Flame}/> }",
    })
    expect(built['/App.tsx']).toMatch(/import\s*\{[^}]*\bFlame\b[^}]*\}\s*from\s*'lucide-react'/)
  })

  it('reproduces the real habanero-hub false-positive case end to end: Select/Gift/Key/Navigation/Share/Sunrise/Type all absent, the model-intended icons preserved', () => {
    const built = buildSandpackFiles({
      '/App.tsx': `import { Flame, Package, Star, Truck, Shield, TrendingUp, Check, ArrowRight, Mail, MapPin, Phone } from 'lucide-react'
import { MetricCard } from './components/aikit'
export default function App() {
  return (
    <div>
      <p>Select mild, medium, or wild—we match you with sauces that fit your spice tolerance.</p>
      <li><a href="#">Gift Subscriptions</a></li>
      <p aria-label="Key features and benefits">Features</p>
      {/* Navigation */}
      <p>Jalapeño Sunrise</p>
      <p>Reorder & Share</p>
      <MetricCard title="Small-Batch Makers" value="47+" />
      <Flame />
    </div>
  )
}`,
    })
    const app = built['/App.tsx']
    expect(app).not.toContain("from './components/ui/select'")
    const lucideImportLine = app.match(/import\s*\{[^}]*\}\s*from\s*'lucide-react'/)?.[0] ?? ''
    for (const falsePositive of ['Gift', 'Key', 'Navigation', 'Sunrise', 'Type']) {
      expect(lucideImportLine).not.toMatch(new RegExp(`\\b${falsePositive}\\b`))
    }
    expect(lucideImportLine).toContain('Flame')
  })
})

/**
 * Real production bug (#1165 follow-up, found live on habanero-hub AFTER the
 * import-injection false-positive fix above): stubMissingLocalComponents's
 * own existence check for a relative import only tried the extension
 * candidates `.tsx`, `.ts`, and `/index.tsx` — never `/index.ts`. The real
 * AIKit builtin module lives at /components/aikit/index.ts (a plain .ts
 * file). A genuine `import { MetricCard } from './components/aikit'` was
 * therefore treated as missing and got a conflicting inert stub synthesized
 * at /components/aikit.tsx (default-export-only, no MetricCard), which then
 * won module resolution over the real directory module — MetricCard resolved
 * to undefined and crashed the whole preview with "Element type is invalid".
 */
describe('buildSandpackFiles — stubMissingLocalComponents must recognize a real .ts index module (#1165 follow-up)', () => {
  it('does NOT synthesize a conflicting stub for a real AIKit import already satisfied by the builtin /components/aikit/index.ts', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "import { MetricCard } from './components/aikit'\nexport default function App(){ return <MetricCard title=\"x\" value=\"1\" /> }",
    })
    expect(built['/components/aikit.tsx']).toBeUndefined()
    expect(built['/components/aikit/index.ts']).toBeDefined()
  })

  it('still stubs a genuinely missing relative import (no real file at any candidate extension)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "import Footer from './components/Footer'\nexport default function App(){ return <Footer/> }",
    })
    expect(built['/components/Footer.tsx']).toContain('Auto-stubbed')
  })
})

describe('detectSandpackDependencies (#1097)', () => {
  it('detects lucide-react/recharts usage only in generated (non-builtin) files', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "import { Search } from 'lucide-react'\nexport default function App(){ return <Search/> }",
    })
    const { usesLucideReact, usesRecharts } = detectSandpackDependencies(built)
    expect(usesLucideReact).toBe(true)
    expect(usesRecharts).toBe(false)
  })

  describe('usesStripeJs (#1164 — ZeroCommerce checkout UI)', () => {
    it('detects @stripe/stripe-js usage in generated code', () => {
      const built = buildSandpackFiles({
        '/App.tsx': "import { loadStripe } from '@stripe/stripe-js'\nexport default function App(){ return null }",
      })
      const { usesStripeJs } = detectSandpackDependencies(built)
      expect(usesStripeJs).toBe(true)
    })

    it('detects @stripe/react-stripe-js usage in generated code', () => {
      const built = buildSandpackFiles({
        '/Checkout.tsx': "import { Elements, PaymentElement } from '@stripe/react-stripe-js'\nexport default function Checkout(){ return null }",
      })
      const { usesStripeJs } = detectSandpackDependencies(built)
      expect(usesStripeJs).toBe(true)
    })

    it('is false when the generated app has no Stripe import at all', () => {
      const built = buildSandpackFiles({
        '/App.tsx': "export default function App(){ return <div>hello</div> }",
      })
      const { usesStripeJs } = detectSandpackDependencies(built)
      expect(usesStripeJs).toBe(false)
    })
  })

  describe('usesA2UI (#126 follow-up — agent-described UI)', () => {
    it('detects @ainative/ai-kit-a2ui usage in generated code', () => {
      const built = buildSandpackFiles({
        '/App.tsx': "import { A2UIRenderer } from '@ainative/ai-kit-a2ui'\nexport default function App(){ return null }",
      })
      const { usesA2UI } = detectSandpackDependencies(built)
      expect(usesA2UI).toBe(true)
    })

    it('detects direct @ainative/ai-kit-a2ui-core usage in generated code', () => {
      const built = buildSandpackFiles({
        '/App.tsx': "import { A2UITransport } from '@ainative/ai-kit-a2ui-core'\nexport default function App(){ return null }",
      })
      const { usesA2UI } = detectSandpackDependencies(built)
      expect(usesA2UI).toBe(true)
    })

    it('is false when the generated app has no A2UI import at all', () => {
      const built = buildSandpackFiles({
        '/App.tsx': "export default function App(){ return <div>hello</div> }",
      })
      const { usesA2UI } = detectSandpackDependencies(built)
      expect(usesA2UI).toBe(false)
    })
  })
})

/**
 * Real bugs logged live against #1099 (items 6 and 7) during overnight
 * spot-checks, neither covered by #1122's stubMissingLocalComponents (that
 * fix only patches a broken/missing relative import path — these two are a
 * never-declared npm dependency and malformed syntax the model itself
 * writes, both upstream of any "is this file missing" check).
 */
describe('buildSandpackFiles — react-icons stub + malformed type-import fix (#1099 items 6/7)', () => {
  it('stubs a react-icons import instead of leaving an unresolvable "Cannot find module" dependency', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { FaRegCircle } from 'react-icons/fa'\nexport default function App(){ return <FaRegCircle/> }",
    })
    const app = built['/App.tsx']
    expect(app).not.toContain("from 'react-icons")
    expect(app).toContain('const FaRegCircle')
  })

  it('stubs multiple named react-icons imports, including an aliased one', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { FaRegCircle, FaHeart as HeartIcon } from 'react-icons/fa'\nexport default function App(){ return <div><FaRegCircle/><HeartIcon/></div> }",
    })
    const app = built['/App.tsx']
    expect(app).not.toContain("from 'react-icons")
    expect(app).toContain('const FaRegCircle')
    expect(app).toContain('const HeartIcon')
  })

  it('leaves a real lucide-react import untouched (only react-icons is stubbed)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "import { Search } from 'lucide-react'\nexport default function App(){ return <Search/> }",
    })
    expect(built['/App.tsx']).toContain("from 'lucide-react'")
  })

  it('fixes a malformed "import type," comma into a valid type-only import', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import type, { Incident } from './types'\nexport default function App(){ return <div/> }",
    })
    expect(built['/App.tsx']).toContain('import type { Incident }')
    expect(built['/App.tsx']).not.toContain('import type,')
  })

  it('does not corrupt a genuinely well-formed "import type { X }" into the malformed comma shape (root cause, not just the jsx-fixer patch)', () => {
    // Real root cause found this run: code-validator.ts's duplicate-import
    // de-dupe (and its sibling local-decl-shadow fix) both mistook the bare
    // `type` keyword for a default-import binding name, so EVERY type-only
    // import -- not just one the model wrote malformed -- got rebuilt into
    // the exact `import type, { X }` shape #1099 item 6 reported live.
    const built = buildSandpackFiles({
      '/App.tsx':
        "import type { Incident } from './types'\nexport default function App(){ return <div/> }",
    })
    expect(built['/App.tsx']).toContain("import type { Incident } from './types'")
    expect(built['/App.tsx']).not.toContain('import type,')
  })

  it('does not corrupt TWO type-only imports in the same file (also would have falsely tripped the duplicate-identifier check on the bare word "type")', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import type { Incident } from './types'\nimport type { Order } from './orders'\nexport default function App(){ return <div/> }",
    })
    const app = built['/App.tsx']
    expect(app).toContain("import type { Incident } from './types'")
    expect(app).toContain("import type { Order } from './orders'")
    expect(app).not.toContain('import type,')
  })
})

/**
 * Real production bug (#1539, silo-product, confirmed live): a sibling
 * component file genuinely exists and genuinely defines the requested
 * identifier as a top-level `function Name(...)`, but the generation never
 * wrote an `export` keyword on it at all. The import specifier resolves
 * (the file exists), so stubMissingLocalComponents (which only reacts to a
 * missing FILE) never fires, and fixExportShapeMismatches (which only
 * redirects between an EXISTING default export and an EXISTING named
 * export) has nothing to redirect to. `<SiloList/>` throws exactly
 * "Element type is invalid: ... got: undefined" on first load — not a
 * cross-company cache issue (#1126, separately fixed), a cold-load defect
 * in the generation itself.
 */
describe('buildSandpackFiles — fixMissingExports injects a real export onto a defined-but-unexported sibling (#1539)', () => {
  it('fixes the exact silo-product shape: a bare default import of a sibling whose function is never exported at all', () => {
    const built = buildSandpackFiles({
      '/src/App.tsx':
        "import SiloList from './components/SiloList'\nexport default function App(){ return <SiloList silos={[]} /> }",
      '/src/components/SiloList.tsx':
        "function SiloList({ silos }) {\n  return <div>{silos.length}</div>\n}",
    })
    // The target file's declaration now genuinely carries a real export...
    expect(built['/src/components/SiloList.tsx']).toMatch(/^export function SiloList\b/m)
    // ...and the importer's bare default import was correctly redirected to
    // a named import by fixExportShapeMismatches, since a named export (not
    // a default) is what fixMissingExports actually added.
    expect(built['/src/App.tsx']).toContain("import { SiloList } from './components/SiloList'")
    expect(built['/src/App.tsx']).not.toMatch(/^import SiloList from/m)
  })

  it('fixes a named import of a defined-but-unexported sibling, unchanged import clause', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Footer } from './components/Footer'\nexport default function App(){ return <Footer/> }",
      '/components/Footer.tsx': 'function Footer() { return <footer/> }',
    })
    expect(built['/components/Footer.tsx']).toMatch(/^export function Footer\b/m)
    expect(built['/App.tsx']).toContain("import { Footer } from './components/Footer'")
  })

  it('fixes an unexported top-level const component, not just function declarations', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import Header from './components/Header'\nexport default function App(){ return <Header/> }",
      '/components/Header.tsx': 'const Header = () => <header/>',
    })
    expect(built['/components/Header.tsx']).toMatch(/^export const Header\b/m)
  })

  it('never touches a file that already has a real export of its own — no double-export, no redundant rewrite', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Footer } from './components/Footer'\nexport default function App(){ return <Footer/> }",
      '/components/Footer.tsx': 'export function Footer() { return <footer/> }',
    })
    // Only the one real export — never doubled into "export export function".
    const matches = built['/components/Footer.tsx'].match(/export/g) || []
    expect(matches.length).toBe(1)
  })

  it('never fabricates a same-named export for an identifier the target file genuinely does not define', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import Unrelated from './components/Footer'\nexport default function App(){ return <Unrelated/> }",
      '/components/Footer.tsx': 'function Footer() { return <footer/> }',
    })
    // "Unrelated" isn't defined in Footer.tsx at all -- fixMissingExports
    // must not invent an export under that name.
    expect(built['/components/Footer.tsx']).not.toContain('export function Footer')
    expect(built['/components/Footer.tsx']).not.toContain('export const Footer')
    // #2022 follow-up: fixMissingExports correctly declines to touch this
    // file (nothing named "Unrelated" is declared in it), which previously
    // left Footer.tsx as a component-shaped file with ZERO export anywhere
    // -- findTruncatedFiles()'s own signal for a cut-off generation. Left
    // fully alone (the old behavior this test used to assert), the default
    // import `Unrelated` would resolve to `undefined` at runtime and crash
    // the WHOLE preview with "Element type is invalid", not just leave one
    // section blank -- stubMissingLocalComponents() never helps here either,
    // since the path already exists. stubTruncatedFiles() now classifies
    // this exportless file the same way the generation-time gate would and
    // gives it a real (if inert) default export, so `Unrelated` resolves to
    // a valid, if blank, component instead of crashing.
    expect(built['/components/Footer.tsx']).toContain('export default function Footer')
  })

  it('exports multiple identifiers requested from the same unexported target in one pass', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Header, Nav } from './components/Shared'\nexport default function App(){ return <div><Header/><Nav/></div> }",
      '/components/Shared.tsx':
        'function Header() { return <header/> }\nfunction Nav() { return <nav/> }',
    })
    expect(built['/components/Shared.tsx']).toMatch(/^export function Header\b/m)
    expect(built['/components/Shared.tsx']).toMatch(/^export function Nav\b/m)
  })
})

/**
 * Real bug found this run (#1900): buildLocalExportMap's sibling-import
 * injector — added for #1099 item 4, "LoginIcon is not defined" — scanned
 * raw, unmasked code for both `export const/function/class Name` and bare
 * `export { Name }` lists. A comment merely MENTIONING an old/removed export
 * line (kept "for reference" after a refactor) registered as a real export
 * of that file, so a sibling using the same name in JSX got an import
 * injected pointing at a component that doesn't actually exist at runtime —
 * a genuine "does not provide an export named 'X'" crash the moment Sandpack
 * evaluates the injected import, same failure mode #1539 above exists to
 * prevent, just triggered by a comment instead of a real sibling export.
 */
describe('buildSandpackFiles — buildLocalExportMap is comment-blind to a merely-mentioned export (#1900)', () => {
  it('never injects a sibling import for a bare export list only present in a comment', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App() { return <div><Footer /></div> }",
      '/components/Footer.tsx': [
        '// An older draft of this file additionally did:',
        '// export { Footer }',
        'function Footer() { return <footer>hi</footer> }',
      ].join('\n'),
    })
    expect(built['/App.tsx']).not.toContain("import { Footer }")
  })

  it('never injects a sibling import for an export const/function/class only present in a comment', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App() { return <div><Header /></div> }",
      '/components/Header.tsx': [
        '/* removed, kept for reference:',
        '   export function Header() { return <header>old</header> }',
        '*/',
        'const Header = () => <header>new</header>',
      ].join('\n'),
    })
    expect(built['/App.tsx']).not.toContain("import { Header }")
  })

  it('never injects a sibling import for a component name only mentioned in a comment/string on the consuming side', () => {
    const built = buildSandpackFiles({
      '/App.tsx': [
        'export default function App() {',
        "  // <Footer /> used to live here, removed",
        "  return <div>{'Example: <Footer />'}</div>",
        '}',
      ].join('\n'),
      '/components/Footer.tsx': 'export function Footer() { return <footer>hi</footer> }',
    })
    expect(built['/App.tsx']).not.toContain("import { Footer }")
  })

  it('still injects a real sibling import when the export and JSX usage are both genuine', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App() { return <div><Footer /></div> }",
      '/components/Footer.tsx': 'export function Footer() { return <footer>hi</footer> }',
    })
    expect(built['/App.tsx']).toContain("import { Footer } from './components/Footer'")
  })
})

/**
 * Real bug found this run (#1919): fixMissingExports' alreadyExportedRe and
 * declRe both scanned the target file's RAW, unmasked text — same bug class
 * as #1900 (buildLocalExportMap), just in this sibling function. A comment
 * merely MENTIONING an export (an old draft's `export const Name` kept "for
 * reference") makes alreadyExportedRe wrongly think the real declaration is
 * already exported, so the fix is skipped entirely; and even when it isn't
 * skipped, declRe's un-masked `.match()` can bind to a decoy declaration
 * sitting inside an earlier comment instead of the real one.
 */
describe('buildSandpackFiles — fixMissingExports is comment-blind to a merely-mentioned export (#1919)', () => {
  it('still exports a genuinely unexported declaration when a comment falsely claims it is already exported', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Footer } from './components/Footer'\nexport default function App(){ return <Footer/> }",
      '/components/Footer.tsx': [
        '// An older draft of this file additionally did:',
        '// export const Footer = () => <footer>old</footer>',
        'function Footer() { return <footer>hi</footer> }',
      ].join('\n'),
    })
    expect(built['/components/Footer.tsx']).toMatch(/^export function Footer\b/m)
  })

  it('exports the real declaration, not a decoy with the same shape sitting inside an earlier block comment', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Footer } from './components/Footer'\nexport default function App(){ return <Footer/> }",
      '/components/Footer.tsx': [
        '/* removed, kept for reference:',
        '   function Footer() { return <footer>old</footer> }',
        '*/',
        'function Footer() { return <footer>hi</footer> }',
      ].join('\n'),
    })
    // The export keyword must land on the REAL (second) declaration, not
    // get spliced into dead comment text on the decoy (first) one.
    expect(built['/components/Footer.tsx']).toMatch(/^export function Footer\b/m)
    expect(built['/components/Footer.tsx']).not.toContain('export function Footer() { return <footer>old</footer> }')
  })
})

describe('buildSandpackFiles — main-file default-export synthesis handles more than `export default function Name` (#1523-class)', () => {
  it('synthesizes a default export for a root component declared as an arrow const with only a bare `export { Name }` list (real crash: /index.tsx does `import App from \'./App\'`, which resolved to undefined pre-fix)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "const HomePage = () => { return <div>hi</div> }\nexport { HomePage }",
    })
    expect(built['/App.tsx']).toMatch(/export default HomePage\s*$/m)
  })

  it('synthesizes a default export for a root component declared as a class, not just a function', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "class HomePage extends React.Component { render() { return <div>hi</div> } }\nexport { HomePage }",
    })
    expect(built['/App.tsx']).toMatch(/export default HomePage\s*$/m)
  })

  it('picks the LAST JSX-returning component, not the first declaration in the file, when a sibling helper is declared earlier', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "const Helper = () => { return <span>not root</span> }\nconst HomePage = () => { return <div><Helper/></div> }\nexport { Helper, HomePage }",
    })
    expect(built['/App.tsx']).toMatch(/export default HomePage\s*$/m)
  })

  // Real bug found this run (static analysis + direct repro, no live
  // network access): the synthesis guard above used to be a plain
  // `!mainCode.includes('export default')` check — literal-text, blind to
  // a renamed default export via a named-export list (`export { Dashboard
  // as default }`). That left the guard true even though a default export
  // already existed, so a SECOND `export default <name>` got appended.
  // Two `export default` statements in one module is a hard SyntaxError
  // ("Only one default export allowed per module") — worse than the
  // already-tracked "which name is the real default" ambiguity (#1617),
  // since the assembled /App.tsx no longer parses at all.
  it('does NOT append a second default export when the file already has a renamed default via `export { Name as default }`', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "function Dashboard() { return (<div>dash</div>) }\nfunction Footer() { return (<div>footer</div>) }\nexport { Dashboard as default }",
    })
    const exportDefaultCount = (built['/App.tsx'].match(/export\s+default\b/g) || []).length
    expect(exportDefaultCount).toBe(0)
    expect(built['/App.tsx']).toMatch(/export\s*\{\s*Dashboard\s+as\s+default\s*\}/)
  })
})

describe('buildSandpackFiles — React/hooks import injection is comment-blind to a merely-mentioned "import React" (overnight-loop 2026-10-31)', () => {
  // Real bug found this run, confirmed via a direct repro before filing: the
  // guard deciding whether to prepend `import React[, { hooks }] from
  // 'react'` used to be a plain `!mainCode.includes('import React')` check —
  // literal text, blind to the SAME text appearing inside a `//`/`/* */`
  // comment rather than a real import statement. A generated app with a
  // leftover `// TODO: import React from 'react'` note and real `useState`
  // usage but NO real import wrongly skipped the injection entirely, so the
  // assembled /App.tsx referenced `useState`/React's JSX runtime with
  // nothing actually importing them — "useState is not defined" /
  // "React is not defined" at render, the exact blank-preview crash class
  // this file's safety nets exist to prevent.
  it('still injects a real `import React` when the only "import React" text is inside a line comment', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "// TODO: import React from 'react' once we wire this up\nfunction App() { const [count, setCount] = useState(0); return (<div onClick={() => setCount(count + 1)}>{count}</div>) }\nexport default App",
    })
    expect(built['/App.tsx']).toMatch(/^import React/m)
  })

  it('still injects the real hooks import (not just bare React) when the only "import React" mention is inside a block comment', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "/* import React from 'react' -- leftover note */\nfunction App() { const [count, setCount] = useState(0); return (<div onClick={() => setCount(count + 1)}>{count}</div>) }\nexport default App",
    })
    expect(built['/App.tsx']).toMatch(/^import React, \{ useState \} from 'react'/m)
  })

  it('does NOT double-import when a real `import React` statement is already present', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import React, { useState } from 'react'\nfunction App() { const [count, setCount] = useState(0); return (<div>{count}</div>) }\nexport default App",
    })
    const importReactCount = (built['/App.tsx'].match(/^import React\b/gm) || []).length
    expect(importReactCount).toBe(1)
  })

  // Follow-up found this same run: masking comments alone isn't enough -- a
  // landing page rendering a "Quickstart" code sample as a quoted/template
  // string containing the literal text "import React from 'react'" is just
  // as real-world as a leftover comment, and fooled the comment-only mask
  // the same way.
  it('still injects a real `import React` when the only "import React" text is inside a double-quoted string (e.g. a rendered code sample)', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "function App() { const [count, setCount] = useState(0); const sample = \"import React from 'react'\"; return (<div><pre>{sample}</pre><span onClick={() => setCount(count + 1)}>{count}</span></div>) }\nexport default App",
    })
    expect(built['/App.tsx']).toMatch(/^import React, \{ useState \} from 'react'/m)
  })

  it('still injects a real `import React` when the only "import React" text is inside a template-literal code sample', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        'function App() { const [count, setCount] = useState(0); const sample = `import React from \'react\'\\nfunction Widget() {}`; return (<div><pre>{sample}</pre><span onClick={() => setCount(count + 1)}>{count}</span></div>) }\nexport default App',
    })
    expect(built['/App.tsx']).toMatch(/^import React, \{ useState \} from 'react'/m)
  })

  // Found this run: the template-literal scanner feeding
  // maskCommentsAndStrings() didn't skip over a `${}` interpolation's OWN
  // nested backtick template literal, so it stopped masking at that inner
  // backtick instead of the real outer closing one — leaving a literal
  // "import React"/hook mention inside the unmasked tail unmasked too.
  it('still masks a template literal whose `${}` interpolation nests its own backtick strings (so a lookalike "import React" inside stays masked)', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        'function App() { const [count, setCount] = useState(0); const cls = `base ${count > 0 ? `import React` : `idle`}`; return (<div className={cls} onClick={() => setCount(count + 1)}>{count}</div>) }\nexport default App',
    })
    expect(built['/App.tsx']).toMatch(/^import React, \{ useState \} from 'react'/m)
  })

  // Found this run: the react/hooks import-injection check for a SIBLING
  // (non-entry) generated file never masked comments/strings at all — unlike
  // the mainCode/App.tsx check right above, which only got the masking fix
  // because of this exact false-positive shape. A sibling component using a
  // hook, with no real import, but rendering a "Quickstart" code sample
  // string that merely mentions `from 'react'`, wrongly read as "already
  // imported" and silently shipped with zero react import at all.
  it('still injects a real `import React` into a SIBLING (non-entry) file when its only "from \'react\'" text is inside a rendered string sample', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "import Header from './components/Header'\nexport default function App() { return <Header/> }",
      '/components/Header.tsx':
        'export default function Header() { const [open, setOpen] = useState(false); const sample = "import React from \'react\'"; return (<pre>{sample}</pre>) }',
    })
    expect(built['/components/Header.tsx']).toMatch(/^import React, \{ useState \} from 'react'/m)
  })
})

describe('buildSandpackFiles — shadcn/AIKit auto-import "already imported" guard is comment-blind to a merely-mentioned import line (overnight-loop 2026-10-31)', () => {
  // Real bug found this run, confirmed via a direct repro before filing:
  // both the shadcn and the AIKit auto-import safety nets decide a
  // component is "already imported" (and so skip injecting the real
  // import) via a plain `import\s+.*\bName\b.*from\s+` regex run against
  // the WHOLE raw file text — blind to that same text appearing inside a
  // `//`/`/* */` comment (e.g. a leftover
  // `// import { Button } from './components/ui/button'` note) rather than
  // a real import statement. A generated app with such a comment, a REAL
  // `<Button>` JSX usage, and no real import wrongly has its import
  // injection skipped — "Button is not defined" at render, the exact
  // blank-preview crash class this file's safety nets exist to prevent.
  it('still injects the real shadcn import when the only "already imported"-looking text is inside a line comment', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "// import { Button } from './components/ui/button'\nfunction App() { return (<div><Button>Click</Button></div>) }\nexport default App",
    })
    expect(built['/App.tsx']).toMatch(/^import \{ Button \} from/m)
  })

  it('still injects the real AIKit import when the only "already imported"-looking text is inside a block comment', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "/* import { MetricCard } from './components/aikit' -- leftover note */\nfunction App() { return (<div><MetricCard label=\"x\" value={1} /></div>) }\nexport default App",
    })
    expect(built['/App.tsx']).toMatch(/^import \{ MetricCard \} from/m)
  })

  it('does NOT double-import a shadcn component when a real import statement is already present', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Button } from './components/ui/button'\nfunction App() { return (<div><Button>Click</Button></div>) }\nexport default App",
    })
    const importCount = (built['/App.tsx'].match(/^import \{ Button \} from/gm) || []).length
    expect(importCount).toBe(1)
  })
})

/**
 * Real bug, same shape as the shadcn/AIKit guard above but found in the
 * lucide-react missing-icon injector itself (overnight-loop, 2026-11-08):
 * that block was the one left testing raw, unmasked `fixed` instead of
 * `maskCommentsAndStrings(fixed)` — the AIKit block and the shadcn block in
 * this same function both already switched. A comment merely mentioning
 * `<Icon` or `icon: Icon` (never actually rendered) got read as real usage
 * and injected an unused `import { Icon } from 'lucide-react'`.
 */
describe('buildSandpackFiles — lucide-react missing-icon injector is comment-blind to a merely-mentioned icon (overnight-loop 2026-11-08)', () => {
  it('does NOT inject an icon whose only mention is inside a line comment as a JSX-tag-shaped example', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        '// e.g. <Shield className="h-4 w-4" />\nfunction App() { return (<div>Hello</div>) }\nexport default App',
    })
    // The comment text itself is untouched (only detection is masked) — only
    // a spurious IMPORT of Shield would be the bug.
    expect(built['/App.tsx']).not.toMatch(/from ['"]lucide-react['"]/)
  })

  it('does NOT inject an icon whose only mention is inside a comment as an "icon: Name" example', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        '// uses icon: Settings for the config page\nfunction App() { return (<div>Hello</div>) }\nexport default App',
    })
    expect(built['/App.tsx']).not.toMatch(/from ['"]lucide-react['"]/)
  })

  it('still injects a genuinely-used icon alongside an unrelated comment mentioning a different icon', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        '// e.g. <Shield className="h-4 w-4" />\nfunction App() { return (<div><Bell/></div>) }\nexport default App',
    })
    const lucideImport = built['/App.tsx'].match(/import \{ ([^}]*) \} from 'lucide-react'/)
    expect(lucideImport?.[1]).toBe('Bell')
  })
})

/**
 * Real bug found this run (#1891): two more "already imported"/"is used"
 * safety-net checks in buildSandpackFiles() were left testing raw, unmasked
 * text — the same gap the shadcn/AIKit checks right above were already
 * fixed for, and the one PR #1873 fixes for THIS SAME lucide block's
 * "is used" (`missingIcons`) half, but not its "already imported" half, and
 * not the local-sibling-import block at all.
 */
describe('buildSandpackFiles — lucide "already imported" and local-sibling-import checks are comment-blind (overnight loop, #1891)', () => {
  it('still injects the real lucide-react import when the only existing import is inside a line comment (a real, uncommented usage must not be treated as already satisfied)', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "// import { Zap } from 'lucide-react'\nexport default function App() { return (<div><Zap className=\"h-5 w-5\" /></div>) }",
    })
    expect(built['/App.tsx']).toMatch(/^import\s*\{[^}]*\bZap\b[^}]*\}\s*from\s*['"]lucide-react['"]/m)
  })

  it('still injects the real lucide-react import when the stale commented-out import line is indented (leading whitespace before `//`)', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App() {\n  // import { Zap } from 'lucide-react'\n  return (<div><Zap className=\"h-5 w-5\" /></div>)\n}",
    })
    expect(built['/App.tsx']).toMatch(/^import\s*\{[^}]*\bZap\b[^}]*\}\s*from\s*['"]lucide-react['"]/m)
  })

  it('still merges a missing lucide icon into a REAL existing import even when a commented-out lucide import line also appears earlier in the file', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "// import { Zap } from 'lucide-react'\nimport { Tag } from 'lucide-react'\nexport default function App() { return (<div><Tag/><Zap/></div>) }",
    })
    expect(built['/App.tsx']).toMatch(/import\s*\{[^}]*\bTag\b[^}]*\}\s*from\s*['"]lucide-react['"]/)
    expect(built['/App.tsx']).toMatch(/import\s*\{[^}]*\bZap\b[^}]*\}\s*from\s*['"]lucide-react['"]/)
    // Only one REAL (uncommented) lucide-react import — the leftover
    // commented-out line is untouched, but must not have been merged into
    // or duplicated as a second real import statement.
    expect(built['/App.tsx'].match(/^import\s*\{[^}]*\}\s*from\s*['"]lucide-react['"]/gm)?.length).toBe(1)
  })

  it('still injects the real local-sibling import when the only "already imported"-looking text is inside a line comment', () => {
    const built = buildSandpackFiles({
      '/src/App.tsx': "import Dash from './components/Dash'\nexport default function App(){ return <Dash/> }",
      '/src/components/Dash.tsx':
        "// import { Hero } from './Hero'\nexport default function Dash(){ return <Hero title=\"x\"/> }",
      '/src/components/Hero.tsx': "export function Hero({ title }: { title: string }) { return <div>{title}</div> }",
    })
    expect(built['/src/components/Dash.tsx']).toMatch(/^import\s*\{\s*Hero\s*\}\s*from\s*['"]\.\/Hero['"]/m)
  })

  it('does NOT inject a local-sibling import when the only usage is inside a comment (no real JSX tag)', () => {
    const built = buildSandpackFiles({
      '/src/App.tsx': "import Dash from './components/Dash'\nexport default function App(){ return <Dash/> }",
      '/src/components/Dash.tsx':
        "// <Hero title=\"x\"/>\nexport default function Dash(){ return <div>hi</div> }",
      '/src/components/Hero.tsx': "export function Hero({ title }: { title: string }) { return <div>{title}</div> }",
    })
    expect(built['/src/components/Dash.tsx']).not.toMatch(/from\s*['"]\.\/Hero['"]/)
  })
})

/**
 * Real production bug (#2026, found live, company 'revela'): a model-
 * invented identifier used as a JSX tag with NO import statement anywhere
 * and no local declaration — not a path/subpath mistake on a REAL AIKit/
 * shadcn/lucide/sibling name (every other injector above already handles
 * that), but a wholly hallucinated name none of those lists recognize at
 * all (e.g. `MenuIcon`/`XIcon`/`LoginIcon` — lucide's real exports for the
 * same concepts are `Menu`/`X`/`LogIn`, no `Icon` suffix). Left alone this
 * throws "X is not defined" on render, crashing the whole preview. This
 * catch-all synthesizes a trivial local inert declaration so it renders
 * nothing instead.
 */
describe('buildSandpackFiles — undeclared-JSX catch-all stub for a wholly hallucinated identifier (#2026)', () => {
  it('reproduces the real revela shape: MenuIcon/XIcon used in a ternary (default branch unconditionally rendered), no import anywhere', () => {
    const built = buildSandpackFiles({
      '/src/components/Navbar.tsx':
        "import React, { useState } from 'react'\nexport default function Navbar(){ const [open] = useState(false); return <nav>{open ? <XIcon size={24}/> : <MenuIcon size={24}/>}</nav> }",
    })
    expect(built['/src/components/Navbar.tsx']).toMatch(/^const XIcon = /m)
    expect(built['/src/components/Navbar.tsx']).toMatch(/^const MenuIcon = /m)
  })

  it('reproduces the real revela shape: three hallucinated icon names inside an object-literal `icon:` property, not just a bare JSX tag', () => {
    const built = buildSandpackFiles({
      '/src/components/HowItWorks.tsx':
        "import React from 'react'\nconst steps = [{ icon: <LoginIcon size={28}/> }, { icon: <AnalyticsIcon size={28}/> }, { icon: <LightningIcon size={28}/> }]\nexport default function HowItWorks(){ return <div>{steps.map((s,i) => <div key={i}>{s.icon}</div>)}</div> }",
    })
    for (const name of ['LoginIcon', 'AnalyticsIcon', 'LightningIcon']) {
      expect(built['/src/components/HowItWorks.tsx']).toMatch(new RegExp(`^const ${name} = `, 'm'))
    }
  })

  it('the synthesized stub is a real, valid component: renders its children (or null) and never throws when called', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <div><Ghost>hi</Ghost><Ghost/></div> }",
    })
    const match = built['/App.tsx'].match(/^const Ghost = (.+);$/m)
    expect(match).toBeTruthy()
    // eslint-disable-next-line no-eval
    const Ghost = eval(match![1])
    expect(Ghost({ children: 'hi' })).toBe('hi')
    expect(Ghost({})).toBeNull()
    expect(Ghost()).toBeNull()
  })

  it('does NOT stub a real shadcn name — the existing shadcn injector already resolves it with a real import, so this catch-all never fires for it', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Separator/> }",
    })
    expect(built['/App.tsx']).toMatch(/from\s*['"]\.\/components\/ui\/separator['"]/)
    expect(built['/App.tsx']).not.toMatch(/^const Separator = /m)
  })

  it('does NOT stub a real AIKit name — the existing AIKit injector already resolves it with a real import', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <MetricCard/> }",
    })
    expect(built['/App.tsx']).toMatch(/from\s*['"]\.\/components\/aikit['"]/)
    expect(built['/App.tsx']).not.toMatch(/^const MetricCard = /m)
  })

  it('does NOT stub a real lucide-react icon — the existing lucide injector already resolves it with a real import', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Zap/> }",
    })
    expect(built['/App.tsx']).toMatch(/from\s*['"]lucide-react['"]/)
    expect(built['/App.tsx']).not.toMatch(/^const Zap = /m)
  })

  it('does NOT ALSO stub a name that already has a real import statement — an unresolvable npm import is left to the existing stubUnresolvableBareImports net (its own, differently-shaped Proxy stub), not duplicated by this catch-all', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { WeirdThing } from 'some-npm-package'\nexport default function App(){ return <WeirdThing/> }",
    })
    // Exactly one declaration of WeirdThing (the pre-existing unresolvable-
    // import net's own Proxy stub) — this catch-all must not add a second,
    // conflicting one (which would be a real "already declared" SyntaxError).
    expect(built['/App.tsx'].match(/\bWeirdThing\s*=\s*new Proxy\(/g)?.length).toBe(1)
    expect(built['/App.tsx']).not.toMatch(/^const WeirdThing = \(props\) =>/m)
  })

  it('does NOT stub a name that is locally declared as a function in the same file', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "function Badge2(){ return <span>hi</span> }\nexport default function App(){ return <Badge2/> }",
    })
    expect(built['/App.tsx']).not.toMatch(/^const Badge2 = /m)
  })

  it('does NOT stub a name that is locally declared as a const arrow component in the same file', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "const Thing = () => <span>hi</span>\nexport default function App(){ return <Thing/> }",
    })
    expect(built['/App.tsx'].match(/^const Thing\b/gm)?.length).toBe(1)
  })

  it('does NOT stub a name destructured from props/params in the same file (dynamic component reference, not a missing import)', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App({ Icon }){ return <Icon/> }",
    })
    expect(built['/App.tsx']).not.toMatch(/^const Icon = /m)
  })

  it('does NOT stub React or Fragment — known ambient globals a component may use without any import', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <React.Fragment><Fragment/></React.Fragment> }",
    })
    expect(built['/App.tsx']).not.toMatch(/^const React = /m)
    expect(built['/App.tsx']).not.toMatch(/^const Fragment = /m)
  })

  it('is comment-blind: a hallucinated name only MENTIONED as a JSX tag inside a comment is never stubbed', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "// example: <GhostWidget/>\nexport default function App(){ return <div>hi</div> }",
    })
    expect(built['/App.tsx']).not.toMatch(/^const GhostWidget = /m)
  })

  it('still stubs a real, genuinely-undeclared usage even when an unrelated comment mentions a different hallucinated name', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "// example: <GhostWidget/>\nexport default function App(){ return <RealGhost/> }",
    })
    expect(built['/App.tsx']).not.toMatch(/^const GhostWidget = /m)
    expect(built['/App.tsx']).toMatch(/^const RealGhost = /m)
  })

  it('does NOT stub a member-expression JSX tag (`<Foo.Bar>`) — only a bare tag is this catch-all\'s shape', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App(){ return <ns.Thing/> }",
    })
    expect(built['/App.tsx']).not.toMatch(/^const ns = /m)
  })

  it('declares each undeclared name only once even when used as a JSX tag multiple times', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App(){ return <div><Ghost/><Ghost/><Ghost>x</Ghost></div> }",
    })
    expect(built['/App.tsx'].match(/^const Ghost = /gm)?.length).toBe(1)
  })
})

/**
 * Real production bug (#2029, root-caused via static analysis + local
 * reproduction, company 'younova'): buildLocalExportMap() only recognizes a
 * NAMED export (`export const/function/class Name`), so a sibling
 * default-exported in either common shape — inline `export default function
 * Name() {}`, or the equally common two-step `function Name() {}` ...
 * `export default Name;` (younova's real TaskList.tsx uses the two-step
 * shape) — was invisible to the sibling-import injector. Before #2026's
 * catch-all existed this crashed outright ("Name is not defined"); after
 * #2026 it's silently and more dangerously masked — the catch-all can't
 * tell a real default-exported sibling apart from a truly-hallucinated
 * name, so it stubbed the real, working component to an inert no-op
 * instead of ever importing it.
 */
describe('buildSandpackFiles — sibling-import injector recognizes a default-exported component (#2029)', () => {
  it('imports a sibling exported via the two-step shape (declare, then a separate `export default Name;`) — the exact younova/TaskList repro', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App(){ return <TaskList projectId={1} tasks={[]} updateTasks={()=>{}} /> }",
      '/components/TaskList.tsx': [
        'function TaskList({ projectId, tasks, updateTasks }) {',
        '  return <ul>{tasks.length}</ul>',
        '}',
        'export default TaskList;',
      ].join('\n'),
    })
    expect(built['/App.tsx']).toContain("import TaskList from './components/TaskList'")
    // Must NOT fall through to #2026's catch-all stub for the same name.
    expect(built['/App.tsx']).not.toMatch(/^const TaskList = \(props\)/m)
  })

  it('imports a sibling exported via the inline shape (`export default function Name() {}`)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <PriceTag/> }",
      '/components/PriceTag.tsx': 'export default function PriceTag() { return <span>new</span> }',
    })
    expect(built['/App.tsx']).toContain("import PriceTag from './components/PriceTag'")
    expect(built['/App.tsx']).not.toMatch(/^const PriceTag = \(props\)/m)
  })

  it('imports a sibling exported via the inline shape for a class component', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Boundary/> }",
      '/components/Boundary.tsx': 'export default class Boundary extends React.Component { render() { return null } }',
    })
    expect(built['/App.tsx']).toContain("import Boundary from './components/Boundary'")
  })

  it('does NOT emit a named import for a default-exported sibling — that would itself crash with "does not provide an export named"', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <PriceTag/> }",
      '/components/PriceTag.tsx': 'export default function PriceTag() { return <span>new</span> }',
    })
    expect(built['/App.tsx']).not.toContain("import { PriceTag }")
  })

  it('does not claim a name for a bare `export default Name;` when Name has no actual local declaration in that file (re-exporting some other expression, not a real local component)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Wrapped/> }",
      '/components/Wrapped.tsx': [
        "import Wrapped from 'some-external-lib'",
        'export default Wrapped;',
      ].join('\n'),
    })
    expect(built['/App.tsx']).not.toContain("import Wrapped from './components/Wrapped'")
  })

  it('leaves an anonymous default export (no name to offer) alone — falls through to #2026 catch-all instead of crashing', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Anon/> }",
      '/components/Anon.tsx': 'export default function() { return null }',
    })
    expect(built['/App.tsx']).not.toContain("import Anon from")
    expect(built['/App.tsx']).toMatch(/^const Anon = \(props\)/m)
  })

  it('drops an ambiguous default-export name claimed by two different files, same safety as the named-export map', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Widget/> }",
      '/components/WidgetA.tsx': 'export default function Widget() { return <div>a</div> }',
      '/components/WidgetB.tsx': 'export default function Widget() { return <div>b</div> }',
    })
    expect(built['/App.tsx']).not.toContain("import Widget from './components/WidgetA'")
    expect(built['/App.tsx']).not.toContain("import Widget from './components/WidgetB'")
  })

  it('prefers a real named export over a same-named default export elsewhere (named map wins, no double-import)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Panel/> }",
      '/components/Panel.tsx': 'export function Panel() { return <div>named</div> }',
    })
    const importLines = (built['/App.tsx'].match(/^import .*Panel.*$/gm) || [])
    expect(importLines).toHaveLength(1)
    expect(importLines[0]).toContain("import { Panel } from './components/Panel'")
  })

  it('is comment-blind to a merely-mentioned `export default Name;` (#1900-class safety, same as buildLocalExportMap)', () => {
    const built = buildSandpackFiles({
      '/App.tsx': "export default function App(){ return <Old/> }",
      '/components/Old.tsx': [
        '// Previously: export default Old (removed)',
        'function Old() { return null }',
      ].join('\n'),
    })
    expect(built['/App.tsx']).not.toContain("import Old from")
  })

  it('does not inject a self-import when the default-exporting file is the consuming file itself', () => {
    const built = buildSandpackFiles({
      '/components/Self.tsx': [
        'function Self() { return <div><Self/></div> }',
        'export default Self;',
      ].join('\n'),
    })
    expect(built['/components/Self.tsx']).not.toContain("import Self from")
  })
})

/**
 * Real bug found live this run (younova's StudyStats.tsx: "Cards you're
 * struggling with"; a letterpress-idea company's Configurator.tsx: "We'll
 * be in touch"; shutter's Footer.tsx: "who'd rather shoot"): an apostrophe
 * inside plain JSX TEXT content (a contraction — ordinary in marketing
 * copy) is not a JS string-literal delimiter, but maskCommentsAndStrings()
 * always treated a bare `'` as opening one and scanned forward for the next
 * `'` to close it. That next `'` is normally a REAL string literal's own
 * opening quote elsewhere in the file, so the mask inverted from that point
 * on — real code masked as if it were string content, and real string
 * content left visible as if it were code — for the rest of the file. Every
 * shadcn/AIKit/lucide/sibling-import "already imported"/"is used" check
 * below runs against this masked view, so a real shadcn/AIKit/lucide/local-
 * sibling JSX usage anywhere AFTER the contraction silently failed every
 * one of those checks and got no import injected at all — confirmed live
 * for 3 real companies (`<Badge>`, 10 different shadcn components in one
 * file, `<Separator>` respectively), each previously reported as a false
 * "still broken" result until this fix landed.
 */
describe('buildSandpackFiles — apostrophe in JSX text content does not desync string masking', () => {
  it('still injects a shadcn import for a component used AFTER a contraction in JSX text', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App(){ return <div><p>Cards you're struggling with</p><Badge>New</Badge></div> }",
    })
    expect(built['/App.tsx']).toContain("from './components/ui/badge'")
  })

  it('still injects a shadcn import after multiple different contractions in JSX text', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App(){ return <div><p>We'll be in touch. Built for creatives who'd rather shoot than admin.</p><Separator/></div> }",
    })
    expect(built['/App.tsx']).toContain("from './components/ui/separator'")
  })

  it('still injects every shadcn import used after a contraction, even many components deep', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App(){ return <div><p>It's ready</p><Card><CardHeader><CardTitle>Hi</CardTitle></CardHeader><CardContent><Button/><Input/><Label/></CardContent></Card></div> }",
    })
    const app = built['/App.tsx']
    expect(app).toContain("from './components/ui/card'")
    expect(app).toContain("from './components/ui/button'")
    expect(app).toContain("from './components/ui/input'")
    expect(app).toContain("from './components/ui/label'")
  })

  it('does not break masking of a genuine string literal elsewhere in the same file', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "import { Tag } from 'lucide-react'\nexport default function App(){ const label = 'don\\'t skip this'; return <div><Tag/><Badge/></div> }",
    })
    expect(built['/App.tsx']).toContain("from './components/ui/badge'")
    // the real import is untouched, and the genuine string content survives
    expect(built['/App.tsx']).toContain("from 'lucide-react'")
  })

  it('still treats a real string literal opened after an operator/bracket as a real string (not prose)', () => {
    const built = buildSandpackFiles({
      '/App.tsx':
        "export default function App(){ const items = ['a', 'b']; return <div>{items[0]}<Badge/></div> }",
    })
    expect(built['/App.tsx']).toContain("from './components/ui/badge'")
  })
})
