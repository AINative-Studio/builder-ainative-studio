import { describe, it, expect } from 'vitest'
import { findNewCompletenessRegressions } from '@/lib/build/completeness-gate'

/**
 * #2555 — resolveTask()'s edit/nightly-loop pipeline (lib/build/task-resolver.ts)
 * never re-ran the completeness-gate detectors that register-app's
 * checkAppReady() already uses at first generation, so an edit could newly
 * introduce the closed-#2020 "JSX tag rendered with no import" defect class
 * and ship straight to merge+redeploy. findNewCompletenessRegressions()
 * diffs findMissingLocalImports/findUndeclaredJsxComponents BEFORE vs. AFTER
 * an edit so only a genuinely NEW regression is reported — a pre-existing
 * legacy defect (out of scope here, tracked at #2261) must never block an
 * unrelated edit.
 */
describe('findNewCompletenessRegressions', () => {
  it('returns [] when the edit introduces no new defect', () => {
    const before = {
      '/src/App.tsx': `import Button from './components/ui/button'\nexport default function App(){ return <div><Button/></div> }`,
      '/src/components/ui/button.tsx': `export default function Button(){ return <button/> }`,
    }
    const after = {
      ...before,
      '/src/App.tsx': `import Button from './components/ui/button'\nexport default function App(){ return <div><Button/><p>v2</p></div> }`,
    }
    expect(findNewCompletenessRegressions(before, after)).toEqual([])
  })

  it('flags a NEW undeclared JSX component introduced by the edit', () => {
    const before = {
      '/src/App.tsx': `export default function App(){ return <div>hi</div> }`,
      '/src/components/ui/card.tsx': `export function Card(){ return <div/> }`,
    }
    const after = {
      ...before,
      // the edit adds a <Card/> usage but never imports it — exactly the
      // #2020/#2468/#2489/#2490/#2542/#2544 defect shape
      '/src/App.tsx': `export default function App(){ return <div><Card/></div> }`,
    }
    expect(findNewCompletenessRegressions(before, after)).toEqual(['Card'])
  })

  it('flags a NEW missing local import introduced by the edit', () => {
    const before = {
      '/src/App.tsx': `export default function App(){ return <div>hi</div> }`,
    }
    const after = {
      '/src/App.tsx': `import Analytics from './components/Analytics'\nexport default function App(){ return <div><Analytics/></div> }`,
    }
    expect(findNewCompletenessRegressions(before, after)).toEqual(['./components/Analytics'])
  })

  it('does NOT flag a legacy defect that already existed before the edit', () => {
    const before = {
      '/src/App.tsx': `export default function App(){ return <div><Card/></div> }`,
      '/src/components/ui/card.tsx': `export function Card(){ return <div/> }`,
    }
    const after = {
      ...before,
      // unrelated edit to a different file — the pre-existing Card defect
      // in App.tsx must not block it
      '/src/components/ui/card.tsx': `export function Card(){ return <div className="v2"/> }`,
    }
    expect(findNewCompletenessRegressions(before, after)).toEqual([])
  })
})
