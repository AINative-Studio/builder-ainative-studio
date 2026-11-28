'use client'

/**
 * Standalone shared preview page (#729 fix, 2026-09-13).
 *
 * Real bug found live (verifying Cody composes AINative primitives correctly
 * — the PipeForge CRM test build): this page always iframed
 * /api/preview/{id}, which unconditionally flattens a multi-file app into a
 * single Babel module (lib/build/flatten-multifile.ts) regardless of file
 * count. Babel's bare `transform` preset (no @babel/preset-typescript) can't
 * parse real TS syntax generated apps legitimately contain — e.g. a `.tsx`
 * prop-types interface with a function-type field
 * (`onTabChange: (id: string) => void`) — so a genuinely valid multi-file app
 * 500'd with "Unexpected token" on this exact page, even though the SAME
 * files map renders correctly via Sandpack inside the live Builder chat UI
 * (components/build/artifacts/Preview.tsx, which already calls
 * shouldUseSandpack() correctly — this page just never did).
 *
 * Fix: fetch the durable files map (the same /api/generation/{id}/files
 * route the in-session Sandpack rehydration path already uses — see
 * lib/build/useRealPreview.ts) and route through shouldUseSandpack() exactly
 * like Preview.tsx does. Single-file apps are unaffected — they have no
 * durable files map, so this always falls through to the existing iframe.
 *
 * Resilience (found live, same session, on THIS exact page):
 * components/chat/sandpack-preview.tsx's bundler-side dependency fetch can
 * hang forever with no error (unfixed CodeSandbox/unpkg gap — see that
 * file's doc comment). Confirmed directly: a real chatId's Sandpack preview
 * never resolved a src for its own iframe, stuck on pending unpkg fetches
 * for the exact pinned react/react-dom/prop-types versions Sandpack's
 * bundler had resolved. A 15s watchdog (SandpackPreview's timeoutMs/
 * onTimeout) falls back to the flattened-code iframe if Sandpack hasn't
 * finished by then.
 *
 * #1561/#1574's own fix only ever covered app/build/[slug]/page.tsx
 * (StandalonePreviewFrame) and components/build/artifacts/Preview.tsx —
 * THIS page, the other standalone Sandpack renderer (linked from
 * app/showcase for every non-seed company's "view preview" link), was never
 * updated to match and still called `<SandpackPreview files={files} .../>`
 * with no dbToken/dbOrigin/chatId. Same root cause #1561/#1574 already
 * documented: a Sandpack iframe is a different origin from
 * builder.ainative.studio, so the generated app's relative `/api/db/*`
 * calls either 404 outright or (per app/api/db/[table]/route.ts's
 * no-token-at-all fallback) silently land in the shared/legacy ZeroDB
 * project instead of this company's own — invisible to the founder's real
 * dashboard, exactly the class of bug #844/#1574 closed elsewhere. This
 * page has no server boundary to mint the token from (a plain client
 * component keyed only by the `id` route param, no slug) — the same
 * constraint Preview.tsx had, and the same fix shape: mint client-side via
 * GET /api/build/sandpack-token, which (unlike Preview.tsx's call) is given
 * ONLY chatId here — that route resolves the owning company's slug from
 * chatId alone for exactly this caller (see its own doc comment).
 */

import { useEffect, useState } from 'react'
import { useParams } from 'next/navigation'
import dynamic from 'next/dynamic'
import { shouldUseSandpack } from '@/lib/build/preview-engine'

const SandpackPreview = dynamic(
  () => import('@/components/chat/sandpack-preview').then((m) => m.SandpackPreview),
  { ssr: false, loading: () => <div className="p-6 text-sm text-gray-500">Loading multi-file preview…</div> },
)

export default function PreviewPage() {
  const params = useParams()
  const id = params.id as string

  const [files, setFiles] = useState<Record<string, string> | null>(null)
  const [checkedFiles, setCheckedFiles] = useState(false)
  const [sandpackTimedOut, setSandpackTimedOut] = useState(false)

  useEffect(() => {
    let cancelled = false
    if (!id) {
      setCheckedFiles(true)
      return
    }
    fetch(`/api/generation/${id}/files`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return
        setFiles(data?.files && Object.keys(data.files).length > 0 ? data.files : null)
      })
      .catch(() => { /* no durable multi-file map — the iframe path below still works */ })
      .finally(() => { if (!cancelled) setCheckedFiles(true) })
    return () => { cancelled = true }
  }, [id])

  const useSandpack = checkedFiles && shouldUseSandpack(files) && !sandpackTimedOut

  // This page has no server boundary (plain client component, no slug — see
  // this file's own doc comment), so mint the Sandpack dbToken client-side,
  // chatId-only, the same way components/build/artifacts/Preview.tsx mints
  // its own (#1574) once it has a server-resolvable slug. Only fires once
  // Sandpack is actually going to render — no point minting a token the
  // flattened-iframe fallback path never uses.
  const [sandpackDbToken, setSandpackDbToken] = useState('')
  useEffect(() => {
    if (!useSandpack || !id) return
    let cancelled = false
    fetch(`/api/build/sandpack-token?chatId=${encodeURIComponent(id)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled && d?.dbToken) setSandpackDbToken(String(d.dbToken)) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [useSandpack, id])

  return (
    <div className="min-h-screen bg-gray-100 p-4">
      <div className="max-w-7xl mx-auto">
        <div className="bg-white rounded-lg shadow-lg p-6 mb-4">
          <h1 className="text-2xl font-bold mb-2">Preview: {id}</h1>
          <p className="text-gray-600">Generated component preview</p>
        </div>

        <div className="bg-white rounded-lg shadow-lg overflow-hidden" style={{ height: '80vh' }}>
          {useSandpack && files ? (
            <SandpackPreview
              files={files}
              timeoutMs={15000}
              onTimeout={() => setSandpackTimedOut(true)}
              dbToken={sandpackDbToken}
              dbOrigin={typeof window !== 'undefined' ? window.location.origin : undefined}
              chatId={id}
            />
          ) : (
            <iframe
              src={`/api/preview/${id}`}
              className="w-full h-full border-0"
              title={`Preview ${id}`}
              sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups"
            />
          )}
        </div>
      </div>
    </div>
  )
}
