import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * builder#2812 — regression test for the named real broken fixtures
 * (cody-final-verify-760b, verify803prod-1790040733468-4fPp0B, etc.) that
 * were live, public and permanently broken on /api/showcase because
 * `skipShowcase` was never set by the creating caller. Closed at the read
 * side: GET /api/showcase must exclude these regardless of is_showcase /
 * isQualityApp, same as the #960 placeholder gate.
 */

const h = vi.hoisted(() => ({
  listAllGenerations: vi.fn(async (): Promise<any[]> => []),
}))

vi.mock('@/lib/zerodb-store', () => ({ listAllGenerations: h.listAllGenerations }))
vi.mock('@/lib/showcase-store', () => ({
  getDynamicShowcase: () => [],
  addToShowcase: vi.fn(),
}))

import { GET } from '@/app/api/showcase/route'

function req(url = 'https://builder.ainative.studio/api/showcase') {
  return { url } as any
}

const bigValidCode = 'function App() { return <div>Real content</div> }; '.repeat(60)

function row(overrides: Record<string, any> = {}) {
  return {
    chat_id: 'chat-1',
    prompt: 'Build a polished, working web app for this idea: a habit tracker. Make it interactive.',
    generated_code: bigValidCode,
    created_at: '2026-09-23T00:00:00.000Z',
    is_showcase: true,
    ...overrides,
  }
}

describe('GET /api/showcase — excludes internal test fixtures (builder#2812)', () => {
  beforeEach(() => { h.listAllGenerations.mockReset() })

  it('excludes cody-final-verify-760b even with is_showcase: true and passing isQualityApp', async () => {
    h.listAllGenerations.mockResolvedValue([
      row({ chat_id: '7mFvBJ--dcZSJHgIEYg5t', title: 'cody-final-verify-760b' }),
    ])
    const res = await GET(req())
    const data = await res.json()
    expect(data.entries.some((e: any) => e.chatId === '7mFvBJ--dcZSJHgIEYg5t')).toBe(false)
  })

  it('excludes verify803prod-1790040733468-4fPp0B', async () => {
    h.listAllGenerations.mockResolvedValue([
      row({ chat_id: '4fPp0BJmkT2TF9emp0G95', title: 'verify803prod-1790040733468-4fPp0B' }),
    ])
    const res = await GET(req())
    const data = await res.json()
    expect(data.entries.some((e: any) => e.chatId === '4fPp0BJmkT2TF9emp0G95')).toBe(false)
  })

  it('excludes issue761-verify-* and persist-verify-* named rows', async () => {
    h.listAllGenerations.mockResolvedValue([
      row({ chat_id: 'issue-fixture', title: 'issue761-verify-abc' }),
      row({ chat_id: 'persist-fixture', title: 'persist-verify-xyz' }),
    ])
    const res = await GET(req())
    const data = await res.json()
    expect(data.entries.some((e: any) => e.chatId === 'issue-fixture')).toBe(false)
    expect(data.entries.some((e: any) => e.chatId === 'persist-fixture')).toBe(false)
  })

  it('still includes a real generation alongside the excluded fixtures (the filter is not over-broad)', async () => {
    h.listAllGenerations.mockResolvedValue([
      row({ chat_id: '7mFvBJ--dcZSJHgIEYg5t', title: 'cody-final-verify-760b' }),
      row({ chat_id: 'real-one' }), // the default habit-tracker prompt
    ])
    const res = await GET(req())
    const data = await res.json()
    expect(data.entries.some((e: any) => e.chatId === 'real-one')).toBe(true)
    expect(data.entries.some((e: any) => e.chatId === '7mFvBJ--dcZSJHgIEYg5t')).toBe(false)
  })
})
