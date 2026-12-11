// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'

beforeAll(() => {
  ;(globalThis as any).React = React
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
})

/**
 * TasksPanel — decomposition-child labeling (#2337).
 *
 * Real bug: a todo/in-progress task with a non-null parentTaskId (a
 * decomposition child created by task-splitter.ts, see #2302) rendered
 * identically to a genuine top-level backlog item — no label at all. A
 * founder had no way to tell generic splitter-generated noise apart from
 * real work queued for their company. This panel must label it honestly,
 * without hiding it (the task is real and still shown).
 */

import { TasksPanel } from '@/components/build/TasksPanel'

let host: HTMLElement
let root: Root

function render(node: React.ReactElement) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => { root.render(node) })
}

function q(testid: string): HTMLElement | null {
  return host.querySelector(`[data-testid="${testid}"]`)
}

function qAll(testid: string): HTMLElement[] {
  return Array.from(host.querySelectorAll(`[data-testid="${testid}"]`))
}

afterEach(() => {
  act(() => { root?.unmount() })
  host?.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const baseTasks = [
  {
    id: 't_top',
    stage: 'todo',
    source: 'cody',
    title: 'Fix the real waitlist CTA for this company',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    parentTaskId: null,
  },
  {
    id: 't_child',
    stage: 'todo',
    source: 'cody',
    title: 'Implement pie chart export functionality',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    parentTaskId: 't_mx8nc8ao_e2iyxl',
  },
]

describe('TasksPanel — decomposition-child ("sub-task") labeling', () => {
  it('labels a todo task with a parentTaskId as a sub-task, without hiding it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        tasks: baseTasks,
        counts: { todo: 2, recurring: 0, in_progress: 0, completed: 0, rejected: 0, failed: 0 },
      }),
    }) as any))

    render(<TasksPanel companyId="castlo" />)
    await act(async () => { await Promise.resolve() })

    const cards = qAll('task-card')
    expect(cards).toHaveLength(2)

    const chips = qAll('task-subtask-chip')
    expect(chips).toHaveLength(1)
    expect(chips[0].closest('[data-testid="task-card"]')?.textContent).toContain(
      'Implement pie chart export functionality',
    )
  })

  it('does not label a genuine top-level task as a sub-task', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        tasks: [baseTasks[0]],
        counts: { todo: 1, recurring: 0, in_progress: 0, completed: 0, rejected: 0, failed: 0 },
      }),
    }) as any))

    render(<TasksPanel companyId="castlo" />)
    await act(async () => { await Promise.resolve() })

    expect(q('task-subtask-chip')).toBeFalsy()
  })

  it('shows the sub-task label in the detail view too', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        tasks: [baseTasks[1]],
        counts: { todo: 1, recurring: 0, in_progress: 0, completed: 0, rejected: 0, failed: 0 },
      }),
    }) as any))

    render(<TasksPanel companyId="castlo" />)
    await act(async () => { await Promise.resolve() })

    act(() => { q('task-view')?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    expect(q('task-detail-subtask-chip')).toBeTruthy()
    expect(q('task-detail-subtask-chip')?.textContent).toContain('t_mx8nc8ao_e2iyxl')
  })
})
