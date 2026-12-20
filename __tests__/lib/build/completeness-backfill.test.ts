import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * #1990 — one-shot backlog backfill for completeness-gate gaps already live
 * in production.
 *
 * THE BUG: `findMissingLocalImports()`/`findUndeclaredJsxComponents()` only
 * ever run against a generation at the moment `checkAppReady()` gates it
 * before persistence. Nothing re-checks a company's CURRENT durable code
 * outside that moment, so a truncated multi-file payload that predates the
 * gate (or a given call path gaining it) sits live and untracked
 * indefinitely. Confirmed live for "Agentive" (#1990): 3 of 5 dashboard
 * panels import components that were never emitted anywhere in the payload.
 *
 * The invariants these tests protect (same shape as obedience-backfill.test.ts):
 *  - A company with no completeness gap is left alone (no task filed).
 *  - A company with a real gap (missing import OR undeclared JSX) gets a
 *    task filed with a title/detail shape the existing Gitea resolver
 *    pipeline recognizes identically to any other createTask() call.
 *  - A company that already has a non-terminal task for the same gap is
 *    never double-filed (idempotent re-run).
 *  - A company with no chatId, or whose durable code can't be loaded, is
 *    reported honestly rather than crashing or being silently skipped as
 *    "clean".
 *  - A failed registry read is never reported as "every company is clean".
 *  - Dry run is the default: an accidental call files no tasks.
 *  - A soft-deleted company is never re-checked or re-filed against.
 *  - The durable multi-file map, when present, is the authority — not the
 *    single-file fallback blob.
 */

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

interface FakeApp {
  slug: string
  chatId?: string
  ownerEmail?: string
  idea?: string
  lifecycleStatus?: string
  gitOrg?: string
}

interface FakeGeneration {
  prompt?: string
  generatedCode?: string
  files?: Record<string, string> | null
}

const CLEAN_CODE = `
export default function App() {
  return (
    <main aria-label="App">
      <h1>Hello</h1>
    </main>
  )
}
`

/** Imports Analytics but never defines it anywhere — the #333/beacon repro shape. */
const MISSING_IMPORT_CODE = `
import Analytics from './components/Analytics'
export default function App() {
  return (
    <main aria-label="App">
      <Analytics />
    </main>
  )
}
`

/**
 * #2151 repro shape (company "driftly"): parses fine, imports/JSX all
 * resolve — the three structural detectors above see nothing wrong — but
 * references a variable (`id`) that is never declared anywhere, which is
 * exactly the public "This build needs another pass" page's own trigger
 * (validateJavaScriptCode()'s findUndefinedReferences check).
 */
const RENDER_BREAKING_CODE = `
export default function App() {
  return (
    <main aria-label="App">
      <h1>{id}</h1>
    </main>
  )
}
`

/**
 * #2230 repro shape (overnight render/dashboard-integrity loop, real company
 * "a-field-service-management-platform-that-automates-job", component
 * Schedule.tsx): calls useState/useEffect with NO import statement at all in
 * the file — throws `ReferenceError: useState is not defined` the instant
 * this component renders. findMissingLocalImports/findUndeclaredJsxComponents
 * both see this file as clean (no local/relative imports, no undeclared JSX
 * tag) — only findMissingReactHookImports catches it.
 */
const MISSING_HOOK_IMPORT_CODE = `
export default function Schedule() {
  const [selectedDay, setSelectedDay] = useState(2)
  useEffect(() => {
    setSelectedDay(1)
  }, [])
  return (
    <section aria-label="Schedule">
      <p>{selectedDay}</p>
    </section>
  )
}
`

async function load(opts: {
  apps: FakeApp[]
  registryOk?: boolean
  generations?: Record<string, FakeGeneration | null>
  existingTasksBySlug?: Record<string, { stage: string; title: string; giteaIssueNumber?: number | null }[]>
  createTaskFails?: boolean
}) {
  const listAllAppsWithStatus = vi.fn(async () => ({
    apps: opts.apps,
    ok: opts.registryOk !== false,
  }))
  const loadGeneration = vi.fn(async (chatId: string) => {
    const gens = opts.generations || {}
    if (!(chatId in gens)) return null
    const gen = gens[chatId]
    if (gen === null) throw new Error('durable read blew up')
    return gen
  })
  const createTask = vi.fn(async (_scopeKey: string, input: any) => {
    if (opts.createTaskFails) return null
    return { id: 't_fake', scopeKey: _scopeKey, stage: 'todo', source: 'cody', ...input }
  })
  const listTasksForCompany = vi.fn(async (slug: string) => {
    return (opts.existingTasksBySlug || {})[slug] || []
  })
  const chatScopeKey = (ownerKey: string, companySlug: string) => `${ownerKey}::${companySlug}`
  const openIssueForNewTask = vi.fn(async (_scopeKey: string, _gitOrg: unknown, _slug: string, task: unknown) => task)

  vi.doMock('@/lib/build/app-registry', () => ({ listAllAppsWithStatus }))
  vi.doMock('@/lib/zerodb-store', () => ({ loadGeneration }))
  vi.doMock('@/lib/build/task-store', () => ({ createTask, listTasksForCompany }))
  vi.doMock('@/lib/build/task-resolver', () => ({ openIssueForNewTask }))
  vi.doMock('@/lib/build/chat-store', () => ({ chatScopeKey }))

  const mod = await import('@/lib/build/completeness-backfill')
  return { ...mod, listAllAppsWithStatus, loadGeneration, createTask, listTasksForCompany, openIssueForNewTask }
}

describe('runCompletenessBackfillSweep — leaving clean companies alone', () => {
  it('does not file a task for a company with no completeness gap', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'shingle', chatId: 'chat-shingle' }],
      generations: { 'chat-shingle': { generatedCode: CLEAN_CODE } },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(1)
    expect(r.gapsFound).toBe(0)
    expect(r.tasksFiled).toBe(0)
    expect(r.results[0]).toMatchObject({ slug: 'shingle', disposition: 'clean' })
    expect(createTask).not.toHaveBeenCalled()
  })

  it('skips a company with no chatId on record', async () => {
    const { runCompletenessBackfillSweep, loadGeneration } = await load({
      apps: [{ slug: 'no-chat-id' }],
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(0)
    expect(r.results[0]).toMatchObject({ slug: 'no-chat-id', disposition: 'no_chat_id' })
    expect(loadGeneration).not.toHaveBeenCalled()
  })

  it('skips a soft-deleted company — never re-checked, never re-filed against', async () => {
    const { runCompletenessBackfillSweep, loadGeneration } = await load({
      apps: [{ slug: 'gone', chatId: 'chat-gone', lifecycleStatus: 'deleted' }],
      generations: { 'chat-gone': { generatedCode: MISSING_IMPORT_CODE } },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(0)
    expect(loadGeneration).not.toHaveBeenCalled()
  })

  it('reports a company whose durable code could not be loaded, rather than treating it as clean', async () => {
    const { runCompletenessBackfillSweep } = await load({
      apps: [{ slug: 'no-durable-copy', chatId: 'chat-missing' }],
      generations: {},
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(0)
    expect(r.results[0]).toMatchObject({ slug: 'no-durable-copy', disposition: 'no_code' })
  })
})

describe('runCompletenessBackfillSweep — filing a task for a real gap', () => {
  it('dry run reports would_file_task and files nothing', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: true })

    expect(r.dryRun).toBe(true)
    expect(r.gapsFound).toBe(1)
    expect(r.tasksFiled).toBe(0)
    expect(r.results[0].disposition).toBe('would_file_task')
    expect(r.results[0].missingImports).toEqual(
      expect.arrayContaining([expect.stringContaining('./components/Analytics')]),
    )
    expect(createTask).not.toHaveBeenCalled()
  })

  it('real run files a task with the standard backlog-task title/detail shape', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive', ownerEmail: 'founder@example.com' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.tasksFiled).toBe(1)
    expect(r.results[0].disposition).toBe('filed_task')
    expect(createTask).toHaveBeenCalledWith(
      'founder@example.com::agentive',
      expect.objectContaining({
        title: expect.stringContaining('Fix generation completeness gap:'),
        stage: 'todo',
        source: 'cody',
      }),
    )
  })

  it('#2032 (#1973-class gap): opens the filed task\'s real Gitea issue immediately rather than leaving it for a future tier-capped nightly pass', async () => {
    const { runCompletenessBackfillSweep, createTask, openIssueForNewTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive', ownerEmail: 'founder@example.com', gitOrg: 'agentive-org' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
    })

    await runCompletenessBackfillSweep({ dryRun: false })

    expect(createTask).toHaveBeenCalled()
    const filedTask = await createTask.mock.results[0].value
    expect(openIssueForNewTask).toHaveBeenCalledWith('founder@example.com::agentive', 'agentive-org', 'agentive', filedTask)
  })

  it('#2032: a dry run never opens a Gitea issue (nothing was filed to open one for)', async () => {
    const { runCompletenessBackfillSweep, openIssueForNewTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive', ownerEmail: 'founder@example.com', gitOrg: 'agentive-org' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
    })

    await runCompletenessBackfillSweep({ dryRun: true })

    expect(openIssueForNewTask).not.toHaveBeenCalled()
  })

  it('falls back to guest:anon scope when the company has no ownerEmail', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'wrench', chatId: 'chat-wrench' }],
      generations: { 'chat-wrench': { generatedCode: MISSING_IMPORT_CODE } },
    })

    await runCompletenessBackfillSweep({ dryRun: false })

    expect(createTask).toHaveBeenCalledWith('guest:anon::wrench', expect.anything())
  })

  it('reads the multi-file durable map when present instead of the single-file blob', async () => {
    const { runCompletenessBackfillSweep } = await load({
      apps: [{ slug: 'multi', chatId: 'chat-multi' }],
      generations: {
        'chat-multi': {
          generatedCode: CLEAN_CODE,
          files: { '/src/App.tsx': MISSING_IMPORT_CODE },
        },
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: true })

    // Single-file blob is clean; the real gap only exists in the files map —
    // the sweep must have scanned the map, not the fallback blob.
    expect(r.gapsFound).toBe(1)
    expect(r.results[0].disposition).toBe('would_file_task')
  })

  it('flags an undeclared JSX component (the inverse gap) when a files map is present', async () => {
    const UNDECLARED_APP = `
      export default function App() {
        return <main><Card /></main>
      }
    `
    const { runCompletenessBackfillSweep } = await load({
      apps: [{ slug: 'undeclared-co', chatId: 'chat-undeclared' }],
      generations: {
        'chat-undeclared': {
          generatedCode: UNDECLARED_APP,
          files: { '/src/App.tsx': UNDECLARED_APP },
        },
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: true })

    expect(r.gapsFound).toBe(1)
    expect(r.results[0].undeclaredJsx).toEqual(expect.arrayContaining(['Card']))
  })

  it('flags a truncated component file (#2013 — cut off before any export) via the files map', async () => {
    const TRUNCATED_CONTACT_FORM = `
import React, { useState } from 'react';

const ContactFormSection = () => {
  const [submitted, setSubmitted] = useState(false);
  const handleSubmit = async (e) => {
    e.preventDefault();
}
}
`
    const { runCompletenessBackfillSweep } = await load({
      apps: [{ slug: 'luminary', chatId: 'chat-luminary' }],
      generations: {
        'chat-luminary': {
          generatedCode: CLEAN_CODE,
          files: {
            '/src/App.tsx': CLEAN_CODE,
            '/src/components/ContactFormSection.tsx': TRUNCATED_CONTACT_FORM,
          },
        },
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: true })

    expect(r.gapsFound).toBe(1)
    expect(r.results[0].truncatedFiles).toEqual(['/src/components/ContactFormSection.tsx'])
  })

  it('#2151: flags a render-breaking defect (driftly repro) none of the structural detectors above can see', async () => {
    const { runCompletenessBackfillSweep } = await load({
      apps: [{ slug: 'driftly', chatId: 'chat-driftly' }],
      generations: { 'chat-driftly': { generatedCode: RENDER_BREAKING_CODE } },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: true })

    expect(r.gapsFound).toBe(1)
    expect(r.results[0]).toMatchObject({ slug: 'driftly', disposition: 'would_file_task' })
    expect(r.results[0].missingImports).toEqual([])
    expect(r.results[0].undeclaredJsx).toEqual([])
    expect(r.results[0].renderError).toContain("undefined variable 'id'")
  })

  it('#2151: real run files a render-breaking-defect task, distinct from a structural completeness gap', async () => {
    const { runCompletenessBackfillSweep, createTask, openIssueForNewTask } = await load({
      apps: [{ slug: 'driftly', chatId: 'chat-driftly', ownerEmail: 'founder@example.com', gitOrg: 'driftly-org' }],
      generations: { 'chat-driftly': { generatedCode: RENDER_BREAKING_CODE } },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.tasksFiled).toBe(1)
    expect(r.results[0].disposition).toBe('filed_task')
    expect(createTask).toHaveBeenCalledWith(
      'founder@example.com::driftly',
      expect.objectContaining({
        title: expect.stringContaining('Fix generation render-breaking defect:'),
        detail: expect.stringContaining('This build needs another pass'),
        stage: 'todo',
        source: 'cody',
      }),
    )
    expect(openIssueForNewTask).toHaveBeenCalled()
  })

  it('#2151: a company already clean under the structural checks, but with a real render-breaking defect, is not reported "clean"', async () => {
    const { runCompletenessBackfillSweep } = await load({
      apps: [{ slug: 'driftly', chatId: 'chat-driftly' }],
      generations: {
        'chat-driftly': {
          generatedCode: RENDER_BREAKING_CODE,
          files: { '/src/App.tsx': RENDER_BREAKING_CODE },
        },
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: true })

    expect(r.results[0].disposition).not.toBe('clean')
  })

  it('#2230: flags a React hook called with zero import of it in that file — the gate was only wired into ready-gate.ts, never this retroactive sweep (overnight render/dashboard-integrity loop repro, "Schedule.tsx" shape)', async () => {
    const { runCompletenessBackfillSweep } = await load({
      apps: [{ slug: 'fsm-co', chatId: 'chat-fsm-co' }],
      generations: {
        'chat-fsm-co': {
          generatedCode: CLEAN_CODE,
          files: { '/src/App.tsx': CLEAN_CODE, '/src/components/Schedule.tsx': MISSING_HOOK_IMPORT_CODE },
        },
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: true })

    expect(r.gapsFound).toBe(1)
    expect(r.results[0]).toMatchObject({ slug: 'fsm-co', disposition: 'would_file_task' })
    expect(r.results[0].missingHookImports).toEqual(
      expect.arrayContaining(['useState', 'useEffect']),
    )
  })

  it('#2230: real run files a plain completeness-gap task (not a render-breaking-defect one) for a missing hook import', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'fsm-co', chatId: 'chat-fsm-co', ownerEmail: 'founder@example.com' }],
      generations: {
        'chat-fsm-co': {
          generatedCode: CLEAN_CODE,
          files: { '/src/App.tsx': CLEAN_CODE, '/src/components/Schedule.tsx': MISSING_HOOK_IMPORT_CODE },
        },
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.tasksFiled).toBe(1)
    expect(r.results[0].disposition).toBe('filed_task')
    expect(createTask).toHaveBeenCalledWith(
      'founder@example.com::fsm-co',
      expect.objectContaining({
        title: expect.stringContaining('Fix generation completeness gap:'),
        detail: expect.stringContaining('React hook called with zero import of it in that file'),
        stage: 'todo',
        source: 'cody',
      }),
    )
  })
})

describe('runCompletenessBackfillSweep — idempotency and failure handling', () => {
  it('does not file a second task when a non-terminal task for the same gap already exists', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
      existingTasksBySlug: {
        agentive: [
          {
            stage: 'todo',
            title: 'Fix generation completeness gap: imported local module(s) never defined in the payload: ./components/Analytics',
          },
        ],
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.results[0]).toMatchObject({ slug: 'agentive', disposition: 'already_tracked' })
    expect(r.tasksFiled).toBe(0)
    expect(createTask).not.toHaveBeenCalled()
  })

  it('DOES re-file when the only existing task for the same gap is terminal (completed)', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
      existingTasksBySlug: {
        agentive: [
          {
            stage: 'completed',
            title: 'Fix generation completeness gap: imported local module(s) never defined in the payload: ./components/Analytics',
          },
        ],
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.results[0].disposition).toBe('filed_task')
    expect(createTask).toHaveBeenCalled()
  })

  it('#2706 fix: does NOT re-file when the only existing task for the same gap is `failed` but already has a real Gitea issue', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
      existingTasksBySlug: {
        agentive: [
          {
            stage: 'failed',
            title: 'Fix generation completeness gap: imported local module(s) never defined in the payload: ./components/Analytics',
            giteaIssueNumber: 42,
          },
        ],
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.results[0].disposition).toBe('already_tracked')
    expect(createTask).not.toHaveBeenCalled()
  })

  it('#2706 fix: DOES still re-file a `failed` task whose Gitea issue was never opened (giteaIssueNumber null)', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
      existingTasksBySlug: {
        agentive: [
          {
            stage: 'failed',
            title: 'Fix generation completeness gap: imported local module(s) never defined in the payload: ./components/Analytics',
            giteaIssueNumber: null,
          },
        ],
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.results[0].disposition).toBe('filed_task')
    expect(createTask).toHaveBeenCalled()
  })

  it('reports file_failed (never crashes) when createTask returns null', async () => {
    const { runCompletenessBackfillSweep } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
      createTaskFails: true,
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.failed).toBe(1)
    expect(r.results[0].disposition).toBe('file_failed')
  })

  it('a failed registry read is reported as registryOk:false, never as zero gaps found', async () => {
    const { runCompletenessBackfillSweep } = await load({
      apps: [],
      registryOk: false,
    })

    const r = await runCompletenessBackfillSweep({ dryRun: false })

    expect(r.registryOk).toBe(false)
    expect(r.checked).toBe(0)
    expect(r.results).toEqual([])
  })

  it('dry run is the default when no options are passed', async () => {
    const { runCompletenessBackfillSweep, createTask } = await load({
      apps: [{ slug: 'agentive', chatId: 'chat-agentive' }],
      generations: { 'chat-agentive': { generatedCode: MISSING_IMPORT_CODE } },
    })

    const r = await runCompletenessBackfillSweep()

    expect(r.dryRun).toBe(true)
    expect(createTask).not.toHaveBeenCalled()
  })

  it('--only scopes the sweep to named companies', async () => {
    const { runCompletenessBackfillSweep, loadGeneration } = await load({
      apps: [
        { slug: 'agentive', chatId: 'chat-agentive' },
        { slug: 'wrench', chatId: 'chat-wrench' },
      ],
      generations: {
        'chat-agentive': { generatedCode: MISSING_IMPORT_CODE },
        'chat-wrench': { generatedCode: MISSING_IMPORT_CODE },
      },
    })

    const r = await runCompletenessBackfillSweep({ dryRun: true, onlySlugs: ['wrench'] })

    expect(r.checked).toBe(1)
    expect(r.results.map((x) => x.slug)).toEqual(['wrench'])
    expect(loadGeneration).toHaveBeenCalledTimes(1)
  })
})

/**
 * Overnight render/dashboard-integrity loop finding (mirrors #2126's
 * `runShowcaseObedienceBackfillSweep` tests in obedience-backfill.test.ts
 * exactly): `/showcase` lists real, publicly-linkable `/build/{slug}` pages
 * for anonymous, never-registered generations (synthesizing a display slug
 * from the title + chatId), but `runCompletenessBackfillSweep` above only
 * ever iterates the app REGISTRY — so a real #2013/#2119-class truncated-
 * file bug on one of these pages has no remediation path, ever, no matter
 * how many times the registry sweep runs. Confirmed live:
 * `wallkind-z4nabG`'s `/src/components/LeadsPanel.tsx` and
 * `a-game-that-helps-students-get-cyber-security-PRBKNy`'s
 * `/src/components/PhishingSimulator.tsx` both trip the real
 * `findTruncatedFiles()` detector today, and neither is reachable by the
 * registry sweep.
 */
const SHOWCASE_PADDING = 'x'.repeat(2000) // isQualityApp() requires code.length >= 2000

async function loadShowcase(opts: {
  rows: Array<{ chat_id: string; generated_code: string; prompt?: string; title?: string; is_showcase?: boolean }>
  registryEntries?: Record<string, { entry: unknown; verified: boolean }>
  generations?: Record<string, FakeGeneration | null>
  existingTasksBySlug?: Record<string, { stage: string; title: string; giteaIssueNumber?: number | null }[]>
  createTaskFails?: boolean
}) {
  const listAllGenerations = vi.fn(async () => opts.rows)
  const resolveAppVerified = vi.fn(async (slug: string) => {
    const r = (opts.registryEntries || {})[slug]
    return r || { entry: null, verified: true }
  })
  const loadGeneration = vi.fn(async (chatId: string) => {
    const gens = opts.generations || {}
    if (!(chatId in gens)) return null
    const gen = gens[chatId]
    if (gen === null) throw new Error('durable read blew up')
    return gen
  })
  const createTask = vi.fn(async (_scopeKey: string, input: any) => {
    if (opts.createTaskFails) return null
    return { id: 't_fake', scopeKey: _scopeKey, stage: 'todo', source: 'cody', ...input }
  })
  const listTasksForCompany = vi.fn(async (slug: string) => (opts.existingTasksBySlug || {})[slug] || [])
  const chatScopeKey = (ownerKey: string, companySlug: string) => `${ownerKey}::${companySlug}`
  const openIssueForNewTask = vi.fn(async (_scopeKey: string, _gitOrg: unknown, _slug: string, task: unknown) => task)

  vi.doMock('@/lib/build/app-registry', () => ({ listAllAppsWithStatus: vi.fn(), resolveAppVerified }))
  vi.doMock('@/lib/zerodb-store', () => ({ loadGeneration, listAllGenerations }))
  vi.doMock('@/lib/build/task-store', () => ({ createTask, listTasksForCompany }))
  vi.doMock('@/lib/build/task-resolver', () => ({ openIssueForNewTask }))
  vi.doMock('@/lib/build/chat-store', () => ({ chatScopeKey }))

  const mod = await import('@/lib/build/completeness-backfill')
  return {
    ...mod,
    listAllGenerations,
    resolveAppVerified,
    loadGeneration,
    createTask,
    listTasksForCompany,
    openIssueForNewTask,
  }
}

describe('runShowcaseCompletenessBackfillSweep — unregistered showcase generations', () => {
  it('fails closed (registryOk: false) when the generation list read comes back empty', async () => {
    const { runShowcaseCompletenessBackfillSweep } = await loadShowcase({ rows: [] })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: false })

    expect(r.registryOk).toBe(false)
    expect(r.checked).toBe(0)
  })

  it('skips a row that is not showcase-eligible (is_showcase: false)', async () => {
    const { runShowcaseCompletenessBackfillSweep } = await loadShowcase({
      rows: [{ chat_id: 'chat-1', generated_code: SHOWCASE_PADDING + CLEAN_CODE, title: 'Quill', is_showcase: false }],
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(0)
    expect(r.results).toEqual([])
  })

  it('skips a row that fails isQualityApp (too short)', async () => {
    const { runShowcaseCompletenessBackfillSweep } = await loadShowcase({
      rows: [{ chat_id: 'chat-1', generated_code: 'too short', title: 'Quill', is_showcase: true }],
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(0)
  })

  it('skips an entry that already resolves to a real registry entry (the other sweep\'s job)', async () => {
    const { runShowcaseCompletenessBackfillSweep, createTask } = await loadShowcase({
      rows: [{ chat_id: 'chat-wrench', generated_code: SHOWCASE_PADDING + CLEAN_CODE, title: 'Wrench', is_showcase: true }],
      registryEntries: { 'wrench-chat-w': { entry: { slug: 'wrench' }, verified: true } },
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(0)
    expect(createTask).not.toHaveBeenCalled()
  })

  it('files a task under a guest:anon scope for a real truncated-file gap on an unregistered generation', async () => {
    const TRUNCATED = `
import React, { useState } from 'react'
export default function LeadsPanel() {
  const [deals, setDeals] = useState([])
}
`
    const { runShowcaseCompletenessBackfillSweep, createTask, resolveAppVerified } = await loadShowcase({
      rows: [
        {
          chat_id: 'chat-wallkind',
          generated_code: SHOWCASE_PADDING + CLEAN_CODE,
          prompt: 'wallkind',
          title: 'Wallkind',
          is_showcase: true,
        },
      ],
      generations: {
        'chat-wallkind': {
          generatedCode: SHOWCASE_PADDING + CLEAN_CODE,
          files: { '/src/App.tsx': CLEAN_CODE, '/src/components/LeadsPanel.tsx': TRUNCATED },
        },
      },
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: false })

    expect(r.checked).toBe(1)
    expect(r.gapsFound).toBe(1)
    expect(r.tasksFiled).toBe(1)
    expect(r.results[0].truncatedFiles).toEqual(['/src/components/LeadsPanel.tsx'])
    expect(resolveAppVerified).toHaveBeenCalledWith('wallkind-chat-w')
    expect(createTask).toHaveBeenCalledWith(
      'guest:anon::wallkind-chat-w',
      expect.objectContaining({ stage: 'todo', source: 'cody' }),
    )
  })

  it('#2230: files a task for a missing-hook-import gap on an unregistered showcase generation (same detector gap as the registered-app sweep)', async () => {
    const { runShowcaseCompletenessBackfillSweep, createTask } = await loadShowcase({
      rows: [
        {
          chat_id: 'chat-fsm-co',
          generated_code: SHOWCASE_PADDING + CLEAN_CODE,
          prompt: 'field service management',
          title: 'Fsm Co',
          is_showcase: true,
        },
      ],
      generations: {
        'chat-fsm-co': {
          generatedCode: SHOWCASE_PADDING + CLEAN_CODE,
          files: { '/src/App.tsx': CLEAN_CODE, '/src/components/Schedule.tsx': MISSING_HOOK_IMPORT_CODE },
        },
      },
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: false })

    expect(r.gapsFound).toBe(1)
    expect(r.tasksFiled).toBe(1)
    expect(r.results[0].missingHookImports).toEqual(
      expect.arrayContaining(['useState', 'useEffect']),
    )
    expect(createTask).toHaveBeenCalledWith(
      'guest:anon::fsm-co-chat-f',
      expect.objectContaining({
        detail: expect.stringContaining('React hook called with zero import of it in that file'),
        stage: 'todo',
        source: 'cody',
      }),
    )
  })

  it('dry run never files a task', async () => {
    const { runShowcaseCompletenessBackfillSweep, createTask } = await loadShowcase({
      rows: [{ chat_id: 'chat-wallkind', generated_code: SHOWCASE_PADDING + MISSING_IMPORT_CODE, title: 'Wallkind', is_showcase: true }],
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: true })

    expect(r.gapsFound).toBe(1)
    expect(r.tasksFiled).toBe(0)
    expect(createTask).not.toHaveBeenCalled()
  })

  it('--only scopes the showcase sweep to named synthesized slugs', async () => {
    const { runShowcaseCompletenessBackfillSweep, loadGeneration } = await loadShowcase({
      rows: [
        { chat_id: 'chat-quill', generated_code: SHOWCASE_PADDING + CLEAN_CODE, title: 'Quill', is_showcase: true },
        { chat_id: 'chat-ridge', generated_code: SHOWCASE_PADDING + CLEAN_CODE, title: 'Ridgeline', is_showcase: true },
      ],
      generations: {
        'chat-quill': { generatedCode: SHOWCASE_PADDING + CLEAN_CODE },
        'chat-ridge': { generatedCode: SHOWCASE_PADDING + CLEAN_CODE },
      },
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: true, onlySlugs: ['ridgeline-chat-r'] })

    expect(r.checked).toBe(1)
    expect(r.results.map((x) => x.slug)).toEqual(['ridgeline-chat-r'])
    expect(loadGeneration).toHaveBeenCalledTimes(1)
  })

  it('does not double-file when a non-terminal task for the same gap already exists', async () => {
    const { runShowcaseCompletenessBackfillSweep, createTask } = await loadShowcase({
      rows: [{ chat_id: 'chat-wallkind', generated_code: SHOWCASE_PADDING + MISSING_IMPORT_CODE, title: 'Wallkind', is_showcase: true }],
      existingTasksBySlug: {
        'wallkind-chat-w': [
          {
            stage: 'todo',
            title: 'Fix generation completeness gap: imported local module(s) never defined in the payload: ./components/Analytics',
          },
        ],
      },
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: false })

    expect(r.gapsFound).toBe(1)
    expect(r.results[0].disposition).toBe('already_tracked')
    expect(createTask).not.toHaveBeenCalled()
  })

  it('#2706 fix: does NOT double-file when the only existing task is `failed` but already has a real Gitea issue', async () => {
    const { runShowcaseCompletenessBackfillSweep, createTask } = await loadShowcase({
      rows: [{ chat_id: 'chat-wallkind', generated_code: SHOWCASE_PADDING + MISSING_IMPORT_CODE, title: 'Wallkind', is_showcase: true }],
      existingTasksBySlug: {
        'wallkind-chat-w': [
          {
            stage: 'failed',
            title: 'Fix generation completeness gap: imported local module(s) never defined in the payload: ./components/Analytics',
            giteaIssueNumber: 7,
          },
        ],
      },
    })

    const r = await runShowcaseCompletenessBackfillSweep({ dryRun: false })

    expect(r.gapsFound).toBe(1)
    expect(r.results[0].disposition).toBe('already_tracked')
    expect(createTask).not.toHaveBeenCalled()
  })
})
