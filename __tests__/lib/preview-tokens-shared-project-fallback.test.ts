import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Governing-priority item 2b (overnight render/dashboard-integrity loop) —
 * mintPreviewDbToken() used to return '' outright for any company with no
 * dedicated `zerodbProjectId` (the common, unprovisioned case), which
 * silently disabled lib/sandpack/db-token-shim.ts's sandpackDbTokenShim()
 * entirely for every Sandpack rendering of that company — no /api/db
 * origin-rewrite, no deterministic visitor beacon. See preview-tokens.ts's
 * updated doc comment for the full root-cause writeup. Confirmed live via
 * the public /api/build/provision?slug= endpoint on two real companies
 * (`beacon`, `luminary`) that have reached a fully-rendered, shareable
 * `/build/{slug}` state with zerodbProjectId: null.
 */

const h = vi.hoisted(() => ({
  resolveAppVerified: vi.fn(),
}))

vi.mock('@/lib/build/app-registry', () => ({
  resolveAppVerified: h.resolveAppVerified,
}))

import { mintPreviewDbToken } from '@/lib/build/preview-tokens'
import { verifyAppDataToken } from '@/lib/build/app-data-token'

const SHARED_PROJECT_ID = process.env.ZERODB_PROJECT_ID || '5dfbc60c-7463-4e21-ac68-9bbe536f9adf'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('mintPreviewDbToken — shared-project fallback for unprovisioned companies', () => {
  it('mints a token for the company\'s OWN project when it has one (unchanged behavior)', async () => {
    h.resolveAppVerified.mockResolvedValue({
      verified: true,
      entry: { chatId: 'chat-1', zerodbProjectId: 'own-project-abc' },
    })

    const token = await mintPreviewDbToken('wrench', 'chat-1')
    expect(token).not.toBe('')
    const payload = verifyAppDataToken(token)
    expect(payload?.projectId).toBe('own-project-abc')
  })

  it('falls back to the SHARED project (not empty) when the company has no zerodbProjectId', async () => {
    h.resolveAppVerified.mockResolvedValue({
      verified: true,
      entry: { chatId: 'chat-2', zerodbProjectId: undefined },
    })

    const token = await mintPreviewDbToken('beacon', 'chat-2')
    expect(token).not.toBe('')
    const payload = verifyAppDataToken(token)
    expect(payload?.projectId).toBe(SHARED_PROJECT_ID)
  })

  it('still mints nothing when the chatId binding does not match (unchanged security check)', async () => {
    h.resolveAppVerified.mockResolvedValue({
      verified: true,
      entry: { chatId: 'real-chat-id', zerodbProjectId: undefined },
    })

    const token = await mintPreviewDbToken('luminary', 'someone-elses-chat-id')
    expect(token).toBe('')
  })

  it('still mints nothing when the registry has no entry at all', async () => {
    h.resolveAppVerified.mockResolvedValue({ verified: true, entry: null })

    const token = await mintPreviewDbToken('no-such-company', 'chat-3')
    expect(token).toBe('')
  })

  it('still rejects a malformed slug before ever calling the registry', async () => {
    const token = await mintPreviewDbToken('not a valid slug!', 'chat-4')
    expect(token).toBe('')
    expect(h.resolveAppVerified).not.toHaveBeenCalled()
  })
})
