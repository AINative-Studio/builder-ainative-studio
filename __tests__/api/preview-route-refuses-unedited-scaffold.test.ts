// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { SCAFFOLD_APP_MARKER } from '@/lib/agent/worktree-manager'

/**
 * Live finding (2026-12-22): the unedited agent seed scaffold (#348's
 * isScaffoldApp — the agent died/timed out before ever replacing
 * src/App.tsx) was being served by THIS route forever, with no error, no
 * retry, no regenerate affordance — confirmed on
 * simple-static-html-page-mz9KOM (mz9KOMxkHVwN7xszTV3pC) and
 * a-tiny-todo-app-je9g0P (je9g0Pbnge8SW2isBkYZS), both on the single-file
 * preview path (no durable `files` map). #348's own gate
 * (lib/build/ready-gate.ts's checkAppReady) only runs at
 * generation/retry-decision time, never at serving time, so once the
 * scaffold landed in the per-process cache or ZeroDB's `generatedCode`, it
 * stayed there and this route rendered it as if it were the real app.
 *
 * This route must now discard scaffold content from either source and fall
 * through to the existing (already-tested) retry/terminal-page logic
 * instead of rendering it.
 */

const SCAFFOLD_CODE = [
  "import { useState } from 'react'",
  '',
  `// ${SCAFFOLD_APP_MARKER} — the agent must REPLACE this file with the real app.`,
  'export default function App() {',
  '  return (',
  '    <div className="min-h-screen bg-gray-50 flex items-center justify-center">',
  '      <h1 className="text-2xl font-bold text-gray-900">',
  '        Preparing your app…',
  '      </h1>',
  '    </div>',
  '  )',
  '}',
].join('\n')

const REAL_CODE = [
  'export default function App() {',
  '  return <div><span>RealAppMarker</span></div>',
  '}',
].join('\n')

const h = vi.hoisted(() => ({
  getPreview: vi.fn(),
  getSSRPreview: vi.fn(),
  storePreview: vi.fn(),
  getChatData: vi.fn(),
  isPreviewStreaming: vi.fn(),
  loadGeneration: vi.fn(),
  resolveAppVerified: vi.fn(),
  hasFounderCredential: vi.fn(),
  getFilesV2: vi.fn(),
}))

vi.mock('@/lib/preview-store', () => ({
  getPreview: h.getPreview,
  getSSRPreview: h.getSSRPreview,
  storePreview: h.storePreview,
  getChatData: h.getChatData,
  isPreviewStreaming: h.isPreviewStreaming,
}))
vi.mock('@/lib/zerodb-store', () => ({ loadGeneration: h.loadGeneration }))
vi.mock('@/lib/preview-store-v2', () => ({ getFiles: h.getFilesV2 }))
vi.mock('@/lib/build/app-registry', () => ({ resolveAppVerified: h.resolveAppVerified }))
vi.mock('@/lib/build/primitive-credentials', async () => {
  const actual = await vi.importActual<typeof import('@/lib/build/primitive-credentials')>('@/lib/build/primitive-credentials')
  return { ...actual, hasFounderCredential: h.hasFounderCredential }
})

import { GET } from '@/app/api/preview/[id]/route'

describe('preview route refuses to serve the unedited agent scaffold (#348 serving-time gap)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.getSSRPreview.mockReturnValue(null)
    h.getChatData.mockReturnValue(undefined)
    h.isPreviewStreaming.mockReturnValue(false)
    h.resolveAppVerified.mockResolvedValue({ entry: null, verified: true })
    h.hasFounderCredential.mockResolvedValue(false)
    h.getFilesV2.mockReturnValue(null)
  })

  it('does not render the scaffold from the in-memory cache; falls through to the waiting/terminal page', async () => {
    h.getPreview.mockReturnValue(SCAFFOLD_CODE)
    h.loadGeneration.mockResolvedValue(null)

    const req = new NextRequest('https://builder.ainative.studio/api/preview/some-chat-id?_r=21')
    const res = await GET(req, { params: Promise.resolve({ id: 'some-chat-id' }) })
    const html = await res.text()

    expect(html).not.toContain('Preparing your app')
    expect(html).toContain('Preview Unavailable</h2>')
    expect(html).toContain('Chat ID: <code')
  })

  it('does not restore the scaffold from ZeroDB generatedCode; falls through to the waiting/terminal page', async () => {
    h.getPreview.mockReturnValue(undefined)
    h.loadGeneration.mockResolvedValue({ generatedCode: SCAFFOLD_CODE, files: {} })

    const req = new NextRequest('https://builder.ainative.studio/api/preview/some-chat-id?_r=21')
    const res = await GET(req, { params: Promise.resolve({ id: 'some-chat-id' }) })
    const html = await res.text()

    expect(html).not.toContain('Preparing your app')
    expect(html).toContain('Preview Unavailable</h2>')
    expect(html).toContain('Chat ID: <code')
    expect(h.storePreview).not.toHaveBeenCalled()
  })

  it('still renders a real, edited App normally (no false positive on genuine content)', async () => {
    h.getPreview.mockReturnValue(undefined)
    h.loadGeneration.mockResolvedValue({ generatedCode: REAL_CODE, files: {} })

    const req = new NextRequest('https://builder.ainative.studio/api/preview/some-chat-id')
    const res = await GET(req, { params: Promise.resolve({ id: 'some-chat-id' }) })
    const html = await res.text()

    expect(html).toContain('RealAppMarker')
    expect(html).not.toContain('Preview Unavailable</h2>')
  })
})
