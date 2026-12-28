import {
  createIndexedKnowledgeSearchAdapter,
  createKnowledgeRetrievalUseCase,
  knowledgeFtsSourceMatches,
  rerankKnowledgeSources,
  type IndexedKnowledgeSearchDriver,
  type KnowledgeAgenticSearchInput,
  type KnowledgeFtsSearchHit,
  type KnowledgeHybridSearchHit,
  type KnowledgeMemorySearchHit,
  type KnowledgeScope,
  type KnowledgeSearchWithFallbackInput,
} from '@/modules/knowledge'
import { logContextOperation } from '@/services/runtimeHealthLog'
import type { RagQueryPlan, RagTechnique, RetrievalSource } from '@/types/contextContracts'
import type { AIProvider } from '@/types/providerContracts'
import { knowledgeAgenticIndex, knowledgeColbertIndex, knowledgeHybridIndex, knowledgeRepository } from './knowledgeRepository'

export type SearchKnowledgeWithFallbackInput = KnowledgeSearchWithFallbackInput<AIProvider>
export type SearchAgenticKnowledgeWithScopeInput = KnowledgeAgenticSearchInput<
  Pick<RagQueryPlan, 'enabledTechniques' | 'query'>,
  RagTechnique
>

const knowledgeRetrieval = createKnowledgeRetrievalUseCase<
  RetrievalSource,
  AIProvider,
  Pick<RagQueryPlan, 'enabledTechniques' | 'query'>,
  RagTechnique
>({
  searchFts: searchKnowledgeFts,
  indexedSearch: createIndexedKnowledgeSearchAdapter({
    loadDriver: loadIndexedKnowledgeSearchDriver,
  }),
  async report(event) {
    await logContextOperation({
      phase: 'knowledge_retrieval',
      status: event.status,
      detail: event.detail,
      reason: event.reason,
      sourceType: 'text',
      ...(event.error === undefined ? {} : { error: event.error }),
    })
  },
})

// Keep the storage revision off prompts, citations and serialized retrieval sources.
const ftsHitBySource = new WeakMap<RetrievalSource, KnowledgeFtsSearchHit>()

/** Canonical bootstrap binding for the target-owned FTS read path. */
export async function searchKnowledgeFts(
  query: string,
  limit: number,
  options?: { signal?: AbortSignal; knowledgeScope?: KnowledgeScope },
): Promise<RetrievalSource[]> {
  const ftsCandidates = await knowledgeRepository.searchFts({ query, limit, signal: options?.signal, knowledgeScope: options?.knowledgeScope })
  const candidates: RetrievalSource[] = ftsCandidates.map((candidate) => ({
    id: candidate.id,
    type: 'knowledge',
    title: candidate.title,
    content: candidate.content,
    excerpt: candidate.content.slice(0, 180),
    documentId: candidate.documentId,
    chunkId: candidate.id,
    chunkIndex: candidate.chunkIndex ?? candidate.ordinal,
    ftsScore: candidate.score,
    sourceUri: candidate.sourceUri ?? candidate.rawPath,
  }))
  const reranked = rerankKnowledgeSources(query, candidates, limit)
  const selectedChunkIds = new Set(reranked.map((source) => source.chunkId))
  const selectedCandidates = ftsCandidates.filter((candidate) => selectedChunkIds.has(candidate.id))
  await knowledgeRepository.markFtsHits(
    selectedCandidates,
    { signal: options?.signal },
  )
  const current = await knowledgeRepository.filterCurrentFtsHits(selectedCandidates, { signal: options?.signal })
  const currentById = new Map(current.map(hit => [hit.id, hit]))
  return reranked.filter(source => {
    const hit = currentById.get(source.id)
    if (!hit) return false
    ftsHitBySource.set(source, hit)
    return true
  })
}

/** Earlier variants may have completed before a document was replaced or removed. */
export async function filterCurrentKnowledgeFtsSources(
  sources: readonly RetrievalSource[],
  { signal }: { signal?: AbortSignal },
): Promise<ReadonlySet<RetrievalSource>> {
  let current: readonly KnowledgeFtsSearchHit[]
  try {
    current = await knowledgeRepository.filterCurrentFtsHits(ftsHitsForSources(sources), { signal })
  } catch (error) {
    // The orchestrator checks cancellation immediately after this read. Never
    // fall back to an unverified batch or repeat the attribution writes.
    await logHitValidationFailure('fts_batch_validation_failed', error, signal)
    return new Set()
  }
  return new Set(retainCurrentFtsSources(sources, current))
}

/** Use one SQLite snapshot for the original memory and FTS hits. */
export async function filterCurrentLocalContextSources(
  sources: readonly RetrievalSource[],
  memoryHitBySource: ReadonlyMap<RetrievalSource, KnowledgeMemorySearchHit>,
  { signal }: { signal?: AbortSignal },
): Promise<ReadonlySet<RetrievalSource>> {
  try {
    const memoryHits = sources.flatMap(source => {
      const hit = memoryHitBySource.get(source)
      return hit ? [hit] : []
    })
    const current = await knowledgeRepository.filterCurrentContextHits({
      ftsHits: ftsHitsForSources(sources), memoryHits, signal,
    })
    const currentMemories = new Set(current.memoryHits)
    const retained = new Set(retainCurrentFtsSources(sources, current.ftsHits))
    for (const [source, hit] of memoryHitBySource) {
      if (currentMemories.has(hit)) retained.add(source)
    }
    return retained
  } catch (error) {
    await logHitValidationFailure('context_batch_validation_failed', error, signal)
    return new Set()
  }
}

function ftsHitsForSources(sources: readonly RetrievalSource[]) {
  return sources.map(source => ftsHitBySource.get(source)).filter(hit => hit !== undefined)
}

function retainCurrentFtsSources(sources: readonly RetrievalSource[], current: readonly KnowledgeFtsSearchHit[]) {
  const currentById = new Map(current.map(hit => [hit.id, hit]))
  return sources.filter(source => {
    const hit = ftsHitBySource.get(source)
    return hit !== undefined && knowledgeFtsSourceMatches(currentById.get(hit.id), hit)
  })
}

async function logHitValidationFailure(detail: string, error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return
  try {
    await logContextOperation({
      phase: 'knowledge_retrieval', status: 'error', sourceType: 'text',
      detail, reason: 'empty_result_fallback', error,
    })
  } catch { /* Diagnostics cannot change the retrieval result. */ }
}

type AppIndexedKnowledgeSearchDriver = IndexedKnowledgeSearchDriver<
  RetrievalSource,
  AIProvider,
  Pick<RagQueryPlan, 'enabledTechniques' | 'query'>,
  RagTechnique
>

let indexedKnowledgeSearchDriver: Promise<AppIndexedKnowledgeSearchDriver> | undefined

async function loadIndexedKnowledgeSearchDriver(): Promise<AppIndexedKnowledgeSearchDriver> {
  indexedKnowledgeSearchDriver ??= Promise.resolve({
    async searchHybrid(query, options) {
      const hits = await knowledgeHybridIndex.searchHybrid({
        query,
        limit: options.limit,
        embeddingMode: options.embeddingMode,
        ...(options.knowledgeScope === undefined ? {} : { knowledgeScope: options.knowledgeScope }),
        ...(options.localEmbeddingModelId === undefined ? {} : { localEmbeddingModelId: options.localEmbeddingModelId }),
        ...(options.localEmbeddingModelSource === undefined ? {} : { localEmbeddingModelSource: options.localEmbeddingModelSource }),
        ...(options.provider === undefined ? {} : { provider: options.provider }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onEmbeddingResolved === undefined ? {} : { onEmbeddingResolved: options.onEmbeddingResolved }),
      })
      return hits.map(hybridHitToRetrievalSource)
    },
    async searchAgenticIndexes(query, options) {
      const techniques = new Set(options.techniques ?? options.plan?.enabledTechniques ?? [])
      const controller = new AbortController()
      const cancel = () => controller.abort(options.signal?.reason)
      options.signal?.addEventListener('abort', cancel, { once: true })
      if (options.signal?.aborted) cancel()
      try {
        const search = { query, limit: options.limit, signal: controller.signal, knowledgeScope: options.knowledgeScope }
        const [colbert, agentic] = await Promise.all([
          techniques.has('colbert')
            ? knowledgeColbertIndex.search(search)
            : Promise.resolve([]),
          knowledgeAgenticIndex.search({
            ...search,
            techniques: [...techniques].filter((technique): technique is 'raptor' | 'graphrag' => technique === 'raptor' || technique === 'graphrag'),
            onEmbeddingResolved: options.onEmbeddingResolved,
          }),
        ])
        return rerankKnowledgeSources(query, [
          ...colbert.map((hit) => ({ ...hit, sourceUri: hit.sourceUri ?? hit.rawPath })),
          ...agentic.map((hit): RetrievalSource => ({
            id: hit.id,
            type: 'knowledge',
            title: hit.title,
            content: hit.content,
            excerpt: hit.excerpt,
            documentId: hit.documentId,
            ...(hit.chunkId === undefined ? {} : { chunkId: hit.chunkId }),
            ...(hit.chunkIndex === undefined ? {} : { chunkIndex: hit.chunkIndex }),
            ...(hit.semanticBoundary === undefined ? {} : { semanticBoundary: hit.semanticBoundary }),
            ...(hit.headingPath === undefined ? {} : { headingPath: [...hit.headingPath] }),
            ...(hit.qualityScore === undefined ? {} : { qualityScore: hit.qualityScore }),
            ...(hit.createdAt === undefined ? {} : { createdAt: hit.createdAt }),
            score: hit.score,
            ...(hit.similarityScore === undefined ? {} : { similarityScore: hit.similarityScore }),
            ...(hit.vectorScore === undefined ? {} : { vectorScore: hit.vectorScore }),
            retrievalMode: hit.retrievalMode,
            ...(hit.retrievalStage === undefined ? {} : { retrievalStage: hit.retrievalStage }),
            sourceReason: hit.sourceReason,
            sourceUri: hit.sourceUri ?? hit.rawPath,
          })),
        ], options.limit)
      } catch (error) {
        controller.abort(error)
        throw error
      } finally {
        options.signal?.removeEventListener('abort', cancel)
      }
    },
  })
  return indexedKnowledgeSearchDriver
}

function hybridHitToRetrievalSource(hit: KnowledgeHybridSearchHit): RetrievalSource {
  return {
    id: hit.id,
    type: 'knowledge',
    title: hit.title,
    content: hit.content,
    excerpt: hit.content.slice(0, 180),
    documentId: hit.documentId,
    chunkId: hit.id,
    chunkIndex: hit.chunkIndex ?? hit.ordinal,
    score: hit.score,
    similarityScore: hit.similarityScore,
    ftsScore: hit.ftsScore,
    vectorScore: hit.vectorScore,
    retrievalMode: hit.retrievalMode,
    sourceUri: hit.sourceUri ?? hit.rawPath,
  }
}

export async function searchKnowledgeWithFallback(input: SearchKnowledgeWithFallbackInput): Promise<RetrievalSource[]> {
  return knowledgeRetrieval.searchWithFallback(input)
}

export async function searchAgenticKnowledgeWithScope(input: SearchAgenticKnowledgeWithScopeInput): Promise<RetrievalSource[]> {
  return knowledgeRetrieval.searchAgentic(input)
}
