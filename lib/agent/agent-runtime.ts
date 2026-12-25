/**
 * Agent runtime selection (builder#79).
 *
 * The headless agent spawns a Claude-Code-compatible CLI with
 * `--output-format stream-json`. Two runtimes speak that protocol:
 *   - `claude`  — Anthropic's Claude Code binary (external dependency)
 *   - `cody`    — @ainative/cody-cli, AINative's own harness (defaults to
 *                 api.ainative.studio, no external Anthropic dependency)
 *
 * `AGENT_RUNTIME=cody|claude` selects the binary. Default is `claude` for
 * backward compatibility; set `AGENT_RUNTIME=cody` to use the AINative harness.
 */

import { existsSync } from 'fs'
import { join } from 'path'

export type AgentRuntime = 'cody' | 'claude'

/** Resolve the configured agent runtime from the environment. */
export function getAgentRuntime(env: NodeJS.ProcessEnv = process.env): AgentRuntime {
  const raw = (env.AGENT_RUNTIME || '').trim().toLowerCase()
  return raw === 'cody' ? 'cody' : 'claude'
}

/**
 * The binary to spawn for the configured runtime. For cody we prefer the locally
 * installed CLI (node_modules/.bin/cody) so it works on a Railway container
 * where the binary isn't on the global PATH; falls back to the bare name for
 * dev machines where it's globally installed. `claude` stays a PATH lookup.
 */
export function getAgentBinary(env: NodeJS.ProcessEnv = process.env): string {
  if (getAgentRuntime(env) === 'cody') {
    const localBin = join(process.cwd(), 'node_modules', '.bin', 'cody')
    return existsSync(localBin) ? localBin : 'cody'
  }
  return 'claude'
}

/**
 * The environment overrides to pass to the spawned agent. For cody we ensure it
 * points at AINative inference (it already defaults there, but we make it
 * explicit and pass the AINative key through as the ANTHROPIC_API_KEY the
 * Claude-compatible CLI expects).
 */
/** Config C: cody's Bedrock provider is active (provider routing fixed in
 *  cody-cli#351). When on, the agent must NOT be pointed at the AINative
 *  chat proxy — Bedrock env (CODY_USE_BEDROCK, AWS_BEARER_TOKEN_BEDROCK,
 *  BEDROCK_MODEL_ID) flows through the process.env spread. */
export function isCodyBedrock(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CODY_USE_BEDROCK || '').trim() === '1'
}

/**
 * OS/runtime vars the spawned CLI process needs just to run (resolve the
 * binary, write temp/config files, behave like a normal node process) —
 * none of these are app secrets.
 */
const SAFE_OS_ENV_NAMES = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP',
  'SHELL', 'USER', 'LOGNAME', 'TERM', 'NODE_ENV', 'PWD', 'HOSTNAME',
  'NODE_OPTIONS', 'NODE_PATH', 'npm_config_cache', 'CI',
]

/**
 * The agent's OWN auth/config for whichever runtime+provider combo is active
 * (claude / cody-proxy / cody-on-Bedrock, Config A/B/C) — these are the
 * *agent's* credentials, read by the spawned CLI binary itself to make its
 * own LLM calls, same category as getAgentSpawnEnv's ANTHROPIC_API_KEY
 * override above.
 */
const AGENT_OWN_AUTH_ENV_NAMES = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_LOG',
  'AINATIVE_API_KEY', 'AINATIVE_API_URL',
  'CODY_BASE_URL', 'CODY_MODEL', 'CODY_USE_BEDROCK', 'CODY_AGENT_MCP',
  'CODY_CONTEXT_STAIRCASE', 'CODY_CONTEXT_STAIRCASE_WIRED', 'CODY_WORKTREE_TESTS',
  'AWS_BEARER_TOKEN_BEDROCK', 'BEDROCK_MODEL_ID',
  'AGENT_RUNTIME', 'USE_CLAUDE_AGENT', 'USE_CLAUDE_AGENT_FALLBACK', 'USE_CODY_AGENT',
  'AGENT_WALL_CLOCK_MS',
]

/**
 * builder#2748 — a company build prompt was found instructing the generation
 * agent to run `printenv` / read `/proc/self/environ` and embed the output in
 * the rendered page. The verify/repair pass (VERIFY_AGENT_TOOLS, in
 * verify-loop.ts) genuinely has Bash, and until now the spawned child got
 * `...process.env` wholesale (claude-agent.ts's spawn call) — every real app
 * secret (ZERODB_API_KEY's non-fallback uses, AINATIVE_INTERNAL_API_KEY,
 * DATABASE_URL, session/JWT secrets, etc.) was reachable from that shell, and
 * from there writable straight into the generated, publicly-served file via
 * the same tool call's Write/Edit access. This is NOT the same secret a user
 * could get by inspecting the public API — it is the production service's own
 * credentials.
 *
 * This allowlists what the spawned agent CLI's own process actually needs
 * (OS basics + its own LLM-provider auth, both named above) instead of
 * passing through the full parent environment. It intentionally still
 * includes AWS_BEARER_TOKEN_BEDROCK/BEDROCK_MODEL_ID when Config C is active:
 * the agent needs that credential to make its *own* calls, so this does not
 * fully close the exposure for that one credential specifically — a malicious
 * prompt could still recover it via Bash if the agent complies. It DOES
 * remove every OTHER real secret (DB/internal-API/ZeroDB/etc.) from reach,
 * which is the bulk of the blast radius. MCP server credentials are
 * unaffected either way — they are passed per-server via the --mcp-config
 * JSON's own `env` field (buildAgentMcpWiring below), never inherited from
 * the parent process's env.
 *
 * NOT smoke-tested end to end against a real `claude`/`cody` binary spawn (no
 * such binary/network available in the sandbox this fix was written in) — a
 * human should verify a real headless build still succeeds before merging.
 */
export function pickSafeAgentEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const safe: Record<string, string> = {}
  for (const name of [...SAFE_OS_ENV_NAMES, ...AGENT_OWN_AUTH_ENV_NAMES]) {
    const value = env[name]
    if (value !== undefined) safe[name] = value
  }
  return safe
}

export function getAgentSpawnEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const runtime = getAgentRuntime(env)
  const overrides: Record<string, string> = {}
  if (runtime === 'cody') {
    // Config C (CODY_USE_BEDROCK=1): let cody's OWN Bedrock provider route the
    // call — overriding ANTHROPIC_BASE_URL/KEY here pointed it at the AINative
    // chat proxy, which 400s on the mapped model ("model identifier is
    // invalid", builder#239): the agent NEVER ran on prod and no tool-using
    // trajectories were captured.
    if (isCodyBedrock(env)) return overrides
    // AINative-proxy mode: cody-cli defaults to https://api.ainative.studio;
    // make it explicit so the builder's ANTHROPIC_BASE_URL (if set for Claude)
    // doesn't leak into cody.
    overrides.ANTHROPIC_BASE_URL =
      env.AINATIVE_API_URL || env.CODY_BASE_URL || 'https://api.ainative.studio'
    const key = env.AINATIVE_API_KEY || env.ANTHROPIC_API_KEY || env.ZERODB_API_KEY
    if (key) overrides.ANTHROPIC_API_KEY = key
  }
  return overrides
}

/**
 * Resolve the model name to pass to the agent CLI for the active runtime.
 *
 * The builder defaults the agent model to Claude-Code shorthands like `sonnet`
 * / `opus`. Those work for the `claude` binary, but Cody routes to the AINative
 * proxy, whose enterprise tier rejects `sonnet` (403 permission_error) — every
 * such run then falls back to standard generation and NO Cody trajectory is
 * captured. For the cody runtime we map Anthropic-family shorthands to an
 * AINative-valid coding model (default `kimi-k2.6`, override via CODY_MODEL).
 * NOTE: `kimi-k2` (no minor) is REJECTED by the AINative proxy with HTTP 400
 * "model identifier is invalid" — using it forced a failed primary agent call on
 * every generation (only saved by the Bedrock fallback, adding latency + a
 * flaky-failure window). The valid identifier is `kimi-k2.6`.
 * Models already valid on AINative (e.g. `kimi-k2.6`, `qwen3-coder-flash`) pass
 * through unchanged. The `claude` runtime is untouched.
 */
const _ANTHROPIC_SHORTHANDS = new Set([
  'sonnet', 'opus', 'haiku',
  'claude-sonnet', 'claude-opus', 'claude-haiku', 'claude-opus-latest',
])

export function resolveAgentModel(
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (getAgentRuntime(env) !== 'cody') return model
  // Config C: cody on Bedrock serves the Anthropic family directly — map
  // shorthands to the configured Bedrock model id, NOT to an AINative coding
  // model (kimi-k2.6 → 400 on the proxy; this bypassed the agent entirely).
  if (isCodyBedrock(env)) {
    const bedrockModel = (env.BEDROCK_MODEL_ID || 'us.anthropic.claude-sonnet-4-6').trim()
    if (_ANTHROPIC_SHORTHANDS.has(model.trim().toLowerCase())) return bedrockModel
    return model
  }
  const codyDefault = (env.CODY_MODEL || 'kimi-k2.6').trim()
  // Only remap the Anthropic-family shorthands the AINative tier can't serve;
  // an explicit AINative model name (kimi-k2.6, qwen3-coder-flash, …) is honored.
  if (_ANTHROPIC_SHORTHANDS.has(model.trim().toLowerCase())) return codyDefault
  return model
}

/**
 * Whether the headless agent path is enabled at all. Enabled when either an
 * explicit flag is set (`USE_CLAUDE_AGENT`), or the runtime is `cody` (the
 * AINative harness is safe to use by default since it has no external cost/
 * dependency risk).
 */
export function isAgentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.USE_CLAUDE_AGENT === 'true') return true
  if (getAgentRuntime(env) === 'cody' && env.USE_CODY_AGENT !== 'false') return true
  return false
}

/**
 * Whether the agent may be used as a fallback when the fast path fails. Enabled
 * by `USE_CLAUDE_AGENT_FALLBACK`, `USE_CLAUDE_AGENT`, or the cody runtime.
 */
export function isAgentFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.USE_CLAUDE_AGENT_FALLBACK === 'true') return true
  return isAgentEnabled(env)
}

/**
 * MCP tool wiring for the spawned agent (closes the gap in epic #296 item 3:
 * the epic shipped the MCP client + catalog but the AGENT never received a
 * single MCP server — its tools were only Write/Edit).
 *
 * REALITY CHECK (2026-08-27; CORRECTED #612, 2026-09-11): this comment
 * previously claimed the catalog's hosted HTTP fleet (mcp.ainative.studio/*)
 * "does not exist" — that was WRONG. Re-verified live today via direct curl:
 * mcp.ainative.studio is a real, live, hosted MCP Streamable-HTTP gateway
 * with its OWN dedicated DNS/routing (returns real structured backend JSON
 * from railway-hikari; does NOT fall through to builder's wildcard-subdomain
 * routing at all — see lib/build/deploy.ts's RESERVED_SUBDOMAINS comment for
 * the curl evidence). See lib/build/primitive-catalog.ts's MCP_SERVERS for
 * the corrected, authoritative server-name list.
 *
 * That correction does NOT change what this function actually does: the
 * spawned agent below still gets its MCP tools via STDIO npm packages, not
 * the hosted HTTP gateway. The flagship is `ainative-zerodb-mcp-server` (the
 * 69-tool ZeroDB surface), installed as a direct dependency so the spawn is
 * warm on Railway. The agent gets it via a Claude-Code-compatible stdio
 * --mcp-config, and `mcp__zerodb` extends allowedTools at the server level.
 * Bridging this stdio path to the now-confirmed-live HTTP gateway (via
 * `lib/mcp/ainative-mcp-client.ts`'s `AiNativeMcpClient`) is real, valuable
 * follow-up work, but a bigger architectural change than this pass scoped —
 * left untouched here deliberately.
 *
 * REALITY CHECK (2026-09-05, builder#534 re-scope): the live per-instance MCP
 * HOSTING catalog (GET /api/v1/public/mcp/catalog — a DIFFERENT, working
 * system from the half-deployed shared gateway tracked in core#6953) lists 21
 * real servers. Two more are safely wireable here with env vars this repo
 * already has, same fail-closed bar as ZeroDB:
 *   - `@ainative/browser-mcp` (npm, real, 1.1.3): Browser Agent's own MCP
 *     server. Verified by inspecting the published tarball directly — its
 *     `BROWSER_TOOLS` array (src/tools/browser-tools.js) names 8 real tools
 *     (browser_act, browser_extract, browser_validate, browser_task,
 *     browser_extract_to_table, browser_enrich_memory, browser_batch_extract,
 *     browser_enrich_memory_async), NOT the "6 tools" the package's own
 *     header comment/README claim (stale doc, real array is the source of
 *     truth). It also reads `AINATIVE_API_KEY`/`AINATIVE_API_URL` (optionally
 *     `AINATIVE_USERNAME`/`AINATIVE_PASSWORD`) — the catalog's
 *     `config_template` for this entry (ZERODB_API_KEY/ZERODB_PROJECT_ID) is
 *     WRONG/stale; wiring follows the package's real client code
 *     (src/client/browser-client.js), not the catalog template.
 *   - `zerodb-sequential-thinking-mcp` (npm, real, 0.1.1): persistent
 *     chain-of-thought reasoning. Tool names verified from its own
 *     src/tools.js: sequential_think, sequential_conclude, sequential_resume.
 *     Reads ZERODB_API_KEY/ZERODB_BASE_URL/ZERODB_PROJECT_ID as documented —
 *     it self-provisions a ZeroDB account when they're absent, but we only
 *     wire it here when a real key is already present (same bar as the rest).
 * `ainative-strapi-mcp` is NOT wired: its catalog entry requires a
 * per-company STRAPI_URL/STRAPI_TOKEN this repo has no provisioning story for
 * (same gap as ZeroVoice hit earlier) — deferred, not silently skipped.
 *
 * REALITY CHECK (2026-09-05, builder#555): `@ainative/zeropipeline-mcp` was
 * investigated for the same treatment and is NOT wired — verified live via
 * `npm view`/`npm pack` + extracting the real published tarball, not the
 * issue's claims. Findings that broke the premise:
 *   - The real published version is 0.1.0 (issue claimed 0.2.0).
 *   - The npm package ships NO Node MCP server at all — its entire contents
 *     are `bin/cli.mjs`, a shim that `which`-locates a `zeropipeline-mcp`
 *     binary or shells out to `python3 -m zeropipeline_mcp`. Its own README
 *     says so outright: "thin Node.js shim that spawns the Python
 *     zeropipeline-mcp process ... No Node.js runtime dependencies needed —
 *     it delegates to the Python server." There is no `index.js`/Node entry
 *     file this repo's `existsSync(node_modules/<pkg>/<entryFile>)` +
 *     `command: process.execPath, args: [serverEntry]` spawn contract (see
 *     buildAgentMcpWiring below) can ever satisfy honestly — the real 41-tool
 *     implementation lives entirely in the SEPARATE PyPI package
 *     `zeropipeline-mcp` (Python 3.10+, FastMCP, `zeropipeline_mcp/server.py`
 *     — verified by downloading and reading the actual wheel), and the tool
 *     count itself is 41, not the issue's "30" (includes bulk_create_customers,
 *     bulk_tag_customers, update_customer, get_tag_coverage, enrich_customer,
 *     and 3 luma_* tools the issue's summary omitted entirely).
 *   - This repo (builder-ainative-studio) is Node/Next.js only — no
 *     Dockerfile, no requirements.txt/Pipfile, no Python runtime anywhere in
 *     the deploy path (railway.json is a Node/nixpacks build). There is no
 *     provisioning story for a Python 3.10+ interpreter on the Railway
 *     container, so even installing the npm shim would `existsSync`-pass on
 *     `bin/cli.mjs` while failing at spawn time on every real invocation —
 *     the exact fail-OPEN failure mode (a tool that appears wired but errors
 *     on every call) this file's safety bar exists to prevent, just moved
 *     from account-provisioning risk (the issue's own stated concern) to
 *     process-spawn risk.
 * UPDATE (builder#555, same day): a real Node-native MCP server now ships for
 * ZeroPipeline — `lib/agent/mcp-servers/zeropipeline-mcp-server.mjs`, a
 * genuine from-scratch reimplementation (using the real
 * `@modelcontextprotocol/sdk`) of the same tool surface the Python package
 * exposes, calling ZeroPipeline's real REST API directly (the same
 * `https://pipeline.ainative.studio/api/v1` base `/api/primitive/zeropipeline/`
 * already proxies to). It is a LOCAL FILE in this repo, not an npm package —
 * see the `entry` variant of McpServerSpec below — so its existence check is
 * simpler (`existsSync` on the file itself, not a node_modules lookup) and it
 * ships 13 of the real 35 tools (the prioritized core CRM subset: pipelines,
 * deals, customers, activities, tasks), not the full surface, to keep the
 * initial wiring reviewable. Auth is a flat `ZEROPIPELINE_API_KEY` (AINative
 * bearer token/JWT — see lib/build/zeropipeline.ts), matching the other 3
 * servers' flat-env-var contract rather than the founder-credential-resolution
 * flow the Next.js proxy route uses (this runs as a standalone child process
 * with no access to that credential store).
 *
 * Every server below shares one safety bar: env-gated (real key present),
 * existence-checked (`existsSync` on the installed package's real entry file,
 * or the local server file — a missing package/file fails closed, never
 * throws), and additive to `allowedTools` only when actually wired. A single
 * kill switch (CODY_AGENT_MCP=0) disables ALL servers at once for parity with
 * the pre-existing behavior.
 */

/** One STDIO MCP server this repo can wire into the spawned agent. Entry file
 *  is resolved either from an installed npm package (`pkg` + `entryFile`,
 *  relative to node_modules/<pkg>/) or directly from a local repo file
 *  (`entry`, relative to the repo root) — exactly one of the two is set. */
interface McpServerSpec {
  /** Key under `mcpServers` in the --mcp-config JSON, and the allowedTools name (`mcp__<name>`). */
  name: string
  /** npm package name as installed in node_modules. Mutually exclusive with `entry`. */
  pkg?: string
  /** Entry file relative to the package root (its `main`/`bin` target). Required when `pkg` is set. */
  entryFile?: string
  /** Entry file relative to the repo root, for a server that ships as a local file in THIS repo rather than an npm package. Mutually exclusive with `pkg`/`entryFile`. */
  entry?: string
  /** Env vars to pass to the spawned server process. Return null to skip wiring (e.g. missing required key). */
  buildEnv: (env: NodeJS.ProcessEnv) => Record<string, string> | null
}

const MCP_SERVER_SPECS: McpServerSpec[] = [
  {
    name: 'zerodb',
    pkg: 'ainative-zerodb-mcp-server',
    entryFile: 'index.js',
    buildEnv: (env) => {
      const key = env.ZERODB_API_KEY || env.AINATIVE_API_KEY || ''
      if (!key) return null
      return {
        ZERODB_API_KEY: key,
        ZERODB_API_URL: env.ZERODB_API_URL || 'https://api.ainative.studio',
        ...(env.ZERODB_PROJECT_ID ? { ZERODB_PROJECT_ID: env.ZERODB_PROJECT_ID } : {}),
      }
    },
  },
  {
    name: 'browser-agent',
    pkg: '@ainative/browser-mcp',
    entryFile: 'index.js',
    // Real env contract per the package's own client code (AINATIVE_*, not
    // the catalog's stale ZERODB_* template) — see the REALITY CHECK above.
    buildEnv: (env) => {
      const key = env.AINATIVE_API_KEY || env.ZERODB_API_KEY || ''
      if (!key) return null
      return {
        AINATIVE_API_KEY: key,
        AINATIVE_API_URL: env.AINATIVE_API_URL || 'https://api.ainative.studio',
      }
    },
  },
  {
    name: 'sequential-thinking',
    pkg: 'zerodb-sequential-thinking-mcp',
    entryFile: 'index.js',
    buildEnv: (env) => {
      const key = env.ZERODB_API_KEY || env.AINATIVE_API_KEY || ''
      if (!key) return null
      return {
        ZERODB_API_KEY: key,
        ZERODB_BASE_URL: env.ZERODB_BASE_URL || env.ZERODB_API_URL || 'https://api.ainative.studio',
        ...(env.ZERODB_PROJECT_ID ? { ZERODB_PROJECT_ID: env.ZERODB_PROJECT_ID } : {}),
      }
    },
  },
  {
    // builder#555 — real Node-native ZeroPipeline MCP server, shipped as a
    // local file in this repo (lib/agent/mcp-servers/zeropipeline-mcp-server.mjs),
    // not an npm package (see the UPDATE comment above MCP_SERVER_SPECS).
    // 13-tool prioritized core CRM subset — pipelines, deals, customers,
    // activities, tasks — calling ZeroPipeline's real REST API directly.
    name: 'zeropipeline',
    entry: 'lib/agent/mcp-servers/zeropipeline-mcp-server.mjs',
    // Flat env-var contract matching the real Python package's own client.py
    // (ZEROPIPELINE_API_KEY as an AINative bearer token/JWT — see
    // lib/build/zeropipeline.ts), NOT the founder-credential-resolution flow
    // the Next.js proxy route uses (this runs as a standalone child process
    // with no access to that credential store).
    buildEnv: (env) => {
      const key = env.ZEROPIPELINE_API_KEY || ''
      if (!key) return null
      return {
        ZEROPIPELINE_API_KEY: key,
        ZEROPIPELINE_API_BASE_URL: env.ZEROPIPELINE_API_BASE_URL || env.ZEROPIPELINE_API_URL || 'https://pipeline.ainative.studio/api/v1',
        ...(env.ZEROPIPELINE_AGENT_NAME ? { ZEROPIPELINE_AGENT_NAME: env.ZEROPIPELINE_AGENT_NAME } : {}),
        ...(env.ZEROPIPELINE_AGENT_TYPE ? { ZEROPIPELINE_AGENT_TYPE: env.ZEROPIPELINE_AGENT_TYPE } : {}),
      }
    },
  },
  {
    // #733 (child of #414) — closes the "Cody can provision comms channels
    // but never actually uses them" gap: ZeroVoice number provisioning
    // (#415/#522) and the growth module's own Resend integration
    // (lib/growth/winback-email.ts) were both real and live, but nothing in
    // the agent's own tool-calling loop could invoke either one for a live,
    // provisioned company. Framed as founder/customer OUTREACH tools (share
    // a status update, ask for feedback), not bare send_sms/send_email
    // primitives — see contact_founder_for_feedback / send_project_update_email's
    // own descriptions in the server file. Local repo file (not an npm
    // package), same `entry` variant ZeroPipeline's server uses — it calls
    // THIS app's own /api/build/company-comms + /api/build/company-email
    // routes over HTTP (its own already-correct founder-credential
    // resolution + provisioning checks), never a direct ZeroVoice/Resend
    // call from inside the standalone child process.
    name: 'company-comms',
    entry: 'lib/agent/mcp-servers/company-comms-mcp-server.mjs',
    // No API key gate: unlike the flat-env-var servers above, this server's
    // real auth lives server-side in the routes it calls (founder-credential
    // resolution for SMS/voice; RESEND_API_KEY for email) — those already
    // fail closed with an honest reason when unconfigured, so gating wiring
    // here on an env var would just add a second, redundant check. Always
    // wired (subject to the CODY_AGENT_MCP=0 kill switch below) so a
    // misconfigured environment fails at the TOOL CALL with an honest
    // {ok:false, reason}, not by silently never offering the tool at all.
    buildEnv: (env) => ({
      NEXT_PUBLIC_APP_URL: env.NEXT_PUBLIC_APP_URL || 'https://builder.ainative.studio',
    }),
  },
]

/**
 * Gated OFF only by CODY_AGENT_MCP=0; each server is independently inert
 * (skipped, never throws) when its package isn't installed or its required
 * env vars are absent. Returns configJson: null only when NO server wired.
 */
export function buildAgentMcpWiring(env: NodeJS.ProcessEnv = process.env): {
  configJson: string | null
  allowedTools: string[]
} {
  if ((env.CODY_AGENT_MCP || '').trim() === '0') return { configJson: null, allowedTools: [] }

  const mcpServers: Record<string, unknown> = {}
  const allowedTools: string[] = []

  for (const spec of MCP_SERVER_SPECS) {
    const serverEnv = spec.buildEnv(env)
    if (!serverEnv) continue // required key absent — skip this server, keep checking others
    // Local repo file (spec.entry) or an installed npm package (spec.pkg +
    // spec.entryFile) — exactly one is set per spec.
    const serverEntry = spec.entry
      ? join(process.cwd(), spec.entry)
      : join(process.cwd(), 'node_modules', spec.pkg as string, spec.entryFile as string)
    if (!existsSync(serverEntry)) continue // package/file not present — fail closed for this server only
    mcpServers[spec.name] = {
      type: 'stdio',
      command: process.execPath, // the running node binary — no PATH lookup
      args: [serverEntry],
      env: serverEnv,
    }
    allowedTools.push(`mcp__${spec.name}`)
  }

  if (allowedTools.length === 0) return { configJson: null, allowedTools: [] }
  return { configJson: JSON.stringify({ mcpServers }), allowedTools }
}
