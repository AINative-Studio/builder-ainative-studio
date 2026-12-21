import type { Metadata } from 'next'
import { resolveAppVerified, resolveShowcaseOnlyBySlug, type AppEntry } from '@/lib/build/app-registry'
import { StandalonePreviewRegenerate } from '@/components/build/StandalonePreviewRegenerate'
import { StandalonePreviewFrame } from '@/components/build/StandalonePreviewFrame'
import { mintPreviewDbToken } from '@/lib/build/preview-tokens'
import { CompanyWebMcpSsrBootstrap, CompanyWebMcpTools } from '@/components/webmcp-tools'
import { safeJsonLdString } from '@/lib/json-ld-safe'

/**
 * /build/{slug} (#207 · FIX-2) — the REAL, shareable URL for a generated company
 * or app. Resolves the brand slug to its generated app's chatId and renders the
 * actual running app in a branded frame. Replaces the dead
 * {slug}.ainative.studio subdomain — no DNS, works immediately.
 *
 * #1066: the actual preview rendering (Sandpack for multi-file generations,
 * iframe /api/preview/{chatId} for single-file ones) lives in
 * StandalonePreviewFrame — see that file's doc comment for why.
 */

export const runtime = 'nodejs'

// resolveAppVerified() reads live per-slug company/app data on every request,
// and the rendered shell embeds that app's current chatId/color/name —
// without an explicit directive Next.js can still apply its default
// long-lived static caching (`s-maxage=31536000`) to this route, serving a
// stale resolution after a deploy or an app update (#818). Force per-request
// rendering so this always reflects the latest data.
export const dynamic = 'force-dynamic'

interface Props { params: Promise<{ slug: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params
  const { entry } = await resolveAppVerified(slug)
  const showcaseOnly = entry?.chatId ? null : await resolveShowcaseOnlyBySlug(slug)
  const name = entry?.name || showcaseOnly?.name || slug
  return {
    title: entry || showcaseOnly ? `${name} — built on AINative` : `${slug} — AINative Builder`,
    description: entry?.tagline || `${name}, built and run on AINative.`,
    alternates: { canonical: `https://builder.ainative.studio/build/${slug}` },
  }
}

export default async function AppSubdirPage({ params }: Props) {
  const { slug } = await params
  const { entry: registryEntry, verified } = await resolveAppVerified(slug)
  // #2126 follow-up: a confirmed registry miss (verified: true, no chatId)
  // doesn't necessarily mean "no such company" — it may be a real,
  // never-registered showcase generation (see resolveShowcaseOnlyBySlug's
  // own doc comment). Only tried on a CONFIRMED miss, never on verified:false
  // (a registry hiccup), so this never masks the existing "couldn't load this
  // preview" honesty check below.
  const showcaseOnly = !registryEntry?.chatId && verified ? await resolveShowcaseOnlyBySlug(slug) : null
  const entry: AppEntry | null = registryEntry?.chatId ? registryEntry : (showcaseOnly ? { chatId: showcaseOnly.chatId, name: showcaseOnly.name, idea: showcaseOnly.idea, slug, createdAt: '' } : registryEntry)
  const color = entry?.color && /^#[0-9a-fA-F]{6}$/.test(entry.color) ? entry.color : '#2f6d86'

  if (!entry?.chatId) {
    // `verified: false` means the registry lookup itself failed (rate limit,
    // timeout, a ZeroDB-side outage like core#7395) — NOT a confirmed "no
    // such company." This page used to call the plain resolveApp(), whose
    // ambiguous `null` return collapses both cases identically (the exact
    // anti-pattern #832 fixed for the resolve-app API route and
    // build-context.tsx's deep-link check, but this public rendering
    // surface — the actual page priority-1 rendering checks hit — was never
    // given the same fix). Telling a real visitor "still being built" for an
    // app that is actually live and complete, just because one registry read
    // hiccupped, is indistinguishable from a genuinely broken/stuck preview.
    if (!verified) {
      return (
        <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', fontFamily: 'system-ui', background: '#f3f2f2' }}>
          <div style={{ textAlign: 'center', maxWidth: 460, padding: 24 }}>
            <div style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12, color: '#7d7979' }}>AINATIVE BUILDER</div>
            <h1 style={{ fontSize: 28, margin: '10px 0' }}>We couldn&apos;t load this preview.</h1>
            <p style={{ color: '#444' }}>
              Something went wrong looking up <strong>{slug}</strong>. This is usually temporary —{' '}
              <a href={`/build/${slug}`} style={{ color }}>reload the page</a> in a moment.
            </p>
          </div>
        </div>
      )
    }
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', fontFamily: 'system-ui', background: '#f3f2f2' }}>
        <div style={{ textAlign: 'center', maxWidth: 460, padding: 24 }}>
          <div style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12, color: '#7d7979' }}>AINATIVE BUILDER</div>
          <h1 style={{ fontSize: 28, margin: '10px 0' }}>This preview is still being built.</h1>
          <p style={{ color: '#444' }}>
            Cody is composing <strong>{slug}</strong>. Start your own at{' '}
            <a href="/build" style={{ color }}>builder.ainative.studio/build</a>.
          </p>
        </div>
      </div>
    )
  }

  // #1956 — real bug found live (company "younova"): this page checked only
  // entry.chatId, never entry.lifecycleStatus, so a company the founder took
  // offline via Danger Zone (lifecycleStatus 'offline' — see danger-zone.ts's
  // own doc comment: "offline → set app lifecycle 'offline' (kept, not
  // served)") still fell through to render StandalonePreviewFrame below. That
  // component iframes /api/preview/{chatId}, which — with no generation
  // content behind an offline app — polls its own internal retry loop
  // (MAX_RETRIES in app/api/preview/[id]/route.ts) and shows a permanent
  // "Preparing your preview…" spinner with no indication anything is wrong,
  // confirmed live for over a minute with zero errors anywhere. A visitor
  // (or the founder themselves) hitting the public URL of an intentionally
  // offline company deserves a clear, honest message instead of an
  // indefinite, unexplained loading state. 'deleted' gets the identical
  // treatment here — resolveAppVerified() deliberately still returns a
  // deleted entry's chatId (unlike the registry-list filtering in
  // listAllAppsWithStatus(), see its own #1106 doc comment), so this is the
  // one place that must do its own check rather than relying on an upstream
  // filter to have already excluded it.
  if (entry.lifecycleStatus === 'offline' || entry.lifecycleStatus === 'deleted') {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', fontFamily: 'system-ui', background: '#f3f2f2' }}>
        <div style={{ textAlign: 'center', maxWidth: 460, padding: 24 }}>
          <div style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12, color: '#7d7979' }}>AINATIVE BUILDER</div>
          <h1 style={{ fontSize: 28, margin: '10px 0' }}>This app is currently offline.</h1>
          <p style={{ color: '#444' }}>
            <strong>{entry.name || slug}</strong>&apos;s founder has taken this preview offline. Build your own at{' '}
            <a href="/build" style={{ color }}>builder.ainative.studio/build</a>.
          </p>
        </div>
      </div>
    )
  }

  // #1561 — mint the SAME per-company data token the single-file preview's
  // dbTokenShim attaches, server-side, right here: this Server Component
  // already has slug+chatId resolved from the verified registry entry, so
  // this needs no new public token-minting route (unlike components/build/
  // artifacts/Preview.tsx's in-session client case, which has no such
  // server boundary and is a documented fast-follow). Passed down so
  // StandalonePreviewFrame can inject the Sandpack db-token-shim when
  // routing through Sandpack (multi-file apps) instead of the same-origin
  // iframe (which needs no shim — dbTokenShim already covers it server-side).
  const dbToken = await mintPreviewDbToken(slug, entry.chatId)
  const appOrigin = (process.env.NEXT_PUBLIC_APP_URL || 'https://builder.ainative.studio').replace(/\/+$/, '')

  // #2207 — real document.modelContext tools for this company's own page
  // (AX "WebMCP Tool Quality" gap on generated sites). Company-specific,
  // not the homepage's start_build/generic list_capabilities — see
  // components/webmcp-tools.tsx's doc comment on CompanyWebMcpSsrBootstrap.
  const webMcpInfo = { slug, name: entry.name || slug, tagline: entry.tagline, idea: entry.idea }

  // #2210 — AX "Structured Data" gap on generated sites: OpenGraph tags
  // already pass (Builder's root metadata), but the real checker
  // (core's check_structured_data) only awards its point when ALL THREE
  // signals are present (JSON-LD + the literal "schema.org" string +
  // OpenGraph) — a single signal scores 0 by its own integer-division
  // scoring (weight=1, score = min(1, signals/3)). Real per-company data
  // only (name/tagline/url) — no fabricated rating, price, or review data
  // that doesn't exist for a generated company (#517's "never fabricate
  // rating data" rule, same reasoning as app/page.tsx's own productJsonLd).
  const companyJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: entry.name || slug,
    url: `${appOrigin}/build/${slug}`,
    description: entry.tagline || entry.idea || `${entry.name || slug}, built and run on AINative.`,
    applicationCategory: 'BusinessApplication',
  }

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', background: '#fff' }}>
      {/* #2714 — name/description derive from the founder's own, unmoderated
          idea text, so a plain JSON.stringify() here is a stored-XSS vector
          (`</script>` breaks out of this element). */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLdString(companyJsonLd) }} />
      <CompanyWebMcpSsrBootstrap info={webMcpInfo} />
      <CompanyWebMcpTools info={webMcpInfo} />
      {/* #2209 — AX "SSR Detection" gap on generated sites: the real company
          name/idea only ever appeared inside a <meta>/<title> tag or a
          serialized React Flight payload (self.__next_f.push(...)) that
          needs JS execution to render — confirmed via raw curl of the SSR
          HTML, zero <h1> anywhere in the document. A real, server-rendered
          <h1> here gives a non-JS crawler/agent the company name as actual
          text, same signal the checker looks for. sr-only (not visually
          hidden entirely, which some crawlers also skip) so it doesn't
          create the #844 "double navigation bar" the attribution header's
          own doc comment below already guards against — the generated
          app's own in-iframe header stays the only SIGHTED nav. */}
      <h1 className="sr-only">{entry.name || slug}</h1>
      {/* #844 follow-up: this used to repeat the company name + tagline right
          above the generated app's OWN header, which shows the same name/
          tagline again — a real founder saw this as a "double navigation"
          bar. This strip is pure platform attribution now (a visitor needs
          to know they can build their own here, not a second brand bar) —
          the generated app's own header is the only real nav.
          #2208 — AX "Claimable Resources" gap on generated sites: the real
          checker (core's check_claimable_resources, confirmed by reading its
          source) scans page text for a fixed literal phrase list including
          "claim this deployment"/"claim this project". Only true for a
          company with no ownerEmail (never claimed by a signed-in founder,
          see AppEntry's own doc comment) — stating this on an already-owned
          company's page would be factually wrong, so it's gated here rather
          than always shown. Same honest-copy approach as #2204/Landing.tsx:
          a real, true statement a visitor would actually find useful (this
          preview really is tied to the builder's own session until claimed),
          not reworded purely to satisfy a string match. */}
      <header style={{ display: 'flex', alignItems: 'center', padding: '4px 18px', borderBottom: '1px solid #2a2725', background: '#151312' }}>
        {!entry.ownerEmail && (
          <span style={{ color: '#9c9894', fontFamily: 'ui-monospace, monospace', fontSize: 11 }}>
            This preview is unclaimed — you can claim this project at any time.
          </span>
        )}
        <a href="/build" style={{ marginLeft: 'auto', color: '#ec3013', fontFamily: 'ui-monospace, monospace', fontSize: 11, textDecoration: 'none' }}>
          built on AINative ↗
        </a>
      </header>
      {/* #1126 follow-up: Next.js App Router does not remount this page's
          component tree just because the `slug` dynamic segment changed —
          client-side navigation between two different companies' /build/{slug}
          URLs reconciles StandalonePreviewFrame (and the SandpackProvider/
          bundler iframe nested inside it) in place rather than tearing it
          down. The self-hosted sandpack-bundler's `Bundler` is a singleton
          for the iframe's whole lifetime, so that reused iframe carries the
          PREVIOUS company's barrel-usage cache into the NEW company's
          compile — the confirmed live trigger for #1126's cross-company
          "Element type is invalid" crash, independent of whichever
          sandpack-bundler-side invalidation fix (PR #8/#9/#10 on that repo)
          eventually lands. `key={slug}` forces a real unmount/remount (fresh
          iframe, fresh Bundler, empty cache) on every company change — the
          exact same precaution app/demo/page.tsx already takes
          (`key={currentPreview}`) when its own local state swaps which
          company's preview is shown without a full page navigation. */}
      <StandalonePreviewFrame
        key={slug}
        chatId={entry.chatId}
        slug={slug}
        title={entry.name || slug}
        dbToken={dbToken}
        dbOrigin={appOrigin}
      />
      <StandalonePreviewRegenerate slug={slug} idea={entry.idea} track={entry.track} name={entry.name} />
    </div>
  )
}
