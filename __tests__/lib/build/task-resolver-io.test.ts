import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * #374 (epic #371) — full end-to-end resolveTask() pipeline tests, mocking
 * every I/O boundary (Gitea, app-registry, task-implementer, coverage-runner,
 * task-store) so the ORCHESTRATION logic is proven independent of any real
 * network/subprocess call. Real subprocess proof already lives in
 * coverage-runner.integration.test.ts (#372) and doesn't need repeating here.
 */

const h = vi.hoisted(() => ({
  fetchRepoFiles: vi.fn(),
  mergeTaskPR: vi.fn(),
  createIssue: vi.fn(),
  commitTaskWithPR: vi.fn(),
  /**
   * The ENTRY the registry resolves for this slug. #1483 swapped the resolver
   * from resolveApp() to resolveAppVerified(), so this now feeds the `entry`
   * half of that call's `{ entry, verified }` shape — see resolveAppVerified
   * below, which wraps it with `verified: true` (a real, confirmed read) by
   * default. Tests that need the OTHER half — an unverified lookup, where the
   * registry read itself failed — override `resolveAppVerified` directly.
   */
  resolveApp: vi.fn(),
  resolveAppVerified: vi.fn(),
  setAppRailwayService: vi.fn(),
  implementTask: vi.fn(),
  runCoverage: vi.fn(),
  runBuildCheck: vi.fn(),
  updateTask: vi.fn(),
  deployCompanyFromGitea: vi.fn(),
  companyDeployEnabled: vi.fn(),
  startDecisionTrace: vi.fn(),
  addTraceStep: vi.fn(),
  completeDecisionTrace: vi.fn(),
  reportDeploymentHealthStage: vi.fn(),
}))

vi.mock('@/lib/git/gitea-client', () => ({ fetchRepoFiles: h.fetchRepoFiles, mergeTaskPR: h.mergeTaskPR, createIssue: h.createIssue }))
vi.mock('@/lib/git/task-git-sync', () => ({ commitTaskWithPR: h.commitTaskWithPR }))
vi.mock('@/lib/build/app-registry', () => ({
  resolveApp: h.resolveApp,
  resolveAppVerified: h.resolveAppVerified,
  setAppRailwayService: h.setAppRailwayService,
}))
vi.mock('@/lib/build/task-implementer', () => ({ implementTask: h.implementTask }))
vi.mock('@/lib/build/coverage-runner', () => ({ runCoverage: h.runCoverage, runBuildCheck: h.runBuildCheck }))
vi.mock('@/lib/build/task-store', () => ({ updateTask: h.updateTask }))
vi.mock('@/lib/build/company-deploy', () => ({
  deployCompanyFromGitea: h.deployCompanyFromGitea,
  companyDeployEnabled: h.companyDeployEnabled,
}))
vi.mock('@/lib/build/instant-db', () => ({ BUILDER_WORKSPACE_ID: 'builder-ws-default' }))
vi.mock('@/lib/agent/zeromemory', () => ({
  startDecisionTrace: h.startDecisionTrace,
  addTraceStep: h.addTraceStep,
  completeDecisionTrace: h.completeDecisionTrace,
}))
vi.mock('@/lib/build/deployment-health', () => ({ reportDeploymentHealthStage: h.reportDeploymentHealthStage }))

import { resolveTask, openIssueForNewTask } from '@/lib/build/task-resolver'
import type { BuildTask } from '@/lib/build/task-store'

const TASK: BuildTask = {
  id: 't_abc123',
  scopeKey: 'owner::slug',
  title: 'Add a dark mode toggle',
  stage: 'todo',
  source: 'cody',
  // #902: unestimated — this fixture exercises resolveTask()'s pipeline, not sizing.
  storyPoints: null,
  estimateRationale: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

beforeEach(() => {
  Object.values(h).forEach((fn) => fn.mockReset())
  // #1483 — default every test to a VERIFIED lookup (the registry really was
  // read) whose entry is whatever that test set on h.resolveApp. This keeps
  // the existing suite expressing exactly what it did before the
  // resolveApp() → resolveAppVerified() swap, while letting the new tests
  // below override `verified` to exercise the unverified-read path.
  h.resolveAppVerified.mockImplementation(async () => ({
    entry: (await h.resolveApp()) ?? null,
    verified: true,
  }))
  h.updateTask.mockResolvedValue(true)
  h.mergeTaskPR.mockResolvedValue(false)
  h.createIssue.mockResolvedValue({ ok: true, issueNumber: 101, url: 'https://git.ainative.studio/ws-1/slug/issues/101' })
  h.companyDeployEnabled.mockReturnValue(false)
  h.setAppRailwayService.mockResolvedValue(true)
  h.startDecisionTrace.mockResolvedValue('trace-1')
  h.addTraceStep.mockResolvedValue(undefined)
  h.completeDecisionTrace.mockResolvedValue(undefined)
  h.reportDeploymentHealthStage.mockResolvedValue(undefined)
})

describe('resolveTask — end-to-end orchestration', () => {
  it('marks in_progress immediately, before any other step', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 90, testable: true, passed: true })

    await resolveTask('owner::slug', TASK, 'slug')
    expect(h.updateTask).toHaveBeenNthCalledWith(1, 'owner::slug', 't_abc123', { stage: 'in_progress' })
  })

  it('fails honestly when the company is CONFIRMED gone (no such company / soft-deleted)', async () => {
    // #1700 — the real, verified, PERMANENT miss: the registry was read and no
    // entry exists at all (resolveAppVerified() returns entry: null for both a
    // never-existed slug and a soft-deleted one). Still terminal.
    h.resolveAppVerified.mockResolvedValue({ entry: null, verified: true })
    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(false)
    expect(result.stage).toBe('failed')
    expect(result.reason).toMatch(/no longer exists/i)
    expect(h.updateTask).toHaveBeenLastCalledWith('owner::slug', 't_abc123', { stage: 'failed', output: result.reason })
    // Never reaches implement/commit/coverage once the company is confirmed gone.
    expect(h.implementTask).not.toHaveBeenCalled()
  })

  it('#1700: defers (does NOT fail) when the company EXISTS but is not git-provisioned YET', async () => {
    // A real company found by the registry, just without a Gitea org yet —
    // e.g. an anonymous session's task fired before the company was claimed.
    // This is a timing race, not a confirmed-permanent miss: it must defer
    // back to `todo` so a later nightly run retries once gitOrg is set,
    // exactly like the unverified-read path below.
    h.resolveAppVerified.mockResolvedValue({ entry: { gitOrg: undefined }, verified: true })
    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(false)
    expect(result.stage).toBe('deferred')
    expect(result.reason).toMatch(/not git-provisioned yet/i)
    expect(result.reason).toMatch(/retried/i)
    expect(h.updateTask).toHaveBeenLastCalledWith('owner::slug', 't_abc123', { stage: 'todo', output: result.reason })
    // Never reaches implement/commit/coverage while un-provisioned.
    expect(h.implementTask).not.toHaveBeenCalled()
  })

  it('fails honestly when the current repo state cannot be fetched from Gitea', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue(null)
    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/could not read/i)
    expect(h.implementTask).not.toHaveBeenCalled()
  })

  it('fails honestly when the implementation step fails — never commits a broken/fabricated result', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: false, reason: 'Story is ambiguous.' })
    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('Story is ambiguous.')
    expect(h.commitTaskWithPR).not.toHaveBeenCalled()
  })

  it('fails honestly when the git commit fails — never marks completed on an uncommitted change', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: false, reason: 'commit_push_failed' })
    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/commit_push_failed/)
    expect(h.runCoverage).not.toHaveBeenCalled()
  })

  it('completes with a real PR + real coverage number on a full success', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
    h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(true)
    expect(result.stage).toBe('completed')
    expect(result.prUrl).toBe('https://git.ainative.studio/pr/42')
    expect(result.coveragePercent).toBe(91)
    expect(h.updateTask).toHaveBeenLastCalledWith(
      'owner::slug', 't_abc123',
      { stage: 'completed', output: expect.stringContaining('https://git.ainative.studio/pr/42') },
    )
  })

  /**
   * #1086 — the task row must carry the REAL branch it landed on so the
   * Gitea webhook's reverse sync (lib/git/task-sync-from-git.ts) can match
   * this exact row later by branch, instead of creating a duplicate
   * synthetic row when the PR's state changes after resolveTask() itself
   * already finished (e.g. a human merges/closes it after the auto-merge
   * attempt above, or after a 'failed' coverage outcome).
   */
  it('#1086: persists the real branch name from commitTaskWithPR onto the task row', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42, branchName: 'task/t_abc123' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })

    await resolveTask('owner::slug', TASK, 'slug')
    expect(h.updateTask).toHaveBeenLastCalledWith(
      'owner::slug', 't_abc123',
      expect.objectContaining({ giteaBranch: 'task/t_abc123' }),
    )
  })

  it('#1086: omits giteaBranch (does not clear it) when commitTaskWithPR reports no branchName', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
    h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })

    await resolveTask('owner::slug', TASK, 'slug')
    const lastCall = h.updateTask.mock.calls.at(-1)!
    // `updateTask`'s own patch contract (task-store.ts) only writes a field
    // when it's !== undefined, so `giteaBranch: undefined` here is the
    // "leave it alone" signal, not a value that clears a previously-set
    // branch — functionally equivalent to the key being absent.
    expect((lastCall[2] as Record<string, unknown>).giteaBranch).toBeUndefined()
  })

  describe('#905 — open a real Gitea issue before implementation begins', () => {
    function setupSuccess() {
      h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
      h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
      h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
      h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
      h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })
    }

    it('opens a real Gitea issue BEFORE calling implementTask', async () => {
      setupSuccess()
      const callOrder: string[] = []
      h.createIssue.mockImplementation(async () => {
        callOrder.push('createIssue')
        return { ok: true, issueNumber: 101, url: 'https://git.ainative.studio/ws-1/slug/issues/101' }
      })
      h.implementTask.mockImplementation(async () => {
        callOrder.push('implementTask')
        return { ok: true, files: { 'b.ts': 'new' } }
      })

      await resolveTask('owner::slug', TASK, 'slug')
      expect(callOrder).toEqual(['createIssue', 'implementTask'])
      expect(h.createIssue).toHaveBeenCalledWith('ws-1', 'slug', TASK.title, expect.any(String))
    })

    it('persists the created issue number on the task via updateTask', async () => {
      setupSuccess()
      h.createIssue.mockResolvedValue({ ok: true, issueNumber: 777, url: 'https://git.ainative.studio/ws-1/slug/issues/777' })

      await resolveTask('owner::slug', TASK, 'slug')
      expect(h.updateTask).toHaveBeenCalledWith('owner::slug', 't_abc123', { giteaIssueNumber: 777, giteaIssueError: null })
    })

    it('degrades gracefully (logs, proceeds) when issue creation fails — never blocks the resolver, but persists the real reason (#2704)', async () => {
      setupSuccess()
      h.createIssue.mockResolvedValue({ ok: false, reason: 'gitea unreachable' })

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(result.ok).toBe(true)
      expect(result.stage).toBe('completed')
      expect(h.implementTask).toHaveBeenCalled()
      // No issue number to persist when creation failed.
      expect(h.updateTask).not.toHaveBeenCalledWith('owner::slug', 't_abc123', expect.objectContaining({ giteaIssueNumber: expect.anything() }))
      expect(h.updateTask).toHaveBeenCalledWith('owner::slug', 't_abc123', { giteaIssueError: 'gitea unreachable' })
    })

    it('degrades gracefully (never throws, proceeds) when createIssue itself rejects, and persists the error message (#2704)', async () => {
      setupSuccess()
      h.createIssue.mockRejectedValue(new Error('network down'))

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(result.ok).toBe(true)
      expect(result.stage).toBe('completed')
      expect(h.updateTask).toHaveBeenCalledWith('owner::slug', 't_abc123', { giteaIssueError: 'network down' })
    })

    it('never opens a duplicate issue for a task that already has one', async () => {
      setupSuccess()
      const taskWithIssue = { ...TASK, giteaIssueNumber: 55 }

      await resolveTask('owner::slug', taskWithIssue, 'slug')
      expect(h.createIssue).not.toHaveBeenCalled()
    })

    it('#907: passes the FRESHLY created issue number to commitTaskWithPR on a first-time resolution (not the stale null from the task snapshot)', async () => {
      setupSuccess()
      h.createIssue.mockResolvedValue({ ok: true, issueNumber: 321, url: 'https://git.ainative.studio/ws-1/slug/issues/321' })

      await resolveTask('owner::slug', TASK, 'slug')
      expect(h.commitTaskWithPR).toHaveBeenCalledWith(
        expect.objectContaining({ giteaIssueNumber: 321 }),
      )
    })

    it('#907: passes the EXISTING issue number to commitTaskWithPR when the task already had one (no re-create)', async () => {
      setupSuccess()
      const taskWithIssue = { ...TASK, giteaIssueNumber: 55 }

      await resolveTask('owner::slug', taskWithIssue, 'slug')
      expect(h.createIssue).not.toHaveBeenCalled()
      expect(h.commitTaskWithPR).toHaveBeenCalledWith(
        expect.objectContaining({ giteaIssueNumber: 55 }),
      )
    })

    it('#907: passes no issue number to commitTaskWithPR when issue creation fails (fallback, no malformed reference upstream)', async () => {
      setupSuccess()
      h.createIssue.mockResolvedValue({ ok: false, reason: 'gitea unreachable' })

      await resolveTask('owner::slug', TASK, 'slug')
      const call = h.commitTaskWithPR.mock.calls[0][0]
      expect(call.giteaIssueNumber == null).toBe(true)
    })

    it('still proceeds to implement when the company is git-provisioned but has no org set at all would already have failed earlier — sanity: createIssue uses the resolved gitOrg', async () => {
      h.resolveApp.mockResolvedValue({ gitOrg: 'ws-custom' })
      h.fetchRepoFiles.mockResolvedValue({})
      h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
      h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
      h.runCoverage.mockResolvedValue({ coveragePercent: 90, testable: true, passed: true })

      await resolveTask('owner::slug', TASK, 'slug')
      expect(h.createIssue).toHaveBeenCalledWith('ws-custom', 'slug', TASK.title, expect.any(String))
    })
  })

  describe('#468 — auto-merge + redeploy on completion', () => {
    function setupSuccess() {
      h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1', workspaceId: 'workspace-1' })
      h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
      h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
      h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
      h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })
    }

    it('merges the PR via mergeTaskPR(org, slug, prNumber) on a completed task', async () => {
      setupSuccess()
      h.mergeTaskPR.mockResolvedValue(true)
      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(h.mergeTaskPR).toHaveBeenCalledWith('ws-1', 'slug', 42)
      expect(result.merged).toBe(true)
    })

    it('never attempts to merge a FAILED task (below coverage floor)', async () => {
      h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
      h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
      h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
      h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/7', prNumber: 7 })
      h.runCoverage.mockResolvedValue({ coveragePercent: 55, testable: true, passed: true })

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(result.stage).toBe('failed')
      expect(h.mergeTaskPR).not.toHaveBeenCalled()
    })

    it('redeploys after a successful merge when Railway deploy is enabled', async () => {
      setupSuccess()
      h.mergeTaskPR.mockResolvedValue(true)
      h.companyDeployEnabled.mockReturnValue(true)
      h.deployCompanyFromGitea.mockResolvedValue({ ok: true, serviceName: 'company-slug', url: 'https://slug.up.railway.app' })

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(h.deployCompanyFromGitea).toHaveBeenCalledWith('workspace-1', 'slug', false)
      expect(h.setAppRailwayService).toHaveBeenCalledWith('slug', {
        railwayServiceId: 'company-slug',
        deployUrl: 'https://slug.up.railway.app',
      })
      expect(result.redeployed).toBe(true)
    })

    it('passes alreadyProvisioned=true (idempotent redeploy) when the company already has a railwayServiceId', async () => {
      h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1', workspaceId: 'workspace-1', railwayServiceId: 'company-slug' })
      h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
      h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
      h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
      h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })
      h.mergeTaskPR.mockResolvedValue(true)
      h.companyDeployEnabled.mockReturnValue(true)
      h.deployCompanyFromGitea.mockResolvedValue({ ok: true, serviceName: 'company-slug' })

      await resolveTask('owner::slug', TASK, 'slug')
      expect(h.deployCompanyFromGitea).toHaveBeenCalledWith('workspace-1', 'slug', true)
    })

    it('falls back to BUILDER_WORKSPACE_ID when the company has no persisted workspaceId', async () => {
      h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
      h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
      h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
      h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
      h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })
      h.mergeTaskPR.mockResolvedValue(true)
      h.companyDeployEnabled.mockReturnValue(true)
      h.deployCompanyFromGitea.mockResolvedValue({ ok: true, serviceName: 'company-slug' })

      await resolveTask('owner::slug', TASK, 'slug')
      expect(h.deployCompanyFromGitea).toHaveBeenCalledWith('builder-ws-default', 'slug', false)
    })

    it('does NOT redeploy when Railway deploy is disabled, even after a successful merge (cost-safe)', async () => {
      setupSuccess()
      h.mergeTaskPR.mockResolvedValue(true)
      h.companyDeployEnabled.mockReturnValue(false)

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(h.deployCompanyFromGitea).not.toHaveBeenCalled()
      expect(result.redeployed).toBe(false)
    })

    it('does NOT redeploy when the merge itself fails (conflicts, checks pending)', async () => {
      setupSuccess()
      h.mergeTaskPR.mockResolvedValue(false)
      h.companyDeployEnabled.mockReturnValue(true)

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(h.deployCompanyFromGitea).not.toHaveBeenCalled()
      expect(result.merged).toBe(false)
      expect(result.redeployed).toBe(false)
    })

    it('stays completed (never downgraded) when mergeTaskPR rejects', async () => {
      setupSuccess()
      h.mergeTaskPR.mockRejectedValue(new Error('gitea unreachable'))

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(result.ok).toBe(true)
      expect(result.stage).toBe('completed')
      expect(result.merged).toBe(false)
    })

    it('stays completed (never downgraded) when deployCompanyFromGitea throws after a successful merge', async () => {
      setupSuccess()
      h.mergeTaskPR.mockResolvedValue(true)
      h.companyDeployEnabled.mockReturnValue(true)
      h.deployCompanyFromGitea.mockRejectedValue(new Error('railway CLI unavailable'))

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(result.ok).toBe(true)
      expect(result.stage).toBe('completed')
      expect(result.merged).toBe(true)
      expect(result.redeployed).toBe(false)
    })

    it('records the merge outcome honestly in the task output', async () => {
      setupSuccess()
      h.mergeTaskPR.mockResolvedValue(true)
      h.companyDeployEnabled.mockReturnValue(true)
      h.deployCompanyFromGitea.mockResolvedValue({ ok: true, serviceName: 'company-slug' })

      await resolveTask('owner::slug', TASK, 'slug')
      expect(h.updateTask).toHaveBeenLastCalledWith(
        'owner::slug', 't_abc123',
        { stage: 'completed', output: expect.stringContaining('Merged to main and redeployed.') },
      )
    })

    it('records an honest "left open" note in the output when auto-merge fails', async () => {
      setupSuccess()
      h.mergeTaskPR.mockResolvedValue(false)

      await resolveTask('owner::slug', TASK, 'slug')
      expect(h.updateTask).toHaveBeenLastCalledWith(
        'owner::slug', 't_abc123',
        { stage: 'completed', output: expect.stringContaining('could not auto-merge') },
      )
    })
  })

  it('fails when the real coverage number is below the floor — even though the commit succeeded', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/7' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 55, testable: true, passed: true })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(false)
    expect(result.stage).toBe('failed')
    expect(result.reason).toMatch(/55%/)
  })

  it('runs coverage against the MERGED full tree (existing + changed), not just the diff', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'unchanged.ts': 'stays the same', 'changed.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'changed.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 90, testable: true, passed: true })

    await resolveTask('owner::slug', TASK, 'slug')
    const coverageArg = h.runCoverage.mock.calls[0][0]
    expect(coverageArg['unchanged.ts']).toBe('stays the same')
    expect(coverageArg['changed.ts']).toBe('new') // the CHANGED version, not the old one
  })

  /**
   * #2555 — neither coverage nor a raw build check reliably catches a JSX
   * tag rendered with no corresponding import: a transpile-only build never
   * type-checks, and a passing test suite that doesn't render the touched
   * component never exercises it. resolveTask() must re-run the same
   * completeness-gate detectors register-app's checkAppReady() already uses
   * at first generation, diffed against the PRE-edit tree.
   */
  describe('#2555 — edit-time completeness regression gate', () => {
    it('fails (never merges) a task whose edit introduces a NEW undeclared JSX component, even with passing coverage', async () => {
      h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
      h.fetchRepoFiles.mockResolvedValue({
        '/src/App.tsx': `export default function App(){ return <div>hi</div> }`,
        '/src/components/ui/card.tsx': `export function Card(){ return <div/> }`,
      })
      // The implementation adds a <Card/> usage with no import — exactly the
      // #2020/#2468/#2489/#2490/#2542/#2544 defect shape.
      h.implementTask.mockResolvedValue({
        ok: true,
        files: { '/src/App.tsx': `export default function App(){ return <div><Card/></div> }` },
      })
      h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/55', prNumber: 55 })
      // Coverage itself passes — proves the gate is independent of coverage.
      h.runCoverage.mockResolvedValue({ coveragePercent: 95, testable: true, passed: true })

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(result.ok).toBe(false)
      expect(result.stage).toBe('failed')
      expect(result.reason).toMatch(/Card/)
      expect(h.mergeTaskPR).not.toHaveBeenCalled()
    })

    it('does NOT fail when the undeclared component was ALREADY broken before this edit (legacy defect, tracked separately at #2261)', async () => {
      h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
      h.fetchRepoFiles.mockResolvedValue({
        '/src/App.tsx': `export default function App(){ return <div><Card/></div> }`,
        '/src/components/ui/card.tsx': `export function Card(){ return <div/> }`,
        '/src/components/Other.tsx': `export default function Other(){ return <p>old</p> }`,
      })
      // Unrelated edit to a different file — the pre-existing Card defect
      // in App.tsx must not block it.
      h.implementTask.mockResolvedValue({
        ok: true,
        files: { '/src/components/Other.tsx': `export default function Other(){ return <p>new</p> }` },
      })
      h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/56', prNumber: 56 })
      h.runCoverage.mockResolvedValue({ coveragePercent: 95, testable: true, passed: true })

      const result = await resolveTask('owner::slug', TASK, 'slug')
      expect(result.ok).toBe(true)
      expect(result.stage).toBe('completed')
    })
  })

  it('accepts a genuinely untestable app on implementation alone, but only once its build check passes (#1914)', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: null, testable: false, passed: false })
    h.runBuildCheck.mockResolvedValue({ passed: true })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(true)
    expect(result.stage).toBe('completed')
    expect(h.runBuildCheck).toHaveBeenCalled()
    // #1914 — this is exactly the case the nightly-loop aggregate must be
    // able to tell apart from a real coverage-verified completion.
    expect(result.testable).toBe(false)
  })

  it('#1914 — a no-test-suite app whose build check FAILS is reported failed, never auto-completed on faith', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: null, testable: false, passed: false })
    h.runBuildCheck.mockResolvedValue({ passed: false, reason: 'Build exited with code 1' })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.stage).toBe('failed')
    expect(result.reason).toContain('build check failed')
    expect(h.mergeTaskPR).not.toHaveBeenCalled()
  })

  it('#1914 — does not run the build check at all for a genuinely coverage-verified (testable) app', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 90, testable: true, passed: true })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.stage).toBe('completed')
    expect(h.runBuildCheck).not.toHaveBeenCalled()
  })

  it('#1914 — does not run the build check when coverage was refused for sandboxing reasons (that failure already fails the task on its own)', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: null, testable: false, passed: false, sandboxRefused: true })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.stage).toBe('failed')
    expect(h.runBuildCheck).not.toHaveBeenCalled()
  })

  // #1914 — the counterpart to the untestable case above: a real,
  // coverage-verified completion must report testable: true, so
  // runTaskResolutions() never miscounts it as a no-test-suite acceptance.
  it('reports testable: true on a genuinely coverage-verified completion', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(true)
    expect(result.stage).toBe('completed')
    expect(result.testable).toBe(true)
  })
})

// Decision Traces (builder#685) — connects #670's real BuildTask rows to a
// structured, queryable record of WHY the agent made each resolution
// decision, not just the final stage.
describe('resolveTask — Decision Trace (#685)', () => {
  it('starts a trace naming the task, scoped to the task scopeKey', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 90, testable: true, passed: true })

    await resolveTask('owner::slug', TASK, 'slug')
    expect(h.startDecisionTrace).toHaveBeenCalledWith(expect.stringContaining(TASK.title), 'owner::slug')
  })

  it('records a step for each real pipeline stage on a full success', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'existing.ts': 'x' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 90, testable: true, passed: true })

    await resolveTask('owner::slug', TASK, 'slug')
    const actions = h.addTraceStep.mock.calls.map((c: any[]) => c[2])
    expect(actions).toEqual(['open_issue', 'read_repo', 'implement', 'commit_pr', 'verify_coverage'])
  })

  it('completes the trace with success:true on a completed task', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 90, testable: true, passed: true })

    await resolveTask('owner::slug', TASK, 'slug')
    expect(h.completeDecisionTrace).toHaveBeenCalledWith('trace-1', expect.any(String), true)
  })

  it('completes the trace with success:false and the real reason on failure', async () => {
    h.resolveAppVerified.mockResolvedValue({ entry: null, verified: true })

    await resolveTask('owner::slug', TASK, 'slug')
    expect(h.completeDecisionTrace).toHaveBeenCalledWith('trace-1', expect.stringMatching(/no longer exists/i), false)
  })

  it('#1700: completes the trace with success:false on a DEFERRED (not-yet-provisioned) outcome too', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: undefined })

    await resolveTask('owner::slug', TASK, 'slug')
    expect(h.completeDecisionTrace).toHaveBeenCalledWith('trace-1', expect.stringMatching(/not git-provisioned yet/i), false)
  })

  it('never fails task resolution when startDecisionTrace itself fails (returns null)', async () => {
    h.startDecisionTrace.mockResolvedValue(null)
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({})
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'x' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/1' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 90, testable: true, passed: true })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(true)
    expect(result.stage).toBe('completed')
    // No trace id → every subsequent trace call is correctly skipped, not called with null.
    expect(h.addTraceStep).not.toHaveBeenCalled()
    expect(h.completeDecisionTrace).not.toHaveBeenCalled()
  })
})

// builder-ainative-studio#868 — resolveTask() must report each real stage
// outcome to core's deployment-health API (core#6925), which had 0 rows in
// production because this wiring never existed.
describe('resolveTask — deployment-health stage reporting (#868)', () => {
  it('reports each real stage ok on a full success', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
    h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })
    h.mergeTaskPR.mockResolvedValue(true)
    h.companyDeployEnabled.mockReturnValue(false)

    await resolveTask('owner::slug', TASK, 'slug')

    const stages = h.reportDeploymentHealthStage.mock.calls.map((c: any[]) => [c[2], c[3]])
    expect(stages).toEqual([
      ['implement', 'ok'],
      ['commit', 'ok'],
      ['coverage', 'ok'],
      ['merge', 'ok'],
      ['deploy', 'skipped'],
    ])
    // Every call is attributed to the "builder_company_task" entity type and
    // the real task id, not the scopeKey or slug.
    h.reportDeploymentHealthStage.mock.calls.forEach((c: any[]) => {
      expect(c[0]).toBe('builder_company_task')
      expect(c[1]).toBe('t_abc123')
    })
  })

  it('reports "implement" failed when the company is CONFIRMED gone (no such company)', async () => {
    h.resolveAppVerified.mockResolvedValue({ entry: null, verified: true })

    await resolveTask('owner::slug', TASK, 'slug')

    expect(h.reportDeploymentHealthStage).toHaveBeenCalledWith(
      'builder_company_task', 't_abc123', 'implement', 'failed', expect.stringMatching(/no longer exists/i),
    )
  })

  it('#1700: reports NO failed stage when the company merely is not git-provisioned YET (deferred, not failed)', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: undefined })

    await resolveTask('owner::slug', TASK, 'slug')

    // No implement/commit/coverage stage ran, so claiming one failed would be
    // fabricating a verdict — same honesty rule the #1483 unverified-read
    // path already follows.
    expect(h.reportDeploymentHealthStage).not.toHaveBeenCalled()
  })

  it('reports "commit" failed when the git commit fails', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'a.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: false, reason: 'commit_push_failed' })

    await resolveTask('owner::slug', TASK, 'slug')

    expect(h.reportDeploymentHealthStage).toHaveBeenCalledWith(
      'builder_company_task', 't_abc123', 'commit', 'failed', expect.stringContaining('commit_push_failed'),
    )
    // implement already reported ok (real); never reports coverage/merge/deploy
    // once commit itself failed.
    const stages = h.reportDeploymentHealthStage.mock.calls.map((c: any[]) => c[2])
    expect(stages).toEqual(['implement', 'commit'])
  })

  it('reports "coverage" failed when coverage is below the floor, without attempting merge/deploy', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/7', prNumber: 7 })
    h.runCoverage.mockResolvedValue({ coveragePercent: 55, testable: true, passed: true })

    await resolveTask('owner::slug', TASK, 'slug')

    const stages = h.reportDeploymentHealthStage.mock.calls.map((c: any[]) => [c[2], c[3]])
    expect(stages).toEqual([
      ['implement', 'ok'],
      ['commit', 'ok'],
      ['coverage', 'failed'],
    ])
    expect(h.mergeTaskPR).not.toHaveBeenCalled()
  })

  it('reports "merge" skipped (not failed) when auto-merge does not succeed', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
    h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })
    h.mergeTaskPR.mockResolvedValue(false)

    await resolveTask('owner::slug', TASK, 'slug')

    expect(h.reportDeploymentHealthStage).toHaveBeenCalledWith(
      'builder_company_task', 't_abc123', 'merge', 'skipped', expect.stringMatching(/could not auto-merge/i), expect.anything(),
    )
    // No deploy report at all when merge itself did not succeed.
    const stages = h.reportDeploymentHealthStage.mock.calls.map((c: any[]) => c[2])
    expect(stages).not.toContain('deploy')
  })

  it('reports "deploy" ok after a successful merge + redeploy', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1', workspaceId: 'workspace-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
    h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })
    h.mergeTaskPR.mockResolvedValue(true)
    h.companyDeployEnabled.mockReturnValue(true)
    h.deployCompanyFromGitea.mockResolvedValue({ ok: true, serviceName: 'company-slug', url: 'https://slug.up.railway.app' })

    await resolveTask('owner::slug', TASK, 'slug')

    expect(h.reportDeploymentHealthStage).toHaveBeenCalledWith('builder_company_task', 't_abc123', 'deploy', 'ok', undefined)
  })

  it('reports "deploy" failed (never downgrades the completed task) when deployCompanyFromGitea throws', async () => {
    h.resolveApp.mockResolvedValue({ gitOrg: 'ws-1', workspaceId: 'workspace-1' })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/42', prNumber: 42 })
    h.runCoverage.mockResolvedValue({ coveragePercent: 91, testable: true, passed: true })
    h.mergeTaskPR.mockResolvedValue(true)
    h.companyDeployEnabled.mockReturnValue(true)
    h.deployCompanyFromGitea.mockRejectedValue(new Error('railway CLI unavailable'))

    const result = await resolveTask('owner::slug', TASK, 'slug')

    expect(result.stage).toBe('completed') // unaffected — deploy reporting is best-effort
    expect(h.reportDeploymentHealthStage).toHaveBeenCalledWith('builder_company_task', 't_abc123', 'deploy', 'failed', expect.any(String))
  })

})

/**
 * #1483 — an UNVERIFIED registry lookup must never be treated as a verdict.
 *
 * resolveApp() returned the same null/missing-gitOrg shape for "this company
 * genuinely has no Gitea org" and "the registry read itself failed," and both
 * fed the terminal fail() path. Nothing in this codebase ever re-picks a
 * `failed` task (lib/build/task-resolution-loop.ts's runTaskResolutions()
 * selects ONLY `stage === 'todo'`), so a transient ZeroDB hiccup permanently
 * burned real, legitimate work on an already-git-provisioned company — with a
 * flatly wrong reason. An inconclusive lookup now returns the task to `todo`
 * so the existing retry selection genuinely picks it up again.
 */
describe('resolveTask — unverified registry lookup is retried, never failed (#1483)', () => {
  const unverified = () => {
    h.resolveAppVerified.mockResolvedValue({ entry: null, verified: false })
  }

  it('does NOT mark the task failed when the registry read itself failed', async () => {
    unverified()
    const result = await resolveTask('owner::slug', TASK, 'slug')

    expect(result.ok).toBe(false)
    expect(result.stage).not.toBe('failed')
    // The whole point: no `failed` write ever reaches the durable row.
    const stagesWritten = h.updateTask.mock.calls.map((c: any[]) => c[2]?.stage)
    expect(stagesWritten).not.toContain('failed')
  })

  it('returns the task to `todo` so the nightly loop’s todo-only selection retries it', async () => {
    unverified()
    await resolveTask('owner::slug', TASK, 'slug')

    // `todo` is the ONLY stage runTaskResolutions() will pick up again —
    // leaving it `in_progress` would strand it until the 30-minute reaper
    // moved it to `failed` anyway.
    expect(h.updateTask).toHaveBeenLastCalledWith(
      'owner::slug', 't_abc123',
      { stage: 'todo', output: expect.any(String) },
    )
  })

  it('reports a distinguishable `deferred` stage, not `failed`', async () => {
    unverified()
    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.stage).toBe('deferred')
  })

  it('never blames the founder for being un-provisioned on a read it could not perform', async () => {
    unverified()
    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.reason).not.toMatch(/not git-provisioned/i)
    expect(result.reason).toMatch(/temporary|retried|could not confirm/i)
  })

  it('does not run the pipeline — no issue, no implement, no commit, no coverage', async () => {
    unverified()
    await resolveTask('owner::slug', TASK, 'slug')

    expect(h.createIssue).not.toHaveBeenCalled()
    expect(h.fetchRepoFiles).not.toHaveBeenCalled()
    expect(h.implementTask).not.toHaveBeenCalled()
    expect(h.commitTaskWithPR).not.toHaveBeenCalled()
    expect(h.runCoverage).not.toHaveBeenCalled()
  })

  it('records NO failed deployment-health stage — no real stage ran to fail', async () => {
    unverified()
    await resolveTask('owner::slug', TASK, 'slug')

    // A confirmed miss reports `implement: failed`; an inconclusive read must
    // not fabricate that verdict in the health timeline.
    expect(h.reportDeploymentHealthStage).not.toHaveBeenCalled()
  })

  it('closes the decision trace as unsuccessful, without claiming a failure reason it never established', async () => {
    unverified()
    await resolveTask('owner::slug', TASK, 'slug')

    expect(h.completeDecisionTrace).toHaveBeenCalledWith('trace-1', expect.any(String), false)
  })

  it('treats a THROWN registry lookup as unverified too, not as a confirmed miss', async () => {
    h.resolveAppVerified.mockRejectedValue(new Error('ZeroDB unreachable'))
    const result = await resolveTask('owner::slug', TASK, 'slug')

    expect(result.stage).toBe('deferred')
    expect(h.updateTask).toHaveBeenLastCalledWith(
      'owner::slug', 't_abc123',
      { stage: 'todo', output: expect.any(String) },
    )
  })

  it('still proceeds normally on a verified lookup with a real gitOrg (no regression)', async () => {
    h.resolveAppVerified.mockResolvedValue({ entry: { gitOrg: 'ws-1' }, verified: true })
    h.fetchRepoFiles.mockResolvedValue({ 'a.ts': 'old' })
    h.implementTask.mockResolvedValue({ ok: true, files: { 'b.ts': 'new' } })
    h.commitTaskWithPR.mockResolvedValue({ ok: true, prUrl: 'https://git.ainative.studio/pr/9' })
    h.runCoverage.mockResolvedValue({ coveragePercent: 92, testable: true, passed: true })

    const result = await resolveTask('owner::slug', TASK, 'slug')
    expect(result.ok).toBe(true)
    expect(result.stage).toBe('completed')
  })
})

describe('openIssueForNewTask (#1928)', () => {
  const freshTask: BuildTask = { ...TASK, id: 't_fresh', giteaIssueNumber: null }

  it('opens a real Gitea issue and persists it on the task', async () => {
    h.createIssue.mockResolvedValue({ ok: true, issueNumber: 202, url: 'https://git.ainative.studio/ws-1/slug/issues/202' })
    const result = await openIssueForNewTask('owner::slug', 'ws-1', 'slug', freshTask)

    expect(h.createIssue).toHaveBeenCalledWith('ws-1', 'slug', freshTask.title, expect.any(String))
    expect(h.updateTask).toHaveBeenCalledWith('owner::slug', 't_fresh', { giteaIssueNumber: 202, giteaIssueError: null })
    expect(result.giteaIssueNumber).toBe(202)
    expect(result.giteaIssueError).toBeNull()
  })

  it('never calls createIssue when the company has no gitOrg yet (not git-provisioned)', async () => {
    const result = await openIssueForNewTask('owner::slug', null, 'slug', freshTask)
    expect(h.createIssue).not.toHaveBeenCalled()
    expect(result).toBe(freshTask)
  })

  it('#2234: leaves a console.warn trace when gitOrg is missing, instead of a silent no-op', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await openIssueForNewTask('owner::slug', null, 'slug', freshTask)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no gitOrg for "slug"'))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('#2704: persists giteaIssueError: "no-git-org" on the task when gitOrg is missing', async () => {
    await openIssueForNewTask('owner::slug', null, 'slug', freshTask)
    expect(h.updateTask).toHaveBeenCalledWith('owner::slug', 't_fresh', { giteaIssueError: 'no-git-org' })
  })

  it('#2704: does not re-write giteaIssueError when it is already "no-git-org" (avoids redundant writes every nightly pass)', async () => {
    const alreadyFlagged: BuildTask = { ...freshTask, id: 't_already_flagged', giteaIssueError: 'no-git-org' }
    await openIssueForNewTask('owner::slug', null, 'slug', alreadyFlagged)
    expect(h.updateTask).not.toHaveBeenCalled()
  })

  it('never opens a duplicate issue for a task that already has one', async () => {
    const taskWithIssue: BuildTask = { ...TASK, id: 't_has_one', giteaIssueNumber: 55 }
    const result = await openIssueForNewTask('owner::slug', 'ws-1', 'slug', taskWithIssue)
    expect(h.createIssue).not.toHaveBeenCalled()
    expect(result).toBe(taskWithIssue)
  })

  it('degrades gracefully (never throws) when createIssue fails, and persists the real reason (#2704)', async () => {
    h.createIssue.mockResolvedValue({ ok: false, reason: 'gitea unreachable' })
    const result = await openIssueForNewTask('owner::slug', 'ws-1', 'slug', freshTask)
    expect(h.updateTask).toHaveBeenCalledWith('owner::slug', 't_fresh', { giteaIssueError: 'gitea unreachable' })
    expect(result).toBe(freshTask)
  })

  it('degrades gracefully (never throws) when createIssue itself throws, and persists the error message (#2704)', async () => {
    h.createIssue.mockRejectedValue(new Error('network blip'))
    const result = await openIssueForNewTask('owner::slug', 'ws-1', 'slug', freshTask)
    expect(h.updateTask).toHaveBeenCalledWith('owner::slug', 't_fresh', { giteaIssueError: 'network blip' })
    expect(result).toBe(freshTask)
  })
})
