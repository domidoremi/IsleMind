import AsyncStorage from '@react-native-async-storage/async-storage'
import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import * as SecureStore from 'expo-secure-store'
import { View } from 'react-native'
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { ContextPanel } from '@/components/settings/ContextPanel'
import { SettingsEditBoundary } from '@/components/settings/SettingsEditBoundary'
import { IsleDialogProvider } from '@/components/ui/isle'
import { IsleThemeProvider } from '@/components/ui/isle/IsleThemeProvider'
import {
  buildExactKnowledgeScope,
  buildKnowledgeScope,
  createSqliteKnowledgeRepository,
  KnowledgeRepositoryConflictError,
  type KnowledgeMemoryRecord,
  type KnowledgeMemoryWrite,
} from '@/modules/knowledge'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { useSettingsStore } from '@/store/settingsStore'
import type { AIProvider } from '@/types/providerContracts'
import type { Conversation } from '@/types/chatContracts'
import { CANONICAL_THEME_IDS } from '@/types/settingsContracts'
import { MAX_IMPORT_TEXT_FILE_BYTES } from '@/platform/native/boundedImportFile'
import { APPLICATION_DATA_STORAGE_KEYS } from './applicationDataRecords'
import { importKnowledgePlainText } from './knowledgeDocumentImportRuntime'
import {
  knowledgeAgenticIndex,
  knowledgeColbertIndex,
  knowledgeHybridIndex,
  knowledgeRepository,
  rebuildKnowledgeEmbeddings,
  synchronizeKnowledgeChunkIndexes,
} from './knowledgeRepository'
import { loadRagDebugSnapshot, loadRagEmbeddingJobSummary } from './knowledgeRagEvaluation'
import { loadCapabilityReferenceCatalog } from './settingsReferenceCatalog'
import { retrieveConversationFlareContext, retrieveConversationKnowledgeContext } from './knowledgeContextRuntime'
import { searchKnowledgeWithFallback } from './knowledgeRetrievalRuntime'
import { createManualMemoryDraft, saveManualMemory } from './manualMemory'

let mockDatabase: SqliteDatabase
const mockNavigationDispatch = jest.fn()
const mockPreventRemove = jest.fn()
const mockDeniedEffect = jest.fn((..._args: unknown[]) => {
  throw new Error('Supplier, native execution and model downloads are forbidden in this fixture')
})
const mockLocalEmbeddingResolution = jest.fn(async () => undefined)
function mockTranslate(key: string, values?: Record<string, unknown>) {
  if (key === 'contextPanel.memoryReplacementPreview') return `${values?.current} -> ${values?.next}`
  const suffix = values?.title ?? values?.name ?? values?.count
  return suffix === undefined ? key : `${key}:${suffix}`
}
jest.mock('@/platform/storage/expoSqliteDatabase', () => ({
  ...jest.requireActual('@/platform/storage/expoSqliteDatabase'),
  createExpoSqliteDatabaseProvider: () => ({ get: async () => mockDatabase }),
}))
jest.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: mockNavigationDispatch }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({
  usePreventRemove: (...args: unknown[]) => mockPreventRemove(...args),
}))
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockTranslate, i18n: { language: 'en' } }),
}))
jest.mock('@/i18n/service', () => ({
  ...jest.requireActual('@/i18n/service'), st: (key: string, values?: Record<string, unknown>) => mockTranslate(key, values),
}))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true, default: () => ({ width: 360, height: 640, fontScale: 1.6, scale: 1 }),
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('moti', () => ({
  MotiView: require('react-native').View, AnimatePresence: require('react').Fragment,
}))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
const mockReadBytes = jest.fn<Promise<Uint8Array>, [string]>()
jest.mock('expo-file-system', () => ({
  File: class {
    size = 0
    readonly uri: string
    constructor(uri: string) { this.uri = uri }
    bytes() { return mockReadBytes(this.uri) }
  },
}))
jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///owned-knowledge-cache/', documentDirectory: 'file:///owned-knowledge-documents/',
  EncodingType: { UTF8: 'utf8', Base64: 'base64' }, getInfoAsync: jest.fn(),
  readAsStringAsync: jest.fn(), writeAsStringAsync: jest.fn(), deleteAsync: jest.fn(),
}))
jest.mock('./providerRuntime', () => ({
  generateProviderText: (...args: unknown[]) => mockDeniedEffect(...args),
  embedProviderText: (...args: unknown[]) => mockDeniedEffect(...args),
}))
jest.mock('./knowledgeEmbeddingProvider', () => ({
  createOnnxEmbeddingProvider: (..._args: unknown[]) => mockLocalEmbeddingResolution(),
}))
jest.mock('./localModelRuntime', () => ({
  listLocalEmbeddingModelViews: jest.fn(async () => []),
  downloadLocalEmbeddingModel: (...args: unknown[]) => mockDeniedEffect(...args),
  deleteDownloadedLocalEmbeddingModel: (...args: unknown[]) => mockDeniedEffect(...args),
}))
jest.mock('./providerModelAvailabilityRuntime', () => ({
  providerModelAvailabilityRuntime: { invalidateAll: jest.fn(async () => undefined) },
}))
jest.mock('./conversationToolCatalog', () => ({
  listConversationToolManifests: jest.fn(async () => []),
}))
jest.mock('./conversationSkills', () => ({ listSkills: jest.fn(async () => []) }))
jest.mock('./agentDefinitionRepository', () => ({
  agentDefinitionRepository: { list: jest.fn(async () => []) },
}))
jest.mock('@/services/contextSelfTest', () => ({
  runContextSelfTest: (...args: unknown[]) => mockDeniedEffect(...args),
}))
jest.mock('@/services/runtimeHealthLog', () => ({
  logContextOperation: jest.fn(async () => undefined),
  logStorageOperationFailure: jest.fn(async () => undefined),
}))
jest.mock('@/platform/native/runtimeLog', () => ({
  readStoredRuntimeLogOptions: async () => ({ enabled: false }),
  appendRuntimeLog: jest.fn(async () => undefined),
}))

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

// One fixture-owned database preserves singleton migration caches; every SQL entry shares its queue.
function hostDatabase() {
  const { DatabaseSync } = require('node:sqlite')
  const native = new DatabaseSync(':memory:')
  const events: { sql: string; parameters: readonly SqliteValue[] }[] = []
  const hooks: {
    beforeSql?: (sql: string, parameters: readonly SqliteValue[]) => Promise<void>
    afterSql?: (sql: string, parameters: readonly SqliteValue[]) => Promise<void>
  } = {}
  async function sql<Value>(source: string, parameters: readonly SqliteValue[], work: () => Value) {
    await hooks.beforeSql?.(source, parameters)
    events.push({ sql: source, parameters: [...parameters] })
    const result = work()
    await hooks.afterSql?.(source, parameters)
    return result
  }
  const executor: SqliteExecutor = {
    exec: source => sql(source, [], () => { native.exec(source) }),
    run: (source, parameters = []) => sql(source, parameters, () => {
      const result = native.prepare(source).run(...parameters)
      return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }
    }),
    getFirst: <Row extends object>(source: string, parameters: readonly SqliteValue[] = []) =>
      sql(source, parameters, () => (native.prepare(source).get(...parameters) ?? null) as Row | null),
    getAll: <Row extends object>(source: string, parameters: readonly SqliteValue[] = []) =>
      sql(source, parameters, () => native.prepare(source).all(...parameters) as Row[]),
  }
  let tail = Promise.resolve()
  let pending = 0
  function enqueue<Value>(work: () => Promise<Value>) {
    pending += 1
    const result = tail.then(work, work)
    tail = result.then(() => { pending -= 1 }, () => { pending -= 1 })
    return result
  }
  const database: SqliteDatabase = {
    exec: source => enqueue(() => executor.exec(source)),
    run: (source, parameters) => enqueue(() => executor.run(source, parameters)),
    getFirst: (source, parameters) => enqueue(() => executor.getFirst(source, parameters)),
    getAll: (source, parameters) => enqueue(() => executor.getAll(source, parameters)),
    transaction: work => enqueue(async () => {
      native.exec('BEGIN IMMEDIATE'); events.push({ sql: 'BEGIN IMMEDIATE', parameters: [] })
      try {
        const value = await work(executor)
        native.exec('COMMIT'); events.push({ sql: 'COMMIT', parameters: [] })
        return value
      } catch (error) {
        native.exec('ROLLBACK'); events.push({ sql: 'ROLLBACK', parameters: [] })
        throw error
      }
    }),
  }
  async function idle() {
    for (;;) {
      const observed = tail
      await observed
      if (observed === tail && pending === 0) return
    }
  }
  return { native, database, provider: { get: async () => database }, events, hooks, idle, pending: () => pending }
}

const initial = useSettingsStore.getState()
const records = new Map<string, string>()
const provider: AIProvider = {
  id: 'saved-provider', name: 'Saved provider', type: 'openai-compatible', enabled: false,
  apiKey: '', baseUrl: 'https://knowledge-fixture.invalid/v1', models: [],
  modelAliases: [{ alias: 'saved-alias', model: 'group-model' }],
  credentialGroups: [{
    id: 'saved-group', label: 'Saved group', apiKey: '', enabled: true,
    lastModelSyncStatus: 'ok', availableModels: ['group-model'],
  }],
}
let host: ReturnType<typeof hostDatabase>
let originalSettings: string
let originalProviders: string
let originalRecords: [string, string][]
const screens: Awaited<ReturnType<typeof render>>[] = []
const encoder = Object.getOwnPropertyDescriptor(globalThis, 'TextEncoder')
beforeAll(async () => {
  if (!encoder) Object.defineProperty(globalThis, 'TextEncoder', {
    configurable: true, value: require('node:util').TextEncoder,
  })
  host = hostDatabase()
  mockDatabase = host.database
  await knowledgeRepository.listMemories()
  await knowledgeRepository.listDocuments()
  await knowledgeColbertIndex.synchronize([])
  await loadRagEmbeddingJobSummary()
  await loadRagDebugSnapshot()
  await host.idle()
})
afterAll(async () => {
  await host.idle()
  host.native.close()
  if (!encoder) Reflect.deleteProperty(globalThis, 'TextEncoder')
})
beforeEach(async () => {
  await host.idle()
  host.hooks.beforeSql = undefined; host.hooks.afterSql = undefined
  // Reset only this in-memory fixture, never installed application data or migration markers.
  const tables: { name: string }[] = host.native.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).all()
  // The shared migration cache will not recreate singleton revision rows between tests.
  const indexStates = ['knowledge_hybrid_cache_state', 'knowledge_colbert_index_state', 'knowledge_agentic_index_state']
  const roots = tables.filter(({ name }) =>
    !name.startsWith('platform_') && !indexStates.includes(name) && !/_(?:data|idx|content|docsize|config)$/.test(name))
  for (const { name } of roots) await host.database.exec(`DELETE FROM "${name.replaceAll('"', '""')}"`)
  host.events.length = 0
  jest.clearAllMocks()
  mockLocalEmbeddingResolution.mockResolvedValue(undefined)
  records.clear()
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => records.get(key) ?? null)
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => { records.set(key, value) })
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async key => { records.delete(key) })
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(null)
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({ canceled: true, assets: null })
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({ exists: false, isDirectory: false, uri: '' })
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValue(new Error('Unselected native reads are forbidden'))
  mockReadBytes.mockReset().mockRejectedValue(new Error('Unselected native reads are forbidden'))
  jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined)
  useSettingsStore.setState(initial, true)
  useSettingsStore.setState({
    providers: [provider], settings: {
      ...initial.settings, language: 'en', themeId: 'minimal', theme: 'light',
      hapticsEnabled: false, skillsEnabled: false, mcpEnabled: false,
      memoryEnabled: false, knowledgeEnabled: false, webSearchEnabled: false, searchProvider: 'off',
      embeddingMode: 'local', localEmbeddingModelSource: 'none',
      defaultProvider: provider.id,
      lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: provider.id, model: 'saved-alias' },
    },
  })
  originalSettings = JSON.stringify(useSettingsStore.getState().settings)
  originalProviders = JSON.stringify(useSettingsStore.getState().providers)
  records.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, originalSettings)
  records.set(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS, originalProviders)
  originalRecords = [...records]
})
afterEach(async () => {
  for (const screen of screens.splice(0)) await screen.unmount()
  await host.idle()
  try {
    expect(host.pending()).toBe(0)
    expect(mockDeniedEffect).not.toHaveBeenCalled()
    expect(JSON.stringify(useSettingsStore.getState().settings)).toBe(originalSettings)
    expect(JSON.stringify(useSettingsStore.getState().providers)).toBe(originalProviders)
    expect([...records]).toEqual(originalRecords)
    expect(AsyncStorage.setItem).not.toHaveBeenCalled()
    expect(AsyncStorage.removeItem).not.toHaveBeenCalled()
    expect(AsyncStorage.clear).not.toHaveBeenCalled()
    expect(AsyncStorage.multiSet).not.toHaveBeenCalled()
    expect(AsyncStorage.multiRemove).not.toHaveBeenCalled()
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled()
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  } finally {
    host.hooks.beforeSql = undefined; host.hooks.afterSql = undefined
    useSettingsStore.setState(initial, true)
  }
})

async function managementScreen(section: 'memory' | 'knowledge' = 'memory', focus?: 'import' | 'review', onOpenKnowledge?: (id: string) => void) {
  const screen = await render(<IsleThemeProvider><IsleDialogProvider><SettingsEditBoundary>
    <View testID="fixture-knowledge-page"><ContextPanel providers={[provider]} section={section} focus={focus} onOpenKnowledge={onOpenKnowledge} /></View>
  </SettingsEditBoundary></IsleDialogProvider></IsleThemeProvider>)
  screens.push(screen)
  if (section === 'knowledge') {
    const add = screen.queryByLabelText('contextExperience.addKnowledge')
    if (add && !add.props.accessibilityState.expanded) await fireEvent.press(add)
    const tools = screen.queryByRole('button', { name: /^contextPanel\.knowledgeTools\./ })
    if (tools && !tools.props.accessibilityState.expanded) await fireEvent.press(tools)
  }
  return screen
}
type ManagementScreen = Awaited<ReturnType<typeof managementScreen>>
// The inline error and transient toast share copy; assert the persistent page result.
const page = (screen: ManagementScreen) => within(screen.getByTestId('fixture-knowledge-page'))
const dialogPanel = (screen: ManagementScreen) =>
  within(screen.getByTestId(/^(?:dialog-experience-|animal-island-dialog-panel$)/))
const freshRepository = () => createSqliteKnowledgeRepository(host.provider)
const memory = (id: string, overrides: Partial<KnowledgeMemoryWrite> = {}): KnowledgeMemoryWrite => ({
  id, content: `Reviewed memory ${id}`, status: 'pending', sourceKind: 'manual',
  createdAt: 100, updatedAt: 100, ...overrides,
})
async function seed() {
  const pending = await knowledgeRepository.saveMemory(memory('pending-main'))
  const active = await knowledgeRepository.saveMemory(memory('active-retained', { status: 'active' }))
  const disabled = await knowledgeRepository.saveMemory(memory('disabled-retained', { status: 'disabled' }))
  const imported = await importKnowledgePlainText(
    'Saved research notes', '# Research notes\nIsleMind keeps reviewed local evidence. Research remains paused.',
    undefined, { signal: new AbortController().signal, settings: useSettingsStore.getState().settings },
  )
  expect(imported.ok).toBe(true)
  const document = (await knowledgeRepository.listDocuments())[0]
  return { pending, active, disabled, document }
}
async function ready(screen: ManagementScreen, text: string) {
  await waitFor(() => expect(screen.queryByText(text) ?? screen.getByText(`- ${text}`)).toBeTruthy())
  expect(screen.queryByText('settingsSubsystem.loadFailed')).toBeNull()
}
async function pasteDraft(screen: ManagementScreen, title = 'New reviewed notes', text = 'New local knowledge without any supplier call.') {
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.pasteTextKnowledge' }))
  await fireEvent.changeText(screen.getByLabelText('contextPanel.knowledgeTitle'), title)
  await fireEvent.changeText(screen.getByLabelText('contextPanel.body'), text)
}
function itemRow(screen: ManagementScreen, text: string) {
  let node = screen.getByText(text).parent
  while (node && !within(node).queryByLabelText('capabilityExperience.moreActions')) node = node.parent
  if (!node) throw new Error(`Missing asset row: ${text}`)
  return within(node)
}
const persistedMemory = async (id: string): Promise<KnowledgeMemoryRecord | undefined> =>
  (await freshRepository().listMemories()).find(item => item.id === id)
async function removal(_screen: ManagementScreen, action: object) {
  const [blocked, callback] = mockPreventRemove.mock.calls[mockPreventRemove.mock.calls.length - 1]
  expect(blocked).toBe(true)
  await act(async () => { callback({ data: { action } }) })
}
function selectedFile(text: string, name = 'Reviewed notes.md', mimeType = 'text/markdown', size = text.length) {
  const uri = 'file:///owned-knowledge-cache/selected-notes'
  const asset: DocumentPicker.DocumentPickerAsset = { uri, name, mimeType, size, lastModified: 1 }
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({ canceled: false, assets: [asset] })
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({ exists: true, uri, isDirectory: false, size, modificationTime: 1 })
  mockReadBytes.mockImplementation(async selected => {
    if (selected !== uri) throw new Error('Unowned native read')
    return new TextEncoder().encode(text)
  })
  return uri
}
const writes = (fragment: string) => host.events.filter(event => event.sql.includes(fragment))
const isKnowledgeCatalogRead = (source: string) => source.endsWith('FROM knowledge_documents ORDER BY updatedAt DESC')
async function reviewQueue(screen: ManagementScreen) {
  await fireEvent.press(screen.getByTestId('memory-review-disclosure'))
  await waitFor(() => expect(screen.getByTestId('memory-review-summary')).toBeTruthy())
}
async function settledTurn() {
  await act(async () => { for (let index = 0; index < 16; index += 1) await Promise.resolve() })
}
async function importText(screen: ManagementScreen) {
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importPastedText' }))
}
async function deleteDialog(screen: ManagementScreen, name: string) {
  const row = itemRow(screen, name)
  if (!row.queryByLabelText('common.delete')) await fireEvent.press(row.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(itemRow(screen, name).getByLabelText('common.delete'))
  await waitFor(() => expect(screen.getByText('contextPanel.deleteItemTitle')).toBeTruthy())
}
async function confirmDelete(screen: ManagementScreen) {
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.delete' }))
}
async function clearDialog(screen: ManagementScreen, title: string) {
  await fireEvent.press(screen.getByLabelText(`contextPanel.clearTitle:${title}`))
  await waitFor(() => expect(screen.getByText('contextPanel.clearConfirm')).toBeTruthy())
}
function indexedChunks(documentId: string) {
  return host.native.prepare(
    'SELECT e.chunkId,e.source,e.status FROM chunk_embeddings e JOIN knowledge_chunks c ON e.chunkId = c.id WHERE c.documentId = ? ORDER BY e.chunkId',
  ).all(documentId)
}
async function seedPendingQueue({ competingFacts = false } = {}) {
  const fact = (value: string) => competingFacts ? { subject: 'User', key: 'color', value } : {}
  const imported = await knowledgeRepository.saveMemory(memory('imported-pending', { sourceKind: 'imported', confidence: 0.45, ...fact('Blue') }))
  const modeled = await knowledgeRepository.saveMemory(memory('model-pending', { sourceKind: 'model', confidence: 0.9, ...fact('Amber') }))
  const active = await knowledgeRepository.saveMemory(memory('queue-active', { status: 'active' }))
  return { imported, modeled, active }
}

it('loads nonempty real memory and knowledge catalogs, SQL diagnostics and paused defaults without native or provider execution', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  for (const item of [saved.active, saved.disabled]) expect(screen.getByText(item.content)).toBeTruthy()
  expect(screen.getByTestId('memory-lifecycle-summary')).toBeTruthy()
  expect(screen.getByText('settingsSubsystem.paused')).toBeTruthy()
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  expect(await loadRagEmbeddingJobSummary()).toMatchObject({ total: 0, running: 0, error: 0 })
  const debug = await loadRagDebugSnapshot()
  expect(debug.indexingJobs.length).toBeGreaterThan(0)
  expect(debug.indexingJobs.every(job => job.status === 'done')).toBe(true)
  expect(writes('FROM embedding_jobs').length).toBeGreaterThan(0)
  expect(writes('FROM indexing_jobs').length).toBeGreaterThan(0)
})

it('fills supplemental FLARE evidence from real SQLite after excluding the original citations', async () => {
  const { document } = await seed()
  const [template] = await knowledgeRepository.listChunks(document.id)
  const chunks = Array.from({ length: 8 }, (_, index) => ({
    ...template, id: `flare-chunk-${index}`, ordinal: index, chunkIndex: index,
    content: `Quartzmarker local research observation ${index}.`,
  }))
  await knowledgeRepository.saveDocument({ ...document, chunkCount: chunks.length }, chunks)
  await knowledgeRepository.saveDocument({ ...document, id: 'outside-flare-scope', title: 'Quartzmarker', chunkCount: 1 }, [{
    ...template, id: 'outside-flare-chunk', documentId: 'outside-flare-scope', title: 'Quartzmarker', content: 'Quartzmarker',
  }])
  const query = 'Quartzmarker'
  const original = await searchKnowledgeWithFallback({
    query, limit: 4, ragMode: 'fts', embeddingMode: 'local', knowledgeScope: buildExactKnowledgeScope([document.id]),
  })
  expect(original).toHaveLength(4)
  const excluded = original.map(source => source.chunkId!)
  const chat: Conversation = {
    id: 'flare-chat', title: 'Research', messages: [], knowledgeSources: [document.id],
    providerId: null, model: null, systemPrompt: '', temperature: 0.7, maxTokens: 512, createdAt: 1, updatedAt: 1,
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' },
  }
  const result = await retrieveConversationFlareContext({
    conversation: chat, query, followupQuery: query, excludeChunkIds: excluded, limit: 4,
    settings: { ...useSettingsStore.getState().settings, knowledgeEnabled: true },
  })
  expect(result.sources).toHaveLength(4)
  expect(new Set(result.sources.map(source => source.chunkId))).toEqual(new Set(chunks.map(chunk => chunk.id).filter(id => !excluded.includes(id))))
  expect(result.sources.every(source => source.documentId === document.id)).toBe(true)
  expect(result.quality).toMatchObject({ sourceCount: 4, candidateCount: 8, missingEvidence: false })
  expect(result.prompt).toBeTruthy()
  expect(result.trace[0].status).toBe('done')
})

it('skips a cancelled embedding summary and reports cancellation during a SQLite read as AbortError', async () => {
  const stopped = new AbortController()
  stopped.abort()
  await expect(loadRagEmbeddingJobSummary(20, { signal: stopped.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(writes('FROM embedding_jobs')).toHaveLength(0)

  const controller = new AbortController()
  host.hooks.afterSql = async source => { if (source.includes('FROM embedding_jobs')) controller.abort() }
  const options = { signal: controller.signal }
  const pending = loadRagEmbeddingJobSummary(20, options)
  options.signal = new AbortController().signal
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(writes('FROM embedding_jobs')).toHaveLength(1)
})

it('commits and reloads a memory review without rewriting an unreadable knowledge document', async () => {
  const { document, pending } = await seed()
  host.native.prepare('UPDATE knowledge_documents SET size = -1 WHERE id = ?').run(document.id)
  await expect(freshRepository().listDocuments()).rejects.toMatchObject({ name: 'KnowledgeRepositoryDataError' })
  const screen = await managementScreen('memory')
  await ready(screen, pending.content)
  await fireEvent.press(itemRow(screen, pending.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(itemRow(screen, pending.content).getByLabelText('contextPanel.disableMemory')).toBeTruthy())
  expect(await persistedMemory(pending.id)).toMatchObject({ status: 'active' })
  expect(host.native.prepare('SELECT size FROM knowledge_documents WHERE id = ?').get(document.id).size).toBe(-1)
})

it('imports and reloads knowledge without dropping or repairing an unreadable memory', async () => {
  const { document, pending } = await seed()
  host.native.prepare('UPDATE memories SET validFrom = 100, validUntil = 100 WHERE id = ?').run(pending.id)
  await expect(freshRepository().listMemories()).rejects.toMatchObject({ name: 'KnowledgeRepositoryDataError' })
  const screen = await managementScreen('knowledge', 'import')
  await ready(screen, document.title)
  await pasteDraft(screen)
  await importText(screen)
  await ready(screen, 'New reviewed notes')
  expect(await freshRepository().listDocuments()).toEqual(expect.arrayContaining([
    document, expect.objectContaining({ title: 'New reviewed notes', status: 'ready' }),
  ]))
  expect(host.native.prepare('SELECT validFrom, validUntil FROM memories WHERE id = ?').get(pending.id))
    .toEqual({ validFrom: 100, validUntil: 100 })
})

it('confirms, disables and restores a nonempty memory through the actual page and reloads its SQLite status without enabling memory', async () => {
  const saved = await seed()
  let screen = await managementScreen()
  await ready(screen, saved.pending.content)
  await fireEvent.press(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.disableMemory')).toBeTruthy())
  expect(await persistedMemory(saved.pending.id)).toMatchObject({ status: 'active', lastConfirmedAt: expect.any(Number) })
  await fireEvent.press(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.disableMemory'))
  await waitFor(() => expect(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.restoreMemory')).toBeTruthy())
  expect(await persistedMemory(saved.pending.id)).toMatchObject({ status: 'disabled' })
  await fireEvent.press(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.restoreMemory'))
  await waitFor(() => expect(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.disableMemory')).toBeTruthy())
  const active = await persistedMemory(saved.pending.id)
  await screen.unmount()
  screen = await managementScreen()
  await ready(screen, saved.pending.content)
  expect(await persistedMemory(saved.pending.id)).toEqual(active)
  expect(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.disableMemory')).toBeTruthy()
  expect(await persistedMemory(saved.active.id)).toEqual(saved.active)
})

it('imports actual pasted text into canonical SQL records and all local indexes, clears only its saved draft and reloads cross-page references', async () => {
  const saved = await seed()
  let screen = await managementScreen('knowledge', 'import')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importPastedText' }))
  await waitFor(() => expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy())
  expect(screen.getByLabelText('contextPanel.knowledgeTitle').props.value).toBe('')
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('')
  const documents = await freshRepository().listDocuments()
  const added = documents.find(document => document.id !== saved.document.id)!
  expect(added).toMatchObject({ title: 'New reviewed notes', status: 'ready', chunkCount: 1, sourceUri: 'New reviewed notes' })
  const chunks = await freshRepository().listChunks(added.id)
  expect(chunks).toHaveLength(1)
  expect(chunks[0]).toMatchObject({ content: 'New local knowledge without any supplier call.', embeddingProvider: 'hash' })
  const embedding = host.native.prepare('SELECT source,status FROM chunk_embeddings WHERE chunkId = ?').get(chunks[0].id)
  expect(embedding).toEqual({ source: 'local', status: 'fallback' })
  expect(host.native.prepare('SELECT count(*) AS count FROM raptor_nodes WHERE documentId = ?').get(added.id).count).toBeGreaterThan(0)
  expect(await freshRepository().searchFts({ query: 'knowledge', limit: 8, knowledgeScope: buildKnowledgeScope([added.id]) })).not.toHaveLength(0)
  expect((await loadCapabilityReferenceCatalog()).knowledge).toEqual(expect.arrayContaining([
    { value: added.id, label: added.title }, { value: saved.document.id, label: saved.document.title },
  ]))
  expect(documents.find(document => document.id === saved.document.id)).toEqual(saved.document)
  await screen.unmount()
  screen = await managementScreen('knowledge')
  await ready(screen, added.title)
  expect(await freshRepository().listDocuments()).toEqual(documents)
  expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
})

it.each(['paste', 'file'] as const)('reuses the original local source on a repeated %s, even when filtered out after reopening', async kind => {
  const title = 'Weekly notes.md'
  const text = 'Local observations about the harbor.'
  const first = await managementScreen('knowledge', 'import')
  await ready(first, 'contextPanel.noKnowledgeFiles')
  await pasteDraft(first, title, text)
  await importText(first)
  await ready(first, title)
  await first.unmount()
  const [original] = await freshRepository().listDocuments()
  const chunks = await freshRepository().listChunks(original.id)
  const embeddings = indexedChunks(original.id)
  const open = jest.fn()
  const screen = await managementScreen('knowledge', 'import', open)
  await ready(screen, title)
  await fireEvent.changeText(screen.getByLabelText('contextPanel.knowledgeFilter'), 'unrelated')
  const counts = () => ['INSERT INTO knowledge_documents', 'INSERT INTO knowledge_chunks', 'INSERT INTO knowledge_fts',
    'INSERT INTO chunk_embeddings', 'UPDATE knowledge_documents SET status'].map(sql => writes(sql).length)
  const before = counts()
  expect(embeddings).toHaveLength(1)
  if (kind === 'file') {
    selectedFile(text, title)
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  } else {
    await pasteDraft(screen, title, text)
    await importText(screen)
  }
  await waitFor(() => expect(screen.getByText('contextImport.alreadyImported')).toBeTruthy())
  expect(screen.getByLabelText('contextPanel.knowledgeFilter')).toHaveProp('value', 'unrelated')
  expect(screen.queryByTestId(`knowledge-item-${original.id}`)).toBeNull()
  const openSaved = { name: `contextPanel.openExistingKnowledge:${title}` }
  if (kind === 'paste') {
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
    await waitFor(() => expect(screen.getByRole('button', openSaved)).toBeEnabled())
    expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1)
  }
  await fireEvent.press(screen.getByRole('button', openSaved))
  expect(open).toHaveBeenCalledWith(original.id)
  expect(counts()).toEqual(before)
  expect(await freshRepository().listDocuments()).toEqual([original])
  expect(await freshRepository().listChunks(original.id)).toEqual(chunks)
  expect(indexedChunks(original.id)).toEqual(embeddings)
  if (kind === 'file') {
    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  } else {
    expect(screen.getByText('contextPanel.pasteTextAlreadySaved')).toBeTruthy()
    expect(screen.getByLabelText('contextPanel.body')).toHaveProp('value', text)
    expect(screen.queryByRole('button', { name: 'contextPanel.importPastedText' })).toBeNull()
    await fireEvent.changeText(screen.getByLabelText('contextPanel.body'), 'Revised harbor observations.')
    expect(screen.queryByRole('button', openSaved)).toBeNull()
    await importText(screen)
    await waitFor(() => expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy())
    const saved = await freshRepository().listDocuments()
    expect(saved).toHaveLength(2)
    expect(saved).toContainEqual(original)
    expect(saved.find(document => document.id !== original.id)?.title).toBe(original.title)
    expect(await freshRepository().listChunks(original.id)).toEqual(chunks)
  }
})

it('retries the duplicate check after a catalog failure without attaching the old document to a changed draft', async () => {
  const { document } = await seed()
  const screen = await managementScreen('knowledge', 'import', jest.fn())
  await ready(screen, document.title)
  await pasteDraft(screen, document.title, '# Research notes\nIsleMind keeps reviewed local evidence. Research remains paused.')
  const before = writes('INSERT INTO knowledge_documents').length
  let compared = false
  host.hooks.afterSql = async source => {
    if (source.startsWith('SELECT ordinal, title, content FROM knowledge_chunks')) compared = true
  }
  host.hooks.beforeSql = async source => {
    if (compared && isKnowledgeCatalogRead(source)) { compared = false; throw new Error('Readback unavailable') }
  }
  await importText(screen)
  await waitFor(() => expect(page(screen).getByText('contextPanel.knowledgeImportUnverified')).toBeTruthy())
  expect(screen.queryByText('settingsSubsystem.operationReadbackFailed')).toBeNull()
  await fireEvent.changeText(screen.getByLabelText('contextPanel.body'), 'New field notes')
  expect(screen.getByRole('button', { name: 'contextPanel.importPastedText' })).toBeDisabled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await ready(screen, document.title)
  expect(screen.getByLabelText('contextPanel.body')).toHaveProp('value', 'New field notes')
  expect(screen.getByRole('button', { name: 'contextPanel.importPastedText' })).toBeEnabled()
  expect(screen.queryByText('contextPanel.pasteTextAlreadySaved')).toBeNull()
  expect(screen.queryByRole('button', { name: /^contextPanel\.openExistingKnowledge/ })).toBeNull()
  expect(writes('INSERT INTO knowledge_documents')).toHaveLength(before)
})

it('offers recovery for a repeat of an interrupted import without starting a second indexing job', async () => {
  const { document } = await seed()
  await knowledgeRepository.updateDocumentStatus(document.id, 'error', 'Interrupted indexing')
  const screen = await managementScreen('knowledge', 'import')
  await ready(screen, document.title)
  const before = writes('INSERT INTO chunk_embeddings').length
  await pasteDraft(screen, document.title, '# Research notes\nIsleMind keeps reviewed local evidence. Research remains paused.')
  await importText(screen)
  await waitFor(() => expect(page(screen).getByText('contextPanel.knowledgeImportNeedsIndex')).toBeTruthy())
  expect(screen.getByLabelText('contextPanel.knowledgeRecoveryRebuild')).toBeEnabled()
  expect(screen.getByText('contextPanel.pasteTextAlreadySaved')).toBeTruthy()
  expect(screen.queryByText('contextImport.alreadyImported')).toBeNull()
  expect(writes('INSERT INTO chunk_embeddings')).toHaveLength(before)
  expect(await freshRepository().listDocuments()).toEqual([expect.objectContaining({ id: document.id, status: 'error' })])
})

it('fails closed on an actual SQL catalog read and retries without mutating the retained nonempty records', async () => {
  const saved = await seed()
  let fail = true
  host.hooks.beforeSql = async source => {
    if (fail && source.includes('FROM memories WHERE status')) { fail = false; throw new Error('Owned catalog read failed') }
  }
  const screen = await managementScreen()
  await waitFor(() => expect(screen.getByText('settingsSubsystem.loadFailed')).toBeTruthy())
  expect(screen.queryByText(saved.pending.content)).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await ready(screen, saved.pending.content)
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
  expect(writes('DELETE FROM memories')).toHaveLength(0)
})

it('retains a reviewed memory after an actual SQL write failure and retries the same operation without overriding configured choices', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  let fail = true
  host.hooks.beforeSql = async source => {
    if (fail && source.includes('INSERT INTO memories')) { fail = false; throw new Error('Owned memory write failed') }
  }
  await fireEvent.press(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(page(screen).getByText('settingsSubsystem.operationFailed')).toBeTruthy())
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
  await fireEvent.press(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.disableMemory')).toBeTruthy())
  expect(await persistedMemory(saved.pending.id)).toMatchObject({ id: saved.pending.id, status: 'active' })
  expect(writes('ROLLBACK').length).toBeGreaterThan(0)
})

it('refuses an actual same-timestamp memory edit after page review and reads the competing value back instead of activating the stale item', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  const changed = await knowledgeRepository.saveMemory({ ...saved.pending, content: 'Concurrent unreviewed memory' })
  expect(changed.updatedAt).toBe(saved.pending.updatedAt)
  await fireEvent.press(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  await ready(screen, changed.content)
  expect(await persistedMemory(saved.pending.id)).toEqual(changed)
})

it('previews the hidden active fact and only replaces it after explicit confirmation', async () => {
  const active = await knowledgeRepository.saveMemory(memory('fact-active', { status: 'active', subject: 'User', key: 'color', value: 'Blue' }))
  const pending = await knowledgeRepository.saveMemory(memory('fact-pending', { sourceKind: 'imported', subject: 'User', key: 'color', value: 'Amber' }))
  const screen = await managementScreen('memory', 'review')
  await ready(screen, pending.content)
  expect(screen.queryByText(active.content)).toBeNull()
  const baseline = writes('INSERT INTO memories').length
  const requestReplacement = async () => {
    await fireEvent.press(itemRow(screen, pending.content).getByLabelText('contextPanel.confirmMemory'))
    await waitFor(() => expect(dialogPanel(screen).getByText('contextPanel.replaceMemoryTitle')).toBeTruthy())
    expect(dialogPanel(screen).getByText(`${active.content} -> ${pending.content}`, { exact: false })).toBeTruthy()
  }

  await requestReplacement()
  expect(writes('INSERT INTO memories')).toHaveLength(baseline)
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.cancel' }))
  expect(await persistedMemory(active.id)).toEqual(active)
  expect(await persistedMemory(pending.id)).toEqual(pending)
  expect(writes('INSERT INTO memories')).toHaveLength(baseline)

  await requestReplacement()
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.replaceMemory' }))
  await waitFor(() => expect(screen.queryByText(pending.content)).toBeNull())
  expect(await persistedMemory(active.id)).toMatchObject({ status: 'superseded' })
  expect(await persistedMemory(pending.id)).toMatchObject({ status: 'active', supersedesId: active.id })
  expect(await persistedMemory(pending.id)).not.toHaveProperty('conflictWithId')
})

it('guards an actual memory clear with its reviewed snapshot and retains a newly added unseen memory', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  await fireEvent.press(screen.getByLabelText('contextPanel.clearTitle:contextPanel.memoryCount:3'))
  await waitFor(() => expect(screen.getByText('contextPanel.clearConfirm')).toBeTruthy())
  const unseen = await knowledgeRepository.saveMemory(memory('unseen'))
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.clear' }))
  await ready(screen, unseen.content)
  expect(await freshRepository().listMemories()).toEqual([unseen])
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
})

it('keeps and explicitly discards an actual pasted knowledge draft through the shared removal dialog without implicit SQL writes', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  const action = { type: 'GO_BACK', source: 'owned-knowledge-route' }
  await removal(screen, action)
  await waitFor(() => expect(screen.getByText('settingsWorkspace.discardTitle')).toBeTruthy())
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'settingsWorkspace.keepEditing' }))
  await waitFor(() => expect(screen.queryByText('settingsWorkspace.discardTitle')).toBeNull())
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('New local knowledge without any supplier call.')
  expect(mockNavigationDispatch).not.toHaveBeenCalled()
  await removal(screen, action)
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'settingsWorkspace.discard' }))
  await waitFor(() => expect(mockNavigationDispatch).toHaveBeenCalledWith(action))
  expect(mockNavigationDispatch).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('')
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
})

it('waits for admitted real index work after cancellation and reads its retained error document back without claiming rollback', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen, 'Cancelled reviewed notes')
  const entered = deferred<void>()
  const release = deferred<void>()
  host.hooks.beforeSql = async source => {
    if (source.includes('INSERT INTO chunk_embeddings')) { entered.resolve(); await release.promise }
  }
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importPastedText' }))
    await entered.promise
    const admitted = (await host.native.prepare('SELECT id,status FROM knowledge_documents WHERE title = ?').get('Cancelled reviewed notes'))
    expect(admitted.status).toBe('extracting')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.cancelKnowledgeImport' }))
    expect(screen.getByRole('button', { name: 'contextPanel.cancellingKnowledgeImport' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
    await removal(screen, { type: 'GO_BACK', source: 'busy-knowledge-route' })
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
    expect(screen.queryByText('settingsWorkspace.discardTitle')).toBeNull()
    release.resolve()
    await waitFor(() => expect(screen.getByText('contextPanel.knowledgeImportCancelled')).toBeTruthy())
    const cancelled = (await freshRepository().listDocuments()).find(document => document.id === admitted.id)!
    expect(cancelled).toMatchObject({ title: 'Cancelled reviewed notes', status: 'error', chunkCount: 1 })
    expect(await freshRepository().listChunks(admitted.id)).toHaveLength(1)
    expect(screen.getByLabelText('contextPanel.knowledgeTitle').props.value).toBe('Cancelled reviewed notes')
    expect(screen.getByText('contextPanel.pasteTextAlreadySaved')).toBeTruthy()
    expect(page(screen).getByText('contextPanel.knowledgeImportNeedsIndex')).toBeTruthy()
    expect(screen.queryByText('contextPanel.knowledgeImportSaved')).toBeNull()
    expect(screen.queryByRole('button', { name: 'contextPanel.importPastedText' })).toBeNull()
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
    expect(screen.queryByText('contextPanel.knowledgeUpdated')).toBeNull()
    expect((await freshRepository().listDocuments()).find(document => document.id === saved.document.id)).toEqual(saved.document)
  } finally { release.resolve(); await host.idle() }
})

it('imports a selected text file through the actual bounded reader and indexes while cleaning only the owned picker copy', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('# Selected notes\nReviewed text uses canonical local indexes.')
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  await waitFor(() => expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy())
  const added = (await freshRepository().listDocuments()).find(document => document.id !== saved.document.id)!
  expect(added).toMatchObject({ title: 'Reviewed notes.md', sourceUri: 'Reviewed notes.md', status: 'ready' })
  expect(JSON.stringify(added)).not.toContain('file:///')
  expect(await freshRepository().listChunks(added.id)).toHaveLength(1)
  expect(mockReadBytes).toHaveBeenCalledWith(uri)
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
})

it('reveals hidden pending memories before batch review and rejects only the expanded search result', async () => {
  const pending = await knowledgeRepository.saveMemory(memory('queue-pending'))
  const other = await knowledgeRepository.saveMemory(memory('outside-pending'))
  for (let i = 0; i < 6; i++) {
    await knowledgeRepository.saveMemory(memory(`queue-active-${i}`, { status: 'active', updatedAt: 200 + i }))
  }
  const screen = await managementScreen()
  await ready(screen, 'Reviewed memory queue-active-5')
  await reviewQueue(screen)
  expect(screen.queryByText(pending.content)).toBeNull()
  expect(screen.queryByLabelText('contextPanel.confirmPendingMemoriesTitle:2')).toBeNull()
  await fireEvent.changeText(screen.getByTestId('memory-search'), 'queue')
  const reject = 'contextPanel.rejectFilteredPendingMemoriesTitle:1'
  expect(screen.queryByLabelText('contextPanel.confirmFilteredPendingMemoriesTitle:1')).toBeNull()
  expect(screen.queryByLabelText(reject)).toBeNull()
  const show = () => screen.getByRole('button', { name: /contextPanel.pendingMemory.*contextPanel.showAllMemories:7/ })
  await fireEvent.press(show())
  expect(screen.getByTestId('memory-search')).toHaveProp('value', 'queue')
  expect(screen.getByText(pending.content)).toBeVisible()
  expect(screen.queryByText(other.content)).toBeNull()
  expect(await persistedMemory(pending.id)).toEqual(pending)
  expect(screen.getByLabelText('contextPanel.confirmFilteredPendingMemoriesTitle:1')).toBeEnabled()
  await fireEvent.press(screen.getByTestId('memory-list-toggle'))
  expect(screen.queryByLabelText(reject)).toBeNull()
  await fireEvent.press(show())
  await fireEvent.press(screen.getByLabelText(reject))
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.rejectFilteredPendingMemories:1' }))
  await waitFor(() => expect(screen.getByText('contextPanel.pendingMemoriesRejected:1')).toBeTruthy())
  expect(await persistedMemory(pending.id)).toBeUndefined()
  expect(await persistedMemory(other.id)).toEqual(other)
  expect((await freshRepository().listMemories()).filter(item => item.status === 'active')).toHaveLength(6)
})

it('cancels then confirms the actual nonempty pending-memory batch and reloads both active records without execution grants', async () => {
  const saved = await seedPendingQueue()
  const screen = await managementScreen()
  await ready(screen, saved.imported.content)
  await reviewQueue(screen)
  const confirm = () => screen.getByLabelText('contextPanel.confirmPendingMemoriesTitle:2')
  await fireEvent.press(confirm())
  await waitFor(() => expect(screen.getByText('contextPanel.confirmPendingMemoriesMessage')).toBeTruthy())
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.cancel' }))
  await waitFor(() => expect(screen.queryByText('contextPanel.confirmPendingMemoriesMessage')).toBeNull())
  expect(await persistedMemory(saved.imported.id)).toEqual(saved.imported)
  expect(await persistedMemory(saved.modeled.id)).toEqual(saved.modeled)
  await fireEvent.press(confirm())
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.confirmPendingMemories:2' }))
  await waitFor(() => expect(screen.getByText('contextPanel.pendingMemoriesConfirmed:2')).toBeTruthy())
  const reloaded = await freshRepository().listMemories()
  expect(reloaded.filter(item => item.status === 'active')).toHaveLength(3)
  expect(reloaded.every(item => !('grants' in item))).toBe(true)
  expect(await persistedMemory(saved.active.id)).toEqual(saved.active)
})

it('does not pick a winning fact or write unrelated memories when a batch contains competing facts', async () => {
  const blue = await knowledgeRepository.saveMemory(memory('batch-blue', { subject: 'User', key: 'favorite color', value: 'Blue' }))
  const amber = await knowledgeRepository.saveMemory(memory('batch-amber', { subject: 'ＵＳＥＲ', key: 'Favorite_Color', value: 'Amber' }))
  const unrelated = await knowledgeRepository.saveMemory(memory('batch-independent'))
  const screen = await managementScreen()
  await ready(screen, blue.content)
  await reviewQueue(screen)
  const baseline = writes('INSERT INTO memories').length
  await fireEvent.press(screen.getByLabelText('contextPanel.confirmPendingMemoriesTitle:3'))
  const notice = dialogPanel(screen)
  expect(notice.getByText('contextPanel.competingMemoriesTitle')).toBeTruthy()
  expect(notice.getByText(blue.content, { exact: false })).toBeTruthy()
  expect(notice.getByText(amber.content, { exact: false })).toBeTruthy()
  expect(notice.queryByText(unrelated.content, { exact: false })).toBeNull()
  expect(notice.queryByRole('button', { name: 'contextPanel.confirmPendingMemories:3' })).toBeNull()
  await fireEvent.press(notice.getByRole('button', { name: 'dialog.ok' }))
  expect(writes('INSERT INTO memories')).toHaveLength(baseline)
  expect(await persistedMemory(blue.id)).toEqual(blue)
  expect(await persistedMemory(amber.id)).toEqual(amber)
  expect(await persistedMemory(unrelated.id)).toEqual(unrelated)

  await fireEvent.press(itemRow(screen, amber.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(itemRow(screen, amber.content).getByLabelText('contextPanel.disableMemory')).toBeTruthy())
  expect(await persistedMemory(amber.id)).toMatchObject({ status: 'active' })
  expect(await persistedMemory(blue.id)).toEqual(blue)
  expect(await persistedMemory(unrelated.id)).toEqual(unrelated)
})

it('previews only the affected memory replacement in a mixed batch and writes nothing if cancelled', async () => {
  const active = await knowledgeRepository.saveMemory(memory('batch-fact-active', { status: 'active', subject: 'User', key: 'color', value: 'Blue' }))
  const pending = await knowledgeRepository.saveMemory(memory('batch-fact-pending', { subject: 'User', key: 'color', value: 'Amber' }))
  const independent = await knowledgeRepository.saveMemory(memory('batch-independent'))
  const screen = await managementScreen()
  await ready(screen, pending.content)
  await reviewQueue(screen)
  const baseline = writes('INSERT INTO memories').length

  await fireEvent.press(screen.getByLabelText('contextPanel.confirmPendingMemoriesTitle:2'))
  expect(dialogPanel(screen).getByText(`${active.content} -> ${pending.content}`, { exact: false })).toBeTruthy()
  expect(dialogPanel(screen).queryByText(independent.content, { exact: false })).toBeNull()
  expect(writes('INSERT INTO memories')).toHaveLength(baseline)
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.cancel' }))
  expect(await persistedMemory(active.id)).toEqual(active)
  expect(await persistedMemory(pending.id)).toEqual(pending)
  expect(await persistedMemory(independent.id)).toEqual(independent)
  expect(writes('INSERT INTO memories')).toHaveLength(baseline)

  await fireEvent.press(screen.getByLabelText('contextPanel.confirmPendingMemoriesTitle:2'))
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.confirmPendingMemories:2' }))
  await waitFor(() => expect(screen.getByText('contextPanel.pendingMemoriesConfirmed:2')).toBeTruthy())
  expect(await persistedMemory(active.id)).toMatchObject({ status: 'superseded' })
  expect(await persistedMemory(pending.id)).toMatchObject({ status: 'active', supersedesId: active.id })
  expect(await persistedMemory(independent.id)).toMatchObject({ status: 'active' })
})

it('shows partial persistence truthfully when one actual pending-memory batch item changes after review', async () => {
  const saved = await seedPendingQueue()
  const screen = await managementScreen()
  await ready(screen, saved.imported.content)
  await reviewQueue(screen)
  await fireEvent.press(screen.getByLabelText('contextPanel.confirmPendingMemoriesTitle:2'))
  await waitFor(() => expect(screen.getByText('contextPanel.confirmPendingMemoriesMessage')).toBeTruthy())
  const changed = await knowledgeRepository.saveMemory({ ...saved.modeled, sourceDetail: 'Changed after batch review' })
  expect(changed.updatedAt).toBe(saved.modeled.updatedAt)
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.confirmPendingMemories:2' }))
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  expect(await persistedMemory(saved.imported.id)).toMatchObject({ status: 'active' })
  expect(await persistedMemory(saved.modeled.id)).toEqual(changed)
  expect(screen.queryByText('contextPanel.pendingMemoriesConfirmed:2')).toBeNull()
  expect(itemRow(screen, saved.modeled.content).getByLabelText('contextPanel.confirmMemory')).toBeTruthy()
})

it('rejects only the actual imported pending-memory filter after cancel and explicit confirmation', async () => {
  const saved = await seedPendingQueue()
  const screen = await managementScreen('memory', 'review')
  await ready(screen, saved.imported.content)
  expect(screen.queryByText(saved.modeled.content)).toBeNull()
  expect(screen.getByTestId('memory-review-focus')).toBeTruthy()
  const reject = () => screen.getByLabelText('contextPanel.rejectFilteredPendingMemoriesTitle:1')
  await fireEvent.press(reject())
  await waitFor(() => expect(screen.getByText('contextPanel.rejectFilteredPendingMemoriesMessage')).toBeTruthy())
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.cancel' }))
  expect(await persistedMemory(saved.imported.id)).toEqual(saved.imported)
  await fireEvent.press(reject())
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.rejectFilteredPendingMemories:1' }))
  await waitFor(() => expect(screen.getByText('contextPanel.pendingMemoriesRejected:1')).toBeTruthy())
  expect(await persistedMemory(saved.imported.id)).toBeUndefined()
  expect(await persistedMemory(saved.modeled.id)).toEqual(saved.modeled)
  expect(await persistedMemory(saved.active.id)).toEqual(saved.active)
})

it('keeps the entire rejected batch when one pending memory changes after review', async () => {
  const saved = await seedPendingQueue()
  const screen = await managementScreen()
  await ready(screen, saved.imported.content)
  await reviewQueue(screen)
  await fireEvent.press(screen.getByLabelText('contextPanel.memoryReviewAll:2'))
  const reject = async () => {
    await fireEvent.press(screen.getByLabelText('contextPanel.rejectFilteredPendingMemoriesTitle:2'))
    await waitFor(() => expect(dialogPanel(screen).getByText('contextPanel.rejectFilteredPendingMemoriesMessage')).toBeTruthy())
  }
  const confirm = async () => {
    await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.rejectFilteredPendingMemories:2' }))
  }

  await reject()
  const changed = await knowledgeRepository.saveMemory({ ...saved.modeled, sourceDetail: 'Changed after rejection review' })
  expect(changed.updatedAt).toBe(saved.modeled.updatedAt)
  await confirm()
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  expect(await persistedMemory(saved.imported.id)).toEqual(saved.imported)
  expect(await persistedMemory(saved.modeled.id)).toEqual(changed)
  expect(screen.queryByText('contextPanel.pendingMemoriesRejected:2')).toBeNull()

  await ready(screen, saved.imported.content)
  await reject()
  await confirm()
  await waitFor(() => expect(screen.getByText('contextPanel.pendingMemoriesRejected:2')).toBeTruthy())
  expect(await freshRepository().listMemories()).toEqual([saved.active])
})

it('confirms only the actual filtered imported memory and leaves the other pending queue unapproved', async () => {
  const saved = await seedPendingQueue({ competingFacts: true })
  const screen = await managementScreen('memory', 'review')
  await ready(screen, saved.imported.content)
  await fireEvent.press(screen.getByLabelText('contextPanel.confirmFilteredPendingMemoriesTitle:1'))
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.confirmFilteredPendingMemories:1' }))
  await waitFor(() => expect(screen.getByText('contextPanel.pendingMemoriesConfirmed:1')).toBeTruthy())
  expect(await persistedMemory(saved.imported.id)).toMatchObject({ status: 'active' })
  expect(await persistedMemory(saved.modeled.id)).toEqual(saved.modeled)
  expect(await persistedMemory(saved.active.id)).toEqual(saved.active)
})

it('retires an open actual batch review on unmount without approving its persisted pending memories', async () => {
  const saved = await seedPendingQueue()
  const screen = await managementScreen()
  await ready(screen, saved.imported.content)
  await reviewQueue(screen)
  await fireEvent.press(screen.getByLabelText('contextPanel.confirmPendingMemoriesTitle:2'))
  await waitFor(() => expect(screen.getByText('contextPanel.confirmPendingMemoriesMessage')).toBeTruthy())
  await screen.unmount()
  await settledTurn()
  expect(await persistedMemory(saved.imported.id)).toEqual(saved.imported)
  expect(await persistedMemory(saved.modeled.id)).toEqual(saved.modeled)
})

it('refuses unseen or changed active logical fact authority rather than silently superseding it after memory page review', async () => {
  const pending = await knowledgeRepository.saveMemory(memory('fact-pending', { subject: 'User', key: 'color', value: 'Amber' }))
  const screen = await managementScreen()
  await ready(screen, pending.content)
  const unseen = await knowledgeRepository.saveMemory(memory('unseen-fact', {
    status: 'active', subject: 'User', key: 'color', value: 'Blue',
  }))
  await fireEvent.press(itemRow(screen, pending.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  expect(await persistedMemory(pending.id)).toEqual(pending)
  expect(await persistedMemory(unseen.id)).toEqual(unseen)
  await ready(screen, unseen.content)
  await fireEvent.press(itemRow(screen, pending.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(dialogPanel(screen).getByText(`${unseen.content} -> ${pending.content}`, { exact: false })).toBeTruthy())
  const changed = await knowledgeRepository.saveMemory({ ...unseen, sourceDetail: 'Unreviewed fact provenance' })
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.replaceMemory' }))
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  await host.idle()
  expect(await persistedMemory(pending.id)).toEqual(pending)
  expect(await persistedMemory(unseen.id)).toEqual(changed)
})

it('cancels and then explicitly deletes a real memory from canonical and FTS storage while retaining the other assets', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  await deleteDialog(screen, saved.pending.content)
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.cancel' }))
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
  await deleteDialog(screen, saved.pending.content)
  await confirmDelete(screen)
  await waitFor(() => expect(screen.queryByText(saved.pending.content)).toBeNull())
  expect(await persistedMemory(saved.pending.id)).toBeUndefined()
  expect(host.native.prepare('SELECT count(*) AS count FROM memory_fts WHERE id = ?').get(saved.pending.id).count).toBe(0)
  expect(await persistedMemory(saved.active.id)).toEqual(saved.active)
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
})

it('deletes the reviewed memory when only its retrieval hit time changes during confirmation', async () => {
  const active = await knowledgeRepository.saveMemory(memory('recently-retrieved', { status: 'active' }))
  const screen = await managementScreen()
  await ready(screen, active.content)
  await deleteDialog(screen, active.content)

  const retrieved = await knowledgeRepository.searchMemories({
    query: 'reviewed', limit: 1, statuses: ['active'], scopes: [active.scope],
  })
  expect(retrieved.map(hit => hit.id)).toEqual([active.id])
  expect(await persistedMemory(active.id)).toEqual({ ...active, lastHitAt: expect.any(Number) })

  await confirmDelete(screen)
  await waitFor(() => expect(screen.queryByText(active.content)).toBeNull())
  expect(await persistedMemory(active.id)).toBeUndefined()
  expect(host.native.prepare('SELECT count(*) AS count FROM memory_fts WHERE id = ?').get(active.id).count).toBe(0)
})

it('rejects an actual memory deletion when its same-timestamp record changes during the real confirmation dialog', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  await deleteDialog(screen, saved.pending.content)
  const changed = await knowledgeRepository.saveMemory({ ...saved.pending, content: 'Concurrent deletion owner' })
  await confirmDelete(screen)
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  await ready(screen, changed.content)
  expect(await persistedMemory(saved.pending.id)).toEqual(changed)
})

it('retires an open actual memory deletion dialog on unmount without deleting the persisted item', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  await deleteDialog(screen, saved.pending.content)
  await screen.unmount()
  await settledTurn()
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
  expect(writes('DELETE FROM memories')).toHaveLength(0)
})

it('retires a confirmed memory deletion still queued behind owned SQL work when its real screen lifetime ends', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  await deleteDialog(screen, saved.pending.content)
  const entered = deferred<void>()
  const release = deferred<void>()
  const blocker = host.database.transaction(async () => { entered.resolve(); await release.promise })
  try {
    await entered.promise
    await confirmDelete(screen)
    await settledTurn()
    await screen.unmount()
    release.resolve()
    await blocker
    await host.idle()
    expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
    expect(writes('DELETE FROM memories')).toHaveLength(0)
  } finally { release.resolve(); await blocker; await host.idle() }
})

it('cancels an actual memory clear and refuses a later clear of same-timestamp changed records without removing unchanged ones', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  await clearDialog(screen, 'contextPanel.memoryCount:3')
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.cancel' }))
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
  await clearDialog(screen, 'contextPanel.memoryCount:3')
  const changed = await knowledgeRepository.saveMemory({ ...saved.disabled, sourceDetail: 'Changed during clear review' })
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.clear' }))
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
  expect(await persistedMemory(saved.active.id)).toEqual(saved.active)
  expect(await persistedMemory(saved.disabled.id)).toEqual(changed)
})

it('distinguishes a committed memory status write from failed actual SQL readback and retries only the catalog read', async () => {
  const saved = await seed()
  const screen = await managementScreen()
  await ready(screen, saved.pending.content)
  let written = false
  let fail = true
  host.hooks.afterSql = async source => { if (source.includes('INSERT INTO memories')) written = true }
  host.hooks.beforeSql = async source => {
    if (written && fail && source.includes('FROM memories WHERE status')) { fail = false; throw new Error('Readback unavailable') }
  }
  const baseline = writes('INSERT INTO memories').length
  await fireEvent.press(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.confirmMemory'))
  await waitFor(() => expect(screen.getByText('settingsSubsystem.operationReadbackFailed')).toBeTruthy())
  expect(screen.queryByText(saved.pending.content)).toBeNull()
  expect(await persistedMemory(saved.pending.id)).toMatchObject({ status: 'active' })
  expect(writes('INSERT INTO memories')).toHaveLength(baseline + 1)
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await ready(screen, saved.pending.content)
  expect(itemRow(screen, saved.pending.content).getByLabelText('contextPanel.disableMemory')).toBeTruthy()
  expect(writes('INSERT INTO memories')).toHaveLength(baseline + 1)
  expect(screen.queryByText('settingsSubsystem.operationReadbackFailed')).toBeNull()
})

it('fences an actual late memory catalog result after unmount and preserves all SQL records', async () => {
  const saved = await seed()
  const entered = deferred<void>()
  const release = deferred<void>()
  host.hooks.beforeSql = async source => {
    if (source.includes('FROM memories WHERE status')) { entered.resolve(); await release.promise }
  }
  const screen = await managementScreen()
  try {
    await entered.promise
    await screen.unmount()
    release.resolve()
    await host.idle()
    host.hooks.beforeSql = undefined
    expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
    expect(writes('DELETE FROM memories')).toHaveLength(0)
  } finally { release.resolve(); await host.idle() }
})

it('retains an actual pasted draft after canonical SQL save failure and explicitly retries without duplicating a committed document', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  let fail = true
  host.hooks.beforeSql = async source => {
    if (fail && source.includes('INSERT INTO knowledge_documents')) { fail = false; throw new Error('Document save failed') }
  }
  await importText(screen)
  await waitFor(() => expect(page(screen).getByText('settingsSubsystem.operationFailed')).toBeTruthy())
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('New local knowledge without any supplier call.')
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  await waitFor(() => expect(screen.getByRole('button', { name: 'contextPanel.importPastedText' })).not.toBeDisabled())
  await importText(screen)
  await waitFor(() => expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy())
  expect((await freshRepository().listDocuments()).filter(document => document.title === 'New reviewed notes')).toHaveLength(1)
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('')
})

it('keeps healthy vectors and receipts when cancelling a failed document rebuild before its first write', async () => {
  const { document } = await seed()
  const [chunk] = await knowledgeRepository.listChunks(document.id)
  const failed = { ...document, id: 'failed', title: 'Pending recovery', status: 'error' as const, error: 'Interrupted' }
  await knowledgeRepository.saveDocument(failed, [{ ...chunk, id: 'failed-chunk', documentId: failed.id, summaryNodeId: undefined }])
  // Seed a completed provider upgrade without permitting an external call in this fixture.
  host.native.prepare("UPDATE chunk_embeddings SET source = 'provider', model = 'saved-space', embeddingJson = '[1,0]', dimension = 2 WHERE chunkId = ?").run(chunk.id)
  host.native.prepare("UPDATE knowledge_chunks SET embeddingProvider = 'provider' WHERE id = ?").run(chunk.id)
  host.native.prepare("INSERT INTO embedding_jobs (id, chunkId, status, source, updatedAt) VALUES ('done-job', ?, 'done', 'provider', 2)").run(chunk.id)
  const screen = await managementScreen('knowledge')
  await ready(screen, document.title)
  const revision = () => host.native.prepare('SELECT revision FROM knowledge_hybrid_cache_state').get().revision
  const before = revision()
  const entered = deferred<void>(), release = deferred<void>()
  host.hooks.beforeSql = async source => {
    if (source.includes('INSERT INTO chunk_embeddings')) { entered.resolve(); await release.promise }
  }
  try {
    await fireEvent.press(screen.getByLabelText('contextPanel.knowledgeRecoveryRebuild'))
    await entered.promise
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.cancelKnowledgeRebuild' }))
    expect(screen.getByRole('button', { name: 'contextPanel.cancellingKnowledgeRebuild' })).toBeDisabled()
    release.resolve()
    await waitFor(() => expect(screen.getByText('contextPanel.knowledgeRebuildCancelled')).toBeTruthy())
    expect(screen.queryByText('contextPanel.localModel.rebuildDone')).toBeNull()
    expect(screen.getByLabelText('contextPanel.knowledgeRecoveryRebuild')).toBeEnabled()
    expect(await freshRepository().listDocuments()).toEqual(expect.arrayContaining([document, failed]))
    expect(indexedChunks(document.id)).toEqual([expect.objectContaining({ chunkId: chunk.id, source: 'provider' })])
    expect(indexedChunks(failed.id)).toHaveLength(0)
    expect((await loadRagEmbeddingJobSummary()).jobs).toEqual([expect.objectContaining({ id: 'done-job', status: 'done' })])
    expect(revision()).toBe(before)
  } finally { release.resolve(); await host.idle() }
})

it.each([false, true])('recovers a saved text import in place after index failure (catalog retry: %s)', async retryCatalog => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  const before = writes('INSERT INTO knowledge_documents').length
  let fail = true
  let failRead = retryCatalog
  host.hooks.beforeSql = async source => {
    if (fail && source.includes('INSERT INTO chunk_embeddings')) { fail = false; throw new Error('Local index write failed') }
    if (!fail && failRead && isKnowledgeCatalogRead(source)) { failRead = false; throw new Error('Catalog unavailable') }
  }
  await importText(screen)
  if (retryCatalog) {
    await waitFor(() => expect(page(screen).getByText('contextPanel.knowledgeImportUnverified')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'contextPanel.importPastedText' })).toBeDisabled()
    expect(screen.queryByText('contextPanel.pasteTextAlreadySaved')).toBeNull()
    expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
    await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  }
  await waitFor(() => expect(page(screen).getByText('contextPanel.knowledgeImportNeedsIndex')).toBeTruthy())
  expect(page(screen).queryByText('settingsSubsystem.operationFailed')).toBeNull()
  const added = (await freshRepository().listDocuments()).find(document => document.id !== saved.document.id)!
  expect(added).toMatchObject({ title: 'New reviewed notes', status: 'error', error: 'Local index write failed', chunkCount: 1 })
  const chunks = await freshRepository().listChunks(added.id)
  expect(chunks).toHaveLength(1)
  expect(screen.getByTestId('knowledge-recovery-summary')).toBeTruthy()
  expect(screen.getByLabelText('contextPanel.knowledgeRecoveryShowFailed')).toBeTruthy()
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('New local knowledge without any supplier call.')
  expect(screen.getByText('contextPanel.pasteTextAlreadySaved')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'contextPanel.importPastedText' })).toBeNull()
  expect(screen.queryByText('contextPanel.knowledgeUpdated')).toBeNull()
  await fireEvent.press(screen.getByLabelText('contextPanel.knowledgeRecoveryRebuild'))
  await waitFor(() => expect(screen.getByText('contextPanel.localModel.rebuildDone')).toBeTruthy())
  const reloaded = freshRepository()
  const documents = await reloaded.listDocuments()
  expect(documents).toHaveLength(2)
  expect(documents).toContainEqual(saved.document)
  const recovered = documents.find(document => document.id === added.id)!
  expect(recovered).toMatchObject({ status: 'ready', chunkCount: 1, contentHash: added.contentHash })
  expect(recovered.error).toBeUndefined()
  const node = host.native.prepare('SELECT id,childChunkIdsJson FROM raptor_nodes WHERE documentId = ? AND level = 1').get(added.id)
  expect(JSON.parse(node.childChunkIdsJson)).toEqual([chunks[0].id])
  expect(await reloaded.listChunks(added.id)).toEqual([{ ...chunks[0], summaryNodeId: node.id }])
  expect(indexedChunks(added.id)).toEqual([expect.objectContaining({ chunkId: chunks[0].id })])
  expect(await reloaded.searchFts({ query: 'knowledge', limit: 8, knowledgeScope: buildKnowledgeScope([added.id]) })).not.toHaveLength(0)
  expect(writes('INSERT INTO knowledge_documents')).toHaveLength(before + 1)
  expect(page(screen).queryByText('contextPanel.knowledgeImportNeedsIndex')).toBeNull()
})

it('does not repeat a successful actual text import when catalog readback fails and requires catalog retry before admitting another write', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  let written = false
  let fail = true
  host.hooks.afterSql = async source => {
    if (source.includes('UPDATE knowledge_documents SET status')) written = true
  }
  host.hooks.beforeSql = async source => {
    if (written && fail && isKnowledgeCatalogRead(source)) { fail = false; throw new Error('Import readback failed') }
  }
  const baseline = writes('INSERT INTO knowledge_documents').length
  await importText(screen)
  await waitFor(() => expect(screen.getByText('settingsSubsystem.operationReadbackFailed')).toBeTruthy())
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('New local knowledge without any supplier call.')
  const added = (await freshRepository().listDocuments()).find(document => document.id !== saved.document.id)!
  expect(added.status).toBe('ready')
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await ready(screen, added.title)
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
  expect(writes('INSERT INTO knowledge_documents')).toHaveLength(baseline + 1)
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('')
  expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy()
})

it('keeps a changed actual pasted draft when the earlier reviewed import commits and blocks duplicate import and removal while admitted', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  const entered = deferred<void>()
  const release = deferred<void>()
  host.hooks.beforeSql = async source => {
    if (source.includes('INSERT INTO chunk_embeddings')) { entered.resolve(); await release.promise }
  }
  try {
    await importText(screen)
    await entered.promise
    expect(screen.getByRole('button', { name: 'contextPanel.importPastedText' })).toBeDisabled()
    await importText(screen)
    await removal(screen, { type: 'GO_BACK', source: 'pending-import-route' })
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
    expect(screen.queryByText('settingsWorkspace.discardTitle')).toBeNull()
    await fireEvent.changeText(screen.getByLabelText('contextPanel.knowledgeTitle'), 'Later unsaved draft')
    await fireEvent.changeText(screen.getByLabelText('contextPanel.body'), 'Later unreviewed text')
    release.resolve()
    await waitFor(() => expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy())
    expect(screen.getByLabelText('contextPanel.knowledgeTitle').props.value).toBe('Later unsaved draft')
    expect(screen.getByLabelText('contextPanel.body').props.value).toBe('Later unreviewed text')
    const added = (await freshRepository().listDocuments()).filter(document => document.id !== saved.document.id)
    expect(added).toHaveLength(1)
    expect(added[0].title).toBe('New reviewed notes')
    expect((await freshRepository().listChunks(added[0].id))[0].content).toBe('New local knowledge without any supplier call.')
    expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
  } finally { release.resolve(); await host.idle() }
})

it('invalidates actual pasted-draft discard consent when the draft changes and is restored during the shared dialog', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  const action = { type: 'GO_BACK', source: 'changed-draft-route' }
  await removal(screen, action)
  await waitFor(() => expect(screen.getByText('settingsWorkspace.discardTitle')).toBeTruthy())
  await fireEvent.changeText(screen.getByLabelText('contextPanel.body'), 'Changed during consent')
  await fireEvent.changeText(screen.getByLabelText('contextPanel.body'), 'New local knowledge without any supplier call.')
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'settingsWorkspace.discard' }))
  await waitFor(() => expect(screen.queryByText('settingsWorkspace.discardTitle')).toBeNull())
  expect(mockNavigationDispatch).not.toHaveBeenCalled()
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('New local knowledge without any supplier call.')
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
})

it('retires a pasted import queued at its canonical SQL write on actual unmount without admitting an unreviewed new document', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  const entered = deferred<void>()
  const release = deferred<void>()
  host.hooks.beforeSql = async source => {
    if (source.includes('INSERT INTO knowledge_documents')) { entered.resolve(); await release.promise }
  }
  try {
    await importText(screen)
    await entered.promise
    await screen.unmount()
    release.resolve()
    await host.idle()
    await settledTurn()
    expect(await freshRepository().listDocuments()).toEqual([saved.document])
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
  } finally { release.resolve(); await host.idle() }
})

it('does not roll back a canonical document already saved when its actual screen unmounts before the owned index work settles', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  const entered = deferred<void>()
  const release = deferred<void>()
  host.hooks.beforeSql = async source => {
    if (source.includes('INSERT INTO chunk_embeddings')) { entered.resolve(); await release.promise }
  }
  try {
    await importText(screen)
    await entered.promise
    await screen.unmount()
    release.resolve()
    await host.idle()
    await settledTurn()
    const added = (await freshRepository().listDocuments()).find(document => document.id !== saved.document.id)!
    expect(added).toMatchObject({ title: 'New reviewed notes', status: 'error', chunkCount: 1 })
    expect(await freshRepository().listChunks(added.id)).toHaveLength(1)
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
  } finally { release.resolve(); await host.idle() }
})

it('refuses a second actual pasted import until a successful catalog retry resolves committed-write readback debt', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  let written = false
  let fail = true
  host.hooks.afterSql = async source => {
    if (source.includes('UPDATE knowledge_documents SET status')) written = true
  }
  host.hooks.beforeSql = async source => {
    if (written && fail && isKnowledgeCatalogRead(source)) {
      fail = false
      throw new Error('Committed import catalog remains unread')
    }
  }
  await importText(screen)
  await waitFor(() => expect(screen.getByText('settingsSubsystem.operationReadbackFailed')).toBeTruthy())
  await fireEvent.changeText(screen.getByLabelText('contextPanel.knowledgeTitle'), 'Second unreviewed admission')
  await fireEvent.changeText(screen.getByLabelText('contextPanel.body'), 'Second draft must wait for explicit readback')
  await importText(screen)
  await waitFor(() => expect(screen.queryByText('contextPanel.importing')).toBeNull())
  await host.idle()
  const beforeRetry = await freshRepository().listDocuments()
  expect(beforeRetry).toHaveLength(2)
  expect(beforeRetry.some(document => document.title === 'Second unreviewed admission')).toBe(false)
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('Second draft must wait for explicit readback')
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await ready(screen, 'New reviewed notes')
  await importText(screen)
  await waitFor(() => expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy())
  expect(await freshRepository().listDocuments()).toHaveLength(3)
})

it.each([
  ['oversized', 'notes.md', 'text/markdown', MAX_IMPORT_TEXT_FILE_BYTES + 1, 'chat.fileTooLarge20'],
  ['unsupported', 'notes.png', 'image/png', 16, 'contextImport.unsupportedFileType'],
  ['PDF without credentials', 'notes.pdf', 'application/pdf', 16, 'contextImport.pdfNeedsKey'],
] as const)('refuses actual %s file admission without supplier execution or changing the retained SQL catalog', async (_case, name, mime, size, message) => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('Not imported', name, mime, size)
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  await waitFor(() => expect(screen.getByText(message)).toBeTruthy())
  expect(screen.getByText('settings.importSkipped')).toBeTruthy()
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
})

it('explains invalid UTF-8 and leaves the saved knowledge catalog unchanged', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('note')
  mockReadBytes.mockResolvedValueOnce(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]))
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  await waitFor(() => expect(screen.getByText('contextImport.invalidUtf8')).toBeTruthy())
  expect(screen.getByText('settings.importSkipped')).toBeTruthy()
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeEnabled()
})

it('rejects an invalid actual picker filename after owning its copy and cleans that copy without native read or SQL save', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('Invalid picker text', '../outside.md')
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  await waitFor(() => expect(page(screen).getByText('settingsSubsystem.operationFailed')).toBeTruthy())
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it.each(['cancelled', 'unacknowledged'] as const)('ends indexing after a %s canonical commit and recovers the retained import without importing it again', async boundary => {
  const saved = await seed()
  const controller = new AbortController()
  const failure = new Error('Canonical commit acknowledgment unavailable')
  const transaction = host.database.transaction
  const commit = jest.spyOn(host.database, 'transaction').mockImplementationOnce(async work => {
    const value = await transaction(work)
    if (boundary === 'cancelled') controller.abort()
    else throw failure
    return value
  })
  try {
    const pending = importKnowledgePlainText('Committed recovery notes', 'Retained yellow chair observation.', undefined, { signal: controller.signal })
    if (boundary === 'cancelled') await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    else await expect(pending).rejects.toBe(failure)
    const documents = await freshRepository().listDocuments()
    const retained = documents.find(document => document.id !== saved.document.id)!
    expect(documents).toHaveLength(2)
    expect(retained).toMatchObject({ title: 'Committed recovery notes', status: 'error', error: expect.any(String) })
    expect(await freshRepository().listChunks(retained.id)).toEqual([expect.objectContaining({ content: 'Retained yellow chair observation.' })])
    expect(indexedChunks(retained.id)).toEqual([])
    expect(await freshRepository().searchFts({ query: 'yellow chair', limit: 5 })).toEqual([])
    const writesBeforeRecovery = writes('INSERT INTO knowledge_documents').length
    await expect(rebuildKnowledgeEmbeddings({ embeddingMode: 'local', localEmbeddingModelSource: 'none' }, { expectedDocuments: [retained] })).resolves.toBe(1)
    const recovered = (await freshRepository().listDocuments()).find(document => document.id === retained.id)
    expect(recovered).toMatchObject({ id: retained.id, status: 'ready' })
    expect(recovered).not.toHaveProperty('error')
    expect(await freshRepository().searchFts({ query: 'yellow chair', limit: 5 })).toEqual([expect.objectContaining({ documentId: retained.id })])
    expect(indexedChunks(retained.id)).toHaveLength(1)
    expect(writes('INSERT INTO knowledge_documents')).toHaveLength(writesBeforeRecovery)
    expect(await freshRepository().listDocuments()).toContainEqual(saved.document)
  } finally { commit.mockRestore(); await host.idle() }
})

it.each(['deletion', 'ready completion', 'same-metadata chunk replacement'] as const)('preserves a competing %s after an unacknowledged canonical import', async change => {
  const saved = await seed()
  const retainedIndexes = indexedChunks(saved.document.id)
  const failure = new Error('Canonical commit acknowledgment unavailable')
  let expected = await freshRepository().loadSnapshot()
  let interruptedId: string | undefined
  const transaction = host.database.transaction
  const commit = jest.spyOn(host.database, 'transaction').mockImplementationOnce(async work => {
    await transaction(work)
    const writer = freshRepository()
    const document = (await writer.listDocuments()).find(item => item.id !== saved.document.id)!
    interruptedId = document.id
    if (change === 'deletion') await writer.deleteDocument(document.id)
    else if (change === 'ready completion') await writer.updateDocumentStatus(document.id, 'ready')
    else await writer.saveDocument(document, (await writer.listChunks(document.id)).map(chunk => ({ ...chunk, content: 'Competing blue cup observation.' })))
    expected = await writer.loadSnapshot()
    throw failure
  })
  try {
    await expect(importKnowledgePlainText('Interrupted notes', 'Retained yellow chair observation.', undefined, { signal: new AbortController().signal })).rejects.toBe(failure)
    expect(interruptedId).toBeDefined()
    expect(await freshRepository().loadSnapshot()).toEqual(expected)
    expect(await freshRepository().listDocuments()).toContainEqual(saved.document)
    expect(indexedChunks(saved.document.id)).toEqual(retainedIndexes)
  } finally { commit.mockRestore(); await host.idle() }
})

it('keeps a rolled-back canonical import absent and preserves its original error and existing local indexes', async () => {
  const saved = await seed()
  const expected = await freshRepository().loadSnapshot()
  const retainedIndexes = indexedChunks(saved.document.id)
  const statusWrites = writes('UPDATE knowledge_documents SET status').length
  const failure = new Error('Canonical chunk write unavailable')
  let failed = false
  host.hooks.afterSql = async source => {
    if (!failed && source.includes('INSERT INTO knowledge_chunks')) { failed = true; throw failure }
  }
  await expect(importKnowledgePlainText('Rolled-back notes', 'Retained yellow chair observation.', undefined, { signal: new AbortController().signal })).rejects.toBe(failure)
  expect(failed).toBe(true)
  expect(await freshRepository().loadSnapshot()).toEqual(expected)
  expect(indexedChunks(saved.document.id)).toEqual(retainedIndexes)
  expect(writes('UPDATE knowledge_documents SET status')).toHaveLength(statusWrites)
})

it('retains the actual knowledge catalog after native text-read failure and retries a separately selected file without leaking owned copies', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('Retry reviewed text')
  mockReadBytes.mockRejectedValueOnce(new Error('Owned native read failed'))
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  await waitFor(() => expect(page(screen).getByText('settingsSubsystem.operationFailed')).toBeTruthy())
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  await waitFor(() => expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled())
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  await waitFor(() => expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy())
  expect(await freshRepository().listDocuments()).toHaveLength(2)
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(2)
  expect(jest.mocked(FileSystem.deleteAsync).mock.calls.every(([selected]) => selected === uri)).toBe(true)
})

it('waits for the actual picker after cancellation and reopens admission only after cleanup and catalog readback settle', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('Cancelled selected text')
  const picked = jest.mocked(DocumentPicker.getDocumentAsync).getMockImplementation()!
  const entered = deferred<void>()
  const release = deferred<void>()
  jest.mocked(DocumentPicker.getDocumentAsync).mockImplementation(async options => {
    entered.resolve(); await release.promise
    return picked(options)
  })
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
    await entered.promise
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.cancelKnowledgeImport' }))
    expect(screen.getByRole('button', { name: 'contextPanel.cancellingKnowledgeImport' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    release.resolve()
    await waitFor(() => expect(screen.getByText('contextPanel.knowledgeImportCancelled')).toBeTruthy())
    expect(await freshRepository().listDocuments()).toEqual([saved.document])
    expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
    expect(mockReadBytes).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
  } finally { release.resolve(); await host.idle(); await settledTurn() }
})

it('fences an actual late selected file after unmount and cleans only its owned picker copy without importing or dispatching', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('Retired selected text')
  const picked = jest.mocked(DocumentPicker.getDocumentAsync).getMockImplementation()!
  const entered = deferred<void>()
  const release = deferred<void>()
  const settled = deferred<void>()
  jest.mocked(DocumentPicker.getDocumentAsync).mockImplementation(async options => {
    entered.resolve(); await release.promise
    return picked(options)
  })
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async selected => {
    expect(selected).toBe(uri)
    settled.resolve()
  })
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
    await entered.promise
    await screen.unmount()
    release.resolve()
    await settled.promise
    await settledTurn()
    expect(await freshRepository().listDocuments()).toEqual([saved.document])
    expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
    expect(mockReadBytes).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
  } finally { release.resolve(); await host.idle(); await settledTurn() }
})

it('cancels then deletes an actual knowledge item across canonical and local indexes and removes its cross-page reference', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  expect(indexedChunks(saved.document.id)).toHaveLength(1)
  await deleteDialog(screen, saved.document.title)
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.cancel' }))
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  expect(indexedChunks(saved.document.id)).toHaveLength(1)
  await deleteDialog(screen, saved.document.title)
  await confirmDelete(screen)
  await waitFor(() => expect(screen.getByText('contextPanel.noKnowledgeFiles')).toBeTruthy())
  expect(await freshRepository().listDocuments()).toEqual([])
  expect(await freshRepository().listChunks(saved.document.id)).toEqual([])
  expect(host.native.prepare('SELECT count(*) AS count FROM chunk_embeddings').get().count).toBe(0)
  expect(host.native.prepare('SELECT count(*) AS count FROM colbert_embeddings').get().count).toBe(0)
  expect(host.native.prepare('SELECT count(*) AS count FROM raptor_nodes').get().count).toBe(0)
  expect(host.native.prepare('SELECT count(*) AS count FROM graph_entities').get().count).toBe(0)
  expect(host.native.prepare('SELECT count(*) AS count FROM indexing_jobs').get().count).toBe(0)
  expect((await loadCapabilityReferenceCatalog()).knowledge).toEqual([])
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
})

it('refuses an actual same-timestamp knowledge deletion after dialog review before touching its local index records', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await deleteDialog(screen, saved.document.title)
  const changed = { ...saved.document, sourceUri: 'Changed provenance after review' }
  await knowledgeRepository.saveDocument(changed, await knowledgeRepository.listChunks(saved.document.id))
  const before = indexedChunks(saved.document.id)
  const baseline = writes('DELETE FROM chunk_embeddings').length
  await confirmDelete(screen)
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  expect(await freshRepository().listDocuments()).toEqual([changed])
  expect(indexedChunks(saved.document.id)).toEqual(before)
  expect(writes('DELETE FROM chunk_embeddings')).toHaveLength(baseline)
})

it('retires an open actual knowledge deletion dialog on unmount and retains canonical chunks and local indexes', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const before = indexedChunks(saved.document.id)
  await deleteDialog(screen, saved.document.title)
  await screen.unmount()
  await settledTurn()
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  expect(indexedChunks(saved.document.id)).toEqual(before)
})

it('cancels an actual knowledge clear then removes only its reviewed document and retains a new unseen indexed document', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await clearDialog(screen, 'contextPanel.knowledgeCount:1')
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'common.cancel' }))
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
  await clearDialog(screen, 'contextPanel.knowledgeCount:1')
  await importKnowledgePlainText('Unseen indexed notes', 'Unseen local knowledge remains retained.', undefined, {
    signal: new AbortController().signal, settings: useSettingsStore.getState().settings,
  })
  const unseen = (await freshRepository().listDocuments()).find(document => document.id !== saved.document.id)!
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.clear' }))
  await ready(screen, unseen.title)
  expect(await freshRepository().listDocuments()).toEqual([unseen])
  expect(await freshRepository().listChunks(saved.document.id)).toEqual([])
  expect(indexedChunks(unseen.id)).toHaveLength(1)
  expect((await loadCapabilityReferenceCatalog()).knowledge).toEqual([{ value: unseen.id, label: unseen.title }])
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
})

it('refuses a stale actual knowledge clear without removing the reviewed canonical document or its indexes', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await clearDialog(screen, 'contextPanel.knowledgeCount:1')
  const changed = { ...saved.document, title: 'Concurrent reviewed document owner' }
  await knowledgeRepository.saveDocument(changed, await knowledgeRepository.listChunks(saved.document.id))
  const before = indexedChunks(saved.document.id)
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.clear' }))
  await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  await ready(screen, changed.title)
  expect(await freshRepository().listDocuments()).toEqual([changed])
  expect(indexedChunks(saved.document.id)).toEqual(before)
})

it('blocks actual file import after an initial SQL catalog failure until explicit retry without opening the picker', async () => {
  const saved = await seed()
  let fail = true
  host.hooks.beforeSql = async source => {
    if (fail && isKnowledgeCatalogRead(source)) { fail = false; throw new Error('Initial catalog unavailable') }
  }
  const screen = await managementScreen('knowledge')
  await waitFor(() => expect(screen.getByText('settingsSubsystem.loadFailed')).toBeTruthy())
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await ready(screen, saved.document.title)
  const add = screen.queryByLabelText('contextExperience.addKnowledge')
  if (add && !add.props.accessibilityState.expanded) await fireEvent.press(add)
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
  expect(await freshRepository().listDocuments()).toEqual([saved.document])
})

it('keeps actual import admission closed while the first nonempty SQL catalog read is still outstanding', async () => {
  const saved = await seed()
  const entered = deferred<void>()
  const release = deferred<void>()
  host.hooks.beforeSql = async source => {
    if (isKnowledgeCatalogRead(source)) { entered.resolve(); await release.promise }
  }
  const screen = await managementScreen('knowledge')
  try {
    await entered.promise
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
    expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
    release.resolve()
    await ready(screen, saved.document.title)
    const add = screen.queryByLabelText('contextExperience.addKnowledge')
    if (add && !add.props.accessibilityState.expanded) await fireEvent.press(add)
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
    expect(await freshRepository().listDocuments()).toEqual([saved.document])
  } finally { release.resolve(); await host.idle() }
})

it('retains partial actual pending-memory persistence behind failed catalog readback and retries only the read before reopening batch admission', async () => {
  const saved = await seedPendingQueue()
  const screen = await managementScreen()
  await ready(screen, saved.imported.content)
  await reviewQueue(screen)
  await fireEvent.press(screen.getByLabelText('contextPanel.confirmPendingMemoriesTitle:2'))
  const changed = await knowledgeRepository.saveMemory({ ...saved.modeled, sourceDetail: 'Concurrent pending provenance' })
  let fail = true
  host.hooks.beforeSql = async source => {
    if (fail && source.includes('FROM memories WHERE status')) { fail = false; throw new Error('Partial batch readback unavailable') }
  }
  await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'contextPanel.confirmPendingMemories:2' }))
  await waitFor(() => expect(screen.getByText('settingsSubsystem.loadFailed')).toBeTruthy())
  expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy()
  expect(screen.queryByText('settingsSubsystem.operationReadbackFailed')).toBeNull()
  expect(screen.queryByText('contextPanel.pendingMemoriesConfirmed:2')).toBeNull()
  expect(await persistedMemory(saved.imported.id)).toMatchObject({ status: 'active' })
  expect(await persistedMemory(saved.modeled.id)).toEqual(changed)
  const before = writes('INSERT INTO memories').length
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await ready(screen, changed.content)
  expect(writes('INSERT INTO memories')).toHaveLength(before)
  expect(itemRow(screen, changed.content).getByLabelText('contextPanel.confirmMemory')).toBeTruthy()
})

it('keeps actual file import readback debt through a second failed catalog retry without reselecting or reimporting its committed document', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  selectedFile('File remains committed when acknowledgment cannot be read.')
  let written = false
  let failReadback = true
  host.hooks.afterSql = async source => {
    if (source.includes('UPDATE knowledge_documents SET status')) written = true
  }
  host.hooks.beforeSql = async source => {
    if (written && failReadback && isKnowledgeCatalogRead(source)) {
      failReadback = false
      throw new Error('File catalog readback remains unavailable')
    }
  }
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  await waitFor(() => expect(screen.getByText('settingsSubsystem.operationReadbackFailed')).toBeTruthy())
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
  expect(failReadback).toBe(false)
  const documents = await freshRepository().listDocuments()
  expect(documents).toHaveLength(2)
  failReadback = true
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await waitFor(() => expect(failReadback).toBe(false))
  await waitFor(() => expect(screen.getByText('settingsSubsystem.loadFailed')).toBeTruthy())
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
  await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
  expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await ready(screen, 'Reviewed notes.md')
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
  expect(await freshRepository().listDocuments()).toEqual(documents)
  expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy()
})

it('cancels actual file reading without releasing admission before the owned native read settles and its copy is cleaned', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('Cancelled during actual bounded text reading.')
  const entered = deferred<void>()
  const release = deferred<void>()
  mockReadBytes.mockImplementation(async selected => {
    expect(selected).toBe(uri)
    entered.resolve(); await release.promise
    return new TextEncoder().encode('Cancelled selected text')
  })
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
    await entered.promise
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.cancelKnowledgeImport' }))
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'contextPanel.cancellingKnowledgeImport' })).toBeDisabled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    release.resolve()
    await waitFor(() => expect(screen.getByText('contextPanel.knowledgeImportCancelled')).toBeTruthy())
    expect(await freshRepository().listDocuments()).toEqual([saved.document])
    expect(screen.queryByText('contextPanel.knowledgeImportSaved')).toBeNull()
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
  } finally { release.resolve(); await host.idle(); await settledTurn() }
})

it.each([false, true])('confirms a saved file hidden by the current filter when cancellation reaches cleanup (retry: %s)', async retry => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await fireEvent.changeText(screen.getByLabelText('contextPanel.knowledgeFilter'), saved.document.title)
  const uri = selectedFile('The file was indexed before cancellation.')
  const before = writes('INSERT INTO knowledge_documents').length
  const entered = deferred<void>()
  const release = deferred<void>()
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async selected => {
    expect(selected).toBe(uri)
    entered.resolve(); await release.promise
  })
  const importButton = () => screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })
  try {
    await fireEvent.press(importButton())
    await entered.promise
    const documents = await freshRepository().listDocuments()
    const added = documents.find(item => item.id !== saved.document.id)!
    expect(added).toMatchObject({ title: 'Reviewed notes.md', status: 'ready', chunkCount: 1 })
    expect(await freshRepository().listChunks(added.id)).toHaveLength(1)
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.cancelKnowledgeImport' }))
    expect(importButton()).toBeDisabled()
    expect(screen.queryByText('contextPanel.knowledgeImportSaved')).toBeNull()
    let failReadback = retry
    host.hooks.beforeSql = async source => {
      if (failReadback && isKnowledgeCatalogRead(source)) {
        failReadback = false
        throw new Error('Catalog unavailable')
      }
    }
    release.resolve()
    if (retry) {
      await waitFor(() => expect(page(screen).getByText('contextPanel.knowledgeImportUnverified')).toBeTruthy())
      expect(screen.queryByText('contextPanel.knowledgeImportSaved')).toBeNull()
      expect(importButton()).toBeDisabled()
      await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
    }
    await waitFor(() => expect(importButton()).not.toBeDisabled())
    expect(screen.getByText('contextPanel.knowledgeImportSaved')).toBeTruthy()
    expect(screen.queryByText('contextPanel.knowledgeUpdated')).toBeNull()
    expect(screen.queryByText('contextPanel.knowledgeImportCancelled')).toBeNull()
    expect(screen.queryByText('contextPanel.knowledgeImportNeedsIndex')).toBeNull()
    expect(screen.queryByText('contextPanel.knowledgeImportUnverified')).toBeNull()
    expect(screen.getByLabelText('contextPanel.knowledgeFilter')).toHaveProp('value', saved.document.title)
    expect(screen.queryByText(added.title)).toBeNull()
    expect(await freshRepository().listDocuments()).toEqual(documents)
    expect(writes('INSERT INTO knowledge_documents')).toHaveLength(before + 1)
    expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1)
    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  } finally { release.resolve(); await host.idle(); await settledTurn() }
})

it('does not release an actual successful file import until owned native-copy cleanup settles', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  const uri = selectedFile('Committed file awaiting owned cleanup.')
  const entered = deferred<void>()
  const release = deferred<void>()
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async selected => {
    expect(selected).toBe(uri)
    entered.resolve(); await release.promise
  })
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' }))
    await entered.promise
    expect(await freshRepository().listDocuments()).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
    expect(screen.queryByText('contextPanel.knowledgeUpdated')).toBeNull()
    await removal(screen, { type: 'GO_BACK', source: 'owned-cleanup-route' })
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
    release.resolve()
    await waitFor(() => expect(screen.getByText('contextPanel.knowledgeUpdated')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  } finally { release.resolve(); await host.idle(); await settledTurn() }
})

it('keeps actual cancelled-import readback debt after its adapter settles and retries only catalog read before admitting new work', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await pasteDraft(screen)
  const entered = deferred<void>()
  const release = deferred<void>()
  let failReadback = false
  host.hooks.beforeSql = async source => {
    if (source.includes('INSERT INTO chunk_embeddings')) { entered.resolve(); await release.promise }
    if (failReadback && isKnowledgeCatalogRead(source)) {
      failReadback = false
      throw new Error('Cancelled import readback unavailable')
    }
  }
  try {
    await importText(screen)
    await entered.promise
    failReadback = true
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.cancelKnowledgeImport' }))
    release.resolve()
    await waitFor(() => expect(screen.getByText('contextPanel.knowledgeImportCancelled')).toBeTruthy())
    expect(screen.getByText('settingsSubsystem.loadFailed')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
    const recordsBeforeRetry = await freshRepository().listDocuments()
    expect(recordsBeforeRetry).toHaveLength(2)
    expect(recordsBeforeRetry.find(document => document.id !== saved.document.id)?.status).toBe('error')
    const before = writes('INSERT INTO knowledge_documents').length
    await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
    await ready(screen, 'New reviewed notes')
    expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).not.toBeDisabled()
    expect(await freshRepository().listDocuments()).toEqual(recordsBeforeRetry)
    expect(writes('INSERT INTO knowledge_documents')).toHaveLength(before)
    expect(screen.getByLabelText('contextPanel.body').props.value).toBe('New local knowledge without any supplier call.')
  } finally { release.resolve(); await host.idle() }
})

it('preserves the new owner’s actual indexes on a late canonical knowledge deletion conflict', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await deleteDialog(screen, saved.document.title)
  const changed = { ...saved.document, sourceUri: 'Late canonical deletion owner' }
  const readRevision = () => host.native.prepare('SELECT revision FROM knowledge_hybrid_cache_state').get().revision
  const remove = knowledgeRepository.deleteDocument
  let replacementRevision: string | undefined
  const deletion = jest.spyOn(knowledgeRepository, 'deleteDocument').mockImplementationOnce(async (...args) => {
    // A competing import commits after the preflight, before the guarded delete transaction.
    const writer = freshRepository()
    const chunks = await writer.listChunks(changed.id)
    await writer.saveDocument(changed, chunks)
    await synchronizeKnowledgeChunkIndexes(chunks, { embeddingMode: 'local', localEmbeddingModelSource: 'none' })
    replacementRevision = readRevision()
    mockLocalEmbeddingResolution.mockClear()
    return remove(...args)
  })
  try {
    await confirmDelete(screen)
    await waitFor(() => expect(deletion).toHaveBeenCalledTimes(1))
    await expect(deletion.mock.results[0].value).rejects.toMatchObject({ name: 'KnowledgeRepositoryConflictError' })
    await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
  } finally { deletion.mockRestore() }
  expect(replacementRevision).toBeDefined()
  expect(readRevision()).toBe(replacementRevision)
  expect(await freshRepository().listDocuments()).toEqual([changed])
  expect(await freshRepository().listChunks(saved.document.id)).toHaveLength(1)
  expect(indexedChunks(saved.document.id)).toHaveLength(1)
  expect(host.native.prepare('SELECT count(*) AS count FROM colbert_embeddings').get().count).toBeGreaterThan(0)
  expect(host.native.prepare('SELECT count(*) AS count FROM raptor_nodes WHERE documentId = ?').get(saved.document.id).count).toBeGreaterThan(0)
  expect(mockLocalEmbeddingResolution).not.toHaveBeenCalled()
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
})

it('keeps knowledge deletion verifiable when the separate RAG evaluation history is unavailable', async () => {
  const saved = await seed()
  const retained = 'Retained research'
  const imported = await importKnowledgePlainText(retained, 'Keep this independent local source.',
    undefined, { signal: new AbortController().signal, settings: useSettingsStore.getState().settings })
  expect(imported.ok).toBe(true)
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await deleteDialog(screen, saved.document.title)
  const jobReads = () => writes('FROM indexing_jobs').filter(event => event.sql.startsWith('SELECT')).length
  const before = jobReads()
  expect(before).toBeGreaterThan(0)
  expect(writes('FROM rag_evaluation_logs')).toHaveLength(0)
  host.hooks.beforeSql = async source => {
    if (source.includes('FROM rag_evaluation_logs')) throw new Error('Evaluation history unavailable')
  }
  await confirmDelete(screen)
  await waitFor(() => expect(writes('DELETE FROM knowledge_documents')).toHaveLength(1))
  expect((await freshRepository().listDocuments()).map(item => item.title)).toEqual([retained])
  await waitFor(() => expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeEnabled())
  expect(screen.queryByText('settingsSubsystem.operationReadbackFailed')).toBeNull()
  await ready(screen, retained)
  expect(screen.queryByText(saved.document.title)).toBeNull()
  expect(jobReads()).toBeGreaterThan(before)
  await expect(loadRagDebugSnapshot()).rejects.toThrow('Evaluation history unavailable')
})

it('distinguishes an actual canonical knowledge deletion from failed catalog readback and retries no destructive operation', async () => {
  const saved = await seed()
  const screen = await managementScreen('knowledge')
  await ready(screen, saved.document.title)
  await deleteDialog(screen, saved.document.title)
  let deleted = false
  let fail = true
  host.hooks.afterSql = async source => {
    if (source.startsWith('DELETE FROM knowledge_documents')) deleted = true
  }
  host.hooks.beforeSql = async source => {
    if (deleted && fail && isKnowledgeCatalogRead(source)) { fail = false; throw new Error('Deletion catalog readback failed') }
  }
  await confirmDelete(screen)
  await waitFor(() => expect(screen.getByText('settingsSubsystem.operationReadbackFailed')).toBeTruthy())
  expect(await freshRepository().listDocuments()).toEqual([])
  expect(screen.getByRole('button', { name: 'contextPanel.importKnowledgeFile' })).toBeDisabled()
  const before = writes('DELETE FROM knowledge_documents').length
  expect(before).toBe(1)
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await waitFor(() => expect(screen.getByText('contextPanel.noKnowledgeFiles')).toBeTruthy())
  expect(writes('DELETE FROM knowledge_documents')).toHaveLength(before)
  expect(await persistedMemory(saved.pending.id)).toEqual(saved.pending)
})

it('cancels cooperative import preparation without changing durable sources or blocking a fresh local import', async () => {
  await seed()
  const before = await knowledgeRepository.loadSnapshot()
  const controller = new AbortController()
  const prepared = jest.fn()
  const timer = setTimeout(() => controller.abort(), 0)
  try {
    await expect(importKnowledgePlainText('Cancelled preparation', 'The original note remains local。'.repeat(40_000), undefined, {
      signal: controller.signal, settings: useSettingsStore.getState().settings, onDocumentPrepared: prepared,
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(prepared).not.toHaveBeenCalled()
    expect(await freshRepository().loadSnapshot()).toEqual(before)
    await expect(importKnowledgePlainText('Fresh local import', 'A new local source remains searchable.', undefined, {
      signal: new AbortController().signal, settings: useSettingsStore.getState().settings,
    })).resolves.toMatchObject({ ok: true })
    expect((await freshRepository().listDocuments()).map(document => document.title).sort()).toEqual([
      ...before.documents.map(document => document.title), 'Fresh local import',
    ].sort())
  } finally { clearTimeout(timer) }
})

describe('manual memory creation', () => {
  it('adds a user-authored memory to review without enabling memory or invoking a provider', async () => {
    const screen = await managementScreen()
    await ready(screen, 'contextPanel.noMemories')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    expect(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' })).toBeDisabled()
    await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), '  I prefer concise weekly summaries.  ')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' }))
    await ready(screen, 'I prefer concise weekly summaries.')
    const saved = await freshRepository().listMemories()
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      content: 'I prefer concise weekly summaries.', status: 'pending', sourceKind: 'manual',
      scope: { kind: 'user', id: 'local-user' }, sensitivity: 'normal', sourceMessageIds: [],
    })
    expect(useSettingsStore.getState().settings.memoryEnabled).toBe(false)
    expect(screen.queryByLabelText('contextPanel.manualMemoryContent')).toBeNull()
    const searchable = await freshRepository().searchMemories({
      query: 'weekly summaries', limit: 5, statuses: ['pending'], scopes: [{ kind: 'user', id: 'local-user' }],
    })
    expect(searchable.map(item => item.id)).toEqual([saved[0].id])
    expect(await freshRepository().searchMemories({
      query: 'weekly summaries', limit: 5, statuses: ['active'], scopes: [saved[0].scope],
    })).toEqual([])
    await fireEvent.press(itemRow(screen, saved[0].content).getByLabelText('contextPanel.confirmMemory'))
    await waitFor(() => expect(itemRow(screen, saved[0].content).getByLabelText('contextPanel.disableMemory')).toBeTruthy())
    expect(await persistedMemory(saved[0].id)).toMatchObject({ status: 'active', sourceKind: 'manual' })
    expect(useSettingsStore.getState().settings.memoryEnabled).toBe(false)
  })

  it('guards an unsaved manual memory when leaving and does not persist a declined draft', async () => {
    const screen = await managementScreen()
    await ready(screen, 'contextPanel.noMemories')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'Keep this draft local until I save.')
    await removal(screen, { type: 'GO_BACK', source: 'manual-memory-route' })
    await waitFor(() => expect(screen.getByText('settingsWorkspace.discardTitle')).toBeTruthy())
    await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'settingsWorkspace.keepEditing' }))
    expect(screen.getByLabelText('contextPanel.manualMemoryContent').props.value).toBe('Keep this draft local until I save.')
    expect(await freshRepository().listMemories()).toEqual([])
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
  })

  it('keeps a failed draft and reuses its creation ID only after an explicit retry', async () => {
    const screen = await managementScreen()
    await ready(screen, 'contextPanel.noMemories')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'Retry this exact local memory.')
    const save = jest.spyOn(knowledgeRepository, 'saveMemory').mockRejectedValueOnce(new Error('Storage unavailable'))
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' }))
      await waitFor(() => expect(page(screen).getByText('settingsSubsystem.operationFailed')).toBeTruthy())
      await waitFor(() => expect(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' })).not.toBeDisabled())
      expect(screen.getByLabelText('contextPanel.manualMemoryContent').props.value).toBe('Retry this exact local memory.')
      expect(await freshRepository().listMemories()).toEqual([])
      expect(save).toHaveBeenCalledTimes(1)
      await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' }))
      await ready(screen, 'Retry this exact local memory.')
      expect(save).toHaveBeenCalledTimes(2)
      expect(save.mock.calls[1][0].id).toBe(save.mock.calls[0][0].id)
      expect(await freshRepository().listMemories()).toHaveLength(1)
    } finally { save.mockRestore() }
  })

  it('reads back a committed creation with a lost receipt instead of saving a duplicate', async () => {
    const screen = await managementScreen()
    await ready(screen, 'contextPanel.noMemories')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'Keep the acknowledged local memory.')
    const original = knowledgeRepository.saveMemory
    const save = jest.spyOn(knowledgeRepository, 'saveMemory').mockImplementationOnce(async (...args) => {
      await original(...args)
      throw new Error('Creation receipt was lost')
    })
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' }))
      await ready(screen, 'Keep the acknowledged local memory.')
      expect(screen.queryByLabelText('contextPanel.manualMemoryContent')).toBeNull()
      expect(await freshRepository().listMemories()).toHaveLength(1)
      expect(save).toHaveBeenCalledTimes(1)
    } finally { save.mockRestore() }
  })

  it('refuses create-only writes and retries without changing a memory that was reviewed meanwhile', async () => {
    const draft = createManualMemoryDraft('Prefer morning updates.')
    const signal = new AbortController().signal
    await saveManualMemory(draft, signal)
    const created = (await freshRepository().listMemories())[0]
    await knowledgeRepository.updateMemoryStatus(created.id, 'active')
    const active = (await freshRepository().listMemories())[0]
    await expect(knowledgeRepository.saveMemory({ ...created, content: 'Never overwrite the reviewed content.' }, { createOnly: true }))
      .rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
    await saveManualMemory(draft, signal)
    expect(await freshRepository().listMemories()).toEqual([active])
    expect((await freshRepository().searchMemories({
      query: 'morning', limit: 5, statuses: ['active'], scopes: [active.scope],
    })).map(item => item.id)).toEqual([active.id])
  })

  it('retries only the catalog after a successful creation cannot be read back', async () => {
    const screen = await managementScreen()
    await ready(screen, 'contextPanel.noMemories')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'Read this saved memory back.')
    let written = false, fail = true
    host.hooks.afterSql = async source => { if (source.includes('INSERT INTO memories')) written = true }
    host.hooks.beforeSql = async source => {
      if (written && fail && source.includes('FROM memories WHERE status')) { fail = false; throw new Error('Catalog read unavailable') }
    }
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' }))
    await waitFor(() => expect(screen.getByText('settingsSubsystem.operationReadbackFailed')).toBeTruthy())
    expect(screen.queryByLabelText('contextPanel.manualMemoryContent')).toBeNull()
    expect(await freshRepository().listMemories()).toHaveLength(1)
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'Another draft must wait.')
    expect(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' })).toBeDisabled()
    const before = writes('INSERT INTO memories').length
    await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
    await ready(screen, 'Read this saved memory back.')
    expect(writes('INSERT INTO memories')).toHaveLength(before)
    expect(screen.getByLabelText('contextPanel.manualMemoryContent').props.value).toBe('Another draft must wait.')
    expect(screen.getByRole('button', { name: 'contextPanel.saveManualMemory' })).not.toBeDisabled()
  })

  it('confirms discarding a manual draft without creating a memory', async () => {
    const screen = await managementScreen()
    await ready(screen, 'contextPanel.noMemories')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'This is not a saved preference.')
    await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    await waitFor(() => expect(screen.getByText('settingsWorkspace.discardTitle')).toBeTruthy())
    await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'settingsWorkspace.discard' }))
    await waitFor(() => expect(screen.queryByLabelText('contextPanel.manualMemoryContent')).toBeNull())
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    expect(screen.getByLabelText('contextPanel.manualMemoryContent').props.value).toBe('')
    expect(await freshRepository().listMemories()).toEqual([])
  })

  it('deduplicates rapid saves and rolls back an in-flight creation when its owning screen unmounts', async () => {
    const screen = await managementScreen()
    await ready(screen, 'contextPanel.noMemories')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.addMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'The editor owns this pending save.')
    const entered = deferred<void>(), release = deferred<void>()
    host.hooks.beforeSql = async source => {
      if (source.includes('INSERT INTO memories')) { entered.resolve(); await release.promise }
    }
    try {
      const button = screen.getByRole('button', { name: 'contextPanel.saveManualMemory' })
      await fireEvent.press(button)
      await entered.promise
      await fireEvent.press(button)
      expect(screen.getByLabelText('contextPanel.manualMemoryContent').props.editable).toBe(false)
      await screen.unmount()
      release.resolve()
      await host.idle()
      await settledTurn()
      expect(await freshRepository().listMemories()).toEqual([])
      expect(writes('INSERT INTO memories')).toHaveLength(1)
      expect(host.events.some(event => event.sql === 'ROLLBACK')).toBe(true)
    } finally { release.resolve(); await host.idle() }
  })
})

describe('memory text correction', () => {
  it.each(['pending', 'active', 'disabled'] as const)('corrects a %s memory without changing its authority or creating another record', async status => {
    const saved = await knowledgeRepository.saveMemory(memory('correct-me', {
      content: 'I prefer obsolete weekly summaries.', status, sourceKind: 'model', confidence: 0.8,
      scope: { kind: 'conversation', id: 'local-conversation' }, conversationId: 'local-conversation',
      sensitivity: 'sensitive', sourceMessageIds: ['original-message'],
    }))
    const screen = await managementScreen()
    await ready(screen, saved.content)
    await fireEvent.press(itemRow(screen, saved.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    const input = screen.getByLabelText('contextPanel.memoryCorrectionText')
    expect(input.props.value).toBe(saved.content)
    expect(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' })).toBeDisabled()
    await fireEvent.changeText(input, 'I prefer concise monthly summaries.')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
    await ready(screen, 'I prefer concise monthly summaries.')
    const records = await freshRepository().listMemories()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      id: saved.id, content: 'I prefer concise monthly summaries.', status, sourceKind: 'manual',
      scope: saved.scope, conversationId: saved.conversationId, sensitivity: saved.sensitivity,
      sourceMessageIds: saved.sourceMessageIds, createdAt: saved.createdAt,
    })
    expect(records[0].confidence).toBeUndefined()
    expect(useSettingsStore.getState().settings.memoryEnabled).toBe(false)
    expect(screen.queryByLabelText('contextPanel.memoryCorrectionText')).toBeNull()
    expect(await freshRepository().searchMemories({ query: 'obsolete', limit: 5, statuses: [status], scopes: [saved.scope] })).toEqual([])
    expect((await freshRepository().searchMemories({ query: 'concise monthly', limit: 5, statuses: [status], scopes: [saved.scope] })).map(item => item.id)).toEqual([saved.id])
  })

  it('keeps a structured pending correction separate from an active fact with the same new value', async () => {
    const active = await knowledgeRepository.saveMemory(memory('active-fact', { status: 'active', subject: 'User', key: 'color', value: 'Blue' }))
    const pending = await knowledgeRepository.saveMemory(memory('pending-fact', { subject: 'User', key: 'color', value: 'Amber' }))
    const screen = await managementScreen()
    await ready(screen, pending.content)
    await fireEvent.press(itemRow(screen, pending.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    const input = screen.getByLabelText('contextPanel.memoryCorrectionValue')
    expect(input.props.value).toBe('Amber')
    await fireEvent.changeText(input, 'Blue')
    expect(screen.getByTestId('memory-correction-preview')).toHaveTextContent('User · color: Blue')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
    await ready(screen, 'User · color: Blue')
    expect(await persistedMemory(active.id)).toEqual(active)
    expect(await persistedMemory(pending.id)).toMatchObject({ status: 'pending', subject: 'User', key: 'color', value: 'Blue', content: 'User · color: Blue' })
    expect(await freshRepository().listMemories()).toHaveLength(2)
  })

  it('preserves an unsaved correction and refuses to overwrite a record changed elsewhere', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('concurrent-correction'))
    const screen = await managementScreen()
    await ready(screen, saved.content)
    await fireEvent.press(itemRow(screen, saved.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.memoryCorrectionText'), 'My retained local correction.')
    const changed = await freshRepository().saveMemory({ ...saved, content: 'A newer saved correction.' })
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
    await waitFor(() => expect(page(screen).getByText('settingsWorkspace.conflict')).toBeTruthy())
    expect(screen.getByLabelText('contextPanel.memoryCorrectionText').props.value).toBe('My retained local correction.')
    expect(await persistedMemory(saved.id)).toEqual(changed)
    expect(screen.getByText('contextPanel.memoryCorrectionChanged')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' })).toBeDisabled()
  })

  it('retains a failed correction for explicit retry without changing the original memory', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('failed-correction'))
    const screen = await managementScreen()
    await ready(screen, saved.content)
    await fireEvent.press(itemRow(screen, saved.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.memoryCorrectionText'), 'Retry this correction.')
    let fail = true
    host.hooks.beforeSql = async source => {
      if (fail && source.includes('INSERT INTO memory_fts')) { fail = false; throw new Error('Index write unavailable') }
    }
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
    await waitFor(() => expect(page(screen).getByText('settingsSubsystem.operationFailed')).toBeTruthy())
    expect(screen.getByLabelText('contextPanel.memoryCorrectionText').props.value).toBe('Retry this correction.')
    expect(await persistedMemory(saved.id)).toEqual(saved)
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
    await ready(screen, 'Retry this correction.')
    expect(await freshRepository().listMemories()).toHaveLength(1)
  })

  it('does not replay a correction after a committed write loses its receipt', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('uncertain-correction'))
    const screen = await managementScreen()
    await ready(screen, saved.content)
    await fireEvent.press(itemRow(screen, saved.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.memoryCorrectionText'), 'Saved before the receipt was lost.')
    const original = knowledgeRepository.updateMemoryText
    const update = jest.spyOn(knowledgeRepository, 'updateMemoryText').mockImplementationOnce(async (...args) => {
      await original(...args)
      throw new Error('Receipt unavailable')
    })
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
      await waitFor(() => expect(screen.getByText('contextPanel.memoryCorrectionChanged')).toBeTruthy())
      expect(await persistedMemory(saved.id)).toMatchObject({ content: 'Saved before the receipt was lost.' })
      expect(screen.getByLabelText('contextPanel.memoryCorrectionText').props.value).toBe('Saved before the receipt was lost.')
      await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
      expect(update).toHaveBeenCalledTimes(1)
    } finally { update.mockRestore() }
  })

  it('does not replay a successful correction when catalog readback fails', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('correction-readback'))
    const screen = await managementScreen()
    await ready(screen, saved.content)
    await fireEvent.press(itemRow(screen, saved.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.memoryCorrectionText'), 'Read this corrected memory back.')
    let written = false, fail = true
    host.hooks.afterSql = async source => { if (source.includes('INSERT INTO memories')) written = true }
    host.hooks.beforeSql = async source => {
      if (written && fail && source.includes('FROM memories WHERE status')) { fail = false; throw new Error('Catalog read unavailable') }
    }
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
    await waitFor(() => expect(screen.getByText('settingsSubsystem.operationReadbackFailed')).toBeTruthy())
    expect(screen.queryByLabelText('contextPanel.memoryCorrectionText')).toBeNull()
    expect(await persistedMemory(saved.id)).toMatchObject({ content: 'Read this corrected memory back.' })
    const before = writes('INSERT INTO memories').length
    await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
    await ready(screen, 'Read this corrected memory back.')
    expect(writes('INSERT INTO memories')).toHaveLength(before)
    expect(await freshRepository().listMemories()).toHaveLength(1)
  })

  it('protects a correction across filtering and declined navigation, and only discards it after confirmation', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('unsaved-correction'))
    const screen = await managementScreen()
    await ready(screen, saved.content)
    await fireEvent.press(itemRow(screen, saved.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.memoryCorrectionText'), 'Keep this unsaved correction.')
    await fireEvent.changeText(screen.getByTestId('memory-search'), 'no matching saved memory')
    expect(screen.getByLabelText('contextPanel.memoryCorrectionText').props.value).toBe('Keep this unsaved correction.')
    await removal(screen, { type: 'GO_BACK', source: 'memory-correction-route' })
    await waitFor(() => expect(screen.getByText('settingsWorkspace.discardTitle')).toBeTruthy())
    await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'settingsWorkspace.keepEditing' }))
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
    expect(screen.getByLabelText('contextPanel.memoryCorrectionText').props.value).toBe('Keep this unsaved correction.')
    await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    await waitFor(() => expect(screen.getByText('settingsWorkspace.discardTitle')).toBeTruthy())
    await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'settingsWorkspace.discard' }))
    await waitFor(() => expect(screen.queryByLabelText('contextPanel.memoryCorrectionText')).toBeNull())
    expect(await persistedMemory(saved.id)).toEqual(saved)
  })

  it('deduplicates rapid correction saves and rolls back when the owning editor unmounts', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('owned-correction'))
    const screen = await managementScreen()
    await ready(screen, saved.content)
    await fireEvent.press(itemRow(screen, saved.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    await fireEvent.changeText(screen.getByLabelText('contextPanel.memoryCorrectionText'), 'Do not save this abandoned correction.')
    const entered = deferred<void>(), release = deferred<void>()
    host.hooks.beforeSql = async source => {
      if (source.includes('INSERT INTO memories')) { entered.resolve(); await release.promise }
    }
    try {
      const button = screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' })
      await fireEvent.press(button)
      await entered.promise
      await fireEvent.press(button)
      expect(screen.getByLabelText('contextPanel.memoryCorrectionText').props.editable).toBe(false)
      await screen.unmount()
      release.resolve()
      await host.idle()
      await settledTurn()
      expect(await persistedMemory(saved.id)).toEqual(saved)
      expect(writes('INSERT INTO memories')).toHaveLength(2) // seed plus the rolled-back correction
      expect(host.events.some(event => event.sql === 'ROLLBACK')).toBe(true)
    } finally { release.resolve(); await host.idle() }
  })

  it('refreshes search text and retires old retrieval hits while preserving structured identity and validity', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('indexed-correction', {
      content: 'I prefer obsolete choices.', status: 'active', subject: 'User', key: 'color', value: 'Obsolete',
      sourceKind: 'model', sourceDetail: 'old model inference', confidence: 0.9,
      validFrom: 100, validUntil: Date.now() + 60_000,
    }))
    const hits = await knowledgeRepository.searchMemories({ query: 'Obsolete', limit: 5, statuses: ['active'], scopes: [saved.scope] })
    expect(hits).toHaveLength(1)
    const corrected = await knowledgeRepository.updateMemoryText(saved.id, 'Turquoise', { expectedMemory: saved })
    expect(corrected).toMatchObject({
      id: saved.id, content: 'User · color: Turquoise', value: 'Turquoise', subject: 'User', key: 'color',
      status: 'active', validFrom: saved.validFrom, validUntil: saved.validUntil, sourceKind: 'manual',
    })
    expect(corrected.lastHitAt).toBeUndefined()
    expect(corrected.sourceDetail).toBeUndefined()
    expect(corrected.confidence).toBeUndefined()
    expect(corrected.lastConfirmedAt).toBeGreaterThan(saved.updatedAt)
    expect(await knowledgeRepository.filterCurrentContextHits({ memoryHits: hits, ftsHits: [] })).toEqual({ memoryHits: [], ftsHits: [] })
    expect(await knowledgeRepository.searchMemories({ query: 'Obsolete', limit: 5, statuses: ['active'], scopes: [saved.scope] })).toEqual([])
    expect((await knowledgeRepository.searchMemories({ query: 'Turquoise', limit: 5, statuses: ['active'], scopes: [saved.scope] })).map(item => item.id)).toEqual([saved.id])
  })

  it('uses a UI correction in the next real local chat retrieval instead of reusing the old fact', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('chat-correction', {
      content: 'My favorite color is Obsolete.', status: 'active', subject: 'User', key: 'favorite color', value: 'Obsolete',
    }))
    const chat: Conversation = {
      id: 'local-memory-chat', title: 'Favorite color', messages: [], providerId: null, model: null,
      systemPrompt: '', temperature: 0.7, maxTokens: 512, createdAt: 1, updatedAt: 1,
    }
    const settings = { ...useSettingsStore.getState().settings, memoryEnabled: true, knowledgeEnabled: false }
    const retrieve = () => retrieveConversationKnowledgeContext(chat, {
      id: 'memory-question', role: 'user', content: 'favorite color', timestamp: 1, status: 'done',
    }, undefined, { settings, recordRagEvaluation: false })
    const screen = await managementScreen()
    await ready(screen, saved.content)
    await fireEvent.press(itemRow(screen, saved.content).getByRole('button', { name: 'contextPanel.editMemory' }))
    expect((await retrieve()).prompt).toContain('Obsolete')
    await fireEvent.changeText(screen.getByLabelText('contextPanel.memoryCorrectionValue'), 'Turquoise')
    await fireEvent.press(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' }))
    await ready(screen, 'User · favorite color: Turquoise')
    const next = await retrieve()
    expect(next.sources).toHaveLength(1)
    expect(next.sources[0]).toMatchObject({ id: saved.id, type: 'memory', content: 'User · favorite color: Turquoise' })
    expect(next.prompt).toContain('Turquoise')
    expect(next.prompt).not.toContain('Obsolete')
    expect(next.sources[0].sourceReason).toContain('source=manual')
  })

  it.each(['', '   ', 'x'.repeat(4001)])('rejects invalid correction text without changing storage (%#)', async text => {
    const saved = await knowledgeRepository.saveMemory(memory('invalid-correction'))
    await expect(knowledgeRepository.updateMemoryText(saved.id, text, { expectedMemory: saved })).rejects.toMatchObject({ name: 'KnowledgeRepositoryDataError' })
    expect(await persistedMemory(saved.id)).toEqual(saved)
  })

  it('validates the structured preview length and refuses deleted or superseded memories', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('structured-limit', { subject: 'User', key: 'color', value: 'Old' }))
    await expect(knowledgeRepository.updateMemoryText(saved.id, 'x'.repeat(4000), { expectedMemory: saved })).rejects.toMatchObject({ name: 'KnowledgeRepositoryDataError' })
    expect(await persistedMemory(saved.id)).toEqual(saved)
    await knowledgeRepository.deleteMemory(saved.id)
    await expect(knowledgeRepository.updateMemoryText(saved.id, 'Never resurrect', { expectedMemory: saved })).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
    const historical = await knowledgeRepository.saveMemory(memory('historical-correction', { status: 'superseded' }))
    await expect(knowledgeRepository.updateMemoryText(historical.id, 'Never rewrite history', { expectedMemory: historical })).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
    expect(await persistedMemory(historical.id)).toEqual(historical)
  })

  it('captures the reviewed record before waiting for database admission', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('queued-correction'))
    const expected = { ...saved, scope: { ...saved.scope }, sourceMessageIds: [...saved.sourceMessageIds] }
    const changed = await knowledgeRepository.saveMemory({ ...saved, content: 'A newer queued value.' })
    const entered = deferred<void>(), release = deferred<void>()
    const queued = createSqliteKnowledgeRepository({ get: async () => { entered.resolve(); await release.promise; return host.database } })
    const pending = queued.updateMemoryText(saved.id, 'Do not overwrite newer work.', { expectedMemory: expected })
    const rejected = expect(pending).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
    try {
      await entered.promise
      Object.assign(expected, changed)
      release.resolve()
      await rejected
      expect(await persistedMemory(saved.id)).toEqual(changed)
    } finally { release.resolve(); await pending.catch(() => undefined) }
  })

  it('does not open storage for an already cancelled correction', async () => {
    const saved = await knowledgeRepository.saveMemory(memory('cancelled-correction'))
    let opens = 0
    const unopened = createSqliteKnowledgeRepository({ get: async () => { opens += 1; return host.database } })
    const controller = new AbortController()
    controller.abort()
    await expect(unopened.updateMemoryText(saved.id, 'Do not start this correction.', { expectedMemory: saved, signal: controller.signal })).rejects.toThrow()
    expect(opens).toBe(0)
    expect(await persistedMemory(saved.id)).toEqual(saved)
  })
})

describe.each(CANONICAL_THEME_IDS)('actual %s knowledge/memory host controls', family => {
  it.each(['light', 'dark'] as const)('preserves nonempty catalogs, paused defaults and the actual %s unsaved dialog without persistence', async theme => {
    useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, themeId: family, theme } })
    originalSettings = JSON.stringify(useSettingsStore.getState().settings)
    records.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, originalSettings)
    originalRecords = [...records]
    const saved = await seed()
    const memoryScreen = await managementScreen()
    await ready(memoryScreen, saved.pending.content)
    expect(memoryScreen.getByTestId('memory-lifecycle-summary')).toBeTruthy()
    expect(memoryScreen.getByText('settingsSubsystem.paused')).toBeTruthy()
    await memoryScreen.unmount()
    const screen = await managementScreen('knowledge')
    await ready(screen, saved.document.title)
    await pasteDraft(screen)
    await removal(screen, { type: 'GO_BACK', source: 'theme-knowledge-route' })
    await waitFor(() => expect(screen.getByText('settingsWorkspace.discardTitle')).toBeTruthy())
    await fireEvent.press(dialogPanel(screen).getByRole('button', { name: 'settingsWorkspace.keepEditing' }))
    await waitFor(() => expect(screen.queryByText('settingsWorkspace.discardTitle')).toBeNull())
    expect(screen.getByLabelText('contextPanel.body').props.value).toBe('New local knowledge without any supplier call.')
    expect(await freshRepository().listDocuments()).toEqual([saved.document])
    expect(mockNavigationDispatch).not.toHaveBeenCalled()
  })
})
