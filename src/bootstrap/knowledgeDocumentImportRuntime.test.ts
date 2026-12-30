import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { MAX_IMPORT_TEXT_FILE_BYTES } from '@/platform/native/boundedImportFile'
import { readContentUriBytes } from '@/platform/native/contentUriReader'
import { pickBrowserFile } from '@/platform/native/browserFilePicker'
import { appendRuntimeLog, readStoredRuntimeLogOptions } from '@/platform/native/runtimeLog'
import { ProviderConfigurationConflictError, ProviderContextCapacityError, reportProviderExecutionTarget, type ProviderRuntimeChatRequest } from '@/modules/providers'
import { importKnowledgeFile, importKnowledgePlainText, type KnowledgeDocumentImportOptions } from './knowledgeDocumentImportRuntime'
import { withKnowledgeImportsSuspended } from './knowledgeImportLifecycle'
import { deferred } from './testing/providerAdmissionStoreFixture'
import type { Settings } from '@/types/settingsContracts'
import type { AIProvider } from '@/types/providerContracts'

const mockImport = jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined)
const mockObserveUpgrade = jest.fn()
const mockCreateIndex = jest.fn()
const mockInitialize = jest.fn(async () => [])
let mockSettings = { embeddingMode: 'local', localEmbeddingModelId: 'reviewed-local' } as Settings
jest.mock('react-native', () => ({ Platform: { OS: 'web' } }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
jest.mock('@/platform/native/browserFilePicker', () => ({ pickBrowserFile: jest.fn() }))
jest.mock('@/platform/native/contentUriReader', () => ({ readContentUriBytes: jest.fn() }))
const mockReadBytes = jest.fn<Promise<Uint8Array>, []>()
const encode = (value: string) => new TextEncoder().encode(value)
jest.mock('expo-file-system', () => ({ File: class { size = 0; bytes = mockReadBytes } }))
jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(), getInfoAsync: jest.fn(), deleteAsync: jest.fn(async () => undefined), EncodingType: { UTF8: 'utf8', Base64: 'base64' },
}))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('@/modules/knowledge', () => ({
  createKnowledgeDocumentImporter: jest.fn(() => ({ import: (...args: unknown[]) => mockImport(...args) })),
  ...jest.requireActual('@/modules/knowledge/application/knowledgeDocumentImport'),
  ...jest.requireActual('@/modules/knowledge/application/knowledgeRetrievalUseCase'),
}))
jest.mock('@/bootstrap/providerRuntime', () => ({ generateProviderText: jest.fn() }))
jest.mock('@/bootstrap/knowledgeRepository', () => ({
  createKnowledgeDocumentIndex: (_indexing: unknown, observe?: (task: Promise<void>) => void) => {
    mockCreateIndex(_indexing)
    mockObserveUpgrade(observe)
    return {}
  },
  knowledgeRepository: { listDocuments: () => mockInitialize() },
}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: mockSettings }) } }))
jest.mock('@/platform/native/runtimeLog', () => ({
  readStoredRuntimeLogOptions: jest.fn(async () => ({ enabled: true })),
  appendRuntimeLog: jest.fn(async () => undefined),
}))

const blobDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Blob')
const BrowserFile: typeof File = require('node:buffer').File
beforeAll(() => Object.defineProperty(globalThis, 'Blob', { configurable: true, value: require('node:buffer').Blob }))
afterAll(() => {
  if (blobDescriptor) Object.defineProperty(globalThis, 'Blob', blobDescriptor)
  else Reflect.deleteProperty(globalThis, 'Blob')
})
beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(DocumentPicker.getDocumentAsync).mockReset()
  jest.mocked(FileSystem.deleteAsync).mockReset().mockResolvedValue(undefined)
  jest.mocked(FileSystem.getInfoAsync).mockReset()
  jest.mocked(FileSystem.readAsStringAsync).mockReset()
  mockReadBytes.mockReset()
  jest.mocked(readContentUriBytes).mockReset()
  mockImport.mockReset().mockImplementation(async (input: any) => ({ documentId: 'owned-document', title: input.title, chunkCount: 1 }))
  mockInitialize.mockReset().mockResolvedValue([])
  mockSettings = { embeddingMode: 'local', localEmbeddingModelId: 'reviewed-local' } as Settings
})

it.each([
  { input: 'Plain text', text: 'Plain text', size: 10 },
  { input: '知'.repeat(1024), text: '知'.repeat(1024), size: 3072 },
  { input: '📚🧠', text: '📚🧠', size: 8 },
  { input: ' \n 知识 📚 \t ', text: '知识 📚', size: 11 },
])('records $size UTF-8 bytes for pasted text while preserving its trimmed body', async ({ input, text, size }) => {
  const signal = new AbortController().signal
  await expect(importKnowledgePlainText('  Pasted notes  ', input, undefined, { signal }))
    .resolves.toEqual({ ok: true, message: 'contextImport.pastedTextImported' })
  expect(mockImport).toHaveBeenCalledTimes(1)
  expect(mockImport).toHaveBeenCalledWith({ title: 'Pasted notes', mimeType: 'text/plain', size, text }, { signal: expect.any(AbortSignal) })
})

it.each(['explicit', 'current'] as const)('retains the %s indexing settings before awaited repository admission', async mode => {
  let admit!: () => void
  mockInitialize.mockImplementationOnce(() => new Promise<[]>(resolve => { admit = () => resolve([]) }))
  const reviewed = { ...mockSettings, localEmbeddingModelId: 'operation-local' }
  const options = { signal: new AbortController().signal, ...(mode === 'explicit' ? { settings: reviewed } : {}) }
  const pending = importKnowledgePlainText('Reviewed title', 'Reviewed text', undefined, options)
  mockSettings.embeddingMode = 'provider'; mockSettings.localEmbeddingModelId = 'changed-live'
  reviewed.embeddingMode = 'provider'; reviewed.localEmbeddingModelId = 'changed-caller'
  admit()
  await pending
  expect(mockCreateIndex).toHaveBeenCalledWith(expect.objectContaining({
    embeddingMode: 'local', localEmbeddingModelId: mode === 'explicit' ? 'operation-local' : 'reviewed-local',
  }))
})

it('detaches provider and indexing configuration before the file picker resolves', async () => {
  let select!: (value: unknown) => void
  jest.mocked(DocumentPicker.getDocumentAsync).mockImplementationOnce(() => new Promise(resolve => { select = resolve as never }))
  const provider = { id: 'reviewed', apiKey: 'synthetic-old-key', baseUrl: 'https://old.invalid/v1' } as AIProvider
  const pending = importKnowledgeFile(provider, undefined, { signal: new AbortController().signal })
  provider.baseUrl = 'https://changed.invalid/v1'; provider.apiKey = 'synthetic-new-key'
  mockSettings.localEmbeddingModelId = 'changed-live'
  const file = new Blob(['Reviewed text'], { type: 'text/plain' })
  select({ canceled: false, assets: [{ name: 'qa.txt', uri: 'blob:http://127.0.0.1:8097/owned', mimeType: 'text/plain', file }] })
  await pending
  expect(mockCreateIndex).toHaveBeenCalledWith(expect.objectContaining({
    provider: expect.objectContaining({ apiKey: 'synthetic-old-key', baseUrl: 'https://old.invalid/v1' }),
    localEmbeddingModelId: 'reviewed-local',
  }))
})

it('imports a browser Markdown file with an empty MIME type through the gesture-bound picker', async () => {
  const text = '# Notes\n\nSaved locally.'
  const file = new BrowserFile([text], 'notes.md')
  const document = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { value: {}, configurable: true })
  const createObjectURL = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:http://127.0.0.1:8097/untyped')
  try {
    jest.mocked(pickBrowserFile).mockResolvedValueOnce(file)
    await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal }))
      .resolves.toMatchObject({ ok: true })
    expect(pickBrowserFile).toHaveBeenCalledWith(expect.arrayContaining(['.md']), expect.any(AbortSignal))
    expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
    expect(mockImport).toHaveBeenCalledWith(expect.objectContaining({ title: 'notes.md', text, mimeType: 'application/octet-stream' }), expect.anything())
  } finally {
    createObjectURL.mockRestore()
    if (document) Object.defineProperty(globalThis, 'document', document)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})

function pickNativeText(uri: string, size?: unknown) {
  // Android's DocumentInfo.size is nullable even though the JS type only marks it optional.
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'notes.txt', uri, mimeType: 'text/plain', lastModified: 0, size,
  }] } as DocumentPicker.DocumentPickerResult)
}

it.each([undefined, null, 0])('uses the untrimmed UTF-8 byte count for native text with picker size %j', async size => {
  const uri = 'file:///owned-cache/notes.txt'
  const text = ' 知识 📚\n'
  pickNativeText(uri, size)
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({ exists: false, uri, isDirectory: false })
  mockReadBytes.mockResolvedValueOnce(encode(text))
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal }))
    .resolves.toMatchObject({ ok: true })
  expect(mockImport).toHaveBeenCalledWith(expect.objectContaining({ size: 13, text: text.trim() }), expect.anything())
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('keeps a measured file size including the BOM when the native picker size is null', async () => {
  const uri = 'file:///owned-cache/notes.txt'
  pickNativeText(uri, null)
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({ exists: true, uri, size: 6, isDirectory: false, modificationTime: 0 })
  mockReadBytes.mockResolvedValueOnce(encode('\uFEFF知'))
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal }))
    .resolves.toMatchObject({ ok: true })
  expect(mockImport).toHaveBeenCalledWith(expect.objectContaining({ size: 6, text: '知' }), expect.anything())
})

it.each([-1, 1.25, '0'])('rejects invalid native picker size %j before reading', async size => {
  pickNativeText('file:///owned-cache/notes.txt', size)
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal }))
    .rejects.toThrow('Invalid document picker asset size')
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
})

it('checks newly available metadata on a second native text read admission', async () => {
  const uri = 'file:///owned-cache/notes.txt'
  pickNativeText(uri)
  jest.mocked(FileSystem.getInfoAsync).mockRejectedValueOnce(new Error('Metadata not ready'))
    .mockResolvedValueOnce({ exists: true, uri, size: MAX_IMPORT_TEXT_FILE_BYTES + 1, isDirectory: false, modificationTime: 0 })
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal }))
    .resolves.toEqual({ ok: false, message: 'chat.fileTooLarge20' })
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('does not try the content fallback when native text size is still unknown', async () => {
  const uri = 'content://synthetic-import/document/notes.txt'
  pickNativeText(uri)
  jest.mocked(FileSystem.getInfoAsync).mockRejectedValue(new Error('No size available'))
  mockReadBytes.mockRejectedValueOnce(new Error('Native reader unavailable'))
  jest.mocked(readContentUriBytes).mockResolvedValueOnce(encode('Should not be read').buffer)
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal }))
    .rejects.toThrow('error.importReadFailed')
  expect(readContentUriBytes).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
})

it('allows the content fallback once the native file size becomes available', async () => {
  const uri = 'content://synthetic-import/document/notes.txt'
  const text = '知'.repeat(1024)
  pickNativeText(uri)
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({ exists: false, uri, isDirectory: false })
    .mockResolvedValueOnce({ exists: true, uri, size: 3072, isDirectory: false, modificationTime: 0 })
  mockReadBytes.mockRejectedValueOnce(new Error('Native reader unavailable'))
  jest.mocked(readContentUriBytes).mockResolvedValueOnce(encode(text).buffer)
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal }))
    .resolves.toMatchObject({ ok: true })
  expect(readContentUriBytes).toHaveBeenCalledTimes(1)
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(mockImport).toHaveBeenCalledWith(expect.objectContaining({ size: 3072, text }), expect.anything())
})

it.each(['initial', 'retry'])('ends a native knowledge-file import when the %s metadata lookup is cancelled', async phase => {
  let finishMetadata!: (info: Awaited<ReturnType<typeof FileSystem.getInfoAsync>>) => void
  let enterMetadata!: () => void
  const metadataStarted = new Promise<void>(resolve => { enterMetadata = resolve })
  const metadata = new Promise<Awaited<ReturnType<typeof FileSystem.getInfoAsync>>>(resolve => {
    finishMetadata = resolve
  })
  const uri = 'file:///owned-cache/notes.txt'
  pickNativeText(uri)
  if (phase === 'retry') jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({ exists: false, uri, isDirectory: false })
  jest.mocked(FileSystem.getInfoAsync).mockImplementationOnce(() => {
    enterMetadata()
    return metadata
  })
  const controller = new AbortController()
  const pending = importKnowledgeFile(undefined, undefined, { signal: controller.signal })

  await metadataStarted
  controller.abort()

  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  finishMetadata({ exists: true, uri, size: 2, isDirectory: false, modificationTime: 0 })
  await metadata
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(mockInitialize).toHaveBeenCalledTimes(phase === 'initial' ? 0 : 1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
  expect(mockImport).not.toHaveBeenCalled()
})

it('does not load credentials or read a browser file over the limit', async () => {
  const file = new BrowserFile(['small test payload'], 'oversized.txt', { type: 'text/plain' })
  Object.defineProperty(file, 'size', { value: MAX_IMPORT_TEXT_FILE_BYTES + 1 })
  const read = jest.spyOn(file, 'text')
  const resolveProvider = jest.fn()
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: file.name, uri: 'blob:http://127.0.0.1:8097/oversized', mimeType: file.type, lastModified: file.lastModified, file,
  }] })
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal, resolveProvider }))
    .resolves.toEqual({ ok: false, message: 'chat.fileTooLarge20' })
  expect(read).not.toHaveBeenCalled()
  expect(resolveProvider).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
})

it('retains the originally admitted signal when a plain-text caller replaces its options while admission waits', async () => {
  let admit!: () => void
  mockInitialize.mockImplementationOnce(() => new Promise<[]>(resolve => { admit = () => resolve([]) }))
  const controller = new AbortController(), options = { signal: controller.signal }
  const pending = importKnowledgePlainText('Reviewed title', 'Reviewed text', undefined, options)
  const check = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  options.signal = new AbortController().signal; controller.abort()
  admit()
  await check
  expect(mockImport).not.toHaveBeenCalled()
})

it('holds diagnostic import acknowledgement through the provider-upgrade settlement it owns', async () => {
  let finish!: () => void
  const upgrade = new Promise<void>(resolve => { finish = resolve })
  mockImport.mockImplementationOnce(async () => {
    mockObserveUpgrade.mock.calls[0][0](upgrade)
    return { documentId: 'owned-document', title: 'Reviewed title', chunkCount: 1 }
  })
  let settled = false
  const pending = importKnowledgePlainText('Reviewed title', 'Reviewed text', undefined, {
    signal: new AbortController().signal, waitForProviderUpgrades: true,
  }).then(() => { settled = true })
  for (let step = 0; step < 20; step++) await Promise.resolve()
  expect(mockImport).toHaveBeenCalledTimes(1)
  expect(settled).toBe(false)
  finish()
  await pending
})

it('preserves ordinary background provider-upgrade acknowledgement when diagnostic settlement was not requested', async () => {
  let finish!: () => void
  const upgrade = new Promise<void>(resolve => { finish = resolve })
  mockImport.mockImplementationOnce(async () => {
    mockObserveUpgrade.mock.calls[0][0](upgrade)
    return { documentId: 'owned-document', title: 'Reviewed title', chunkCount: 1 }
  })
  await importKnowledgePlainText('Reviewed title', 'Reviewed text', undefined, { signal: new AbortController().signal })
  finish()
})

it('does not return diagnostic import success if cancelled while its admitted upgrade is settling', async () => {
  let finish!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const upgrade = new Promise<void>(resolve => { finish = resolve })
  mockImport.mockImplementationOnce(async () => {
    mockObserveUpgrade.mock.calls[0][0](upgrade)
    entered()
    return { documentId: 'owned-document', title: 'Reviewed title', chunkCount: 1 }
  })
  const controller = new AbortController()
  let settled = false
  const pending = importKnowledgePlainText('Reviewed title', 'Reviewed text', undefined, {
    signal: controller.signal, waitForProviderUpgrades: true,
  }).then(value => { settled = true; return value }, error => { settled = true; throw error })
  const check = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await started
  controller.abort()
  await Promise.resolve()
  expect(settled).toBe(false)
  finish()
  await check
})

it('passes captured request settings and provider to PDF extraction after a delayed picker', async () => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  let select!: (value: unknown) => void
  jest.mocked(DocumentPicker.getDocumentAsync).mockImplementationOnce(() => new Promise(resolve => { select = resolve as never }))
  jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce('synthetic-base64')
  generateProviderText.mockResolvedValueOnce('Reviewed extracted text')
  const provider = { id: 'reviewed', apiKey: 'synthetic-old-key' } as AIProvider
  const settings: Settings = { ...mockSettings, proxyMode: 'off' }
  const pending = importKnowledgeFile(provider, 'reviewed-model', { signal: new AbortController().signal, settings })
  provider.apiKey = 'synthetic-changed-key'; settings.proxyMode = 'custom-base-url'
  select({ canceled: false, assets: [{ name: 'qa.pdf', uri: 'file:///owned-cache/qa.pdf', mimeType: 'application/pdf', size: 10 }] })
  await pending
  expect(generateProviderText).toHaveBeenCalledWith(expect.objectContaining({
    provider: expect.objectContaining({ apiKey: 'synthetic-old-key' }), settings: expect.objectContaining({ proxyMode: 'off' }),
    model: 'reviewed-model', maxTokens: 12000,
  }))
})

it('declines malformed knowledge file bytes before indexing and accepts a corrected file on retry', async () => {
  const choose = (file: Blob) => jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'notes.txt', uri: 'blob:http://127.0.0.1:8097/notes', mimeType: 'text/plain', size: file.size, file,
  }] } as never)
  const signal = new AbortController().signal
  choose(new Blob(['notes: ', new Uint8Array([0xe4, 0xb8])]))
  await expect(importKnowledgeFile(undefined, undefined, { signal }))
    .resolves.toEqual({ ok: false, message: 'contextImport.invalidUtf8' })
  expect(mockCreateIndex).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()

  const text = 'notes: 中\uFFFD'
  choose(new Blob([text]))
  await expect(importKnowledgeFile(undefined, undefined, { signal })).resolves.toMatchObject({ ok: true })
  expect(mockImport).toHaveBeenCalledWith(expect.objectContaining({ text }), expect.anything())
})

it('imports the selected browser text locally, using actual File bytes rather than native blob-URI reads', async () => {
  const text = '本机知识: synthetic local text.'
  const file = new Blob([text], { type: 'text/plain' })
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'qa.txt', uri: 'blob:http://127.0.0.1:8097/local-fixture', mimeType: 'text/plain', size: 1, file,
  }] } as never)
  const signal = new AbortController().signal
  await expect(importKnowledgeFile(undefined, undefined, { signal })).resolves.toEqual({ ok: true, message: 'contextImport.importedFile' })
  expect(mockImport).toHaveBeenCalledWith({ title: 'qa.txt', mimeType: 'text/plain', size: file.size, text, sourceUri: 'qa.txt' }, { signal: expect.any(AbortSignal) })
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it.each(['browser', 'native'] as const)('does not decode late %s knowledge text after cancellation', async source => {
  let finishRead!: (bytes: ArrayBuffer) => void
  let enteredRead!: () => void
  const reachedRead = new Promise<void>(resolve => { enteredRead = resolve })
  const read = jest.fn(() => new Promise<ArrayBuffer>(resolve => { finishRead = resolve; enteredRead() }))
  const file = new BrowserFile(['Late knowledge text'], 'late-text.txt', { type: 'text/plain', lastModified: 0 })
  Object.defineProperty(file, 'arrayBuffer', { value: read })
  const uri = source === 'browser' ? 'blob:http://127.0.0.1:8097/late-text' : 'file:///owned-cache/late-text.txt'
  if (source === 'native') mockReadBytes.mockImplementationOnce(async () => new Uint8Array(await read()))
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: file.name, uri, mimeType: file.type, size: file.size, lastModified: file.lastModified,
    ...(source === 'browser' ? { file } : {}),
  }] })
  const controller = new AbortController()
  const decode = jest.spyOn(TextDecoder.prototype, 'decode')
  let settled = false
  try {
    const pending = importKnowledgeFile(undefined, undefined, { signal: controller.signal }).finally(() => { settled = true })
    const outcome = pending.then(value => value, error => error)
    expect(await Promise.race([reachedRead.then(() => true), outcome.then(() => false)])).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    controller.abort()
    await Promise.resolve()
    expect(settled).toBe(false)
    finishRead(encode('迟到正文 📚').buffer)

    await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
    expect(decode).not.toHaveBeenCalled()
    expect(mockImport).not.toHaveBeenCalled()
    if (source === 'native') expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
  } finally {
    decode.mockRestore()
  }
})

it.each(['file', 'text'] as const)('keeps the cancelled %s application import pending until its owned target port settles', async kind => {
  const controller = new AbortController()
  let finish!: (value: unknown) => void
  mockImport.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  if (kind === 'file') {
    const file = new Blob(['Owned local text'], { type: 'text/plain' })
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
      name: 'qa.txt', uri: 'blob:http://127.0.0.1:8097/owned-fixture', mimeType: 'text/plain', file,
    }] } as never)
  }
  let settled = false
  const outcome = (kind === 'file' ? importKnowledgeFile(undefined, undefined, { signal: controller.signal })
    : importKnowledgePlainText('qa.txt', 'Owned local text', undefined, { signal: controller.signal }))
    .then(value => { settled = true; return value }, error => { settled = true; throw error })
  const rejection = expect(outcome).rejects.toMatchObject({ name: 'AbortError' })
  for (let step = 0; step < 100 && !mockImport.mock.calls.length; step++) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  expect(mockImport).toHaveBeenCalledTimes(1)
  const { signal } = mockImport.mock.calls[0][1] as { signal: AbortSignal }
  expect(signal.aborted).toBe(false)
  controller.abort()
  expect(signal.aborted).toBe(true)
  for (let step = 0; step < 10; step++) await Promise.resolve()
  expect(settled).toBe(false)
  finish({ documentId: 'owned-document', title: 'qa.txt', chunkCount: 1 })
  await rejection
  expect(settled).toBe(true)
})

it.each(['https://fixture.invalid/qa.txt', 'blob:http://127.0.0.1:8097/unselected'])('still rejects an unselected or remote URI: %s', async uri => {
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{ name: 'qa.txt', uri, size: 1 }] } as never)
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal })).rejects.toThrow('Invalid document picker asset URI')
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it.each(['file', 'text'] as const)('does not hold a cancelled %s import open for failure diagnostics', async kind => {
  const logging = deferred<{ enabled: boolean }>()
  jest.mocked(readStoredRuntimeLogOptions).mockReturnValueOnce(logging.promise)
  mockInitialize.mockRejectedValueOnce(new Error('Catalog unavailable'))
  const uri = 'file:///owned-cache/notes.txt'
  if (kind === 'file') pickNativeText(uri, 10)
  const controller = new AbortController()
  const options = { signal: controller.signal }
  const settled = jest.fn()
  const pending = (kind === 'file'
    ? importKnowledgeFile(undefined, undefined, options)
    : importKnowledgePlainText('Notes', 'Owned text', undefined, options)).catch(settled)
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(readStoredRuntimeLogOptions).toHaveBeenCalledTimes(1)
    expect(settled).not.toHaveBeenCalled()
    controller.abort()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }))
    if (kind === 'file') expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
    expect(mockImport).not.toHaveBeenCalled()
  } finally {
    logging.reject(new Error('Late diagnostic failure'))
    await pending
  }
})

it('does not append an old import error after data reset while log settings were pending', async () => {
  const logging = deferred<{ enabled: boolean }>()
  jest.mocked(readStoredRuntimeLogOptions).mockReturnValueOnce(logging.promise)
  const failure = new Error('Catalog unavailable')
  mockInitialize.mockRejectedValueOnce(failure)
  const options = { signal: new AbortController().signal }
  const pending = importKnowledgePlainText('Notes', 'Owned text', undefined, options).catch((error: unknown) => error)
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(readStoredRuntimeLogOptions).toHaveBeenCalledTimes(1)
    const clear = jest.fn(async () => undefined)
    await withKnowledgeImportsSuspended(clear)
    expect(clear).toHaveBeenCalledTimes(1)
    logging.resolve({ enabled: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(appendRuntimeLog).not.toHaveBeenCalled()
    await expect(pending).resolves.toMatchObject({ name: 'AbortError' })
    mockInitialize.mockRejectedValueOnce(failure)
    await expect(importKnowledgePlainText('New', 'New text', undefined, options)).rejects.toBe(failure)
    expect(appendRuntimeLog).toHaveBeenCalledWith('context.operation', expect.objectContaining({
      phase: 'knowledge_import', title: 'New', detail: 'import_knowledge_plain_text_failed',
    }), { enabled: true })
  } finally {
    logging.resolve({ enabled: false })
    await pending
  }
})

it('waits for a provider upgrade but not failure diagnostics when cancelling a failed text import', async () => {
  const upgrade = deferred<void>(), logging = deferred<{ enabled: boolean }>()
  jest.mocked(readStoredRuntimeLogOptions).mockReturnValueOnce(logging.promise)
  mockImport.mockImplementationOnce(async () => {
    mockObserveUpgrade.mock.calls[0][0](upgrade.promise)
    throw new Error('Status acknowledgement failed')
  })
  const controller = new AbortController(), settled = jest.fn()
  const pending = importKnowledgePlainText('Notes', 'Owned text', undefined, { signal: controller.signal }).catch(settled)
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(readStoredRuntimeLogOptions).toHaveBeenCalledTimes(1)
    controller.abort()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).not.toHaveBeenCalled()
    upgrade.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }))
  } finally {
    upgrade.resolve()
    logging.resolve({ enabled: true })
    await pending
  }
})

it('waits for a tracked provider upgrade after cancelling its canonical import port', async () => {
  let finishPort!: (value: unknown) => void
  let finishUpgrade!: () => void
  const upgrade = new Promise<void>(resolve => { finishUpgrade = resolve })
  mockImport.mockImplementationOnce(() => {
    mockObserveUpgrade.mock.calls[0][0]?.(upgrade)
    return new Promise(resolve => { finishPort = resolve })
  })
  const controller = new AbortController()
  let settled = false
  const outcome = importKnowledgePlainText('Owned title', 'Owned text', undefined, { signal: controller.signal })
    .then(value => { settled = true; return value }, error => { settled = true; throw error })
  const rejection = expect(outcome).rejects.toMatchObject({ name: 'AbortError' })
  for (let step = 0; step < 100 && !mockImport.mock.calls.length; step++) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  expect(mockImport).toHaveBeenCalledTimes(1)
  controller.abort()
  finishPort({ documentId: 'owned-document', title: 'Owned title', chunkCount: 1 })
  for (let step = 0; step < 15; step++) await Promise.resolve()
  expect(settled).toBe(false)
  expect(mockObserveUpgrade.mock.calls[0][0]).toEqual(expect.any(Function))
  finishUpgrade()
  await rejection
})

it('waits for a rejected cancelled target and rejects as cancellation rather than late success', async () => {
  let fail!: (error: Error) => void
  mockImport.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  const controller = new AbortController()
  let settled = false
  const outcome = importKnowledgePlainText('Owned title', 'Owned text', undefined, { signal: controller.signal })
    .then(value => { settled = true; return value }, error => { settled = true; throw error })
  const rejection = expect(outcome).rejects.toMatchObject({ name: 'AbortError' })
  for (let step = 0; step < 100 && !mockImport.mock.calls.length; step++) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  expect(mockImport).toHaveBeenCalledTimes(1)
  controller.abort()
  for (let step = 0; step < 10; step++) await Promise.resolve()
  expect(settled).toBe(false)
  fail(new Error('Target cleanup finished with failure'))
  await rejection
})

it('waits for a late picker result and owned temporary-copy cleanup without dispatching an import after cancellation', async () => {
  let select!: (asset: unknown) => void
  jest.mocked(DocumentPicker.getDocumentAsync).mockImplementationOnce(() => new Promise(resolve => { select = resolve as never }))
  let cleanup!: () => void
  jest.mocked(FileSystem.deleteAsync).mockImplementationOnce(() => new Promise<void>(resolve => { cleanup = resolve }))
  const controller = new AbortController()
  let settled = false
  const outcome = importKnowledgeFile(undefined, undefined, { signal: controller.signal })
    .then(value => { settled = true; return value }, error => { settled = true; throw error })
  const rejection = expect(outcome).rejects.toMatchObject({ name: 'AbortError' })
  controller.abort()
  await Promise.resolve()
  expect(settled).toBe(false)
  select({ canceled: false, assets: [{ name: 'qa.txt', uri: 'file:///owned-cache/qa.txt', mimeType: 'text/plain', size: 10 }] })
  for (let step = 0; step < 10; step++) await Promise.resolve()
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///owned-cache/qa.txt', { idempotent: true })
  expect(settled).toBe(false)
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  cleanup()
  await rejection
})

it.each([false, true])('honors cancellation that begins during temporary-copy cleanup (background upgrade: %s)', async backgroundUpgrade => {
  let enterCleanup!: () => void
  const cleanupStarted = new Promise<void>(resolve => { enterCleanup = resolve })
  let finishCleanup!: () => void
  const cleanup = new Promise<void>(resolve => { finishCleanup = resolve })
  let finishUpgrade!: () => void
  const upgrade = new Promise<void>(resolve => { finishUpgrade = resolve })
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'qa.txt', uri: 'file:///owned-cache/qa.txt', mimeType: 'text/plain', size: 10, lastModified: 0,
  }] })
  mockReadBytes.mockResolvedValueOnce(encode('Owned local text'))
  jest.mocked(FileSystem.deleteAsync).mockImplementationOnce(() => { enterCleanup(); return cleanup })
  mockImport.mockImplementationOnce(async () => {
    if (backgroundUpgrade) mockObserveUpgrade.mock.calls[0][0](upgrade)
    return { documentId: 'owned-document', title: 'qa.txt', chunkCount: 1 }
  })
  const controller = new AbortController()
  let settled = false
  const outcome = importKnowledgeFile(undefined, undefined, { signal: controller.signal })
    .then(result => { settled = true; return { result } }, (error: unknown) => { settled = true; return { error } })

  try {
    expect(await Promise.race([cleanupStarted.then(() => true), outcome.then(() => false)])).toBe(true)
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///owned-cache/qa.txt', { idempotent: true })
    controller.abort()
    expect(settled).toBe(false)
    finishCleanup()
    if (backgroundUpgrade) {
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(settled).toBe(false)
    }
    finishUpgrade()
    await expect(outcome).resolves.toMatchObject({ error: { name: 'AbortError' } })
  } finally {
    finishCleanup()
    finishUpgrade()
    await outcome
  }
})

it.each([false, true])('captures the original cleanup identity before a write that persists but fails to acknowledge (self-test: %s)', async selfTest => {
  const { createKnowledgeDocumentImporter } = jest.requireActual('@/modules/knowledge/application/knowledgeDocumentImporter')
  const factory = jest.requireMock('@/modules/knowledge').createKnowledgeDocumentImporter
  const failure = new Error('Mock write acknowledgement unavailable')
  const prepared = jest.fn(), changed = jest.fn()
  const saveDocument = jest.fn(async ({ id, contentHash, createdAt }) => {
    expect(prepared).toHaveBeenCalledWith({ id, contentHash, createdAt })
    throw failure
  })
  const updateDocumentStatus = jest.fn(async () => undefined)
  factory.mockImplementationOnce((dependencies: object) => createKnowledgeDocumentImporter({
    ...dependencies, repository: { saveDocument, updateDocumentStatus },
  }))
  const options: KnowledgeDocumentImportOptions = { signal: new AbortController().signal, selfTest, onDocumentPrepared: prepared }
  const pending = importKnowledgePlainText('Owned title', 'Owned text', undefined, options)
  options.onDocumentPrepared = changed
  options.selfTest = !selfTest
  await expect(pending).rejects.toBe(failure)
  expect(saveDocument).toHaveBeenCalledTimes(1)
  expect(prepared).toHaveBeenCalledTimes(1)
  expect(prepared.mock.calls[0][0].id).toMatch(selfTest ? /^knowledge-self-test-/ : /^knowledge-document-/)
  expect(changed).not.toHaveBeenCalled()
})

it('does not release cancelled partial-import readback before the actual importer records its recoverable status', async () => {
  const { createKnowledgeDocumentImporter } = jest.requireActual('@/modules/knowledge/application/knowledgeDocumentImporter')
  const documents: any[] = []
  let finishIndex!: () => void
  let finishStatus!: () => void
  const save = jest.fn(async (document: unknown) => { documents.push(document) })
  const update = jest.fn(() => new Promise<void>(resolve => {
    finishStatus = () => { documents[0] = { ...documents[0], status: 'error' }; resolve() }
  }))
  const actual = createKnowledgeDocumentImporter({
    repository: { saveDocument: save, updateDocumentStatus: update },
    index: { synchronize: () => new Promise<void>(resolve => { finishIndex = resolve }) },
    clock: { now: () => 1 }, ids: { next: (prefix: string) => `${prefix}-owned` },
  })
  mockImport.mockImplementationOnce((input, options) => actual.import(input, options))
  const controller = new AbortController()
  let settled = false
  const outcome = importKnowledgePlainText('Owned title', 'Owned text', undefined, { signal: controller.signal })
    .then(value => { settled = true; return value }, error => { settled = true; throw error })
  const rejection = expect(outcome).rejects.toMatchObject({ name: 'AbortError' })
  for (let step = 0; step < 100 && !documents.length; step++) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  expect(documents).toHaveLength(1)
  expect(documents[0].status).toBe('extracting')
  controller.abort()
  finishIndex()
  for (let step = 0; step < 15; step++) await Promise.resolve()
  expect(update).toHaveBeenCalledWith('knowledge-document-owned', 'error', expect.any(String), {
    expectedDocument: documents[0],
    expectedChunks: [expect.objectContaining({ documentId: documents[0].id, content: 'Owned text' })],
  })
  expect(settled).toBe(false)
  finishStatus()
  await rejection
  expect(documents).toHaveLength(1)
  expect(documents[0].status).toBe('error')
})

it.each([false, true])('extracts a browser PDF from its actual binary File bytes without a native blob-URI read (understated size: %s)', async understatedSize => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  generateProviderText.mockReset().mockResolvedValueOnce('Owned extracted PDF body')
  const bytes = Uint8Array.from({ length: 68003 }, (_, index) => index % 256)
  const file = new Blob([understatedSize ? bytes.subarray(0, 1) : bytes], { type: 'application/pdf' })
  if (understatedSize) Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer })
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'owned.pdf', uri: 'blob:http://127.0.0.1:8097/owned-pdf', mimeType: 'application/pdf', size: 1, file,
  }] } as never)
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('Legacy Web read is unavailable'))
  const provider = { id: 'owned', apiKey: 'owned-inert-key' } as AIProvider
  const signal = new AbortController().signal
  await expect(importKnowledgeFile(provider, 'owned-model', { signal })).resolves.toEqual({
    ok: true, message: 'contextImport.pdfImported',
  })
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  const { signal: operationSignal } = mockImport.mock.calls[0][1] as { signal: AbortSignal }
  expect(generateProviderText.mock.calls[0][0].signal).toBe(operationSignal)
  expect(generateProviderText.mock.calls[0][0].attachments[0].size).toBe(bytes.byteLength)
  expect(generateProviderText).toHaveBeenCalledWith(expect.objectContaining({
    model: 'owned-model',
    attachments: [expect.objectContaining({
      name: 'owned.pdf', base64: Buffer.from(bytes).toString('base64'),
    })],
  }))
  expect(mockImport).toHaveBeenCalledWith(expect.objectContaining({
    title: 'owned.pdf', text: 'Owned extracted PDF body', size: bytes.byteLength, sourceUri: 'owned.pdf',
  }), { signal: expect.any(AbortSignal) })
})

function deferPdfRead() {
  const file = new Blob(['Owned pending PDF bytes'], { type: 'application/pdf' })
  let finish!: (value: ArrayBuffer) => void
  let entered!: () => void
  const reading = new Promise<void>(resolve => { entered = resolve })
  const read = jest.fn(() => new Promise<ArrayBuffer>(resolve => { finish = resolve; entered() }))
  Object.defineProperty(file, 'arrayBuffer', { value: read })
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'owned-pending.pdf', uri: 'blob:http://127.0.0.1:8097/owned-pending-pdf', mimeType: 'application/pdf', file,
  }] } as never)
  return { read, reading, finish: () => finish(new Uint8Array([37, 80, 68, 70]).buffer) }
}

const reviewedPdfProvider: AIProvider = {
  id: 'reviewed', name: 'Reviewed connection', enabled: true, type: 'openai-compatible',
  apiKey: 'synthetic-reviewed-key', baseUrl: 'https://reviewed.invalid', models: ['reviewed-model'],
  credentialGroups: [{ id: 'preferred', label: 'Preferred', enabled: true, apiKey: 'synthetic-reviewed-key' }],
}

it('waits for an admitted browser PDF read to settle before completing cancellation and never dispatches afterward', async () => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  generateProviderText.mockReset()
  const { read, reading, finish } = deferPdfRead()
  const resolveProvider = jest.fn(async () => ({ provider: reviewedPdfProvider, model: 'reviewed-model' }))
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('Legacy Web read is unavailable'))
  const controller = new AbortController()
  let settled = false
  const pending = importKnowledgeFile(undefined, undefined, { signal: controller.signal, resolveProvider }).finally(() => { settled = true })
  pending.catch(() => undefined)
  await reading
  expect(read).toHaveBeenCalledTimes(1)
  controller.abort()
  for (let step = 0; step < 5; step++) await Promise.resolve()
  expect(settled).toBe(false)
  finish()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(resolveProvider).toHaveBeenCalledTimes(1)
  expect(generateProviderText).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it.each(['endpoint', 'credential', 'alternate connection', 'model', 'configuration conflict'] as const)(
  'stops before PDF extraction when the %s changes during the read and waits for an explicit new import', async change => {
    const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
    generateProviderText.mockReset().mockResolvedValue('Synthetic extracted text')
    const { reading, finish } = deferPdfRead()
    const rotated = { ...reviewedPdfProvider, credentialGroups: [{ ...reviewedPdfProvider.credentialGroups![0], apiKey: 'synthetic-rotated-key' }] }
    const resolveProvider = jest.fn(async (): Promise<{ provider: AIProvider; model: string }> => ({ provider: reviewedPdfProvider, model: 'reviewed-model' }))
    const pending = importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal, resolveProvider })
    await reading
    if (change === 'configuration conflict') resolveProvider.mockRejectedValueOnce(new ProviderConfigurationConflictError())
    else resolveProvider.mockResolvedValue({
      provider: change === 'endpoint' ? { ...reviewedPdfProvider, baseUrl: 'https://changed.invalid' }
        : change === 'credential' ? rotated : change === 'alternate connection' ? { ...reviewedPdfProvider, id: 'alternate' } : reviewedPdfProvider,
      model: change === 'model' ? 'changed-model' : 'reviewed-model',
    })
    finish()
    await expect(pending).resolves.toEqual({ ok: false, message: 'settingsWorkspace.conflict' })
    expect(generateProviderText).not.toHaveBeenCalled()
    expect(mockImport).not.toHaveBeenCalled()

    selectOwnedPdf()
    const retry = jest.fn(async () => ({ provider: rotated, model: 'explicit-retry-model' }))
    await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal, resolveProvider: retry }))
      .resolves.toMatchObject({ ok: true })
    expect(generateProviderText).toHaveBeenCalledTimes(1)
    expect(generateProviderText).toHaveBeenCalledWith(expect.objectContaining({ provider: rotated, model: 'explicit-retry-model', allowFallback: false }))
    expect(mockImport).toHaveBeenCalledTimes(1)
  },
)

it.each([false, true])('revalidates the selected PDF connection at the wire boundary (late change: %s)', async changed => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  const wire = jest.fn()
  const resolveProvider = jest.fn(async (): Promise<{ provider: AIProvider; model: string }> => ({ provider: reviewedPdfProvider, model: 'reviewed-model' }))
  generateProviderText.mockReset().mockImplementationOnce(async (request: ProviderRuntimeChatRequest) => {
    expect(request.allowFallback).toBe(false)
    if (changed) resolveProvider.mockResolvedValue({ provider: { ...reviewedPdfProvider, enabled: false }, model: 'reviewed-model' })
    else resolveProvider.mockResolvedValue({ provider: { ...reviewedPdfProvider,
      credentialGroups: [{ ...reviewedPdfProvider.credentialGroups![0], lastUsedAt: 42, failureCount: 0 }],
    }, model: 'reviewed-model' })
    await reportProviderExecutionTarget({ providerId: 'reviewed', model: 'reviewed-model', credentialSource: { kind: 'group', groupId: 'preferred' },
      protocolAdapterId: 'openai-compatible-chat', endpointVariant: 'fixture' }, request.signal!, request.onExecutionTarget)
    wire()
    return 'Synthetic extracted text'
  })
  const { reading, finish } = deferPdfRead()
  const pending = importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal, resolveProvider })
  await reading
  finish()
  await expect(pending).resolves.toEqual(changed
    ? { ok: false, message: 'settingsWorkspace.conflict' }
    : { ok: true, message: 'contextImport.pdfImported' })
  expect(resolveProvider).toHaveBeenCalledTimes(3)
  expect(wire).toHaveBeenCalledTimes(changed ? 0 : 1)
  expect(mockImport).toHaveBeenCalledTimes(changed ? 0 : 1)
})

it('bounds the actual browser PDF read result even if an adapter reports a smaller File size', async () => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  generateProviderText.mockReset()
  const file = new Blob(['x'], { type: 'application/pdf' })
  Object.defineProperty(file, 'arrayBuffer', {
    value: jest.fn(async () => new ArrayBuffer(20 * 1024 * 1024 + 1)),
  })
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'owned-oversized.pdf', uri: 'blob:http://127.0.0.1:8097/owned-oversized-pdf',
    mimeType: 'application/pdf', size: 1, file,
  }] } as never)
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('Legacy Web read is unavailable'))
  await expect(importKnowledgeFile({ id: 'owned', apiKey: 'owned-inert-key' } as AIProvider,
    'owned-model', { signal: new AbortController().signal })).resolves.toEqual({
    ok: false, message: 'chat.fileTooLarge20',
  })
  expect(generateProviderText).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it.each([1, undefined])('rejects oversized native PDF bytes with declared size %s, cleans the copy, and permits a retry', async declaredSize => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  generateProviderText.mockReset().mockResolvedValue('Owned extracted PDF body')
  const oversizedUri = 'file:///owned-cache/oversized.pdf'
  const retryUri = 'file:///owned-cache/retry.pdf'
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'oversized.pdf', uri: oversizedUri, mimeType: 'application/pdf', size: declaredSize, lastModified: 0,
  }] }).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'retry.pdf', uri: retryUri, mimeType: 'application/pdf', size: 1, lastModified: 0,
  }] })
  if (declaredSize === undefined) {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({ exists: false, uri: oversizedUri, isDirectory: false })
  }
  jest.mocked(FileSystem.readAsStringAsync)
    .mockResolvedValueOnce(Buffer.alloc(MAX_IMPORT_TEXT_FILE_BYTES + 1).toString('base64'))
    .mockResolvedValueOnce('JVBERg==')
  const provider = { id: 'owned', apiKey: 'owned-inert-key' } as AIProvider
  await expect(importKnowledgeFile(provider, 'owned-model', { signal: new AbortController().signal })).resolves.toEqual({
    ok: false, message: 'chat.fileTooLarge20',
  })
  expect(generateProviderText).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(oversizedUri, { idempotent: true })

  await expect(importKnowledgeFile(provider, 'owned-model', { signal: new AbortController().signal })).resolves.toEqual({
    ok: true, message: 'contextImport.pdfImported',
  })
  expect(generateProviderText).toHaveBeenCalledTimes(1)
  expect(generateProviderText).toHaveBeenCalledWith(expect.objectContaining({
    attachments: [expect.objectContaining({ name: 'retry.pdf', size: 4, base64: 'JVBERg==' })],
  }))
  expect(mockImport).toHaveBeenCalledTimes(1)
  expect(mockImport).toHaveBeenCalledWith(expect.objectContaining({ title: 'retry.pdf', size: 4 }), { signal: expect.any(AbortSignal) })
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(2)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(retryUri, { idempotent: true })
})

it('imports a native PDF at the byte limit using its actual payload size', async () => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  generateProviderText.mockReset().mockResolvedValueOnce('Owned extracted PDF body')
  const uri = 'file:///owned-cache/at-limit.pdf'
  const base64 = Buffer.alloc(MAX_IMPORT_TEXT_FILE_BYTES).toString('base64')
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'at-limit.pdf', uri, mimeType: 'application/pdf', size: 1, lastModified: 0,
  }] })
  jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce(base64)
  await expect(importKnowledgeFile({ id: 'owned', apiKey: 'owned-inert-key' } as AIProvider,
    'owned-model', { signal: new AbortController().signal })).resolves.toEqual({
    ok: true, message: 'contextImport.pdfImported',
  })
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(uri, { encoding: FileSystem.EncodingType.Base64 })
  expect(generateProviderText.mock.calls[0][0].attachments[0].size).toBe(MAX_IMPORT_TEXT_FILE_BYTES)
  expect(generateProviderText.mock.calls[0][0].attachments[0].base64).toBe(base64)
  expect((mockImport.mock.calls[0][0] as { size: number }).size).toBe(MAX_IMPORT_TEXT_FILE_BYTES)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('continues to refuse an uncredentialed browser PDF before reading bytes or acquiring provider effects', async () => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  generateProviderText.mockReset()
  const file = new Blob(['Owned uncredentialed PDF bytes'], { type: 'application/pdf' })
  const read = jest.fn(async () => new ArrayBuffer(0))
  Object.defineProperty(file, 'arrayBuffer', { value: read })
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'owned-no-key.pdf', uri: 'blob:http://127.0.0.1:8097/owned-no-key-pdf', mimeType: 'application/pdf', file,
  }] } as never)
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal }))
    .resolves.toEqual({ ok: false, message: 'contextImport.pdfNeedsKey' })
  expect(read).not.toHaveBeenCalled()
  expect(generateProviderText).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

function selectOwnedPdf() {
  const file = new Blob([new Uint8Array([37, 80, 68, 70, 0, 255])], { type: 'application/pdf' })
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{
    name: 'owned-capacity.pdf', uri: 'blob:http://127.0.0.1:8097/owned-capacity',
    mimeType: 'application/pdf', file,
  }] } as never)
}

it('explains unmeasured PDF extraction refusal without indexing and permits an explicit later import', async () => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  generateProviderText.mockReset().mockRejectedValueOnce(new ProviderContextCapacityError('media_estimate_unavailable'))
  const provider = { id: 'owned', apiKey: 'owned-inert-key' } as AIProvider
  const options = { signal: new AbortController().signal }
  selectOwnedPdf()
  await expect(importKnowledgeFile(provider, 'owned-model', options)).resolves.toEqual({
    ok: false, message: 'contextImport.pdfCapacityUnavailable', reason: 'pdf_capacity_unavailable',
  })
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(generateProviderText).toHaveBeenCalledTimes(1)
  generateProviderText.mockResolvedValueOnce('Owned extract from a subsequently admitted request')
  selectOwnedPdf()
  await expect(importKnowledgeFile(provider, 'owned-model', options)).resolves.toEqual({
    ok: true, message: 'contextImport.pdfImported',
  })
  expect(mockImport).toHaveBeenCalledTimes(1)
  expect(generateProviderText).toHaveBeenCalledTimes(2)
})

it.each(['context_capacity', 'invalid_capacity', 'request_too_large', 'untyped_media_error'] as const)(
  'does not misclassify %s extraction failure as the unmeasured-PDF refusal', async code => {
    const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
    const error = code === 'untyped_media_error'
      ? new Error('media_estimate_unavailable')
      : new ProviderContextCapacityError(code)
    generateProviderText.mockReset().mockRejectedValueOnce(error)
    selectOwnedPdf()
    await expect(importKnowledgeFile({ id: 'owned', apiKey: 'owned-inert-key' } as AIProvider,
      'owned-model', { signal: new AbortController().signal })).rejects.toBe(error)
    expect(mockImport).not.toHaveBeenCalled()
  },
)

it('does not report a later indexing failure as a PDF refusal or claim nothing was written', async () => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  const error = new ProviderContextCapacityError('media_estimate_unavailable')
  generateProviderText.mockReset().mockResolvedValueOnce('Owned extracted body')
  mockImport.mockRejectedValueOnce(error)
  selectOwnedPdf()
  await expect(importKnowledgeFile({ id: 'owned', apiKey: 'owned-inert-key' } as AIProvider,
    'owned-model', { signal: new AbortController().signal })).rejects.toBe(error)
  expect(mockImport).toHaveBeenCalledTimes(1)
})

it('settles a cancelled PDF extraction as cancellation rather than late local-refusal feedback', async () => {
  const { generateProviderText } = jest.requireMock('@/bootstrap/providerRuntime')
  let reject!: (error: Error) => void
  generateProviderText.mockReset().mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise }))
  selectOwnedPdf()
  const controller = new AbortController()
  const pending = importKnowledgeFile({ id: 'owned', apiKey: 'owned-inert-key' } as AIProvider,
    'owned-model', { signal: controller.signal })
  pending.catch(() => undefined)
  for (let step = 0; step < 20; step++) await Promise.resolve()
  expect(generateProviderText).toHaveBeenCalledTimes(1)
  controller.abort()
  reject(new ProviderContextCapacityError('media_estimate_unavailable'))
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockImport).not.toHaveBeenCalled()
})

it('identifies picker cancellation without initializing, importing, or reading a file', async () => {
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: true, assets: null })
  const controller = new AbortController()
  await expect(importKnowledgeFile(undefined, undefined, { signal: controller.signal })).resolves.toEqual({
    ok: false, message: 'contextImport.noFileSelected', reason: 'picker_cancelled',
  })
  expect(controller.signal.aborted).toBe(false)
  expect(mockInitialize).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockCreateIndex).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it('keeps an empty successful picker result distinct from user cancellation', async () => {
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [] })
  await expect(importKnowledgeFile(undefined, undefined, { signal: new AbortController().signal })).resolves.toEqual({
    ok: false, message: 'contextImport.noFileSelected',
  })
  expect(mockInitialize).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
})

it('preserves an operation abort when its pending picker later reports cancellation', async () => {
  let select!: (value: unknown) => void
  jest.mocked(DocumentPicker.getDocumentAsync).mockImplementationOnce(() => new Promise(resolve => { select = resolve as never }))
  const controller = new AbortController()
  const pending = importKnowledgeFile(undefined, undefined, { signal: controller.signal })
  const check = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  controller.abort()
  select({ canceled: true, assets: null })
  await check
  expect(mockInitialize).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
})
