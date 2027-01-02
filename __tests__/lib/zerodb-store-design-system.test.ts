import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Real bug found live (Meridian, https://builder.ainative.studio/build/meridian,
 * 2026-09-10): the founder's chosen design system was correctly persisted in
 * the in-memory preview store (lib/preview-store.ts), but never reached the
 * DURABLE ZeroDB store at all — saveGeneration/loadGeneration had no
 * designSystemId field. Any request whose GET /api/preview/[id] landed on a
 * DIFFERENT Railway replica than the one that ran the generation (in-memory
 * state is per-process; this is a real, confirmed multi-instance production
 * deployment) fell through to the ZeroDB restore path in
 * app/api/preview/[id]/route.ts, which had nothing to restore — the served
 * page silently reverted to plain Inter/Poppins defaults regardless of what
 * was actually chosen, even though the server correctly logged "Design
 * system chosen" at generation time.
 */

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

import { saveGeneration, loadGeneration } from '@/lib/zerodb-store'

function okResponse(payload: unknown = {}) {
  return { ok: true, json: async () => payload, text: async () => '' }
}

function lastRowData(): Record<string, unknown> {
  const call = fetchMock.mock.calls.at(-1)!
  return JSON.parse(call[1].body).row_data
}

const baseGen = {
  chatId: 'chat-meridian',
  prompt: 'build meridian landing page',
  generatedCode: 'export default function App(){ return <div/> }',
  model: 'test-model',
  codeLength: 46,
}

beforeEach(() => {
  fetchMock.mockReset()
  // #2806: zerodbRequest() now skips the network call entirely when no key
  // is configured, so these tests (which exercise the real call path) need
  // a key present.
  process.env.ZERODB_API_KEY = 'test-key'
  fetchMock.mockResolvedValue(okResponse({}))
})

describe('saveGeneration persists designSystemId (2026-09-10 fix)', () => {
  it('writes design_system_id when a design system was chosen', async () => {
    const ok = await saveGeneration({ ...baseGen, designSystemId: 'cloud' })
    expect(ok).toBe(true)
    const row = lastRowData()
    expect(row.design_system_id).toBe('cloud')
  })

  it('omits design_system_id when no design system was chosen', async () => {
    const ok = await saveGeneration({ ...baseGen })
    expect(ok).toBe(true)
    const row = lastRowData()
    expect(row.design_system_id).toBeUndefined()
  })
})

describe('loadGeneration rehydrates designSystemId (2026-09-10 fix)', () => {
  it('returns the persisted designSystemId', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        data: [
          {
            row_data: {
              chat_id: 'chat-meridian',
              prompt: 'build meridian',
              generated_code: 'export default function App(){}',
              code_length: 33,
              design_system_id: 'cloud',
            },
          },
        ],
      }),
    )
    const gen = await loadGeneration('chat-meridian')
    expect(gen?.designSystemId).toBe('cloud')
  })

  it('returns undefined designSystemId (not null/empty-string) when none was persisted', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        data: [
          {
            row_data: {
              chat_id: 'chat-meridian',
              prompt: 'build meridian',
              generated_code: 'export default function App(){}',
              code_length: 33,
            },
          },
        ],
      }),
    )
    const gen = await loadGeneration('chat-meridian')
    expect(gen?.designSystemId).toBeUndefined()
  })
})

/**
 * Design conformance persistence (#751) — mirrors designSystemId's own
 * cross-replica durability fix above: the post-generation conformance
 * result must survive in the SAME durable row, not just live in the
 * in-memory preview store or an SSE event nobody stored.
 */
describe('saveGeneration persists designConformanceStatus (#751)', () => {
  it('writes design_conformance_status when a conformance check was computed', async () => {
    const ok = await saveGeneration({ ...baseGen, designConformanceStatus: 'partial' })
    expect(ok).toBe(true)
    const row = lastRowData()
    expect(row.design_conformance_status).toBe('partial')
  })

  it('omits design_conformance_status when no design system was chosen', async () => {
    const ok = await saveGeneration({ ...baseGen })
    expect(ok).toBe(true)
    const row = lastRowData()
    expect(row.design_conformance_status).toBeUndefined()
  })
})

describe('loadGeneration rehydrates designConformanceStatus (#751)', () => {
  it('returns the persisted designConformanceStatus', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        data: [
          {
            row_data: {
              chat_id: 'chat-meridian',
              prompt: 'build meridian',
              generated_code: 'export default function App(){}',
              code_length: 33,
              design_conformance_status: 'fail',
            },
          },
        ],
      }),
    )
    const gen = await loadGeneration('chat-meridian')
    expect(gen?.designConformanceStatus).toBe('fail')
  })

  it('returns undefined designConformanceStatus when none was persisted', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        data: [
          {
            row_data: {
              chat_id: 'chat-meridian',
              prompt: 'build meridian',
              generated_code: 'export default function App(){}',
              code_length: 33,
            },
          },
        ],
      }),
    )
    const gen = await loadGeneration('chat-meridian')
    expect(gen?.designConformanceStatus).toBeUndefined()
  })
})

/**
 * Real gap found live (builder#2775, during the live #2745 Bedrock
 * account-access outage): chat-ws's SSE stream announces "Generating with
 * Claude Sonnet 4.5 (Amazon Bedrock)..." before the real invoke runs, and on
 * a real invoke failure nothing ever corrected that announcement or marked
 * the stored record — a founder had no way to tell their build was actually
 * served by the weaker AINative fallback model. Mirrors designConformanceStatus's
 * own persistence pattern above: must survive in the durable row so a
 * dashboard/sweep reading a past generation can tell real-Claude output apart
 * from a silently-downgraded one, not just a live SSE event nobody stored.
 */
describe('saveGeneration persists modelDowngraded (#2775)', () => {
  it('writes model_downgraded when the primary Claude call fell back', async () => {
    const ok = await saveGeneration({ ...baseGen, modelDowngraded: true })
    expect(ok).toBe(true)
    const row = lastRowData()
    expect(row.model_downgraded).toBe(true)
  })

  it('omits model_downgraded when Claude actually served the generation', async () => {
    const ok = await saveGeneration({ ...baseGen, modelDowngraded: false })
    expect(ok).toBe(true)
    const row = lastRowData()
    expect(row.model_downgraded).toBeUndefined()
  })

  it('omits model_downgraded when unset', async () => {
    const ok = await saveGeneration({ ...baseGen })
    expect(ok).toBe(true)
    const row = lastRowData()
    expect(row.model_downgraded).toBeUndefined()
  })
})

describe('loadGeneration rehydrates modelDowngraded (#2775)', () => {
  it('returns true when the row was flagged downgraded', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        data: [
          {
            row_data: {
              chat_id: 'chat-meridian',
              prompt: 'build meridian',
              generated_code: 'export default function App(){}',
              code_length: 33,
              model_downgraded: true,
            },
          },
        ],
      }),
    )
    const gen = await loadGeneration('chat-meridian')
    expect(gen?.modelDowngraded).toBe(true)
  })

  it('returns undefined modelDowngraded when none was persisted', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        data: [
          {
            row_data: {
              chat_id: 'chat-meridian',
              prompt: 'build meridian',
              generated_code: 'export default function App(){}',
              code_length: 33,
            },
          },
        ],
      }),
    )
    const gen = await loadGeneration('chat-meridian')
    expect(gen?.modelDowngraded).toBeUndefined()
  })
})
