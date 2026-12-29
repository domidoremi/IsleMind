import { ragEvaluationRepository } from '@/bootstrap/ragEvaluationRepository'
import { knowledgeRepository } from '@/bootstrap/knowledgeRepository'
import {
  filterCurrentKnowledgeFtsSources,
  filterCurrentLocalContextSources,
  searchKnowledgeWithFallback,
} from '@/bootstrap/knowledgeRetrievalRuntime'
import {
  buildCompressedContextPrompt,
  buildFlareContextPrompt,
  buildKnowledgeScope,
  buildExactKnowledgeScope,
  resolveKnowledgeScopeReferences,
  conversationMemoryScopes,
  reportKnowledgeDiagnosticBestEffort,
  type KnowledgeMemorySearchHit,
  runAgenticRag,
} from '@/modules/knowledge'
import { fitContextPrompt } from '@/core'
import { st } from '@/i18n/service'
import { logContextOperation } from '@/services/runtimeHealthLog'
import { useSettingsStore } from '@/store/settingsStore'
import { snapshotProviderConfiguration } from '@/modules/providers'
import { resolveConversationSceneSettings } from '@/modules/conversations'
import type { Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { getModelConfig } from '@/types/modelCatalog'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import type { RagProfile, Settings } from '@/types/settingsContracts'
import { executionResources } from './executionResources'
import type {
  RagEvaluationResult,
  RagQueryPlan,
  RagTraceStep,
  RetrievalSource,
} from '@/types/contextContracts'

const MAX_CONTEXT_ITEMS = 8

/**
 * Ordinary Chat stays on SQLite FTS unless the context plan explicitly
 * admits an advanced retrieval pass (deep profile or advanced technique).
 */
export function resolveConversationKnowledgeRagMode(
  settings: Pick<Settings, 'ragMode'>,
  retrievalMode: 'baseline' | 'advanced' = 'baseline',
): 'fts' | 'hybrid' {
  if (settings.ragMode === 'off') return 'fts'
  if (settings.ragMode === 'fts') return 'fts'
  return retrievalMode === 'advanced' ? 'hybrid' : 'fts'
}

export interface RetrievedConversationKnowledgeContext {
  sources: RetrievalSource[]
  prompt: string
  plan?: RagQueryPlan
  trace?: RagTraceStep[]
  quality?: RagEvaluationResult
}

export interface RetrievedConversationFlareContext {
  sources: RetrievalSource[]
  prompt: string
  trace: RagTraceStep[]
  quality?: RagEvaluationResult
}

export interface ConversationKnowledgeContextOptions {
  settings?: Settings
  provider?: AIProvider | null
  profile?: RagProfile
  profileReason?: string
  tokenBudget?: number
  maxContextItems?: number
  conversationMemoryOnly?: boolean
  recordRagEvaluation?: boolean
}

function captureDocumentSelection(settings: Settings, conversation: Conversation) {
  if (!settings.knowledgeEnabled || settings.ragMode === 'off') return undefined
  if (conversation.resourceScopeOverride?.knowledge === 'selected') {
    const values = conversation.knowledgeSources
    return values?.length ? { exact: true as const, values: [...values] } : undefined
  }
  const values = conversation.knowledgeSources ?? conversation.skillSnapshot?.knowledgeSources
  return { exact: false as const, values: values?.slice() }
}

function captureConversationKnowledgeContext(
  conversation: Conversation,
  draftMessage: Message,
  options: ConversationKnowledgeContextOptions,
) {
  const state = useSettingsStore.getState()
  const settings = resolveConversationSceneSettings(options.settings ?? state.settings, conversation)
  const documents = captureDocumentSelection(settings, conversation)
  if (!documents && !settings.memoryEnabled) return undefined
  // Capture the retrieval inputs only. Neither message history nor attachments are search inputs.
  const { title, systemPrompt, providerId, model, maxTokens } = conversation
  return {
    documents,
    profile: options.profile,
    profileReason: options.profileReason,
    tokenBudget: options.tokenBudget,
    maxContextItems: Math.floor(Math.max(0, Math.min(options.maxContextItems ?? MAX_CONTEXT_ITEMS, MAX_CONTEXT_ITEMS))),
    memoryScopes: conversationMemoryScopes(conversation.id, options.conversationMemoryOnly),
    recordRagEvaluation: options.recordRagEvaluation !== false,
    conversation: { title, systemPrompt, providerId, model, maxTokens },
    content: draftMessage.content,
    settings: snapshotProviderConfiguration(settings),
    provider: documents ? snapshotProviderConfiguration(options.provider) : undefined,
    providers: documents && options.provider === undefined ? snapshotProviderConfiguration(state.providers) : [],
  }
}

/**
 * Bootstrap composition for the conversation knowledge path. The target RAG
 * use case owns planning/packing while this binding supplies app settings,
 * persistence and concrete search adapters.
 */
export async function retrieveConversationKnowledgeContext(
  conversation: Conversation,
  draftMessage: Message,
  signal?: AbortSignal,
  options: ConversationKnowledgeContextOptions = {},
): Promise<RetrievedConversationKnowledgeContext> {
  throwIfCancelled(signal)
  const captured = captureConversationKnowledgeContext(conversation, draftMessage, options)
  if (!captured) return { sources: [], prompt: '' }
  return executionResources.runLocal(signal ?? new AbortController().signal,
    () => retrieveCapturedConversationKnowledgeContext(captured, signal))
}

/** Bootstrap-only workflow binding: Tasks already owns the whole local RAG job.
 * Keeping this distinct from the ordinary entry avoids nested semaphore waits;
 * an AbortSignal is cancellation, never proof of resource admission. */
export async function retrieveConversationKnowledgeContextInLocalJob(
  conversation: Conversation,
  draftMessage: Message,
  signal?: AbortSignal,
  options: ConversationKnowledgeContextOptions = {},
): Promise<RetrievedConversationKnowledgeContext> {
  throwIfCancelled(signal)
  const captured = captureConversationKnowledgeContext(conversation, draftMessage, options)
  if (!captured) return { sources: [], prompt: '' }
  return retrieveCapturedConversationKnowledgeContext(captured, signal)
}

async function retrieveCapturedConversationKnowledgeContext(
  captured: NonNullable<ReturnType<typeof captureConversationKnowledgeContext>>,
  signal?: AbortSignal,
): Promise<RetrievedConversationKnowledgeContext> {
  const { conversation, content, settings, documents } = captured
  throwIfCancelled(signal)
  let selectedKnowledge: string[] | undefined
  try {
    const reads = [
      settings.memoryEnabled ? knowledgeRepository.listMemories({ signal }) : undefined,
      documents ? knowledgeRepository.listDocuments({ signal }) : [],
    ] as const
    const [, catalog] = await Promise.all(reads).catch(async (error: unknown) => {
      // A failed read cannot release the local permit while the other SQLite query is still running.
      await Promise.allSettled(reads)
      throw error
    })
    throwIfCancelled(signal)
    if (documents?.exact) selectedKnowledge = resolveKnowledgeScopeReferences(documents.values, catalog).ids
  } catch (error) {
    rethrowCancellation(error, signal)
    await reportKnowledgeDiagnosticBestEffort(logContextOperation, {
      phase: 'initialize',
      status: 'error',
      detail: 'retrieve_context',
      error,
    }, signal)
    throwIfCancelled(signal)
    return { sources: [], prompt: '' }
  }

  // Retrieval intent is user/conversation-local. Never ship the private
  // system prompt to an embedding or search adapter: it is instructions, not
  // evidence about what the user is asking.
  const query = [content, conversation.title]
    .filter(Boolean)
    .join('\n')
  const memoryLimit = settings.memoryTopK ?? 4
  const memoryHits = settings.memoryEnabled && memoryLimit > 0 && query.trim()
    ? await knowledgeRepository.searchMemories({ query, limit: memoryLimit, statuses: ['active'], scopes: captured.memoryScopes, signal })
      .catch(error => { rethrowCancellation(error, signal); throw error })
    : []
  throwIfCancelled(signal)
  const memoryHitBySource = new Map(memoryHits.map(hit => [memoryHitToSource(hit), hit] as const))
  const memorySources = [...memoryHitBySource.keys()]
  const filterCurrentContext = memorySources.length
    ? (sources: readonly RetrievalSource[], options: { signal?: AbortSignal }) => filterCurrentLocalContextSources(sources, memoryHitBySource, options)
    : undefined

  // A legacy title can change owners during memory search. Revalidation may only narrow the original IDs.
  if (settings.memoryEnabled && documents?.exact && selectedKnowledge?.some(id => !documents.values.includes(id))) {
    const catalog = await knowledgeRepository.listDocuments({ signal })
    throwIfCancelled(signal)
    const current = resolveKnowledgeScopeReferences(documents.values, catalog).ids
    selectedKnowledge = selectedKnowledge.filter(id => current.includes(id))
  }
  if (!documents || selectedKnowledge?.length === 0) {
    const retained = await filterCurrentContext?.(memorySources, { signal })
    throwIfCancelled(signal)
    return fitContextPrompt(
      memorySources.filter(source => retained?.has(source)),
      captured.maxContextItems, captured.tokenBudget, formatConversationContextPrompt,
    )
  }

  const knowledgeScope = selectedKnowledge
    ? buildExactKnowledgeScope(selectedKnowledge)
    : buildKnowledgeScope(documents.values)
  const provider = snapshotProviderConfiguration(captured.provider !== undefined ? captured.provider
    : conversation.providerId ? await useSettingsStore.getState().hydrateProviderKey(conversation.providerId, {
      signal, providers: captured.providers, settings,
    }) : null)
  throwIfCancelled(signal)
  const modelConfig = getModelConfig(
    provider ? resolveProviderModelAlias(provider, conversation.model ?? '') : conversation.model ?? '',
    provider?.type,
    provider,
  )

  try {
    const rag = await runAgenticRag({
      query,
      conversationTitle: conversation.title,
      systemPrompt: conversation.systemPrompt,
      settings,
      memorySources,
      modelContextWindow: modelConfig.contextWindow,
      maxOutputTokens: Math.min(conversation.maxTokens, modelConfig.maxOutputTokens),
      // Cap the final pack, not the candidate search, so quality and citations describe the visible evidence.
      profile: captured.profile,
      profileReason: captured.profileReason,
      tokenBudget: captured.tokenBudget,
      maxContextItems: captured.maxContextItems,
      filterCurrentKnowledge: filterCurrentContext ? undefined : filterCurrentKnowledgeFtsSources,
      filterCurrentContext,
      retrieveKnowledge: (variant, limit, options) => searchKnowledgeWithFallback({
        query: variant,
        limit,
        // Context preparation precedes root attempt admission. Never hide an
        // embedding/model call here, including on a deep/advanced RAG profile.
        ragMode: 'fts',
        embeddingMode: settings.embeddingMode ?? 'hybrid',
        localEmbeddingModelId: settings.localEmbeddingModelId,
        localEmbeddingModelSource: settings.localEmbeddingModelSource,
        provider: provider ?? undefined,
        knowledgeScope,
        onEmbeddingResolved: options?.onEmbeddingResolved,
        signal: options?.signal ?? signal,
      }),
      signal,
    })
    throwIfCancelled(signal)

    // Telemetry must never affect retrieval and is started only after the
    // cancellable work has completed successfully.
    if (captured.recordRagEvaluation) {
      void logRagEvaluationBestEffort({
        query,
        plan: rag.plan,
        quality: rag.quality,
        sourceCount: rag.sources.length,
        latencyMs: rag.quality.latencyMs,
        flareTriggered: rag.quality.flareTriggered,
        fallbackReasons: rag.quality.fallbackReasons,
      }, signal)
    }

    return {
      sources: rag.sources,
      prompt: rag.contextPrompt,
      plan: rag.plan,
      trace: rag.trace,
      quality: rag.quality,
    }
  } catch (error) {
    rethrowCancellation(error, signal)
    throw error
  }
}

export async function retrieveConversationFlareContext(input: {
  conversation: Conversation
  query: string
  followupQuery: string
  excludeChunkIds?: string[]
  limit?: number
  signal?: AbortSignal
  settings?: Settings
}): Promise<RetrievedConversationFlareContext> {
  throwIfCancelled(input.signal)
  const scene = resolveConversationSceneSettings(input.settings ?? useSettingsStore.getState().settings, input.conversation)
  const documents = captureDocumentSelection(scene, input.conversation)
  if (!documents) return { sources: [], prompt: '', trace: [] }
  const settings = snapshotProviderConfiguration(scene)
  const { query: originalQuery, followupQuery, limit = 4, signal } = input
  const excluded = new Set(input.excludeChunkIds)
  const startedAt = Date.now()
  const query = followupQuery || originalQuery
  const selectedKnowledge = documents.exact
    ? resolveKnowledgeScopeReferences(documents.values, await knowledgeRepository.listDocuments({ signal })).ids : undefined
  throwIfCancelled(signal)
  if (selectedKnowledge?.length === 0) return { sources: [], prompt: '', trace: [] }
  const knowledgeScope = selectedKnowledge
    ? buildExactKnowledgeScope(selectedKnowledge)
    : buildKnowledgeScope(documents.values)

  try {
    const hits = await executionResources.runLocal(signal ?? new AbortController().signal, () => searchKnowledgeWithFallback({
      query,
      // Leave room for cited chunks so they cannot consume the supplemental slots.
      limit: limit + excluded.size,
      // Supplemental retrieval is not a separate model-attempt authorization.
      // Local FTS needs no provider credentials or model initialization.
      ragMode: 'fts',
      embeddingMode: settings.embeddingMode ?? 'hybrid',
      localEmbeddingModelId: settings.localEmbeddingModelId,
      localEmbeddingModelSource: settings.localEmbeddingModelSource,
      knowledgeScope,
      signal,
    }))
    throwIfCancelled(signal)

    const merged = dedupeSources([...hits])
      .filter((source) => !source.chunkId || !excluded.has(source.chunkId))
      .slice(0, limit)
    const completedAt = Date.now()
    const trace: RagTraceStep = {
      id: `flare-retrieve-${completedAt}`,
      stage: 'flare',
      title: 'FLARE active retrieval',
      status: merged.length ? 'done' : 'skipped',
      startedAt,
      completedAt,
      durationMs: completedAt - startedAt,
      content: merged.length
        ? `${merged.length} supplemental sources`
        : 'No supplemental evidence found.',
      metadata: {
        sourceCount: merged.length,
        followupQuery,
      },
    }
    return {
      sources: merged,
      prompt: buildFlareContextPrompt(originalQuery, merged),
      trace: [trace],
      quality: {
        sourceCount: merged.length,
        candidateCount: hits.length,
        citationCoverage: merged.length ? 1 : 0,
        contextPrecision: merged.length
          ? Math.min(1, merged.reduce((sum, source) => sum + (source.score ?? 0), 0) / merged.length)
          : 0,
        compressionRatio: 1,
        confidence: merged.length ? 0.62 : 0,
        activeRetrievals: 1,
        missingEvidence: merged.length === 0,
        warnings: merged.length ? [] : ['missing-evidence'],
        flareTriggered: true,
        latencyMs: trace.durationMs,
      },
    }
  } catch (error) {
    rethrowCancellation(error, signal)
    throw error
  }
}

function formatConversationContextPrompt(sources: RetrievalSource[]): string {
  if (!sources.length) return ''
  return [
    '以下是本机上下文增强材料。请只在相关时使用；如果材料不足或不确定，请明确说明。',
    buildCompressedContextPrompt(sources),
  ].join('\n\n')
}

function memoryHitToSource(memory: KnowledgeMemorySearchHit): RetrievalSource {
  const reason = [`source=${memory.sourceKind}`]
  if (memory.confidence !== undefined) {
    reason.push(`confidence=${Number(memory.confidence.toFixed(2))}`)
  }
  if (memory.sourceDetail) reason.push(memory.sourceDetail)
  return {
    id: memory.id,
    type: 'memory',
    title: st('contextStore.longTermMemory'),
    content: memory.content,
    excerpt: memory.content,
    score: memory.score,
    sourceReason: reason.join(' · '),
  }
}

function dedupeSources(sources: RetrievalSource[]): RetrievalSource[] {
  const map = new Map<string, RetrievalSource>()
  for (const source of sources) {
    const key = source.chunkId ?? source.url ?? source.id
    const existing = map.get(key)
    if (!existing || (source.score ?? 0) > (existing.score ?? 0)) map.set(key, source)
  }
  return Array.from(map.values()).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
}

async function logRagEvaluationBestEffort(
  input: Parameters<typeof ragEvaluationRepository.log>[0],
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return
  try {
    await ragEvaluationRepository.log(input)
  } catch {
    // Evaluation telemetry is diagnostic only and must not fail Chat retrieval.
  }
}

function rethrowCancellation(error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted || isCancellationError(error)) {
    throw createAbortError(signal?.reason ?? error)
  }
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError(signal.reason)
}

function isCancellationError(error: unknown): boolean {
  return error instanceof Error && /abort|cancel/i.test(error.name)
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const error = new Error(
    reason instanceof Error ? reason.message : 'Conversation knowledge retrieval was cancelled.',
  )
  error.name = 'AbortError'
  return error
}
