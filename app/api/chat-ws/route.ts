import { NextRequest } from 'next/server'
import { getToken } from 'next-auth/jwt'
import OpenAI from 'openai'
import { nanoid } from 'nanoid'
import * as Sentry from '@sentry/nextjs'
import { verifyAndEnhancePrompt } from '@/lib/component-verifier'
import { PROFESSIONAL_SYSTEM_PROMPT } from '@/lib/professional-prompt'
import { codegenCompositionBlock, selectPrimitives } from '@/lib/build/primitive-catalog'
import { dataModelContextBlock } from '@/lib/build/data-model-context'
import { multiFileEmphasis, multiFileUserDirective, ideaWarrantsMultiFile } from '@/lib/build/multifile-emphasis'
import { enhancePromptWithMockData } from '@/lib/mock-data-generator'
import { updatePreviewPartial, storePreview, getChatDataDurable } from '@/lib/preview-store'
import { validateGeneratedCode } from '@/lib/code-validator'
import { validateOutput, validateFileImports } from '@/lib/build/output-validator'
import { hasDefaultExport } from '@/lib/component-detector'
import { buildValidationFallbackComponent } from '@/lib/validation-fallback'
import { runValidationRetryLoop, buildRepairPrompt, extractErrorWindow } from '@/lib/generation-retry'
import { checkObedience, buildObediencePrompt, narrowToPrimitiveComplianceOnly, evaluatePrimitiveComplianceRetry, findPrimitiveComplianceGaps, narrowToVisitorTrackingOnly, evaluateVisitorTrackingRetry } from '@/lib/build/obedience-gate'
import { traceComplianceRetry } from '@/lib/build/primitive-compliance-trace'
import { buildRagContext } from '@/lib/build/rag-context'
import { shouldDecompose, buildDecompositionPrompt, buildFixAndDecomposePrompt } from '@/lib/build/decomposition'
import { selectModelForComplexity, modelSelectionReport } from '@/lib/build/model-select'
import { recallPastPerformance, storeGenerationMemory, relateEntityToPrimitives } from '@/lib/agent/zeromemory'
import { resolveAppByChatId } from '@/lib/build/app-registry'
import { chatScopeKey } from '@/lib/build/chat-store'
import { createTask, listTasks } from '@/lib/build/task-store'
import { openIssueForNewTask } from '@/lib/build/task-resolver'
import { buildVerifyPrompt, buildVerifyAgentOptions } from '@/lib/agent/verify-loop'
import { getWorktreeTestFailure, clearWorktreeTestResult } from '@/lib/agent/test-runner'
import { GenerationCheckpoint, resolveDegradation } from '@/lib/generation-checkpoint'
import { stripGradients } from '@/lib/gradient-blocker'
import { fetchContextualImages, formatImagesForPrompt, getFallbackImages } from '@/lib/services/unsplash.service'
import { extractComponentCode } from '@/lib/agent/component-generation-tool'
import { recordComponent, formatDesignMemoryForPrompt } from '@/lib/build/design-memory'
import { runOrchestratorAgent } from '@/lib/agent/subagents'
import { useSubagents as resolveUseSubagents } from '@/lib/agent/generation-mode'
import { parsePRDForBuildSteps } from '@/lib/prd-parser'
import { analyzeComplexity, augmentPRDAnalysisForChunking, getComplexityReport } from '@/lib/agent/complexity-analyzer'
import { createChunkPlan, getChunkPlanSummary } from '@/lib/agent/chunk-planner'
import { executeChunkPlan, getGenerationSummary } from '@/lib/agent/multi-pass-generator'
import { mergeChunks, getMergeSummary } from '@/lib/agent/chunk-merger'
import { generateAINativeFileSet } from '@/lib/ainative-file-generator'
import { selectTheme, formatThemeForPrompt, applyThemeToPrompt, themeFromDesignSystem, formatDesignSystemExtras, googleFontsUrl } from '@/lib/theme-system'
import { getDesignSystem } from '@/lib/design-systems/catalog'
import { tokensFromDesignSystem, formatTokensForPrompt } from '@/lib/services/design-tokens.service'
import { checkDesignConformance } from '@/lib/build/design-conformance'
import { parseMultiFileOutput } from '@/lib/multi-file-parser'
import { shouldUseSandpack } from '@/lib/build/preview-engine'
import { storeFiles as storeFilesV2 } from '@/lib/preview-store-v2'
import { recordBuildCost, buildCostEntryFromTokenUsage } from '@/lib/build/build-cost-ledger'
import { logModelConfiguration } from '@/lib/config/model-validator'
import { isClaudeAgentEnabled, isClaudeAgentFallbackEnabled, runHeadlessAgent } from '@/lib/agent/claude-agent'
import { cleanupWorktree } from '@/lib/agent/worktree-manager'
import { logAgentRun } from '@/lib/services/agent-runs.service'
import { isQuotaError, QUOTA_USER_MESSAGE } from '@/lib/quota-error'
import { isCapacityExhaustedError, makeCapacityExhaustedError, CAPACITY_USER_MESSAGE } from '@/lib/capacity-error'
import { getBedrockClient, isBedrockEnabled } from '@/lib/bedrock-client'
import { getAinativeApiKey } from '@/lib/build/env-keys'
import { applyChatBudget } from '@/lib/build/context-budget-chat'
import {
  registerInFlightGeneration,
  unregisterInFlightGeneration,
  installShutdownFlushHandler,
} from '@/lib/generation-shutdown-flush'

// Log model configuration on first module load
logModelConfiguration()

// Use Meta API ONLY when explicitly enabled via USE_META_API=true
// Default to AINative API which is more reliable
const isLocal = process.env.USE_META_API === 'true'

// Meta Llama API client (for local development / benchmarking)
const metaClient = new OpenAI({
  apiKey: process.env.META_API_KEY || '',
  baseURL: process.env.META_BASE_URL || 'https://api.llama.com/compat/v1',
  // #383: these are the FALLBACK paths (primary is lib/bedrock-client.ts's
  // hand-rolled fetch client, which already has zero retries) — the OpenAI
  // SDK retries 429/5xx up to 2x by default, which can stack latency under
  // concurrent load exactly like lib/build/claude-completion.ts's Anthropic
  // client did before its own maxRetries:0 fix earlier this session.
  maxRetries: 0,
})

// AINative API client
// Use AINATIVE_API_URL to override (e.g. for direct core access)
const ainativeBaseURL = (process.env.AINATIVE_API_URL || 'https://api.ainative.studio') + '/v1'
const ainativeClient = new OpenAI({
  apiKey: getAinativeApiKey(),
  baseURL: ainativeBaseURL,
  maxRetries: 0,
})

// Get the appropriate client based on environment
function getLLMClient(): OpenAI {
  return isLocal ? metaClient : ainativeClient
}

// Model strategy (updated 2026-08-18 — Config C: Amazon Bedrock primary):
// PRIMARY: Claude Sonnet 4.5 via Amazon Bedrock (CODY_USE_BEDROCK=1 + bearer token)
// SECONDARY: Claude Sonnet 4.5 via direct Anthropic API (sk-ant- key)
// FALLBACK: ministral-14b via AINative (free, fast, limited context)
const USE_BEDROCK = isBedrockEnabled()
// "Claude direct" is available when Bedrock is on OR a real Anthropic key is set.
// Both expose a Claude-family .messages.create() client (see getPrimaryClaudeClient).
const USE_CLAUDE_DIRECT = USE_BEDROCK || !!(process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.startsWith('sk-ant-'))
// CRITICAL: the Anthropic key only has Sonnet 4.5 access — the old
// 'claude-sonnet-4-20250514' ID 404s, silently forcing every generation onto the
// gpt-oss-20b fallback (mislabeled as claude). Use the working ID, env-overridable.
// #887: a stale CLAUDE_MODEL can recur with a different ID and nothing would
// catch it except another live incident — GET /api/health?model=1 (backed by
// lib/config/claude-model-smoketest.ts) makes a real, minimal probe call
// against this exact ID and reports a mismatch/failure instead of relying on
// this comment to warn future readers.
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-4-5-20250929'
const DEFAULT_MODEL = USE_CLAUDE_DIRECT ? CLAUDE_MODEL : (process.env.DEFAULT_MODEL || 'ministral-14b')
const PAID_MODEL = process.env.PAID_MODEL || 'kimi-k2.6'

// #1253: the primary Claude/Bedrock codegen call below had NO timeout at all —
// the exact same hang this repo already diagnosed and fixed once before, in
// lib/build/claude-completion.ts's completeText() ("Bedrock has no built-in
// timeout option; the Anthropic SDK's default is effectively unbounded for
// this use"). There, a hung call left a DocumentsPanel "Generating…" stuck
// forever with no error. Here, the same unbounded call is the PRIMARY app
// codegen path — a hang leaves the SSE stream open with zero further events,
// which is exactly the live symptom reported against builder.ainative.studio:
// chat-ws returns 200 (headers), the stream never closes, and the Preview
// artifact never leaves "Cody is building your app…" with no error surfaced
// anywhere. Bounded via Promise.race (provider-agnostic, same fix shape as
// completeText) so a stalled call always falls through to the AINative
// fallback chain below instead of hanging the whole generation indefinitely.
const PRIMARY_CLAUDE_TIMEOUT_MS = Number(process.env.PRIMARY_CLAUDE_TIMEOUT_MS || 120_000)

// #1299: the auto-retry/repair loop's AINative `generate()` callback (below,
// in the POST handler) had no timeout either — runValidationRetryLoop has no
// bound of its own around the callback it's given, so a hung call here stuck
// the whole repair loop (and the SSE stream) indefinitely, same symptom class
// as #1253. Sized smaller than PRIMARY_CLAUDE_TIMEOUT_MS since this call's
// max_tokens (8192) is half the primary call's ceiling.
const REPAIR_RETRY_TIMEOUT_MS = Number(process.env.REPAIR_RETRY_TIMEOUT_MS || 90_000)

// Direct Anthropic-API client — lazy initialized on first use.
let anthropicClient: any = null
function getAnthropicDirectClient() {
  if (anthropicClient) return anthropicClient
  // Benign/expected: no direct-Anthropic key configured (e.g. Bedrock-only
  // deploys). Not an alert-worthy failure — distinct from the SDK import
  // failure below, which IS unexpected and should be visible in prod data.
  if (!(process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.startsWith('sk-ant-'))) return null
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Anthropic = require('@anthropic-ai/sdk').default || require('@anthropic-ai/sdk')
    anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 })
    console.log('✅ Anthropic (direct API) client initialized for Claude Sonnet 4.5')
    return anthropicClient
  } catch (e: any) {
    // #888: this used to be a plain console.warn with no way to tell "SDK
    // genuinely missing" apart from any other null-return reason in prod
    // data. Combined with #886 (no persisted cost ledger), there was no
    // signal for how often Builder falls through past its secondary tier
    // (direct Anthropic) to core's tertiary fallback. Emit a Sentry event
    // tagged with a distinguishable reason code (same captureMessage
    // pattern already used for output-validation failures in this file)
    // so fallback frequency from this specific cause is queryable/alertable.
    console.warn('⚠️ @anthropic-ai/sdk not available, falling back to AINative:', e?.message?.slice(0, 200))
    Sentry.captureMessage('build/chat-ws anthropic direct client unavailable: sdk import failed', {
      level: 'warning',
      tags: { reason: 'anthropic_sdk_import_failed', fallbackTier: 'ainative' },
      extra: { error: e?.message?.slice(0, 500), stack: e?.stack?.slice(0, 1000) },
    })
    return null
  }
}

/**
 * Resolve the primary Claude-family client. When Config C is on
 * (CODY_USE_BEDROCK=1 + bearer token) this is the Amazon Bedrock client;
 * otherwise it's the direct Anthropic API client. Both expose the same
 * `.messages.create()` surface, so the call site is provider-agnostic.
 * Returns { client, provider, model } or null when no Claude path is available.
 */
function getPrimaryClaudeClient(): { client: any; provider: 'bedrock' | 'anthropic'; model: string } | null {
  const bedrock = getBedrockClient()
  if (bedrock) {
    return { client: bedrock, provider: 'bedrock', model: bedrock.modelId }
  }
  const direct = getAnthropicDirectClient()
  if (direct) {
    return { client: direct, provider: 'anthropic', model: CLAUDE_MODEL }
  }
  return null
}

/**
 * Run a bounded secondary LLM pass (obedience re-prompt, decomposition, verify fix)
 * on the PRIMARY Claude client via .messages.create(). Critical: the secondary passes
 * previously called ainativeClient.chat.completions.create({ model: DEFAULT_MODEL }),
 * but when Bedrock is primary DEFAULT_MODEL is a Claude ID the AINative OpenAI proxy
 * does NOT serve → every secondary pass 500'd (obedience + decomposition silently
 * failed, so aikit/multiFile never improved). Route them through the same Claude path
 * as the main gen; fall back to the AINative proxy with a model it actually has.
 * Returns the text content, or '' on failure. Never throws.
 */
async function runClaudePass(system: string, user: string, maxTokens = 16000, modelOverride?: string): Promise<string> {
  const primary = getPrimaryClaudeClient()
  if (primary?.client) {
    try {
      // On Bedrock, use the caller's model (the same tier the gen used) so a complex
      // app's repair stays on the strong model instead of the cheaper default (#306).
      const model = (primary.provider === 'bedrock' && modelOverride) ? modelOverride : primary.model
      const call = primary.client.messages.create({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: user }],
      })
      // Same bug class as #1253/#1266/#1268: this repair/decomposition pass had
      // no timeout at all, so a hung upstream call here left the obedience-gate
      // retry loop (and the SSE stream it's part of) stuck indefinitely instead
      // of falling through to the AINative fallback below. Bound it the same way.
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('RUN_CLAUDE_PASS_TIMEOUT')), PRIMARY_CLAUDE_TIMEOUT_MS)
      })
      const resp: any = await Promise.race([call, timeout])
      return (resp.content || [])
        .filter((b: any) => b.type === 'text')
        .map((b: any) => b.text)
        .join('\n')
    } catch (err: any) {
      console.warn('[runClaudePass] primary Claude failed, trying AINative fallback:', err?.message?.slice(0, 80))
    }
  }
  // Fallback: AINative OpenAI-compatible proxy with a model it actually serves.
  // 'nous-coder' is FULLY DEPRECATED, no upstream at all (core's registry
  // hard-fails it — confirmed live during #360 investigation).
  //
  // #1819: a SINGLE hardcoded fallback model here is not resilient enough —
  // confirmed live, 2026-11-04, same incident class as #1813 (the
  // generateChunk sibling this function doesn't share code with): a real
  // "Saltmarsh" e-commerce generation shipped with its ZeroCommerce
  // primitive-compliance gap still open specifically because EVERY
  // primitive-compliance repair attempt hit this exact fallback — hardcoded
  // to qwen-coder-32b — while that model was returning "503 status code (no
  // body)" on every call (the same outage #1813 fixed for generateChunk).
  // Rotate through STANDARD_FALLBACKS (qwen-coder-32b, gpt-oss-20b,
  // ministral-14b, in that already-proven-safer order) instead of a single
  // hardcoded model, so one model's outage can no longer defeat the
  // obedience-repair / primitive-compliance retry loop on its own.
  for (const fallbackModel of [process.env.DEFAULT_MODEL, ...STANDARD_FALLBACKS].filter(
    (m, i, arr): m is string => !!m && arr.indexOf(m) === i,
  )) {
    try {
      // #1299: this fallback itself had no timeout — a hang here (after the
      // primary Claude call above already failed/timed out) still stalled
      // the obedience-gate retry loop indefinitely with nothing left to
      // fall back to. Bound it the same way as the primary call just above.
      const res = await ainativeClient.chat.completions.create(
        {
          model: fallbackModel,
          max_tokens: maxTokens,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        },
        { signal: AbortSignal.timeout(PRIMARY_CLAUDE_TIMEOUT_MS) },
      )
      return res.choices?.[0]?.message?.content || ''
    } catch (err: any) {
      console.warn(`[runClaudePass] AINative fallback (${fallbackModel}) failed:`, err?.message?.slice(0, 80))
    }
  }
  return ''
}

/**
 * Line indices (0-based) of `code` that sit INSIDE a still-open backtick
 * template literal or block comment carried over from an earlier line,
 * rather than at top level — same helper shape as sandbox-builder.ts's and
 * multi-file-parser.ts's `linesInsideMultilineConstruct` (#1933/#1939
 * class). A single/double-quoted string or a `//` line comment can't
 * contain a literal newline in valid JS, so only these two multi-line
 * constructs can hide an embedded line this way.
 */
/**
 * #2034/#2053/#2057-class guard: true when the `'`/`"` at `idx` can be
 * ruled out as a real string-literal opener — either a JSX-text
 * contraction ("we're") immediately after a word character, or one whose
 * only candidate close (per the already-computed `end`, -1 if none) is
 * past a line break (a real single/double-quoted JS string can never
 * contain a raw newline). See lib/build/bracket-scanner.ts's
 * resolveStringOpen for the canonical write-up of both cases. Without
 * this, the quote branch below jumps `i` to whatever same-quote character
 * happens to appear next — possibly straight past the real backtick/block-
 * comment open it should have registered as a multi-line construct — so a
 * decoy FILE-marker-shaped line genuinely hidden inside one is wrongly
 * read as a real marker by hasRealFileMarker.
 */
function isFakeStringOpen(code: string, idx: number, quote: string, end: number): boolean {
  const prev = code[idx - 1]
  if (quote === "'" && prev !== undefined && /[A-Za-z0-9_$]/.test(prev)) return true
  const nl = code.indexOf('\n', idx)
  if (end === -1) return nl !== -1
  return nl !== -1 && nl < end
}

function linesInsideMultilineConstruct(code: string): Set<number> {
  const inside = new Set<number>()
  const markSpan = (from: number, to: number, line: number): number => {
    for (let j = from; j < to; j++) if (code[j] === '\n') { line++; inside.add(line) }
    return line
  }
  let line = 0
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '\\') { i += 2; continue }
    if (ch === '"' || ch === "'") {
      let j = i + 1
      while (j < code.length && code[j] !== ch) { if (code[j] === '\\') j++; j++ }
      const end = j < code.length ? j : -1
      if (isFakeStringOpen(code, i, ch, end)) { i++; continue }
      i = end === -1 ? code.length : end + 1
      continue
    }
    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i)
      i = end === -1 ? code.length : end
      continue
    }
    if (ch === '`') {
      let j = i + 1
      while (j < code.length && code[j] !== '`') { if (code[j] === '\\') j++; j++ }
      const stop = j >= code.length ? code.length : j + 1
      line = markSpan(i, stop, line)
      i = stop
      continue
    }
    if (ch === '/' && next === '*') {
      const closeIdx = code.indexOf('*/', i + 2)
      const stop = closeIdx === -1 ? code.length : closeIdx + 2
      line = markSpan(i, stop, line)
      i = stop
      continue
    }
    if (ch === '\n') { line++; i++; continue }
    i++
  }
  return inside
}

/**
 * Whether `code` really contains a `// --- FILE: path --- ` multi-file
 * marker on a real top-level line, rather than merely mentioning the
 * convention inside an earlier line's own open backtick template literal
 * or block comment. This file's 5 isMultiFile/multi/usedMultiFile call
 * sites all used to `.test()` the unmasked raw string directly — the same
 * decoy class #1933/#1945/#1962/#1977/#1978 independently found and fixed
 * in this codebase's other FILE-marker scans. A model-written comment or
 * template literal that merely documents this project's own marker
 * convention (an ordinary thing to generate when the idea is itself a
 * docs/code-sharing product) was mistaken for a real marker, flipping
 * single-file content to "multi-file" and sending the wrong follow-up
 * retry prompt / wrongly rejecting a valid single-file candidate.
 */
function hasRealFileMarker(code: string): boolean {
  const hidden = linesInsideMultilineConstruct(code)
  const lines = code.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!hidden.has(i) && /\/\/\s*---\s*FILE:/.test(lines[i])) return true
  }
  return false
}

/**
 * Real gap found live (issue #624, Meridian real-product build, 2026-09-10):
 * the general obedience-repair pass adopts its result if ANY dimension
 * improved (AIKit hand-rolling fixed, say) even when the primitive-
 * compliance gap — the dimension that most defines whether a real product
 * actually DOES what its idea describes — is still wide open. Confirmed
 * live: a repair pass correctly fixed a hand-rolled AIKitHeader but left
 * "ZeroPipeline, ZeroVoice, ZeroMemory never called" completely unresolved,
 * and the general "improved on ANY dimension" check adopted it anyway.
 *
 * This is a SEPARATE, targeted retry loop that runs AFTER the general
 * repair pass, ONLY when primitiveComplianceGaps is still non-empty — it
 * re-prompts with ONLY that gap (via a narrowed ObedienceResult, so
 * buildObediencePrompt emits nothing but the primitive instructions),
 * bounded to a small number of focused attempts so a stubborn generation
 * can't loop forever. Adopts a candidate only when it's still valid AND the
 * primitive gap has shrunk — never regresses a working app to chase full
 * compliance.
 */
async function closePrimitiveComplianceGap(
  code: string,
  message: string,
  validRole: Parameters<typeof checkObedience>[2],
  obedienceOptions: Parameters<typeof checkObedience>[3],
  selectedGenModel: string | undefined,
  // #624 follow-up: chatId + branch are for durable tracing ONLY (see
  // lib/build/primitive-compliance-trace.ts's doc comment) — live
  // verification via `railway logs` proved unreliable (no evidence the
  // retry even ran for a real generation, despite correct, unit-tested
  // source), so its outcome is now recorded in a queryable ZeroDB row
  // instead of only a console.log line.
  chatId: string,
  branch: 'non-combined' | 'combined-single-file' | 'combined-multi-file' | 'combined-rejected-fallback' | 'non-combined-repair-invalid-fallback',
  maxAttempts = 2,
): Promise<{ code: string; closed: boolean }> {
  let current = code
  let attemptsRun = 0
  let gapsBefore: string[] = []
  let gapsAfter: string[] = []
  // Real gap found live (issue #624 follow-up, 2026-09-10): the FIRST version
  // of this function always asked for `\`\`\`jsx\`\`\`` single-file output —
  // for a real product idea, the model routinely goes multi-file
  // (`// --- FILE: ... ---` markers; confirmed live: Meridian's real product
  // generation went through the combined fix+split adoption path, which
  // this function was deliberately NOT wired into for exactly this reason).
  // Detecting the input's own shape and asking for the SAME shape back
  // (matching buildFixAndDecomposePrompt's marker format) means this retry
  // is now safe to run on multi-file content too, instead of being scoped
  // out of the more common case for a real product.
  const isMultiFile = hasRealFileMarker(current)
  // Real bug found live (2026-09-10): this used to fire traceComplianceRetry
  // WITHOUT awaiting it before returning — a genuine fire-and-forget. The
  // three call sites below DO `await closePrimitiveComplianceGap(...)`, but
  // that only awaits up to this function's own `return finish(...)`, not
  // the trace write finish() kicks off. Confirmed live: a real Meridian
  // generation logged "🔌 Primitive-compliance retry 1 closed 1 gap(s) —
  // adopting." and the closed code WAS correctly persisted (verified via a
  // direct ZeroDB query of the generations table — real /api/primitive/
  // zeropipeline/deals and /api/primitive/zerovoice/... calls in the saved
  // files), yet the trace endpoint built specifically to verify this
  // mechanism still returned an empty array — because the unawaited POST
  // to ZeroDB never got the chance to finish before the surrounding request
  // wound down. Now genuinely awaited (still best-effort: traceComplianceRetry
  // itself never throws, so a failed/slow write still can't break generation).
  // Real bug fixed live (#786, found while verifying #774/#785's Stripe
  // primitive didn't regress ZeroCommerce): `gapsAfter` was only ever
  // assigned INSIDE the retry loop body (line ~301, on a candidate that
  // passed validation). The post-loop fallback return
  // (`finish({ code: current, closed: final.primitiveComplianceGaps.length
  // === 0 })`) computes `closed` from a FRESH `final` check, but never
  // touched `gapsAfter` — so `finish`'s own `gapsAfter.length ? gapsAfter :
  // gapsBefore` fallback silently substituted the STALE pre-retry gap list
  // for display. Confirmed live: a real, genuinely fully-compliant
  // generation (verified directly against the saved code — it called every
  // one of ZeroCommerce/ZeroPipeline/ZeroVoice/Content Workflow/ZeroMemory)
  // still showed `closed:true` alongside `gapsAfter` listing all 5 as still
  // open — self-contradictory, and misleading for the exact trace endpoint
  // built specifically so live verification doesn't require guessing (#624).
  // Fixed by always deriving BOTH `closed` and `gapsAfter` from the same
  // fresh compliance check right before calling `finish`, so the two can
  // never disagree — the stale fallback in `finish` itself is now
  // unreachable (gapsAfter is always freshly set beforehand) but left as a
  // defensive default rather than removed outright.
  const finish = async (result: { code: string; closed: boolean }) => {
    await traceComplianceRetry({
      chatId, branch, isMultiFile, attemptsRun,
      gapsBefore, gapsAfter,
      closed: result.closed,
    }).catch(() => {})
    return result
  }
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attemptsRun = attempt
    const before = checkObedience(current, message, validRole, obedienceOptions)
    gapsBefore = before.primitiveComplianceGaps
    if (before.primitiveComplianceGaps.length === 0) {
      gapsAfter = before.primitiveComplianceGaps // already zero — explicit rather than relying on the [] default
      return finish({ code: current, closed: true })
    }

    console.log(`🔌 Primitive-compliance gap still open (attempt ${attempt}/${maxAttempts}, ${isMultiFile ? 'multi-file' : 'single-file'}): ${before.primitiveComplianceGaps.join(', ')}`)
    const narrowed = narrowToPrimitiveComplianceOnly(before.primitiveComplianceGaps)
    const fixInstructions = buildObediencePrompt(message, narrowed)
    const raw = await runClaudePass(
      isMultiFile
        ? 'You improve a working multi-file React app to actually call the real AINative primitive APIs it was told to use. ' +
          'Return ONLY the files in the // --- FILE: … --- marker format (the SAME files, same structure). Keep every existing feature; do not break anything.'
        : 'You improve a working React app to actually call the real AINative primitive APIs it was told to use. ' +
          'Return ONLY the full corrected app in ```jsx markers. Keep every existing feature; do not break anything.',
      isMultiFile
        ? [
            `Apply ONLY this fix to the multi-file app below (keep every feature, change nothing else):`,
            fixInstructions,
            '',
            'Output EVERY file with a marker line in EXACTLY this format (nothing before the first marker):',
            '',
            '// --- FILE: src/App.tsx ---',
            '<code>',
            '// --- FILE: src/components/Sidebar.tsx ---',
            '<code>',
            '',
            'CURRENT APP:',
            current.slice(0, 32000),
          ].join('\n')
        : `${fixInstructions}\n\nCURRENT APP:\n\`\`\`jsx\n${current.slice(0, 32000)}\n\`\`\``,
      16000, selectedGenModel,
    )
    const validated = validateGeneratedCode(raw)
    if (!validated.valid || !validated.code || validated.code.length < 200) {
      console.log(`🔌 Primitive-compliance retry ${attempt} produced invalid/empty output — keeping prior version.`)
      continue
    }
    // Multi-file in, multi-file out: reject a candidate that collapsed back
    // to a single file (a real regression a bounded retry must never adopt).
    if (isMultiFile && !hasRealFileMarker(validated.code)) {
      console.log(`🔌 Primitive-compliance retry ${attempt} lost the multi-file structure — rejecting, keeping prior version.`)
      continue
    }
    const after = checkObedience(validated.code, message, validRole, obedienceOptions)
    gapsAfter = after.primitiveComplianceGaps
    const { madeProgress, closed } = evaluatePrimitiveComplianceRetry(before.primitiveComplianceGaps, after.primitiveComplianceGaps)
    if (madeProgress) {
      console.log(`🔌 Primitive-compliance retry ${attempt} closed ${before.primitiveComplianceGaps.length - after.primitiveComplianceGaps.length} gap(s) — adopting.`)
      current = validated.code
      if (closed) return finish({ code: current, closed: true })
    } else {
      console.log(`🔌 Primitive-compliance retry ${attempt} made no progress — keeping prior version, stopping.`)
      break
    }
  }
  const final = checkObedience(current, message, validRole, obedienceOptions)
  gapsAfter = final.primitiveComplianceGaps // #786: the real fix — always freshly set from the SAME check `closed` derives from
  return finish({ code: current, closed: final.primitiveComplianceGaps.length === 0 })
}

/**
 * #2135: same targeted-retry pattern as closePrimitiveComplianceGap (#624),
 * applied to visitorTrackingGap. The general obedience re-prompt above only
 * gets ONE shot at every boolean gap (visitor tracking, fake lead capture,
 * AX, etc.) before shipping — confirmed live this isn't reliable enough for
 * visitor tracking specifically (issue #2135: ~25-33% of LANDING PAGE/STORE
 * TEASER generations ship with zero `/api/db/visitors` call despite the
 * gate correctly flagging every one of them). This gives it the same
 * bounded, narrowly-focused follow-up chance primitiveComplianceGaps
 * already gets, instead of silently shipping the gap the moment the first
 * general re-prompt doesn't happen to close it.
 */
async function closeVisitorTrackingGap(
  code: string,
  message: string,
  validRole: Parameters<typeof checkObedience>[2],
  obedienceOptions: Parameters<typeof checkObedience>[3],
  selectedGenModel: string | undefined,
  chatId: string,
  branch: 'non-combined' | 'combined-single-file' | 'combined-multi-file' | 'combined-rejected-fallback' | 'non-combined-repair-invalid-fallback',
  maxAttempts = 2,
): Promise<{ code: string; closed: boolean }> {
  let current = code
  let attemptsRun = 0
  const isMultiFile = hasRealFileMarker(current)
  const finish = async (result: { code: string; closed: boolean }) => {
    await traceComplianceRetry({
      chatId, branch: `visitor-tracking:${branch}`, isMultiFile, attemptsRun,
      gapsBefore: ['visitorTracking'],
      gapsAfter: result.closed ? [] : ['visitorTracking'],
      closed: result.closed,
    }).catch(() => {})
    return result
  }
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attemptsRun = attempt
    const before = checkObedience(current, message, validRole, obedienceOptions)
    if (!before.visitorTrackingGap) return finish({ code: current, closed: true })

    console.log(`📡 Visitor-tracking gap still open (attempt ${attempt}/${maxAttempts}, ${isMultiFile ? 'multi-file' : 'single-file'})`)
    const fixInstructions = buildObediencePrompt(message, narrowToVisitorTrackingOnly())
    const raw = await runClaudePass(
      isMultiFile
        ? 'You add exactly one required analytics beacon to a working multi-file React app. Return ONLY the files in the // --- FILE: … --- marker format (the SAME files, same structure). Keep every existing feature; do not break anything.'
        : 'You add exactly one required analytics beacon to a working React app. Return ONLY the full corrected app in ```jsx markers. Keep every existing feature; do not break anything.',
      isMultiFile
        ? [
            `Apply ONLY this fix to the multi-file app below (keep every feature, change nothing else):`,
            fixInstructions,
            '',
            'Output EVERY file with a marker line in EXACTLY this format (nothing before the first marker):',
            '',
            '// --- FILE: src/App.tsx ---',
            '<code>',
            '// --- FILE: src/components/Sidebar.tsx ---',
            '<code>',
            '',
            'CURRENT APP:',
            current.slice(0, 32000),
          ].join('\n')
        : `${fixInstructions}\n\nCURRENT APP:\n\`\`\`jsx\n${current.slice(0, 32000)}\n\`\`\``,
      16000, selectedGenModel,
    )
    const validated = validateGeneratedCode(raw)
    if (!validated.valid || !validated.code || validated.code.length < 200) {
      console.log(`📡 Visitor-tracking retry ${attempt} produced invalid/empty output — keeping prior version.`)
      continue
    }
    // Multi-file in, multi-file out: reject a candidate that collapsed back
    // to a single file (a real regression a bounded retry must never adopt).
    if (isMultiFile && !hasRealFileMarker(validated.code)) {
      console.log(`📡 Visitor-tracking retry ${attempt} lost the multi-file structure — rejecting, keeping prior version.`)
      continue
    }
    const after = checkObedience(validated.code, message, validRole, obedienceOptions)
    const { madeProgress, closed } = evaluateVisitorTrackingRetry(before.visitorTrackingGap, after.visitorTrackingGap)
    if (madeProgress) {
      console.log(`📡 Visitor-tracking retry ${attempt} closed the gap — adopting.`)
      current = validated.code
      if (closed) return finish({ code: current, closed: true })
    } else {
      console.log(`📡 Visitor-tracking retry ${attempt} made no progress — keeping prior version, trying again.`)
    }
  }
  const final = checkObedience(current, message, validRole, obedienceOptions)
  return finish({ code: current, closed: !final.visitorTrackingGap })
}

// Fallback chains (used when Claude is unavailable)
// 'nous-coder' is FULLY DEPRECATED, no upstream at all (core's registry
// hard-fails it — confirmed live during #360 investigation). Replaced with
// qwen-coder-32b, core's own suggested live replacement.
// #1812: ministral-14b first here was a recurring live failure — "403
// status code (no body)" on 3 separate real e-commerce generations this
// session ("Hearthglow", "Rivercraft", and an earlier capture). Since
// executeChunkPlanWithBudget's rate-limit/timeout retry (#1805/#1808) only
// ever tries fallbackModels[0], putting the one persistently-broken model
// first silently defeated that whole fallback mechanism. Reordered to match
// this file's own already-proven-safer runValidationRetryLoop rotation
// below (qwen-coder-32b, gpt-oss-20b, ministral-14b) instead of a third,
// inconsistent ordering.
//
// #1832: qwen-coder-32b, gpt-oss-20b, and ministral-14b are all FREE/BASIC
// tier and single-provider (NIM-only) by deliberate design on core's side
// (verified directly against core's model_registry.py, not guessed —
// `_add(ModelSpec("qwen-coder-32b", {NIM: ...}, (NIM,), "basic", ...))`;
// ministral-14b isn't in the unified registry at all, only as an
// NVIDIA-NIM-provider-level alias). Builder's founders are PAID/enterprise
// accounts — a generation falling back onto free-tier, single-provider
// models when Bedrock is rate-limited is the wrong tier entirely, not just
// a reliability gap. Confirmed live 2026-11-04: a multi-hour window of
// 403s on ministral-14b and 503s on qwen-coder-32b (#1818/core#9948) left
// Builder's ENTIRE post-Bedrock fallback chain with nothing to fall
// through to, because every entry in it was single-provider.
//
// Replaced with core's real DigitalOcean-backed, PAID ("pro") coding
// fallback: originally 'qwen3-coder-flash' and 'kimi-k2' (paid,
// dual-provider NIM+DO — deliberately NOT 'kimi-k2.6', which is NIM-only).
//
// #1818 follow-up (2026-11-07): 'qwen3-coder-flash' was picked above
// against a STALE snapshot of core's model_registry.py — re-verified live
// against the actual current origin/main (git show origin/main:src/backend/
// app/services/model_registry.py) and core's own public, unauthenticated
// GET /v1/models: there is NO live _add(ModelSpec("qwen3-coder-flash", ...))
// anywhere in the current registry, only a _DEPRECATED hard-fail entry
// ("Qwen3 Coder Flash has been removed from DigitalOcean's serverless
// catalog... Refs #6793", dead since 2026-09-01 — BEFORE the #1832/#1833 fix
// that added it here even shipped). Confirmed live: 'qwen3-coder-flash' is
// absent from https://api.ainative.studio/v1/models' id list today.
// 'qwen-coder-32b' and 'ministral-14b' — the two models #1818 originally
// flagged with 403/503s — were re-checked the same way: 'ministral-14b' is
// confirmed fully removed from core's entire codebase (core commit
// 981a41da, 2026-10-31, PR #9692 — explicitly called a "phantom and dead
// model" with a regression test asserting it never reappears), while
// 'qwen-coder-32b' IS live today (in /v1/models, in core's own curated
// "live-verified" GET /api/v1/models/catalog/coding list, no
// registry_status:"substituted:..." flag) — so the original free-tier
// concern from #1832 still applies to it, but it is not itself dead.
// Replaced the dead 'qwen3-coder-flash' with 'deepseek-4-flash': confirmed
// live in core's registry (`_add(ModelSpec("deepseek-4-flash", {DO:
// "deepseek-4-flash", NIM: "deepseek-ai/deepseek-v4-flash"}, (DO, NIM),
// "pro", ...))` — "pro" tier like qwen3-coder-flash was meant to be, AND
// genuinely dual-provider (DO + NIM) unlike qwen3-coder-flash's single DO
// leg — plus it is core's own curated DEFAULT entry in the live-verified
// Builder coding-model list (GET /api/v1/models/catalog/coding, "default":
// true, group "Recommended (Fast + Reliable)"), confirmed via a real,
// unauthenticated call against production moments before this fix. Both
// fallback entries stay on the enterprise/paid tier end-to-end: Bedrock
// (primary) -> DigitalOcean-backed paid coding model (fallback) -> kimi-k2
// (paid, dual-provider), never free/basic tier.
const STANDARD_FALLBACKS = ['deepseek-4-flash', 'kimi-k2']
// nemotron-70b deliberately NOT included — verified it doesn't exist in
// core's model_registry.py under that exact name (only nemotron-super-49b
// does, and that's NIM-only/single-provider); kept out of the active
// fallback chain rather than perpetuating an unverified/dead model name.
const PREMIUM_FALLBACKS = ['kimi-k2', 'deepseek-4-flash']

// Model routing config — all models route through AINative API.
// NOTE: 'tier' here is a COMPUTE-COST-ROUTING concept (cheap/fast model vs.
// expensive/slow model for code generation) — NOT the customer billing-plan
// tier (hobbyist/pro/scale/enterprise) handled by lib/ainative/plan.ts and
// lib/services/plan.service.ts. Do not conflate the two axes: a Hobbyist
// billing-plan customer can still be routed to a 'premium' compute model if
// the product allows it. Neither value implies the model is free to run —
// AINative's DigitalOcean-hosted inference is never actually zero-cost (#536).
const MODEL_CONFIG: Record<string, { provider: 'meta' | 'ainative'; modelId: string; tier: 'standard' | 'premium' }> = {
  // === PREMIUM COMPUTE TIER — best quality, longer output ===
  'kimi-k2.6': { provider: 'ainative', modelId: 'kimi-k2.6', tier: 'premium' },
  'kimi-k2': { provider: 'ainative', modelId: 'kimi-k2', tier: 'premium' },
  'nemotron-70b': { provider: 'ainative', modelId: 'nemotron-70b', tier: 'premium' },
  // #1818 follow-up: 'qwen3-coder-flash' (the #1832 choice) has NO live
  // registration in core's current model_registry.py — only a _DEPRECATED
  // hard-fail entry, dead since 2026-09-01 per core's own commit history,
  // and confirmed absent from the live, public GET /v1/models today.
  // Replaced with 'deepseek-4-flash': verified live in core's registry
  // (`_add(ModelSpec("deepseek-4-flash", {DO: "deepseek-4-flash", NIM:
  // "deepseek-ai/deepseek-v4-flash"}, (DO, NIM), "pro", ...))`) and in
  // core's own curated, live-verified Builder coding-model list (GET
  // /api/v1/models/catalog/coding — "default": true). This is the
  // enterprise-tier fallback for a Bedrock-rate-limited generation — see
  // STANDARD_FALLBACKS/PREMIUM_FALLBACKS below for the full history of why
  // this replaced the free-tier/NIM-only models previously in those lists,
  // and why qwen3-coder-flash itself had to be replaced again.
  'deepseek-4-flash': { provider: 'ainative', modelId: 'deepseek-4-flash', tier: 'premium' },
  // === STANDARD COMPUTE TIER — fast, reliable ===
  // 'nous-coder' REMOVED — fully deprecated, core hard-fails it (Ref #360).
  'qwen-coder-32b': { provider: 'ainative', modelId: 'qwen-coder-32b', tier: 'standard' },
  'gpt-oss-20b': { provider: 'ainative', modelId: 'gpt-oss-20b', tier: 'standard' },
  'ministral-14b': { provider: 'ainative', modelId: 'ministral-14b', tier: 'standard' },
  // llama-4-maverick REMOVED — AINative caps at 512 tokens, ALWAYS truncated
  // 'llama-4-maverick': { provider: isLocal ? 'meta' : 'ainative', modelId: 'llama-4-maverick', tier: 'standard' },
  'nemotron-super-49b': { provider: 'ainative', modelId: 'nemotron-super-49b', tier: 'standard' },
  'cohere-command': { provider: 'ainative', modelId: 'cohere-command', tier: 'standard' },
  // === INTERMITTENT — may come back online ===
  'codestral-22b': { provider: 'ainative', modelId: 'codestral-22b', tier: 'standard' },
  'devstral': { provider: 'ainative', modelId: 'devstral', tier: 'standard' },
  'deepseek-v3': { provider: 'ainative', modelId: 'deepseek-v3', tier: 'standard' },
  'qwen3-32b': { provider: 'ainative', modelId: 'qwen3-32b', tier: 'standard' },
}

// #865: install the SIGTERM shutdown-flush handler once, at module load —
// this is the ONLY route where a real, long-running generation is ever in
// flight, so this is the right (and only) place to arm it. Uses the same
// zerodb-store.saveGeneration lazily-imported everywhere else in this file.
installShutdownFlushHandler(async (data) => {
  const { saveGeneration } = await import('@/lib/zerodb-store')
  return saveGeneration(data)
})

export async function POST(request: NextRequest) {
  try {
    const { message, chatId, model: requestedModel, role: companyRole, dataModel, designSystemId, landingPageOnly, internal } = await request.json()
    // Real gap fixed 2026-09-10: the public showcase gallery got flooded with
    // dozens of internal verification/test generations (live-fired to confirm
    // primitive-proxy fixes), because every real generation persists through
    // the SAME path regardless of who/what is calling it — there was no way
    // to mark a request as "don't showcase this." `internal: true` is an
    // explicit, narrow opt-out for exactly that: verification tooling and
    // future test traffic can set it so a generation persists (still fully
    // usable/previewable) but never enters the public showcase. Untrusted
    // client input in principle, but the worst a malicious caller gains is
    // keeping THEIR OWN generation out of the showcase — never a way to
    // affect anyone else's, so no validation/auth needed here.
    const skipShowcase = internal === true
    // #612 (Meridian, 2026-09-10): company-app/route.ts's marketing-copy-only
    // landing page has no legitimate reason to call any primitive's live API,
    // even when its underlying idea text legitimately matches one (e.g.
    // "sales pipeline data" -> ZeroPipeline) — see obedience-gate.ts's
    // CheckObedienceOptions doc comment for the full incident.
    const obedienceOptions = landingPageOnly === true ? { landingPageOnly: true } : undefined
    // #448: an optional company-build role (marketing/sales/operations)
    // narrows composition toward that function's primitives. Untrusted
    // client input — validate against the real role set, default to none.
    const validRole = ['marketing', 'sales', 'operations'].includes(companyRole) ? companyRole : undefined
    // #532: the founder's already-generated + reviewed dataModel artifact, when
    // the client has one. Formatted defensively — malformed/absent input just
    // yields '' (no-op), never blocks or fails generation.
    const dataModelBlock = dataModelContextBlock(dataModel)

    if (!message) {
      return Response.json({ error: 'Message is required' }, { status: 400 })
    }

    // Resolve the authenticated user so RLHF training rows carry real
    // attribution instead of 'anonymous' (#61). Falls back to 'anonymous'
    // for true guests / unauthenticated requests.
    let userId = 'anonymous'
    try {
      const token = await getToken({
        req: request,
        secret: process.env.AUTH_SECRET,
        secureCookie: process.env.NODE_ENV === 'production',
      })
      if (token?.sub || token?.email) userId = String(token.sub || token.email)
    } catch (_) {
      // best-effort — never block generation on auth resolution
    }

    // Get previous messages if this is a continuation — falls back to the
    // durable ZeroDB history when this replica's in-memory store missed it
    // (chat persistence fix, 2026-09-13). Without this, a continuation whose
    // request landed on a different replica than the one that generated the
    // prior turns silently lost all context and answered as a fresh
    // conversation, with nothing surfaced to the user.
    let previousMessages: Array<{ role: 'user' | 'assistant', content: string }> = []
    if (chatId) {
      const chatData = await getChatDataDurable(chatId)
      if (chatData && chatData.messages) {
        previousMessages = chatData.messages.map(msg => ({
          role: msg.role,
          content: msg.content
        }))
      }
    }

    const responseId = chatId || nanoid()

    // Create streaming response with REAL progress updates
    console.log('Starting LLAMA WebSocket-style streaming...')

    const encoder = new TextEncoder()
    const readable = new ReadableStream({
      async start(controller) {
        // Helper to safely enqueue data (prevents "Controller is already closed" errors)
        const safeEnqueue = (data: Uint8Array) => {
          try {
            controller.enqueue(data)
          } catch (error) {
            // Silently ignore controller closed errors (client disconnected)
          }
        }

        // Send SSE keepalive every 15s to prevent Railway/HTTP2 from closing the stream
        // during long AI generation (can take 60-120s for complex apps)
        let keepaliveActive = true
        const keepaliveInterval = setInterval(() => {
          if (!keepaliveActive) return
          try { controller.enqueue(encoder.encode(': keepalive\n\n')) } catch (_) { /* closed */ }
        }, 15_000)

        try {
          let fullContent = ''
          // Set when the primary agent failed specifically because the account is
          // out of monthly tokens (HTTP 402). The standard fallback would bill the
          // SAME exhausted account and just burn more tokens, so when this is set we
          // skip the fallback and fail fast with an actionable message. Declared in
          // the outer generation scope so the quota short-circuit below can read it.
          let agentQuotaExhausted = false
          let lastUpdateTime = Date.now()
          const generationStartTime = Date.now()
          let tokenUsage: any = undefined
          // #2775: set when the primary Claude/Bedrock call was announced to the
          // founder ("Generating with Claude Sonnet 4.5...") but then actually
          // failed and silently fell through to the AINative fallback model —
          // so the persisted generation record can be told apart from one that
          // really was served by Claude. Declared in the outer generation scope
          // so both the catch block below and the later persistGeneration calls
          // can read/write it.
          let claudeFellBackToAinative = false

          // Send initial metadata
          safeEnqueue(encoder.encode(`data: ${JSON.stringify({
            type: 'init',
            chatId: responseId,
            demo: `/preview/${responseId}`
          })}\n\n`))

          // Parse user message to generate dynamic build steps
          const prdAnalysis = parsePRDForBuildSteps(message)
          console.log('📋 PRD Analysis:', {
            pages: prdAnalysis.pages,
            components: prdAnalysis.components,
            features: prdAnalysis.features,
            buildSteps: prdAnalysis.buildSteps
          })

          // Analyze complexity to determine if chunking is needed
          const complexityScore = analyzeComplexity(prdAnalysis, message)
          console.log('\n' + getComplexityReport(complexityScore))

          // Send dynamic build steps to client
          for (const step of prdAnalysis.buildSteps) {
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'build_step',
              step
            })}\n\n`))
            // Small delay to make steps visible (200ms between steps)
            await new Promise(resolve => setTimeout(resolve, 200))
          }

          const { enhancedPrompt: componentVerifiedPrompt } = verifyAndEnhancePrompt(message)

          // REAL STEP 2: Enhance with mock data (only for new chats)
          const shouldEnhance = previousMessages.length === 0
          let enhancedPrompt = componentVerifiedPrompt

          if (shouldEnhance) {
            enhancedPrompt = enhancePromptWithMockData(componentVerifiedPrompt)
          }

          // Multi-file directive (#291): for a multi-surface idea, prepend an explicit
          // "output multiple files (with this exact marker format)" directive to the
          // USER message — the model weights the user message far more than deep
          // system-prompt emphasis, so this is what actually makes it split into
          // components (→ parseMultiFileOutput → Sandpack). Gated on
          // ideaWarrantsMultiFile (a purpose-built surface-count signal), NOT
          // analyzeComplexity — that under-counts raw ideas (a full CRM scores
          // "simple"). Single-surface ideas stay single-file (→ fast Babel path).
          const wantsMultiFile = ideaWarrantsMultiFile(message)
          if (shouldEnhance && wantsMultiFile) {
            enhancedPrompt = multiFileUserDirective() + '\n' + enhancedPrompt
          }
          console.log(`📐 Multi-file directive: ${wantsMultiFile ? 'ON (multi-surface idea)' : 'off (single-surface → Babel)'}`)

          // Skip Unsplash images — adds latency and open-source models ignore URLs
          // Use CSS gradients + blur glows instead (already in the theme prompt)
          const imagePrompt = ''

          // Context Budget Manager wiring (#1195): check the REAL session's
          // conversation history against the real budget service and trim it
          // if the budget is critical/exhausted, before it goes anywhere near
          // the LLM. Fail-open by construction — applyChatBudget never
          // throws and never blocks; on any failure (DB down, service bug,
          // timeout) it hands back `previousMessages` completely untouched,
          // so a budget-check failure can never break real chat generation.
          const budgetResult = await applyChatBudget(responseId, userId, previousMessages)
          if (budgetResult.budget) {
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'budget',
              budget: budgetResult.budget,
              trimmed: budgetResult.trimmed,
              droppedCount: budgetResult.droppedCount,
            })}\n\n`))
          }

          // Build conversation messages
          const conversationMessages = [
            ...budgetResult.messages,
            { role: 'user' as const, content: enhancedPrompt }
          ]

          // Design System Picker (#592): if the founder explicitly chose a system
          // on the new 'design' screen (#591), use ITS real palette/fonts instead
          // of the automatic prompt-based selection below. An unknown/missing id
          // (the vast majority of requests today, and every request before this
          // feature shipped) falls through to today's exact selectTheme(message)
          // behavior — never a breaking change.
          const chosenDesignSystem = typeof designSystemId === 'string' ? getDesignSystem(designSystemId) : undefined
          const selectedTheme = chosenDesignSystem ? themeFromDesignSystem(chosenDesignSystem) : selectTheme(message)
          const themePrompt = formatThemeForPrompt(selectedTheme) +
            (chosenDesignSystem ? formatDesignSystemExtras(chosenDesignSystem) : '')
          console.log(
            chosenDesignSystem
              ? `🎨 Design system chosen: ${chosenDesignSystem.name} (${chosenDesignSystem.palette.accent})`
              : `🎨 Theme selected: ${selectedTheme.name} (${selectedTheme.primary})`
          )

          // Build enhanced system prompt with theme + images + memory context
          // applyThemeToPrompt replaces THEME_PRIMARY/SECONDARY/ACCENT/DARK placeholders
          // so all code examples in the prompt use the actual selected theme colors
          // Keyed on the real, stable `chatId` (not `responseId`, which falls back to
          // a fresh nanoid() on a thread's first call and so can never round-trip
          // anything written under it) — see design-memory.ts's own doc comment for
          // the full history of why this replaced lib/services/memory.service.ts.
          const memoryContext = await formatDesignMemoryForPrompt(chatId || '')
          const themedPrompt = applyThemeToPrompt(PROFESSIONAL_SYSTEM_PROMPT, selectedTheme)
          // Real design-token pipeline reconnection (#751): lib/services/design-
          // tokens.service.ts's formatTokensForPrompt (already built, tested, but
          // previously wired ONLY into app/api/chat/route.ts — NOT this live
          // founder-facing path) now reaches actual generation. Fed from
          // tokensFromDesignSystem(chosenDesignSystem) — the SAME real catalog
          // data (lib/design-systems/catalog.ts) already used above by
          // themeFromDesignSystem, adapted into the richer DesignTokensResponse
          // shape (typography family, border-radius, foreground/background/muted)
          // that formatTokensForPrompt expects. Deliberately NOT routed through
          // design-tokens.service.ts's extractDesignTokens/MCP path — that
          // depends on DESIGN_SYSTEM_MCP_URL, unset everywhere in this repo and
          // defaulting to an unreachable http://localhost:8001/extract. This is
          // additive (appended alongside the existing themePrompt/extras below,
          // never replacing them) so an unchosen/legacy request's prompt is
          // byte-for-byte unchanged.
          const designTokenBlock = chosenDesignSystem
            ? '\n\n' + formatTokensForPrompt(tokensFromDesignSystem(chosenDesignSystem))
            : ''
          // #218: inject real AINative-primitive wiring into the CODEGEN prompt so
          // generated apps COMPOSE real endpoints (ZeroCommerce/ZeroInvoice/etc.)
          // instead of regenerating business logic. #288 shipped the selection
          // half; this is the codegen half. Selection is idea-driven off `message`.
          const compositionBlock = '\n\n' + codegenCompositionBlock(message, 'company', validRole)
          // Multi-file emphasis (#291): complexity-gate the file structure so complex
          // ideas split into components (→ Sandpack), simple ideas stay single-file
          // (→ fast Babel path). #293: when the idea warrants multi-file (a named
          // complex archetype like "a CRM"/"a dashboard", which analyzeComplexity
          // under-scores as "simple"), FORCE the complex file-structure block so the
          // system prompt doesn't say "single file is fine" while the user directive
          // says "output multiple files" — that contradiction was a top cause of
          // shallow single-file complex apps (prod verify: multiFile=0%).
          const fileStructureComplexity = wantsMultiFile ? 'complex' : complexityScore.overallComplexity
          const fileStructureBlock = '\n\n' + multiFileEmphasis(fileStructureComplexity)
          // SMART MODEL SELECTION (#306): pick the model by complexity so a simple app
          // pays Sonnet prices and only a complex multi-file app gets Opus. Overridable
          // per tier via CODY_MODEL_SIMPLE/MEDIUM/COMPLEX. Returns a Bedrock profile ID
          // passed straight into the gen call below (overrides the client default).
          const selectedGenModel = selectModelForComplexity(complexityScore.overallComplexity, { wantsMultiFile })
          console.log(modelSelectionReport(complexityScore.overallComplexity, wantsMultiFile, selectedGenModel))
          // RAG codegen (#81 · Phase 7a): ground THIS build in what worked on similar
          // past builds via ZeroMemory recall. Best-effort + timeout-bounded — an
          // empty/failed recall yields '' (no-op), so it never blocks generation.
          const ragBlock = await buildRagContext(message, recallPastPerformance)
          if (ragBlock) {
            console.log(`🧠 RAG context injected (${ragBlock.length} chars from ZeroMemory)`)
            // #1307: tell the founder, in plain language, when a real cross-build
            // learning actually influenced this generation — previously this was
            // a server-only console.log, so the founder watching the SSE stream
            // had zero signal that output was quietly informed by a past build.
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'build_step',
              step: "I'm pulling in something I learned from a similar build",
            })}\n\n`))
          }
          // #532: keep the generated app's schema consistent with the dataModel
          // artifact the founder already reviewed (when one was passed through).
          if (dataModelBlock) console.log(`🗂️  Data model context injected (${dataModelBlock.length} chars from founder's reviewed artifact)`)
          const enhancedSystemPrompt = themedPrompt + themePrompt + designTokenBlock + imagePrompt + memoryContext + compositionBlock + fileStructureBlock + ragBlock + dataModelBlock

          // ============================================================
          // CLAUDE AGENT PATH — headless Claude Code agent via SSE
          // Activates when:
          //   1. USE_CLAUDE_AGENT=true (explicit opt-in, all prompts)
          //   2. complexityScore.shouldUseAgent AND ANTHROPIC_API_KEY
          //      is set (auto-activate for complex/multi-file prompts)
          // ============================================================
          const agentExplicitlyEnabled = isClaudeAgentEnabled()
          // Auto-activate for complex prompts ONLY when the agent runtime is
          // actually enabled — a raw ANTHROPIC_API_KEY check let complex prompts
          // spawn a failing agent even when it was meant to be off (builder#99).
          const agentAutoActivated =
            complexityScore.shouldUseAgent &&
            !!process.env.ANTHROPIC_API_KEY &&
            isClaudeAgentEnabled()
          // Config C makes Bedrock the intended PRIMARY codegen path. The cody-cli
          // agent currently 400s deterministically ("model identifier is invalid")
          // and only ever falls through to Bedrock — so running it first wastes a
          // failed call + latency on every generation (builder#239). When Bedrock
          // is available, skip the agent's failing first attempt and let Bedrock
          // be primary. Re-enable the agent (for RLHF trajectory capture) by
          // setting CODY_AGENT_PRIMARY=1 once cody-cli#239 is fixed.
          const bedrockPrimary = USE_BEDROCK && process.env.CODY_AGENT_PRIMARY !== '1'
          const useAgent = (agentExplicitlyEnabled || agentAutoActivated) && !bedrockPrimary

          // Tier-based maxTurns. A codegen task is read→write→verify→fix, not
          // 1-2 turns: with the old values (5/3) the agent hit --max-turns
          // mid-tool-call and returned an empty error (cody-cli#251 / builder#99).
          //   Explicit (cody/USE_CLAUDE_AGENT):  12 turns (full loop)
          //   Auto-activated (complex prompts):   8 turns (bounded but enough)
          // The agent stops early on its own when the task is done.
          const agentMaxTurns = agentExplicitlyEnabled ? 12 : 8

          if (useAgent) {
            console.log(`\n🤖 CLAUDE AGENT MODE — streaming headless agent (${agentExplicitlyEnabled ? 'explicit' : 'auto-complex'}, maxTurns=${agentMaxTurns})`)
            let agentFailed = false
            let agentTurns = 0
            let agentToolsUsed: string[] = []
            let agentBuildPassed = false
            let agentError: string | undefined
            let agentTokenUsage: { inputTokens: number; outputTokens: number; totalCostUsd?: number } = { inputTokens: 0, outputTokens: 0 }

            try {
              const agentGen = runHeadlessAgent(
                enhancedPrompt,
                responseId,
                {
                  systemPrompt: enhancedSystemPrompt,
                  abortSignal: request.signal,
                  maxTurns: agentMaxTurns,
                  // #350: only complex/multi-file builds get the heavy discipline
                  // (plan/review/MCP) + full turn budget; simple/medium get the
                  // lean prompt so the agent can't run away to max_tokens.
                  complexity: fileStructureComplexity === 'complex'
                    ? 'complex'
                    : (complexityScore.overallComplexity as 'simple' | 'medium' | 'complex'),
                },
              )

              for await (const event of agentGen) {
                switch (event.type) {
                  case 'build_step': {
                    // Track tools used for agent_runs logging
                    const toolMatch = event.step.match(/^(Writing|Editing|Reading|Running|Searching files|Searching content|Tool)/)
                    if (toolMatch) {
                      const toolName = event.step.startsWith('Running') ? 'Bash'
                        : event.step.startsWith('Writing') ? 'Write'
                        : event.step.startsWith('Editing') ? 'Edit'
                        : event.step.startsWith('Reading') ? 'Read'
                        : event.step.startsWith('Searching files') ? 'Glob'
                        : event.step.startsWith('Searching content') ? 'Grep'
                        : event.step.replace(/^Tool: /, '').split(' ')[0]
                      if (!agentToolsUsed.includes(toolName)) {
                        agentToolsUsed.push(toolName)
                      }
                    }
                    // Check for build failures in step messages
                    if (event.step.includes('npm run build') && event.step.toLowerCase().includes('fail')) {
                      agentBuildPassed = false
                    }
                    safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                      type: 'build_step',
                      step: event.step,
                    })}\n\n`))
                    break
                  }

                  case 'chunk':
                    fullContent += event.content
                    updatePreviewPartial(responseId, fullContent)
                    // Throttle refresh events to avoid flooding the client
                    const now = Date.now()
                    if (now - lastUpdateTime > 500) {
                      safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`))
                      lastUpdateTime = now
                    }
                    break

                  case 'chunk_progress':
                    safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                      type: 'chunk_progress',
                      phase: event.phase,
                      totalPhases: event.totalPhases,
                    })}\n\n`))
                    break

                  case 'files': {
                    // Agent produced worktree files — store them
                    const agentFiles = event.files
                    console.log(`📦 Agent produced ${Object.keys(agentFiles).length} files`)

                    storeFilesV2(responseId, agentFiles, { usage: tokenUsage })

                    safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                      type: 'files',
                      files: agentFiles,
                    })}\n\n`))

                    // Also update fullContent from App.tsx or the main source file
                    // so validation and persistence logic below works correctly
                    const mainFile =
                      agentFiles['src/App.tsx'] ||
                      agentFiles['src/App.jsx'] ||
                      agentFiles['App.tsx'] ||
                      agentFiles['App.jsx']
                    if (mainFile) {
                      fullContent = mainFile
                      updatePreviewPartial(responseId, fullContent)
                    }
                    break
                  }

                  case 'complete':
                    tokenUsage = event.tokenUsage
                      ? {
                          input_tokens: event.tokenUsage.inputTokens,
                          output_tokens: event.tokenUsage.outputTokens,
                          cache_creation_input_tokens: event.tokenUsage.cacheCreationTokens,
                          cache_read_input_tokens: event.tokenUsage.cacheReadTokens,
                          total_tokens: event.tokenUsage.inputTokens + event.tokenUsage.outputTokens,
                          estimated_cost: event.tokenUsage.totalCostUsd,
                        }
                      : tokenUsage
                    // Capture agent metadata for agent_runs tracking
                    if (event.tokenUsage) {
                      agentTokenUsage = {
                        inputTokens: event.tokenUsage.inputTokens,
                        outputTokens: event.tokenUsage.outputTokens,
                        totalCostUsd: event.tokenUsage.totalCostUsd,
                      }
                    }
                    agentTurns = (event as any).turns || agentTurns
                    console.log(`✅ Agent completed in ${event.durationMs}ms`)
                    break

                  case 'error':
                    console.error(`⚠️ Agent error (fatal=${event.fatal}): ${event.error}`)
                    agentError = event.error
                    if (event.fatal) {
                      agentFailed = true
                      // If the fatal error is a quota/billing exhaustion, the
                      // standard fallback path bills the same empty account and
                      // will just fail again — so don't offer it, and flag it so
                      // we short-circuit below instead of double-burning tokens.
                      if (isQuotaError(event.error)) {
                        agentQuotaExhausted = true
                        safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                          type: 'build_step',
                          step: QUOTA_USER_MESSAGE,
                        })}\n\n`))
                      } else {
                        // Send error to client but do NOT close — we will fall through
                        // to the existing model call path below
                        safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                          type: 'build_step',
                          step: 'Agent failed — falling back to standard generation',
                        })}\n\n`))
                      }
                    } else {
                      // Non-fatal error — stream it as a build step so user sees it
                      safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                        type: 'build_step',
                        step: `Warning: ${event.error}`,
                      })}\n\n`))
                    }
                    break
                }

                // If a fatal error occurred, break out of the generator loop
                if (agentFailed) break
              }
            } catch (agentErr: any) {
              console.error('❌ Agent threw unexpectedly:', agentErr?.message || agentErr)
              agentFailed = true
              safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                type: 'build_step',
                step: 'Agent crashed — falling back to standard generation',
              })}\n\n`))
            }

            // Cleanup worktree regardless of success/failure
            cleanupWorktree(responseId).catch((e) =>
              console.warn('[Worktree cleanup failed]', e),
            )

            // If the agent succeeded (produced meaningful content), skip the
            // standard model call path entirely. The validation + persistence
            // section below will handle storing the result.
            if (!agentFailed && fullContent.length > 100) {
              // Build verification: check content validity as a proxy for build pass
              agentBuildPassed = fullContent.length > 100

              // Agent succeeded — skip to validation below
              console.log(`📊 Agent generation complete: ${fullContent.length} chars`)

              // Log primary agent run (fire-and-forget)
              logAgentRun({
                chatId: responseId,
                userId,
                model: requestedModel || 'sonnet',
                turns: agentTurns,
                toolsUsed: agentToolsUsed,
                buildPassed: agentBuildPassed,
                durationMs: Date.now() - generationStartTime,
                tokenUsage: agentTokenUsage,
                fallback: false,
                error: agentError,
              }).catch(e => console.warn('[AgentRuns] primary log failed:', e?.message || e))

              // TDD GATE REPAIR (#341): the worktree test runner (inside
              // runHeadlessAgent) executed the generated vitest file and
              // recorded a FAILURE for this chat. Feed it to the verify-loop
              // repair agent — the SAME dormant machinery the fix path below
              // uses — so the app is repaired BEFORE the ready-gate 422s
              // register-app. One bounded pass ($0.75 / 6 turns); if repair
              // fails, the recorded failure stands and the 422 retry path
              // regenerates honestly.
              const worktreeTestFailure = getWorktreeTestFailure(responseId)
              if (worktreeTestFailure) {
                console.log('🧪 Generated tests failed — running verify-loop repair pass')
                safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'build_step',
                  step: 'Generated tests failed — running verify agent to repair',
                })}\n\n`))
                const testFixChatId = `testfix-${responseId}-${Date.now()}`
                try {
                  let repairOutput = ''
                  for await (const fixEvent of runHeadlessAgent(
                    buildVerifyPrompt(message, worktreeTestFailure.error, fullContent),
                    testFixChatId,
                    buildVerifyAgentOptions(),
                  )) {
                    switch (fixEvent.type) {
                      case 'build_step':
                        safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                          type: 'build_step',
                          step: `Verify agent: ${fixEvent.step}`,
                        })}\n\n`))
                        break
                      case 'files': {
                        const fixedApp = fixEvent.files['src/App.tsx'] || fixEvent.files['src/App.jsx'] || fixEvent.files['App.tsx'] || fixEvent.files['App.jsx']
                        if (fixedApp) repairOutput = fixedApp
                        break
                      }
                      case 'chunk':
                        repairOutput += fixEvent.content
                        break
                      case 'error':
                        console.error(`🧪 Verify-loop repair error: ${fixEvent.error}`)
                        break
                    }
                  }
                  if (repairOutput.length > 200) {
                    const repairValidation = validateGeneratedCode(repairOutput)
                    if (repairValidation.valid) {
                      console.log('✅ Verify-loop repaired the failing-test app — using repaired code')
                      fullContent = repairValidation.code
                      updatePreviewPartial(responseId, fullContent)
                      safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`))
                      // Clear the recorded failure so the ready-gate accepts
                      // the repaired app instead of blocking on stale signal.
                      clearWorktreeTestResult(responseId)
                    } else {
                      console.error('❌ Verify-loop repair output failed validation:', repairValidation.error)
                    }
                  } else {
                    console.error('❌ Verify-loop repair produced insufficient output:', repairOutput.length, 'chars')
                  }
                } catch (fixErr) {
                  // Repair is best-effort — a runner hiccup must not kill the
                  // generation; the recorded test failure still gates readiness.
                  console.error('❌ Verify-loop repair pass threw:', fixErr instanceof Error ? fixErr.message : fixErr)
                } finally {
                  cleanupWorktree(testFixChatId).catch(() => {})
                }
              }
            } else {
              // Agent failed or produced no output — reset and fall through
              // to the existing model call path below
              if (agentFailed) {
                console.log('🔄 Falling back to standard LLM generation path')

                // Log failed primary agent run (fire-and-forget)
                logAgentRun({
                  chatId: responseId,
                  userId,
                  model: requestedModel || 'sonnet',
                  turns: agentTurns,
                  toolsUsed: agentToolsUsed,
                  buildPassed: false,
                  durationMs: Date.now() - generationStartTime,
                  tokenUsage: agentTokenUsage,
                  fallback: false,
                  error: agentError || 'Agent failed — falling back',
                }).catch(e => console.warn('[AgentRuns] primary-fail log failed:', e?.message || e))

                fullContent = '' // Reset so the fallback path starts clean
              }
            }
          }

          // Quota short-circuit: if the primary agent failed because the account
          // is out of monthly tokens, the standard fallback path would bill the
          // SAME exhausted account — burning more tokens on a request that cannot
          // succeed (a doom loop that accelerates burn exactly when the account is
          // empty). Emit a clear terminal error and stop instead of falling through.
          if (agentQuotaExhausted && fullContent.length <= 100) {
            console.warn('⛔ Quota exhausted (402) — skipping fallback to avoid double-billing an empty account')
            import('@/lib/services/rlhf.service').then(({ logGenerationFailure }) => {
              logGenerationFailure({
                chatId: responseId,
                userId,
                prompt: message,
                model: requestedModel || DEFAULT_MODEL,
                error: 'monthly_token_limit_exceeded',
                systemPrompt: '',
                generationTimeMs: Date.now() - generationStartTime,
              }).catch(() => {})
            }).catch(() => {})
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'error',
              error: QUOTA_USER_MESSAGE,
              code: 'quota_exhausted',
            })}\n\n`))
            keepaliveActive = false
            clearInterval(keepaliveInterval)
            try { controller.close() } catch (_) { /* already closed */ }
            return
          }

          // Only run the standard model call path if the agent path was not used
          // or if it failed and we need a fallback
          if (!useAgent || fullContent.length <= 100) {

          // CHUNKING SYSTEM: Route to multi-pass generation if complexity requires it
          if (complexityScore.requiresChunking && previousMessages.length === 0) {
            console.log('\n🔄 COMPLEX APPLICATION DETECTED - Using multi-pass chunking strategy')
            console.log(`   Strategy: ${complexityScore.chunkingStrategy}`)
            console.log(`   Estimated tokens: ${complexityScore.estimatedTokens.toLocaleString()}`)

            // Create chunk plan. #342: augment sparse raw-idea analyses with
            // idea-derived surfaces so the planner gets real feature phases
            // (a raw "CRM with contacts + deals + invoicing" parses to ~0
            // pages, which yielded a degenerate core+integration-only plan).
            const chunkAnalysis = augmentPRDAnalysisForChunking(prdAnalysis, message)
            const chunkPlan = createChunkPlan(message, chunkAnalysis, complexityScore)
            console.log('\n' + getChunkPlanSummary(chunkPlan))

            // Execute chunk plan with progress streaming
            const chunks = await executeChunkPlan(
              chunkPlan,
              getLLMClient(),
              DEFAULT_MODEL,
              (phase, totalPhases, message, data) => {
                // Stream chunk progress to client
                safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'chunk_progress',
                  phase,
                  totalPhases,
                  message,
                  ...data
                })}\n\n`))

                console.log(`   [Phase ${phase}/${totalPhases}] ${message}`)
              },
              responseId,
              // #1802/#1804: a rate-limit-shaped phase failure (confirmed
              // live: a Bedrock daily-quota 429 hit every phase of a real
              // e-commerce product generation) now retries with a different
              // model instead of the identical, still-rate-limited one.
              { fallbackModels: STANDARD_FALLBACKS.filter((m) => m !== DEFAULT_MODEL) },
            )

            // Log generation summary
            console.log('\n' + getGenerationSummary(chunks))

            // #1802: when EVERY phase (primary model and every #1804 fallback
            // attempt) failed in a rate-limit/overload-shaped way, mergeChunks()
            // below would throw its generic "Core structure (Phase 1) failed or
            // is missing - cannot merge" — indistinguishable, by the time it
            // reaches the outer catch, from a genuine code bug. Detect the
            // upstream-capacity case here, where the real per-chunk signal
            // (isRateLimited) is still available, and tag it so the founder sees
            // an honest "we're at capacity" message instead of a generic failure.
            if (chunks.length > 0 && chunks.every((c) => !c.success && c.isRateLimited)) {
              throw makeCapacityExhaustedError()
            }

            // Merge all chunks into final application
            console.log('\n🔀 Merging chunks...')
            fullContent = mergeChunks(chunks)

            // Log merge summary
            console.log('\n' + getMergeSummary(chunks, fullContent))

            // Update preview with merged code
            updatePreviewPartial(responseId, fullContent)

            // Calculate total token usage from all chunks
            tokenUsage = {
              input_tokens: chunks.reduce((sum, c) => sum + c.tokenUsage.input, 0),
              output_tokens: chunks.reduce((sum, c) => sum + c.tokenUsage.output, 0),
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              total_tokens: chunks.reduce((sum, c) => sum + c.tokenUsage.total, 0),
              estimated_cost: 0 // Will be calculated below
            }

            tokenUsage.estimated_cost = (tokenUsage.input_tokens * 0.003 + tokenUsage.output_tokens * 0.015) / 1000

            console.log(`\n📊 TOTAL TOKEN USAGE (Multi-Pass):`)
            console.log(`   Input tokens: ${tokenUsage.input_tokens}`)
            console.log(`   Output tokens: ${tokenUsage.output_tokens}`)
            console.log(`   Total tokens: ${tokenUsage.total_tokens}`)
            console.log(`   Estimated cost: $${tokenUsage.estimated_cost.toFixed(4)}`)

          } else {
            // Use single-pass generation for simple applications or continuations
            console.log('\n✅ Simple application - Using single-pass generation')

            // Check if subagents mode is enabled (Issue #11: shared selector)
            const useSubagents = resolveUseSubagents()

          if (useSubagents) {
            // Use Subagents orchestrator for complex multi-step generation
            const orchestratorResult = await runOrchestratorAgent(
              enhancedPrompt,
              enhancedSystemPrompt,
              memoryContext
            )

            if (orchestratorResult.success) {
              fullContent = orchestratorResult.componentCode

              // Update preview store (but don't send code to chat client)
              updatePreviewPartial(responseId, fullContent)
            } else {
              throw new Error('Subagent orchestration failed')
            }
          } else {
            // Route to correct provider based on selected model
            // BLOCK maverick — AINative caps it at 512 tokens (ALWAYS truncated)
            const safeModel = requestedModel === 'llama-4-maverick' ? DEFAULT_MODEL : requestedModel
            const modelConfig = MODEL_CONFIG[safeModel] || { provider: 'ainative', modelId: DEFAULT_MODEL }
            const provider = modelConfig.provider
            const modelId = modelConfig.modelId
            const client = provider === 'meta' ? metaClient : ainativeClient
            console.log(`🤖 Using model: ${modelId} (provider: ${provider}, env: ${isLocal ? 'local' : 'cloud'})`)

            // ============ ALL MODELS VIA OPENAI-COMPATIBLE API (Meta or AINative) ============
            // Use the full professional system prompt (enhancedSystemPrompt) which includes:
            // - 580-line PROFESSIONAL_SYSTEM_PROMPT with AIKit components, AX standards, design rules
            // - Theme colors injected into all examples via applyThemeToPrompt()
            // - Unsplash hero images if available
            // - Memory context from previous generations
            //
            // Condense system prompt for open-source models (ministral-14b context limit ~4K tokens)
            // The full 580-line prompt overflows the context — use a focused version
            const llmSystemPrompt = `Generate a complete, production-ready React component. Use this EXACT structure:

\`\`\`jsx
import React, { useState } from 'react'
import { Icon1, Icon2 } from 'lucide-react'

export default function App() {
  const [state, setState] = useState(initialValue)
  return (
    <div className="min-h-screen bg-[${selectedTheme.light}]">
      {/* Full application UI here */}
    </div>
  )
}
\`\`\`

DESIGN RULES:
- RESPONSIVE (MANDATORY — applies to EVERY app, even a counter or a form, not just landing pages): build mobile-first for a 375px phone, then scale up with sm:/md:/lg: breakpoints. Containers: w-full max-w-* mx-auto px-4 sm:px-6 lg:px-8. Stacks: flex flex-col md:flex-row (never a fixed flex-row that overflows mobile). Grids: grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 (always start single-column). Headings: text-2xl sm:text-3xl lg:text-4xl. NEVER a fixed pixel width that exceeds 375px (no w-[600px]) — use w-full max-w-[600px]. Nothing may overflow horizontally on a phone.
- Colors: primary bg-[${selectedTheme.primary}], dark bg-[${selectedTheme.dark}], light bg-[${selectedTheme.light}]. NEVER use bg-blue, bg-gray, bg-slate — these hex values ARE the app's theme, not decoration; use them everywhere a color is needed.
- ONE COHESIVE THEME (MANDATORY): pick EITHER light OR dark for the WHOLE app and hold it — body, header, sidebar, cards all in the same family. NEVER mix a light body with a dark header (reads as broken). For dashboards, prefer a cohesive DARK theme (dark bg, dark cards bg-slate-800, light text) to match the AIKit reference.
${chosenDesignSystem ? `- FONTS (MANDATORY — this app has an explicitly chosen design system, ${chosenDesignSystem.name}): add this EXACT tag as the very first line inside the returned code's <head> equivalent (a comment at the top of the file if no HTML head exists in this output shape) so the fonts actually load: <link rel="stylesheet" href="${googleFontsUrl(chosenDesignSystem)}">. Then set heading elements (h1/h2/h3) to font-family: '${chosenDesignSystem.fonts.heading.family}' and body text to font-family: '${chosenDesignSystem.fonts.body.family}' via inline style or a style tag — Tailwind's default font classes won't reference these families, so use style={{fontFamily: "'${chosenDesignSystem.fonts.heading.family}', sans-serif"}} on headings. NEVER default to Inter or a system font when a design system is chosen.
- CORNER RADIUS (MANDATORY): use rounded-[${chosenDesignSystem.radius}px] on buttons/cards/inputs instead of a default Tailwind radius class — apply consistently.
- SHADOWS (MANDATORY): ${chosenDesignSystem.shadows === 'none' ? 'NO box-shadow anywhere — flat surfaces, use borders for separation' : chosenDesignSystem.shadows === 'glow' ? `colored glow shadows using ${chosenDesignSystem.palette.accent} (e.g. shadow-[0_0_24px_${chosenDesignSystem.palette.accent}55]), never gray drop-shadows` : `${chosenDesignSystem.shadows} shadows`}.` : ''}
- NAV/SIDEBAR SPACING (MANDATORY): sidebar/nav items each on their own row — container flex flex-col space-y-1, each item block px-3 py-2 rounded-lg. NEVER mash labels together with no gap (e.g. "AnalyticsUsersReports" is a bug); one label per line, spaced.
- Use Lucide icons: import { Search, Menu, Users, BarChart3, Settings, Bell, Star, Plus, Edit, Trash2, ArrowRight, TrendingUp, DollarSign, Zap, Shield, Activity } from 'lucide-react'
- Cards: bg-white rounded-xl shadow-sm border border-slate-200 p-6 hover:shadow-md transition-all
- Typography: text-4xl font-bold for h1, text-2xl for h2, text-sm text-slate-500 for captions
- Spacing: py-16 between sections, gap-6 for grids, p-6 for cards
- ALL buttons: hover: state + transition-colors
- Use .map() for repeated elements with realistic data (3-5 items)
- Charts: import { ResponsiveContainer, LineChart, Line, BarChart, Bar, PieChart, Pie, Cell, AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from 'recharts'

AVAILABLE COMPONENTS (import from './components/ui/button' etc):
Button, Card, CardHeader, CardTitle, CardContent, CardFooter, Input, Label, Badge, Avatar, AvatarFallback, Table, TableHeader, TableBody, TableRow, TableHead, TableCell, Separator, Tabs, TabsList, TabsTrigger, TabsContent, Progress, Dialog, Select

AIKIT COMPONENTS (import from './components/aikit'):
MetricCard (title,value,change,changeType,icon,sparklineData), AIKitPriceCard, AIKitRating, AgentCard (name,role,status,tasks), SwarmView (agents[],title), SafetyBadge, GuardrailPanel (rules[]), ChatBubble, StreamingIndicator, CodeDisplay, TokenUsageBar (used,limit,label), ConnectionStatus, AIKitHeader, AIKitSidebar (items[],activeItem,title), AIKitTable (columns[],data[]), AIKitTimeline, AIKitBanner, AIKitAvatar, AgentTimeline (events[])

DATA / PERSISTENCE (AINative ZeroDB — serverless, no setup):
- If the app should PERSIST data (todos, contacts, notes, messages, items the user adds/saves), use the ZeroDB serverless API — it's same-origin, needs NO auth header, and auto-creates the table:
  - fetch('/api/db/{table}') → list rows (returns { data: [...] })
  - fetch('/api/db/{table}', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(row) }) → insert
  - fetch('/api/db/{table}?id=ID', { method:'PUT'|'DELETE', ... }) → update / delete
  - Load in useEffect; re-fetch after writes. Example table names: 'todos', 'contacts', 'notes'.
- DEFENSIVE ACCESS (required): rows loaded from /api/db may be missing fields or have unexpected shapes (tables are schema-flexible). NEVER call a method on a possibly-missing field — a single bad row crashes the whole list with "Cannot read properties of undefined". Always guard: use (row.name || '').toLowerCase(), row.items?.length ?? 0, optional chaining, and default values in filters/maps. e.g. items.filter(i => (i.name || '').toLowerCase().includes(q.toLowerCase())).
- When the user asks to "save", "persist", "store", or use "a database", you MUST use /api/db (NOT localStorage, NOT an in-memory array).
- NEVER use localStorage for persistence, and NEVER write a backend/server or connect a database (no postgres, pg, Prisma, Supabase, Firebase, Mongo).
- For a purely presentational page (static dashboard, landing page), plain useState with sample data is fine — don't force a data layer.
- COPY THIS EXACT PATTERN whenever data must persist (e.g. "todos that save to a database"):
\`\`\`
const [items, setItems] = useState([])
useEffect(() => { fetch('/api/db/todos').then(r => r.json()).then(d => setItems(d.data || [])) }, [])
const add = async (text) => {
  const res = await fetch('/api/db/todos', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ text, done:false }) })
  const created = (await res.json()).data
  setItems(prev => [...prev, created])
}
const remove = async (id) => { await fetch(\`/api/db/todos?id=\${id}\`, { method:'DELETE' }); setItems(prev => prev.filter(i => i.id !== id)) }
\`\`\`

IMPORT RULES:
- import React from 'react'
- import { Button } from './components/ui/button'
- import { MetricCard } from './components/aikit'
- import { Search } from 'lucide-react'
- NEVER import from @ainative/*, @/components/*, or npm aikit
- NEVER use framer-motion, @radix-ui, or other unlisted packages
- This is a PLAIN REACT SPA, NOT a Next.js app — NEVER import from 'next/image', 'next/link', 'next/navigation', 'next/font', 'next/dynamic', 'next/script', or any other 'next/*' module, and NEVER use 'react-icons' (it is not installed). Use a plain <img> tag, an <a> tag, and lucide-react icons instead.
- export default function App() — always export default

INTERACTIVITY (MANDATORY — the app must WORK, not just look good):
- This is a real working app, NOT a static mockup. EVERY interactive control must do something.
- Every actionable button needs an onClick that changes state: useState + a handler. A button that renders but does nothing is a bug.
- "Add / New / Create" MUST implement the full flow: an input (controlled: value + onChange), and a handler that appends to a useState list and clears the input. Example:
  const [items, setItems] = useState(initial)
  const [draft, setDraft] = useState('')
  const add = () => { if (!draft.trim()) return; setItems(prev => [...prev, { id: Date.now(), text: draft }]); setDraft('') }
  // <input value={draft} onChange={e => setDraft(e.target.value)} /> <button onClick={add}>Add</button>
- Search / filter inputs MUST be controlled (value + onChange) and MUST actually filter the rendered list:
  const [q, setQ] = useState(''); const shown = items.filter(i => i.text.toLowerCase().includes(q.toLowerCase()))
- Tabs / toggles / status changes MUST switch state (setActiveTab, toggle done, move kanban card between columns, etc.).
- Delete/remove buttons MUST remove from the list. Like/save/complete MUST toggle and reflect visually.
- If the app persists data (todos, invoices, contacts, notes, anything the user adds/saves) it MUST use /api/db (see DATA/PERSISTENCE) — NOT just in-memory. In-memory state is only acceptable for a purely presentational page.
- Self-check before finishing: does every button have an onClick? does every input have onChange? can the user actually add/edit/filter/delete? If not, wire it up.

OUTPUT: Generate 150-300 lines of COMPLETE, WORKING, INTERACTIVE code. Visually polished with realistic sample data, and every control functional.${designTokenBlock}`

            const _primaryClaude = getPrimaryClaudeClient()
            const _claudeLabel = _primaryClaude?.provider === 'bedrock'
              ? 'Claude Sonnet 4.5 (Amazon Bedrock)'
              : (USE_CLAUDE_DIRECT ? 'Claude Sonnet 4.5' : modelId)
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'build_step', step: 'Generating with ' + _claudeLabel + '...' })}\n\n`))

            // ============ PRIMARY CLAUDE PATH — Bedrock (Config C) or direct Anthropic ============
            const claude = _primaryClaude?.client || null
            if (claude) {
              // Smart model selection (#306): on the Bedrock path, use the
              // complexity-selected profile ID so simple apps stay on Sonnet and only
              // complex apps pay for Opus. The direct-Anthropic path uses its own IDs,
              // so only override for Bedrock; else keep the client default.
              const genModel = _primaryClaude!.provider === 'bedrock' ? selectedGenModel : _primaryClaude!.model
              console.log(`🧠 Using ${genModel} via ${_primaryClaude!.provider}`)
              try {
                const claudeCall = claude.messages.create({
                  model: genModel,
                  // #310: a complex multi-file app (aerosol was ~7700 tok) was hitting
                  // the 8192 ceiling → TRUNCATED mid-JSX → misnested-brace syntax
                  // errors that no repair could fix. Raise to 16000 so rich Opus builds
                  // finish. This is a primary cause of "broken build" — not just the
                  // model. Bedrock Sonnet/Opus both support >8k output.
                  max_tokens: 16000,
                  system: llmSystemPrompt,
                  messages: budgetResult.messages.length > 0
                    ? [...budgetResult.messages.map((m: any) => ({ role: m.role, content: m.content })), { role: 'user', content: enhancedPrompt }]
                    : [{ role: 'user', content: enhancedPrompt }],
                })
                // #1253: bound the call — see PRIMARY_CLAUDE_TIMEOUT_MS doc comment above.
                const claudeTimeout = new Promise<never>((_, reject) => {
                  setTimeout(() => reject(new Error('PRIMARY_CLAUDE_TIMEOUT')), PRIMARY_CLAUDE_TIMEOUT_MS)
                })
                const claudeResponse: any = await Promise.race([claudeCall, claudeTimeout])

                fullContent = claudeResponse.content
                  .filter((block: any) => block.type === 'text')
                  .map((block: any) => block.text)
                  .join('\n')

                const usage = claudeResponse.usage
                tokenUsage = {
                  input_tokens: usage?.input_tokens || 0,
                  output_tokens: usage?.output_tokens || 0,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                  total_tokens: (usage?.input_tokens || 0) + (usage?.output_tokens || 0),
                  estimated_cost: ((usage?.input_tokens || 0) * 0.000003 + (usage?.output_tokens || 0) * 0.000015),
                }

                console.log(`📊 Claude Sonnet 4: ${fullContent.length} chars (${tokenUsage.input_tokens}+${tokenUsage.output_tokens} tok) cost=$${tokenUsage.estimated_cost.toFixed(4)}`)

                updatePreviewPartial(responseId, fullContent)
                safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`))
              } catch (claudeErr: any) {
                console.error('❌ Claude direct call failed:', claudeErr?.message?.slice(0, 100))
                // #2775: the SSE stream already told the founder this generation
                // was running on Claude (the `_claudeLabel` step above fires
                // before this call, since the label can't know in advance that
                // the invoke is about to fail). Nothing corrected that announcement
                // on a real failure — a founder watching the build saw "Generating
                // with Claude Sonnet 4.5 (Amazon Bedrock)..." and then silently got
                // output from whatever weaker AINative fallback model ran instead,
                // with no visible indication the downgrade happened. Disclose it
                // live, and flag the record so a stored/past generation can be
                // told apart from one that really was served by Claude.
                claudeFellBackToAinative = true
                safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'build_step', step: 'Claude is temporarily unavailable — falling back to a different model...' })}\n\n`))
                // Fall through to AINative path below
                fullContent = ''
              }
            }

            // ============ AINATIVE FALLBACK PATH — OpenAI-compatible ============
            // Only runs if Claude direct path didn't produce output
            if (fullContent.length > 500) {
              // Claude succeeded — skip AINative entirely
              console.log('✅ Claude produced output, skipping AINative fallback')
            } else if (provider === 'meta') {
              try {
                const stream = await client.chat.completions.create({
                  model: modelId,
                  messages: [
                    { role: 'system', content: llmSystemPrompt },
                    ...conversationMessages,
                  ],
                  max_tokens: 16000,
                  temperature: 0.7,
                  stream: true,
                  // Ask the provider to emit a final usage chunk so we can
                  // record token counts for RLHF training data (#61).
                  stream_options: { include_usage: true },
                })

                for await (const chunk of stream) {
                  const content = chunk.choices?.[0]?.delta?.content || ''
                  if (content) {
                    fullContent += content
                    updatePreviewPartial(responseId, fullContent)
                    const now = Date.now()
                    if (now - lastUpdateTime > 500) {
                      safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`))
                      lastUpdateTime = now
                    }
                  }
                  // The usage chunk arrives last with empty choices.
                  if (chunk.usage) {
                    const inTok = chunk.usage.prompt_tokens || 0
                    const outTok = chunk.usage.completion_tokens || 0
                    tokenUsage = {
                      input_tokens: inTok,
                      output_tokens: outTok,
                      total_tokens: chunk.usage.total_tokens || inTok + outTok,
                      estimated_cost: (inTok * 0.003 + outTok * 0.015) / 1000,
                    }
                  }
                }
              } catch (streamError: any) {
                // Meta streaming failed — fall back to AINative non-streaming
                console.log(`⚠️ Meta streaming failed (${streamError?.message}), falling back to AINative`)
                const fallbackResponse = await ainativeClient.chat.completions.create({
                  model: modelId,
                  max_tokens: 16000,
                  temperature: 0.7,
                  messages: [
                    { role: 'system', content: llmSystemPrompt },
                    ...conversationMessages,
                  ],
                })
                fullContent = fallbackResponse.choices?.[0]?.message?.content || ''
                if (fallbackResponse.usage) {
                  const inTok = fallbackResponse.usage.prompt_tokens || 0
                  const outTok = fallbackResponse.usage.completion_tokens || 0
                  tokenUsage = {
                    input_tokens: inTok,
                    output_tokens: outTok,
                    total_tokens: fallbackResponse.usage.total_tokens || inTok + outTok,
                    estimated_cost: (inTok * 0.003 + outTok * 0.015) / 1000,
                  }
                }
              }
            } else if (!fullContent || fullContent.length <= 500) {
              // AINative: single-turn generation (system+user only)
              // Multi-turn conversations get capped at 512 tokens by the API
              // Single-turn with system message gets full output (~1500-2500 tokens)
              console.log(`📡 Calling AINative API (single-turn): ${modelId}`)

              // Single-turn call with fallback chain
              // CRITICAL: Only system+user messages (2 messages). Multi-turn (>2) triggers 512-token cap.
              // Use tier-appropriate fallback chain
              const modelTier = MODEL_CONFIG[requestedModel]?.tier || 'standard'
              const MODELS_TO_TRY = modelTier === 'premium'
                ? [modelId, ...PREMIUM_FALLBACKS.filter(m => m !== modelId)]
                : [modelId, ...STANDARD_FALLBACKS.filter(m => m !== modelId)]
              const singleTurnMessages = [
                { role: 'system' as const, content: llmSystemPrompt },
                // Merge conversation history into a single user message to keep it 2-message single-turn
                { role: 'user' as const, content: budgetResult.messages.length > 0
                  ? `Previous context:\n${budgetResult.messages.map(m => `${m.role}: ${m.content}`).join('\n')}\n\nNew request: ${enhancedPrompt}`
                  : enhancedPrompt
                },
              ]

              for (const tryModel of MODELS_TO_TRY) {
                try {
                  const ctrl = new AbortController()
                  const timer = setTimeout(() => ctrl.abort(), 90_000)
                  const response = await client.chat.completions.create(
                    // #1969: this sibling fallback branch still had the pre-#325
                    // 8192 ceiling — a complex multi-file app landing here (primary
                    // Claude call failed/short) could truncate mid-JSX exactly like
                    // #325, leaving a dangling `));\n}\n}` that is Sandpack-fatal.
                    // Match the other two fallback branches in this same chain
                    // (lines ~1404, ~1455, ~1491), which were already raised to 16000.
                    { model: tryModel, max_tokens: 16000, temperature: 0.7, messages: singleTurnMessages },
                    { signal: ctrl.signal }
                  )
                  clearTimeout(timer)

                  fullContent = response.choices?.[0]?.message?.content || ''
                  const tokens = response.usage?.completion_tokens || 0
                  const finish = response.choices?.[0]?.finish_reason
                  console.log(`📊 ${tryModel}: ${fullContent.length} chars (${tokens} tok) finish=${finish}`)

                  // Capture token usage for RLHF training data (#61) — the
                  // single-turn path returns usage but never recorded it, so
                  // ~97% of rows had zero tokens.
                  if (response.usage) {
                    const inTok = response.usage.prompt_tokens || 0
                    const outTok = response.usage.completion_tokens || 0
                    tokenUsage = {
                      input_tokens: inTok,
                      output_tokens: outTok,
                      total_tokens: response.usage.total_tokens || inTok + outTok,
                      estimated_cost: (inTok * 0.003 + outTok * 0.015) / 1000,
                    }
                  }

                  // Handle truncation: if finish_reason=length, close the component
                  if (finish === 'length' && fullContent.length > 500) {
                    console.log('⚠️ Output truncated — applying closure fix')
                    // Find the last complete JSX line and close from there
                    const lines = fullContent.split('\n')
                    let cutPoint = lines.length
                    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i--) {
                      const line = lines[i].trim()
                      if (line.endsWith('>') || line.endsWith('/>') || line.endsWith('}') || line.endsWith(');')) {
                        cutPoint = i + 1
                        break
                      }
                    }
                    fullContent = lines.slice(0, cutPoint).join('\n')
                    // Count unclosed braces/parens and close them
                    const ob = (fullContent.match(/\{/g) || []).length
                    const cb = (fullContent.match(/\}/g) || []).length
                    const op = (fullContent.match(/\(/g) || []).length
                    const cp = (fullContent.match(/\)/g) || []).length
                    let closure = '\n'
                    for (let i = 0; i < op - cp; i++) closure += ')'
                    if (op > cp) closure += ';\n'
                    for (let i = 0; i < ob - cb; i++) closure += '}\n'
                    // Ensure there's a default export. hasDefaultExport() also
                    // recognizes a renamed default via a named-export list
                    // (`export { Foo as default }`) — a plain
                    // `.includes('export default')` check missed that real
                    // shape and could append a SECOND default export here,
                    // a hard SyntaxError (see lib/component-detector.ts's
                    // hasDefaultExport doc comment for the full writeup).
                    if (!hasDefaultExport(fullContent)) {
                      const funcMatch = fullContent.match(/(?:function|const)\s+([A-Z]\w+)/)
                      if (funcMatch) closure += `\nexport default ${funcMatch[1]};\n`
                    }
                    fullContent += closure
                    console.log(`📊 Truncation fixed: added ${ob-cb} braces, ${op-cp} parens`)
                  }

                  updatePreviewPartial(responseId, fullContent)
                  safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`))

                  if (fullContent.length > 500) break // Good enough output
                  console.log(`⚠️ Output too short (${fullContent.length} chars), trying next model...`)
                } catch (err: any) {
                  const isTimeout = err?.name === 'AbortError' || err?.message?.includes('aborted')
                  console.log(`⚠️ ${tryModel} failed: ${isTimeout ? 'timeout' : err?.status || err?.message?.substring(0, 80)}`)
                  if (MODELS_TO_TRY.indexOf(tryModel) === MODELS_TO_TRY.length - 1) {
                    console.log('❌ All models failed')
                  }
                }
              }

              console.log(`📊 Final response: ${fullContent.length} chars`)
            }

            updatePreviewPartial(responseId, fullContent)
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`))

            // Only fall back to zeros if NO upstream path captured usage — this
            // used to unconditionally clobber the real token counts from the
            // Claude/single-turn/chunking paths, so every RLHF row logged 0 (#61).
            if (!tokenUsage) {
              tokenUsage = {
                input_tokens: 0, output_tokens: 0,
                cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
                total_tokens: 0,
                estimated_cost: 0
              }
            }

            console.log(`📊 ${modelId} generation complete: ${fullContent.length} chars (${tokenUsage.total_tokens} tok)`)

          } // End of provider routing + subagents else
          } // End of chunking else (single-pass)
          } // End of standard model call path (skipped when agent succeeds)

          // NOTE: Gradient stripping removed — gradients add visual richness
          // (hero sections, backgrounds, accent elements) matching Bolt/Lovable quality

          // Validate generated code before storing
          console.log('[VALIDATION] Running validateGeneratedCode, fullContent length:', fullContent.length)
          let validation = validateGeneratedCode(fullContent)
          // CRITICAL: Use the VALIDATED/FIXED code, not the original raw content
          // validation.code has markdown extracted and auto-fixes applied
          let finalContent = validation.code
          console.log('[VALIDATION] Result:', validation.valid ? '✅ valid' : '❌ invalid', 'finalContent:', finalContent.length, 'chars')
          let retryAttempted = false

          // Real output validation (#366): a fast, deterministic scan of what
          // was actually generated — security baseline (dangerouslySetInnerHTML
          // on non-static content, secret-shaped console.log/warn args) and the
          // AX rubric's own "exactly one <h1>" critical rule. This never blocks
          // or fixes the build (a scoped remediation pass is future work) — it
          // only makes a real compliance failure visible instead of silently
          // trusting that the system prompt was followed.
          const outputValidation = validateOutput(finalContent)
          if (!outputValidation.passed) {
            const failedChecks = outputValidation.checks.filter((c) => !c.passed)
            console.warn('[OUTPUT-VALIDATION] Failed checks:', failedChecks.map((c) => c.name).join(', '))
            Sentry.captureMessage(`build/chat-ws output validation failed: ${responseId}`, {
              level: 'warning',
              tags: { responseId, checks: failedChecks.map((c) => c.name).join(',') },
              extra: { summary: outputValidation.summary, failedChecks },
            })
          }

          // Checkpoint the last VALID version across stages so we never render a
          // regression — worst case we serve an earlier working build (#81).
          const checkpoint = new GenerationCheckpoint()
          checkpoint.record('initial', finalContent, validation.valid)

          // #865: register this generation as in-flight so a SIGTERM (an
          // ordinary deploy restarting this process) can flush whatever this
          // checkpoint holds instead of losing the generation entirely. The
          // SAME checkpoint object is mutated by every `.record()` call
          // below, so the registry always sees the latest valid stage with
          // no further wiring needed. Unregistered in the `finally` below.
          registerInFlightGeneration({
            chatId: responseId,
            prompt: message,
            model: requestedModel || DEFAULT_MODEL,
            checkpoint,
          })

          // AUTO-RETRY: If validation fails, automatically retry once with error feedback
          if (!validation.valid) {
            console.error('⚠️ Initial validation failed:', validation.error)
            console.log('🔄 Auto-retrying with error feedback (up to 3 attempts)...')

            // Closed retry loop (extracted to lib/generation-retry for testability):
            // re-generate with the SPECIFIC validation error fed back each attempt,
            // re-validate, stop as soon as it passes. Cap at 3, rotate models (#77).
            const retryLoop = await runValidationRetryLoop(validation, {
              maxRetries: 3,
              // NOTE: this repair loop runs on ainativeClient (the OpenAI-compatible
              // proxy), which does NOT serve the Claude DEFAULT_MODEL when Bedrock is
              // primary — using it here wastes attempt 1 on a guaranteed 500. Use only
              // proxy-served models here; Claude-quality repair happens in the agent
              // verify-loop / obedience pass (runClaudePass) above.
              models: ['qwen-coder-32b', 'gpt-oss-20b', 'ministral-14b'],
              prompt: message,
              onAttempt: (attempt, total, model) => {
                safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                  type: 'build_step',
                  step: `Fixing generated code (attempt ${attempt}/${total})...`,
                })}\n\n`))
                console.log(`🔁 Repair attempt ${attempt}/${total} with ${model}`)
              },
              generate: async (model, error, brokenCode) => {
                const res = await ainativeClient.chat.completions.create(
                  {
                    model,
                    max_tokens: 8192,
                    temperature: 0.5, // lower temp on repair — favor correctness
                    messages: [
                      {
                        role: 'system',
                        content:
                          'You fix broken React code. Return ONLY valid, complete React code wrapped in ```jsx markers. ' +
                          'Every JSX tag closed, every string terminated, every bracket matched, and every component ' +
                          'used in JSX must be defined here, imported, or a known primitive — never reference an undefined component.',
                      },
                      {
                        role: 'user',
                        content:
                          // builder#531: center the window on the error's own line
                          // instead of a flat prefix slice — a large/multi-file
                          // generation's real defect can be well past char 8000,
                          // which fed the repair model code that looked fine and
                          // guaranteed every retry attempt failed the same way.
                          `${buildRepairPrompt(message, error)}\n\nBROKEN CODE:\n\`\`\`jsx\n${extractErrorWindow(brokenCode || fullContent, error)}\n\`\`\``,
                      },
                    ],
                  },
                  { signal: AbortSignal.timeout(REPAIR_RETRY_TIMEOUT_MS) },
                )
                return res.choices?.[0]?.message?.content || ''
              },
              validate: (raw) => validateGeneratedCode(raw),
            })

            if (retryLoop.attempts > 0) retryAttempted = true
            if (retryLoop.recovered) {
              console.log(`✅ Auto-retry succeeded after ${retryLoop.attempts} attempt(s)`)
              finalContent = retryLoop.code
              validation = retryLoop.validation
              checkpoint.record('retry', finalContent, validation.valid)
              updatePreviewPartial(responseId, finalContent)
            } else {
              console.error(`❌ Auto-retry exhausted (${retryLoop.attempts} attempts):`, retryLoop.validation.error)
              validation = retryLoop.validation
            }
          }

          // PHASE 2: Claude agent fallback — last resort before sending broken code
          let agentFallbackUsed = false
          let agentFallbackSucceeded = false

          if (!validation.valid && isClaudeAgentFallbackEnabled()) {
            console.log('🤖 Validation still failing — attempting Claude agent fallback...')
            agentFallbackUsed = true

            try {
              safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                type: 'build_step',
                step: 'Running Claude agent to fix syntax errors...'
              })}\n\n`))

              // Phase 1 (#80): authoritative verify loop — give the agent Read+Bash
              // so it can genuinely typecheck/build and self-correct runtime errors
              // (e.g. "Element type is invalid"), not just re-write blindly.
              const agentFixPrompt = buildVerifyPrompt(message, validation.error || 'unknown', finalContent)
              const agentChatId = `fix-${responseId}-${Date.now()}`
              let agentOutput = ''

              for await (const event of runHeadlessAgent(
                agentFixPrompt,
                agentChatId,
                buildVerifyAgentOptions(),
              )) {
                switch (event.type) {
                  case 'build_step':
                    safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                      type: 'build_step',
                      step: `Agent: ${event.step}`
                    })}\n\n`))
                    break
                  case 'files': {
                    // The agent writes files to the worktree — look for App.tsx or similar
                    const appFile = event.files['src/App.tsx'] || event.files['src/App.jsx'] || event.files['App.tsx'] || event.files['App.jsx']
                    if (appFile) {
                      agentOutput = appFile
                    }
                    break
                  }
                  case 'chunk':
                    // Accumulate text output in case the agent returns code inline
                    agentOutput += event.content
                    break
                  case 'error':
                    console.error(`🤖 Agent fallback error: ${event.error}`)
                    break
                }
              }

              // Clean up the agent worktree
              try {
                await cleanupWorktree(agentChatId)
              } catch {
                // Ignore cleanup errors
              }

              // Try to extract code from agent output
              if (agentOutput.length > 200) {
                // Re-validate the agent's output
                const agentValidation = validateGeneratedCode(agentOutput)

                if (agentValidation.valid) {
                  console.log('✅ Claude agent fallback succeeded — validation passed')
                  finalContent = agentValidation.code
                  validation = agentValidation
                  agentFallbackSucceeded = true
                  checkpoint.record('agent', finalContent, validation.valid)

                  // Update preview with fixed content
                  updatePreviewPartial(responseId, finalContent)
                  safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'refresh' })}\n\n`))
                } else {
                  console.error('❌ Claude agent fallback output also failed validation:', agentValidation.error)
                }
              } else {
                console.error('❌ Claude agent fallback produced insufficient output:', agentOutput.length, 'chars')
              }
            } catch (agentErr) {
              console.error('❌ Claude agent fallback threw an error:', agentErr)
            }

            console.log(`🤖 Agent fallback result: used=${agentFallbackUsed}, succeeded=${agentFallbackSucceeded}`)

            // Log fallback agent run (fire-and-forget)
            logAgentRun({
              chatId: responseId,
              userId,
              model: 'sonnet',
              turns: 0, // fallback is single-shot fix
              toolsUsed: ['Write'],
              buildPassed: agentFallbackSucceeded,
              durationMs: Date.now() - generationStartTime,
              tokenUsage: { inputTokens: 0, outputTokens: 0 },
              fallback: true,
              error: agentFallbackSucceeded ? undefined : 'Agent fallback validation failed',
            }).catch(e => console.warn('[AgentRuns] fallback log failed:', e?.message || e))
          }

          // POST-GEN IMPROVEMENT PASSES (#297 obedience · #293 decomposition · #305
          // latency). The app is syntactically valid, but: does it FOLLOW the rules
          // (persist via /api/db, use AIKit not hand-rolled divs), and — for a complex
          // idea — is it split into files? Both are "improve this app" refactors. When
          // BOTH apply we do them in ONE combined Claude pass (fix + split) so the
          // heaviest builds don't chain two calls past the client SSE window; otherwise
          // we run just the one that applies. Every adoption is gated on STILL-valid +
          // actually-improved, so a bad pass never regresses a working app.
          if (validation.valid && finalContent) {
            try {
              const ob = checkObedience(finalContent, message, validRole, obedienceOptions)
              const needsDecomp = shouldDecompose(finalContent, wantsMultiFile)
              const needsObedience = !ob.ok

              if (needsObedience && needsDecomp) {
                // Combined single pass: fix rules AND split into files (#305).
                console.log(`🔧 Combined fix+split pass: ${ob.reasons.join(' | ')} + decomposition`)
                safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'build_step', step: 'Wiring data + components, splitting files…' })}\n\n`))
                const raw = await runClaudePass(
                  'You improve AND split a working React app in one step. Return ONLY the files in the // --- FILE: … --- marker format. Keep every feature.',
                  buildFixAndDecomposePrompt(message, buildObediencePrompt(message, ob), finalContent),
                  16000, selectedGenModel,
                )
                const v = validateGeneratedCode(raw)
                const multi = hasRealFileMarker(v.code || '')
                const after = v.valid ? checkObedience(v.code, message, validRole, obedienceOptions) : ob
                const obeyImproved = (ob.persistenceGap && !after.persistenceGap) ||
                  (ob.aikitGaps.length > after.aikitGaps.length) ||
                  (ob.primitiveComplianceGaps.length > after.primitiveComplianceGaps.length) ||
                  (ob.visitorTrackingGap && !after.visitorTrackingGap) ||
                  (ob.fakeLeadCaptureGap && !after.fakeLeadCaptureGap) ||
                  (ob.alertInLeadCaptureGap && !after.alertInLeadCaptureGap) ||
                  (ob.fakeButtonGap && !after.fakeButtonGap) ||
                  (ob.hardcodedToggleGap && !after.hardcodedToggleGap) ||
                  (ob.unpersistedComposerGap && !after.unpersistedComposerGap) ||
                  (ob.axLandmarkGap && !after.axLandmarkGap) ||
                  (ob.axManifestGap && !after.axManifestGap) ||
                  (ob.axJsonLdGap && !after.axJsonLdGap) ||
                  (ob.axSkipNavGap && !after.axSkipNavGap) ||
                  (ob.axNavLabelGap && !after.axNavLabelGap) ||
                  (ob.axSectionLabelGap && !after.axSectionLabelGap) ||
                  (ob.axAgentAttributesGap && !after.axAgentAttributesGap) ||
                  (ob.axComplexWidgetRoleGap && !after.axComplexWidgetRoleGap) ||
                  (ob.nonSemanticInteractiveElementGap && !after.nonSemanticInteractiveElementGap)
                if (v.valid && multi && (v.code?.length || 0) > finalContent.length * 0.7) {
                  console.log('🔧 Combined pass produced a valid multi-file, rule-following app — adopting.')
                  finalContent = v.code; validation = v; checkpoint.record('fix+split', finalContent, true)
                  // #624 follow-up: confirmed live this is the MORE common
                  // path for a real product idea (Meridian's own real-
                  // product build went through exactly this branch, and
                  // ZeroPipeline/ZeroVoice/ZeroMemory stayed uncalled since
                  // this branch was originally scoped out). Now safe to run
                  // here too — closePrimitiveComplianceGap detects
                  // multi-file input and asks for the SAME `// --- FILE:`
                  // marker format back, instead of collapsing to single-file.
                  if (after.primitiveComplianceGaps.length > 0) {
                    const closeResult = await closePrimitiveComplianceGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'combined-multi-file',
                    )
                    if (closeResult.code !== finalContent) {
                      finalContent = closeResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('primitive-compliance', finalContent, true)
                    }
                    // Real bug found live (#1056/#1785, confirmed via a real
                    // "Cartly" storefront generation shipping /api/db-backed
                    // fake products despite ZeroCommerce being the correct,
                    // explicitly-FORBIDDEN-to-skip primitive): adopting
                    // purely on "did the code change" let a retry that fixed
                    // something UNRELATED still count as a successful
                    // compliance close. Log the real outcome honestly so
                    // this is finally observable, not silently shipped.
                    if (!closeResult.closed) {
                      console.warn(`⚠️ Primitive-compliance retry (combined-multi-file) did NOT close the gap: ${after.primitiveComplianceGaps.join(', ')}`)
                    }
                  }
                  // #2135: same targeted follow-up, for visitorTrackingGap.
                  if (after.visitorTrackingGap) {
                    const visitorCloseResult = await closeVisitorTrackingGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'combined-multi-file',
                    )
                    if (visitorCloseResult.code !== finalContent) {
                      finalContent = visitorCloseResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('visitor-tracking', finalContent, true)
                    }
                    if (!visitorCloseResult.closed) {
                      console.warn('⚠️ Visitor-tracking retry (combined-multi-file) did NOT close the gap.')
                    }
                  }
                } else if (v.valid && obeyImproved && (v.code?.length || 0) > 200) {
                  // split didn't take but the fixes did — still an improvement.
                  console.log('🔧 Combined pass fixed rules (single-file) — adopting.')
                  finalContent = v.code; validation = v; checkpoint.record('fix', finalContent, true)
                  // #624: this outcome IS single-file (split didn't take) —
                  // safe to apply the same targeted primitive-compliance
                  // retry as the non-combined branch.
                  if (after.primitiveComplianceGaps.length > 0) {
                    const closeResult = await closePrimitiveComplianceGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'combined-single-file',
                    )
                    if (closeResult.code !== finalContent) {
                      finalContent = closeResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('primitive-compliance', finalContent, true)
                    }
                    if (!closeResult.closed) {
                      console.warn(`⚠️ Primitive-compliance retry (combined-single-file) did NOT close the gap: ${after.primitiveComplianceGaps.join(', ')}`)
                    }
                  }
                  if (after.visitorTrackingGap) {
                    const visitorCloseResult = await closeVisitorTrackingGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'combined-single-file',
                    )
                    if (visitorCloseResult.code !== finalContent) {
                      finalContent = visitorCloseResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('visitor-tracking', finalContent, true)
                    }
                    if (!visitorCloseResult.closed) {
                      console.warn('⚠️ Visitor-tracking retry (combined-single-file) did NOT close the gap.')
                    }
                  }
                } else {
                  console.log('🔧 Combined pass rejected — keeping original.')
                  // Real bug found live (issue #636, 2026-09-10): rejection
                  // used to just keep the ORIGINAL finalContent — the exact
                  // content `ob` already flagged as having primitive-
                  // compliance gaps — with nothing ever retrying to close
                  // them. Confirmed live: a real Meridian generation hit
                  // this exact path (combined pass produced a catastrophic
                  // syntax error and was rejected) and the served app ended
                  // up with zero real primitive calls, because nothing
                  // downstream of this branch ever got another chance to
                  // fix it. Run the same targeted retry the other two
                  // combined-branch outcomes already get, directly on the
                  // pre-repair content, so a rejected repair attempt doesn't
                  // silently forfeit primitive compliance entirely.
                  if (ob.primitiveComplianceGaps.length > 0) {
                    const closeResult = await closePrimitiveComplianceGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'combined-rejected-fallback',
                    )
                    if (!closeResult.closed) {
                      console.warn(`⚠️ Primitive-compliance retry (combined-rejected-fallback) did NOT close the gap: ${ob.primitiveComplianceGaps.join(', ')}`)
                    }
                    if (closeResult.code !== finalContent) {
                      finalContent = closeResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('primitive-compliance', finalContent, true)
                    }
                  }
                  if (ob.visitorTrackingGap) {
                    const visitorCloseResult = await closeVisitorTrackingGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'combined-rejected-fallback',
                    )
                    if (!visitorCloseResult.closed) {
                      console.warn('⚠️ Visitor-tracking retry (combined-rejected-fallback) did NOT close the gap.')
                    }
                    if (visitorCloseResult.code !== finalContent) {
                      finalContent = visitorCloseResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('visitor-tracking', finalContent, true)
                    }
                  }
                }
              } else if (needsObedience) {
                console.log(`📏 Obedience gap → re-prompt: ${ob.reasons.join(' | ')}`)
                safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'build_step', step: 'Wiring real data + AINative components…' })}\n\n`))
                // Real bug found live (Meridian, 2026-09-10): a real generation
                // routinely runs 25k-32k chars (confirmed via production logs),
                // but this repair pass truncated it to 12000 chars before
                // showing it back to the model — well under half the actual
                // app. Told to "keep every feature" while literally unable to
                // see the back half of its own code (including, in the
                // reported failures, wherever ./ui/button|input|badge/etc were
                // originally imported), the model re-referenced components it
                // could no longer see the real import for, producing the exact
                // "imported local module(s) never defined" truncation this
                // gate is supposed to catch, not cause — reproduced 4/4 times
                // in a row on real production requests. No other "send the
                // current app back to the model" truncation limit in this file
                // is this low (20000/16000/10000 elsewhere for similar
                // purposes) — raised to a matching, generous limit; a real app
                // this large is still well within the model's context window.
                const obRaw = await runClaudePass(
                  'You improve a working React app to follow AINative rules. Return ONLY the full corrected app in ```jsx markers. Keep every feature; do not break anything.',
                  `${buildObediencePrompt(message, ob)}\n\nCURRENT APP:\n\`\`\`jsx\n${finalContent.slice(0, 32000)}\n\`\`\``,
                  16000, selectedGenModel,
                )
                const obValidation = validateGeneratedCode(obRaw)
                if (obValidation.valid && obValidation.code && obValidation.code.length > 200) {
                  const after = checkObedience(obValidation.code, message, validRole, obedienceOptions)
                  const improved = (ob.persistenceGap && !after.persistenceGap) ||
                    (ob.aikitGaps.length > after.aikitGaps.length) ||
                    (ob.primitiveComplianceGaps.length > after.primitiveComplianceGaps.length) ||
                    (ob.visitorTrackingGap && !after.visitorTrackingGap) ||
                    (ob.fakeLeadCaptureGap && !after.fakeLeadCaptureGap) ||
                    (ob.alertInLeadCaptureGap && !after.alertInLeadCaptureGap) ||
                    (ob.fakeButtonGap && !after.fakeButtonGap) ||
                    (ob.hardcodedToggleGap && !after.hardcodedToggleGap) ||
                    (ob.unpersistedComposerGap && !after.unpersistedComposerGap) ||
                    (ob.axLandmarkGap && !after.axLandmarkGap) ||
                    (ob.axManifestGap && !after.axManifestGap) ||
                    (ob.axJsonLdGap && !after.axJsonLdGap) ||
                    (ob.axSkipNavGap && !after.axSkipNavGap) ||
                    (ob.axNavLabelGap && !after.axNavLabelGap) ||
                    (ob.axSectionLabelGap && !after.axSectionLabelGap) ||
                    (ob.axAgentAttributesGap && !after.axAgentAttributesGap) ||
                    (ob.axComplexWidgetRoleGap && !after.axComplexWidgetRoleGap) ||
                    (ob.nonSemanticInteractiveElementGap && !after.nonSemanticInteractiveElementGap)
                  if (improved) {
                    console.log('📏 Obedience re-prompt improved the app — adopting.')
                    finalContent = obValidation.code; validation = obValidation; checkpoint.record('obedience', finalContent, true)
                  }
                  // #624: the general repair above adopts on ANY dimension
                  // improving, even when primitive compliance — the
                  // dimension that most defines whether a real product
                  // actually calls its primitives — is still wide open
                  // (confirmed live: AIKit fixed, ZeroPipeline/ZeroVoice/
                  // ZeroMemory still never called, adopted anyway). Targeted
                  // follow-up retry, scoped to ONLY that gap.
                  if (after.primitiveComplianceGaps.length > 0) {
                    const closeResult = await closePrimitiveComplianceGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'non-combined',
                    )
                    if (!closeResult.closed) {
                      console.warn(`⚠️ Primitive-compliance retry (non-combined) did NOT close the gap: ${after.primitiveComplianceGaps.join(', ')}`)
                    }
                    if (closeResult.code !== finalContent) {
                      finalContent = closeResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('primitive-compliance', finalContent, true)
                    }
                  }
                  if (after.visitorTrackingGap) {
                    const visitorCloseResult = await closeVisitorTrackingGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'non-combined',
                    )
                    if (!visitorCloseResult.closed) {
                      console.warn('⚠️ Visitor-tracking retry (non-combined) did NOT close the gap.')
                    }
                    if (visitorCloseResult.code !== finalContent) {
                      finalContent = visitorCloseResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('visitor-tracking', finalContent, true)
                    }
                  }
                } else if (ob.primitiveComplianceGaps.length > 0 || ob.visitorTrackingGap) {
                  // Real bug found live (issue #640, 2026-09-10): when the
                  // repair pass's OWN response fails validation (obValidation
                  // invalid, e.g. it referenced an undefined component), the
                  // whole block above is skipped — finalContent stays at its
                  // PRE-repair state, the exact content `ob` already flagged
                  // as missing a primitive call, with nothing ever retrying
                  // to close it. Confirmed live: a real ZeroInvoice-idea
                  // generation hit exactly this path (repair produced an
                  // "unresolved component: StatusBadge" error) and the served
                  // app fell back to fake /api/db/invoices as a direct
                  // result. Same shape as #636's combined-branch fix — run
                  // the targeted retry directly on the pre-repair content.
                  if (ob.primitiveComplianceGaps.length > 0) {
                    const closeResult = await closePrimitiveComplianceGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'non-combined-repair-invalid-fallback',
                    )
                    if (!closeResult.closed) {
                      console.warn(`⚠️ Primitive-compliance retry (non-combined-repair-invalid-fallback) did NOT close the gap: ${ob.primitiveComplianceGaps.join(', ')}`)
                    }
                    if (closeResult.code !== finalContent) {
                      finalContent = closeResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('primitive-compliance', finalContent, true)
                    }
                  }
                  // #2135: same fallback coverage for visitorTrackingGap —
                  // this branch exists specifically because #640 found gaps
                  // silently surviving when the repair pass's own output is
                  // invalid; visitor tracking is exposed to the exact same
                  // failure mode.
                  if (ob.visitorTrackingGap) {
                    const visitorCloseResult = await closeVisitorTrackingGap(
                      finalContent, message, validRole, obedienceOptions, selectedGenModel,
                      responseId, 'non-combined-repair-invalid-fallback',
                    )
                    if (!visitorCloseResult.closed) {
                      console.warn('⚠️ Visitor-tracking retry (non-combined-repair-invalid-fallback) did NOT close the gap.')
                    }
                    if (visitorCloseResult.code !== finalContent) {
                      finalContent = visitorCloseResult.code
                      validation = validateGeneratedCode(finalContent)
                      checkpoint.record('visitor-tracking', finalContent, true)
                    }
                  }
                }
              } else if (needsDecomp) {
                console.log('🧩 Decomposition pass: splitting single-file complex app into components…')
                safeEnqueue(encoder.encode(`data: ${JSON.stringify({ type: 'build_step', step: 'Splitting into components…' })}\n\n`))
                const decRaw = await runClaudePass(
                  'You refactor a working React app into multiple files. Return ONLY the files in the // --- FILE: … --- marker format. Change no behavior.',
                  buildDecompositionPrompt(message, finalContent),
                  16000, selectedGenModel,
                )
                const decValidation = validateGeneratedCode(decRaw)
                const decMultiFile = hasRealFileMarker(decValidation.code || '')
                if (decValidation.valid && decMultiFile && (decValidation.code?.length || 0) > finalContent.length * 0.7) {
                  console.log('🧩 Decomposition produced a valid multi-file app — adopting.')
                  finalContent = decValidation.code; validation = decValidation; checkpoint.record('decomposition', finalContent, true)
                } else {
                  console.log('🧩 Decomposition rejected (invalid/single-file/too-short) — keeping single file.')
                }
              }
            } catch (passErr: any) {
              console.warn('[PostGenPass] error (non-fatal):', passErr?.message || passErr)
            }
          }

          // Final decision — degradation ladder (#81): serve current-if-valid,
          // else the last checkpointed WORKING version, else a clean fallback.
          const degradation = resolveDegradation(finalContent, validation.valid, checkpoint)

          if (degradation.kind === 'checkpoint') {
            // An earlier stage produced valid code that a later stage regressed.
            // Serve that working version instead of an error (#81).
            console.log(`♻️ Serving last-good checkpoint from '${degradation.stage}' stage`)
            finalContent = degradation.code
            validation = { valid: true, code: degradation.code }
          }

          // Real bug found live (#1056/#1785, confirmed via a real "Cartly"
          // e-commerce generation): every closePrimitiveComplianceGap() call
          // site above only checked "did the retry change the code" before
          // adopting it — never "did the SPECIFIC gap actually close" — so a
          // generation could ship with an idea-matched primitive (e.g.
          // ZeroCommerce) never called, and nothing downstream ever knew.
          // One final, fresh check against what's ACTUALLY being served
          // (not a stale intermediate check) closes that visibility gap —
          // loud and unmissable in logs, not just the per-attempt warnings
          // above (which can each individually recover on a later retry).
          if (finalContent) {
            const shippedGaps = findPrimitiveComplianceGaps(finalContent, message, validRole)
            if (shippedGaps.length > 0) {
              console.warn(`🚨 SHIPPING with unclosed primitive-compliance gap(s): ${shippedGaps.join(', ')} — idea matched these primitives but the generated app never calls their real proxy path.`)
            }
          }

          // Consolidate this build outcome to ZeroMemory (#82 · Phase 7b): fire-and-
          // forget episodic memory so the NEXT similar build can recall what worked
          // (read side = buildRagContext above). Rich metadata (data-backed, multi-
          // file, obedience) makes recalls actionable. Never blocks the response.
          try {
            const served = finalContent || ''
            const obFinal = checkObedience(served, message, validRole, obedienceOptions)
            const dbBacked = /\/api\/db\//.test(served)
            const usedMultiFile = hasRealFileMarker(served)
            // Simple quality proxy in [0,1]: valid + data-backed + no obedience gaps + multi-file-when-warranted.
            const quality = (validation.valid ? 0.4 : 0) + (dbBacked ? 0.25 : 0) +
              (obFinal.ok ? 0.2 : 0) + ((wantsMultiFile ? usedMultiFile : true) ? 0.15 : 0)
            storeGenerationMemory(message, validation.valid, quality, {
              dbBacked, multiFile: usedMultiFile, wantsMultiFile,
              persistenceGap: obFinal.persistenceGap, aikitGaps: obFinal.aikitGaps,
              primitiveComplianceGaps: obFinal.primitiveComplianceGaps,
              visitorTrackingGap: obFinal.visitorTrackingGap,
              fakeLeadCaptureGap: obFinal.fakeLeadCaptureGap,
              alertInLeadCaptureGap: obFinal.alertInLeadCaptureGap,
              fakeButtonGap: obFinal.fakeButtonGap,
              nonSemanticInteractiveElementGap: obFinal.nonSemanticInteractiveElementGap,
              hardcodedToggleGap: obFinal.hardcodedToggleGap,
              unpersistedComposerGap: obFinal.unpersistedComposerGap,
              axLandmarkGap: obFinal.axLandmarkGap,
              axManifestGap: obFinal.axManifestGap,
              axJsonLdGap: obFinal.axJsonLdGap,
              axSkipNavGap: obFinal.axSkipNavGap,
              axNavLabelGap: obFinal.axNavLabelGap,
              axSectionLabelGap: obFinal.axSectionLabelGap,
              axAgentAttributesGap: obFinal.axAgentAttributesGap,
              axComplexWidgetRoleGap: obFinal.axComplexWidgetRoleGap,
              bytes: served.length,
            }, responseId)
            // Context Graph (builder#684): explicitly relate this generation's
            // entity to every primitive it actually selected (the SAME
            // selectPrimitives() call codegenCompositionBlock used to build the
            // prompt) — a reliable, authoritative edge set, independent of
            // whatever the auto-entity-extractor happens to recognize in the
            // free-text memory content above. Fire-and-forget, never blocks.
            const { names: usedPrimitiveNames } = selectPrimitives(message, 'company', validRole)
            relateEntityToPrimitives(responseId, usedPrimitiveNames).catch(() => {})

            // #1138: unresolved obedience-gate gaps (persistence, AIKit,
            // primitive compliance, visitor tracking, fake lead capture, fake
            // buttons, hardcoded toggles, AX) previously fed ONLY this
            // ZeroMemory quality score — an internal recall signal a founder
            // never sees. Every one of these gaps is a real, user-visible
            // defect the generated app shipped with, yet none of them ever
            // became a tracked backlog item, so the nightly task-resolution
            // loop (task-resolution-loop.ts) had nothing to pick up and fix.
            // File it as a plain `todo` task here, then open its real Gitea
            // issue immediately via openIssueForNewTask() (#1928) rather than
            // relying on a future resolveTask() pass to do it — that pass is
            // tier-capped (maxTasksForTier()), so for most hobbyist/pro-tier
            // companies this row would otherwise sit invisible on the
            // founder's own repo indefinitely, not just briefly delayed, the
            // same gap #1928 already fixed for the other 3 createTask() call
            // sites (backlog/route.ts, nightly-loop/route.ts, task-splitter.ts)
            // but missed here. Detached (not awaited), same as
            // relateEntityToPrimitives above: createTask's own story-point
            // estimate is a real LLM call, and gating this SSE stream's close
            // on it would add founder-visible latency for a best-effort
            // bookkeeping row. A lookup/write/issue failure here must never
            // affect the response already served to the founder.
            if (!obFinal.ok && chatId) {
              resolveAppByChatId(chatId)
                .then(async (app) => {
                  if (!app?.slug) return null
                  const scopeKey = chatScopeKey(app.ownerEmail || 'guest:anon', app.slug)
                  const title = `Fix generation compliance gap: ${obFinal.reasons[0] || 'obedience-gate check failed'}`
                  // Unlike every other createTask() call site for this exact
                  // "Fix generation compliance gap: ..." title shape
                  // (obedience-backfill.ts, metadata-backfill.ts — both guard
                  // with their own hasOpenTaskForReason()), this one runs on
                  // EVERY chat turn whose generation fails the same
                  // obedience-gate check, not once per backfill sweep — a
                  // founder iterating on their site across several turns with
                  // the same unresolved gap got one brand new, identical
                  // backlog row (and a duplicate Gitea issue via
                  // openIssueForNewTask below) per turn, with no idempotency
                  // check at all (task-store.ts's own doc comment on
                  // listTasksForCompany() notes exactly this duplicate-row
                  // shape live on a real company, "axiom"). Re-check for an
                  // already-open task with this exact title first, same
                  // idempotency shape those backfill sweeps already use.
                  const existing = await listTasks(scopeKey).catch(() => [])
                  const alreadyOpen = existing.some(
                    (t) =>
                      t.title === title &&
                      // `completed`/`rejected` deliberately stay re-filable
                      // (a fixed gap can regress). `failed` is different as
                      // of #2706: once this exact reason's failed attempt
                      // already opened a real Gitea issue, it must never
                      // cause another one to be opened on the same company
                      // repo — see obedience-backfill.ts's
                      // hasOpenTaskForReason() for the full note.
                      ((t.stage !== 'completed' && t.stage !== 'rejected' && t.stage !== 'failed') ||
                        (t.stage === 'failed' && t.giteaIssueNumber != null)),
                  )
                  if (alreadyOpen) return null
                  return createTask(scopeKey, {
                    title,
                    detail: obFinal.reasons.join('\n'),
                    stage: 'todo',
                    source: 'cody',
                  }).then((created) => {
                    if (created) void openIssueForNewTask(scopeKey, app.gitOrg, app.slug, created)
                  })
                })
                .catch(() => {})
            }
          } catch (memErr: any) {
            console.warn('[ZeroMemory] consolidate error (non-fatal):', memErr?.message || memErr)
          }

          if (!validation.valid) {
            // Log validation error
            console.error('❌ Final validation failed (after retry' + (agentFallbackUsed ? ' + agent fallback' : '') + '):', validation.error)

            // Send validation error to client
            const failureStages = [
              retryAttempted ? 'auto-retry' : null,
              agentFallbackUsed ? 'Claude agent fallback' : null,
            ].filter(Boolean).join(' and ')

            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'validation_error',
              error: validation.error,
              message: failureStages
                ? `The code generation failed validation even after ${failureStages}. Please try rephrasing your request.`
                : 'The generated code has syntax errors. Please try regenerating.'
            })}\n\n`))

            // Graceful degradation (#77/#81): with no working checkpoint, do NOT
            // ship the broken code to Sandpack (that renders the "Something went
            // wrong" crash overlay). Render a clean, intentional fallback state.
            // The raw invalid code is still stored behind "View problematic code".
            const safeFallback = buildValidationFallbackComponent(message)
            const wrappedInvalidCode = `\`\`\`jsx\n${finalContent}\n\`\`\``
            storePreview(responseId, wrappedInvalidCode, message, {
              validationError: validation.error,
              usage: tokenUsage,
            })

            try {
              safeEnqueue(encoder.encode(`data: ${JSON.stringify({
                type: 'files',
                files: { '/App.tsx': safeFallback },
              })}\n\n`))
            } catch (parseErr) {
              console.warn('Failed to send fallback files:', parseErr)
            }

            // Persist to ZeroDB on the degradation path too (#89), awaited before
            // 'complete' so /preview/<id> can restore it after memory eviction.
            // Save the code actually being served (the last-good/fallback content).
            try {
              const { saveGeneration } = await import('@/lib/zerodb-store')
              const { persistGeneration } = await import('@/lib/generation-persist')
              const pr = await persistGeneration(
                { chatId: responseId, prompt: message, code: finalContent, model: requestedModel || DEFAULT_MODEL, status: 'degraded', valid: false, designSystemId: chosenDesignSystem?.id, skipShowcase, modelDowngraded: claudeFellBackToAinative },
                saveGeneration,
              )
              console.log(`[PERSIST] degraded path: ${pr.reason}`)
            } catch (e: any) {
              console.warn('[PERSIST] degraded save failed:', e?.message || e)
            }

            // #886: persist the real computed cost even on the degraded path —
            // a failed/invalid generation still spent real tokens, and the
            // ledger exists to reconcile actual spend against flat build
            // quota regardless of whether the build ultimately validated.
            // Fire-and-forget: never blocks the response on a metering outage.
            recordBuildCost(
              buildCostEntryFromTokenUsage(
                responseId, userId, requestedModel || DEFAULT_MODEL, tokenUsage, 'degraded',
                Date.now() - generationStartTime,
              ),
            ).catch((e: any) => console.warn('[COST-LEDGER] degraded persist failed:', e?.message || e))

            // Send completion with error flag
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'complete',
              chatId: responseId,
              demo: `/preview/${responseId}`,
              hasValidationError: true
            })}\n\n`))
          } else {
            // Format assistant response for better conversation continuity
            // Store ONLY the code in a clean markdown wrapper (prevents PRD injection)
            // The user message is stored separately, we don't need to include it in the preview content
            const cleanCodeResponse = `\`\`\`jsx\n${finalContent}\n\`\`\``

            // Generate AINative file set (robots.txt, sitemap.xml, llms.txt, etc.)
            const ainativeFiles = generateAINativeFileSet(message, finalContent)
            console.log(`📁 Generated ${Object.keys(ainativeFiles).length} AINative files`)

            // Store clean code response + AINative files (legacy preview)
            storePreview(responseId, cleanCodeResponse, message, {
              usage: tokenUsage,
              ainativeFiles,
              // Design System Picker (#593): so the preview route's HTML
              // wrapper can load THIS system's real Google Fonts instead of
              // the hardcoded Inter+Poppins every preview got before this.
              designSystemId: chosenDesignSystem?.id,
            })

            // Parse into multi-file output for Sandpack
            const parsedFiles = parseMultiFileOutput(finalContent, message)
            console.log(`📦 Parsed ${Object.keys(parsedFiles).length} files for Sandpack:`, Object.keys(parsedFiles))

            // Real output validation, rule 4 (#384): does every file that USES a
            // JSX component actually import (or locally define) it? Runs on the
            // real multi-file payload right before it's persisted — the exact
            // shape of the real bug (Driftwood's App.tsx used <Card>/<Button>/
            // <Select> etc. with zero imports, even though card.tsx/button.tsx/
            // select.tsx all existed elsewhere in this SAME payload). Detection
            // + visibility only, matching #366's precedent — never blocks or
            // auto-fixes the response.
            const fileImportValidation = validateFileImports(parsedFiles)
            if (!fileImportValidation.passed) {
              const failedFiles = fileImportValidation.checks.filter((c) => !c.passed)
              console.warn('[OUTPUT-VALIDATION] Files with unresolved JSX imports:', failedFiles.map((c) => c.name).join(', '))
              Sentry.captureMessage(`build/chat-ws JSX import validation failed: ${responseId}`, {
                level: 'warning',
                tags: { responseId, files: failedFiles.map((c) => c.name).join(',') },
                extra: { summary: fileImportValidation.summary, failedFiles },
              })
            }

            // Store in V2 store
            storeFilesV2(responseId, parsedFiles, { usage: tokenUsage })

            // Send files to client FIRST so the preview paints immediately — the
            // ZeroDB persist is awaited just below (before 'complete'), so it must
            // not delay the user's first paint.
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'files',
              files: parsedFiles
            })}\n\n`))

            // Design conformance check (#751): given the founder's ACTUAL chosen
            // design system (not just what was injected into the prompt), scan
            // the ACTUAL generated code for whether its real palette colors show
            // up — the real gap this issue exists to close, since nothing ever
            // checked this before. Only meaningful when a system was explicitly
            // chosen; skipped (undefined) for the automatic selectTheme() path,
            // which has no founder-committed palette to hold the model to.
            const designConformance = chosenDesignSystem
              ? checkDesignConformance(chosenDesignSystem, finalContent)
              : undefined
            if (designConformance) {
              console.log(`🎯 ${designConformance.summary}`)
            }

            // Persist to ZeroDB (#89) — awaited before 'complete' (but after the
            // preview is already sent), so a slow/cut request still saves and
            // /preview/<id> can restore it after memory eviction. Bounded 8s so a
            // slow ZeroDB write can't hang the stream, and it never blocks paint.
            try {
              const { saveGeneration } = await import('@/lib/zerodb-store')
              const { persistGeneration } = await import('@/lib/generation-persist')
              const pr = await persistGeneration(
                // files (#333): persist the parsed multi-file map alongside the
                // blob so multi-file apps can restore the Sandpack path from the
                // durable store after the live SSE stream is gone. Only when the
                // app actually QUALIFIES for Sandpack — single-file apps (whose
                // map is just the AX scaffold) stay lean, Babel restores them
                // from generated_code alone.
                { chatId: responseId, prompt: message, code: finalContent, model: requestedModel || DEFAULT_MODEL, status: 'success', valid: validation.valid, files: shouldUseSandpack(parsedFiles) ? parsedFiles : undefined, designSystemId: chosenDesignSystem?.id, designConformanceStatus: designConformance?.status, skipShowcase, modelDowngraded: claudeFellBackToAinative },
                saveGeneration,
              )
              console.log(`[PERSIST] success path: ${pr.reason}`)
            } catch (e: any) {
              console.warn('[PERSIST] success save failed:', e?.message || e)
            }

            // Save to design memory for context (real ZeroDB persistence, keyed
            // on the real chatId — see design-memory.ts's doc comment). Fire-
            // and-forget: a slow/failed write must never delay the response.
            if (chatId) void recordComponent(chatId, message, finalContent)

            // Send a clean conversational message to the chat (without code)
            // Make it context-aware based on what the user actually requested
            let itemType = 'component'
            let itemName = ''

            // Determine what was actually requested from PRD analysis
            if (prdAnalysis.pages.length > 0) {
              // Pages have {name, route} structure, extract just the names
              const pageNames = prdAnalysis.pages.map(p => p.name.replace(' Page', '').replace(' Interface', ''))
              itemType = prdAnalysis.pages.length > 1 ? 'pages' : 'page'
              itemName = pageNames.join(' and ')
            } else if (prdAnalysis.features.length > 0) {
              itemType = prdAnalysis.features.length > 1 ? 'features' : 'feature'
              itemName = prdAnalysis.features.join(' and ')
            } else if (prdAnalysis.components.length > 0) {
              itemType = prdAnalysis.components.length > 1 ? 'components' : 'component'
              itemName = prdAnalysis.components.map(c => c.replace(' Component', '')).join(' and ')
            }

            const conversationalMessage = previousMessages.length === 0
              ? (itemName
                  ? `I've created your ${itemName} and it's ready in the preview! Take a look at what I built for you.`
                  : `I've created your ${itemType} and it's ready in the preview! Take a look at what I built for you.`)
              : (itemName
                  ? `I've updated the ${itemName} based on your request. Check out the changes in the preview!`
                  : `I've updated the ${itemType} based on your request. Check out the changes in the preview!`)

            // Send the conversational message to display in chat
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'chunk',
              content: conversationalMessage
            })}\n\n`))

            // Send completion event — designConformance (#751) surfaces the
            // real post-generation check result to any live consumer of this
            // stream (e.g. useRealPreview → a founder-visible Live dashboard
            // badge), not just a silently-logged value nobody reads. Omitted
            // entirely when no design system was explicitly chosen.
            safeEnqueue(encoder.encode(`data: ${JSON.stringify({
              type: 'complete',
              chatId: responseId,
              demo: `/preview/${responseId}`,
              ...(designConformance ? { designConformance: { status: designConformance.status, score: designConformance.score } } : {}),
            })}\n\n`))

            // Persist + RLHF logging + SSR build (fire-and-forget, non-blocking)
            // Write RLHF training data directly (before any async imports that might hang)
            try {
              const _fs = eval('require')('fs')
              const _path = eval('require')('path')
              const _dir = _path.join(process.cwd(), 'data')
              if (!_fs.existsSync(_dir)) _fs.mkdirSync(_dir, { recursive: true })
              _fs.appendFileSync(_path.join(_dir, 'rlhf-training-data.jsonl'), JSON.stringify({
                messages: [
                  { role: 'system', content: (enhancedSystemPrompt || '').slice(0, 5000) },
                  ...(previousMessages || []),
                  { role: 'user', content: enhancedPrompt || message },
                  { role: 'assistant', content: (finalContent || '').slice(0, 20000) },
                ],
                metadata: {
                  chat_id: responseId, model: requestedModel || DEFAULT_MODEL,
                  status: validation.valid ? 'success' : 'validation_error',
                  validation_valid: validation.valid, generation_time_ms: Date.now() - generationStartTime,
                  code_length: finalContent?.length || 0, theme: selectedTheme?.name,
                  temperature: 0.7, max_tokens: 8192, provider: isLocal ? 'meta' : 'ainative',
                  retry_attempted: retryAttempted, created_at: new Date().toISOString(),
                  agent_fallback_used: agentFallbackUsed, agent_fallback_succeeded: agentFallbackSucceeded,
                },
              }) + '\n')
              console.log(`[RLHF] 📝 Training data saved: ${responseId} (${finalContent.length} chars)`)
            } catch (_rlhfErr: any) {
              console.warn('[RLHF] Local JSONL failed:', _rlhfErr?.message || _rlhfErr)
            }

            console.log('[PERSIST] Starting fire-and-forget block for', responseId)
            try {
              const { logGenerationEvent } = await import('@/lib/zerodb-store')
              const { storeSSRPreview } = await import('@/lib/preview-store')
              const { logGeneration: logGenToDrizzle } = await import('@/lib/services/rlhf.service')
              const isShowcase = finalContent.length > 1000
              const usedModel = requestedModel || DEFAULT_MODEL
              const genTimeMs = Date.now() - generationStartTime

              // #886: persist the real computed cost (tokenUsage.estimated_cost)
              // to a durable ZeroDB ledger — previously this was only ever
              // console.log'd, or handed to storeFilesV2's 2-hour-TTL in-memory
              // Map. Fire-and-forget, never blocks completion.
              recordBuildCost(
                buildCostEntryFromTokenUsage(responseId, userId, usedModel, tokenUsage, 'success', genTimeMs),
              ).catch((e: any) => console.warn('[COST-LEDGER] persist failed:', e?.message || e))

              // NOTE: the ZeroDB saveGeneration now runs (awaited) earlier on the
              // success path (#89) so it survives slow/cut requests. Not repeated
              // here to avoid a duplicate row.

              // Auto-populate showcase with every successful generation (all
              // applications surface, regardless of size/validation). This is the
              // success-completion path, so reaching here means the build succeeded.
              if (finalContent.length > 0) {
                import('@/lib/showcase-store').then(({ addToShowcase }) => {
                  const added = addToShowcase(message, responseId, finalContent.length, finalContent)
                  if (added) console.log(`🏆 Added to showcase: ${responseId} (${finalContent.length} chars)`)
                }).catch(() => {})
              }

              // RLHF: Log generation event for tracking + learning
              logGenerationEvent({
                chatId: responseId,
                prompt: message,
                model: usedModel,
                theme: selectedTheme.name,
                codeLength: finalContent.length,
                passedValidation: validation.valid,
                generationTimeMs: genTimeMs,
                retryCount: retryAttempted ? 1 : 0,
                finishReason: 'stop',
              }).catch(e => console.warn('[RLHF log failed]', e))

              // JSONL local write removed — ZeroDB is source of truth (Refs builder#41)

              // RLHF: Also try Drizzle DB (may fail locally)
              console.log('[RLHF] 🔄 Calling logGenToDrizzle for', responseId)
              logGenToDrizzle({
                chatId: responseId,
                userId, // resolved from session/JWT above (#61)
                prompt: message,
                generatedCode: finalContent,
                model: usedModel,
                generationTimeMs: genTimeMs,
                templateUsed: null,
                // Fine-tuning data
                systemPrompt: enhancedSystemPrompt,
                fullConversation: [
                  { role: 'system', content: (enhancedSystemPrompt || '').slice(0, 5000) },
                  ...(previousMessages || []),
                  { role: 'user', content: enhancedPrompt },
                  { role: 'assistant', content: finalContent.slice(0, 10000) },
                ],
                tokenUsage: tokenUsage || undefined,
                modelConfig: {
                  temperature: 0.7,
                  max_tokens: 8192,
                  provider: isLocal ? 'meta' : 'ainative',
                },
                validationResult: {
                  valid: validation.valid,
                  error: validation.valid ? undefined : validation.error,
                  retryAttempted,
                },
                agentFallback: agentFallbackUsed,
                status: validation.valid ? 'success' : 'validation_error',
                theme: selectedTheme.name,
                codeLength: finalContent.length,
              }).catch(e => console.warn('[RLHF Drizzle log failed]', e))

              // SSR build in background — when done, the next iframe refresh shows instant content
              import('@/lib/sandbox-builder').then(({ buildInSandbox }) => {
                buildInSandbox(finalContent).then(ssrResult => {
                  if (ssrResult.success) {
                    storeSSRPreview(responseId, ssrResult.html)
                    console.log(`🏗️ SSR ready for ${responseId}: ${ssrResult.html.length}b in ${ssrResult.buildTimeMs}ms`)
                  }
                }).catch(() => {})
              }).catch(() => {})
            } catch (persistErr: any) {
              console.error('[PERSIST] Fire-and-forget block failed:', persistErr?.message || persistErr)
            }
          }

          keepaliveActive = false
          clearInterval(keepaliveInterval)
          try { controller.close() } catch (_) { /* already closed */ }
        } catch (error) {
          // #2094: the client only ever sees a generic 'Stream failed' (or the
          // capacity-exhausted message) for any non-capacity failure here, so
          // the server-side log line is the ONLY place the real cause is ever
          // recorded. Without responseId it can't be correlated to the chat
          // session a founder is looking at, and without the error's own
          // message/name a human reading logs can't tell a validation failure
          // from a network timeout from a thrown string apart from re-reading
          // the raw object dump.
          console.error(`[chat-ws] Streaming error for ${responseId}:`, {
            name: error instanceof Error ? error.name : typeof error,
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          })
          keepaliveActive = false
          clearInterval(keepaliveInterval)
          // #1802: tell the founder this was an upstream capacity limit, not a
          // code/content failure — same honesty bar as the quota_exhausted
          // (402/billing) short-circuit above, for the distinct "every phase
          // hit rate limiting" case tagged just above (chunk generation).
          const capacityExhausted = isCapacityExhaustedError(error)
          // #2094: this catch is the LAST line of defense for every unclassified
          // streaming failure, and it only ever checked for capacity exhaustion
          // — not quota/billing (isQuotaError, already used earlier in this same
          // file for the SSE event-level check at line ~1081 and the pre-stream
          // short-circuit at ~1258). A quota error that slips past those earlier
          // checks and surfaces here instead (e.g. thrown deeper in the call
          // stack, after streaming has already started) fell through to the
          // same bare "Stream failed" as a genuine, unclassified bug — found via
          // live E2E testing where a real generation failed 3/3 times with this
          // exact opaque message and no way to tell quota exhaustion apart from
          // a real defect. Quota is checked first since both an exhausted
          // monthly quota is a HARD stop (no retry can fix it until it resets)
          // while a transient capacity limit is explicitly retriable.
          const quotaExhausted = !capacityExhausted && isQuotaError(error)
          safeEnqueue(encoder.encode(`data: ${JSON.stringify({
            type: 'error',
            error: capacityExhausted ? CAPACITY_USER_MESSAGE : quotaExhausted ? QUOTA_USER_MESSAGE : 'Stream failed',
            ...(capacityExhausted ? { code: 'generation_capacity_exhausted' } : {}),
            ...(quotaExhausted ? { code: 'quota_exhausted' } : {}),
          })}\n\n`))

          // RLHF: Log failure for training data
          import('@/lib/services/rlhf.service').then(({ logGenerationFailure }) => {
            logGenerationFailure({
              chatId: responseId,
              userId,
              prompt: message,
              model: requestedModel || DEFAULT_MODEL,
              error: error instanceof Error ? error.message : String(error),
              systemPrompt: '',
              generationTimeMs: 0,
            }).catch(() => {})
          }).catch(() => {})

          try { controller.close() } catch (_) { /* already closed */ }
        } finally {
          // #865: unconditional — runs on the normal close path, the error
          // catch, AND a genuinely unexpected throw. A generation that
          // reached here already went through its own success/degraded
          // persistGeneration call (or was never registered at all, if it
          // failed before the checkpoint was created) — either way, it no
          // longer needs the shutdown-flush safety net.
          unregisterInFlightGeneration(responseId)
        }
      }
    })

    return new Response(readable, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no', // Disable nginx buffering
      }
    })

  } catch (error) {
    console.error('Chat WebSocket API Error:', error)
    return Response.json({ error: 'Failed to process request' }, { status: 500 })
  }
}