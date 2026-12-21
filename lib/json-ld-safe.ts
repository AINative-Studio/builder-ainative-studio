/**
 * Safe serialization for JSON-LD embedded via `dangerouslySetInnerHTML`.
 *
 * `JSON.stringify()` does not escape `<`, so a string value containing
 * `</script>` closes the surrounding `<script type="application/ld+json">`
 * element at the HTML-parser level (which tokenizes `</script>` regardless
 * of JS/JSON string context) — any markup that follows it in the response
 * then renders as live HTML. This is exploitable wherever the JSON-LD data
 * includes unescaped user-controlled text, e.g. a founder's own company
 * name/idea on `/build/{slug}` or `/showcase/{slug}` (#2742 — live repro
 * confirmed: a company name containing `</script><script>...` breaks out of
 * the JSON-LD block on both pages).
 *
 * Escaping every `<` to its JSON unicode-escape `\u003c` neutralizes
 * `</script>` (and `<!--`) while round-tripping through `JSON.parse`
 * unchanged, so it's safe for any JSON-LD consumer (Google, other
 * structured-data readers) that parses the script's text content as JSON
 * rather than executing it.
 *
 * #2714 — confirmed live on `/build/{slug}` (companyJsonLd's name/tagline/
 * idea) and `/showcase/{slug}` (Product JSON-LD's name/description), both
 * sourced from unmoderated founder-supplied text.
 */
export function safeJsonLdString(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c')
}
