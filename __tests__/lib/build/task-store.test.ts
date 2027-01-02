import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  TASK_STAGES,
  STAGE_LABELS,
  normalizeStage,
  stageFromSwarmStatus,
  isTaskStage,
  filterByStage,
  countByStage,
  completionKind,
  countCompletedByKind,
  staleDecomposedParents,
  coerceTask,
  sortTasks,
  recurringTaskFromLoop,
  withRecurringTask,
  taskScopeKey,
  createTask,
  listTasks,
  listTasksForCompany,
  listTasksForCompanyWithStatus,
  updateTask,
  needsSplit,
  scopeKeyBelongsToCompany,
  mergeGiteaTasks,
  MAX_LOAD_TASKS,
  type BuildTask,
} from '@/lib/build/task-store'

/**
 * #55 — Tasks/Backlog store. Covers the pure core (stage normalization, swarm
 * status → stage, filtering/counting, coercion, sort, recurring synthesis, scope
 * key) and the ZeroDB-backed I/O (create/list/update) by mocking global.fetch.
 * The vitest env is 'node'; fetch is stubbed per-test so no network is touched —
 * same strategy as the chat-store tests.
 */

const mkTask = (over: Partial<BuildTask> = {}): BuildTask => ({
  id: over.id || 't1',
  scopeKey: over.scopeKey || 'a::b',
  title: over.title || 'Task',
  detail: over.detail,
  stage: over.stage || 'todo',
  source: over.source || 'cody',
  taskId: over.taskId ?? null,
  output: over.output,
  storyPoints: over.storyPoints ?? null,
  estimateRationale: over.estimateRationale ?? null,
  createdAt: over.createdAt || '2026-01-01T00:00:00Z',
  updatedAt: over.updatedAt || over.createdAt || '2026-01-01T00:00:00Z',
})

// ---------- stage constants ----------
describe('TASK_STAGES + STAGE_LABELS (#55)', () => {
  it('has exactly the six Toby-specified stages', () => {
    expect([...TASK_STAGES]).toEqual(['todo', 'recurring', 'in_progress', 'completed', 'rejected', 'failed'])
  })
  it('has a human label for every stage', () => {
    for (const s of TASK_STAGES) expect(typeof STAGE_LABELS[s]).toBe('string')
    expect(STAGE_LABELS.in_progress).toBe('In Progress')
    expect(STAGE_LABELS.todo).toBe('To Do')
  })
})

// ---------- normalizeStage ----------
describe('normalizeStage (#55)', () => {
  it('passes through the six canonical stages', () => {
    for (const s of TASK_STAGES) expect(normalizeStage(s)).toBe(s)
  })
  it('maps loose aliases to canonical stages', () => {
    expect(normalizeStage('running')).toBe('in_progress')
    expect(normalizeStage('active')).toBe('in_progress')
    expect(normalizeStage('dispatched')).toBe('in_progress')
    expect(normalizeStage('done')).toBe('completed')
    expect(normalizeStage('success')).toBe('completed')
    expect(normalizeStage('error')).toBe('failed')
    expect(normalizeStage('cancelled')).toBe('failed')
    expect(normalizeStage('declined')).toBe('rejected')
    expect(normalizeStage('scheduled')).toBe('recurring')
    expect(normalizeStage('queued')).toBe('todo')
  })
  it('normalizes whitespace/dashes/case ("In-Progress" → in_progress)', () => {
    expect(normalizeStage('In-Progress')).toBe('in_progress')
    expect(normalizeStage('  COMPLETED ')).toBe('completed')
  })
  it('falls back to todo for unknown/empty', () => {
    expect(normalizeStage('nonsense')).toBe('todo')
    expect(normalizeStage('')).toBe('todo')
    expect(normalizeStage(null)).toBe('todo')
    expect(normalizeStage(undefined)).toBe('todo')
  })
})

// ---------- stageFromSwarmStatus ----------
describe('stageFromSwarmStatus (#55)', () => {
  it('maps completion statuses to completed', () => {
    expect(stageFromSwarmStatus('completed')).toBe('completed')
    expect(stageFromSwarmStatus('done')).toBe('completed')
    expect(stageFromSwarmStatus('succeeded')).toBe('completed')
  })
  it('maps failure statuses to failed', () => {
    expect(stageFromSwarmStatus('failed')).toBe('failed')
    expect(stageFromSwarmStatus('error')).toBe('failed')
    expect(stageFromSwarmStatus('cancelled')).toBe('failed')
  })
  it('maps reject statuses to rejected', () => {
    expect(stageFromSwarmStatus('rejected')).toBe('rejected')
    expect(stageFromSwarmStatus('declined')).toBe('rejected')
  })
  it('maps dispatched/queued/running to in_progress', () => {
    expect(stageFromSwarmStatus('dispatched')).toBe('in_progress')
    expect(stageFromSwarmStatus('queued')).toBe('in_progress')
    expect(stageFromSwarmStatus('running')).toBe('in_progress')
  })
  it('defaults to in_progress for empty (a dispatch just happened)', () => {
    expect(stageFromSwarmStatus('')).toBe('in_progress')
    expect(stageFromSwarmStatus(null)).toBe('in_progress')
  })
})

// ---------- isTaskStage ----------
describe('isTaskStage (#55)', () => {
  it('accepts real stages, rejects everything else', () => {
    expect(isTaskStage('todo')).toBe(true)
    expect(isTaskStage('completed')).toBe(true)
    expect(isTaskStage('all')).toBe(false)
    expect(isTaskStage('bogus')).toBe(false)
    expect(isTaskStage(undefined)).toBe(false)
  })
})

// ---------- filterByStage ----------
describe('filterByStage (#55)', () => {
  const tasks = [mkTask({ id: '1', stage: 'todo' }), mkTask({ id: '2', stage: 'completed' }), mkTask({ id: '3', stage: 'todo' })]
  it('returns all for falsy/all', () => {
    expect(filterByStage(tasks, undefined)).toHaveLength(3)
    expect(filterByStage(tasks, 'all')).toHaveLength(3)
    expect(filterByStage(tasks, null)).toHaveLength(3)
  })
  it('filters to a single stage', () => {
    expect(filterByStage(tasks, 'todo').map((t) => t.id)).toEqual(['1', '3'])
    expect(filterByStage(tasks, 'completed').map((t) => t.id)).toEqual(['2'])
  })
  it('returns [] for an unknown stage', () => {
    expect(filterByStage(tasks, 'bogus')).toEqual([])
  })
  it('handles a non-array defensively', () => {
    expect(filterByStage(undefined as any, 'todo')).toEqual([])
  })
})

// ---------- countByStage ----------
describe('countByStage (#55)', () => {
  it('returns a full record with every stage present (0 when empty)', () => {
    const c = countByStage([])
    for (const s of TASK_STAGES) expect(c[s]).toBe(0)
  })
  it('counts tasks per stage', () => {
    const c = countByStage([mkTask({ stage: 'todo' }), mkTask({ stage: 'todo' }), mkTask({ stage: 'failed' })])
    expect(c.todo).toBe(2)
    expect(c.failed).toBe(1)
    expect(c.completed).toBe(0)
  })
  it('ignores tasks with a bad stage', () => {
    const c = countByStage([{ ...mkTask(), stage: 'bogus' as any }])
    for (const s of TASK_STAGES) expect(c[s]).toBe(0)
  })
})

// ---------- completionKind / countCompletedByKind (#2115) ----------
describe('completionKind (#2115 — "completed" ≠ "shipped")', () => {
  it('is null for a non-completed task, regardless of output', () => {
    expect(completionKind(mkTask({ stage: 'todo', output: 'Split into 3 smaller sub-task(s): a, b, c.' }))).toBeNull()
    expect(completionKind(mkTask({ stage: 'in_progress' }))).toBeNull()
  })
  it("is 'decomposed' for a completed task whose output matches task-splitter.ts's exact decomposition string", () => {
    expect(completionKind(mkTask({ stage: 'completed', output: 'Split into 3 smaller sub-task(s): a, b, c.' }))).toBe('decomposed')
    expect(completionKind(mkTask({ stage: 'completed', output: 'Split into 17 smaller sub-task(s): x.' }))).toBe('decomposed')
  })
  it("is 'shipped' for a completed task with real output, or none at all", () => {
    expect(completionKind(mkTask({ stage: 'completed', output: 'Wired the form to POST /api/db/waitlist.' }))).toBe('shipped')
    expect(completionKind(mkTask({ stage: 'completed', output: undefined }))).toBe('shipped')
  })
  it('does not false-positive on output that merely mentions splitting mid-sentence', () => {
    expect(completionKind(mkTask({ stage: 'completed', output: 'Considered splitting this but implemented it directly instead.' }))).toBe('shipped')
  })
})

describe('countCompletedByKind (#2115)', () => {
  it('returns zeros for an empty or all-non-completed list', () => {
    expect(countCompletedByKind([])).toEqual({ shipped: 0, decomposed: 0 })
    expect(countCompletedByKind([mkTask({ stage: 'todo' })])).toEqual({ shipped: 0, decomposed: 0 })
  })
  it('splits completed tasks into shipped vs decomposed buckets', () => {
    const tasks = [
      mkTask({ id: 'a', stage: 'completed', output: 'Split into 2 smaller sub-task(s): x, y.' }),
      mkTask({ id: 'b', stage: 'completed', output: 'Split into 4 smaller sub-task(s): x, y, z, w.' }),
      mkTask({ id: 'c', stage: 'completed', output: 'Shipped the real fix.' }),
      mkTask({ id: 'd', stage: 'todo' }),
    ]
    expect(countCompletedByKind(tasks)).toEqual({ shipped: 1, decomposed: 2 })
  })
})

describe('staleDecomposedParents (#2238)', () => {
  const NOW = new Date('2026-01-10T00:00:00Z')

  it('returns [] for an empty list or a list with no decomposed parents', () => {
    expect(staleDecomposedParents([], 2, NOW)).toEqual([])
    expect(staleDecomposedParents([mkTask({ stage: 'todo' })], 2, NOW)).toEqual([])
  })

  it('ignores a decomposed parent whose decomposition is too recent', () => {
    const parent = mkTask({
      id: 'p1',
      stage: 'completed',
      output: 'Split into 2 smaller sub-task(s): c1, c2.',
      createdAt: '2026-01-09T12:00:00Z', // < 2 days before NOW
    })
    const child = { ...mkTask({ id: 'c1', stage: 'todo' }), parentTaskId: 'p1' }
    expect(staleDecomposedParents([parent, child], 2, NOW)).toEqual([])
  })

  it('ignores a decomposed parent with no tracked children at all', () => {
    const parent = mkTask({
      id: 'p1',
      stage: 'completed',
      output: 'Split into 2 smaller sub-task(s): c1, c2.',
      createdAt: '2026-01-01T00:00:00Z',
    })
    expect(staleDecomposedParents([parent], 2, NOW)).toEqual([])
  })

  it('ignores a decomposed parent whose children made real progress (one shipped)', () => {
    const parent = mkTask({
      id: 'p1',
      stage: 'completed',
      output: 'Split into 2 smaller sub-task(s): c1, c2.',
      createdAt: '2026-01-01T00:00:00Z',
    })
    const shippedChild = {
      ...mkTask({ id: 'c1', stage: 'completed', output: 'Shipped the real fix.' }),
      parentTaskId: 'p1',
    }
    const stuckChild = { ...mkTask({ id: 'c2', stage: 'todo' }), parentTaskId: 'p1' }
    expect(staleDecomposedParents([parent, shippedChild, stuckChild], 2, NOW)).toEqual([])
  })

  it('flags a decomposed parent whose children are still stuck N+ days later (the shiphive shape)', () => {
    const parent = mkTask({
      id: 'p1',
      stage: 'completed',
      output: 'Split into 2 smaller sub-task(s): c1, c2.',
      createdAt: '2026-01-01T00:00:00Z',
    })
    const stuckChild1 = { ...mkTask({ id: 'c1', stage: 'todo' }), parentTaskId: 'p1' }
    const stuckChild2 = { ...mkTask({ id: 'c2', stage: 'failed' }), parentTaskId: 'p1' }
    const unrelated = mkTask({ id: 'other', stage: 'todo' })
    const result = staleDecomposedParents([parent, stuckChild1, stuckChild2, unrelated], 2, NOW)
    expect(result.map((t) => t.id)).toEqual(['p1'])
  })

  it('respects a custom staleDays threshold', () => {
    const parent = mkTask({
      id: 'p1',
      stage: 'completed',
      output: 'Split into 1 smaller sub-task(s): c1.',
      createdAt: '2026-01-08T00:00:00Z', // 2 days before NOW
    })
    const stuckChild = { ...mkTask({ id: 'c1', stage: 'todo' }), parentTaskId: 'p1' }
    expect(staleDecomposedParents([parent, stuckChild], 5, NOW)).toEqual([])
    expect(staleDecomposedParents([parent, stuckChild], 1, NOW).map((t) => t.id)).toEqual(['p1'])
  })
})

// ---------- coerceTask ----------
describe('coerceTask (#55)', () => {
  it('coerces a row_data-wrapped row and normalizes stage/source', () => {
    const t = coerceTask({ row_data: { id: 'x', title: 'Do it', stage: 'running', source: 'swarm', task_id: 'p1', created_at: '2026-01-01' } })
    expect(t).toMatchObject({ id: 'x', title: 'Do it', stage: 'in_progress', source: 'swarm', taskId: 'p1' })
  })
  it('coerces a persisted gitea_issue_number into giteaIssueNumber (#905)', () => {
    const t = coerceTask({ row_data: { id: 'x', title: 'Do it', gitea_issue_number: 42 } })
    expect(t?.giteaIssueNumber).toBe(42)
  })
  it('defaults giteaIssueNumber to null when absent (#905)', () => {
    const t = coerceTask({ title: 'Do it' })
    expect(t?.giteaIssueNumber).toBeNull()
  })
  it('also accepts a camelCase giteaIssueNumber on the raw row (#905)', () => {
    const t = coerceTask({ title: 'Do it', giteaIssueNumber: 9 })
    expect(t?.giteaIssueNumber).toBe(9)
  })
  it('coerces a persisted retry_count into retryCount', () => {
    const t = coerceTask({ row_data: { id: 'x', title: 'Do it', retry_count: 2 } })
    expect(t?.retryCount).toBe(2)
  })
  it('defaults retryCount to null when absent', () => {
    const t = coerceTask({ title: 'Do it' })
    expect(t?.retryCount).toBeNull()
  })
  it('also accepts a camelCase retryCount on the raw row', () => {
    const t = coerceTask({ title: 'Do it', retryCount: 1 })
    expect(t?.retryCount).toBe(1)
  })
  it('accepts a flat row (no row_data wrapper)', () => {
    const t = coerceTask({ title: 'Flat', stage: 'todo' }, 'a::b')
    expect(t?.title).toBe('Flat')
    expect(t?.scopeKey).toBe('a::b')
  })
  it('defaults an unknown source to cody', () => {
    expect(coerceTask({ title: 'x', source: 'martian' })?.source).toBe('cody')
  })
  it('returns null when there is no usable title', () => {
    expect(coerceTask({ title: '   ' })).toBeNull()
    expect(coerceTask(null)).toBeNull()
    expect(coerceTask({})).toBeNull()
  })
  it('defaults updatedAt to createdAt when absent', () => {
    const t = coerceTask({ title: 'x', created_at: '2026-02-02' })
    expect(t?.updatedAt).toBe('2026-02-02')
  })

  // #902: storyPoints / estimateRationale coercion
  it('coerces a valid story_points + estimate_rationale pair through', () => {
    const t = coerceTask({ title: 'x', story_points: 3, estimate_rationale: 'One clear feature slice.' })
    expect(t?.storyPoints).toBe(3)
    expect(t?.estimateRationale).toBe('One clear feature slice.')
  })
  it('accepts the camelCase alias (storyPoints/estimateRationale)', () => {
    const t = coerceTask({ title: 'x', storyPoints: 5, estimateRationale: 'Multi-file.' })
    expect(t?.storyPoints).toBe(5)
    expect(t?.estimateRationale).toBe('Multi-file.')
  })
  it('coerces a missing story_points (pre-#902 row) to null/null', () => {
    const t = coerceTask({ title: 'x' })
    expect(t?.storyPoints).toBeNull()
    expect(t?.estimateRationale).toBeNull()
  })
  it('coerces a non-Fibonacci story_points (corrupt data) to null, dropping the rationale too', () => {
    const t = coerceTask({ title: 'x', story_points: 4, estimate_rationale: 'should be dropped' })
    expect(t?.storyPoints).toBeNull()
    expect(t?.estimateRationale).toBeNull()
  })
  it('treats storyPoints: 0 as a real estimate, not falsy/absent', () => {
    const t = coerceTask({ title: 'x', story_points: 0, estimate_rationale: 'Trivial.' })
    expect(t?.storyPoints).toBe(0)
    expect(t?.estimateRationale).toBe('Trivial.')
  })
  it('truncates an oversized rationale to 300 chars', () => {
    const t = coerceTask({ title: 'x', story_points: 2, estimate_rationale: 'y'.repeat(1000) })
    expect(t?.estimateRationale?.length).toBe(300)
  })

  // #903: needsSplit() derives from a coerced task's storyPoints (not a stored field)
  it('a task coerced with storyPoints 3/5/8 is flagged needsSplit by the derivation', () => {
    expect(needsSplit(coerceTask({ title: 'x', story_points: 3 })!.storyPoints)).toBe(true)
    expect(needsSplit(coerceTask({ title: 'x', story_points: 5 })!.storyPoints)).toBe(true)
    expect(needsSplit(coerceTask({ title: 'x', story_points: 8 })!.storyPoints)).toBe(true)
  })
  it('a task coerced with storyPoints 0/1/2 is not flagged needsSplit by the derivation', () => {
    expect(needsSplit(coerceTask({ title: 'x', story_points: 0 })!.storyPoints)).toBe(false)
    expect(needsSplit(coerceTask({ title: 'x', story_points: 1 })!.storyPoints)).toBe(false)
    expect(needsSplit(coerceTask({ title: 'x', story_points: 2 })!.storyPoints)).toBe(false)
  })
  it('an unestimated (null storyPoints) coerced task is not flagged needsSplit', () => {
    expect(needsSplit(coerceTask({ title: 'x' })!.storyPoints)).toBe(false)
  })

  // #904: parentTaskId coercion
  it('coerces a parent_task_id through (snake_case)', () => {
    const t = coerceTask({ title: 'x', parent_task_id: 'p1' })
    expect(t?.parentTaskId).toBe('p1')
  })
  it('accepts the camelCase alias (parentTaskId)', () => {
    const t = coerceTask({ title: 'x', parentTaskId: 'p1' })
    expect(t?.parentTaskId).toBe('p1')
  })
  it('coerces a missing parent_task_id to null (a normal, non-split task)', () => {
    const t = coerceTask({ title: 'x' })
    expect(t?.parentTaskId).toBeNull()
  })

  // #2704: giteaIssueError coercion
  it('coerces a persisted gitea_issue_error through (#2704)', () => {
    const t = coerceTask({ title: 'x', gitea_issue_error: 'no-git-org' })
    expect(t?.giteaIssueError).toBe('no-git-org')
  })
  it('accepts the camelCase alias (giteaIssueError)', () => {
    const t = coerceTask({ title: 'x', giteaIssueError: 'gitea unreachable' })
    expect(t?.giteaIssueError).toBe('gitea unreachable')
  })
  it('defaults giteaIssueError to null when absent', () => {
    const t = coerceTask({ title: 'x' })
    expect(t?.giteaIssueError).toBeNull()
  })
})

// ---------- needsSplit ----------
describe('needsSplit (#903)', () => {
  /**
   * `.ainative/RULES.MD` §2: "3/5/8: large — split into smaller stories first."
   * `needsSplit` is a PURE derivation from `BuildTask.storyPoints` — deliberately
   * NOT a persisted field on the row (see task-store.ts's `BuildTask` doc
   * comment for the full rationale): storyPoints is the single source of truth,
   * so a derived function can never drift out of sync with it the way a second
   * stored boolean could (e.g. a manual ZeroDB row edit, or a future re-estimate,
   * updating storyPoints without anyone remembering to also flip a stored flag).
   */
  it('is true for the three oversized Fibonacci points: 3, 5, 8', () => {
    expect(needsSplit(3)).toBe(true)
    expect(needsSplit(5)).toBe(true)
    expect(needsSplit(8)).toBe(true)
  })
  it('is false for the three small Fibonacci points: 0, 1, 2', () => {
    expect(needsSplit(0)).toBe(false)
    expect(needsSplit(1)).toBe(false)
    expect(needsSplit(2)).toBe(false)
  })
  it('is false for null (unestimated — never blocks an old/pre-estimate row)', () => {
    expect(needsSplit(null)).toBe(false)
  })
  it('is false for a non-Fibonacci/garbage number (defensive — only a recognized oversized point flags)', () => {
    expect(needsSplit(4 as any)).toBe(false)
    expect(needsSplit(13 as any)).toBe(false)
    expect(needsSplit(-1 as any)).toBe(false)
  })
})

// ---------- sortTasks ----------
describe('sortTasks (#55)', () => {
  it('sorts newest-updated first, non-mutating', () => {
    const input = [
      mkTask({ id: 'a', updatedAt: '2026-01-01T00:00:01Z' }),
      mkTask({ id: 'b', updatedAt: '2026-01-01T00:00:03Z' }),
      mkTask({ id: 'c', updatedAt: '2026-01-01T00:00:02Z' }),
    ]
    const out = sortTasks(input)
    expect(out.map((t) => t.id)).toEqual(['b', 'c', 'a'])
    expect(input.map((t) => t.id)).toEqual(['a', 'b', 'c']) // original untouched
  })
  it('falls back to createdAt when updatedAt is absent', () => {
    const out = sortTasks([
      { ...mkTask({ id: 'a' }), updatedAt: '', createdAt: '2026-01-01T00:00:01Z' },
      { ...mkTask({ id: 'b' }), updatedAt: '', createdAt: '2026-01-01T00:00:05Z' },
    ])
    expect(out.map((t) => t.id)).toEqual(['b', 'a'])
  })
})

// ---------- recurringTaskFromLoop ----------
describe('recurringTaskFromLoop (#55)', () => {
  it('returns null when not enrolled', () => {
    expect(recurringTaskFromLoop('a::b', false, null)).toBeNull()
  })
  it('returns null for a blank scope key', () => {
    expect(recurringTaskFromLoop('', true, null)).toBeNull()
  })
  it('synthesizes a recurring task when enrolled with no run yet', () => {
    const t = recurringTaskFromLoop('a::b', true, null)
    expect(t).toMatchObject({ id: 'recurring:nightly-loop', stage: 'recurring', source: 'recurring' })
    expect(t?.detail).toContain('scheduled tonight')
    expect(t?.output).toBeUndefined()
  })
  it('reflects a real last run (taskId + status + output)', () => {
    const t = recurringTaskFromLoop('a::b', true, { lastTaskId: 'p9', lastStatus: 'dispatched', lastRunAt: '2026-08-24T02:00:00Z' })
    expect(t?.taskId).toBe('p9')
    expect(t?.detail).toContain('2026-08-24T02:00:00Z')
    expect(t?.output).toContain('p9')
  })
})

// ---------- withRecurringTask ----------
describe('withRecurringTask (#55)', () => {
  it('prepends the recurring task when present', () => {
    const out = withRecurringTask([mkTask({ id: 'x' })], recurringTaskFromLoop('a::b', true, null))
    expect(out[0].id).toBe('recurring:nightly-loop')
    expect(out.map((t) => t.id)).toContain('x')
  })
  it('de-dups any stale persisted recurring row so it never doubles', () => {
    const stale = mkTask({ id: 'recurring:nightly-loop', stage: 'recurring' })
    const out = withRecurringTask([stale, mkTask({ id: 'y' })], recurringTaskFromLoop('a::b', true, null))
    expect(out.filter((t) => t.id === 'recurring:nightly-loop')).toHaveLength(1)
  })
  it('drops any stale recurring row when there is no live recurring task', () => {
    const stale = mkTask({ id: 'recurring:nightly-loop' })
    const out = withRecurringTask([stale, mkTask({ id: 'z' })], null)
    expect(out.map((t) => t.id)).toEqual(['z'])
  })
})

// ---------- taskScopeKey ----------
describe('taskScopeKey (#55)', () => {
  it('keys by owner email + lowercased slug (same as chat scope)', () => {
    expect(taskScopeKey({ user: { email: 'Founder@Acme.com', type: 'regular' } }, 'Acme-Co')).toBe('founder@acme.com::acme-co')
  })
  it('keys a guest by their session id', () => {
    expect(taskScopeKey({ user: { email: 'guest-a@example.com', type: 'guest', id: 'u1' } }, 'x')).toBe('guest:u1::x')
  })
})

// ---------- I/O: createTask / listTasks / updateTask ----------
function mockFetch(impl: (url: string, init?: any) => { ok: boolean; status?: number; json?: () => any }) {
  const fn = vi.fn(async (url: string, init?: any) => {
    const r = impl(String(url), init)
    return {
      ok: r.ok,
      status: r.status ?? (r.ok ? 200 : 500),
      json: async () => (r.json ? r.json() : {}),
      text: async () => '',
    } as any
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

/**
 * createTask also fires a best-effort estimation call (#902) to AINative's
 * chat/completions proxy — a DIFFERENT endpoint than the ZeroDB rows/query
 * calls the rest of this suite mocks. This dispatcher-based fetch mock lets a
 * single stub answer both: ZeroDB urls get `zerodb`'s response, anything
 * hitting `/chat/completions` gets `estimate`'s. Defaulting `estimate` to a
 * benign fixed reply keeps every pre-existing createTask test (written before
 * #902) valid unchanged — they never asserted on story_points/rationale, and
 * still don't need to.
 */
type FetchStub = { ok: boolean; status?: number; json?: () => any }

function mockCreateFlow(opts: {
  zerodb: (url: string, init?: any) => FetchStub
  estimate?: (url: string, init?: any) => FetchStub
}) {
  const estimate: (url: string, init?: any) => FetchStub =
    opts.estimate ||
    (() => ({ ok: true, json: () => ({ choices: [{ message: { content: 'POINTS: 2\nRATIONALE: Small, well-defined.' } }] }) }))
  const fn = vi.fn(async (url: string, init?: any) => {
    const u = String(url)
    const r = u.includes('/chat/completions') ? estimate(u, init) : opts.zerodb(u, init)
    return {
      ok: r.ok,
      status: r.status ?? (r.ok ? 200 : 500),
      json: async () => (r.json ? r.json() : {}),
      text: async () => '',
    } as any
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

describe('createTask (#55, #902)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('POSTs a row and returns the coerced task on success', async () => {
    const fn = mockCreateFlow({ zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }) })
    const t = await createTask('a::b', { title: 'Ship it', stage: 'dispatched', source: 'swarm', taskId: 'p1' })
    expect(t).toMatchObject({ title: 'Ship it', stage: 'in_progress', source: 'swarm', taskId: 'p1', scopeKey: 'a::b' })
    const rowsCall = fn.mock.calls.find((c) => String(c[0]).includes('/database/tables/build_tasks/rows'))!
    const [url, init] = rowsCall
    expect(url).toContain('/database/tables/build_tasks/rows')
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body)
    expect(body.row_data).toMatchObject({ scope_key: 'a::b', title: 'Ship it', stage: 'in_progress', source: 'swarm' })
    expect(typeof body.row_data.created_at).toBe('string')
  })

  it('rejects a blank scope or blank title without calling fetch', async () => {
    const fn = mockCreateFlow({ zerodb: () => ({ ok: true }) })
    expect(await createTask('', { title: 'x' })).toBeNull()
    expect(await createTask('a::b', { title: '   ' })).toBeNull()
    expect(fn).not.toHaveBeenCalled()
  })

  it('defaults source to cody and stage to todo', async () => {
    mockCreateFlow({ zerodb: () => ({ ok: true, json: () => ({}) }) })
    const t = await createTask('a::b', { title: 'x' })
    expect(t?.source).toBe('cody')
    expect(t?.stage).toBe('todo')
  })

  it('persists giteaIssueNumber when provided at creation (#905)', async () => {
    // NOTE (#904 cleanup): switched from the single-response mockFetch to
    // mockCreateFlow — createTask's #902 estimation call now always fires
    // BEFORE the rows POST, so `fn.mock.calls[0]` under a plain mockFetch is
    // actually the /chat/completions call, not the rows call. This was a
    // latent bug in these two assertions (pre-dating #904) masked by the
    // fact they never actually checked which call they were indexing.
    const fn = mockCreateFlow({ zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }) })
    const t = await createTask('a::b', { title: 'x', giteaIssueNumber: 42 })
    expect(t?.giteaIssueNumber).toBe(42)
    const rowsCall = fn.mock.calls.find((c) => String(c[0]).includes('/database/tables/build_tasks/rows'))!
    const body = JSON.parse(rowsCall[1].body)
    expect(body.row_data.gitea_issue_number).toBe(42)
  })

  it('defaults giteaIssueNumber to null when not provided (#905)', async () => {
    const fn = mockCreateFlow({ zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }) })
    const t = await createTask('a::b', { title: 'x' })
    expect(t?.giteaIssueNumber).toBeNull()
    const rowsCall = fn.mock.calls.find((c) => String(c[0]).includes('/database/tables/build_tasks/rows'))!
    const body = JSON.parse(rowsCall[1].body)
    expect(body.row_data.gitea_issue_number).toBeNull()
  })

  it('persists parentTaskId when provided at creation (#904)', async () => {
    const fn = mockCreateFlow({ zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }) })
    const t = await createTask('a::b', { title: 'x', parentTaskId: 'parent-1' })
    expect(t?.parentTaskId).toBe('parent-1')
    const rowsCall = fn.mock.calls.find((c) => String(c[0]).includes('/database/tables/build_tasks/rows'))!
    const body = JSON.parse(rowsCall[1].body)
    expect(body.row_data.parent_task_id).toBe('parent-1')
  })

  it('defaults parentTaskId to null when not provided (#904)', async () => {
    const fn = mockCreateFlow({ zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }) })
    const t = await createTask('a::b', { title: 'x' })
    expect(t?.parentTaskId).toBeNull()
    const rowsCall = fn.mock.calls.find((c) => String(c[0]).includes('/database/tables/build_tasks/rows'))!
    const body = JSON.parse(rowsCall[1].body)
    expect(body.row_data.parent_task_id).toBeNull()
  })

  it('returns null (never throws) on a non-ok response', async () => {
    mockCreateFlow({ zerodb: () => ({ ok: false, status: 500 }) })
    expect(await createTask('a::b', { title: 'x' })).toBeNull()
  })

  it('returns null when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    expect(await createTask('a::b', { title: 'x' })).toBeNull()
  })

  // ---------- #902: Fibonacci estimation wiring ----------
  it('persists the estimated storyPoints + rationale on the created row and returned task', async () => {
    const fn = mockCreateFlow({
      zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }),
      estimate: () => ({ ok: true, json: () => ({ choices: [{ message: { content: 'POINTS: 5\nRATIONALE: Touches several files.' } }] }) }),
    })
    const t = await createTask('a::b', { title: 'Rework the billing flow' })
    expect(t?.storyPoints).toBe(5)
    expect(t?.estimateRationale).toBe('Touches several files.')
    const rowsCall = fn.mock.calls.find((c) => String(c[0]).includes('/database/tables/build_tasks/rows'))!
    const body = JSON.parse(rowsCall[1].body)
    expect(body.row_data.story_points).toBe(5)
    expect(body.row_data.estimate_rationale).toBe('Touches several files.')
  })

  it('a trivial task (typo-level) title estimates to 0 or 1', async () => {
    mockCreateFlow({
      zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }),
      estimate: () => ({ ok: true, json: () => ({ choices: [{ message: { content: 'POINTS: 0\nRATIONALE: Single-character typo fix.' } }] }) }),
    })
    const t = await createTask('a::b', { title: 'Fix typo in footer copy' })
    expect([0, 1]).toContain(t?.storyPoints)
  })

  it('a complex multi-part task title estimates to 5 or 8', async () => {
    mockCreateFlow({
      zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }),
      estimate: () => ({ ok: true, json: () => ({ choices: [{ message: { content: 'POINTS: 8\nRATIONALE: Rewrites auth and migrates schema across six files.' } }] }) }),
    })
    const t = await createTask('a::b', {
      title: 'Rewrite the entire authentication system and migrate the database schema',
      detail: 'New auth provider, data migration, SSO, admin UI, audit log, rollback plan.',
    })
    expect([5, 8]).toContain(t?.storyPoints)
  })

  it('still creates the task with storyPoints/estimateRationale null when the estimation call fails (never blocks creation)', async () => {
    const fn = mockCreateFlow({
      zerodb: () => ({ ok: true, json: () => ({ id: 'r1' }) }),
      estimate: () => ({ ok: false, status: 500 }),
    })
    const t = await createTask('a::b', { title: 'Anything' })
    expect(t).not.toBeNull()
    expect(t?.storyPoints).toBeNull()
    expect(t?.estimateRationale).toBeNull()
    const rowsCall = fn.mock.calls.find((c) => String(c[0]).includes('/database/tables/build_tasks/rows'))!
    const body = JSON.parse(rowsCall[1].body)
    expect(body.row_data.story_points).toBeNull()
    expect(body.row_data.estimate_rationale).toBeNull()
  })

  it('still creates the task when the estimation call throws/times out (never blocks creation)', async () => {
    const fn = vi.fn(async (url: string, init?: any) => {
      const u = String(url)
      if (u.includes('/chat/completions')) throw new Error('timeout')
      return { ok: true, status: 200, json: async () => ({ id: 'r1' }), text: async () => '' } as any
    })
    vi.stubGlobal('fetch', fn)
    const t = await createTask('a::b', { title: 'Anything' })
    expect(t).not.toBeNull()
    expect(t?.storyPoints).toBeNull()
  })
})

describe('listTasks (#55)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns [] for a blank scope key without calling fetch', async () => {
    const fn = mockFetch(() => ({ ok: true }))
    expect(await listTasks('')).toEqual([])
    expect(fn).not.toHaveBeenCalled()
  })

  it('queries by scope_key and returns tasks newest-updated first', async () => {
    const fn = mockFetch(() => ({
      ok: true,
      json: () => ({
        data: [
          { row_data: { id: 'a', title: 'older', stage: 'todo', updated_at: '2026-01-01T00:00:01Z' } },
          { row_data: { id: 'b', title: 'newer', stage: 'completed', updated_at: '2026-01-01T00:00:05Z' } },
        ],
      }),
    }))
    const tasks = await listTasks('a::b')
    expect(tasks.map((t) => t.id)).toEqual(['b', 'a'])
    const [url, init] = fn.mock.calls[0]
    expect(url).toContain('/database/tables/build_tasks/query')
    expect(JSON.parse(init.body).filters).toEqual({ scope_key: 'a::b' })
  })

  it('drops malformed rows (no title)', async () => {
    mockFetch(() => ({ ok: true, json: () => ({ data: [{ row_data: { id: 'x', title: '' } }, { row_data: { id: 'y', title: 'keep' } }] }) }))
    const tasks = await listTasks('a::b')
    expect(tasks.map((t) => t.id)).toEqual(['y'])
  })

  it('clamps an oversized limit to MAX_LOAD_TASKS in the query', async () => {
    const fn = mockFetch(() => ({ ok: true, json: () => ({ data: [] }) }))
    await listTasks('a::b', MAX_LOAD_TASKS + 999)
    expect(JSON.parse(fn.mock.calls[0][1].body).limit).toBe(MAX_LOAD_TASKS)
  })

  it('returns [] on empty data', async () => {
    mockFetch(() => ({ ok: true, json: () => ({ data: [] }) }))
    expect(await listTasks('a::b')).toEqual([])
  })

  it('returns [] (never throws) when fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    expect(await listTasks('a::b')).toEqual([])
  })

  it('retries once on a transient 500 then succeeds', async () => {
    let n = 0
    const fn = vi.fn(async () => {
      n += 1
      if (n === 1) return { ok: false, status: 500, json: async () => ({}), text: async () => '' } as any
      return { ok: true, status: 200, json: async () => ({ data: [{ row_data: { id: 'a', title: 'ok' } }] }), text: async () => '' } as any
    })
    vi.stubGlobal('fetch', fn)
    const tasks = await listTasks('a::b')
    expect(fn).toHaveBeenCalledTimes(2)
    expect(tasks.map((t) => t.id)).toEqual(['a'])
  })
})

describe('updateTask (#55)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  /**
   * Real bug found live (#698 follow-up): the real ZeroDB rows API does not
   * support a bulk PUT .../rows filtered by {scope_key, id} together — only
   * scope_key alone matches; adding id to the SAME filter object returns 0
   * rows even for a task confirmed to exist with that exact pair (confirmed
   * directly against production). updateTask now queries by scope_key alone
   * (the same call shape listTasks already uses, confirmed working), finds
   * the matching row by id in application code, then PUTs the full merged
   * row_data to the real per-row endpoint .../rows/{row_id}.
   */
  function mockUpdateFlow(opts: {
    existingRow?: { row_id: string; row_data: Record<string, unknown> } | null
    putOk?: boolean
  }) {
    const fn = vi.fn(async (url: string, init?: any) => {
      const u = String(url)
      if (u.endsWith('/query') && init?.method === 'POST') {
        const data = opts.existingRow ? [opts.existingRow] : []
        return { ok: true, status: 200, json: async () => ({ data }), text: async () => '' } as any
      }
      if (/\/rows\/[^/]+$/.test(u) && init?.method === 'PUT') {
        return { ok: opts.putOk !== false, status: opts.putOk !== false ? 200 : 500, json: async () => ({ ok: true }), text: async () => '' } as any
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' } as any
    })
    vi.stubGlobal('fetch', fn)
    return fn
  }

  it('queries by scope_key, finds the row by id, then PUTs to the real per-row endpoint', async () => {
    const fn = mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b', title: 'x' } },
    })
    const ok = await updateTask('a::b', 't1', { stage: 'completed' })
    expect(ok).toBe(true)

    const queryCall = fn.mock.calls.find((c) => String(c[0]).endsWith('/query'))!
    const queryBody = JSON.parse(queryCall[1].body)
    expect(queryBody.filters).toEqual({ scope_key: 'a::b' })

    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    expect(putCall[1].method).toBe('PUT')
    const putBody = JSON.parse(putCall[1].body)
    expect(putBody.row_data.stage).toBe('completed')
    expect(putBody.row_data.title).toBe('x') // unrelated fields preserved via merge
    expect(typeof putBody.row_data.updated_at).toBe('string')
  })

  it('normalizes a loose stage on update', async () => {
    const fn = mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b' } },
    })
    await updateTask('a::b', 't1', { stage: 'running' })
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    expect(JSON.parse(putCall[1].body).row_data.stage).toBe('in_progress')
  })

  it('rejects a blank scope or id without calling fetch', async () => {
    const fn = mockUpdateFlow({ existingRow: null })
    expect(await updateTask('', 't1', { stage: 'todo' })).toBe(false)
    expect(await updateTask('a::b', '', { stage: 'todo' })).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('is a no-op success when the patch has nothing to change', async () => {
    const fn = mockUpdateFlow({ existingRow: null })
    expect(await updateTask('a::b', 't1', {})).toBe(true)
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns false when no row matches the given id within the scope', async () => {
    mockUpdateFlow({ existingRow: null })
    expect(await updateTask('a::b', 't1', { stage: 'failed' })).toBe(false)
  })

  /**
   * #2718 — live-confirmed on real post-deploy data: a row created moments
   * ago by the same decomposition burst that's patching it can miss the
   * FIRST /query scan (no ordering guarantee per #2312), then show up on an
   * immediate independent re-query. Before this fix, that miss silently
   * dropped the patch (both the real Gitea issue number AND the #2704
   * giteaIssueError fallback) with nothing logging it.
   */
  it('retries the row lookup once and succeeds if the row shows up on the second query (#2718)', async () => {
    const row = { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b', title: 'x' } }
    let queryCalls = 0
    const fn = vi.fn(async (url: string, init?: any) => {
      const u = String(url)
      if (u.endsWith('/query') && init?.method === 'POST') {
        queryCalls++
        const data = queryCalls === 1 ? [] : [row]
        return { ok: true, status: 200, json: async () => ({ data }), text: async () => '' } as any
      }
      if (/\/rows\/row-abc$/.test(u) && init?.method === 'PUT') {
        return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '' } as any
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' } as any
    })
    vi.stubGlobal('fetch', fn)

    const ok = await updateTask('a::b', 't1', { giteaIssueNumber: 42 })

    expect(ok).toBe(true)
    expect(queryCalls).toBe(2)
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    expect(JSON.parse(putCall[1].body).row_data.gitea_issue_number).toBe(42)
  })

  it('logs (does not silently discard) a row-not-found miss that persists across the retry (#2718)', async () => {
    mockUpdateFlow({ existingRow: null })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(await updateTask('a::b', 't1', { giteaIssueError: 'no-git-org' })).toBe(false)

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('no row found for id=t1 scopeKey=a::b after retry'),
      expect.anything(),
    )
  })

  it('returns false (never throws) when the PUT itself fails', async () => {
    mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b' } },
      putOk: false,
    })
    expect(await updateTask('a::b', 't1', { stage: 'failed' })).toBe(false)
  })

  it('returns false when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    expect(await updateTask('a::b', 't1', { output: 'x' })).toBe(false)
  })

  it('persists giteaIssueNumber on a patch (#905)', async () => {
    const fn = mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b' } },
    })
    const ok = await updateTask('a::b', 't1', { giteaIssueNumber: 42 })
    expect(ok).toBe(true)
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    expect(JSON.parse(putCall[1].body).row_data.gitea_issue_number).toBe(42)
  })

  it('treats a giteaIssueNumber-only patch as a real change, not a no-op (#905)', async () => {
    const fn = mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b' } },
    })
    await updateTask('a::b', 't1', { giteaIssueNumber: 7 })
    expect(fn).toHaveBeenCalled()
  })

  it('persists giteaBranch on a patch (#1086)', async () => {
    const fn = mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b' } },
    })
    const ok = await updateTask('a::b', 't1', { giteaBranch: 'task/t1' })
    expect(ok).toBe(true)
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    expect(JSON.parse(putCall[1].body).row_data.gitea_branch).toBe('task/t1')
  })

  it('persists giteaIssueError on a patch (#2704)', async () => {
    const fn = mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b' } },
    })
    const ok = await updateTask('a::b', 't1', { giteaIssueError: 'no-git-org' })
    expect(ok).toBe(true)
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    expect(JSON.parse(putCall[1].body).row_data.gitea_issue_error).toBe('no-git-org')
  })

  it('clears giteaIssueError with an explicit null patch (#2704)', async () => {
    const fn = mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'todo', scope_key: 'a::b', gitea_issue_error: 'no-git-org' } },
    })
    const ok = await updateTask('a::b', 't1', { giteaIssueError: null })
    expect(ok).toBe(true)
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    expect(JSON.parse(putCall[1].body).row_data.gitea_issue_error).toBeNull()
  })

  it('persists retryCount on a patch', async () => {
    const fn = mockUpdateFlow({
      existingRow: { row_id: 'row-abc', row_data: { id: 't1', stage: 'in_progress', scope_key: 'a::b' } },
    })
    const ok = await updateTask('a::b', 't1', { stage: 'todo', retryCount: 1 })
    expect(ok).toBe(true)
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    expect(JSON.parse(putCall[1].body).row_data.retry_count).toBe(1)
  })

  /**
   * #2751 — real bug found live on driftly's own #2157 repro task: a
   * metadata-only patch (giteaIssueNumber/giteaIssueError, the shape
   * task-resolver.ts's openIssueForNewTask() and the Gitea-issue-backfill
   * sweep both write) used to bump `updated_at` exactly like a real
   * resolveTask() attempt does, which made task-resolution-loop.ts's
   * hasBeenAttempted() (`updatedAt > createdAt`) wrongly treat a
   * never-resolved task as "already attempted" and permanently demote it
   * behind every fresh task in the nightly FIFO queue. A patch that touches
   * neither `stage` nor `output` must leave `updated_at` out of the write
   * entirely, so the existing row's own `updated_at` survives the merge
   * unchanged.
   */
  it('does NOT advance updated_at on a metadata-only patch (giteaIssueNumber, #2751)', async () => {
    const fn = mockUpdateFlow({
      existingRow: {
        row_id: 'row-abc',
        row_data: { id: 't1', stage: 'todo', scope_key: 'a::b', updated_at: '2026-01-01T00:00:00.000Z' },
      },
    })
    const ok = await updateTask('a::b', 't1', { giteaIssueNumber: 42 })
    expect(ok).toBe(true)
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    const rowData = JSON.parse(putCall[1].body).row_data
    expect(rowData.gitea_issue_number).toBe(42)
    // The merge keeps the OLD updated_at from the existing row (no fresh
    // timestamp field in the patch to overwrite it with).
    expect(rowData.updated_at).toBe('2026-01-01T00:00:00.000Z')
  })

  it('does NOT advance updated_at on a giteaIssueError-only patch (#2751)', async () => {
    const fn = mockUpdateFlow({
      existingRow: {
        row_id: 'row-abc',
        row_data: { id: 't1', stage: 'todo', scope_key: 'a::b', updated_at: '2026-01-01T00:00:00.000Z' },
      },
    })
    await updateTask('a::b', 't1', { giteaIssueError: 'no-git-org' })
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    const rowData = JSON.parse(putCall[1].body).row_data
    expect(rowData.gitea_issue_error).toBe('no-git-org')
    expect(rowData.updated_at).toBe('2026-01-01T00:00:00.000Z')
  })

  it('still advances updated_at when the patch includes a stage or output change', async () => {
    const fn = mockUpdateFlow({
      existingRow: {
        row_id: 'row-abc',
        row_data: { id: 't1', stage: 'todo', scope_key: 'a::b', updated_at: '2026-01-01T00:00:00.000Z' },
      },
    })
    await updateTask('a::b', 't1', { stage: 'in_progress' })
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-abc$/.test(String(c[0])))!
    const rowData = JSON.parse(putCall[1].body).row_data
    expect(rowData.updated_at).not.toBe('2026-01-01T00:00:00.000Z')
  })
})

// ---------------------------------------------------------------------------
// #1086 — company-wide scoping (Gitea sync read-path fix)
// ---------------------------------------------------------------------------

describe('scopeKeyBelongsToCompany (pure, #1086)', () => {
  it('matches a scope key ending in ::{slug}', () => {
    expect(scopeKeyBelongsToCompany('founder@x.com::acme', 'acme')).toBe(true)
    expect(scopeKeyBelongsToCompany('guest:abc123::acme', 'acme')).toBe(true)
  })
  it('matches the synthetic Gitea sentinel scope key', () => {
    expect(scopeKeyBelongsToCompany('git:webhook::acme', 'acme')).toBe(true)
  })
  it('does not match a DIFFERENT company, even with a shared suffix', () => {
    expect(scopeKeyBelongsToCompany('founder@x.com::notacme', 'acme')).toBe(false)
    expect(scopeKeyBelongsToCompany('founder@x.com::acme-two', 'acme')).toBe(false)
  })
  it('is case-insensitive', () => {
    expect(scopeKeyBelongsToCompany('Founder@X.com::ACME', 'acme')).toBe(true)
  })
  it('returns false for empty scopeKey or slug', () => {
    expect(scopeKeyBelongsToCompany('', 'acme')).toBe(false)
    expect(scopeKeyBelongsToCompany('a::b', '')).toBe(false)
  })
})

describe('mergeGiteaTasks (pure, #1086 req 3)', () => {
  const mk = (over: Partial<BuildTask>): BuildTask => ({
    id: over.id || 't1',
    scopeKey: over.scopeKey || 'a::acme',
    title: over.title || 'Task',
    stage: over.stage || 'todo',
    source: over.source || 'cody',
    taskId: over.taskId ?? null,
    storyPoints: null,
    estimateRationale: null,
    giteaBranch: over.giteaBranch,
    giteaSynthetic: over.giteaSynthetic,
    createdAt: over.createdAt || '2026-01-01T00:00:00Z',
    updatedAt: over.updatedAt || over.createdAt || '2026-01-01T00:00:00Z',
  })

  it('passes through unbranched tasks unchanged', () => {
    const tasks = [mk({ id: 't1' }), mk({ id: 't2' })]
    expect(mergeGiteaTasks(tasks).map((t) => t.id).sort()).toEqual(['t1', 't2'])
  })

  it('keeps a single task per branch when there is no collision', () => {
    const tasks = [mk({ id: 't1', giteaBranch: 'task/a' }), mk({ id: 't2', giteaBranch: 'task/b' })]
    expect(mergeGiteaTasks(tasks)).toHaveLength(2)
  })

  it('prefers the REAL (non-synthetic) row over a synthetic duplicate on the same branch', () => {
    const real = mk({ id: 'real-1', giteaBranch: 'task/t1', giteaSynthetic: false })
    const synthetic = mk({ id: 'synthetic-1', giteaBranch: 'task/t1', giteaSynthetic: true })
    const merged = mergeGiteaTasks([synthetic, real])
    expect(merged).toHaveLength(1)
    expect(merged[0].id).toBe('real-1')
  })

  it('order does not matter — real still wins when it comes first', () => {
    const real = mk({ id: 'real-1', giteaBranch: 'task/t1', giteaSynthetic: false })
    const synthetic = mk({ id: 'synthetic-1', giteaBranch: 'task/t1', giteaSynthetic: true })
    const merged = mergeGiteaTasks([real, synthetic])
    expect(merged).toHaveLength(1)
    expect(merged[0].id).toBe('real-1')
  })

  it('when both are synthetic, keeps the freshest (most recently updated)', () => {
    const older = mk({ id: 'a', giteaBranch: 'task/t1', giteaSynthetic: true, updatedAt: '2026-01-01T00:00:00Z' })
    const newer = mk({ id: 'b', giteaBranch: 'task/t1', giteaSynthetic: true, updatedAt: '2026-01-02T00:00:00Z' })
    const merged = mergeGiteaTasks([older, newer])
    expect(merged).toHaveLength(1)
    expect(merged[0].id).toBe('b')
  })

  it('handles an empty or non-array input', () => {
    expect(mergeGiteaTasks([])).toEqual([])
    expect(mergeGiteaTasks(undefined as any)).toEqual([])
  })
})

describe('listTasksForCompany (#1086)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('returns [] for a blank company slug without calling fetch', async () => {
    const fn = mockFetch(() => ({ ok: true, json: () => ({ data: [] }) }))
    expect(await listTasksForCompany('')).toEqual([])
    expect(fn).not.toHaveBeenCalled()
  })

  it('aggregates rows across EVERY owner scope key for the company (the #1086 fix)', async () => {
    mockFetch(() => ({
      ok: true,
      json: () => ({
        data: [
          { row_data: { id: 'a', title: 'founder A task', scope_key: 'founderA@x.com::acme', updated_at: '2026-01-01T00:00:01Z' } },
          { row_data: { id: 'b', title: 'founder B task', scope_key: 'founderB@x.com::acme', updated_at: '2026-01-01T00:00:02Z' } },
          { row_data: { id: 'c', title: 'other company', scope_key: 'founderA@x.com::other-co', updated_at: '2026-01-01T00:00:03Z' } },
        ],
      }),
    }))
    const tasks = await listTasksForCompany('acme')
    expect(tasks.map((t) => t.id).sort()).toEqual(['a', 'b'])
  })

  it('calls the /query endpoint with a scope_key $regex suffix filter (#2026 — a plain 1000-row scan missed this company entirely once the table grew past one page)', async () => {
    const fn = mockFetch(() => ({ ok: true, json: () => ({ data: [] }) }))
    await listTasksForCompany('acme')
    const [url, init] = fn.mock.calls[0]
    expect(url).toContain('/database/tables/build_tasks/query')
    expect(init?.method).toBe('POST')
    const body = JSON.parse(init.body)
    expect(body.filters).toEqual({ scope_key: { $regex: '::acme$' } })
  })

  it('falls back to a single-page scan if the /query call itself throws, still returning an honest result from that page', async () => {
    // listTasksForCompany's own /query attempt passes { retries: 1 } to
    // zerodbRequest, so a thrown fetch error is retried ONCE internally
    // before zerodbRequest itself re-throws out to listTasksForCompany's
    // outer catch — the fallback scan is call #3, not call #2.
    let call = 0
    const fn = vi.fn(async (url: string) => {
      call++
      if (call <= 2) throw new Error('query endpoint down')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ row_data: { id: 'a', title: 'fallback task', scope_key: 'founder@x.com::acme' } }],
        }),
      }
    })
    vi.stubGlobal('fetch', fn)
    const tasks = await listTasksForCompany('acme')
    expect(tasks.map((t) => t.id)).toEqual(['a'])
    expect(fn).toHaveBeenCalledTimes(3)
    const [fallbackUrl] = fn.mock.calls[2]
    expect(String(fallbackUrl)).toContain('/database/tables/build_tasks/rows')
  })

  it('returns [] when both the /query call AND the fallback scan fail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    expect(await listTasksForCompany('acme')).toEqual([])
  })
})

describe('listTasksForCompanyWithStatus — honest failure signal (fixes a founder-facing Tasks-dashboard bug)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('reports failed: false for a genuinely empty backlog (never throws, real [] data)', async () => {
    mockFetch(() => ({ ok: true, json: () => ({ data: [] }) }))
    expect(await listTasksForCompanyWithStatus('acme')).toEqual({ tasks: [], failed: false })
  })

  it('reports failed: false for a blank company slug', async () => {
    expect(await listTasksForCompanyWithStatus('')).toEqual({ tasks: [], failed: false })
  })

  it('reports failed: false with the real tasks when the /query call succeeds', async () => {
    mockFetch(() => ({
      ok: true,
      json: () => ({ data: [{ row_data: { id: 'a', title: 'real task', scope_key: 'founder@x.com::acme' } }] }),
    }))
    const result = await listTasksForCompanyWithStatus('acme')
    expect(result.failed).toBe(false)
    expect(result.tasks.map((t) => t.id)).toEqual(['a'])
  })

  it('reports failed: true ONLY when both the /query call AND the fallback scan fail — the exact case that used to look like a real empty backlog', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    expect(await listTasksForCompanyWithStatus('acme')).toEqual({ tasks: [], failed: true })
  })

  it('reports failed: false once the fallback scan recovers from a thrown /query error', async () => {
    let call = 0
    const fn = vi.fn(async () => {
      call++
      if (call <= 2) throw new Error('query endpoint down')
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ row_data: { id: 'a', title: 'fallback task', scope_key: 'founder@x.com::acme' } }] }),
      }
    })
    vi.stubGlobal('fetch', fn)
    const result = await listTasksForCompanyWithStatus('acme')
    expect(result.failed).toBe(false)
    expect(result.tasks.map((t) => t.id)).toEqual(['a'])
  })

  it('listTasksForCompany itself still just returns the tasks array, dropping the status (back-compat for every other caller)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    expect(await listTasksForCompany('acme')).toEqual([])
  })
})

// Live-confirmed this run: the same company's scope_key regex, queried
// seconds apart, returned 392 -> 200 -> 0 -> 0 real rows (ridgeline) and
// 322 -> 200 -> 0 (groundwork) — a well-formed 200 /query response whose
// BODY is itself transiently wrong, which neither zerodbRequest's own
// retries (HTTP-status-only) nor #2753's `failed` flag (thrown/null-only)
// can catch. fetchTaskRowsPaged now retries page 0 specifically when it
// comes back empty, before trusting that as a real empty backlog.
describe('listTasksForCompanyWithStatus — retries a transiently-empty first page before trusting it (live flapping found this run)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('recovers the real tasks when the first /query attempt returns an empty body but a retry returns the real rows', async () => {
    let call = 0
    const fn = vi.fn(async () => {
      call++
      if (call === 1) return { ok: true, status: 200, json: async () => ({ data: [] }) }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ row_data: { id: 'a', title: 'real task', scope_key: 'founder@x.com::acme' } }],
        }),
      }
    })
    vi.stubGlobal('fetch', fn)
    const result = await listTasksForCompanyWithStatus('acme')
    expect(result.failed).toBe(false)
    expect(result.tasks.map((t) => t.id)).toEqual(['a'])
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('still reports a genuinely empty backlog as empty once every retry attempt also returns []', async () => {
    const fn = mockFetch(() => ({ ok: true, json: () => ({ data: [] }) }))
    const result = await listTasksForCompanyWithStatus('acme')
    expect(result).toEqual({ tasks: [], failed: false })
    // page 0's original attempt + EMPTY_FIRST_PAGE_RETRY_ATTEMPTS (3) retries,
    // then the fallback /rows corroboration scan (1 + EMPTY_FALLBACK_SCAN_RETRY_ATTEMPTS (2) retries) added below.
    expect(fn).toHaveBeenCalledTimes(7)
  })
})

// Live-confirmed this run (wrench/lumeo/tidemark, every one a real company
// with a populated backlog): #2758/#2759's page-0 retry — 2 extra immediate
// re-queries, no delay — does not catch every transient-empty window. Three
// SEPARATE HTTP requests to the real /api/build/tasks endpoint, each several
// seconds apart, returned 200 -> 199 -> 0 real rows for the same company.
// Since fetchTaskRowsPaged's own retries had already run to exhaustion
// inside each of those requests and still came back empty, the fix has to
// live one level up: cross-check the independent /rows fallback scan (a
// different endpoint/shape, already used below for a *thrown* /query
// failure) before trusting a well-formed-but-empty /query result as a real
// empty backlog.
describe('listTasksForCompanyWithStatus — corroborates a well-formed-but-empty result against the fallback scan (live flapping found this run, #2758/#2759 was not sufficient)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('recovers the real tasks from the fallback /rows scan when /query is empty on every retry', async () => {
    const fn = vi.fn(async (url: string) => {
      if (String(url).includes('/rows?limit=')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ row_data: { id: 'a', title: 'real task', scope_key: 'founder@x.com::acme' } }] }),
        }
      }
      // Every /query attempt (page 0 + its retries) comes back well-formed but empty.
      return { ok: true, status: 200, json: async () => ({ data: [] }) }
    })
    vi.stubGlobal('fetch', fn)
    const result = await listTasksForCompanyWithStatus('acme')
    expect(result.failed).toBe(false)
    expect(result.tasks.map((t) => t.id)).toEqual(['a'])
  })

  it('still reports a genuine empty backlog once BOTH the /query retries and the fallback scan agree on empty', async () => {
    const fn = mockFetch(() => ({ ok: true, json: () => ({ data: [] }) }))
    const result = await listTasksForCompanyWithStatus('acme')
    expect(result).toEqual({ tasks: [], failed: false })
    // page 0 + 3 retries on /query, then the fallback /rows corroboration
    // scan (1 + 2 retries — #2758/#2759/#2762 follow-up: a single
    // corroboration attempt was itself still flaky live).
    expect(fn).toHaveBeenCalledTimes(7)
  })

  it('recovers the real tasks when the fallback /rows scan is ALSO transiently empty on its first attempt but a retry returns the real rows (live-reconfirmed this run: a single corroboration attempt was not enough)', async () => {
    let fallbackCalls = 0
    const fn = vi.fn(async (url: string) => {
      if (String(url).includes('/rows?limit=')) {
        fallbackCalls++
        if (fallbackCalls === 1) return { ok: true, status: 200, json: async () => ({ data: [] }) }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ row_data: { id: 'a', title: 'real task', scope_key: 'founder@x.com::acme' } }] }),
        }
      }
      // Every /query attempt (page 0 + its retries) comes back well-formed but empty.
      return { ok: true, status: 200, json: async () => ({ data: [] }) }
    })
    vi.stubGlobal('fetch', fn)
    const result = await listTasksForCompanyWithStatus('acme')
    expect(result.failed).toBe(false)
    expect(result.tasks.map((t) => t.id)).toEqual(['a'])
  })

  it('does not flag `failed: true` just because the corroboration scan itself could not respond — the /query result already came back well-formed', async () => {
    let call = 0
    const fn = vi.fn(async (url: string) => {
      call++
      if (String(url).includes('/rows?limit=')) throw new Error('corroboration probe down')
      return { ok: true, status: 200, json: async () => ({ data: [] }) }
    })
    vi.stubGlobal('fetch', fn)
    expect(await listTasksForCompanyWithStatus('acme')).toEqual({ tasks: [], failed: false })
  })
})

// Live-confirmed this run (#2787): a company with a real, 34-task backlog
// (a-b2b-sales-crm-for-roofing-contractors-run-49AttP) returned 0 tasks on
// 4/6 live calls, each in well under a second — too fast to have run the
// full retry chain the describe block above covers. Root cause: when
// fetchTaskRowsPaged THROWS (its own /query retries exhausted on a transient
// 401/429/500, a different failure shape than a well-formed-but-empty body),
// the catch block used to fall back to fallbackScanForCompany() — a SINGLE
// attempt — instead of the RETRIED fallbackScanForCompanyWithRetry() the
// non-throwing empty-result path above already uses. A single corroboration
// attempt landing on the same transient-empty window (the exact failure mode
// #2762 already proved happens) produced a fast, well-formed, wrong `{tasks:
// [], failed: false}` — indistinguishable from a real empty backlog.
describe('listTasksForCompanyWithStatus — retries the fallback scan after a THROWN /query failure too (#2787 follow-up)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('recovers the real tasks when /query throws on every attempt but the fallback /rows scan is only transiently empty', async () => {
    let fallbackCalls = 0
    const fn = vi.fn(async (url: string) => {
      if (String(url).includes('/rows?limit=')) {
        fallbackCalls++
        if (fallbackCalls === 1) return { ok: true, status: 200, json: async () => ({ data: [] }) }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ row_data: { id: 'a', title: 'real task', scope_key: 'founder@x.com::acme' } }] }),
        }
      }
      // Every /query attempt (the first page + its own internal retry) throws.
      throw new Error('query endpoint down')
    })
    vi.stubGlobal('fetch', fn)
    const result = await listTasksForCompanyWithStatus('acme')
    expect(result.failed).toBe(false)
    expect(result.tasks.map((t) => t.id)).toEqual(['a'])
    // Proves the fallback was retried, not given up on after one empty attempt.
    expect(fallbackCalls).toBeGreaterThan(1)
  })

  it('still reports failed: true once /query throws AND every fallback /rows retry also throws (genuine total failure, unchanged)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    expect(await listTasksForCompanyWithStatus('acme')).toEqual({ tasks: [], failed: true })
  })

  it('still reports a genuinely empty backlog (failed: false) once /query throws and every fallback /rows retry also comes back well-formed-empty', async () => {
    const fn = vi.fn(async (url: string) => {
      if (String(url).includes('/rows?limit=')) return { ok: true, status: 200, json: async () => ({ data: [] }) }
      throw new Error('query endpoint down')
    })
    vi.stubGlobal('fetch', fn)
    expect(await listTasksForCompanyWithStatus('acme')).toEqual({ tasks: [], failed: false })
  })
})

describe('listTasksForCompany (#1086), continued', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('includes the Gitea synthetic sentinel rows for the company', async () => {
    mockFetch(() => ({
      ok: true,
      json: () => ({
        data: [
          { row_data: { id: 'synthetic-1', title: '[Gitea] manual PR', scope_key: 'git:webhook::acme', gitea_branch: 'task/manual-1', gitea_synthetic: true } },
        ],
      }),
    }))
    const tasks = await listTasksForCompany('acme')
    expect(tasks).toHaveLength(1)
    expect(tasks[0].giteaSynthetic).toBe(true)
    expect(tasks[0].giteaBranch).toBe('task/manual-1')
  })

  it('de-dupes a real task and a synthetic duplicate sharing the same giteaBranch', async () => {
    mockFetch(() => ({
      ok: true,
      json: () => ({
        data: [
          { row_data: { id: 'real-1', title: 'Real task', scope_key: 'founder@x.com::acme', gitea_branch: 'task/t1', gitea_synthetic: false } },
          { row_data: { id: 'synthetic-1', title: '[Gitea] dup', scope_key: 'git:webhook::acme', gitea_branch: 'task/t1', gitea_synthetic: true } },
        ],
      }),
    }))
    const tasks = await listTasksForCompany('acme')
    expect(tasks).toHaveLength(1)
    expect(tasks[0].id).toBe('real-1')
  })

  it('returns [] (never throws) on a fetch rejection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    expect(await listTasksForCompany('acme')).toEqual([])
  })

  it('returns [] when the response is not ok on both the query and the fallback scan', async () => {
    const fn = mockFetch(() => ({ ok: false, status: 500 }))
    expect(await listTasksForCompany('acme')).toEqual([])
    // #2240 follow-up: a persistent non-ok status must now fall through to
    // the fallback scan too. #2787 follow-up: that fallback is now RETRIED
    // (fallbackScanForCompanyWithRetry, 1 + 2 attempts) instead of tried
    // once, closing the asymmetry with the non-throwing empty-result path's
    // own retried fallback — so the call count is now 2 (query, each
    // zerodbRequest call internally retrying once on the 500) + 6 (3
    // fallback attempts x 2 calls each) = 8, not the old single-attempt 4.
    expect(fn).toHaveBeenCalledTimes(8)
  })

  it('falls back to the single-page scan when the /query call returns a non-ok status without throwing (#2240)', async () => {
    // zerodbRequest exhausts its retry budget on a non-ok status and
    // returns null rather than throwing — previously that null was read as
    // "zero rows" here, so an idempotency check (hasOpenTaskForReason() in
    // completeness-backfill.ts/obedience-backfill.ts) saw a false "no
    // existing task" on a transient query failure and could file a real
    // duplicate backlog task. Confirming the fallback now actually runs,
    // and finds this company's real existing task.
    let call = 0
    const fn = vi.fn(async (url: string) => {
      call++
      if (call <= 2) return { ok: false, status: 500, json: async () => ({}), text: async () => '' }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ row_data: { id: 'a', title: 'already tracked', scope_key: 'founder@x.com::acme' } }],
        }),
        text: async () => '',
      }
    })
    vi.stubGlobal('fetch', fn)
    const tasks = await listTasksForCompany('acme')
    expect(tasks.map((t) => t.id)).toEqual(['a'])
    // 2 failed /query attempts (initial + 1 retry) + 1 fallback GET that succeeds.
    expect(fn).toHaveBeenCalledTimes(3)
  })
})

// ---------------------------------------------------------------------------
// #2312 — the /query endpoint's single `limit: MAX_LOAD_TASKS` page has no
// confirmed ordering guarantee, so a company with more real rows than one
// page could silently lose tasks (confirmed live: vesto's completed "Fix CTA
// button handlers" task vanished once 200+ newer rows filled the window).
// listTasksForCompany/updateTask now page defensively instead of trusting a
// single capped request.
// ---------------------------------------------------------------------------
describe('listTasksForCompany pagination beyond MAX_LOAD_TASKS (#2312)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  function rowFor(i: number) {
    const n = String(i).padStart(4, '0')
    return {
      row_data: {
        id: `t-${n}`,
        title: `Task ${n}`,
        scope_key: 'founder@x.com::acme',
        // Millisecond-indexed so every value is a trivially valid, strictly
        // increasing ISO timestamp regardless of how large `i` gets.
        updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString(),
      },
    }
  }

  it('walks every page when the server honors `skip`, recovering a task that a single 200-row page would have missed', async () => {
    const allRows = Array.from({ length: 250 }, (_, i) => rowFor(i))
    const fn = vi.fn(async (url: string, init?: any) => {
      const skip = JSON.parse(init.body).skip ?? 0
      const page = allRows.slice(skip, skip + MAX_LOAD_TASKS)
      return { ok: true, status: 200, json: async () => ({ data: page }), text: async () => '' } as any
    })
    vi.stubGlobal('fetch', fn)

    const tasks = await listTasksForCompany('acme')

    expect(tasks).toHaveLength(250)
    expect(tasks.map((t) => t.id)).toContain('t-0000') // oldest row, past the first 200-row window
    // Sorted newest-updated first — the last-generated row has the latest timestamp.
    expect(tasks[0].id).toBe('t-0249')
    expect(fn).toHaveBeenCalledTimes(2) // one full 200-row page + one 50-row remainder page
  })

  it('stops after one wasted extra call when `skip` is silently ignored (same single-page result as before, no regression)', async () => {
    const fullPage = Array.from({ length: 200 }, (_, i) => rowFor(i))
    const fn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: fullPage }), // identical response regardless of `skip`
      text: async () => '',
    }))
    vi.stubGlobal('fetch', fn)

    const tasks = await listTasksForCompany('acme')

    expect(tasks).toHaveLength(200) // deduped, not 400
    expect(fn).toHaveBeenCalledTimes(2) // page 0, then page 1 detects zero new rows and stops
  })

  it('does not re-truncate a real >200-row result back down to MAX_LOAD_TASKS', async () => {
    const allRows = Array.from({ length: 220 }, (_, i) => rowFor(i))
    const fn = vi.fn(async (url: string, init?: any) => {
      const skip = JSON.parse(init.body).skip ?? 0
      const page = allRows.slice(skip, skip + MAX_LOAD_TASKS)
      return { ok: true, status: 200, json: async () => ({ data: page }), text: async () => '' } as any
    })
    vi.stubGlobal('fetch', fn)
    const tasks = await listTasksForCompany('acme')
    expect(tasks.length).toBe(220)
  })

  it('falls through to the single-page rows-scan fallback when the primary query exhausts retries and returns null, instead of silently reading that as zero tasks (#2240/#2241, generalized through the paging helper)', async () => {
    let call = 0
    const fn = vi.fn(async (url: string, init?: any) => {
      call++
      const u = String(url)
      // The primary /query path retries once (2 attempts), both non-ok ->
      // zerodbRequest returns null without throwing.
      if (u.endsWith('/query') && init?.method === 'POST') {
        return { ok: false, status: 500, json: async () => ({}), text: async () => '' } as any
      }
      // The fallback GET rows scan succeeds with a real row.
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ row_data: { id: 'a', title: 'fallback task', scope_key: 'founder@x.com::acme' } }] }),
        text: async () => '',
      } as any
    })
    vi.stubGlobal('fetch', fn)
    const tasks = await listTasksForCompany('acme')
    expect(tasks.map((t) => t.id)).toEqual(['a'])
    expect(call).toBeGreaterThanOrEqual(3) // 2 exhausted query attempts + at least 1 fallback call
  })
})

describe('updateTask finds a row past the first page when the server honors `skip` (#2312)', () => {
  beforeEach(() => { process.env.ZERODB_API_KEY = 'k' })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('updates a real task whose row sits past the first MAX_LOAD_TASKS window', async () => {
    const filler = Array.from({ length: 200 }, (_, i) => ({
      row_id: `row-filler-${i}`,
      row_data: { id: `filler-${i}`, stage: 'todo', scope_key: 'a::b' },
    }))
    const target = { row_id: 'row-target', row_data: { id: 't1', stage: 'in_progress', scope_key: 'a::b', title: 'real work' } }
    const fn = vi.fn(async (url: string, init?: any) => {
      const u = String(url)
      if (u.endsWith('/query') && init?.method === 'POST') {
        const skip = JSON.parse(init.body).skip ?? 0
        const page = skip === 0 ? filler : [target]
        return { ok: true, status: 200, json: async () => ({ data: page }), text: async () => '' } as any
      }
      if (/\/rows\/row-target$/.test(u) && init?.method === 'PUT') {
        return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '' } as any
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' } as any
    })
    vi.stubGlobal('fetch', fn)

    const ok = await updateTask('a::b', 't1', { stage: 'completed' })

    expect(ok).toBe(true)
    const putCall = fn.mock.calls.find((c) => /\/rows\/row-target$/.test(String(c[0])))!
    expect(JSON.parse(putCall[1].body).row_data.stage).toBe('completed')
    expect(JSON.parse(putCall[1].body).row_data.title).toBe('real work')
  })
})
