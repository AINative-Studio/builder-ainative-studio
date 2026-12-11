/**
 * Comms digest content builders (#743) — pure, unit-testable content for the
 * two founder-facing cadence modes. No I/O here; the cron route
 * (app/api/cron/comms-digest) fetches the real data (daily report / Gitea
 * commits) and passes it in.
 *
 * HONESTY RULE (non-negotiable per the issue): when there's no real
 * underlying data, these builders say so plainly ("no updates to report") —
 * never fabricate generic status text or invented activity.
 */

import type { GiteaCommit } from '@/lib/git/gitea-client'
import { renderEmailShell, htmlToText } from '@/lib/build/email-shell'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://builder.ainative.studio'

/**
 * The real Live dashboard URL for a company (#857 — real customer feedback,
 * Greg Rose: "It would be great if the emails included a link to that
 * project so I could just click and go there"). Neither digest mode ever
 * linked back to the dashboard at all — a founder had to navigate to the
 * site manually and find their company again. Matches the exact
 * `?screen=live&company=` deep-link shape checkout/route.ts's Stripe
 * success_url already uses.
 */
function dashboardUrl(companyId: string): string {
  return `${APP_URL}/build?screen=live&company=${encodeURIComponent(companyId)}`
}

export interface AgileDigestInput {
  companyName: string
  /** Real slug — builds the "jump back in" link to this company's Live
   *  dashboard. Omit only when genuinely unavailable; the email still sends
   *  without a link rather than a broken one. */
  companyId?: string
  /** Today's real 'daily' report content (buildDailyReport's markdown), if one
   *  exists for this run. Null when the nightly loop hasn't produced one yet
   *  (or ran but wasn't durably recorded) — an honest gap, not fabricated. */
  dailyReportContent: string | null
  dailyReportCreatedAt: string | null
}

export interface AgileDigest {
  subject: string
  html: string
  text: string
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** Render markdown-ish plain text (the daily report body) as simple HTML paragraphs. */
function textToHtml(body: string): string {
  return body
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br/>')}</p>`)
    .join('\n')
}

/**
 * Build the 'agile' mode digest — the morning "yesterday / today / blockers"
 * standup, grounded in the real nightly-loop daily report when one exists.
 * When no real report is available for today, sends an honest "no updates to
 * report" email rather than inventing status.
 */
/**
 * core#11174: now wrapped in the shared Builder email shell (real header/
 * logo, sans-serif body, bounded 600px width + mobile breakpoint, branded
 * footer with the legal entity + postal address). Previously this had NO
 * font-family at all (bare `<p>` tags — browser-default serif) and no
 * surrounding chrome whatsoever. The real text/plain alternative is now
 * derived from the rendered HTML rather than hand-maintained in parallel,
 * so the two can't drift.
 */
export function buildAgileDigest(input: AgileDigestInput): AgileDigest {
  const company = input.companyName || 'your company'
  const subject = `${company} — this morning's standup from Cody`
  const url = input.companyId ? dashboardUrl(input.companyId) : null
  const linkHtml = url ? `<p><a href="${url}">Jump back in →</a></p>` : ''

  if (!input.dailyReportContent) {
    const bodyHtml = `<p>Good morning,</p><p>Cody has no updates to report for <strong>${escapeHtml(company)}</strong> this run — the nightly loop hasn't produced a report yet, or there was nothing new overnight.</p>${linkHtml}<p>— Cody</p>`
    const html = renderEmailShell({ title: subject, bodyHtml })
    return { subject, text: htmlToText(html), html }
  }

  const bodyHtml =
    `<p>Good morning,</p><p>Here's Cody's standup for <strong>${escapeHtml(company)}</strong>:</p>` +
    textToHtml(input.dailyReportContent) +
    linkHtml +
    `<p>— Cody</p>`
  const html = renderEmailShell({ title: subject, bodyHtml })

  return { subject, text: htmlToText(html), html }
}

export interface PairProgrammingDigestInput {
  companyName: string
  /** Real slug — builds the "jump back in" link to this company's Live
   *  dashboard, alongside (not instead of) the repo's own Full history link. */
  companyId?: string
  commits: GiteaCommit[]
  repoUrl?: string
  /** ISO instant the digest window started (the previous lastDigestAt, or the
   *  default lookback) — surfaced so the email is honest about its window. */
  sinceIso: string
}

export interface PairProgrammingDigest {
  subject: string
  html: string
  text: string
}

/** First line of a commit message (the subject line), trimmed. Pure. */
function commitSubject(message: string): string {
  return (message || '').split('\n')[0].trim() || '(no message)'
}

/**
 * Build the 'pairProgramming' mode digest — a GitHub-style commit activity
 * summary sourced from the company's real Gitea repo. When there are no new
 * commits since the last digest, sends an honest "no new activity" email
 * rather than inventing progress.
 */
/**
 * core#11174: now wrapped in the shared Builder email shell (real header/
 * logo, sans-serif body, bounded 600px width + mobile breakpoint, branded
 * footer with the legal entity + postal address), same as buildAgileDigest
 * above. The text/plain part is derived from the rendered HTML.
 */
export function buildPairProgrammingDigest(input: PairProgrammingDigestInput): PairProgrammingDigest {
  const company = input.companyName || 'your company'
  const subject = `${company} — ${input.commits.length} new commit${input.commits.length === 1 ? '' : 's'} from Cody`
  const url = input.companyId ? dashboardUrl(input.companyId) : null
  const linkHtml = url ? `<p><a href="${url}">Jump back in →</a></p>` : ''

  if (input.commits.length === 0) {
    const noActivitySubject = `${company} — no new activity`
    const bodyHtml = `<p>Hi,</p><p>No new commits on <strong>${escapeHtml(company)}</strong>'s repo since ${escapeHtml(input.sinceIso)} — Cody hasn't pushed any changes in this window.</p>${linkHtml}<p>— Cody</p>`
    const html = renderEmailShell({ title: noActivitySubject, bodyHtml })
    return { subject: noActivitySubject, text: htmlToText(html), html }
  }

  const htmlLines = input.commits
    .map((c) => {
      const subj = escapeHtml(commitSubject(c.commit?.message || ''))
      const author = escapeHtml(c.commit?.author?.name || c.commit?.committer?.name || 'Cody')
      const sha = (c.sha || '').slice(0, 7)
      return c.html_url
        ? `<li><a href="${c.html_url}">${subj}</a> (${sha} by ${author})</li>`
        : `<li>${subj} (${sha} by ${author})</li>`
    })
    .join('\n')

  const bodyHtml =
    `<p>Hi,</p><p>Here's what Cody shipped on <strong>${escapeHtml(company)}</strong> since ${escapeHtml(input.sinceIso)}:</p>` +
    `<ul>${htmlLines}</ul>` +
    (input.repoUrl ? `<p>Full history: <a href="${input.repoUrl}">${escapeHtml(input.repoUrl)}</a></p>` : '') +
    linkHtml +
    `<p>— Cody</p>`
  const html = renderEmailShell({ title: subject, bodyHtml })

  return { subject, text: htmlToText(html), html }
}
