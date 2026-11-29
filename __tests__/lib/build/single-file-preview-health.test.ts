import { describe, it, expect } from 'vitest'
import { checkSingleFilePreviewHealth } from '@/lib/build/single-file-preview-health'

/**
 * #2226 — the real server-side failure page vs. the always-present, never-
 * conclusive-on-its-own embedded ErrorBoundary fallback. See the module's
 * own doc comment for the full real-world repro (#2222) this distinction
 * is based on.
 */

const REAL_FAILURE_PAGE = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
  <div>
    <h1 style="font-size:20px;font-weight:700;color:#0f172a;margin:0 0 8px">This build needs another pass</h1>
    <p>Cody's first version didn't render cleanly.</p>
    <button id="regen" style="background:#ec3013">Regenerate this app</button>
  </div>
</body>
</html>
`

const RETRIES_EXHAUSTED_NO_CONTENT_PAGE = `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"></head>
<body>
  <div>
    <h2 class="text-2xl font-semibold text-gray-900 dark:text-white mb-2">Preview Unavailable</h2>
    <p>We couldn't load this preview. It may be very old, or generation didn't finish.</p>
    <p class="text-sm text-gray-500">Chat ID: <code>O--VwEOMHsMreNsqWQ-Pn</code></p>
  </div>
</body>
</html>
`

const STILL_GENERATING_PAGE = `
<!DOCTYPE html>
<html>
<head><meta http-equiv="refresh" content="3;url=/api/preview/abc?_r=5"></head>
<body>
  <div>
    <h2>Preparing your preview…</h2>
    <p>Finishing up — this appears automatically.</p>
  </div>
</body>
</html>
`

const HEALTHY_BUNDLE_WITH_EMBEDDED_FALLBACK = `
<!DOCTYPE html>
<html>
<head>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.development.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.development.js"></script>
</head>
<body>
  <script type="text/babel">
    class ErrorBoundary extends React.Component {
      render() {
        if (this.state.hasError) {
          return React.createElement('div', {}, [
            React.createElement('h1', { key: 'title' }, 'Refining your app'),
            React.createElement('p', { key: 'body' }, 'AINative built a first version but it needs another pass to render cleanly. Try regenerating.'),
            React.createElement('button', { key: 'regenerate' }, '↻ Regenerate'),
          ])
        }
        return this.props.children
      }
    }
    ReactDOM.render(React.createElement(App), document.getElementById('root'))
  </script>
</body>
</html>
`

describe('checkSingleFilePreviewHealth', () => {
  it('flags the real server-side pre-validation failure page as broken', () => {
    const result = checkSingleFilePreviewHealth(REAL_FAILURE_PAGE)
    expect(result.brokenServerSide).toBe(true)
    expect(result.retriesExhaustedNoContent).toBe(false)
    expect(result.looksLikeRealBundle).toBe(false)
  })

  it('does NOT flag a healthy bundle merely because it embeds the generic ErrorBoundary fallback source', () => {
    // This is the exact false-positive #2222 found: every single-file
    // preview bundle contains this fallback as dead code, broken or not.
    const result = checkSingleFilePreviewHealth(HEALTHY_BUNDLE_WITH_EMBEDDED_FALLBACK)
    expect(result.brokenServerSide).toBe(false)
    expect(result.retriesExhaustedNoContent).toBe(false)
    expect(result.looksLikeRealBundle).toBe(true)
  })

  it('requires BOTH the heading and the regen button id — a near-miss with only one is not enough', () => {
    const headingOnly = '<h1>This build needs another pass</h1><button>Regenerate</button>'
    expect(checkSingleFilePreviewHealth(headingOnly).brokenServerSide).toBe(false)

    const buttonOnly = '<h1>Something else entirely</h1><button id="regen">Regenerate</button>'
    expect(checkSingleFilePreviewHealth(buttonOnly).brokenServerSide).toBe(false)
  })

  it('flags the retry-budget-exhausted "no content ever persisted" page as broken, distinct from brokenServerSide', () => {
    // #2245's live "coffee-waitlist" repro (O--VwEOMHsMreNsqWQ-Pn), confirmed
    // 2026-11-29: content never resolves even at ?_r=20/21, past MAX_RETRIES.
    const result = checkSingleFilePreviewHealth(RETRIES_EXHAUSTED_NO_CONTENT_PAGE)
    expect(result.retriesExhaustedNoContent).toBe(true)
    expect(result.brokenServerSide).toBe(false)
    expect(result.looksLikeRealBundle).toBe(false)
  })

  it('requires BOTH the "Preview Unavailable" heading and the "Chat ID:" label — a near-miss with only one is not enough', () => {
    const headingOnly = '<h2>Preview Unavailable</h2><p>try again later</p>'
    expect(checkSingleFilePreviewHealth(headingOnly).retriesExhaustedNoContent).toBe(false)

    const chatIdOnly = '<h2>Something else entirely</h2><p>Chat ID: abc123</p>'
    expect(checkSingleFilePreviewHealth(chatIdOnly).retriesExhaustedNoContent).toBe(false)
  })

  it('does NOT flag a still-in-budget "Preparing your preview…" polling page as either failure mode', () => {
    // The whole point of this field: a company genuinely mid-generation
    // must never be confused with one whose retry budget is exhausted.
    const result = checkSingleFilePreviewHealth(STILL_GENERATING_PAGE)
    expect(result.brokenServerSide).toBe(false)
    expect(result.retriesExhaustedNoContent).toBe(false)
    expect(result.looksLikeRealBundle).toBe(false)
  })

  it('makes no claim either way for empty or missing input', () => {
    const empty = { brokenServerSide: false, retriesExhaustedNoContent: false, looksLikeRealBundle: false }
    expect(checkSingleFilePreviewHealth('')).toEqual(empty)
    expect(checkSingleFilePreviewHealth(undefined)).toEqual(empty)
    expect(checkSingleFilePreviewHealth(null)).toEqual(empty)
  })

  it('does not misread an unrelated 404/error document as a real bundle', () => {
    const result = checkSingleFilePreviewHealth('<html><body>404 Not Found</body></html>')
    expect(result.brokenServerSide).toBe(false)
    expect(result.retriesExhaustedNoContent).toBe(false)
    expect(result.looksLikeRealBundle).toBe(false)
  })
})
