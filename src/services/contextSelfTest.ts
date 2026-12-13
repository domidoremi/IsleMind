import type { Conversation, Message } from '@/types/chatContracts'
import { describeUserFacingError } from '@/core'
import type { RetrievalSource } from '@/types/contextContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import { retrieveConversationKnowledgeContext } from '@/bootstrap/knowledgeContextRuntime'
import { extractConversationMemories } from '@/bootstrap/knowledgeMemoryExtraction'
import { importKnowledgePlainText } from '@/bootstrap/knowledgeDocumentImportRuntime'
import { searchExternalWeb, type WebSearchRuntimeOptions } from '@/bootstrap/webSearchProviderRuntime'
import { deleteKnowledgeDocumentRecords, knowledgeRepository } from '@/bootstrap/knowledgeRepository'
import {
  searchAgenticKnowledgeWithScope,
  searchKnowledgeFts,
  searchKnowledgeWithFallback,
} from '@/bootstrap/knowledgeRetrievalRuntime'
import { listRagEmbeddingJobs } from '@/bootstrap/knowledgeRagEvaluation'
import { BuiltInCapabilityPolicyError, SEARCH_DIAGNOSTIC_QUERY, resolveSearchProvider } from '@/modules/integrations'
import { getPolicyPreferredProviderModel } from '@/bootstrap/providerModelAccess'
import {
  buildExactKnowledgeScope, snapshotKnowledgeMemory, type KnowledgeDocumentImportIdentity, type KnowledgeMemoryScope,
} from '@/modules/knowledge'
import { snapshotProviderConfiguration } from '@/modules/providers'
export interface ContextSelfTestStep {
  name: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
}

export interface RunContextSelfTestInput {
  settings: Settings
  primaryProvider: AIProvider | null
  getTavilyApiKey: () => Promise<string | null>
  t: (key: string, options?: Record<string, unknown>) => string
  onStep?: (step: ContextSelfTestStep) => void
  signal?: AbortSignal
}

export interface RunContextSelfTestResult {
  steps: ContextSelfTestStep[]
  ok: number
  warn: number
  fail: number
}

let selfTestSequence = 0

export class ContextSelfTestCleanupError extends Error {
  constructor(readonly originalError: unknown, readonly cleanupFailures: readonly unknown[]) {
    super('Context self-test cleanup failed.')
    this.name = 'ContextSelfTestCleanupError'
  }
}

function throwIfSelfTestCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('Context self-test cancelled.')
  error.name = 'AbortError'
  throw error
}

async function searchSelfTestMemories(
  scope: KnowledgeMemoryScope,
  query: string,
  limit: number,
  statuses: Array<'pending' | 'active'> = ['active'],
  signal?: AbortSignal,
) {
  const hits = await knowledgeRepository.searchMemories({
    query, limit, statuses, signal, scopes: [scope],
  })
  return hits.map((hit) => ({ ...hit, excerpt: hit.content }))
}

async function testWebSearch(input: RunContextSelfTestInput): Promise<ContextSelfTestStep> {
  const { settings, signal, t } = input
  const provider = resolveSearchProvider(settings)
  if (provider === 'off' || provider === 'native') {
    return {
      name: t('settings.webSearch'), status: 'warn',
      detail: t(provider === 'native' ? 'contextPanel.selfTest.nativeSearchSkip' : 'contextPanel.selfTest.webSearchOff'),
    }
  }

  const name = t('contextPanel.selfTest.webAdapter')
  const options: WebSearchRuntimeOptions = { settings, signal }
  try {
    if (provider === 'tavily') {
      const apiKey = await input.getTavilyApiKey()
      throwIfSelfTestCancelled(signal)
      if (!apiKey?.trim()) {
        return { name: t('contextPanel.selfTest.tavilySearch'), status: 'warn', detail: t('contextPanel.selfTest.tavilyMissingKey') }
      }
      options.configuration = { provider, apiKey }
    }
    const result = await searchExternalWeb(SEARCH_DIAGNOSTIC_QUERY, 3, options)
    throwIfSelfTestCancelled(signal)
    if (!result.ok) {
      return {
        name, status: result.code === 'missing_credentials' ? 'warn' : 'fail',
        detail: result.code === 'no_results' ? t('contextPanel.selfTest.webNoResults') : result.message,
      }
    }
    const first = result.sources[0]
    return {
      name, status: 'ok',
      detail: t('contextPanel.selfTest.webHitFirst', { count: result.sources.length, first: first?.title ?? first?.url ?? t('source.webSource') }),
    }
  } catch (error) {
    throwIfSelfTestCancelled(signal)
    if (error instanceof Error && error.name === 'AbortError') throw error
    const tavily = provider === 'tavily'
    return {
      name: tavily ? t('contextPanel.selfTest.tavilySearch') : name, status: 'fail',
      detail: error instanceof BuiltInCapabilityPolicyError
        ? tavily ? describeUserFacingError(error, t, { headlineKey: 'contextPanel.selfTest.tavilyFailed' }) : error.message
        : t('contextPanel.selfTest.webFailed'),
    }
  }
}

export async function runContextSelfTest(input: RunContextSelfTestInput): Promise<RunContextSelfTestResult> {
  input = { ...input, settings: snapshotProviderConfiguration(input.settings),
    primaryProvider: snapshotProviderConfiguration(input.primaryProvider) }
  throwIfSelfTestCancelled(input.signal)
  const steps: ContextSelfTestStep[] = []
  const identity = `${Date.now().toString(36)}_${++selfTestSequence}`
  const canary = `islemind_canary_${identity}`
  const autoMemoryCanary = `autotest_${identity}`
  const conversationId = `self-test-${canary}`
  const autoMemoryMessageId = `self-test-user-${canary}`
  const memoryScope: KnowledgeMemoryScope = { kind: 'conversation', id: conversationId }
  const knowledgeTitle = `Self test ${canary}`
  const memoryContent = `User preference: ${canary} preferred answer = mint-echo`
  let importedDocument: KnowledgeDocumentImportIdentity | undefined
  let manualMemoryId: string | undefined
  let operationFailed = false
  let operationError: unknown

  const pushStep = (step: ContextSelfTestStep) => {
    throwIfSelfTestCancelled(input.signal)
    steps.push(step)
    input.onStep?.(step)
    throwIfSelfTestCancelled(input.signal)
  }

  const [existingDocuments, existingMemories] = await Promise.all([
    knowledgeRepository.listDocuments({ signal: input.signal }),
    knowledgeRepository.listMemories({ signal: input.signal }),
  ])
  throwIfSelfTestCancelled(input.signal)
  const existingDocumentIds = new Set(existingDocuments.map((document) => document.id))
  const existingMemoryIds = new Set(existingMemories.map((memory) => memory.id))

  try {
  const knowledgeText = [
    `IsleMind context self-test marker: ${canary}.`,
    `The RAG answer for ${canary} is aurora-lantern.`,
    'This text is intentionally local-only and should be retrievable by SQLite FTS or hybrid retrieval.',
  ].join(' ')
  const importOptions = { signal: input.signal ?? new AbortController().signal, settings: input.settings, waitForProviderUpgrades: true }
  const importResult = await importKnowledgePlainText(
    knowledgeTitle,
    knowledgeText,
    input.primaryProvider ?? undefined,
    { ...importOptions, onDocumentPrepared: identity => { importedDocument = identity } },
  )
  pushStep({
    name: input.t('contextPanel.selfTest.knowledgeWrite'),
    status: importResult.ok ? 'ok' : 'fail',
    detail: importResult.message,
  })

  const documentId = importResult.ok ? importedDocument?.id : undefined
  const knowledgeSources = documentId ? [documentId] : []
  const knowledgeScope = buildExactKnowledgeScope(knowledgeSources)
  const knowledgeQuery = `${canary} aurora-lantern`
  const knowledgeHits = filterSelfTestHits(
    await searchKnowledgeFts(knowledgeQuery, 3, { signal: input.signal, knowledgeScope }),
    canary, documentId,
  )
  pushStep(buildHitStep({
    name: input.t('contextPanel.selfTest.knowledgeFts'),
    hits: knowledgeHits,
    missText: input.t('contextPanel.selfTest.knowledgeMiss'),
    firstFallback: input.t('contextPanel.knowledgeChunk'),
    t: input.t,
  }))

  const hybridKnowledgeHits = filterSelfTestHits(await searchKnowledgeWithFallback({
    query: knowledgeQuery,
    knowledgeScope,
    limit: 3,
    ragMode: 'hybrid',
    embeddingMode: input.settings.embeddingMode ?? 'hybrid',
    localEmbeddingModelId: input.settings.localEmbeddingModelId,
    localEmbeddingModelSource: input.settings.localEmbeddingModelSource,
    ...(input.primaryProvider ? { provider: input.primaryProvider } : {}),
    signal: input.signal,
  }), canary, documentId)
  pushStep(buildHitStep({
    name: input.t('contextPanel.selfTest.knowledgeHybrid'),
    hits: hybridKnowledgeHits,
    missText: input.t('contextPanel.selfTest.knowledgeMiss'),
    firstFallback: input.t('contextPanel.knowledgeChunk'),
    t: input.t,
  }))

  const agenticKnowledgeHits = filterSelfTestHits(await searchAgenticKnowledgeWithScope({
    query: knowledgeQuery,
    knowledgeScope,
    limit: 3,
    techniques: ['raptor', 'graphrag', 'colbert'],
    signal: input.signal,
  }), canary, documentId)
  pushStep(buildHitStep({
    name: input.t('contextPanel.selfTest.knowledgeAgentic'),
    hits: agenticKnowledgeHits,
    missText: input.t('contextPanel.selfTest.knowledgeMiss'),
    firstFallback: input.t('contextPanel.knowledgeChunk'),
    t: input.t,
  }))

  const manualMemory = await knowledgeRepository.saveMemory(
    { content: memoryContent, status: 'active', sourceKind: 'manual', confidence: 1, scope: memoryScope, conversationId },
    { signal: input.signal },
  )
  manualMemoryId = manualMemory.id
  throwIfSelfTestCancelled(input.signal)
  const memoryHits = (await searchSelfTestMemories(memoryScope, `${canary} mint-echo`, 3, ['active'], input.signal))
    .filter((hit) => hit.content.includes(canary))
  pushStep({
    name: input.t('contextPanel.selfTest.memoryWriteSearch'),
    status: memoryHits.length ? 'ok' : 'fail',
    detail: memoryHits.length
      ? input.t('contextPanel.selfTest.hitFirst', { count: memoryHits.length, first: memoryHits[0]?.excerpt ?? memoryHits[0]?.content ?? input.t('settings.memory') })
      : input.t('contextPanel.selfTest.memoryMiss'),
  })

  const primaryModel = input.primaryProvider ? getPolicyPreferredProviderModel(input.primaryProvider, input.settings) : undefined
  if (input.settings.memoryEnabled !== true) {
    pushStep({
      name: input.t('contextPanel.selfTest.autoMemory'),
      status: 'warn',
      detail: input.t('contextPanel.selfTest.disabledSkip'),
    })
  } else {
    const extracted = await extractConversationMemories(
      conversationId,
      [
        {
          id: autoMemoryMessageId,
          role: 'user',
          content: `My ${autoMemoryCanary} is velvet-river. Remember this fact for related questions.`,
          timestamp: Date.now(),
          status: 'done',
        },
        {
          id: `self-test-assistant-${canary}`,
          role: 'assistant',
          content: 'I will reference this long-term fact when needed.',
          timestamp: Date.now(),
          status: 'done',
        },
      ],
      input.primaryProvider ?? undefined,
      primaryModel,
      input.signal,
      { settings: input.settings, conversationMemoryOnly: true },
    )
    throwIfSelfTestCancelled(input.signal)
    const extractedHits = (await searchSelfTestMemories(memoryScope, `${autoMemoryCanary} velvet-river`, 5, ['pending', 'active'], input.signal))
      .filter((hit) => hit.content.includes(autoMemoryCanary))
    pushStep({
      name: input.t('contextPanel.selfTest.autoMemory'),
      status: extracted.length && extractedHits.length ? 'ok' : 'fail',
      detail: extracted.length && extractedHits.length
        ? input.t('contextPanel.selfTest.extractedHit', { count: extracted.length, first: extractedHits[0]?.excerpt ?? extracted[0] })
        : input.t('contextPanel.selfTest.extractedMiss', { count: extracted.length, hits: extractedHits.length }),
    })
  }

  const conversation: Conversation = {
    id: conversationId,
    title: 'Context self-test',
    knowledgeSources,
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' },
    providerId: input.primaryProvider?.id ?? 'self-test',
    model: primaryModel ?? 'self-test-model',
    providerModelMode: 'manual',
    systemPrompt: '',
    temperature: 0.7,
    maxTokens: 512,
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  const message: Message = {
    id: `self-test-message-${canary}`,
    role: 'user',
    content: `Use ${canary}, aurora-lantern, and mint-echo from local context.`,
    timestamp: Date.now(),
    status: 'done',
  }
  const memoryContextEnabled = input.settings.memoryEnabled === true
  const knowledgeContextEnabled = input.settings.knowledgeEnabled === true && (input.settings.ragMode ?? 'hybrid') !== 'off'
  if (!memoryContextEnabled && !knowledgeContextEnabled) {
    pushStep({
      name: input.t('contextPanel.selfTest.chatContext'),
      status: 'warn',
      detail: input.t('contextPanel.selfTest.chatContextSkip'),
    })
  } else {
    const context = await retrieveConversationKnowledgeContext(
      conversation,
      message,
      input.signal ?? new AbortController().signal,
      { settings: input.settings, provider: input.primaryProvider, conversationMemoryOnly: true, recordRagEvaluation: false },
    )
    const memoryCount = context.sources.filter((source) => source.type === 'memory' && source.content.includes(canary)).length
    const knowledgeCount = context.sources.filter((source) => source.type === 'knowledge' && documentId
      && source.documentId === documentId && source.content.includes(canary)).length
    const expectedContextFound = (!memoryContextEnabled || memoryCount > 0)
      && (!knowledgeContextEnabled || knowledgeCount > 0)
    pushStep({
      name: input.t('contextPanel.selfTest.chatContext'),
      status: expectedContextFound ? 'ok' : 'fail',
      detail: input.t('contextPanel.selfTest.contextHits', { total: context.sources.length, memories: memoryCount, knowledge: knowledgeCount }),
    })
  }

  pushStep(await testWebSearch(input))

  const jobs = await listRagEmbeddingJobs(20)
  pushStep({
    name: input.t('contextPanel.selfTest.embeddingFallback'),
    status: jobs.some((job) => job.status === 'running') ? 'warn' : 'ok',
    detail: input.t('contextPanel.selfTest.embeddingJobs', {
      total: jobs.length,
      running: jobs.filter((job) => job.status === 'running').length,
      failed: jobs.filter((job) => job.status === 'error').length,
    }),
  })
  } catch (error) {
    operationFailed = true
    operationError = error
    throw error
  } finally {
    const cleanup = await cleanupContextSelfTestArtifacts({
      autoMemoryMessageId,
      conversationId,
      knowledgeTitle,
      importedDocument,
      memoryContent,
      manualMemoryId,
      existingDocumentIds,
      existingMemoryIds,
    })
    if (cleanup.failed && (operationFailed || input.signal?.aborted)) {
      throw new ContextSelfTestCleanupError(operationFailed ? operationError : input.signal?.reason, cleanup.errors)
    }
    if (!input.signal?.aborted) {
      pushStep({
        name: input.t('contextPanel.selfTest.cleanup'),
        status: cleanup.failed ? 'fail' : 'ok',
        detail: input.t(cleanup.failed ? 'contextPanel.selfTest.cleanupFailed' : 'contextPanel.selfTest.cleanupComplete', {
          count: cleanup.failed || cleanup.removed,
        }),
      })
    }
  }

  throwIfSelfTestCancelled(input.signal)
  return {
    steps,
    ok: steps.filter((step) => step.status === 'ok').length,
    warn: steps.filter((step) => step.status === 'warn').length,
    fail: steps.filter((step) => step.status === 'fail').length,
  }
}

async function cleanupContextSelfTestArtifacts(input: {
  autoMemoryMessageId: string
  conversationId: string
  knowledgeTitle: string
  importedDocument?: KnowledgeDocumentImportIdentity
  memoryContent: string
  manualMemoryId?: string
  existingDocumentIds: ReadonlySet<string>
  existingMemoryIds: ReadonlySet<string>
}): Promise<{ removed: number; failed: number; errors: unknown[] }> {
  const cleanupSignal = new AbortController().signal
  let removed = 0
  const errors: unknown[] = []
  try {
    const [documents, memories] = await Promise.allSettled([
      knowledgeRepository.listDocuments({ signal: cleanupSignal }),
      knowledgeRepository.listMemories({ signal: cleanupSignal }),
    ])
    if (documents.status === 'rejected') errors.push(documents.reason)
    if (memories.status === 'rejected') errors.push(memories.reason)
    const ownedDocuments = (documents.status === 'fulfilled' ? documents.value : [])
      .filter((document) => document.id === input.importedDocument?.id
        && document.contentHash === input.importedDocument.contentHash
        && document.createdAt === input.importedDocument.createdAt
        && document.title === input.knowledgeTitle && !input.existingDocumentIds.has(document.id))
      .map(document => ({ ...document }))
    const ownedMemories = (memories.status === 'fulfilled' ? memories.value : [])
      .filter((memory) => {
        if (input.existingMemoryIds.has(memory.id) || memory.conversationId !== input.conversationId
          || memory.scope.kind !== 'conversation' || memory.scope.id !== input.conversationId) return false
        if (memory.sourceKind === 'manual') {
          return memory.status === 'active' && memory.content === input.memoryContent
            && (input.manualMemoryId === undefined || memory.id === input.manualMemoryId)
        }
        // A model can paraphrase the diagnostic text. Only this single message supplied the extraction.
        return memory.status === 'pending' && (memory.sourceKind === 'deterministic' || memory.sourceKind === 'model')
          && memory.sourceMessageIds.length === 1 && memory.sourceMessageIds[0] === input.autoMemoryMessageId
      })
      .map(snapshotKnowledgeMemory)

    for (const document of ownedDocuments) {
      try {
        await deleteKnowledgeDocumentRecords(document.id, { signal: cleanupSignal, expectedDocument: document })
        removed += 1
      } catch (error) {
        errors.push(error)
      }
    }
    for (const memory of ownedMemories) {
      try {
        await knowledgeRepository.deleteMemory(memory.id, { signal: cleanupSignal, expectedMemory: memory })
        removed += 1
      } catch (error) {
        errors.push(error)
      }
    }
  } catch (error) {
    errors.push(error)
  }
  return { removed, failed: errors.length, errors }
}

function filterSelfTestHits(hits: RetrievalSource[], marker: string, documentId: string | undefined): RetrievalSource[] {
  if (!documentId) return []
  return hits.filter((hit) => hit.documentId === documentId && (
    hit.content.includes(marker) || hit.title?.includes(marker) || hit.excerpt?.includes(marker)
  ))
}

function buildHitStep(input: {
  name: string
  hits: RetrievalSource[]
  missText: string
  firstFallback: string
  t: RunContextSelfTestInput['t']
}): ContextSelfTestStep {
  return {
    name: input.name,
    status: input.hits.length ? 'ok' : 'fail',
    detail: input.hits.length
      ? input.t('contextPanel.selfTest.hitFirst', { count: input.hits.length, first: input.hits[0]?.title ?? input.firstFallback })
      : input.missText,
  }
}
