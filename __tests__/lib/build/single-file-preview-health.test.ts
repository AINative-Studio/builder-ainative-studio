import { describe, it, expect } from 'vitest'
import { checkSingleFilePreviewHealth } from '@/lib/build/single-file-preview-health'

/**
 * #2226 — the real server-side failure page vs. the always-present, never-
 * conclusive-on-its-own embedded ErrorBoundary fallback. See the module's
 * own doc comment for the full real-world repro (#2222) this distinction
 * is based on, and for the second terminal page (#2245/#2280) added later.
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

const REAL_RETRIES_EXHAUSTED_PAGE = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
  <div>
    <h2 class="text-2xl font-semibold text-gray-900 dark:text-white mb-2">Preview Unavailable</h2>
    <p>We couldn't load this preview. It may be very old, or generation didn't finish.</p>
    <p>Chat ID: <code class="bg-gray-100">O--VwEOMHsMreNsqWQ-Pn</code></p>
    <button onclick="window.parent.postMessage({ type: 'ainative-preview-nav', action: 'regenerate' }, '*')">Regenerate</button>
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

const HEALTHY_BUNDLE_WITH_PREVIEW_UNAVAILABLE_COMMENT = `
<!DOCTYPE html>
<html>
<head>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.development.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.development.js"></script>
</head>
<body>
  <script type="text/babel">
    // identical in spirit to the #1550/#1560 fix for the OTHER two error
    // pages in this same file (Preview Unavailable, Component Not Found),
    // which this boundary was never given.
    ReactDOM.render(React.createElement(App), document.getElementById('root'))
  </script>
</body>
</html>
`

describe('checkSingleFilePreviewHealth', () => {
  it('flags the real server-side pre-validation failure page as broken', () => {
    const result = checkSingleFilePreviewHealth(REAL_FAILURE_PAGE)
    expect(result.brokenServerSide).toBe(true)
    expect(result.reason).toBe('validation-failed')
    expect(result.looksLikeRealBundle).toBe(false)
  })

  it('flags the real server-side retries-exhausted "Preview Unavailable" page as broken (#2245/#2280 repro)', () => {
    const result = checkSingleFilePreviewHealth(REAL_RETRIES_EXHAUSTED_PAGE)
    expect(result.brokenServerSide).toBe(true)
    expect(result.reason).toBe('retries-exhausted')
    expect(result.looksLikeRealBundle).toBe(false)
  })

  it('does NOT flag a healthy bundle merely because its embedded comment mentions "Preview Unavailable" in passing', () => {
    // Same false-positive shape as #2222, for the second terminal page: the
    // route's own ErrorBoundary comment names "Preview Unavailable" as
    // plain prose, with neither the real heading tag nor the chat-id marker.
    const result = checkSingleFilePreviewHealth(HEALTHY_BUNDLE_WITH_PREVIEW_UNAVAILABLE_COMMENT)
    expect(result.brokenServerSide).toBe(false)
    expect(result.reason).toBeUndefined()
    expect(result.looksLikeRealBundle).toBe(true)
  })

  it('does NOT flag a still-in-budget "Preparing your preview…" polling page as broken', () => {
    // The whole point of this signal: a company genuinely mid-generation
    // must never be confused with one whose retry budget is exhausted.
    const result = checkSingleFilePreviewHealth(STILL_GENERATING_PAGE)
    expect(result.brokenServerSide).toBe(false)
    expect(result.reason).toBeUndefined()
    expect(result.looksLikeRealBundle).toBe(false)
  })

  it('does NOT flag a healthy bundle merely because it embeds the generic ErrorBoundary fallback source', () => {
    // This is the exact false-positive #2222 found: every single-file
    // preview bundle contains this fallback as dead code, broken or not.
    const result = checkSingleFilePreviewHealth(HEALTHY_BUNDLE_WITH_EMBEDDED_FALLBACK)
    expect(result.brokenServerSide).toBe(false)
    expect(result.reason).toBeUndefined()
    expect(result.looksLikeRealBundle).toBe(true)
  })

  it('requires BOTH the pre-validation heading and the regen button id — a near-miss with only one is not enough', () => {
    const headingOnly = '<h1>This build needs another pass</h1><button>Regenerate</button>'
    expect(checkSingleFilePreviewHealth(headingOnly).brokenServerSide).toBe(false)

    const buttonOnly = '<h1>Something else entirely</h1><button id="regen">Regenerate</button>'
    expect(checkSingleFilePreviewHealth(buttonOnly).brokenServerSide).toBe(false)
  })

  it('requires BOTH the "Preview Unavailable" heading and the chat-id marker — a near-miss with only one is not enough', () => {
    const headingOnly = '<h2>Preview Unavailable</h2><p>no chat id marker here</p>'
    expect(checkSingleFilePreviewHealth(headingOnly).brokenServerSide).toBe(false)

    const chatIdOnly = '<p>Chat ID: <code>abc123</code></p>'
    expect(checkSingleFilePreviewHealth(chatIdOnly).brokenServerSide).toBe(false)
  })

  it('makes no claim either way for empty or missing input', () => {
    const empty = { brokenServerSide: false, looksLikeRealBundle: false }
    expect(checkSingleFilePreviewHealth('')).toEqual(empty)
    expect(checkSingleFilePreviewHealth(undefined)).toEqual(empty)
    expect(checkSingleFilePreviewHealth(null)).toEqual(empty)
  })

  it('does not misread an unrelated 404/error document as a real bundle', () => {
    const result = checkSingleFilePreviewHealth('<html><body>404 Not Found</body></html>')
    expect(result.brokenServerSide).toBe(false)
    expect(result.reason).toBeUndefined()
    expect(result.looksLikeRealBundle).toBe(false)
  })
})
