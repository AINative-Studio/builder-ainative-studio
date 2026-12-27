/**
 * #1086 — GET /api/build/tasks is now COMPANY-scoped (every owner's rows for
 * a company, incl. the Gitea webhook's synthetic rows), not gated by the
 * viewing session's own {owner}::{company} scope key (the real secondary bug
 * the issue called out: a different session viewing the same company used to
 * see stale/empty data). PATCH is updated to look the task up company-wide
 * first so it can still write to a row created under a DIFFERENT owner's
 * scope key (e.g. a teammate's session, or a Gitea-sourced synthetic row).
 *
 * @vitest-environment node
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  auth: vi.fn(),
  createTask: vi.fn(),
  listTasksForCompany: vi.fn(),
  listTasksForCompanyWithStatus: vi.fn(),
  updateTask: vi.fn(),
  isEnrolled: vi.fn(async () => false),
  getLastRun: vi.fn(async () => null),
  resolveApp: vi.fn(async (): Promise<{ gitRepoUrl?: string; gitOrg?: string } | null> => null),
  openIssueForNewTask: vi.fn(async (_scopeKey: string, _gitOrg: unknown, _slug: string, task: unknown) => task),
}))

vi.mock('@/app/(auth)/auth', () => ({ auth: h.auth }))
vi.mock('@/lib/build/loop-enrollment', () => ({
  isEnrolled: h.isEnrolled,
  getLastRun: h.getLastRun,
}))
vi.mock('@/lib/build/app-registry', () => ({ resolveApp: h.resolveApp }))
vi.mock('@/lib/build/task-resolver', () => ({ openIssueForNewTask: h.openIssueForNewTask }))
vi.mock('@/lib/build/task-store', async () => {
  const actual = await vi.importActual<typeof import('@/lib/build/task-store')>('@/lib/build/task-store')
  return {
    ...actual,
    createTask: h.createTask,
    listTasksForCompany: h.listTasksForCompany,
    // GET uses listTasksForCompanyWithStatus (the honest-failure-signal read);
    // this default implementation keeps every existing test (which only sets
    // up `h.listTasksForCompany`) working unchanged by delegating to it, and
    // reporting `failed: true` only when that mock rejects.
    listTasksForCompanyWithStatus: h.listTasksForCompanyWithStatus,
    updateTask: h.updateTask,
  }
})

import { GET, POST, PATCH } from '@/app/api/build/tasks/route'

function getReq(url: string) {
  return { nextUrl: new URL(url) } as any
}
function postReq(body: unknown) {
  return { json: async () => body } as any
}

const mkTask = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  scopeKey: 'founderA@x.com::acme',
  title: 'A task',
  stage: 'todo',
  source: 'cody',
  taskId: null,
  storyPoints: null,
  estimateRationale: null,
  giteaBranch: null,
  giteaSynthetic: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
})

/**
 * GET uses `listTasksForCompanyWithStatus`, not `listTasksForCompany`
 * directly. Every existing GET test here only sets up the latter (via
 * `h.listTasksForCompany.mockResolvedValue/mockRejectedValue`), so this
 * default implementation delegates to it — `failed` is true only when that
 * mock rejects, matching the real function's own behavior. Tests that need
 * to assert the honest-failure-signal itself call
 * `h.listTasksForCompanyWithStatus.mockResolvedValueOnce(...)` directly,
 * which overrides this default for that one call.
 */
function wireListTasksForCompanyWithStatus() {
  h.listTasksForCompanyWithStatus.mockReset().mockImplementation(async (slug: string) => {
    try {
      const tasks = await h.listTasksForCompany(slug)
      return { tasks, failed: false }
    } catch {
      return { tasks: [], failed: true }
    }
  })
}

describe('GET /api/build/tasks (#1086 — company-wide read)', () => {
  beforeEach(() => {
    h.auth.mockReset().mockResolvedValue({ user: { email: 'founderB@x.com' } })
    h.listTasksForCompany.mockReset().mockResolvedValue([])
    wireListTasksForCompanyWithStatus()
    h.isEnrolled.mockReset().mockResolvedValue(false)
    h.getLastRun.mockReset().mockResolvedValue(null)
    h.resolveApp.mockReset().mockResolvedValue(null)
  })

  it('reads by companySlug directly — does not gate on the viewing session at all', async () => {
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 'a', scopeKey: 'founderA@x.com::acme' })])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(h.listTasksForCompany).toHaveBeenCalledWith('acme')
    expect(json.tasks.map((t: any) => t.id)).toContain('a')
  })

  it('a DIFFERENT viewing session than the one that created the task still sees it (the real bug fixed)', async () => {
    // founderB is viewing; the task was created by founderA. Pre-#1086 this
    // would have returned [] because the old GET queried ONLY founderB's own
    // scope key.
    h.auth.mockResolvedValue({ user: { email: 'founderB@x.com' } })
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 'a', scopeKey: 'founderA@x.com::acme' })])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasks.map((t: any) => t.id)).toEqual(['a'])
  })

  it('surfaces Gitea-synthetic rows alongside real tasks', async () => {
    h.listTasksForCompany.mockResolvedValue([
      mkTask({ id: 'real-1' }),
      mkTask({ id: 'synthetic-1', scopeKey: 'git:webhook::acme', giteaSynthetic: true, giteaBranch: 'task/manual-1', source: 'swarm' }),
    ])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasks.map((t: any) => t.id).sort()).toEqual(['real-1', 'synthetic-1'])
  })

  it('returns an honest empty backlog for a blank companyId, without calling listTasksForCompany', async () => {
    const res = await GET(getReq('http://x/api/build/tasks'))
    const json = await res.json()
    expect(json.tasks).toEqual([])
    expect(h.listTasksForCompany).not.toHaveBeenCalled()
  })

  it('never 500s when listTasksForCompany rejects — degrades to an empty backlog', async () => {
    h.listTasksForCompany.mockRejectedValue(new Error('zerodb down'))
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasks).toEqual([])
  })

  // The real bug this fixes: a genuine read failure (both the /query call AND
  // its fallback scan exhausted — see listTasksForCompanyWithStatus) used to
  // collapse into the exact same {tasks: [], counts: {...0}} shape as a real
  // empty backlog — a well-formed 200, invisible to TasksPanel's #1440
  // load-error check (which only catches a non-ok response or a thrown
  // fetch). Confirmed live on `wrench`, a company with ~200 real tasks.
  it('sets tasksLoadError: true when the read genuinely failed — not a real empty backlog', async () => {
    h.listTasksForCompanyWithStatus.mockResolvedValueOnce({ tasks: [], failed: true })
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasksLoadError).toBe(true)
    expect(json.tasks).toEqual([])
    expect(json.counts.todo).toBe(0)
  })

  it('tasksLoadError is false for a genuine empty backlog (a brand-new company)', async () => {
    h.listTasksForCompanyWithStatus.mockResolvedValueOnce({ tasks: [], failed: false })
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasksLoadError).toBe(false)
  })

  it('tasksLoadError is false when the read succeeds with real tasks', async () => {
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 'a' })])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasksLoadError).toBe(false)
  })

  it('still filters by ?stage= on the company-wide list', async () => {
    h.listTasksForCompany.mockResolvedValue([
      mkTask({ id: 'a', stage: 'todo' }),
      mkTask({ id: 'b', stage: 'completed' }),
    ])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme&stage=completed'))
    const json = await res.json()
    expect(json.tasks.map((t: any) => t.id)).toEqual(['b'])
  })
})

describe('GET /api/build/tasks — giteaIssueUrl (#1912)', () => {
  beforeEach(() => {
    h.auth.mockReset().mockResolvedValue({ user: { email: 'founderA@x.com' } })
    h.listTasksForCompany.mockReset().mockResolvedValue([])
    wireListTasksForCompanyWithStatus()
    h.isEnrolled.mockReset().mockResolvedValue(false)
    h.getLastRun.mockReset().mockResolvedValue(null)
    h.resolveApp.mockReset().mockResolvedValue(null)
  })

  it('attaches a computed giteaIssueUrl when the task has an issue number and the company has a gitRepoUrl', async () => {
    h.resolveApp.mockResolvedValue({ gitRepoUrl: 'https://git.example.test/ws-acme/acme.git' })
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 'a', giteaIssueNumber: 42 })])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasks[0].giteaIssueUrl).toBe('https://git.example.test/ws-acme/acme/issues/42')
  })

  it('omits a usable giteaIssueUrl when the task has no issue number yet', async () => {
    h.resolveApp.mockResolvedValue({ gitRepoUrl: 'https://git.example.test/ws-acme/acme.git' })
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 'a', giteaIssueNumber: null })])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasks[0].giteaIssueUrl).toBeNull()
  })

  it('omits a usable giteaIssueUrl when the company has no gitRepoUrl on record (not git-provisioned yet)', async () => {
    h.resolveApp.mockResolvedValue(null)
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 'a', giteaIssueNumber: 42 })])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasks[0].giteaIssueUrl).toBeNull()
  })

  it('never 500s when resolveApp rejects — degrades to a null giteaIssueUrl', async () => {
    h.resolveApp.mockRejectedValue(new Error('registry down'))
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 'a', giteaIssueNumber: 42 })])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.tasks[0].giteaIssueUrl).toBeNull()
  })
})

describe('GET /api/build/tasks — completionKind/completedBreakdown (#2115)', () => {
  beforeEach(() => {
    h.auth.mockReset().mockResolvedValue({ user: { email: 'founderA@x.com' } })
    h.listTasksForCompany.mockReset().mockResolvedValue([])
    wireListTasksForCompanyWithStatus()
    h.isEnrolled.mockReset().mockResolvedValue(false)
    h.getLastRun.mockReset().mockResolvedValue(null)
    h.resolveApp.mockReset().mockResolvedValue(null)
  })

  it('attaches a per-task completionKind and a completedBreakdown summary', async () => {
    h.listTasksForCompany.mockResolvedValue([
      mkTask({ id: 'a', stage: 'completed', output: 'Split into 3 smaller sub-task(s): x, y, z.' }),
      mkTask({ id: 'b', stage: 'completed', output: 'Wired the real fix.' }),
      mkTask({ id: 'c', stage: 'todo' }),
    ])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    const byId = Object.fromEntries(json.tasks.map((t: any) => [t.id, t.completionKind]))
    expect(byId.a).toBe('decomposed')
    expect(byId.b).toBe('shipped')
    expect(byId.c).toBeNull()
    expect(json.completedBreakdown).toEqual({ shipped: 1, decomposed: 1 })
  })

  it('never 500s and still returns a zeroed breakdown when the company-wide read fails', async () => {
    h.listTasksForCompany.mockRejectedValue(new Error('zerodb down'))
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.completedBreakdown).toEqual({ shipped: 0, decomposed: 0 })
  })
})

describe('GET /api/build/tasks — staleDecomposedTaskIds (#2238)', () => {
  beforeEach(() => {
    h.auth.mockReset().mockResolvedValue({ user: { email: 'founderA@x.com' } })
    h.listTasksForCompany.mockReset().mockResolvedValue([])
    wireListTasksForCompanyWithStatus()
    h.isEnrolled.mockReset().mockResolvedValue(false)
    h.getLastRun.mockReset().mockResolvedValue(null)
    h.resolveApp.mockReset().mockResolvedValue(null)
  })

  it('flags a decomposed parent whose children sat untouched for 2+ days (the shiphive shape)', async () => {
    h.listTasksForCompany.mockResolvedValue([
      mkTask({
        id: 'parent-1',
        stage: 'completed',
        output: 'Split into 2 smaller sub-task(s): child-1, child-2.',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      }),
      mkTask({ id: 'child-1', stage: 'todo', parentTaskId: 'parent-1', createdAt: '2026-01-01T00:00:00Z' }),
      mkTask({ id: 'child-2', stage: 'todo', parentTaskId: 'parent-1', createdAt: '2026-01-01T00:00:00Z' }),
    ])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.staleDecomposedTaskIds).toEqual(['parent-1'])
  })

  it('does not flag a decomposed parent whose child already shipped', async () => {
    h.listTasksForCompany.mockResolvedValue([
      mkTask({
        id: 'parent-1',
        stage: 'completed',
        output: 'Split into 1 smaller sub-task(s): child-1.',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      }),
      mkTask({
        id: 'child-1',
        stage: 'completed',
        output: 'Shipped the real fix.',
        parentTaskId: 'parent-1',
      }),
    ])
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.staleDecomposedTaskIds).toEqual([])
  })

  it('never 500s and still returns an empty list when the company-wide read fails', async () => {
    h.listTasksForCompany.mockRejectedValue(new Error('zerodb down'))
    const res = await GET(getReq('http://x/api/build/tasks?companyId=acme'))
    const json = await res.json()
    expect(json.staleDecomposedTaskIds).toEqual([])
  })
})

describe('POST /api/build/tasks (#1086 regression — writes stay owner-scoped)', () => {
  beforeEach(() => {
    h.auth.mockReset().mockResolvedValue({ user: { email: 'founderA@x.com' } })
    h.createTask.mockReset().mockResolvedValue(mkTask({ id: 'new-1' }))
    h.resolveApp.mockReset().mockResolvedValue(null)
    h.openIssueForNewTask.mockReset().mockImplementation(async (_s: string, _g: unknown, _slug: string, task: unknown) => task)
  })

  it('still creates under the viewing session\'s own {owner}::{company} scope key', async () => {
    const res = await POST(postReq({ companyId: 'acme', title: 'New task' }))
    const json = await res.json()
    expect(json.task.id).toBe('new-1')
    expect(h.createTask).toHaveBeenCalledWith(
      'foundera@x.com::acme',
      expect.objectContaining({ title: 'New task' }),
    )
  })

  it('#2036 — opens a real Gitea issue for the newly created task when the company is git-provisioned', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'acme-org' })
    h.createTask.mockResolvedValue(mkTask({ id: 'new-1', title: 'New task' }))
    h.openIssueForNewTask.mockResolvedValue(mkTask({ id: 'new-1', title: 'New task', giteaIssueNumber: 7 }))

    const res = await POST(postReq({ companyId: 'acme', title: 'New task' }))
    const json = await res.json()

    expect(h.resolveApp).toHaveBeenCalledWith('acme')
    expect(h.openIssueForNewTask).toHaveBeenCalledWith(
      'foundera@x.com::acme',
      'acme-org',
      'acme',
      expect.objectContaining({ id: 'new-1' }),
    )
    expect(json.task.giteaIssueNumber).toBe(7)
  })

  it('#2036 — still opens (gitOrg undefined) when the company is not git-provisioned yet — openIssueForNewTask no-ops internally', async () => {
    h.resolveApp.mockResolvedValue(null)
    await POST(postReq({ companyId: 'acme', title: 'New task' }))

    expect(h.openIssueForNewTask).toHaveBeenCalledWith(
      'foundera@x.com::acme',
      undefined,
      'acme',
      expect.objectContaining({ id: 'new-1' }),
    )
  })

  it('#2036 — never 500s when resolveApp or openIssueForNewTask rejects, and still returns the created task', async () => {
    h.resolveApp.mockRejectedValue(new Error('registry down'))
    h.openIssueForNewTask.mockRejectedValue(new Error('gitea down'))

    const res = await POST(postReq({ companyId: 'acme', title: 'New task' }))
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.task.id).toBe('new-1')
  })

  it('#2036 — never calls openIssueForNewTask when createTask itself returned nothing', async () => {
    h.createTask.mockResolvedValue(null)
    const res = await POST(postReq({ companyId: 'acme', title: 'New task' }))

    expect(res.status).toBe(502)
    expect(h.openIssueForNewTask).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/build/tasks (#1086 — company-wide lookup before write)', () => {
  beforeEach(() => {
    h.auth.mockReset().mockResolvedValue({ user: { email: 'founderB@x.com' } })
    h.listTasksForCompany.mockReset().mockResolvedValue([])
    h.updateTask.mockReset().mockResolvedValue(true)
  })

  it("writes to the task's REAL persisted scopeKey, even when it differs from the viewing session's own", async () => {
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 't1', scopeKey: 'founderA@x.com::acme' })])
    const res = await PATCH(postReq({ companyId: 'acme', id: 't1', stage: 'completed' }))
    const json = await res.json()
    expect(json.ok).toBe(true)
    expect(h.updateTask).toHaveBeenCalledWith('founderA@x.com::acme', 't1', expect.objectContaining({ stage: 'completed' }))
  })

  it('can update a Gitea-synthetic row under its sentinel scope key', async () => {
    h.listTasksForCompany.mockResolvedValue([mkTask({ id: 'synthetic-1', scopeKey: 'git:webhook::acme', giteaSynthetic: true })])
    const res = await PATCH(postReq({ companyId: 'acme', id: 'synthetic-1', stage: 'rejected' }))
    await res.json()
    expect(h.updateTask).toHaveBeenCalledWith('git:webhook::acme', 'synthetic-1', expect.objectContaining({ stage: 'rejected' }))
  })

  it('falls back to the viewing session\'s own scope key when the task has not shown up in a company-wide read yet', async () => {
    h.listTasksForCompany.mockResolvedValue([]) // not found company-wide (e.g. same-request race right after creation)
    const res = await PATCH(postReq({ companyId: 'acme', id: 'brand-new', stage: 'in_progress' }))
    await res.json()
    expect(h.updateTask).toHaveBeenCalledWith('founderb@x.com::acme', 'brand-new', expect.objectContaining({ stage: 'in_progress' }))
  })

  it('rejects an invalid stage before touching the store', async () => {
    const res = await PATCH(postReq({ companyId: 'acme', id: 't1', stage: 'bogus' }))
    expect(res.status).toBe(400)
    expect(h.updateTask).not.toHaveBeenCalled()
  })
})
