import { describe, it, expect } from 'vitest'
import {
  getAgentRuntime,
  getAgentBinary,
  getAgentSpawnEnv,
  pickSafeAgentEnv,
  isAgentEnabled,
  isAgentFallbackEnabled,
  resolveAgentModel,
  buildAgentMcpWiring,
} from '@/lib/agent/agent-runtime'

const env = (o: Record<string, string | undefined>) => o as NodeJS.ProcessEnv

describe('agent-runtime (#79)', () => {
  describe('getAgentRuntime', () => {
    it('defaults to claude', () => {
      expect(getAgentRuntime(env({}))).toBe('claude')
    })
    it('returns cody when AGENT_RUNTIME=cody (case-insensitive, trimmed)', () => {
      expect(getAgentRuntime(env({ AGENT_RUNTIME: 'cody' }))).toBe('cody')
      expect(getAgentRuntime(env({ AGENT_RUNTIME: '  CODY ' }))).toBe('cody')
    })
    it('returns claude for any other value', () => {
      expect(getAgentRuntime(env({ AGENT_RUNTIME: 'gpt' }))).toBe('claude')
    })
  })

  describe('getAgentBinary', () => {
    it('resolves cody to the local bin path or the bare name', () => {
      const bin = getAgentBinary(env({ AGENT_RUNTIME: 'cody' }))
      // Either the resolved node_modules/.bin/cody path or the bare 'cody'
      expect(bin === 'cody' || bin.endsWith('/.bin/cody')).toBe(true)
    })
    it('maps claude to the bare binary name', () => {
      expect(getAgentBinary(env({}))).toBe('claude')
    })
  })

  describe('getAgentSpawnEnv', () => {
    it('returns no overrides for claude', () => {
      expect(getAgentSpawnEnv(env({}))).toEqual({})
    })
    it('points cody at AINative and passes the key through', () => {
      const out = getAgentSpawnEnv(env({ AGENT_RUNTIME: 'cody', AINATIVE_API_KEY: 'k-123' }))
      expect(out.ANTHROPIC_BASE_URL).toBe('https://api.ainative.studio')
      expect(out.ANTHROPIC_API_KEY).toBe('k-123')
    })
    it('honors AINATIVE_API_URL / CODY_BASE_URL override for cody', () => {
      expect(
        getAgentSpawnEnv(env({ AGENT_RUNTIME: 'cody', AINATIVE_API_URL: 'https://core.local' }))
          .ANTHROPIC_BASE_URL,
      ).toBe('https://core.local')
    })
    it('falls back through key sources', () => {
      expect(
        getAgentSpawnEnv(env({ AGENT_RUNTIME: 'cody', ZERODB_API_KEY: 'z' })).ANTHROPIC_API_KEY,
      ).toBe('z')
    })
    it('omits the key when none is set', () => {
      const out = getAgentSpawnEnv(env({ AGENT_RUNTIME: 'cody' }))
      expect(out.ANTHROPIC_API_KEY).toBeUndefined()
    })
  })

  describe('isAgentEnabled', () => {
    it('true when USE_CLAUDE_AGENT=true', () => {
      expect(isAgentEnabled(env({ USE_CLAUDE_AGENT: 'true' }))).toBe(true)
    })
    it('true for cody runtime by default', () => {
      expect(isAgentEnabled(env({ AGENT_RUNTIME: 'cody' }))).toBe(true)
    })
    it('false for cody when USE_CODY_AGENT=false', () => {
      expect(isAgentEnabled(env({ AGENT_RUNTIME: 'cody', USE_CODY_AGENT: 'false' }))).toBe(false)
    })
    it('false by default (claude runtime, no flag)', () => {
      expect(isAgentEnabled(env({}))).toBe(false)
    })
  })

  describe('isAgentFallbackEnabled', () => {
    it('true when USE_CLAUDE_AGENT_FALLBACK=true', () => {
      expect(isAgentFallbackEnabled(env({ USE_CLAUDE_AGENT_FALLBACK: 'true' }))).toBe(true)
    })
    it('true when the agent is enabled', () => {
      expect(isAgentFallbackEnabled(env({ AGENT_RUNTIME: 'cody' }))).toBe(true)
    })
    it('false by default', () => {
      expect(isAgentFallbackEnabled(env({}))).toBe(false)
    })
  })
})

describe('resolveAgentModel (builder#99 — cody model mapping)', () => {
  it('leaves the model unchanged for the claude runtime', () => {
    expect(resolveAgentModel('sonnet', env({}))).toBe('sonnet')
    expect(resolveAgentModel('sonnet', env({ AGENT_RUNTIME: 'claude' }))).toBe('sonnet')
  })

  // The default MUST be a model identifier the AINative proxy actually accepts.
  // `kimi-k2` (no minor) returns HTTP 400 "model identifier is invalid" in prod,
  // which forced a failed primary agent call on every generation. The valid
  // identifier is `kimi-k2.6` (see PAID_MODEL in chat-ws + model registry).
  it('maps anthropic shorthands to the cody default (kimi-k2.6) under the cody runtime', () => {
    const e = env({ AGENT_RUNTIME: 'cody' })
    expect(resolveAgentModel('sonnet', e)).toBe('kimi-k2.6')
    expect(resolveAgentModel('opus', e)).toBe('kimi-k2.6')
    expect(resolveAgentModel('claude-sonnet', e)).toBe('kimi-k2.6')
  })

  it('honors CODY_MODEL override', () => {
    const e = env({ AGENT_RUNTIME: 'cody', CODY_MODEL: 'qwen3-coder-flash' })
    expect(resolveAgentModel('sonnet', e)).toBe('qwen3-coder-flash')
  })

  it('passes through an explicit AINative model unchanged under cody', () => {
    const e = env({ AGENT_RUNTIME: 'cody' })
    expect(resolveAgentModel('kimi-k2.6', e)).toBe('kimi-k2.6')
    expect(resolveAgentModel('qwen3-coder-flash', e)).toBe('qwen3-coder-flash')
    expect(resolveAgentModel('deepseek-4-flash', e)).toBe('deepseek-4-flash')
  })

  it('is case-insensitive on the shorthand match', () => {
    const e = env({ AGENT_RUNTIME: 'cody' })
    expect(resolveAgentModel('Sonnet', e)).toBe('kimi-k2.6')
    expect(resolveAgentModel(' OPUS ', e)).toBe('kimi-k2.6')
  })
})

// builder#534 (re-scoped): buildAgentMcpWiring now wires THREE real, installed
// stdio MCP servers (ZeroDB, Browser Agent, Sequential Thinking), each
// independently env-gated + existence-checked + fail-closed. These tests run
// against the REAL installed packages in node_modules (ainative-zerodb-mcp-server,
// @ainative/browser-mcp, zerodb-sequential-thinking-mcp) — no fs mocking — so a
// green run here means the packages are actually present at the paths the
// wiring expects, not just that the gating logic is internally consistent.
describe('buildAgentMcpWiring (builder#534 — real multi-server MCP wiring)', () => {
  it('wires all three ZeroDB-family servers (plus company-comms) when a ZeroDB-family key is present and packages are installed', () => {
    const out = buildAgentMcpWiring(env({ ZERODB_API_KEY: 'zk-123' }))
    expect(out.configJson).not.toBeNull()
    expect(out.allowedTools.sort()).toEqual(
      ['mcp__browser-agent', 'mcp__company-comms', 'mcp__sequential-thinking', 'mcp__zerodb'].sort(),
    )
    const parsed = JSON.parse(out.configJson as string)
    expect(Object.keys(parsed.mcpServers).sort()).toEqual(
      ['browser-agent', 'company-comms', 'sequential-thinking', 'zerodb'].sort(),
    )
  })

  it('falls back through AINATIVE_API_KEY for all three ZeroDB-family servers', () => {
    const out = buildAgentMcpWiring(env({ AINATIVE_API_KEY: 'ak-123' }))
    expect(out.allowedTools.sort()).toEqual(
      ['mcp__browser-agent', 'mcp__company-comms', 'mcp__sequential-thinking', 'mcp__zerodb'].sort(),
    )
  })

  it('wires only company-comms with no key at all — #733 server has no key gate, unlike the others', () => {
    const out = buildAgentMcpWiring(env({}))
    expect(out.configJson).not.toBeNull()
    expect(out.allowedTools).toEqual(['mcp__company-comms'])
  })

  it('CODY_AGENT_MCP=0 disables ALL servers at once (single kill switch), including company-comms', () => {
    const out = buildAgentMcpWiring(env({ ZERODB_API_KEY: 'zk-123', CODY_AGENT_MCP: '0' }))
    expect(out.configJson).toBeNull()
    expect(out.allowedTools).toEqual([])
  })

  it('zerodb server env includes ZERODB_API_URL default and passes through ZERODB_PROJECT_ID', () => {
    const out = buildAgentMcpWiring(
      env({ ZERODB_API_KEY: 'zk-123', ZERODB_PROJECT_ID: 'proj-1' }),
    )
    const parsed = JSON.parse(out.configJson as string)
    expect(parsed.mcpServers.zerodb.env).toEqual({
      ZERODB_API_KEY: 'zk-123',
      ZERODB_API_URL: 'https://api.ainative.studio',
      ZERODB_PROJECT_ID: 'proj-1',
    })
  })

  it('browser-agent server gets the AINATIVE_* env contract, not the catalog\'s stale ZERODB_* template', () => {
    const out = buildAgentMcpWiring(env({ ZERODB_API_KEY: 'zk-123' }))
    const parsed = JSON.parse(out.configJson as string)
    expect(parsed.mcpServers['browser-agent'].env).toEqual({
      AINATIVE_API_KEY: 'zk-123',
      AINATIVE_API_URL: 'https://api.ainative.studio',
    })
  })

  it('sequential-thinking server env includes ZERODB_BASE_URL and honors ZERODB_PROJECT_ID', () => {
    const out = buildAgentMcpWiring(
      env({ ZERODB_API_KEY: 'zk-123', ZERODB_PROJECT_ID: 'proj-1' }),
    )
    const parsed = JSON.parse(out.configJson as string)
    expect(parsed.mcpServers['sequential-thinking'].env).toEqual({
      ZERODB_API_KEY: 'zk-123',
      ZERODB_BASE_URL: 'https://api.ainative.studio',
      ZERODB_PROJECT_ID: 'proj-1',
    })
  })

  it('every wired server spawns via process.execPath (no PATH lookup) with a stdio type', () => {
    const out = buildAgentMcpWiring(env({ ZERODB_API_KEY: 'zk-123' }))
    const parsed = JSON.parse(out.configJson as string)
    for (const name of ['zerodb', 'browser-agent', 'sequential-thinking']) {
      expect(parsed.mcpServers[name].type).toBe('stdio')
      expect(parsed.mcpServers[name].command).toBe(process.execPath)
      expect(Array.isArray(parsed.mcpServers[name].args)).toBe(true)
      expect(parsed.mcpServers[name].args[0]).toMatch(/node_modules.*index\.js$/)
    }
  })

  // builder#555 (re-scoped): a real Node-native ZeroPipeline MCP server now
  // ships as a local file in this repo (lib/agent/mcp-servers/zeropipeline-mcp-server.mjs)
  // — a genuine reimplementation calling ZeroPipeline's real REST API
  // directly, NOT the broken `@ainative/zeropipeline-mcp` npm shim (still
  // correctly unwired — see the REALITY CHECK comment above MCP_SERVER_SPECS).
  // These tests run against the REAL local file, existence-checked like the
  // other three servers.
  describe('ZeroPipeline wiring (builder#555 — real Node-native server)', () => {
    it('wires zeropipeline when ZEROPIPELINE_API_KEY is present and the local server file exists', () => {
      const out = buildAgentMcpWiring(env({ ZEROPIPELINE_API_KEY: 'zp-123' }))
      expect(out.allowedTools).toContain('mcp__zeropipeline')
      const parsed = JSON.parse(out.configJson as string)
      expect(parsed.mcpServers.zeropipeline).toBeDefined()
    })

    it('is independent of the ZeroDB-family key — wires with ONLY ZEROPIPELINE_API_KEY set (plus company-comms, which has no key gate)', () => {
      const out = buildAgentMcpWiring(env({ ZEROPIPELINE_API_KEY: 'zp-123' }))
      expect(out.allowedTools.sort()).toEqual(['mcp__company-comms', 'mcp__zeropipeline'].sort())
    })

    it('does not wire zeropipeline when ZEROPIPELINE_API_KEY is absent, even with other keys present', () => {
      const out = buildAgentMcpWiring(env({ ZERODB_API_KEY: 'zk-123' }))
      expect(out.allowedTools).not.toContain('mcp__zeropipeline')
    })

    it('env includes the default ZEROPIPELINE_API_BASE_URL and omits optional agent headers when unset', () => {
      const out = buildAgentMcpWiring(env({ ZEROPIPELINE_API_KEY: 'zp-123' }))
      const parsed = JSON.parse(out.configJson as string)
      expect(parsed.mcpServers.zeropipeline.env).toEqual({
        ZEROPIPELINE_API_KEY: 'zp-123',
        ZEROPIPELINE_API_BASE_URL: 'https://pipeline.ainative.studio/api/v1',
      })
    })

    it('honors a ZEROPIPELINE_API_BASE_URL / ZEROPIPELINE_API_URL override and passes through agent headers', () => {
      const out = buildAgentMcpWiring(
        env({
          ZEROPIPELINE_API_KEY: 'zp-123',
          ZEROPIPELINE_API_URL: 'https://staging.pipeline.example.com/api/v1',
          ZEROPIPELINE_AGENT_NAME: 'cody',
          ZEROPIPELINE_AGENT_TYPE: 'coding-agent',
        }),
      )
      const parsed = JSON.parse(out.configJson as string)
      expect(parsed.mcpServers.zeropipeline.env).toEqual({
        ZEROPIPELINE_API_KEY: 'zp-123',
        ZEROPIPELINE_API_BASE_URL: 'https://staging.pipeline.example.com/api/v1',
        ZEROPIPELINE_AGENT_NAME: 'cody',
        ZEROPIPELINE_AGENT_TYPE: 'coding-agent',
      })
    })

    it('ZEROPIPELINE_API_BASE_URL takes precedence over ZEROPIPELINE_API_URL', () => {
      const out = buildAgentMcpWiring(
        env({
          ZEROPIPELINE_API_KEY: 'zp-123',
          ZEROPIPELINE_API_BASE_URL: 'https://base-wins.example.com',
          ZEROPIPELINE_API_URL: 'https://url-loses.example.com',
        }),
      )
      const parsed = JSON.parse(out.configJson as string)
      expect(parsed.mcpServers.zeropipeline.env.ZEROPIPELINE_API_BASE_URL).toBe('https://base-wins.example.com')
    })

    it('spawns via process.execPath with a stdio type, entry resolved from the repo root (not node_modules)', () => {
      const out = buildAgentMcpWiring(env({ ZEROPIPELINE_API_KEY: 'zp-123' }))
      const parsed = JSON.parse(out.configJson as string)
      expect(parsed.mcpServers.zeropipeline.type).toBe('stdio')
      expect(parsed.mcpServers.zeropipeline.command).toBe(process.execPath)
      expect(parsed.mcpServers.zeropipeline.args[0]).toMatch(/lib\/agent\/mcp-servers\/zeropipeline-mcp-server\.mjs$/)
      expect(parsed.mcpServers.zeropipeline.args[0]).not.toMatch(/node_modules/)
    })

    it('CODY_AGENT_MCP=0 disables zeropipeline along with every other server', () => {
      const out = buildAgentMcpWiring(env({ ZEROPIPELINE_API_KEY: 'zp-123', CODY_AGENT_MCP: '0' }))
      expect(out.allowedTools).toEqual([])
      expect(out.configJson).toBeNull()
    })

    it('wires alongside the other servers when all keys are present (company-comms always wires)', () => {
      const out = buildAgentMcpWiring(env({ ZERODB_API_KEY: 'zk-123', ZEROPIPELINE_API_KEY: 'zp-123' }))
      expect(out.allowedTools.sort()).toEqual(
        ['mcp__browser-agent', 'mcp__company-comms', 'mcp__sequential-thinking', 'mcp__zerodb', 'mcp__zeropipeline'].sort(),
      )
    })
  })

  // #733 — company-comms wires Cody's own founder/customer-outreach tools
  // (contact_founder_for_feedback / send_project_update_email) into the
  // agent loop. Unlike the other local-file server (zeropipeline), it has NO
  // API-key gate: its real auth lives server-side in the /api/build/
  // company-comms + /api/build/company-email routes it calls over HTTP, so
  // it's always wired (subject only to the CODY_AGENT_MCP=0 kill switch).
  describe('company-comms MCP server (#733)', () => {
    it('wires unconditionally — no required env key', () => {
      const out = buildAgentMcpWiring(env({}))
      expect(out.allowedTools).toContain('mcp__company-comms')
    })

    it('resolves to the local repo file, not a node_modules package', () => {
      const out = buildAgentMcpWiring(env({}))
      const parsed = JSON.parse(out.configJson as string)
      expect(parsed.mcpServers['company-comms'].type).toBe('stdio')
      expect(parsed.mcpServers['company-comms'].command).toBe(process.execPath)
      expect(parsed.mcpServers['company-comms'].args[0]).toMatch(/lib\/agent\/mcp-servers\/company-comms-mcp-server\.mjs$/)
      expect(parsed.mcpServers['company-comms'].args[0]).not.toMatch(/node_modules/)
    })

    it('passes NEXT_PUBLIC_APP_URL through, defaulting to the production builder host', () => {
      const out = buildAgentMcpWiring(env({}))
      const parsed = JSON.parse(out.configJson as string)
      expect(parsed.mcpServers['company-comms'].env.NEXT_PUBLIC_APP_URL).toBe('https://builder.ainative.studio')
    })

    it('honors an explicit NEXT_PUBLIC_APP_URL override', () => {
      const out = buildAgentMcpWiring(env({ NEXT_PUBLIC_APP_URL: 'https://staging.example.com' }))
      const parsed = JSON.parse(out.configJson as string)
      expect(parsed.mcpServers['company-comms'].env.NEXT_PUBLIC_APP_URL).toBe('https://staging.example.com')
    })

    it('CODY_AGENT_MCP=0 disables company-comms along with every other server', () => {
      const out = buildAgentMcpWiring(env({ CODY_AGENT_MCP: '0' }))
      expect(out.allowedTools).not.toContain('mcp__company-comms')
    })
  })

  // builder#2748 — a company build prompt was found instructing the agent to
  // `printenv` / read /proc/self/environ and embed the output in the
  // rendered page. The verify/repair pass genuinely has Bash
  // (VERIFY_AGENT_TOOLS), and the spawned child used to inherit
  // `...process.env` wholesale — every real app secret was reachable from
  // that shell. pickSafeAgentEnv allowlists only OS basics + the agent's own
  // LLM-provider auth.
  describe('pickSafeAgentEnv (secret-exposure fix)', () => {
    const REAL_APP_SECRETS = {
      ZERODB_API_KEY: 'zdb-secret',
      AINATIVE_INTERNAL_API_KEY: 'internal-secret',
      DATABASE_URL: 'postgres://user:pw@host/db',
      ZEROPIPELINE_API_KEY: 'zp-secret',
      STRIPE_SECRET_KEY: 'sk_live_secret',
      JWT_SECRET: 'jwt-secret',
      NEXTAUTH_SECRET: 'nextauth-secret',
    }

    it('strips real app secrets the agent has no legitimate reason to see', () => {
      const out = pickSafeAgentEnv(env(REAL_APP_SECRETS))
      for (const key of Object.keys(REAL_APP_SECRETS)) {
        expect(out).not.toHaveProperty(key)
      }
    })

    it('keeps OS-level vars the spawned process needs to run at all', () => {
      const out = pickSafeAgentEnv(env({ PATH: '/usr/bin', HOME: '/root', ...REAL_APP_SECRETS }))
      expect(out.PATH).toBe('/usr/bin')
      expect(out.HOME).toBe('/root')
    })

    it('keeps the agent\'s own LLM-provider auth for every runtime config', () => {
      const out = pickSafeAgentEnv(env({
        ANTHROPIC_API_KEY: 'ant-key',
        AINATIVE_API_KEY: 'ainative-key',
        AWS_BEARER_TOKEN_BEDROCK: 'bedrock-bearer',
        BEDROCK_MODEL_ID: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
        CODY_USE_BEDROCK: '1',
        AGENT_RUNTIME: 'cody',
        ...REAL_APP_SECRETS,
      }))
      expect(out.ANTHROPIC_API_KEY).toBe('ant-key')
      expect(out.AINATIVE_API_KEY).toBe('ainative-key')
      expect(out.AWS_BEARER_TOKEN_BEDROCK).toBe('bedrock-bearer')
      expect(out.BEDROCK_MODEL_ID).toBe('us.anthropic.claude-sonnet-4-5-20250929-v1:0')
      expect(out.CODY_USE_BEDROCK).toBe('1')
      expect(out.AGENT_RUNTIME).toBe('cody')
    })

    it('omits a var entirely rather than passing an empty/undefined value', () => {
      const out = pickSafeAgentEnv(env({}))
      expect(out).not.toHaveProperty('DATABASE_URL')
      expect(out).not.toHaveProperty('ANTHROPIC_API_KEY')
    })

    it('does not change getAgentSpawnEnv\'s own override contract (still just overrides, not a full env)', () => {
      // Merge order at the real call site is ...pickSafeAgentEnv(), ...getAgentSpawnEnv() —
      // getAgentSpawnEnv's cody-proxy ANTHROPIC_API_KEY fallback (which can read
      // ZERODB_API_KEY from the REAL process.env, independent of the allowlist)
      // must still win.
      const realEnv = env({ AGENT_RUNTIME: 'cody', ZERODB_API_KEY: 'zdb-secret' })
      const merged = { ...pickSafeAgentEnv(realEnv), ...getAgentSpawnEnv(realEnv) }
      expect(merged.ANTHROPIC_API_KEY).toBe('zdb-secret')
    })
  })
})
