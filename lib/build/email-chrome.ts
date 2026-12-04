/**
 * Shared branded chrome for Builder's transactional emails (#11174, tracked
 * in core — "Builder transactional emails have no branding at all").
 *
 * Before this, every Builder email-sending module (lib/growth/winback-email,
 * lib/build/trial-engagement-email, lib/build/company-email) built its own
 * bare `<div style="font-family:'IBM Plex Mono'...">` with no logo, no
 * header, no footer, no unsubscribe link and no postal address — reviewed as
 * a delivered "Daily activity" message that rendered in monospace with a
 * bare orange button and nothing identifying AINative at all.
 *
 * This module is the one real fix for that defect class: a shared wrapper
 * both callers apply, instead of three copies of the same missing chrome.
 * It deliberately mirrors core's OWN already-shipped transactional chrome
 * for Builder-branded mail (src/backend/app/services/templates/
 * builder_base.html, core#11156/#11157) rather than inventing a second
 * design: wordmark header (type, not an <img> — Gmail strips SVG, so the
 * mark would render broken rather than missing), a 2px accent rule (no
 * gradient, no shadow — matches the flat-design lock-in core already
 * enforces via test_no_legacy_design_anywhere_11198.py), a bounded 600px
 * card, and a footer carrying the real legal entity and postal address.
 *
 * Postal address: AINative Lab, Inc.'s real address as already used as the
 * default in core's own email_service.py (`postal_address: str =
 * "424 Clay St, San Francisco, CA 94111"`) — the address every OTHER
 * AINative product's transactional email footer ships with today. (Builder's
 * own app/privacy and app/terms pages separately state a different address,
 * 1101 Pacific Avenue, Santa Cruz — a pre-existing inconsistency between two
 * AINative-owned surfaces, not something this fix invents or resolves; using
 * core's transactional-email default here keeps Builder's EMAIL footer
 * consistent with every other AINative product's email footer, which is the
 * specific consistency #11174 asks for.)
 */

export const AINATIVE_POSTAL_ADDRESS = '424 Clay St, San Francisco, CA 94111'

const INK = '#201e1d'
const ACCENT = '#ec3013'
const MUTED = '#7d7979'
const RULE = '#d7d3d3'
const CARD_BG = '#e9e7e7'
const PAGE_BG = '#f3f2f2'

const SANS_STACK = "Archivo,Helvetica,Arial,sans-serif"
const MONO_STACK = "'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace"

export interface BrandedEmailHtmlOptions {
  /** Body markup, already rendered by the caller — carried through unchanged. */
  bodyHtml: string
  /** Hidden preview text shown in the inbox list before the email is opened. */
  preheader?: string
  /** When present, renders a real "Unsubscribe" link in the footer. Omitted
   *  (not a dead/placeholder link) when the caller has no real unsubscribe
   *  target for this send. */
  unsubscribeUrl?: string
  /** Defaults to https://builder.ainative.studio — overridable for tests/envs. */
  appUrl?: string
}

export interface BrandedEmailTextOptions {
  /** Body text, already rendered by the caller — carried through unchanged. */
  bodyText: string
  unsubscribeUrl?: string
  appUrl?: string
}

const DEFAULT_APP_URL = 'https://builder.ainative.studio'

/**
 * Wrap body HTML in the shared Builder/AINative branded chrome: wordmark
 * header, 2px accent rule, bounded 600px card, and a footer with company
 * identity, legal entity, postal address, and (when provided) a real
 * unsubscribe link. Matches core_base.html/builder_base.html's own
 * light-only, flat, no-gradient/no-shadow design.
 */
export function wrapBrandedEmailHtml(opts: BrandedEmailHtmlOptions): string {
  const appUrl = opts.appUrl || DEFAULT_APP_URL
  const preheaderHtml = opts.preheader
    ? `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${escapeHtml(opts.preheader)}</div>`
    : ''
  const unsubscribeHtml = opts.unsubscribeUrl
    ? `&nbsp;&nbsp;<a href="${opts.unsubscribeUrl}" style="color:${INK};text-decoration:none;border-bottom:1px solid ${RULE};">UNSUBSCRIBE</a>`
    : ''

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<style>
@media only screen and (max-width: 600px) {
  .be-card { padding: 24px 20px !important; }
  .be-wrap { padding: 20px 10px !important; }
}
</style>
</head>
<body style="margin:0;padding:0;width:100%!important;background-color:${PAGE_BG};-webkit-text-size-adjust:100%;">
${preheaderHtml}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${PAGE_BG}" style="background-color:${PAGE_BG};">
<tr><td align="center" class="be-wrap" style="padding:36px 12px;">

  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:600px;">

    <!-- Wordmark header: type, not an <img> (Gmail strips SVG, so the type
         carries the mark rather than shipping a broken image). -->
    <tr><td style="padding:0 0 16px 0;">
      <a href="${appUrl}" style="text-decoration:none;">
        <span style="font-family:${SANS_STACK};font-size:22px;font-weight:800;line-height:0.98;letter-spacing:-0.01em;text-transform:uppercase;color:${INK};">BUILDER</span> <span style="font-family:${MONO_STACK};font-size:10px;letter-spacing:0.12em;text-transform:uppercase;color:${MUTED};border-left:2px solid ${RULE};padding-left:12px;margin-left:12px;">by AINative</span>
      </a>
    </td></tr>

    <!-- 2px rule, no gradient/shadow -- matches the locked-in flat design. -->
    <tr><td style="font-size:0;line-height:0;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
        <td width="22%" height="2" bgcolor="${ACCENT}" style="background-color:${ACCENT};height:2px;line-height:2px;font-size:2px;">&nbsp;</td>
        <td width="78%" height="2" bgcolor="${INK}" style="background-color:${INK};height:2px;line-height:2px;font-size:2px;">&nbsp;</td>
      </tr></table>
    </td></tr>

    <!-- Card -->
    <tr><td class="be-card" bgcolor="${CARD_BG}" style="background-color:${CARD_BG};border:1px solid ${RULE};border-top:0;padding:34px;font-family:${SANS_STACK};font-size:15px;line-height:24px;color:#444141;">
      ${opts.bodyHtml}
    </td></tr>

    <!-- Footer -->
    <tr><td style="padding:18px 34px 0 34px;font-family:${MONO_STACK};font-size:11px;line-height:20px;letter-spacing:0.04em;color:${MUTED};">
      <a href="${appUrl}/privacy" style="color:${INK};text-decoration:none;border-bottom:1px solid ${RULE};">PRIVACY</a>${unsubscribeHtml}
      <br><br>
      &copy; ${new Date().getFullYear()} AI Native Lab, Inc.<br>
      ${AINATIVE_POSTAL_ADDRESS}
    </td></tr>

  </table>
</td></tr>
</table>
</body>
</html>`
}

/**
 * Plain-text counterpart of wrapBrandedEmailHtml — same footer content
 * (company identity, legal entity, postal address, real unsubscribe link
 * when provided), so the text/plain alternative carries the same CAN-SPAM
 * disclosures as the HTML part rather than being a stripped-down copy that
 * drops them (the exact gap core#11159 fixed for core's own email).
 */
export function wrapBrandedEmailText(opts: BrandedEmailTextOptions): string {
  const lines = [opts.bodyText, '', '— BUILDER by AINative', '']
  if (opts.unsubscribeUrl) {
    lines.push(`Unsubscribe: ${opts.unsubscribeUrl}`, '')
  }
  lines.push(`AI Native Lab, Inc.`, AINATIVE_POSTAL_ADDRESS)
  return lines.join('\n')
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
}
