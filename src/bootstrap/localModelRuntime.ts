import {
  clearDownloadedLocalModelArtifacts,
  deleteInstalledLocalModelArtifacts,
  installLocalModelArtifacts,
} from '@/bootstrap/localModelArtifactInstaller'
import { snapshotPlainData } from '@/core/plainDataSnapshot'
import {
  localEmbeddingModelCatalogPolicy,
  localEmbeddingModels,
  localRagModelCapabilities,
  resolveConfiguredLocalEmbeddingModel,
} from '@/bootstrap/localModelCatalog'
import { localModelStateRepository } from '@/bootstrap/localModelStateRepository'
import {
  formatLocalModelBytes,
  LocalModelArtifactCleanupError,
  type LocalEmbeddingModel,
  type LocalEmbeddingModelPreference,
  type LocalEmbeddingModelSource,
  type LocalEmbeddingModelStatus,
  type LocalEmbeddingModelView,
  type LocalEmbeddingTokenizer,
  type LocalModelDownloadProgress,
  type LocalModelStateRecord,
  type LocalModelStateRecoveryReview,
} from '@/modules/knowledge'

export type {
  LocalEmbeddingModel,
  LocalEmbeddingModelSource,
  LocalEmbeddingModelStatus,
  LocalEmbeddingModelView,
  LocalEmbeddingTokenizer,
} from '@/modules/knowledge'

export type LocalEmbeddingModelRecord = LocalModelStateRecord
export type LocalEmbeddingDownloadProgress = LocalModelDownloadProgress

export interface LocalEmbeddingDownloadOptions {
  mirrorBaseUrl?: string
  onProgress?: (progress: LocalEmbeddingDownloadProgress) => void
  signal?: AbortSignal
}

export const LOCAL_EMBEDDING_MODELS = localEmbeddingModels
export const LOCAL_RAG_MODEL_CAPABILITIES = localRagModelCapabilities

const pendingLocalModelWrites = new Map<Promise<unknown>, AbortController | undefined>()
let localModelDataClear: Promise<void> | undefined

export function formatModelBytes(bytes: number): string {
  return formatLocalModelBytes(bytes)
}

export function listLocalEmbeddingModelViews(
  preference: LocalEmbeddingModelPreference,
  signal?: AbortSignal,
): Promise<LocalEmbeddingModelView[]> {
  return localEmbeddingModelCatalogPolicy.listModelViews(preference, { signal })
}

export async function reviewLocalEmbeddingModelStateRecovery(
  signal?: AbortSignal,
): Promise<LocalModelStateRecoveryReview | null> {
  throwIfAborted(signal)
  try {
    const review = await localModelStateRepository.reviewInvalidState({ signal })
    throwIfAborted(signal)
    return review
  } catch (error) {
    throwIfAborted(signal)
    throw error
  }
}

export async function downloadLocalEmbeddingModel(
  modelId: string,
  options: LocalEmbeddingDownloadOptions = {},
): Promise<LocalEmbeddingModelRecord> {
  const { signal: callerSignal, ...downloadOptions } = options
  throwIfAborted(callerSignal)
  requireLocalModelDataWritable()
  const model = snapshotPlainData(localEmbeddingModelCatalogPolicy.requireModel(modelId))
  const controller = new AbortController()
  const relayAbort = () => controller.abort(callerSignal?.reason)
  callerSignal?.addEventListener('abort', relayAbort, { once: true })
  if (callerSignal?.aborted) relayAbort()
  try {
    const record = await trackLocalModelWrite(() => performDownload(model, {
      ...downloadOptions, signal: controller.signal,
    }), controller)
    // A write already admitted by storage may still commit during reset. Do not
    // publish a successful download to callers that would select the erased model.
    if (localModelDataClear) {
      const error = new Error('The model download was cancelled to clear local model data.')
      error.name = 'AbortError'
      throw error
    }
    throwIfAborted(controller.signal)
    return record
  } finally {
    callerSignal?.removeEventListener('abort', relayAbort)
  }
}

async function performDownload(
  model: LocalEmbeddingModel,
  operationOptions: LocalEmbeddingDownloadOptions,
): Promise<LocalEmbeddingModelRecord> {
  throwIfAborted(operationOptions.signal)
  await localModelStateRepository.loadState({ signal: operationOptions.signal })
  throwIfAborted(operationOptions.signal)
  let filesCommitted = false
  try {
    const installed = await installLocalModelArtifacts(model, operationOptions)
    filesCommitted = true
    const record: LocalEmbeddingModelRecord = {
      modelId: model.id,
      source: 'downloaded',
      downloadedAt: Date.now(),
      verifiedAt: Date.now(),
      bytes: installed.bytes,
      sha256: installed.sha256,
    }
    // Once the files are installed, finish indexing them even if the caller cancels.
    await localModelStateRepository.recordInstalledModel(record)
    return record
  } catch (error) {
    // Cancellation must still report failures that may have left files behind.
    const mustReport = filesCommitted || error instanceof LocalModelArtifactCleanupError
    if (mustReport && operationOptions.signal?.aborted) throw error
    throwIfAborted(operationOptions.signal)
    try {
      await localModelStateRepository.markModelFailure(model.id, errorMessage(error), { signal: operationOptions.signal })
    } catch {
      // A diagnostic write cannot replace the failure that stopped installation.
      if (!mustReport) throwIfAborted(operationOptions.signal)
    }
    throw error
  }
}

export async function deleteDownloadedLocalEmbeddingModel(
  modelId: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal)
  requireLocalModelDataWritable()
  return trackLocalModelWrite(async () => {
    throwIfAborted(signal)
    await localModelStateRepository.loadState({ signal })
    throwIfAborted(signal)
    const { releaseOnnxEmbeddingResources } = await import('./knowledgeEmbeddingProvider')
    throwIfAborted(signal)
    await releaseOnnxEmbeddingResources()
    throwIfAborted(signal)
    await deleteInstalledLocalModelArtifacts(modelId, signal)
    throwIfAborted(signal)
    await localModelStateRepository.removeModel(modelId, { signal })
  })
}

export async function clearLocalEmbeddingModelData(): Promise<void> {
  localModelDataClear ??= Promise.resolve().then(clearModelData).finally(() => { localModelDataClear = undefined })
  return localModelDataClear
}

async function clearModelData(): Promise<void> {
  const writes = [...pendingLocalModelWrites]
  for (const [, cancellation] of writes) cancellation?.abort()
  // Native operations already in progress, plus rollback and index writes, can
  // outlive the abort request. Drain them before touching the shared directory.
  await Promise.allSettled(writes.map(([pending]) => pending))
  const { releaseOnnxEmbeddingResources } = await import('./knowledgeEmbeddingProvider')
  await releaseOnnxEmbeddingResources()
  await clearDownloadedLocalModelArtifacts()
  await localModelStateRepository.clear()
}

export async function clearLocalEmbeddingModelState(signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  const { releaseOnnxEmbeddingResources } = await import('./knowledgeEmbeddingProvider')
  throwIfAborted(signal)
  await releaseOnnxEmbeddingResources()
  throwIfAborted(signal)
  await localModelStateRepository.clear({ signal })
}

export function resolveActiveLocalEmbeddingModel(
  preference: LocalEmbeddingModelPreference,
  signal?: AbortSignal,
): Promise<{ model: LocalEmbeddingModel; source: LocalEmbeddingModelSource; directoryUri: string } | null> {
  return resolveConfiguredLocalEmbeddingModel(preference, signal)
}

export async function markLocalEmbeddingModelFailure(
  modelId: string,
  message: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal)
  requireLocalModelDataWritable()
  return trackLocalModelWrite(() => localModelStateRepository.markModelFailure(modelId, message, { signal }))
}

function requireLocalModelDataWritable(): void {
  if (localModelDataClear) throw new Error('Local model data is being cleared. Try again after it finishes.')
}

async function trackLocalModelWrite<T>(operation: () => Promise<T>, cancellation?: AbortController): Promise<T> {
  const pending = Promise.resolve().then(operation)
  pendingLocalModelWrites.set(pending, cancellation)
  try {
    return await pending
  } finally {
    pendingLocalModelWrites.delete(pending)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const error = new Error('The local-model operation was aborted.')
  error.name = 'AbortError'
  throw error
}
