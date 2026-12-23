'use client'

import { useEffect } from 'react'
import { safeJsonLdString } from '@/lib/json-ld-safe'

/**
 * document.modelContext (WebMCP draft spec) — AX "WebMCP Tool Quality" gap
 * (#1683, 0/3, re-confirmed live by a second audit run #1836): the homepage
 * registered no in-page tools for a model/agent running inside the browser
 * to call directly.
 *
 * #1836 found this was STILL 0/3 even though the component existed: the
 * original version only registered tools onto a PRE-EXISTING
 * document.modelContext (`if (!document.modelContext) return`) — i.e. it
 * assumed the browser already implements the WebMCP draft spec natively.
 * No shipping browser does yet, so document.modelContext was always
 * undefined and every registerTool() call was permanently dead code, on
 * every real browser and every audit crawler. Fixed by creating a minimal,
 * real registry object ourselves when the browser doesn't provide one —
 * this is exactly what the WebMCP draft spec's own reference polyfill
 * pattern does, not a Builder-specific workaround.
 *
 * #1836 (second pass): still 0/3 after that fix. Root cause was WRONGLY
 * diagnosed as an SSR/hydration-timing problem (the audit "never executes
 * JS") — an SSR inline-script bootstrap (WEBMCP_SSR_BOOTSTRAP below) was
 * added on that theory, and it IS harmless/correct to keep, but it did not
 * fix the real bug, because the premise was wrong: the real AX audit
 * backend (core's ax_audit_service.py::check_webmcp_quality, confirmed by
 * reading core's source directly — this is NOT a static-fetch/curl-style
 * check) launches a real headless Chromium page via Playwright, executes
 * the page's real JS, and waits up to ~2s before reading results. It was
 * never blind to a useEffect.
 *
 * #1836 (third pass, the REAL root cause): core's checker does not read
 * `document.modelContext.registerTool`/a tools Map at all. It calls
 * `document.modelContext.getTools()` — an async method that must resolve
 * to an array of `{name, description, inputSchema, annotations}` — and
 * explicitly checks `typeof mc.getTools !== 'function'` as its FIRST gate;
 * if that gate fails, the check reports "no WebMCP" regardless of anything
 * else on the page. This component never implemented `getTools()` at all,
 * on either the SSR bootstrap or the client-side registry — registerTool()
 * populated an internal Map, but nothing ever exposed it the way the real
 * checker (and, per the WebMCP draft spec itself, any real MCP-speaking
 * client) actually reads it. That is the entire reason this was 0/3 the
 * whole time; it was never about SSR timing.
 *
 * Also previously missing: `annotations` (readOnlyHint/consequentialHint)
 * on each tool, worth 0.2 of the 3-point weight on its own — added below,
 * both tools are read-only from the caller's perspective (list_capabilities
 * only fetches; start_build only navigates, it does not mutate any Builder
 * state), so both correctly carry `annotations: { readOnlyHint: true }`.
 *
 * Registers a SMALL, REAL tool set — each maps to an already-working
 * Builder capability, not a stub:
 *  - list_capabilities: reads the real, already-served /openapi.json (the
 *    same document /.well-known/api-catalog points agents at) rather than
 *    hand-maintaining a second description of what Builder can do.
 *  - start_build: navigates to /build, the real product entry point.
 */

interface ModelContextToolAnnotations {
  readOnlyHint?: boolean
  consequentialHint?: boolean
}

interface ModelContextTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: ModelContextToolAnnotations
  execute: (input: Record<string, unknown>) => Promise<unknown> | unknown
}

interface ModelContext {
  registerTool: (tool: ModelContextTool) => void
  unregisterTool?: (name: string) => void
  /** Required by the real WebMCP consumer contract (and by AINative's own
   *  AX audit checker — confirmed directly against its source, not
   *  guessed) — a caller discovers what's registered by calling this, not
   *  by reaching into implementation internals. Must resolve async even
   *  though this implementation can answer synchronously, since the real
   *  spec models tool discovery as inherently async (a native browser
   *  implementation may need to ask an extension/host process). */
  getTools: () => Promise<ModelContextTool[]>
}

declare global {
  interface Document {
    modelContext?: ModelContext
  }
}

const TOOL_NAMES = ['list_capabilities', 'start_build'] as const

/**
 * Raw JS source for the SSR inline bootstrap. Kept as a plain string (not
 * JSON.stringify'd) because it's executable code, not data — the same
 * reason analytics init scripts in this repo are authored as template
 * strings rather than objects. Mirrors getOrCreateModelContext() + the two
 * registerTool() calls below exactly, INCLUDING getTools() and
 * annotations — if you change a tool's name/description/behavior/
 * annotations here, change it there too (and vice versa).
 */
export const WEBMCP_SSR_BOOTSTRAP = `
(function () {
  if (typeof document === 'undefined') return;
  if (!document.modelContext || typeof document.modelContext.getTools !== 'function') {
    var tools = new Map();
    document.modelContext = {
      registerTool: function (tool) { tools.set(tool.name, tool); },
      unregisterTool: function (name) { tools.delete(name); },
      getTools: function () { return Promise.resolve(Array.from(tools.values())); },
    };
  }
  document.modelContext.registerTool({
    name: 'list_capabilities',
    description: "Lists AINative Builder's real, callable API surface — the same OpenAPI document served at /openapi.json.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    execute: function () {
      return fetch('/openapi.json').then(function (res) { return res.json(); });
    },
  });
  document.modelContext.registerTool({
    name: 'start_build',
    description: 'Navigates to /build, the real entry point where a founder describes an idea and Cody generates a working app or company from it.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    execute: function () {
      window.location.href = '/build';
      return { navigated: true, to: '/build' };
    },
  });
})();
`.trim()

/**
 * Server-safe wrapper so app/page.tsx can render the bootstrap next to its
 * other <script> tags (JSON-LD) without importing 'use client' concerns —
 * this file is 'use client' only because WebMcpTools below uses useEffect;
 * a plain exported string constant is safe to import from a server component
 * too, but this wrapper keeps the call site in app/page.tsx identical in
 * shape to the JSON-LD scripts already there.
 */
export function WebMcpSsrBootstrap() {
  return <script dangerouslySetInnerHTML={{ __html: WEBMCP_SSR_BOOTSTRAP }} />
}

interface CompanyWebMcpInfo {
  slug: string
  name: string
  tagline?: string
  idea?: string
}

const COMPANY_TOOL_NAMES = ['get_company_info', 'build_your_own'] as const

/**
 * Raw JS source for a generated company's `/build/{slug}` SSR bootstrap
 * (#2207 — AX "WebMCP Tool Quality" 0/3 on generated sites: `WebMcpTools`/
 * `WebMcpSsrBootstrap` above were only ever rendered on the Builder homepage
 * — app/page.tsx — so document.modelContext was never declared on any
 * generated company's own page). Mirrors `CompanyWebMcpTools` below
 * exactly, same maintenance model as WEBMCP_SSR_BOOTSTRAP/the homepage
 * tools — if you change a tool here, change it there too.
 *
 * Deliberately NOT the homepage's `start_build`/generic `list_capabilities`
 * tools (#2207's own acceptance criteria) — `start_build` makes no sense on
 * a company's own page (the company already exists), so this registers
 * company-specific tools instead: the real, already-known company data
 * (name/tagline/idea — no new fetch needed, it's already in the page's own
 * server-rendered data) and a real navigation action back to /build.
 *
 * `info` is unmoderated founder-supplied text (name/tagline/idea), same
 * fields #2714 fixed for the JSON-LD blocks on this same page — plain
 * `JSON.stringify()` doesn't escape `<`, so a `</script>` inside it would
 * close this bootstrap's own `<script>` tag at the HTML-parser level and let
 * anything after it render as live HTML. Use `safeJsonLdString()` (same
 * `\u003c`-escaping helper #2714 added) rather than `JSON.stringify()`
 * directly, for the same reason and the same fix.
 */
export function companyWebMcpSsrBootstrap(info: CompanyWebMcpInfo): string {
  const infoJson = safeJsonLdString({ slug: info.slug, name: info.name, tagline: info.tagline, idea: info.idea })
  return `
(function () {
  if (typeof document === 'undefined') return;
  if (!document.modelContext || typeof document.modelContext.getTools !== 'function') {
    var tools = new Map();
    document.modelContext = {
      registerTool: function (tool) { tools.set(tool.name, tool); },
      unregisterTool: function (name) { tools.delete(name); },
      getTools: function () { return Promise.resolve(Array.from(tools.values())); },
    };
  }
  var companyInfo = ${infoJson};
  document.modelContext.registerTool({
    name: 'get_company_info',
    description: 'Returns this page\\'s real company name, tagline, and the founder\\'s original idea text.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    execute: function () { return companyInfo; },
  });
  document.modelContext.registerTool({
    name: 'build_your_own',
    description: 'Navigates to /build, the real entry point where a founder describes an idea and Cody generates a working app or company from it.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    execute: function () {
      window.location.href = '/build';
      return { navigated: true, to: '/build' };
    },
  });
})();
`.trim()
}

/** Server-safe wrapper, same shape as `WebMcpSsrBootstrap` above, for a
 *  generated company's page (a Server Component) to render directly. */
export function CompanyWebMcpSsrBootstrap({ info }: { info: CompanyWebMcpInfo }) {
  return <script dangerouslySetInnerHTML={{ __html: companyWebMcpSsrBootstrap(info) }} />
}

function getOrCreateModelContext(): ModelContext {
  if (document.modelContext && typeof document.modelContext.getTools === 'function') {
    return document.modelContext
  }

  const tools = new Map<string, ModelContextTool>()
  const modelContext: ModelContext = {
    registerTool: (tool) => {
      tools.set(tool.name, tool)
    },
    unregisterTool: (name) => {
      tools.delete(name)
    },
    getTools: () => Promise.resolve(Array.from(tools.values())),
  }
  document.modelContext = modelContext
  return modelContext
}

export function WebMcpTools() {
  useEffect(() => {
    if (typeof document === 'undefined') return
    const modelContext = getOrCreateModelContext()

    modelContext.registerTool({
      name: 'list_capabilities',
      description:
        "Lists AINative Builder's real, callable API surface — the same OpenAPI document served at /openapi.json.",
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const res = await fetch('/openapi.json')
        return res.json()
      },
    })

    modelContext.registerTool({
      name: 'start_build',
      description:
        'Navigates to /build, the real entry point where a founder describes an idea and Cody generates a working app or company from it.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: () => {
        window.location.href = '/build'
        return { navigated: true, to: '/build' }
      },
    })

    return () => {
      for (const name of TOOL_NAMES) {
        modelContext.unregisterTool?.(name)
      }
    }
  }, [])

  return null
}

/** Client-side registration mirror of `CompanyWebMcpSsrBootstrap` above —
 *  same belt-and-suspenders pattern as `WebMcpTools`/`WebMcpSsrBootstrap`:
 *  the SSR bootstrap covers a checker that reads static HTML without
 *  executing React hydration; this covers a real browser session where
 *  React has mounted. Both register the identical tool set, so whichever
 *  path runs first wins (registerTool is last-write-wins by name; the
 *  values are identical either way). */
export function CompanyWebMcpTools({ info }: { info: CompanyWebMcpInfo }) {
  useEffect(() => {
    if (typeof document === 'undefined') return
    const modelContext = getOrCreateModelContext()

    modelContext.registerTool({
      name: 'get_company_info',
      description: "Returns this page's real company name, tagline, and the founder's original idea text.",
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: () => ({ slug: info.slug, name: info.name, tagline: info.tagline, idea: info.idea }),
    })

    modelContext.registerTool({
      name: 'build_your_own',
      description:
        'Navigates to /build, the real entry point where a founder describes an idea and Cody generates a working app or company from it.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: () => {
        window.location.href = '/build'
        return { navigated: true, to: '/build' }
      },
    })

    return () => {
      for (const name of COMPANY_TOOL_NAMES) {
        modelContext.unregisterTool?.(name)
      }
    }
  }, [info.slug, info.name, info.tagline, info.idea])

  return null
}
