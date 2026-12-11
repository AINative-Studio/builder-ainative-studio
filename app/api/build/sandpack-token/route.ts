/**
 * GET /api/build/sandpack-token?slug=X&chatId=Y (#1574) — mints the same
 * per-company data + primitive-proxy tokens app/build/[slug]/page.tsx mints
 * server-side for the standalone share-page Sandpack preview
 * (lib/build/preview-tokens.ts), for callers with no server boundary to
 * mint from directly: components/build/artifacts/Preview.tsx — the client
 * component rendering a Sandpack multi-file preview inside the founder's
 * own, in-session Live dashboard.
 *
 * ROOT CAUSE this closes (#1561's own documented follow-up, confirmed live
 * on a real company, `groundwork`): without a token, the generated app's
 * `/api/db/*` calls fall through to app/api/db/[table]/route.ts's
 * documented legacy/unprovisioned fallback (shared project) — the write
 * still 200s, so the UI shows a clean success, but it lands in the WRONG
 * ZeroDB project, invisible to the founder's own dashboard reading from
 * their company's real scoped project. Exactly the "founder can't see their
 * own real signups" class of bug #844 was written to close, reopened here
 * for the Sandpack path specifically.
 *
 * `slug` is optional: app/preview/[id]/page.tsx (the OTHER standalone
 * shared-preview route, keyed purely by chatId — see that file's own doc
 * comment) has no slug to give at all. When `slug` is omitted, resolve the
 * registry entry by `chatId` alone (resolveAppByChatId) and use ITS slug —
 * the exact same binding (a real, non-deleted company whose own registered
 * chatId is this one) the slug-based path already requires, just reached
 * from the other direction. A chatId that resolves to no registered company
 * still mints nothing (same fail-to-empty posture as every other branch
 * here) rather than guessing.
 *
 * SECURITY: no new trust boundary. Mirrors the EXACT binding check
 * app/api/preview/[id]/route.ts's own token minting already uses and that
 * route is already public/unauthenticated by design — a token is minted
 * only for the company whose OWN registered chatId is the given `chatId`.
 * Knowing a company's slug alone (public, it's the company's own
 * `/build/{slug}` URL) is not enough on the slug+chatId path; on the
 * chatId-only path, chatId alone is already sufficient to read that
 * company's full generated source via the sibling, equally-unauthenticated
 * /api/generation/{id}/files and /api/preview/{id} routes, so resolving the
 * slug server-side from chatId alone exposes nothing new. No session/auth
 * check is added on top of this because none exists on the sibling preview
 * route either — this is the same security model, just reachable from
 * additional callers.
 */
import { NextRequest } from 'next/server'
import { mintPreviewDbToken, mintPreviewPrimitiveTokens } from '@/lib/build/preview-tokens'
import { resolveAppByChatId } from '@/lib/build/app-registry'

export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
  const chatId = request.nextUrl.searchParams.get('chatId')?.trim() || ''
  if (!chatId) {
    return Response.json({ dbToken: '', primitiveTokens: {} }, { status: 400 })
  }

  let slug = request.nextUrl.searchParams.get('slug')?.trim() || null
  if (!slug) {
    const entry = await resolveAppByChatId(chatId).catch(() => null)
    slug = entry?.slug || null
  }
  if (!slug) {
    return Response.json({ dbToken: '', primitiveTokens: {} }, { status: 400 })
  }

  const [dbToken, primitiveTokens] = await Promise.all([
    mintPreviewDbToken(slug, chatId),
    mintPreviewPrimitiveTokens(slug, chatId),
  ])

  return Response.json({ dbToken, primitiveTokens })
}
