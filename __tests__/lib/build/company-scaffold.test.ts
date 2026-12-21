import { describe, it, expect } from 'vitest'
import { generateCompanyScaffold, hasDeployableEntrypoint } from '@/lib/build/company-scaffold'

/**
 * #381 — deployable-scaffold generator. Verified against the REAL Gitea repo
 * state this session (only 2 repos on the whole instance, each exactly one
 * `App.tsx` file, no package.json/Dockerfile/config at all) — these tests
 * assert the scaffold fills every one of those real gaps, never overwrites
 * a genuinely-present file, and never invents an App entrypoint that isn't
 * there.
 */

describe('hasDeployableEntrypoint', () => {
  it('true for src/App.tsx (the real, confirmed generation shape)', () => {
    expect(hasDeployableEntrypoint({ 'src/App.tsx': 'export default function App() {}' })).toBe(true)
  })

  it('true for a leading-slash path variant', () => {
    expect(hasDeployableEntrypoint({ '/src/App.tsx': 'export default function App() {}' })).toBe(true)
  })

  it('true for a bare App.tsx at repo root', () => {
    expect(hasDeployableEntrypoint({ 'App.tsx': 'export default function App() {}' })).toBe(true)
  })

  it('false for an empty FileMap', () => {
    expect(hasDeployableEntrypoint({})).toBe(false)
  })

  it('false when only unrelated files exist', () => {
    expect(hasDeployableEntrypoint({ 'README.md': 'hi' })).toBe(false)
  })
})

describe('generateCompanyScaffold — the real Driftwood/test-company shape (App.tsx only)', () => {
  const bareApp = { 'src/App.tsx': 'export default function App() { return null }' }

  it('fills package.json, tsconfig, next config, tailwind, postcss, app router shell, Dockerfile', () => {
    const result = generateCompanyScaffold(bareApp)
    expect(result['package.json']).toBeDefined()
    expect(result['tsconfig.json']).toBeDefined()
    expect(result['next.config.js']).toBeDefined()
    expect(result['tailwind.config.js']).toBeDefined()
    expect(result['postcss.config.js']).toBeDefined()
    expect(result['app/page.tsx']).toBeDefined()
    expect(result['app/layout.tsx']).toBeDefined()
    expect(result['app/globals.css']).toBeDefined()
    expect(result['Dockerfile']).toBeDefined()
    expect(result['.dockerignore']).toBeDefined()
  })

  it('preserves the original App.tsx content unchanged', () => {
    const result = generateCompanyScaffold(bareApp)
    expect(result['src/App.tsx']).toBe(bareApp['src/App.tsx'])
  })

  // Regression coverage for a real build failure found this session via a
  // genuine `npm run build` against a real Railway service: the scaffold
  // pinned tailwindcss@4 but used v3-era config/directives, producing
  // "It looks like you're trying to use tailwindcss directly as a PostCSS
  // plugin" and killing the build. Fixed to Tailwind v4's own required shape.
  it('uses Tailwind v4-correct PostCSS plugin, not the v3 direct-plugin shape', () => {
    const result = generateCompanyScaffold(bareApp)
    expect(result['postcss.config.js']).toContain('@tailwindcss/postcss')
    expect(result['postcss.config.js']).not.toMatch(/tailwindcss:\s*\{\}/)
    const pkg = JSON.parse(result['package.json'])
    expect(pkg.devDependencies['@tailwindcss/postcss']).toBeDefined()
  })

  it('globals.css uses the Tailwind v4 single-import directive, not the v3 three-directive form', () => {
    const result = generateCompanyScaffold(bareApp)
    expect(result['app/globals.css']).toContain('@import "tailwindcss"')
    expect(result['app/globals.css']).not.toContain('@tailwind base')
  })

  // Regression coverage for a second real build failure found this session:
  // the Dockerfile's runner stage always does
  // `COPY --from=builder /app/public ./public`, which fails the whole
  // Railway build ("checksum of ref ...: /app/public: not found") when
  // nothing under public/ exists — true for every real Gitea repo checked
  // this session (App.tsx only, no assets).
  it('scaffolds public/.gitkeep so the Dockerfile\'s public/ COPY never fails on a repo with no assets', () => {
    const result = generateCompanyScaffold(bareApp)
    expect(result['public/.gitkeep']).toBeDefined()
  })

  it('does NOT add public/.gitkeep when the company repo already has real files under public/', () => {
    const withPublicAsset = { ...bareApp, 'public/favicon.ico': 'binary-content-placeholder' }
    const result = generateCompanyScaffold(withPublicAsset)
    expect(result['public/.gitkeep']).toBeUndefined()
    expect(result['public/favicon.ico']).toBe('binary-content-placeholder')
  })

  it('package.json is valid, parseable JSON with a real build script', () => {
    const result = generateCompanyScaffold(bareApp)
    const pkg = JSON.parse(result['package.json'])
    expect(pkg.scripts.build).toMatch(/next build/)
    expect(pkg.dependencies.next).toBeDefined()
    expect(pkg.dependencies.react).toBeDefined()
  })

  it('does NOT add an aikit npm package — AIKit/shadcn are inlined generation files, not deps', () => {
    const result = generateCompanyScaffold(bareApp)
    const pkg = JSON.parse(result['package.json'])
    const depNames = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
    expect(depNames.some((d) => d.toLowerCase().includes('aikit'))).toBe(false)
  })

  it('app/page.tsx mounts src/App.tsx (the generator never emits this file itself)', () => {
    const result = generateCompanyScaffold(bareApp)
    expect(result['app/page.tsx']).toMatch(/from ['"]@\/App['"]/)
  })

  it('Dockerfile is a multi-stage build ending in a runnable CMD', () => {
    const result = generateCompanyScaffold(bareApp)
    expect(result['Dockerfile']).toMatch(/FROM node:20-alpine AS builder/)
    expect(result['Dockerfile']).toMatch(/FROM node:20-alpine AS runner/)
    expect(result['Dockerfile']).toMatch(/CMD \[/)
  })

  it('never mutates the input FileMap', () => {
    const input = { ...bareApp }
    generateCompanyScaffold(input)
    expect(input).toEqual(bareApp)
  })
})

describe('generateCompanyScaffold — existing files always win, never overwritten', () => {
  it('a real package.json in the payload is preserved verbatim', () => {
    const custom = {
      'src/App.tsx': 'export default function App() { return null }',
      'package.json': JSON.stringify({ name: 'custom-company-app', version: '9.9.9' }),
    }
    const result = generateCompanyScaffold(custom)
    expect(JSON.parse(result['package.json']).name).toBe('custom-company-app')
  })

  it('a leading-slash package.json still counts as present (no double-write)', () => {
    const custom = {
      '/src/App.tsx': 'export default function App() { return null }',
      '/package.json': '{"name":"leading-slash-pkg"}',
    }
    const result = generateCompanyScaffold(custom)
    expect(result['package.json']).toBeUndefined()
    expect(JSON.parse(result['/package.json']).name).toBe('leading-slash-pkg')
  })

  it('a real Dockerfile in the payload is preserved verbatim', () => {
    const custom = {
      'src/App.tsx': 'export default function App() { return null }',
      Dockerfile: 'FROM custom-base\n',
    }
    const result = generateCompanyScaffold(custom)
    expect(result['Dockerfile']).toBe('FROM custom-base\n')
  })

  it('a tailwind.config.ts (TS variant) counts as present — no duplicate .js added', () => {
    const custom = {
      'src/App.tsx': 'export default function App() { return null }',
      'tailwind.config.ts': 'export default {}',
    }
    const result = generateCompanyScaffold(custom)
    expect(result['tailwind.config.js']).toBeUndefined()
    expect(result['tailwind.config.ts']).toBe('export default {}')
  })

  it('a next.config.mjs counts as present — no duplicate .js added', () => {
    const custom = {
      'src/App.tsx': 'export default function App() { return null }',
      'next.config.mjs': 'export default {}',
    }
    const result = generateCompanyScaffold(custom)
    expect(result['next.config.js']).toBeUndefined()
  })
})

describe('generateCompanyScaffold — real multi-file generation shape (Driftwood-like)', () => {
  it('scaffolds correctly around a full 25-file AIKit/shadcn generation, leaving all real files intact', () => {
    const multiFile = {
      'src/App.tsx': 'import AIKitHeader from "./components/aikit/AIKitHeader"\nexport default function App() { return null }',
      'src/components/aikit/AIKitHeader.tsx': 'export default function AIKitHeader() { return null }',
      'src/components/ui/card.tsx': 'export function Card() { return null }',
      'src/components/ui/button.tsx': 'export function Button() { return null }',
      'public/robots.txt': 'User-agent: *',
      'public/llms.txt': '# llms.txt',
    }
    const result = generateCompanyScaffold(multiFile)
    // All 6 real files survive untouched.
    for (const key of Object.keys(multiFile)) {
      expect(result[key]).toBe(multiFile[key as keyof typeof multiFile])
    }
    // Plus the scaffold fills every missing piece.
    expect(result['package.json']).toBeDefined()
    expect(result['app/page.tsx']).toBeDefined()
    expect(result['Dockerfile']).toBeDefined()
  })
})

// Real bug confirmed live this run (overnight loop): company-scaffold.ts
// feeds the real per-company Railway/Gitea deploy (company-deploy.ts calls
// generateCompanyScaffold() directly on the raw generation with no Sandpack
// builtin merge at all) — unlike the free Sandpack preview, which always
// gets a real working `./ui/*`/`./aikit` implementation injected underneath
// via lib/sandpack/setup.ts's getBuiltinFiles(). Sampled several live
// showcase generations (wrench, crumble) whose sibling components import
// `./ui/button`/`./ui/badge`/`./ui/separator` with no real file at that path
// anywhere in the payload — renders fine in the Sandpack preview (the
// builtin fills the gap there) but would fail `next build` once actually
// deployed: "Module not found: Can't resolve './ui/button'".
describe('generateCompanyScaffold — AIKit/shadcn sibling bundle gap (Railway deploy path)', () => {
  const brokenMultiFile = {
    'src/App.tsx': "import Navbar from './components/Navbar'\nexport default function App() { return null }",
    'src/components/Navbar.tsx': "import { Button } from './ui/button'\nexport default function Navbar() { return <Button /> }",
  }

  it('fills the real shadcn ui/aikit builtin files when a sibling imports them but never writes real ones', () => {
    const result = generateCompanyScaffold(brokenMultiFile)
    expect(result['src/components/ui/button.tsx']).toBeDefined()
    expect(result['src/components/ui/button.tsx']).toMatch(/export/)
    // Duplicated to the root `components/` prefix too, same as
    // lib/sandpack/setup.ts's getBuiltinFiles() — a file one level deeper
    // than `src/App.tsx` needs the non-`src` sibling path to resolve.
    expect(result['components/ui/button.tsx']).toBeDefined()
  })

  it('fills the real AIKit builtin bundle for a `./components/aikit` / `./aikit` import too', () => {
    const result = generateCompanyScaffold({
      'src/App.tsx': "import { MetricCard } from './components/aikit'\nexport default function App() { return <MetricCard /> }",
    })
    expect(result['src/components/aikit/index.ts']).toBeDefined()
    expect(result['src/components/aikit/MetricCard.tsx']).toBeDefined()
  })

  it('never overwrites a real ui/aikit file the company actually generated itself', () => {
    const realButton = 'export function Button() { return <button className="my-real-button" /> }'
    const result = generateCompanyScaffold({
      ...brokenMultiFile,
      'src/components/ui/button.tsx': realButton,
    })
    expect(result['src/components/ui/button.tsx']).toBe(realButton)
  })

  it('does nothing when no file imports the ui/aikit sibling bundle at all', () => {
    const noUiKit = { 'src/App.tsx': 'export default function App() { return null }' }
    const result = generateCompanyScaffold(noUiKit)
    expect(result['src/components/ui/button.tsx']).toBeUndefined()
    expect(result['src/components/aikit/index.ts']).toBeUndefined()
  })
})

describe('generateCompanyScaffold — #2710: missing company-specific local component (Railway deploy path)', () => {
  // Real repro shape confirmed live this run on the "Fascia" roofing CRM
  // (49AttPLPQ4_5RgIohMhtY): App.tsx default-imports a component that was
  // never generated at all. Unlike the shadcn/AIKit case (#2196), this has
  // no builtin bundle to fall back on — the ONLY thing that can make the
  // import resolve is an inert stub.
  it('stubs a default-imported company component that was never generated, so `next build` can resolve it', () => {
    const result = generateCompanyScaffold({
      'src/App.tsx':
        "import Invoices from './components/Invoices'\nexport default function App() { return <Invoices /> }",
    })
    expect(result['src/components/Invoices.tsx']).toBeDefined()
    expect(result['src/components/Invoices.tsx']).toMatch(/export default/)
  })

  // Real repro shape confirmed live on "Flo" (BXmf9E9Nc9frHgXV4JHI3): 5
  // sibling components imported by App.tsx, none ever generated.
  it('stubs every missing sibling when several are imported at once', () => {
    const result = generateCompanyScaffold({
      'src/App.tsx': [
        "import ExpenseTracker from './components/ExpenseTracker'",
        "import CashFlowForecast from './components/CashFlowForecast'",
        'export default function App() { return <ExpenseTracker /> }',
      ].join('\n'),
    })
    expect(result['src/components/ExpenseTracker.tsx']).toBeDefined()
    expect(result['src/components/CashFlowForecast.tsx']).toBeDefined()
  })

  // Real repro shape confirmed live on "Candor" (_CdeCH8SLw7Sceo13JklI):
  // missing components imported BY NAME, not by default.
  it('stubs a named-imported missing component too, not just default imports', () => {
    const result = generateCompanyScaffold({
      'src/App.tsx':
        "import { SessionHistory } from './components/SessionHistory'\nexport default function App() { return <SessionHistory /> }",
    })
    expect(result['src/components/SessionHistory.tsx']).toBeDefined()
    expect(result['src/components/SessionHistory.tsx']).toMatch(/export const SessionHistory/)
  })

  it('never overwrites a real company component that genuinely exists', () => {
    const realInvoices = "export default function Invoices() { return <div className='real' /> }"
    const result = generateCompanyScaffold({
      'src/App.tsx': "import Invoices from './components/Invoices'\nexport default function App() { return <Invoices /> }",
      'src/components/Invoices.tsx': realInvoices,
    })
    expect(result['src/components/Invoices.tsx']).toBe(realInvoices)
  })

  it('still fills the real shadcn/AIKit bundle, not a stub, when both gaps are present together', () => {
    const result = generateCompanyScaffold({
      'src/App.tsx': [
        "import Missing from './components/Missing'",
        "import { Button } from './ui/button'",
        'export default function App() { return <Missing /> }',
      ].join('\n'),
    })
    expect(result['src/components/Missing.tsx']).toBeDefined()
    expect(result['src/components/ui/button.tsx']).toMatch(/export/)
    expect(result['src/components/ui/button.tsx']).not.toMatch(/Auto-stubbed/)
  })

  it('does nothing when every local import already resolves to a real file', () => {
    const realSidebar = 'export default function Sidebar() { return null }'
    const result = generateCompanyScaffold({
      'src/App.tsx': "import Sidebar from './components/Sidebar'\nexport default function App() { return <Sidebar /> }",
      'src/components/Sidebar.tsx': realSidebar,
    })
    expect(result['src/components/Sidebar.tsx']).toBe(realSidebar)
    expect(Object.values(result).some((content) => content.includes('Auto-stubbed'))).toBe(false)
  })
})
