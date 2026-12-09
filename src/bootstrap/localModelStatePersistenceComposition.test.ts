import {
  createLocalEmbeddingModelCatalogPolicy,
  createLocalModelArtifactInstaller,
  createLocalModelStateRepository,
  LOCAL_MODEL_CATALOG_SCHEMA,
  LOCAL_MODEL_STATE_STORAGE_KEY,
  type LocalEmbeddingModelAvailabilityPort,
  type LocalEmbeddingModelCatalogPolicy,
  type LocalModelArtifactInstallOptions,
  type LocalModelArtifactDescriptor,
  type LocalModelStateRecord,
  type LocalModelStateRepository,
  type LocalModelStateRecoveryRepository,
} from '@/modules/knowledge'
import { createAsyncStorageLocalModelStateStoragePort } from '@/platform/localModels/asyncStorageLocalModelState'
import { Platform } from 'react-native'
import {
  clearLocalEmbeddingModelData,
  deleteDownloadedLocalEmbeddingModel,
  downloadLocalEmbeddingModel,
  listLocalEmbeddingModelViews,
  reviewLocalEmbeddingModelStateRecovery,
} from './localModelRuntime'

const standardId = 'all-MiniLM-L6-v2'
const experimentalId = 'paraphrase-multilingual-MiniLM-L12-v2'
const literalPrototypeModelIds = [
  'constructor', 'toString', 'toLocaleString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
] as const
const mockInstall = jest.fn()
const mockDelete = jest.fn()
const mockDeleteAsync = jest.fn()
const mockRelease = jest.fn()
const mockVerifyFiles = jest.fn()
let mockRepository: LocalModelStateRecoveryRepository
let mockPolicy: ReturnType<typeof createLocalEmbeddingModelCatalogPolicy>

jest.mock('./localModelStateRepository', () => ({
  localModelStateRepository: {
    loadState: (...args: Parameters<LocalModelStateRepository['loadState']>) => mockRepository.loadState(...args),
    recordInstalledModel: (...args: Parameters<LocalModelStateRepository['recordInstalledModel']>) => mockRepository.recordInstalledModel(...args),
    markModelFailure: (...args: Parameters<LocalModelStateRepository['markModelFailure']>) => mockRepository.markModelFailure(...args),
    removeModel: (...args: Parameters<LocalModelStateRepository['removeModel']>) => mockRepository.removeModel(...args),
    clear: (...args: Parameters<LocalModelStateRepository['clear']>) => mockRepository.clear(...args),
    reviewInvalidState: (...args: Parameters<LocalModelStateRecoveryRepository['reviewInvalidState']>) => mockRepository.reviewInvalidState(...args),
  },
}))
jest.mock('./localModelCatalog', () => ({
  localEmbeddingModelCatalogPolicy: {
    requireModel: (modelId: string) => mockPolicy.requireModel(modelId),
    listModelViews: (...args: Parameters<LocalEmbeddingModelCatalogPolicy['listModelViews']>) => mockPolicy.listModelViews(...args),
  },
  localEmbeddingModels: [],
  localRagModelCapabilities: [],
}))
jest.mock('./localModelArtifactInstaller', () => ({
  ...jest.requireActual('./localModelArtifactInstaller'),
  installLocalModelArtifacts: (...args: unknown[]) => mockInstall(...args),
  deleteInstalledLocalModelArtifacts: (...args: unknown[]) => mockDelete(...args),
}))
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///owned-documents/',
  cacheDirectory: 'file:///owned-cache/',
  deleteAsync: (...args: unknown[]) => mockDeleteAsync(...args),
}))
jest.mock('./localModelFileIntegrity', () => ({
  verifyLocalModelFiles: (...args: unknown[]) => mockVerifyFiles(...args),
}))
jest.mock('./knowledgeEmbeddingProvider', () => ({
  releaseOnnxEmbeddingResources: (...args: unknown[]) => mockRelease(...args),
}))

// Read model definitions through their bootstrap owner; file checks stay substituted.
const catalog = {
  schema: LOCAL_MODEL_CATALOG_SCHEMA,
  models: jest.requireActual<typeof import('./localModelCatalog')>('./localModelCatalog').localEmbeddingModels,
}

const installed: LocalModelStateRecord = {
  modelId: standardId, source: 'downloaded', bytes: 100,
  sha256: { 'model.onnx': '0'.repeat(64) },
}

function owner(
  raw: string | null = JSON.stringify({ records: {}, failed: {} }),
  modelCatalog: unknown = catalog,
  bundled: readonly string[] = [standardId],
) {
  const records = new Map<string, string>([
    ['@islemind/settings', '{"localEmbeddingModelId":"retained-selection","memoryEnabled":false}'],
    ['@islemind/providers', '[{"id":"retained-provider","enabled":false}]'],
  ])
  if (raw !== null) records.set(LOCAL_MODEL_STATE_STORAGE_KEY, raw)
  const settings = records.get('@islemind/settings')
  const providers = records.get('@islemind/providers')
  const adapter = {
    getItem: jest.fn(async (key: string) => records.get(key) ?? null),
    setItem: jest.fn(async (key: string, value: string) => { records.set(key, value) }),
    removeItem: jest.fn(async (key: string) => { records.delete(key) }),
  }
  const port = createAsyncStorageLocalModelStateStoragePort(adapter)
  mockRepository = createLocalModelStateRepository(port)
  const verify = jest.fn<Promise<boolean>, Parameters<LocalEmbeddingModelAvailabilityPort['verify']>>()
    .mockResolvedValue(true)
  mockPolicy = createLocalEmbeddingModelCatalogPolicy({
    catalog: modelCatalog, bundledModelIds: bundled, stateRepository: mockRepository, availability: { verify },
  })
  return {
    records, adapter, verify,
    fresh: () => createLocalModelStateRepository(port),
    assertUnrelatedData() {
      expect(records.get('@islemind/settings')).toBe(settings)
      expect(records.get('@islemind/providers')).toBe(providers)
      expect(mockVerifyFiles).not.toHaveBeenCalled()
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockInstall.mockReset().mockResolvedValue({ bytes: installed.bytes, sha256: installed.sha256 })
  mockDelete.mockReset().mockResolvedValue(undefined)
  mockDeleteAsync.mockReset()
  mockRelease.mockReset().mockResolvedValue(undefined)
})

function expectNoRecoveryArtifacts(f: ReturnType<typeof owner>) {
  f.assertUnrelatedData()
  expect(mockInstall).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(mockRelease).not.toHaveBeenCalled()
  expect(f.adapter.setItem).not.toHaveBeenCalled()
}

function literalCatalog(modelId: string) {
  const model = catalog.models.find(candidate => candidate.id === standardId)
  if (!model) throw new Error('The owned catalog fixture requires its standard model')
  return { schema: LOCAL_MODEL_CATALOG_SCHEMA, models: [{ ...model, id: modelId, name: `Owned ${modelId}` }] }
}

function deferredEffect() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it('drains a download paused inside directory creation before removing its managed files and index', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const entered = deferredEffect()
  const release = deferredEffect()
  const root = 'file:///owned-documents/islemind-models/'
  const external = 'file:///owned-documents/imported-model/model.onnx'
  const entries = new Set([`${root}retired-model.bak-1/model.onnx`, external])
  const remove = async (uri: string) => {
    for (const entry of entries) if (entry.startsWith(uri)) entries.delete(entry)
  }
  const hash = installed.sha256!['model.onnx']
  const [model] = literalCatalog(standardId).models
  const f = owner(undefined, {
    schema: LOCAL_MODEL_CATALOG_SCHEMA,
    models: [{ ...model, sizeBytes: 100, files: [{ path: 'model.onnx', bytes: 100, sha256: hash }] }],
  })
  const installer = createLocalModelArtifactInstaller({
    async ensureDirectory(uri) {
      if (uri === root) {
        entered.resolve()
        await release.promise
      }
      entries.add(uri)
    },
    async listDirectory() { return [] },
    delete: remove,
    async move(from, to) {
      for (const entry of [...entries]) if (entry.startsWith(from)) {
        entries.delete(entry)
        entries.add(to + entry.slice(from.length))
      }
    },
    async download(_source, target) { entries.add(target); return { status: 200 } },
    async getInfo(uri) { return { exists: entries.has(uri), size: 100 } },
    async sha256File() { return hash },
  })
  mockInstall.mockImplementation((descriptor: LocalModelArtifactDescriptor, options: LocalModelArtifactInstallOptions) =>
    installer.install(descriptor, { ...options, rootDirectory: root }))
  mockDeleteAsync.mockImplementation(remove)

  try {
    const download = downloadLocalEmbeddingModel(standardId)
    const downloadOutcome = download.catch(error => error)
    await entered.promise
    const clear = clearLocalEmbeddingModelData()
    // Give the old reset a chance to delete the directory before the admitted mkdir completes.
    await new Promise<void>(resolve => setImmediate(resolve))
    release.resolve()
    await clear
    const result = await downloadOutcome

    expect([...entries]).toEqual([external])
    expect(f.records.has(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(false)
    expect(result).toMatchObject({ name: 'AbortError' })
    f.assertUnrelatedData()
  } finally {
    release.resolve()
    platform.restore()
  }
})

it('records the verified installation when cancellation arrives during its state read', async () => {
  const root = 'file:///owned-documents/islemind-models/'
  const file = { path: 'model.onnx', bytes: 100, sha256: installed.sha256!['model.onnx'] }
  const installedFile = `${root}${standardId}/${file.path}`
  const files = new Set<string>()
  const [model] = literalCatalog(standardId).models
  const f = owner(null, {
    schema: LOCAL_MODEL_CATALOG_SCHEMA,
    models: [{ ...model, sizeBytes: file.bytes, files: [file] }],
  }, [])
  const installer = createLocalModelArtifactInstaller({
    async ensureDirectory() {},
    async listDirectory() { return [] },
    async delete(uri) { files.delete(uri.endsWith('/') ? uri + file.path : uri) },
    async move(from, to) {
      if (!files.delete(from + file.path)) throw new Error('Missing fixture staging file')
      files.add(to + file.path)
    },
    async download(_source, target) { files.add(target); return { status: 200 } },
    async getInfo(uri) { return { exists: files.has(uri), size: file.bytes } },
    async sha256File() { return file.sha256 },
  })
  mockInstall.mockImplementation((descriptor: LocalModelArtifactDescriptor, options: LocalModelArtifactInstallOptions) =>
    installer.install(descriptor, { ...options, rootDirectory: root }))
  const entered = deferredEffect()
  const release = deferredEffect()
  f.adapter.getItem.mockResolvedValueOnce(null).mockImplementationOnce(async key => {
    entered.resolve()
    await release.promise
    return f.records.get(key) ?? null
  })
  const controller = new AbortController()
  const download = downloadLocalEmbeddingModel(standardId, { signal: controller.signal }).catch((error: unknown) => error)

  try {
    await Promise.race([entered.promise, download.then(() => { throw new Error('Download finished before the state-record read') })])
    expect([...files]).toEqual([installedFile])
    expect(f.adapter.setItem).not.toHaveBeenCalled()
    controller.abort()
    release.resolve()
    expect(await download).toMatchObject({ name: 'AbortError' })

    expect([...files]).toEqual([installedFile])
    f.assertUnrelatedData()
    await expect(f.fresh().loadState()).resolves.toMatchObject({ records: { [standardId]: installed } })
    await expect(listLocalEmbeddingModelViews({})).resolves.toEqual([
      expect.objectContaining({ status: 'downloaded', source: 'downloaded', downloaded: true, active: false }),
    ])
  } finally {
    release.resolve()
    await download
  }
})

it('blocks new model writes and waits for an admitted index write before deleting artifacts', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const f = owner()
  const entered = deferredEffect()
  const release = deferredEffect()
  f.adapter.setItem.mockImplementationOnce(async (key, value) => {
    entered.resolve()
    await release.promise
    f.records.set(key, value)
  })
  const download = downloadLocalEmbeddingModel(standardId).catch(error => error)
  try {
    await entered.promise
    const clear = clearLocalEmbeddingModelData()
    const lateDownload = downloadLocalEmbeddingModel(standardId).catch(error => error)
    const lateDelete = deleteDownloadedLocalEmbeddingModel(standardId).catch(error => error)
    await new Promise<void>(resolve => setImmediate(resolve))
    const removedWhileWriting = mockDeleteAsync.mock.calls.length
    release.resolve()
    await clear

    expect(removedWhileWriting).toBe(0)
    expect(await download).toMatchObject({ name: 'AbortError' })
    expect(await lateDownload).toMatchObject({ message: expect.stringContaining('being cleared') })
    expect(await lateDelete).toMatchObject({ message: expect.stringContaining('being cleared') })
    expect(mockInstall).toHaveBeenCalledTimes(1)
    expect(mockDelete).not.toHaveBeenCalled()
    expect(f.records.has(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(false)

    await expect(downloadLocalEmbeddingModel(standardId)).resolves.toMatchObject({ modelId: standardId })
    await expect(f.fresh().loadState()).resolves.toMatchObject({ records: { [standardId]: installed } })
    f.assertUnrelatedData()
  } finally {
    release.resolve()
    platform.restore()
  }
})

it('does not let an admitted single-model uninstall write an empty index back after bulk clear', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const f = owner(JSON.stringify({ records: { [standardId]: installed }, failed: {} }))
  const entered = deferredEffect()
  const release = deferredEffect()
  mockDelete.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
  })
  const uninstall = deleteDownloadedLocalEmbeddingModel(standardId)
  try {
    await entered.promise
    const clear = clearLocalEmbeddingModelData()
    await new Promise<void>(resolve => setImmediate(resolve))
    release.resolve()
    await Promise.all([uninstall, clear])

    expect(f.adapter.setItem.mock.invocationCallOrder[0]).toBeLessThan(f.adapter.removeItem.mock.invocationCallOrder[0])
    expect(f.records.has(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(false)
    f.assertUnrelatedData()
  } finally {
    release.resolve()
    platform.restore()
  }
})

it('retries a partial managed directory deletion without reading or discarding the damaged index', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  try {
    const raw = '{damaged local-model index'
    const f = owner(raw)
    const root = 'file:///owned-documents/islemind-models/'
    const installedFile = `${root}${standardId}/model.onnx`
    const stagedFile = `${root}${standardId}.tmp-1/model.onnx`
    const retiredFile = `${root}retired-model/model.onnx`
    const retiredBackup = `${root}retired-model.bak-2/model.onnx`
    const importedFile = 'file:///owned-documents/islemind-models-imported/model.onnx'
    const bundledFile = `asset:///islemind-models/${standardId}/model.onnx`
    const files = new Set([installedFile, stagedFile, retiredFile, retiredBackup, importedFile, bundledFile])
    const failure = new Error('Owned directory deletion interrupted')
    mockDeleteAsync.mockImplementationOnce(async () => {
      files.delete(installedFile)
      throw failure
    }).mockImplementation(async (uri: string) => {
      for (const file of files) if (file.startsWith(uri)) files.delete(file)
    })

    await expect(clearLocalEmbeddingModelData()).rejects.toBe(failure)
    expect([...files]).toEqual([stagedFile, retiredFile, retiredBackup, importedFile, bundledFile])
    expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
    expect(f.adapter.removeItem).not.toHaveBeenCalled()

    await clearLocalEmbeddingModelData()
    await clearLocalEmbeddingModelData() // An already-absent directory is also safe to clear.
    expect([...files]).toEqual([importedFile, bundledFile])
    expect(f.records.has(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(false)
    expect(mockDeleteAsync.mock.calls).toEqual(Array.from({ length: 3 }, () => [root, { idempotent: true }]))
    expect(mockRelease.mock.invocationCallOrder[0]).toBeLessThan(mockDeleteAsync.mock.invocationCallOrder[0])
    expect(mockDeleteAsync.mock.invocationCallOrder[1]).toBeLessThan(f.adapter.removeItem.mock.invocationCallOrder[0])
    expect(f.adapter.getItem).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    f.assertUnrelatedData()
  } finally {
    platform.restore()
  }
})

it('clears damaged model state on Web without attempting native file deletion', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const f = owner('{damaged browser local-model index')
    mockDeleteAsync.mockRejectedValue(new Error('Native deleteAsync is unavailable on Web'))

    await clearLocalEmbeddingModelData()

    expect(f.records.has(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(false)
    expect(f.adapter.getItem).not.toHaveBeenCalled()
    expect(mockDeleteAsync).not.toHaveBeenCalled()
    f.assertUnrelatedData()
  } finally {
    platform.restore()
  }
})

it('composes an opaque reviewed reset through the actual adapter while preserving unrelated owned records and artifact ports', async () => {
  const raw = '{"schema":"future-model-state","private":"owned-composition-token"}'
  const f = owner(raw)
  f.records.set('@owned/knowledge', 'retained knowledge')
  f.records.set('@owned/memories', 'retained memories')
  f.records.set('owned-file:///model.onnx', 'retained file marker')
  const unrelated = [...f.records].filter(([key]) => key !== LOCAL_MODEL_STATE_STORAGE_KEY)
  const controller = new AbortController()
  const review = await reviewLocalEmbeddingModelStateRecovery(controller.signal)
  expect(review).not.toBeNull()
  expect(Object.isFrozen(review)).toBe(true)
  expect(JSON.stringify(review)).not.toContain('owned-composition-token')
  expect(f.adapter.removeItem).not.toHaveBeenCalled()
  expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
  await review!.reset()
  await expect(f.fresh().loadState()).resolves.toEqual({ records: {}, failed: {} })
  expect(f.adapter.removeItem).toHaveBeenCalledTimes(1)
  expect(f.adapter.removeItem).toHaveBeenCalledWith(LOCAL_MODEL_STATE_STORAGE_KEY)
  expect([...f.records].filter(([key]) => key !== LOCAL_MODEL_STATE_STORAGE_KEY)).toEqual(unrelated)
  expectNoRecoveryArtifacts(f)
})

it.each([null, '{"records":{},"failed":{}}'])('refuses destructive recovery for supported owned adapter state %s', async raw => {
  const f = owner(raw)
  await expect(reviewLocalEmbeddingModelStateRecovery()).resolves.toBeNull()
  expect(f.adapter.removeItem).not.toHaveBeenCalled()
  expectNoRecoveryArtifacts(f)
})

it('does not interpret an actual adapter read failure as consent to reset the unreadable index', async () => {
  const raw = '{"schema":"retained-invalid-state"}'
  const f = owner(raw)
  f.adapter.getItem.mockRejectedValueOnce(new Error('Owned recovery read failed'))
  await expect(reviewLocalEmbeddingModelStateRecovery()).rejects.toMatchObject({ name: 'LocalModelStatePersistenceError', operation: 'load' })
  expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
  expect(f.adapter.removeItem).not.toHaveBeenCalled()
  expectNoRecoveryArtifacts(f)
})

it('rejects changed bytes at actual adapter reset preflight without removing the replacement or any artifacts', async () => {
  const f = owner('{"schema":"reviewed-invalid-state"}')
  const review = await reviewLocalEmbeddingModelStateRecovery()
  const replacement = '{"schema":"replacement-invalid-state"}'
  f.records.set(LOCAL_MODEL_STATE_STORAGE_KEY, replacement)
  await expect(review!.reset()).rejects.toMatchObject({ name: 'LocalModelStateRecoveryConflictError' })
  expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(replacement)
  expect(f.adapter.removeItem).not.toHaveBeenCalled()
  expectNoRecoveryArtifacts(f)
})

it('rejects observed changed-and-restored owned adapter bytes instead of replaying an obsolete recovery review', async () => {
  const raw = '{"schema":"reviewed-invalid-state"}'
  const f = owner(raw)
  const review = await reviewLocalEmbeddingModelStateRecovery()
  f.records.set(LOCAL_MODEL_STATE_STORAGE_KEY, '{"schema":"observed-change"}')
  await expect(mockRepository.loadState()).rejects.toMatchObject({ name: 'LocalModelStateDataError' })
  f.records.set(LOCAL_MODEL_STATE_STORAGE_KEY, raw)
  await expect(mockRepository.loadState()).rejects.toMatchObject({ name: 'LocalModelStateDataError' })
  await expect(review!.reset()).rejects.toMatchObject({ name: 'LocalModelStateRecoveryConflictError' })
  expect(f.adapter.removeItem).not.toHaveBeenCalled()
  expectNoRecoveryArtifacts(f)
})

it('reads actual possibly committed removal effects after failure without restoring bytes or repeating the reviewed reset', async () => {
  const f = owner('{"schema":"reviewed-invalid-state"}')
  const review = await reviewLocalEmbeddingModelStateRecovery()
  f.adapter.removeItem.mockImplementationOnce(async key => {
    f.records.delete(key)
    throw new Error('Owned removal acknowledgement failed after commit')
  })
  await expect(review!.reset()).rejects.toMatchObject({ name: 'LocalModelStatePersistenceError', operation: 'remove' })
  await expect(f.fresh().loadState()).resolves.toEqual({ records: {}, failed: {} })
  await expect(review!.reset()).rejects.toMatchObject({ name: 'LocalModelStateRecoveryConflictError' })
  expect(f.adapter.removeItem).toHaveBeenCalledTimes(1)
  expectNoRecoveryArtifacts(f)
})

it('retires the original recovery lifetime before a new actual adapter reset read or removal', async () => {
  const f = owner('{"schema":"reviewed-invalid-state"}')
  const controller = new AbortController()
  const reason = new Error('Retired owned recovery lifetime')
  const review = await reviewLocalEmbeddingModelStateRecovery(controller.signal)
  controller.abort(reason)
  await expect(review!.reset({ signal: new AbortController().signal })).rejects.toBe(reason)
  expect(f.adapter.getItem).toHaveBeenCalledTimes(1)
  expect(f.adapter.removeItem).not.toHaveBeenCalled()
  expectNoRecoveryArtifacts(f)
})

it.each(['download', 'delete'] as const)('composes a real adapter read refusal before %s file or resource admission', async kind => {
  const f = owner()
  const original = f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)
  f.adapter.getItem.mockRejectedValueOnce(new Error('Owned adapter cannot read its directory'))
  const operation = kind === 'download' ? downloadLocalEmbeddingModel(standardId) : deleteDownloadedLocalEmbeddingModel(standardId)
  await expect(operation).rejects.toMatchObject({ name: 'LocalModelStatePersistenceError', operation: 'load' })
  expect(mockInstall).not.toHaveBeenCalled()
  expect(mockRelease).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(f.adapter.setItem).not.toHaveBeenCalled()
  expect(f.adapter.removeItem).not.toHaveBeenCalled()
  expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(original)
  f.assertUnrelatedData()
})

it.each(['download', 'delete'] as const)('retains unsupported persisted JSON when %s reaches the actual state repository', async kind => {
  const raw = '{"schema":"future-model-state","records":{},"failed":{}}'
  const f = owner(raw)
  const operation = kind === 'download' ? downloadLocalEmbeddingModel(standardId) : deleteDownloadedLocalEmbeddingModel(standardId)
  await expect(operation).rejects.toMatchObject({ name: 'LocalModelStateDataError' })
  expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
  expect(mockInstall).not.toHaveBeenCalled()
  expect(mockRelease).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(f.adapter.setItem).not.toHaveBeenCalled()
  f.assertUnrelatedData()
})

it('blocks actual catalog status and automatic fallback after a model-directory read failure', async () => {
  const f = owner()
  f.adapter.getItem.mockRejectedValue(new Error('Owned adapter read refusal'))
  await expect(mockPolicy.listModelViews({})).rejects.toMatchObject({ name: 'LocalModelStatePersistenceError', operation: 'load' })
  await expect(mockPolicy.resolveActiveModel({})).rejects.toMatchObject({ name: 'LocalModelStatePersistenceError', operation: 'load' })
  expect(f.verify).not.toHaveBeenCalled()
  expect(f.adapter.setItem).not.toHaveBeenCalled()
  f.assertUnrelatedData()
})

it('keeps the existing independently verified explicit selection path instead of substituting an automatic default', async () => {
  const f = owner()
  f.adapter.getItem.mockRejectedValue(new Error('Owned optional state read refusal'))
  await expect(mockPolicy.resolveActiveModel({
    localEmbeddingModelId: experimentalId, localEmbeddingModelSource: 'downloaded',
  })).resolves.toMatchObject({ model: { id: experimentalId }, source: 'downloaded', reason: 'requested' })
  expect(f.verify).toHaveBeenCalledWith(mockPolicy.requireModel(experimentalId), 'downloaded', undefined)
  expect(f.adapter.getItem).not.toHaveBeenCalled()
  expect(f.adapter.setItem).not.toHaveBeenCalled()
  f.assertUnrelatedData()
})

it('does not project an unusable selected download as enabled when the runtime falls back to the bundled copy', async () => {
  const raw = JSON.stringify({ records: { [standardId]: installed }, failed: {} })
  const f = owner(raw)
  const preference = { localEmbeddingModelId: standardId, localEmbeddingModelSource: 'downloaded' } as const
  f.verify.mockImplementation(async (_model, source) => source === 'bundled')
  await expect(mockPolicy.resolveActiveModel(preference)).resolves.toMatchObject({
    model: { id: standardId }, source: 'bundled', reason: 'bundled-fallback',
  })
  expect(f.verify.mock.calls.map(([, source]) => source)).toEqual(['downloaded', 'bundled'])

  f.verify.mockClear()
  await expect(listLocalEmbeddingModelViews(preference)).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({
      model: expect.objectContaining({ id: standardId }),
      status: 'verify-failed', source: 'none', active: false, downloaded: true, bundled: true,
    }),
  ]))
  expect(f.verify).toHaveBeenCalledTimes(1)
  expect(f.verify).toHaveBeenCalledWith(mockPolicy.requireModel(standardId), 'downloaded', undefined)
  expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
  expectNoRecoveryArtifacts(f)
})

it('does not retry the requested bundled source when verification fails and no alternative exists', async () => {
  const f = owner()
  f.verify.mockResolvedValue(false)
  await expect(mockPolicy.resolveActiveModel({
    localEmbeddingModelId: standardId, localEmbeddingModelSource: 'bundled',
  })).resolves.toBeNull()
  expect(f.verify).toHaveBeenCalledTimes(1)
  expect(f.verify).toHaveBeenCalledWith(mockPolicy.requireModel(standardId), 'bundled', undefined)
  expectNoRecoveryArtifacts(f)
})

it('does not require an installation index entry to display a verified explicit download', async () => {
  const f = owner()
  await expect(listLocalEmbeddingModelViews({
    localEmbeddingModelId: experimentalId, localEmbeddingModelSource: 'downloaded',
  })).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({
      model: expect.objectContaining({ id: experimentalId }),
      status: 'enabled', source: 'downloaded', active: true, downloaded: false,
    }),
  ]))
  expect(f.verify).toHaveBeenCalledTimes(1)
  expectNoRecoveryArtifacts(f)
})

it('does not verify or enable a model when the preference names an ID without an explicit source', async () => {
  const f = owner()
  await expect(listLocalEmbeddingModelViews({ localEmbeddingModelId: standardId })).resolves.toEqual(
    expect.arrayContaining([expect.objectContaining({
      model: expect.objectContaining({ id: standardId }), status: 'bundled', source: 'bundled', active: false,
    })]),
  )
  expect(f.verify).not.toHaveBeenCalled()
  expectNoRecoveryArtifacts(f)
})

it.each(['embeddinggemma-300m', 'bge-small-en-v1.5'])('keeps the incomplete %s catalog entry planned despite a saved selection and index entry', async modelId => {
  const raw = JSON.stringify({ records: { [modelId]: { ...installed, modelId } }, failed: {} })
  const f = owner(raw)
  const preference = { localEmbeddingModelId: modelId, localEmbeddingModelSource: 'downloaded' } as const
  const { verifyConfiguredLocalEmbeddingModel } = jest.requireActual<typeof import('./localModelCatalog')>('./localModelCatalog')

  await expect(verifyConfiguredLocalEmbeddingModel(modelId, 'downloaded')).resolves.toBe(false)
  await expect(listLocalEmbeddingModelViews(preference)).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({
      model: expect.objectContaining({ id: modelId }),
      status: 'planned', source: 'none', active: false, downloaded: true,
    }),
  ]))
  expect(f.verify).not.toHaveBeenCalled()
  await expect(mockPolicy.resolveActiveModel(preference)).resolves.toMatchObject({
    model: { id: standardId }, source: 'bundled', reason: 'bundled-fallback',
  })
  expect(f.verify).toHaveBeenCalledTimes(1)
  expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
  expectNoRecoveryArtifacts(f)
})

it('retires a selected-model status read cancelled during file verification', async () => {
  const f = owner()
  const controller = new AbortController()
  const reason = new Error('Retired during selected-model verification')
  f.verify.mockImplementationOnce(async () => {
    controller.abort(reason)
    return false
  })
  await expect(listLocalEmbeddingModelViews({
    localEmbeddingModelId: standardId, localEmbeddingModelSource: 'downloaded',
  }, controller.signal)).rejects.toBe(reason)
  expect(f.verify).toHaveBeenCalledWith(mockPolicy.requireModel(standardId), 'downloaded', controller.signal)
  expectNoRecoveryArtifacts(f)
})

it('preserves a selected-model file read error instead of projecting a verification failure', async () => {
  const f = owner()
  const readError = new Error('Owned file read failed')
  f.verify.mockRejectedValueOnce(readError)
  await expect(listLocalEmbeddingModelViews({
    localEmbeddingModelId: standardId, localEmbeddingModelSource: 'downloaded',
  })).rejects.toBe(readError)
  expectNoRecoveryArtifacts(f)
})

it('composes successful download, strict JSON save and fresh-repository status without touching unrelated preferences', async () => {
  const f = owner()
  const result = await downloadLocalEmbeddingModel(standardId)
  const saved = JSON.parse(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)!)
  expect(saved.records[standardId]).toEqual(result)
  await expect(f.fresh().loadState()).resolves.toEqual(saved)
  await expect(mockPolicy.listModelViews({
    localEmbeddingModelId: standardId, localEmbeddingModelSource: 'downloaded',
  })).resolves.toEqual(expect.arrayContaining([expect.objectContaining({
    model: expect.objectContaining({ id: standardId }), source: 'downloaded', downloaded: true, active: true,
  })]))
  expect(mockInstall).toHaveBeenCalledTimes(1)
  f.assertUnrelatedData()
})

it('composes a saved model deletion and fresh JSON reload while preserving another installation', async () => {
  const f = owner(JSON.stringify({
    records: {
      [standardId]: installed,
      [experimentalId]: { ...installed, modelId: experimentalId },
    },
    failed: { [standardId]: 'Retained failure', [experimentalId]: 'Unrelated failure' },
  }))
  await deleteDownloadedLocalEmbeddingModel(standardId)
  await expect(f.fresh().loadState()).resolves.toEqual({
    records: { [experimentalId]: { ...installed, modelId: experimentalId } },
    failed: { [experimentalId]: 'Unrelated failure' },
  })
  expect(mockDelete).toHaveBeenCalledTimes(1)
  expect(mockRelease).toHaveBeenCalledTimes(1)
  f.assertUnrelatedData()
})

it('fails a real post-write catalog readback instead of reusing successful save cache as proof', async () => {
  const f = owner()
  await downloadLocalEmbeddingModel(standardId)
  const saved = f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)
  f.adapter.getItem.mockRejectedValueOnce(new Error('Owned post-write readback failure'))
  await expect(mockPolicy.listModelViews({
    localEmbeddingModelId: standardId, localEmbeddingModelSource: 'downloaded',
  })).rejects.toMatchObject({ name: 'LocalModelStatePersistenceError', operation: 'load' })
  expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(saved)
  expect(mockInstall).toHaveBeenCalledTimes(1)
  await expect(mockPolicy.listModelViews({})).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({ model: expect.objectContaining({ id: standardId }), downloaded: true }),
  ]))
  expect(mockInstall).toHaveBeenCalledTimes(1)
  f.assertUnrelatedData()
})

it('retains possible committed JSON after acknowledgement failure without repeating artifact installation', async () => {
  const f = owner()
  f.adapter.setItem.mockImplementationOnce(async (key, value) => {
    f.records.set(key, value)
    throw new Error('Owned adapter acknowledgement failed')
  })
  await expect(downloadLocalEmbeddingModel(standardId)).rejects.toMatchObject({ name: 'LocalModelStatePersistenceError', operation: 'save' })
  await expect(f.fresh().loadState()).resolves.toMatchObject({ records: { [standardId]: installed } })
  expect(mockInstall).toHaveBeenCalledTimes(1)
  f.assertUnrelatedData()
})

it('uses the actual storage adapter abort fence before any model-directory read', async () => {
  const f = owner()
  const controller = new AbortController()
  const reason = new Error('Retired before actual adapter')
  controller.abort(reason)
  await expect(mockRepository.loadState({ signal: controller.signal })).rejects.toBe(reason)
  expect(f.adapter.getItem).not.toHaveBeenCalled()
  f.assertUnrelatedData()
})

describe('literal local-model catalog bootstrap', () => {
  it.each(literalPrototypeModelIds)('projects absent %s metadata through the real adapter, repository, policy and runtime bridge', async modelId => {
    const raw = '{"records":{},"failed":{}}'
    const f = owner(raw, literalCatalog(modelId), [])
    const signal = new AbortController().signal
    await expect(listLocalEmbeddingModelViews({
      localEmbeddingModelId: modelId, localEmbeddingModelSource: 'none',
    }, signal)).resolves.toEqual([
      expect.objectContaining({
        model: expect.objectContaining({ id: modelId }),
        status: 'not-downloaded', source: 'none', downloaded: false, bundled: false, active: false,
      }),
    ])
    await expect(f.fresh().loadState()).resolves.toEqual({ records: {}, failed: {} })
    expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
    expect(f.adapter.removeItem).not.toHaveBeenCalled()
    expect(f.verify).not.toHaveBeenCalled()
    expectNoRecoveryArtifacts(f)
  })

  it('composes literal installation hash metadata and fresh status after clearing only its own stored failure', async () => {
    const modelId = 'constructor'
    const other = { ...installed, modelId: 'unseen-model' }
    const f = owner(JSON.stringify({
      records: { 'unseen-model': other },
      failed: { constructor: 'Owned prior verification failure', 'unseen-model': 'Owned retained failure' },
    }), literalCatalog(modelId), [])
    const hashes = Object.fromEntries([
      ['__proto__', '0'.repeat(64)], ['constructor', '1'.repeat(64)], ['toString', '2'.repeat(64)],
    ])
    mockInstall.mockResolvedValueOnce({ bytes: 100, sha256: hashes })
    const result = await downloadLocalEmbeddingModel(modelId)
    const saved = JSON.parse(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)!)
    expect(Object.hasOwn(saved.records, modelId)).toBe(true)
    expect(Object.hasOwn(saved.records[modelId].sha256, '__proto__')).toBe(true)
    expect(saved.records[modelId]).toEqual(result)
    expect(saved.records['unseen-model']).toEqual(other)
    expect(saved.failed).toEqual({ 'unseen-model': 'Owned retained failure' })
    await expect(f.fresh().loadState()).resolves.toEqual(saved)
    await expect(listLocalEmbeddingModelViews({})).resolves.toEqual([
      expect.objectContaining({ model: expect.objectContaining({ id: modelId }), status: 'downloaded', downloaded: true }),
    ])
    expect(mockInstall).toHaveBeenCalledTimes(1)
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockRelease).not.toHaveBeenCalled()
    expect(f.adapter.setItem).toHaveBeenCalledTimes(1)
    expect(f.adapter.removeItem).not.toHaveBeenCalled()
    f.assertUnrelatedData()
  })

  it('composes literal deletion and truthful absent status without removing another owned installation or failure', async () => {
    const modelId = 'constructor'
    const other = { ...installed, modelId: 'unseen-model' }
    const f = owner(JSON.stringify({
      records: { constructor: { ...installed, modelId }, 'unseen-model': other },
      failed: { constructor: 'Owned prior verification failure', 'unseen-model': 'Owned retained failure' },
    }), literalCatalog(modelId), [])
    await deleteDownloadedLocalEmbeddingModel(modelId)
    await expect(f.fresh().loadState()).resolves.toEqual({
      records: { 'unseen-model': other }, failed: { 'unseen-model': 'Owned retained failure' },
    })
    await expect(listLocalEmbeddingModelViews({})).resolves.toEqual([
      expect.objectContaining({ model: expect.objectContaining({ id: modelId }), status: 'not-downloaded', downloaded: false }),
    ])
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockRelease).toHaveBeenCalledTimes(1)
    expect(mockInstall).not.toHaveBeenCalled()
    expect(f.adapter.setItem).toHaveBeenCalledTimes(1)
    expect(f.adapter.removeItem).not.toHaveBeenCalled()
    f.assertUnrelatedData()
  })

  it('keeps an actual literal failure visible through the runtime bridge without admitting file or metadata effects', async () => {
    const modelId = 'constructor'
    const raw = JSON.stringify({ records: {}, failed: { constructor: 'Owned persisted failure' } })
    const f = owner(raw, literalCatalog(modelId), [])
    await expect(listLocalEmbeddingModelViews({})).resolves.toEqual([
      expect.objectContaining({ model: expect.objectContaining({ id: modelId }), status: 'verify-failed', active: false }),
    ])
    expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
    expect(f.adapter.removeItem).not.toHaveBeenCalled()
    expect(f.verify).not.toHaveBeenCalled()
    expectNoRecoveryArtifacts(f)
  })

  it('refuses actual scalar-hash adapter bytes before the runtime bridge projects any catalog or default', async () => {
    const modelId = 'constructor'
    const raw = JSON.stringify({ records: { constructor: { ...installed, modelId, sha256: '0'.repeat(64) } }, failed: {} })
    const f = owner(raw, literalCatalog(modelId), [])
    await expect(listLocalEmbeddingModelViews({})).rejects.toMatchObject({ name: 'LocalModelStateDataError' })
    expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(raw)
    expect(f.adapter.removeItem).not.toHaveBeenCalled()
    expect(f.verify).not.toHaveBeenCalled()
    expectNoRecoveryArtifacts(f)
  })
})

describe('empty-message failure persistence and catalog status', () => {
  it.each([standardId, 'constructor'])('projects a newly persisted empty-message %s failure through the real adapter and runtime', async modelId => {
    const f = owner(undefined, literalCatalog(modelId), [])
    await mockRepository.markModelFailure(modelId, '')
    const saved = f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)
    const reloaded = await f.fresh().loadState()
    expect(Object.hasOwn(reloaded.failed, modelId)).toBe(true)
    expect(reloaded.failed[modelId]).toBe('')
    await expect(listLocalEmbeddingModelViews({})).resolves.toEqual([
      expect.objectContaining({
        model: expect.objectContaining({ id: modelId }),
        status: 'verify-failed', source: 'none', downloaded: false, active: false,
      }),
    ])
    expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(saved)
    expect(f.adapter.setItem).toHaveBeenCalledTimes(1)
    expect(f.adapter.removeItem).not.toHaveBeenCalled()
    expect(f.verify).not.toHaveBeenCalled()
    expect(mockInstall).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockRelease).not.toHaveBeenCalled()
    f.assertUnrelatedData()
  })

  it.each(['', 'Owned persisted failure'])('clears only its own persisted %j failure on supported installation metadata readback', async message => {
    const modelId = 'constructor'
    const record = { ...installed, modelId }
    const f = owner(JSON.stringify({
      records: { constructor: record },
      failed: { constructor: message, 'unseen-model': '' },
    }), literalCatalog(modelId), [])
    const original = f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)
    await expect(listLocalEmbeddingModelViews({})).resolves.toEqual([
      expect.objectContaining({ status: 'verify-failed', source: 'downloaded', downloaded: true, active: false }),
    ])
    expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(original)
    expect(f.adapter.setItem).not.toHaveBeenCalled()
    await mockRepository.recordInstalledModel(record)
    const saved = f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)
    await expect(f.fresh().loadState()).resolves.toEqual({
      records: { constructor: record }, failed: { 'unseen-model': '' },
    })
    await expect(listLocalEmbeddingModelViews({})).resolves.toEqual([
      expect.objectContaining({ status: 'downloaded', source: 'downloaded', downloaded: true, active: false }),
    ])
    expect(f.records.get(LOCAL_MODEL_STATE_STORAGE_KEY)).toBe(saved)
    expect(f.adapter.setItem).toHaveBeenCalledTimes(1)
    expect(f.adapter.removeItem).not.toHaveBeenCalled()
    expect(f.verify).not.toHaveBeenCalled()
    expect(mockInstall).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockRelease).not.toHaveBeenCalled()
    f.assertUnrelatedData()
  })
})
