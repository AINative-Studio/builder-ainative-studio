import { describe, it, expect } from 'vitest'
import { detectUnknownJsxTags } from '@/lib/build/detect-unknown-jsx-tags'

describe('detectUnknownJsxTags', () => {
  const knownComponents = new Set(['Button', 'Input', 'Card'])

  it('does not flag a shadcn-style generic prop type as an unknown JSX tag', () => {
    const code = `
      function Button({ className, children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
        return <button className={className}>{children}</button>
      }
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual([])
  })

  it('does not flag a bare generic with no member access (useRef<HTMLInputElement>)', () => {
    const code = `
      function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
        const ref = useRef<HTMLInputElement>(null)
        return <input ref={ref} {...props} />
      }
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual([])
  })

  it('still flags a genuinely undeclared component used as real JSX', () => {
    const code = `
      function App() {
        return <Ghost />
      }
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual(['Ghost'])
  })

  it('still flags a real undeclared component on the same line as a generic type argument', () => {
    const code = `
      function App(props: React.HTMLAttributes<HTMLDivElement>) {
        return <Ghost {...props} />
      }
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual(['Ghost'])
  })

  it('does not treat a real component used after return/yield as a generic', () => {
    const code = `
      function App() {
        if (loading) return <Ghost />
      }
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual(['Ghost'])
  })

  it('flags an icon-map identifier only ever assigned as a bare value, never as <Tag (pathly-47FNBg/#47FNBg repro)', () => {
    const code = `
      function App() {
        const features = [
          { icon: Brain, title: 'A' },
          { icon: Target, title: 'B' },
          { icon: Users, title: 'C' },
        ]
        return features.map((feature) => <feature.icon className="w-7 h-7" />)
      }
    `
    // Brain/Target also show up as real <Brain/<Target tags elsewhere in the
    // file in the live repro; Users never does — confirm all three still get
    // caught via the icon: value alone.
    expect(detectUnknownJsxTags(code, knownComponents).sort()).toEqual(['Brain', 'Target', 'Users'])
  })

  it('does not flag an icon value that is already a known component', () => {
    const code = `
      const rows = [{ icon: Button, label: 'ok' }]
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual([])
  })

  it('matches the icon={...} JSX-prop form, not just icon:', () => {
    const code = `
      function Row() {
        return <Feature icon={Sparkle} />
      }
    `
    // Feature is also flagged here — it's a genuinely unknown real JSX tag,
    // caught by the existing <Tag scan; Sparkle is the icon-map addition.
    expect(detectUnknownJsxTags(code, knownComponents).sort()).toEqual(['Feature', 'Sparkle'])
  })

  it('does not flag a DOM/native TS type that happens to follow an icon-shaped key', () => {
    const code = `
      const x: { icon: HTMLButtonElement } = foo
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual([])
  })

  it('still flags an undeclared component used as a non-first element in a JSX array literal', () => {
    const code = `
      function Steps() {
        const icons = [<Button className="w-4 h-4" />, <Ghost className="w-4 h-4" />]
        return <div>{icons}</div>
      }
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual(['Ghost'])
  })

  it('still flags an undeclared component passed as a non-first function-call argument', () => {
    const code = `
      function App() {
        return createPortal(<Ghost />, document.body)
      }
    `
    expect(detectUnknownJsxTags(code, knownComponents)).toEqual(['Ghost'])
  })
})
