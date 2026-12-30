import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { Platform } from 'react-native'
import { st } from '@/i18n/service'
import {
  createKnowledgeDocumentImporter,
  createKnowledgeDocumentImportUseCase,
  KnowledgeDocumentImportCancelledError,
  reportKnowledgeDiagnosticBestEffort,
  type KnowledgeDocumentImportIdentity,
} from '@/modules/knowledge'
import { generateProviderText } from '@/bootstrap/providerRuntime'
import { createKnowledgeDocumentIndex, knowledgeRepository } from '@/bootstrap/knowledgeRepository'
import { useSettingsStore } from '@/store/settingsStore'
import {
  assertProviderSelectionConfiguration,
  ProviderConfigurationConflictError,
  ProviderContextCapacityError,
  ProviderExecutionTargetObserverError,
  snapshotProviderConfiguration,
} from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import {
  MAX_IMPORT_TEXT_FILE_BYTES,
  InvalidUtf8ImportError,
  assertImportFileSize,
  assertImportFileSizeByUri,
  deleteTemporaryImportCopy,
  isFileTooLargeError,
  readBlobImportBase64,
  readUtf8ImportFileWithSize,
} from '@/platform/native/boundedImportFile'
import { pickBrowserFile } from '@/platform/native/browserFilePicker'
import { logContextOperation } from '@/services/runtimeHealthLog'
import { beginKnowledgeImport } from './knowledgeImportLifecycle'

const TEXT_MIME_HINTS = ['text/', 'application/json', 'application/javascript', 'application/xml', 'text/xml', 'text/csv']
const PICKER_MIME_TYPES = ['text/*', 'application/json', 'application/javascript', 'application/xml', 'text/xml', 'text/csv', 'application/pdf']
const TEXT_FILE_EXTENSIONS = ['.md', '.txt', '.json', '.csv', '.xml', '.js', '.ts', '.tsx', '.jsx']

export interface KnowledgeDocumentImportOptions {
  signal: AbortSignal
  settings?: Settings
  waitForProviderUpgrades?: boolean
  selfTest?: boolean
  onDocumentPrepared?: (identity: KnowledgeDocumentImportIdentity) => void
}

export interface KnowledgeDocumentImportResult {
  ok: boolean
  message: string
  reason?: 'pdf_capacity_unavailable' | 'picker_cancelled'
  existing?: KnowledgeDocumentImportIdentity
}

function importSuccess(existing: KnowledgeDocumentImportIdentity | undefined, message: string): KnowledgeDocumentImportResult {
  return existing ? { ok: true, message: st('contextImport.alreadyImported'), existing } : { ok: true, message }
}

export async function importKnowledgeFile(
  provider: AIProvider | undefined,
  model: string | undefined,
  options: KnowledgeDocumentImportOptions & {
    resolveProvider?: (signal: AbortSignal) => Promise<{ provider?: AIProvider; model?: string }>
  },
): Promise<KnowledgeDocumentImportResult> {
  const resolveProvider = options.resolveProvider
  options = captureKnowledgeImportOptions(options)
  provider = snapshotProviderConfiguration(provider)
  const lifetime = beginKnowledgeImport(options.signal)
  const { signal } = lifetime
  const upgrades: Promise<void>[] = []
  let importUri: string | undefined
  let importTitle: string | undefined
  let sourceType: 'text' | 'pdf' | undefined
  let extractingPdf = false
  try {
    throwIfAborted(signal)
    const picked = await selectKnowledgeFile(signal)
    if (!picked.canceled && picked.assets[0]) importUri = validatePickerAssetUri(picked.assets[0])
    throwIfAborted(signal)
    if (picked.canceled) return { ok: false, message: st('contextImport.noFileSelected'), reason: 'picker_cancelled' }
    if (!picked.assets[0]) return { ok: false, message: st('contextImport.noFileSelected') }

    const asset = validatePickerAsset(picked.assets[0])
    importTitle = asset.name
    const filename = asset.name.toLowerCase()
    sourceType = isTextMime(asset.mimeType) || TEXT_FILE_EXTENSIONS.some(extension => filename.endsWith(extension)) ? 'text'
      : asset.mimeType === 'application/pdf' || filename.endsWith('.pdf') ? 'pdf' : undefined
    if (!sourceType) return { ok: false, message: st('contextImport.unsupportedFileType') }

    const resolvedSize = await assertImportFileSizeByUri(asset.uri, {
      size: asset.file?.size ?? asset.size,
      limitBytes: MAX_IMPORT_TEXT_FILE_BYTES,
      signal,
    })
    throwIfAborted(signal)
    if (resolveProvider) {
      const resolved = await resolveProvider(signal)
      throwIfAborted(signal)
      provider = snapshotProviderConfiguration(resolved.provider)
      model = resolved.model
    }
    await initializeKnowledgeRepository(signal)
    throwIfAborted(signal)

    if (sourceType === 'text') {
      const { text, size } = await readUtf8ImportFileWithSize(asset.uri, {
        size: resolvedSize,
        file: asset.file,
        limitBytes: MAX_IMPORT_TEXT_FILE_BYTES,
        signal,
      })
      throwIfAborted(signal)
      const result = await importKnowledgeDocumentThroughTarget(
        { title: asset.name, mimeType: asset.mimeType, size, text, sourceUri: asset.name },
        provider,
        options,
        lifetime,
        upgrades,
      )
      throwIfAborted(signal)
      return importSuccess(result.existing, st('contextImport.importedFile', { name: asset.name }))
    }

    if (!provider?.apiKey || !model) return { ok: false, message: st('contextImport.pdfNeedsKey') }
    const reviewedProvider = provider
    const reviewedModel = model
    // Re-read secure credentials as well as metadata, without accepting a new route.
    const checkPdfProvider = resolveProvider && (async () => {
      throwIfAborted(signal)
      const current = await resolveProvider(signal)
      throwIfAborted(signal)
      if (current.model !== reviewedModel) throw new ProviderConfigurationConflictError()
      assertProviderSelectionConfiguration(current.provider, reviewedProvider)
    })
    const { size, base64 } = await readKnowledgePdfBase64(asset, signal)
    throwIfAborted(signal)
    await checkPdfProvider?.()
    throwIfAborted(signal)
    extractingPdf = true
    const text = await generateProviderText({
      provider: reviewedProvider,
      model: reviewedModel,
      systemPrompt: '请从用户提供的 PDF 中提取可检索的正文。只输出正文，不要总结，不要加解释。',
      messages: [{ role: 'user', content: '请提取这个 PDF 的正文，保留标题、小节和关键列表。' }],
      attachments: [{
        id: `${Date.now()}-pdf`,
        type: 'pdf',
        uri: asset.uri,
        name: asset.name,
        mimeType: 'application/pdf',
        size,
        base64,
      }],
      temperature: 0.1,
      maxTokens: 12000,
      generationParameterSources: { temperature: 'internal-policy', maxTokens: 'internal-policy' },
      usageContext: { source: 'knowledge' },
      settings: options.settings,
      signal,
      allowFallback: false,
      ...(checkPdfProvider ? { onExecutionTarget: checkPdfProvider } : {}),
    })
    extractingPdf = false
    throwIfAborted(signal)
    if (!text.trim()) return { ok: false, message: st('contextImport.pdfExtractFailed') }
    const result = await importKnowledgeDocumentThroughTarget(
      { title: asset.name, mimeType: 'application/pdf', size, text, sourceUri: asset.name },
      provider,
      options,
      lifetime,
      upgrades,
    )
    throwIfAborted(signal)
    return importSuccess(result.existing, st('contextImport.pdfImported', { name: asset.name }))
  } catch (error) {
    if (signal.aborted || isCancellationError(error)) throw createAbortError()
    if (isFileTooLargeError(error)) return { ok: false, message: st('chat.fileTooLarge20') }
    if (error instanceof InvalidUtf8ImportError) return { ok: false, message: st('contextImport.invalidUtf8') }
    if (sourceType === 'pdf' && (error instanceof ProviderConfigurationConflictError
      || error instanceof ProviderExecutionTargetObserverError && error.cause instanceof ProviderConfigurationConflictError)) {
      return { ok: false, message: st('settingsWorkspace.conflict') }
    }
    await reportKnowledgeDiagnosticBestEffort(logContextOperation, {
      phase: 'knowledge_import',
      status: 'error',
      detail: 'import_knowledge_file_failed',
      sourceType,
      title: importTitle,
      providerId: provider?.id,
      model,
      error,
      signal,
    }, signal)
    if (extractingPdf && error instanceof ProviderContextCapacityError && error.code === 'media_estimate_unavailable') {
      return { ok: false, message: st('contextImport.pdfCapacityUnavailable'), reason: 'pdf_capacity_unavailable' }
    }
    throw error
  } finally {
    try {
      await deleteTemporaryImportCopy(importUri, { assumeTemporaryCopy: true })
      if (signal.aborted) await finishCancelledImport(upgrades)
    } finally {
      lifetime.close()
    }
  }
}

export async function importKnowledgePlainText(
  title: string,
  text: string,
  provider: AIProvider | undefined,
  options: KnowledgeDocumentImportOptions,
): Promise<KnowledgeDocumentImportResult> {
  options = captureKnowledgeImportOptions(options)
  provider = snapshotProviderConfiguration(provider)
  const resolvedTitle = title.trim() || st('contextImport.pastedTextTitle', { time: new Date().toLocaleString() })
  const lifetime = beginKnowledgeImport(options.signal)
  const { signal } = lifetime
  const upgrades: Promise<void>[] = []
  try {
    throwIfAborted(signal)
    await initializeKnowledgeRepository(signal)
    throwIfAborted(signal)
    const content = text.trim()
    if (!content) return { ok: false, message: st('contextImport.emptyText') }
    const result = await importKnowledgeDocumentThroughTarget(
      { title: resolvedTitle, mimeType: 'text/plain', size: new TextEncoder().encode(content).byteLength, text: content },
      provider,
      options,
      lifetime,
      upgrades,
    )
    throwIfAborted(signal)
    return importSuccess(result.existing, st('contextImport.pastedTextImported'))
  } catch (error) {
    if (signal.aborted || isCancellationError(error)) throw createAbortError()
    await reportKnowledgeDiagnosticBestEffort(logContextOperation, {
      phase: 'knowledge_import',
      status: 'error',
      detail: 'import_knowledge_plain_text_failed',
      sourceType: 'plain_text',
      title: resolvedTitle,
      providerId: provider?.id,
      error,
      signal,
    }, signal)
    if (signal.aborted) await finishCancelledImport(upgrades)
    throw error
  } finally {
    lifetime.close()
  }
}

// Cancellation can start during diagnostics or file cleanup, after the import port settled.
async function finishCancelledImport(upgrades: Promise<void>[]): Promise<never> {
  await Promise.all(upgrades)
  throw createAbortError()
}

function selectKnowledgeFile(signal: AbortSignal): Promise<DocumentPicker.DocumentPickerResult> {
  if (Platform.OS !== 'web' || typeof document === 'undefined') {
    return DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, base64: false, type: PICKER_MIME_TYPES })
  }
  return pickBrowserFile([...PICKER_MIME_TYPES, ...TEXT_FILE_EXTENSIONS, '.pdf'], signal).then(file => file
    ? { canceled: false, assets: [{ uri: URL.createObjectURL(file), name: file.name, mimeType: file.type,
      size: file.size, lastModified: file.lastModified, file }] }
    : { canceled: true, assets: null })
}

async function readKnowledgePdfBase64(asset: { uri: string; file?: Blob }, signal: AbortSignal): Promise<{ size: number; base64: string }> {
  if (!asset.file) {
    const base64 = await FileSystem.readAsStringAsync(asset.uri, { encoding: FileSystem.EncodingType.Base64 })
    throwIfAborted(signal)
    // Expo's native reader returns padded Base64 without line wrapping.
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
    const size = base64.length / 4 * 3 - padding
    assertImportFileSize(size, MAX_IMPORT_TEXT_FILE_BYTES)
    return { size, base64 }
  }
  return readBlobImportBase64(asset.file, MAX_IMPORT_TEXT_FILE_BYTES, signal)
}

function captureKnowledgeImportOptions(options: KnowledgeDocumentImportOptions): KnowledgeDocumentImportOptions {
  return {
    signal: options.signal,
    settings: snapshotProviderConfiguration(options.settings ?? useSettingsStore.getState().settings),
    waitForProviderUpgrades: options.waitForProviderUpgrades === true,
    selfTest: options.selfTest === true,
    onDocumentPrepared: options.onDocumentPrepared,
  }
}

async function initializeKnowledgeRepository(signal: AbortSignal): Promise<void> {
  // Listing documents also initializes the shared schema. Import never needs memory contents.
  await knowledgeRepository.listDocuments({ signal })
}

async function importKnowledgeDocumentThroughTarget(
  input: { title: string; mimeType: string; size: number; text: string; sourceUri?: string },
  provider: AIProvider | undefined,
  options: KnowledgeDocumentImportOptions,
  lifetime: ReturnType<typeof beginKnowledgeImport>,
  upgrades: Promise<void>[],
) {
  const { signal, trackEffect } = lifetime
  const { settings } = options
  const port = createKnowledgeDocumentImporter({
    repository: knowledgeRepository,
    selfTest: options.selfTest,
    onDocumentPrepared: options.onDocumentPrepared,
    index: createKnowledgeDocumentIndex({
      provider,
      embeddingMode: settings?.embeddingMode ?? 'hybrid',
      localEmbeddingModelId: settings?.localEmbeddingModelId,
      localEmbeddingModelSource: settings?.localEmbeddingModelSource,
    }, settlement => { upgrades.push(trackEffect(settlement)) }),
  })
  let settled: Promise<void> | undefined
  try {
    return await createKnowledgeDocumentImportUseCase({
      port: {
        import(normalized, options) {
          const pending = trackEffect(port.import(normalized, options))
          settled = pending.then(() => undefined, () => undefined)
          return pending
        },
      },
    }).import(input, { signal })
  } finally {
    // The use case cancels promptly; this binding owns cleanup/readback admission.
    await settled
    if (signal.aborted || options.waitForProviderUpgrades) {
      await Promise.all(upgrades)
      throwIfAborted(signal)
    }
  }
}

function validatePickerAsset(value: unknown): { uri: string; name: string; mimeType: string; size?: number; file?: Blob } {
  if (!value || typeof value !== 'object') throw new Error('Invalid document picker asset.')
  const candidate = value as Record<string, unknown>
  const uri = validatePickerAssetUri(candidate)
  const name = validatePickerText(candidate.name, 'name', 512)
  if (name === '.' || name === '..' || /[\\/]/.test(name) || /^[a-z][a-z0-9+.-]*:/i.test(name)) {
    throw new Error('Invalid document picker asset name.')
  }
  const rawMimeType = candidate.mimeType
  const mimeType = rawMimeType == null || rawMimeType === '' ? 'application/octet-stream' : validatePickerText(rawMimeType, 'MIME type', 256).toLowerCase()
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mimeType)) {
    throw new Error('Invalid document picker asset MIME type.')
  }
  const rawSize = candidate.size ?? undefined
  if (rawSize !== undefined && (typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize < 0)) {
    throw new Error('Invalid document picker asset size.')
  }
  return { uri, name, mimeType, ...(rawSize === undefined ? {} : { size: rawSize }),
    ...(uri.startsWith('blob:') ? { file: candidate.file as Blob } : {}) }
}

function validatePickerAssetUri(value: unknown): string {
  if (!value || typeof value !== 'object') throw new Error('Invalid document picker asset.')
  const uri = validatePickerText((value as Record<string, unknown>).uri, 'URI', 2_048)
  const browserFile = Platform.OS === 'web' && uri.startsWith('blob:') &&
    typeof Blob !== 'undefined' && (value as { file?: unknown }).file instanceof Blob
  if (!/^(?:file|content):\/\//i.test(uri) && !browserFile) throw new Error('Invalid document picker asset URI.')
  return uri
}

function validatePickerText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value !== value.trim() || !value || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Invalid document picker asset ${label}.`)
  }
  return value
}

function isTextMime(mimeType: string): boolean {
  return TEXT_MIME_HINTS.some((hint) => mimeType.startsWith(hint) || mimeType === hint)
}

function isCancellationError(error: unknown): boolean {
  return error instanceof KnowledgeDocumentImportCancelledError
    || (error instanceof Error && error.name === 'AbortError')
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw createAbortError()
}

function createAbortError(): Error {
  const error = new Error('The knowledge document import was cancelled.')
  error.name = 'AbortError'
  return error
}
