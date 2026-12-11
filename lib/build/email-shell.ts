/**
 * Shared chrome for Builder's own TypeScript/Resend transactional emails
 * (core#11174).
 *
 * Before this, every email sent directly from this repo's own code
 * (lib/build/trial-engagement-email.ts's "Daily activity" send,
 * lib/build/comms-digest.ts's standup/commit digests, lib/growth/
 * winback-email.ts, lib/build/company-email.ts) assembled a bare
 * `<div style="font-family:'IBM Plex Mono',ui-monospace,monospace;...">`
 * inline — monospace body text, a single orange button with no surrounding
 * chrome, no logo, no header, no footer, signed "— Cody" with no company
 * identity, and (apart from winback's own ad-hoc unsubscribe line) no
 * unsubscribe link or postal address — a CAN-SPAM gap. There was also no
 * text/plain alternative; every send was HTML-only.
 *
 * SHARED-HELPER-VS-OWN-CHROME DECISION (explicit, per the issue):
 * core already solved this exact problem for itself in #11157
 * (app/services/email/transactional.py's `render_transactional`) and ships a
 * Builder-specific entry in its own per-app registry — `builder_base.html`,
 * used by core's `render_app_email("builder", ...)` for core-sent auth email
 * (password reset / email change) addressed to Builder founders. That
 * template is NOT reusable here as literal shared code: it is a Python/
 * Jinja2 module living in a different repo and a different runtime (core's
 * FastAPI backend) from this one (Next.js/TypeScript, sending directly via
 * Resend's HTTP API with no dependency on core's backend at send time). There
 * is no cross-repo/cross-language import path, and introducing one (an HTTP
 * round-trip to core just to render a string) would add a runtime dependency
 * this code deliberately doesn't have today.
 *
 * So Builder keeps its OWN chrome (this module) rather than calling core's
 * helper — but it is PINNED to `builder_base.html`'s exact design tokens so
 * the two cannot drift apart over time:
 *   - accent color #ec3013 (BRAND_ACCENT below, identical to
 *     core/src/backend/app/services/email_service.py's
 *     _APP_EMAIL_BRANDING["builder"]["accent"])
 *   - the same BUILDER wordmark + "by AINative" convention
 *   - the same footer copy: "AI Native Lab, Inc." + the same postal address
 *     core's own templates use (POSTAL_ADDRESS below, identical to
 *     `_POSTAL_DEFAULT` in core's transactional.py / email_service.py)
 *   - the same 600px bounded width + mobile breakpoint
 * A future rebrand of either side should update both; nothing enforces that
 * mechanically across repos, but the values are co-located in one constant
 * each (BRAND_ACCENT, POSTAL_ADDRESS) specifically so a future diff is a
 * one-line change, not a redesign.
 */

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://builder.ainative.studio'

/** Pinned to core's _APP_EMAIL_BRANDING["builder"]["accent"] (email_service.py). */
export const BRAND_ACCENT = '#ec3013'

/**
 * Pinned to core's `_POSTAL_DEFAULT` (src/backend/app/services/email/
 * transactional.py) / the same literal used throughout
 * src/backend/app/services/email_service.py and its shipped templates
 * (builder_base.html included). This is AI Native Lab, Inc.'s real,
 * confirmed mailing address — not a placeholder.
 */
export const POSTAL_ADDRESS = '424 Clay St, San Francisco, CA 94111'

export interface EmailShellOptions {
  /** Used as the <title> and, when no explicit heading is desired, nowhere
   *  else — Builder's shell (unlike core's builder_base.html) does not force
   *  an <h1> inside the card, since several callers already open bodyHtml
   *  with their own lead paragraph. */
  title: string
  /** Pre-rendered, pre-escaped body HTML. The shell does not escape this —
   *  every caller already runs its own escapeHtml on dynamic content before
   *  reaching here. */
  bodyHtml: string
  /** Hidden preheader text shown in inbox previews. */
  preheader?: string
  ctaUrl?: string
  ctaLabel?: string
  /** Opt-in, matching core's render_transactional: a one-off transactional
   *  send must NOT carry an unsubscribe link, while a recurring digest or
   *  growth email must. The caller decides which this is. */
  unsubscribeUrl?: string
  postalAddress?: string
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
}

/**
 * Wrap body HTML in Builder's shared branded shell: BUILDER wordmark header,
 * bounded 600px width with a mobile breakpoint, real sans-serif body font,
 * an optional CTA button, and a footer carrying the legal entity, postal
 * address, and (when passed) an unsubscribe link.
 */
export function renderEmailShell(opts: EmailShellOptions): string {
  const postal = opts.postalAddress ?? POSTAL_ADDRESS

  const preheaderHtml = opts.preheader
    ? `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${esc(opts.preheader)}</div>`
    : ''

  const ctaHtml =
    opts.ctaUrl && opts.ctaLabel
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 10px 0;">
        <tr><td bgcolor="#201e1d" style="background-color:#201e1d;">
          <a href="${opts.ctaUrl}" style="display:block;padding:14px 30px;font-family:Archivo,Helvetica,Arial,sans-serif;font-size:14px;font-weight:700;letter-spacing:0.02em;text-transform:uppercase;color:#ffffff;text-decoration:none;">${esc(opts.ctaLabel)}</a>
        </td></tr>
      </table>
      <p style="margin:16px 0 0 0;padding-left:12px;border-left:2px solid #d7d3d3;font-family:'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:19px;color:#7d7979;word-break:break-all;">
        ${opts.ctaUrl}
      </p>`
      : ''

  const unsubscribeHtml = opts.unsubscribeUrl
    ? ` &nbsp;&nbsp; <a href="${opts.unsubscribeUrl}" style="color:#201e1d;text-decoration:none;border-bottom:1px solid #d7d3d3;">UNSUBSCRIBE</a>`
    : ''

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(opts.title)}</title>
<style>
  body { margin:0; padding:0; width:100% !important; background-color:#f3f2f2; -webkit-text-size-adjust:100%; }
  table { border-collapse:collapse; }
  img { border:0; line-height:100%; outline:none; text-decoration:none; }
  .wrap { width:600px; max-width:600px; }
  @media only screen and (max-width:620px) {
    .wrap { width:100% !important; }
    .pad { padding-left:20px !important; padding-right:20px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:#f3f2f2;">
${preheaderHtml}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#f3f2f2" style="background-color:#f3f2f2;">
<tr><td align="center" style="padding:36px 12px;">

  <table role="presentation" class="wrap" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:600px;">

    <tr><td class="pad" style="padding:0 0 16px 0;">
      <a href="${APP_URL}" style="text-decoration:none;">
        <span style="font-family:Archivo,Helvetica,Arial,sans-serif;font-size:22px;font-weight:800;line-height:0.98;letter-spacing:-0.01em;text-transform:uppercase;color:#201e1d;">BUILDER</span> <span style="font-family:'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;letter-spacing:0.12em;text-transform:uppercase;color:#7d7979;border-left:2px solid #d7d3d3;padding-left:12px;margin-left:12px;">by AINative</span>
      </a>
    </td></tr>

    <tr><td style="font-size:0;line-height:0;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
        <td width="22%" height="2" bgcolor="${BRAND_ACCENT}" style="background-color:${BRAND_ACCENT};height:2px;line-height:2px;font-size:2px;">&nbsp;</td>
        <td width="78%" height="2" bgcolor="#201e1d" style="background-color:#201e1d;height:2px;line-height:2px;font-size:2px;">&nbsp;</td>
      </tr></table>
    </td></tr>

    <tr><td bgcolor="#e9e7e7" class="pad"
            style="background-color:#e9e7e7;border:1px solid #d7d3d3;border-top:0;
                   padding:34px 34px 30px 34px;
                   font-family:Archivo,Helvetica,Arial,sans-serif;
                   font-size:15px;line-height:24px;color:#444141;">
      ${opts.bodyHtml}
      ${ctaHtml}
    </td></tr>

    <tr><td class="pad"
            style="padding:18px 34px 0 34px;
                   font-family:'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace;
                   font-size:11px;line-height:20px;letter-spacing:0.04em;color:#7d7979;">
      <a href="${APP_URL}/privacy" style="color:#201e1d;text-decoration:none;border-bottom:1px solid #d7d3d3;">PRIVACY</a>${unsubscribeHtml}
      <br><br>
      &copy; 2026 AI Native Lab, Inc.<br>
      ${esc(postal)}
    </td></tr>

  </table>
</td></tr>
</table>
</body>
</html>`
}

/**
 * Plain-text alternative for the rendered shell (core#11174, mirroring
 * core's #11159 html_to_text): strips tags down to a readable text/plain
 * part so the unsubscribe link and postal address survive into BOTH MIME
 * parts, matching the acceptance criterion that was missing entirely before
 * this fix (every send here used to be HTML-only).
 */
export function htmlToText(html: string): string {
  return html
    // Links: keep the visible label and the URL ("LABEL (URL)"), never just one.
    .replace(/<a\s+[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const plainLabel = label.replace(/<[^>]+>/g, '').trim()
      return plainLabel ? `${plainLabel} (${href})` : href
    })
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(p|div|td|tr|table|h1|h2|h3|li|ul|ol)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}
