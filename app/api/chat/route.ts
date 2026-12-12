import { NextRequest } from 'next/server'
import OpenAI from 'openai'
import { auth } from '@/app/(auth)/auth'
import { nanoid } from 'nanoid'
import { storePreview } from '@/lib/preview-store'
import { verifyAndEnhancePrompt } from '@/lib/component-verifier'
import { PROFESSIONAL_SYSTEM_PROMPT } from '@/lib/professional-prompt'
import { codegenCompositionBlock } from '@/lib/build/primitive-catalog'
import { enhancePromptWithMockData } from '@/lib/mock-data-generator'
import { logGeneration, getActivePromptVersion } from '@/lib/services/rlhf.service'
import { createGeneration } from '@/lib/db/queries'
import { buildEnhancedPrompt } from '@/lib/services/prompt-builder.service'
import { getActiveDesignTokens } from '@/lib/services/design-tokens.service'
import { getAinativeApiKey } from '@/lib/build/env-keys'

// Use Meta API locally when META_API_KEY is set, AINative API in production
const isLocal = (process.env.NODE_ENV === 'development' || process.env.USE_META_API === 'true') && !!process.env.META_API_KEY

// LLAMA Configuration using OpenAI SDK directly
const llama = new OpenAI({
  apiKey: isLocal ? (process.env.META_API_KEY || '') : getAinativeApiKey(),
  baseURL: isLocal
    ? (process.env.META_BASE_URL || 'https://api.llama.com/compat/v1')
    : (process.env.AINATIVE_API_URL || 'https://api.ainative.studio') + '/v1',
})

// #1266-class bug: these calls had no AbortSignal/timeout at all — a
// stalled upstream response hung this legacy route's whole POST (streaming
// or not) indefinitely. Same bug class as #1253/#1266/#1299. Sized to match
// PRIMARY_CLAUDE_TIMEOUT_MS (app/api/chat-ws/route.ts) for the streaming
// call, since it shares the same 16000 max_tokens ceiling; the
// non-streaming call's max_tokens is a fifth of that, so a shorter budget
// is enough.
const LLAMA_STREAM_TIMEOUT_MS = 120_000
const LLAMA_COMPLETION_TIMEOUT_MS = 30_000

// Available components for LLAMA to use
const AVAILABLE_COMPONENTS = [
  'Button', 'Card', 'CardHeader', 'CardTitle', 'CardDescription', 'CardContent', 'CardFooter',
  'Input', 'Label', 'Badge', 'Avatar', 'AvatarImage', 'AvatarFallback',
  'Table', 'TableHeader', 'TableBody', 'TableRow', 'TableHead', 'TableCell', 'Separator'
]

export async function POST(request: NextRequest) {
  try {
    const { message, chatId, attachments, streaming, model: selectedModel, role: companyRole } = await request.json()
    // #448: an optional company-build role (marketing/sales/operations)
    // narrows composition toward that function's primitives. Untrusted
    // client input — validate against the real role set, default to none.
    const validRole = ['marketing', 'sales', 'operations'].includes(companyRole) ? companyRole : undefined

    if (!message) {
      return Response.json({ error: 'Message is required' }, { status: 400 })
    }

    const session = await auth()
    const userId = session?.user?.id || 'anonymous'
    const generationStartTime = Date.now()

    // US-016: A/B Testing - Get active prompt version
    let systemPrompt = PROFESSIONAL_SYSTEM_PROMPT
    let promptVersionId: string | null = null

    try {
      const activePrompt = await getActivePromptVersion('system')
      if (activePrompt) {
        systemPrompt = activePrompt.content
        promptVersionId = activePrompt.id
        console.log(`🧪 Using A/B test prompt version: ${activePrompt.version}`)
      }
    } catch (error) {
      console.warn('Failed to get active prompt version, using default:', error)
    }

    // Get previous messages if this is a continuation of an existing chat —
    // falls back to the durable ZeroDB history when this replica's in-memory
    // store missed it (chat persistence fix, 2026-09-13).
    let previousMessages: Array<{ role: 'user' | 'assistant', content: string }> = []
    if (chatId) {
      const { getChatDataDurable } = await import('@/lib/preview-store')
      const chatData = await getChatDataDurable(chatId)
      if (chatData && chatData.messages) {
        previousMessages = chatData.messages.map(msg => ({
          role: msg.role,
          content: msg.content
        }))
        console.log(`📜 Retrieved ${previousMessages.length} previous messages for chat ${chatId}`)
      }
    }

    // EPIC 5: TEMPLATE MATCHING (US-036, US-037)
    console.log('🎯 Checking for template match...')
    let templateMatch = null
    let customizedTemplateCode = null
    // #1191: true when semantic template matching couldn't actually run
    // (embedding dependency down, or its circuit breaker already open) —
    // surfaced to the client so a degraded match isn't silently
    // indistinguishable from "no good template exists".
    let templateMatchDegraded = false

    try {
      const { getTemplateMatcherService } = await import('@/lib/services/template-matcher.service')
      const { getTemplateCustomizerService } = await import('@/lib/services/template-customizer.service')
      const { db } = await import('@/lib/db')
      const { templates } = await import('@/lib/db/schema')
      const { eq } = await import('drizzle-orm')

      const templateMatcher = getTemplateMatcherService()
      const matchResult = await templateMatcher.matchTemplate(message, true)
      templateMatchDegraded = matchResult.semanticDegraded

      console.log('📋 Template match result:', {
        category: matchResult.templateCategory,
        confidence: matchResult.confidence,
        matchType: matchResult.matchType,
        semanticDegraded: matchResult.semanticDegraded,
      })

      // If confidence is high enough, use template
      if (matchResult.confidence >= 0.7 && matchResult.templateCategory) {
        // Fetch template from database
        const [template] = await db
          .select()
          .from(templates)
          .where(eq(templates.category, matchResult.templateCategory))
          .orderBy(templates.usage_count)
          .limit(1)

        if (template) {
          templateMatch = {
            templateId: template.id,
            templateName: template.name,
            category: template.category,
            confidence: matchResult.confidence
          }

          console.log('✅ Using template:', templateMatch)

          // Customize template with user's prompt
          const customizer = getTemplateCustomizerService()
          const customizationResult = await customizer.customize(
            template.code,
            template.metadata.placeholders,
            message,
            template.category
          )

          if (customizationResult.success) {
            customizedTemplateCode = customizationResult.customizedCode
            console.log('✨ Template customized successfully:', {
              placeholdersReplaced: customizationResult.placeholdersReplaced.length,
              placeholdersNotFound: customizationResult.placeholdersNotFound.length
            })

            // Increment template usage count (US-039)
            await db
              .update(templates)
              .set({ usage_count: template.usage_count + 1 })
              .where(eq(templates.id, template.id))
          }
        }
      }
    } catch (error) {
      console.warn('Template matching failed, proceeding with normal generation:', error)
    }

    // EPIC 4: ENHANCED PROMPT ENGINEERING PIPELINE
    console.log('🚀 Starting enhanced prompt engineering pipeline...')

    // Get active design tokens for user (if available)
    let designTokens = null
    if (userId !== 'anonymous') {
      try {
        designTokens = await getActiveDesignTokens(userId)
      } catch (error) {
        console.warn('Failed to load design tokens:', error)
      }
    }

    // Build enhanced prompt with all improvements
    const promptEnhancement = await buildEnhancedPrompt(message, designTokens)

    console.log('📊 Enhanced prompt metadata:', {
      originalLanguage: promptEnhancement.metadata.originalLanguage,
      wasTranslated: promptEnhancement.metadata.wasTranslated,
      detectedUIType: promptEnhancement.metadata.detectedUIType,
      uiTypeConfidence: promptEnhancement.metadata.uiTypeConfidence,
      examplesCount: promptEnhancement.metadata.examplesCount,
      examplesMethod: promptEnhancement.metadata.examplesMethod,
      componentDocsInjected: promptEnhancement.metadata.componentDocsInjected,
      tokenBudget: promptEnhancement.metadata.tokenBudget.breakdown,
      wasTruncated: promptEnhancement.metadata.wasTruncated,
      processingTimeMs: promptEnhancement.metadata.processingTimeMs
    })

    // Use enhanced prompt and system prompt
    const enhancedPrompt = promptEnhancement.enhancedPrompt
    // #218: compose real AINative primitives in codegen (matches chat-ws path).
    // Wires ZeroCommerce/ZeroInvoice/ZeroPipeline/etc. real endpoints so the
    // generated app calls them instead of hand-rolling business logic.
    const enhancedSystemPrompt =
      promptEnhancement.systemPrompt + '\n\n' + codegenCompositionBlock(message, 'company', validRole)

    console.log('LLAMA API request:', {
      originalMessage: message,
      enhancedPromptLength: enhancedPrompt.length,
      systemPromptLength: enhancedSystemPrompt.length,
      chatId: chatId || nanoid(),
      userId,
      streaming,
      previousMessageCount: previousMessages.length,
      promptVersionId: promptVersionId || 'default',
      epic4Enabled: true
    })

    // Build conversation messages array
    const conversationMessages = [
      {
        role: 'system' as const,
        content: enhancedSystemPrompt
      },
      ...previousMessages,
      {
        role: 'user' as const,
        content: enhancedPrompt
      }
    ]

    // If streaming requested, return streaming response
    if (streaming) {
      // EPIC 5: Use customized template if available (US-037)
      if (customizedTemplateCode) {
        console.log('📦 Using pre-customized template instead of LLAMA generation')
        const encoder = new TextEncoder()
        const responseId = chatId || nanoid()
        const readable = new ReadableStream({
          async start(controller) {
            try {
              const { updatePreviewPartial } = await import('@/lib/preview-store')

              // Send chatId immediately
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                chatId: responseId,
                demo: `/preview/${responseId}`,
                usingTemplate: true,
                templateName: templateMatch?.templateName,
                templateMatchDegraded
              })}\n\n`))

              // Simulate streaming by sending the template in chunks
              const chunkSize = 50
              for (let i = 0; i < customizedTemplateCode.length; i += chunkSize) {
                const chunk = customizedTemplateCode.slice(i, i + chunkSize)
                const partial = customizedTemplateCode.slice(0, i + chunkSize)

                updatePreviewPartial(responseId, partial)
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ content: chunk })}\n\n`))

                // Small delay to simulate streaming
                await new Promise(resolve => setTimeout(resolve, 10))
              }

              // Store the complete response
              storePreview(responseId, customizedTemplateCode, message)

              // US-011: Log generation (US-039: with template info)
              const generationTimeMs = Date.now() - generationStartTime
              if (userId !== 'anonymous') {
                logGeneration({
                  chatId: responseId,
                  userId,
                  prompt: message,
                  generatedCode: customizedTemplateCode,
                  promptVersionId,
                  model: 'template',
                  templateUsed: templateMatch?.templateName || null,
                  generationTimeMs,
                }).catch(err => {
                  console.error('Failed to log generation:', err)
                })
                // #2514: createGeneration() existed but nothing ever called
                // it in production, so the generations table stayed empty.
                // Fire-and-forget, same as logGeneration above — a logging
                // failure must never fail the user-facing generation.
                createGeneration({
                  chatId: responseId,
                  userId,
                  prompt: message,
                  generatedCode: customizedTemplateCode,
                  promptVersionId: promptVersionId || undefined,
                  model: 'template',
                  templateUsed: templateMatch?.templateName || undefined,
                  generationTimeMs,
                }).catch(err => {
                  console.error('Failed to create generation record:', err)
                })
              }

              // Send final event
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                done: true,
                chatId: responseId,
                demo: `/preview/${responseId}`,
                usingTemplate: true
              })}\n\n`))

              controller.close()
            } catch (error) {
              console.error('Template streaming error:', error)
              controller.error(error)
            }
          }
        })

        return new Response(readable, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
          },
        })
      }

      // All models route through Llama (Meta locally, AINative in cloud)
      const llamaModel = process.env.LLAMA_MODEL || 'kimi-k2'
      console.log(`Starting LLAMA streaming generation (model: ${llamaModel}, env: ${isLocal ? 'local' : 'cloud'})...`)

      const stream = await llama.chat.completions.create(
            {
              model: llamaModel,
              messages: conversationMessages,
              temperature: 0.7,
              max_tokens: 16000,
              stream: true,
            },
            { signal: AbortSignal.timeout(LLAMA_STREAM_TIMEOUT_MS) },
          )

      // Create a TransformStream to handle the streaming response
      const encoder = new TextEncoder()
      const responseId = chatId || nanoid()
      const readable = new ReadableStream({
        async start(controller) {
          try {
            let fullContent = ''
            const { updatePreviewPartial } = await import('@/lib/preview-store')

            // Send chatId immediately so preview can start
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              chatId: responseId,
              demo: `/preview/${responseId}`,
              templateMatchDegraded
            })}\n\n`))

            for await (const chunk of stream!) {
              const content = chunk.choices[0]?.delta?.content || ''
              if (content) {
                fullContent += content

                // Store partial content for real-time preview
                updatePreviewPartial(responseId, fullContent)

                // Send the chunk to the client
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ content })}\n\n`))
              }
            }

            // Store the complete response with chat history
            storePreview(responseId, fullContent, message)

            // US-011: Log generation to database (async)
            const generationTimeMs = Date.now() - generationStartTime
            if (fullContent && userId !== 'anonymous') {
              logGeneration({
                chatId: responseId,
                userId,
                prompt: message,
                generatedCode: fullContent,
                promptVersionId,
                // #1202: this referenced the non-streaming branch's `model`
                // const, which isn't declared until after this streaming
                // branch returns — a TDZ ReferenceError on every
                // authenticated streaming request, silently swallowed by
                // the .catch below (so generations still succeeded, but
                // RLHF logging for streaming generations was silently
                // broken). `llamaModel` is this branch's own equivalent,
                // already in scope.
                model: llamaModel,
                templateUsed: templateMatch?.templateName || null,
                generationTimeMs,
              }).catch(err => {
                console.error('Failed to log generation:', err)
              })
              // #2514: see the template-streaming branch above for why this
              // exists alongside logGeneration.
              createGeneration({
                chatId: responseId,
                userId,
                prompt: message,
                generatedCode: fullContent,
                promptVersionId: promptVersionId || undefined,
                model: llamaModel,
                templateUsed: templateMatch?.templateName || undefined,
                generationTimeMs,
              }).catch(err => {
                console.error('Failed to create generation record:', err)
              })
            }

            // Send final event with chat ID and demo URL
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              done: true,
              chatId: responseId,
              demo: `/preview/${responseId}`
            })}\n\n`))

            controller.close()
          } catch (error) {
            console.error('Streaming error:', error)
            controller.error(error)
          }
        }
      })

      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        }
      })
    }

    // Non-streaming mode (fallback)
    console.log('Starting LLAMA generation with professional prompt...')
    const model = process.env.LLAMA_MODEL || 'kimi-k2'
    const result = await llama.chat.completions.create(
      {
        model,
        messages: conversationMessages,
        temperature: 0.7,
        max_tokens: 3000,
      },
      { signal: AbortSignal.timeout(LLAMA_COMPLETION_TIMEOUT_MS) },
    )
    console.log('LLAMA generation completed! Generated:', result.choices[0].message.content?.substring(0, 100) + '...')

    const generatedContent = result.choices[0].message.content
    const generationTimeMs = Date.now() - generationStartTime

    // Return the response in v0-compatible format
    const responseId = chatId || nanoid()

    // Create local preview URL using the chat ID
    let demoUrl = null
    if (generatedContent) {
      // Store the content with the chat ID so /api/preview/[id] can find it
      // Also store the user message for chat history
      storePreview(responseId, generatedContent, message)
      // Use our local preview page with iframe
      demoUrl = `/preview/${responseId}`
      console.log('Created local preview with chat ID:', responseId)
    }

    // US-011: Log generation to database (async, don't block response)
    if (generatedContent && userId !== 'anonymous') {
      logGeneration({
        chatId: responseId,
        userId,
        prompt: message,
        generatedCode: generatedContent,
        promptVersionId,
        model,
        templateUsed: null,
        generationTimeMs,
      }).catch(err => {
        console.error('Failed to log generation:', err)
      })
      // #2514: see the template-streaming branch for why this exists
      // alongside logGeneration.
      createGeneration({
        chatId: responseId,
        userId,
        prompt: message,
        generatedCode: generatedContent,
        promptVersionId: promptVersionId || undefined,
        model,
        templateUsed: undefined,
        generationTimeMs,
      }).catch(err => {
        console.error('Failed to create generation record:', err)
      })
    }

    return Response.json({
      id: responseId,
      demo: demoUrl,
      messages: [
        {
          id: nanoid(),
          role: 'assistant',
          content: generatedContent,
          experimental_content: generatedContent
        }
      ]
    })
  } catch (error) {
    console.error('LLAMA Chat API Error:', error)
    return Response.json(
      { error: 'Failed to process request' },
      { status: 500 }
    )
  }
}