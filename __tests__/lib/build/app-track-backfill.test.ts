import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * #2232/#2287 — one-shot backfill repairing companies corrupted to
 * `track: 'app'` before #2150 merged, which `middleware.ts` then permanently
 * 307-redirects to `/login` on their public `/build/{slug}` URL. Confirmed
 * live for tidemark, aerosol, castlo, younova (#2287).
 *
 * The invariants these tests protect:
 *  - A company is only ever flipped when its OWN document history proves
 *    company-track generation happened (a COMPANY_VIEWS-exclusive doc type
 *    on record) — never on a guess.
 *  - A company with no such evidence is reported 'unverifiable' and left
 *    alone, never assumed to be correctly classified OR assumed broken.
 *  - A company already on `track: 'company'` is never touched.
 *  - A soft-deleted company is never checked or flipped.
 *  - A company with no `ownerEmail` (can't compute a documents scope key)
 *    is reported honestly rather than silently skipped as clean.
 *  - Dry run is the default: an accidental call writes nothing.
 *  - A failed registry read is never reported as "nothing to fix".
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
  ownerEmail?: string
  track?: string
  lifecycleStatus?: string
}

interface FakeDoc {
  type: string
}

async function load(opts: {
  apps: FakeApp[]
  registryOk?: boolean
  docsBySlug?: Record<string, FakeDoc[]>
  setAppTrackFails?: boolean
}) {
  const listAllAppsWithStatus = vi.fn(async () => ({
    apps: opts.apps,
    ok: opts.registryOk !== false,
  }))
  const setAppTrack = vi.fn(async (_slug: string, _track: string) => !opts.setAppTrackFails)
  const listDocuments = vi.fn(async (scopeKey: string) => {
    const slug = scopeKey.split('::')[1]
    return (opts.docsBySlug || {})[slug] || []
  })
  const chatScopeKey = (ownerKey: string, companySlug: string) => `${ownerKey}::${companySlug}`

  vi.doMock('@/lib/build/app-registry', () => ({ listAllAppsWithStatus, setAppTrack }))
  vi.doMock('@/lib/build/document-store', () => ({ listDocuments }))
  vi.doMock('@/lib/build/chat-store', () => ({ chatScopeKey }))

  const mod = await import('@/lib/build/app-track-backfill')
  return { ...mod, listAllAppsWithStatus, setAppTrack, listDocuments }
}

describe('runAppTrackBackfillSweep — evidence-gated, never guesses', () => {
  it('flags a track:app company with a landing document as misclassified (dry run)', async () => {
    const { runAppTrackBackfillSweep } = await load({
      apps: [{ slug: 'tidemark', ownerEmail: 'founder@example.com', track: 'app' }],
      docsBySlug: { tidemark: [{ type: 'landing' }, { type: 'prd' }] },
    })

    const r = await runAppTrackBackfillSweep({ apply: false })

    expect(r.checked).toBe(1)
    expect(r.misclassified).toBe(1)
    expect(r.flipped).toBe(0)
    expect(r.results[0]).toMatchObject({ slug: 'tidemark', disposition: 'would_flip_to_company' })
    expect(r.results[0].evidence).toEqual(['landing'])
  })

  it('writes the correction only with --apply', async () => {
    const { runAppTrackBackfillSweep, setAppTrack } = await load({
      apps: [{ slug: 'tidemark', ownerEmail: 'founder@example.com', track: 'app' }],
      docsBySlug: { tidemark: [{ type: 'thesis' }] },
    })

    const r = await runAppTrackBackfillSweep({ apply: true })

    expect(setAppTrack).toHaveBeenCalledWith('tidemark', 'company')
    expect(r.flipped).toBe(1)
    expect(r.results[0].disposition).toBe('flipped_to_company')
  })

  it('reports a company with no company-exclusive evidence as unverifiable, never flipped', async () => {
    const { runAppTrackBackfillSweep, setAppTrack } = await load({
      apps: [{ slug: 'real-internal-tool', ownerEmail: 'founder@example.com', track: 'app' }],
      docsBySlug: { 'real-internal-tool': [{ type: 'prd' }, { type: 'backlog' }] },
    })

    const r = await runAppTrackBackfillSweep({ apply: true })

    expect(r.misclassified).toBe(0)
    expect(r.results[0]).toMatchObject({ slug: 'real-internal-tool', disposition: 'unverifiable' })
    expect(setAppTrack).not.toHaveBeenCalled()
  })

  it('never checks a company already on track:company', async () => {
    const { runAppTrackBackfillSweep, listDocuments } = await load({
      apps: [{ slug: 'wrench', ownerEmail: 'founder@example.com', track: 'company' }],
    })

    const r = await runAppTrackBackfillSweep({ apply: true })

    expect(r.checked).toBe(0)
    expect(listDocuments).not.toHaveBeenCalled()
  })

  it('never checks or flips a soft-deleted company', async () => {
    const { runAppTrackBackfillSweep, listDocuments } = await load({
      apps: [{ slug: 'gone', ownerEmail: 'founder@example.com', track: 'app', lifecycleStatus: 'deleted' }],
      docsBySlug: { gone: [{ type: 'landing' }] },
    })

    const r = await runAppTrackBackfillSweep({ apply: true })

    expect(r.checked).toBe(0)
    expect(listDocuments).not.toHaveBeenCalled()
  })

  it('reports a company with no ownerEmail honestly instead of silently skipping it', async () => {
    const { runAppTrackBackfillSweep } = await load({
      apps: [{ slug: 'no-owner', track: 'app' }],
    })

    const r = await runAppTrackBackfillSweep({ apply: true })

    expect(r.checked).toBe(1)
    expect(r.results[0]).toMatchObject({ slug: 'no-owner', disposition: 'no_owner_email' })
  })

  it('reports a write failure rather than counting it as flipped', async () => {
    const { runAppTrackBackfillSweep } = await load({
      apps: [{ slug: 'tidemark', ownerEmail: 'founder@example.com', track: 'app' }],
      docsBySlug: { tidemark: [{ type: 'landing' }] },
      setAppTrackFails: true,
    })

    const r = await runAppTrackBackfillSweep({ apply: true })

    expect(r.flipped).toBe(0)
    expect(r.failed).toBe(1)
    expect(r.results[0].disposition).toBe('flip_failed')
  })

  it('a failed registry read is reported honestly, never as "nothing to fix"', async () => {
    const { runAppTrackBackfillSweep } = await load({
      apps: [],
      registryOk: false,
    })

    const r = await runAppTrackBackfillSweep({ apply: true })

    expect(r.ok).toBe(false)
    expect(r.registryOk).toBe(false)
    expect(r.checked).toBe(0)
  })

  it('--only scopes the sweep to the named slug(s)', async () => {
    const { runAppTrackBackfillSweep } = await load({
      apps: [
        { slug: 'tidemark', ownerEmail: 'a@example.com', track: 'app' },
        { slug: 'aerosol', ownerEmail: 'b@example.com', track: 'app' },
      ],
      docsBySlug: {
        tidemark: [{ type: 'landing' }],
        aerosol: [{ type: 'wedge' }],
      },
    })

    const r = await runAppTrackBackfillSweep({ apply: false, onlySlugs: ['tidemark'] })

    expect(r.checked).toBe(1)
    expect(r.results.map((x) => x.slug)).toEqual(['tidemark'])
  })
})

describe('companyTrackEvidence', () => {
  it('keeps only COMPANY_VIEWS-exclusive doc types', async () => {
    const { companyTrackEvidence } = await load({ apps: [] })
    expect(companyTrackEvidence(['prd', 'landing', 'backlog', 'thesis'] as any)).toEqual(['landing', 'thesis'])
    expect(companyTrackEvidence(['prd', 'backlog'] as any)).toEqual([])
  })
})
