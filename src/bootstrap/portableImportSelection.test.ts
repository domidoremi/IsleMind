import { act, fireEvent, render } from '@testing-library/react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createElement, useState } from 'react'
import { TextInput } from 'react-native'
import { COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS, useComposerDraftPersistence } from '@/components/chat/useComposerDraftPersistence'
import { importPortableApplicationDataWithRecovery, recoverInterruptedPortableImport, withSettledPortableImport, type PortableApplicationImportPlan } from './portableImportRecovery'
import { asAssistantRunId, asContextSnapshotId, type PortableImportRecoveryEnvelopeV1, type ProcessTrace } from '@/core'
import { createAgentDefinition, createAssistantConversationWorkspaceWritebackRecoveryRuntime, createSqliteAgentDefinitionRepository, createSqliteAssistantRunPersistence } from '@/modules/assistant-runtime'
import { ConversationRepositoryDataError, createConversationComposerDraftPersistence, createSqliteConversationRepository, type ConversationStorePersistencePort } from '@/modules/conversations'
import { createPortableBackupEnvelope, createPortableDataApplication, createPortableDataPayloadRuntime, type PortableDataExportPayload } from '@/modules/data-management'
import {
  createSqliteUsagePortableSnapshotRepository, createSqliteUsageRecordRepository, LEGACY_CONVERSATION_USAGE_IMPORT,
  LEGACY_USAGE_PORTABLE_SNAPSHOT_SCHEMA, USAGE_RECORD_SCHEMA, type UsagePortableSnapshot, type UsagePortableSnapshotRepository, type UsageRecord,
} from '@/modules/diagnostics'
import { createSqliteDocumentRepository, DocumentConflictError, SAVED_DOCUMENT_SCHEMA, type DocumentRepository, type SavedDocument } from '@/modules/documents'
import { createSqliteAgentTaskExecutionPlanRepository } from '@/modules/tasks'
import { createPortableKnowledgeSnapshotService, createSqliteKnowledgeHybridIndex, createSqliteKnowledgeRepository, KNOWLEDGE_CHUNK_RECORD_SCHEMA, KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, KnowledgeSnapshotConflictError, type KnowledgeChunkRecord, type KnowledgeDocumentRecord, type KnowledgeMemoryWrite } from '@/modules/knowledge'
import {
  createProviderCompactStateRepository, createProviderCompactUsageStore, createProviderHealthRepository,
  PROVIDER_HEALTH_STORAGE_KEY, providerRetryAfterRemainingMs, recordProviderFailure, retireProviderEndpointRetryState,
  trackProviderRetryAfter,
} from '@/modules/providers'
import {
  cloneCanonicalTavernSnapshot, createChatWorkspaceReviewRuntime, createEmptyTavernSnapshot,
  createSqliteChatWorkspaceReviewScopePort, createSqliteTavernWorkspaceRepository,
  createTavernPortableWorkspaceImportRuntime, createTavernWorkspaceApplication, createTavernWorkspacePersistence,
  MAX_TAVERN_WORKSPACE_SCOPES, tavernSnapshotCodec, upsertTavernCharacter, upsertTavernPendingWriteback, upsertTavernRelationshipMemory,
} from '@/modules/workspaces'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { PORTABLE_IMPORT_RECOVERY_BLOB_STORAGE_KEY_PREFIX, PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY } from '@/platform/storage/portableImportRecoveryStore'
import {
  bindConversationComposerDraftPersistence, loadDeferredConversationComposerDraft, releaseConversationComposerDraftPersistence,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'
import {
  bindConversationStorePersistence, CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR, releaseConversationStorePersistence, renameConversationRecord,
  saveConversationRecord, saveConversationUserTurn,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { Attachment, Conversation } from '@/types/chatContracts'
import type { McpServerConfig } from '@/types/mcpContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { SkillDefinition } from '@/types/skillContracts'
import { saveProviderHealthRecords } from './providerHealthRepository'

const mockRecords = new Map<string, string>()
const mockSecureRecords = new Map<string, string>()
const mockRawWrites = jest.fn()
const mockBeforeEnvelopeWrite = jest.fn<void | Promise<void>, [PortableImportRecoveryEnvelopeV1]>()
const mockBeforeRecoveryRemove = jest.fn<void, [string]>()
const mockConversationWrite = jest.fn()
const mockPruneHistoryPins = jest.fn<Promise<void>, []>()
const mockKnowledgeWrite = jest.fn()
const mockClearAllCompactStates = jest.fn<Promise<void>, []>()
const mockClearCompactUsageRecords = jest.fn<void, []>()
const mockClearRuntimeLog = jest.fn<Promise<void>, []>()
const mockBeforeKnowledgeReplacement = jest.fn<Promise<void>, []>()
const mockBeforeUsageReplacement = jest.fn<Promise<void>, []>()
const mockDocumentWrite = jest.fn<ReturnType<DocumentRepository['replaceSnapshot']>, Parameters<DocumentRepository['replaceSnapshot']>>()
type WorkspaceRecoveryPorts = Pick<typeof import('./tavernWorkspace'),
  'matchesTavernRestoreSourceRevision' | 'resolvePortableTavernWorkspaceBackupId' | 'importPortableTavernWorkspaceState' |
  'restorePortableTavernWorkspaceBackup' | 'cleanupPortableTavernWorkspaceBackup'>
let mockKnowledge = { memories: [], documents: [{ id: 'unselected-knowledge', updatedAt: 10 }], chunks: [] }
let mockConversations = [{ id: 'unselected-chat', updatedAt: 10 }]
let mockDocuments: SavedDocument[] = []
let mockSqlite: SqliteDatabase | undefined
let mockSqliteAgents: ReturnType<typeof createSqliteAgentDefinitionRepository> | undefined
let mockSqliteConversations: ReturnType<typeof createSqliteConversationRepository> | undefined
let mockSqliteKnowledge: ReturnType<typeof createSqliteKnowledgeRepository> | undefined
let mockPortableKnowledge: ReturnType<typeof createPortableKnowledgeSnapshotService> | undefined
let mockUsage: UsagePortableSnapshotRepository | undefined
let mockWorkspaceRecovery: WorkspaceRecoveryPorts | undefined

jest.mock('@/platform/storage', () => ({
  applySqliteMigrations: jest.requireActual('@/platform/storage/expoSqliteDatabase').applySqliteMigrations,
  createExpoSqliteDatabaseProvider: () => ({ get: async () => {
    if (!mockSqlite) throw new Error('SQLite fixture is not open.')
    return mockSqlite
  } }),
  createSqlitePortableImportRecoveryBlobStorage: () => ({}),
  createAsyncStoragePortableImportRecoveryStore: () => {
    const { createAsyncStoragePortableImportRecoveryStore, PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY: envelopeKey } =
      jest.requireActual('@/platform/storage/portableImportRecoveryStore')
    return createAsyncStoragePortableImportRecoveryStore({
      storage: {
        getItem: async (key: string) => mockRecords.get(key) ?? null,
        setItem: async (key: string, value: string) => {
          if (key === envelopeKey) await mockBeforeEnvelopeWrite(JSON.parse(value))
          mockRawWrites(key)
          mockRecords.set(key, value)
        },
        removeItem: async (key: string) => {
          mockBeforeRecoveryRemove(key)
          mockRawWrites(key)
          mockRecords.delete(key)
        },
      },
      digest: async (value: string) => `sha256:${require('crypto').createHash('sha256').update(value).digest('hex')}`,
    })
  },
}))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: {
  loadReplacementSnapshot: async () => mockSqliteConversations?.loadReplacementSnapshot() ?? structuredClone(mockConversations),
  pruneHistoryPins: () => mockPruneHistoryPins(),
  compareAndReplaceSnapshot: async (
    value: readonly Conversation[], expected: readonly (readonly Conversation[])[],
    updateRelatedRecords: (transaction: SqliteExecutor) => Promise<void>,
  ) => {
    if (mockSqliteConversations) return mockSqliteConversations.compareAndReplaceSnapshot(value, expected, updateRelatedRecords)
    const current = JSON.stringify(mockConversations)
    if (!expected.some(snapshot => JSON.stringify(snapshot) === current)) return false
    if (JSON.stringify(value) !== current) {
      mockConversationWrite(value)
      mockConversations = structuredClone([...value])
    }
    return true
  },
} }))
jest.mock('./knowledgeRepository', () => ({
  knowledgeRepository: {
    loadSnapshot: async (...args: Parameters<NonNullable<typeof mockSqliteKnowledge>['loadSnapshot']>) =>
      mockSqliteKnowledge?.loadSnapshot(...args) ?? structuredClone(mockKnowledge),
    async loadRestoreRevision(...args: Parameters<NonNullable<typeof mockSqliteKnowledge>['loadRestoreRevision']>) {
      if (!mockSqliteKnowledge) throw new Error('Unexpected knowledge revision read')
      return mockSqliteKnowledge.loadRestoreRevision(...args)
    },
  },
  async replaceKnowledgeContextSnapshot(...args: Parameters<NonNullable<typeof mockSqliteKnowledge>['replaceSnapshot']>) {
    if (!mockSqliteKnowledge) return mockKnowledgeWrite(args[0])
    await mockBeforeKnowledgeReplacement()
    return mockSqliteKnowledge.replaceSnapshot(...args)
  },
}))
jest.mock('./knowledgePortableSnapshot', () => ({ portableKnowledgeSnapshot: {
  prepareImportSnapshot: (...args: Parameters<NonNullable<typeof mockPortableKnowledge>['prepareImportSnapshot']>) =>
    mockPortableKnowledge?.prepareImportSnapshot(...args) ?? args[0],
} }))
jest.mock('./secureCredentialStorage', () => ({
  KNOWN_SEARCH_SECURE_KEYS: [], OBSERVABILITY_SINK_API_KEY: 'fixture-key',
  providerCredentialStorage: { applyMutations: jest.fn(), migrateLegacyCredentials: jest.fn().mockResolvedValue(undefined) },
  secureKeyValueStorage: {
    getItem: async (key: string) => mockSecureRecords.get(key) ?? null,
    setItem: async (key: string, value: string) => { mockSecureRecords.set(key, value) },
    removeItem: async (key: string) => { mockSecureRecords.delete(key) },
  },
}))
jest.mock('./providerCompactStateRepository', () => ({ clearAllCompactStates: () => mockClearAllCompactStates() }))
jest.mock('./providerCompactUsage', () => ({ clearCompactUsageRecords: () => mockClearCompactUsageRecords() }))
jest.mock('./tavernWorkspace', () => ({
  matchesTavernRestoreSourceRevision: (...args: Parameters<WorkspaceRecoveryPorts['matchesTavernRestoreSourceRevision']>) =>
    mockWorkspaceRecovery!.matchesTavernRestoreSourceRevision(...args),
  resolvePortableTavernWorkspaceBackupId: (...args: Parameters<WorkspaceRecoveryPorts['resolvePortableTavernWorkspaceBackupId']>) =>
    mockWorkspaceRecovery!.resolvePortableTavernWorkspaceBackupId(...args),
  importPortableTavernWorkspaceState: (...args: Parameters<WorkspaceRecoveryPorts['importPortableTavernWorkspaceState']>) =>
    mockWorkspaceRecovery!.importPortableTavernWorkspaceState(...args),
  restorePortableTavernWorkspaceBackup: (...args: Parameters<WorkspaceRecoveryPorts['restorePortableTavernWorkspaceBackup']>) =>
    mockWorkspaceRecovery!.restorePortableTavernWorkspaceBackup(...args),
  cleanupPortableTavernWorkspaceBackup: (...args: Parameters<WorkspaceRecoveryPorts['cleanupPortableTavernWorkspaceBackup']>) =>
    mockWorkspaceRecovery!.cleanupPortableTavernWorkspaceBackup(...args),
}))
jest.mock('@/platform/native/runtimeLog', () => ({ clearRuntimeLog: () => mockClearRuntimeLog() }))
jest.mock('./usageStatisticsRuntime', () => ({ usagePortableSnapshotRepository: {
  load: (...args: Parameters<UsagePortableSnapshotRepository['load']>) => mockUsage!.load(...args),
  async replace(...args: Parameters<UsagePortableSnapshotRepository['replace']>) {
    await mockBeforeUsageReplacement()
    return mockUsage!.replace(...args)
  },
} }))
jest.mock('./documentLibrary', () => ({ documentLibrary: {
  loadSnapshot: async () => structuredClone(mockDocuments),
  replaceSnapshot: (...args: Parameters<DocumentRepository['replaceSnapshot']>) => mockDocumentWrite(...args),
} }))
jest.mock('./agentDefinitionRepository', () => ({ get agentDefinitionRepository() { return mockSqliteAgents } }))
jest.mock('./providerModelAvailabilityRuntime', () => ({ providerModelAvailabilityRuntime: { withAllMutation: (work: () => unknown) => work() } }))

const document: SavedDocument = { schema: SAVED_DOCUMENT_SCHEMA, id: 'selected-document', revision: 'initial', title: 'Before', body: 'Saved text', createdAt: 10, updatedAt: 10 }
function plan(categories: PortableApplicationImportPlan['selection']['categories'] = ['documents']): PortableApplicationImportPlan {
  return { portableSource: 'local-test-only', selection: { mode: 'selective', categories }, preserveSecureState: true,
    conversations: [], settings: null, providerMetadata: [], credentialProviders: [], skills: [], mcpServers: [],
    knowledge: { memories: [], documents: [], chunks: [] }, savedDocuments: [{ ...document, title: 'Restored' }],
    tavernEntries: [], tavernActiveScopeLinks: {}, conversationIds: [],
  }
}
beforeAll(() => {
  // Keep cold loading of the real Chat store outside the restore tests' time budget.
  require('@/store/chatStore')
})

beforeEach(() => {
  jest.clearAllMocks()
  mockBeforeEnvelopeWrite.mockReset()
  mockBeforeRecoveryRemove.mockReset()
  mockPruneHistoryPins.mockReset().mockImplementation(async () => mockSqliteConversations?.pruneHistoryPins())
  mockBeforeKnowledgeReplacement.mockReset()
  mockBeforeUsageReplacement.mockReset()
  mockClearAllCompactStates.mockReset().mockResolvedValue(undefined)
  mockClearCompactUsageRecords.mockReset()
  mockClearRuntimeLog.mockReset().mockResolvedValue(undefined)
  mockRecords.clear()
  mockSecureRecords.clear()
  mockRecords.set('@islemind/settings', '{"themeId":"minimal"}')
  mockKnowledge = { memories: [], documents: [{ id: 'unselected-knowledge', updatedAt: 10 }], chunks: [] }
  mockConversations = [{ id: 'unselected-chat', updatedAt: 10 }]
  mockDocuments = [{ ...document }]
  mockWorkspaceRecovery = undefined
  mockKnowledgeWrite.mockReset().mockRejectedValue(new Error('Embedding model unavailable'))
  mockDocumentWrite.mockReset().mockImplementation(async (value, expected) => {
    if (!expected.some(snapshot => JSON.stringify(snapshot) === JSON.stringify(mockDocuments))) throw new DocumentConflictError()
    mockDocuments = structuredClone([...value])
  })
})

it('restores documents without rewriting unselected knowledge, conversations or settings', async () => {
  expect(await importPortableApplicationDataWithRecovery(() => plan())).toMatchObject({ status: 'committed' })
  expect(mockDocuments[0].title).toBe('Restored')
  expect(mockKnowledgeWrite).not.toHaveBeenCalled()
  expect(mockConversationWrite).not.toHaveBeenCalled()
  expect(mockPruneHistoryPins).not.toHaveBeenCalled()
  expect(mockRawWrites).not.toHaveBeenCalledWith('@islemind/settings')
  expect(mockKnowledge.documents[0].id).toBe('unselected-knowledge')
})

it.each([
  ['skills', 'reviewed'], ['mcp', 'reviewed'], ['skills', 'planned'], ['mcp', 'planned'], ['skills', 'unrelated'],
] as const)('binds selective restore to %s records at the %s stage', async (category, changeAt) => {
  const skill: SkillDefinition = { schema: 'islemind.skill.v1', id: 'skill', name: 'Local skill',
    layer: 'base', tags: [], priority: 0, systemPrompt: 'Local draft', createdAt: 1, updatedAt: 1 }
  const server: McpServerConfig = { id: 'mcp', name: 'Local server', url: 'https://local.invalid/mcp', transport: 'streamable-http',
    enabled: false, status: 'disconnected', manifestTtlMs: 800, tools: [], resources: [], prompts: [],
    approvedToolNames: [], createdAt: 1, updatedAt: 1 }
  const skillsKey = '@islemind/skills'
  const mcpKey = '@islemind/mcp-servers'
  const key = category === 'skills' ? skillsKey : mcpKey
  const selected = category === 'skills' ? skill : server
  const neighbor = { ...selected, id: 'neighbor', name: 'Original neighbor' }
  const edited = { ...(changeAt === 'unrelated' ? neighbor : selected), name: 'Saved during review', updatedAt: 2 }
  const original = [selected, neighbor]
  mockRecords.set(key, JSON.stringify(original))
  const editedRaw = JSON.stringify(original.map(record => record.id === edited.id ? edited : record))
  const unused = async () => { throw new Error('Unexpected port call in selective preferences restore') }
  const payload = createPortableDataPayloadRuntime({
    records: { loadSettings: unused, loadProviders: unused, loadLanguagePreferenceSource: unused,
      loadSkills: async () => JSON.parse(mockRecords.get(skillsKey) ?? 'null'),
      loadMcpServers: async () => JSON.parse(mockRecords.get(mcpKey) ?? 'null') },
    conversations: { loadAll: unused, loadReplacementSnapshot: unused },
    knowledge: { loadRestoreRevision: unused, exportSnapshot: unused, importMemoriesForReview: unused },
    workspaces: { listScopeIds: unused, exportWorkspaceState: unused, loadRestoreSource: unused },
    usage: { load: unused, replace: unused }, documents: { loadSnapshot: unused },
    recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
    now: () => 3, reportFailure: jest.fn(),
  })
  const backup = createPortableBackupEnvelope({ app: 'islemind', version: 2, exportedAt: 3,
    conversations: [], settings: null, providers: [], skills: [{ ...skill, name: 'Backup skill' }],
    mcpServers: [{ ...server, name: 'Backup server' }],
  }, { mode: 'selective', categories: [category] }, 3)
  const confirmRestore = jest.fn(() => {
    if (changeAt === 'planned') mockBeforeEnvelopeWrite.mockImplementationOnce(() => { mockRecords.set(key, editedRaw) })
    else mockRecords.set(key, editedRaw)
    return true
  })

  const result = await payload.importJson(JSON.stringify(backup), { confirmRestore })

  expect(confirmRestore).toHaveBeenCalledWith(expect.objectContaining({
    conflicts: [{ category, id: selected.id }],
    actions: [{ category, id: selected.id, action: 'replace' }],
  }))
  if (changeAt === 'unrelated') {
    expect(result).toMatchObject({ ok: true })
    expect(JSON.parse(mockRecords.get(key)!)).toEqual([expect.objectContaining({ id: selected.id, name: 'Backup skill' }), edited])
  } else {
    expect(result).toMatchObject({ ok: false, reason: 'preview_changed' })
    expect(mockRecords.get(key)).toBe(editedRaw)
    expect(mockRawWrites).not.toHaveBeenCalledWith(key)
  }
  expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
})

it.each(['review', 'waiting for recovery lock'] as const)('preserves model edits made during %s and permits a fresh restore review', async changeAt => {
  const providersKey = '@islemind/providers'
  const provider: AIProvider = { id: 'model-owner', name: 'Current connection', type: 'openai-compatible', apiKey: '',
    baseUrl: 'https://local.example.test/v1', enabled: true, models: [], manualModels: ['before-review'] }
  mockRecords.set(providersKey, JSON.stringify([provider]))
  const editedRaw = JSON.stringify([{ ...provider, manualModels: ['saved-during-review'] }])
  const unused = async () => { throw new Error('Unexpected port call in model-only restore') }
  const payload = createPortableDataPayloadRuntime({
    records: { loadSettings: unused, loadProviders: async () => JSON.parse(mockRecords.get(providersKey)!),
      loadSkills: unused, loadMcpServers: unused, loadLanguagePreferenceSource: unused },
    conversations: { loadAll: unused, loadReplacementSnapshot: unused },
    knowledge: { exportSnapshot: unused, importMemoriesForReview: unused, loadRestoreRevision: unused },
    workspaces: { listScopeIds: unused, exportWorkspaceState: unused, loadRestoreSource: unused },
    usage: { load: unused, replace: unused }, documents: { loadSnapshot: unused },
    recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
    now: () => 3, reportFailure: jest.fn(),
  })
  const backup = createPortableBackupEnvelope({ app: 'islemind', version: 2, exportedAt: 3,
    conversations: [], settings: null, providers: [{ ...provider, manualModels: ['from-backup'] }],
  }, { mode: 'selective', categories: ['models'] }, 3)
  const json = JSON.stringify(backup)
  let releaseLock = () => {}
  let holdingLock = Promise.resolve()
  if (changeAt === 'waiting for recovery lock') {
    let enteredLock!: () => void
    const started = new Promise<void>(resolve => { enteredLock = resolve })
    const gate = new Promise<void>(resolve => { releaseLock = resolve })
    holdingLock = withSettledPortableImport(async () => { enteredLock(); await gate })
    await started
  }
  let reviewed!: () => void
  const confirmed = new Promise<void>(resolve => { reviewed = resolve })
  const pending = payload.importJson(json, { confirmRestore() {
    if (changeAt === 'review') mockRecords.set(providersKey, editedRaw)
    reviewed()
    return true
  } })
  try {
    await confirmed
    if (changeAt === 'waiting for recovery lock') mockRecords.set(providersKey, editedRaw)
  } finally {
    releaseLock()
    await holdingLock
  }

  expect(await pending).toEqual({ ok: false, kind: 'invalid', reason: 'preview_changed' })
  expect(mockRecords.get(providersKey)).toBe(editedRaw)
  expect(mockRawWrites).not.toHaveBeenCalledWith(providersKey)
  expect(mockRawWrites).not.toHaveBeenCalledWith(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)
  expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })

  expect(await payload.importJson(json, { confirmRestore: () => true })).toMatchObject({ ok: true })
  expect(JSON.parse(mockRecords.get(providersKey)!)).toEqual([expect.objectContaining({ manualModels: ['from-backup'] })])
  expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
  expect(mockSecureRecords.size).toBe(0)
})

describe('persisted provider backoff during portable restore', () => {
  const providersKey = '@islemind/providers'
  const provider: AIProvider = {
    id: 'existing-connection', name: 'Existing connection', type: 'openai-compatible', apiKey: '',
    baseUrl: 'https://old.example.test/v1', enabled: true, models: ['synthetic-model'],
  }
  const originalMetadata = JSON.stringify([provider])
  const healthStorage = createProviderHealthRepository(AsyncStorage)
  const retryStateProviders = new Set<string>()

  beforeEach(() => {
    mockRecords.set(providersKey, originalMetadata)
    jest.mocked(AsyncStorage.getItem).mockImplementation(async key =>
      key === PROVIDER_HEALTH_STORAGE_KEY ? mockRecords.get(key) ?? null : null)
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      if (key === PROVIDER_HEALTH_STORAGE_KEY) mockRecords.set(key, value)
    })
    jest.mocked(AsyncStorage.removeItem).mockImplementation(async key => {
      if (key === PROVIDER_HEALTH_STORAGE_KEY) mockRecords.delete(key)
    })
  })

  afterEach(() => {
    for (const id of retryStateProviders) retireProviderEndpointRetryState(id)
    retryStateProviders.clear()
    jest.mocked(AsyncStorage.getItem).mockReset()
    jest.mocked(AsyncStorage.setItem).mockReset()
    jest.mocked(AsyncStorage.removeItem).mockReset()
  })

  async function seedBackoff(nowMs: number, providers = [provider]) {
    const snapshot = await saveProviderHealthRecords(providers.flatMap(({ id: providerId, models: [model] }) => [
      recordProviderFailure(undefined, {
        key: { providerId, model, credentialGroupId: 'limited-key' }, nowMs, trigger: 'rate_limited',
        failureKind: 'rate_limit', retryAfterMs: 120_000, explicitCredentialRetryAfter: true,
      }),
      recordProviderFailure(undefined, {
        key: { providerId, model, connectionRetryAfter: true }, nowMs, trigger: 'server_error',
        failureKind: 'provider_unavailable', retryAfterMs: 180_000,
      }),
    ]), { nowMs })
    expect(snapshot.records).toEqual(expect.arrayContaining(providers.flatMap(({ id: providerId }) => [
      expect.objectContaining({ providerId, credentialGroupId: 'limited-key', credentialRetryAfterUntilMs: nowMs + 120_000 }),
      expect.objectContaining({ providerId, connectionRetryAfter: true, cooldownUntilMs: nowMs + 180_000 }),
    ])))
    return snapshot.records
  }

  function seedPendingRetryAfter(id: string, nowMs: number) {
    retryStateProviders.add(id)
    const primary = { provider: { id }, model: provider.models[0] }
    const group = { ...primary, provider: { id, apiKeySource: { kind: 'group' as const, groupId: 'limited-key' } } }
    const service = trackProviderRetryAfter(primary)
    service.observe(503, nowMs, 120_000)
    service.release()
    const credential = trackProviderRetryAfter(group)
    credential.observe(429, nowMs, 180_000)
    credential.release()
    const remaining = () => [primary, group].map(route => providerRetryAfterRemainingMs(route, nowMs + 1000))
    expect(remaining()).toEqual([119_000, 179_000])
    return remaining
  }

  it('keeps active 429 and 503 backoff after a documents-only commit', async () => {
    const nowMs = Date.now()
    const records = await seedBackoff(nowMs)

    await expect(importPortableApplicationDataWithRecovery(() => plan())).resolves.toMatchObject({ status: 'committed' })

    expect(mockDocuments[0].title).toBe('Restored')
    expect(mockRecords.get(providersKey)).toBe(originalMetadata)
    expect((await healthStorage.load({ nowMs: nowMs + 1000 })).records).toEqual(records)
  })

  it.each(['application sidecar', 'journal removal'] as const)('keeps active 429 and 503 backoff when retrying committed cleanup after %s failure', async interruption => {
    const sidecar = interruption === 'application sidecar'
    const isApplicationSidecar = (key: string) => key.startsWith(PORTABLE_IMPORT_RECOVERY_BLOB_STORAGE_KEY_PREFIX) && key.endsWith('/application_records')
    mockBeforeRecoveryRemove.mockImplementation(key => {
      if (sidecar ? isApplicationSidecar(key) : key === PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY) {
        throw new Error('Committed cleanup interrupted')
      }
    })
    await expect(importPortableApplicationDataWithRecovery(() => plan())).resolves.toMatchObject({ status: 'recovery_required' })
    expect(JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!)).toMatchObject({ phase: 'committed' })
    expect([...mockRecords.keys()].some(isApplicationSidecar)).toBe(sidecar)
    expect(mockDocuments[0].title).toBe('Restored')
    mockBeforeRecoveryRemove.mockReset()
    // Isolate replay from the first commit: these records arrived after cleanup was interrupted.
    const nowMs = Date.now()
    const records = await seedBackoff(nowMs)

    await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'committed' })

    expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
    expect(mockRecords.get(providersKey)).toBe(originalMetadata)
    expect((await healthStorage.load({ nowMs: nowMs + 1000 })).records).toEqual(records)
  })

  it('keeps active 429 and 503 backoff after restoring only model settings on the same connection', async () => {
    const nowMs = Date.now()
    const records = await seedBackoff(nowMs)
    const remaining = seedPendingRetryAfter(provider.id, nowMs)
    const providerMetadata: AIProvider[] = [{ ...provider, manualModels: ['additional-model'], clientCompatibilityProfile: 'auto' }]

    await expect(importPortableApplicationDataWithRecovery(() => ({ ...plan(['models']), providerMetadata })))
      .resolves.toMatchObject({ status: 'committed' })

    expect(JSON.parse(mockRecords.get(providersKey)!)).toEqual(providerMetadata)
    expect((await healthStorage.load({ nowMs: nowMs + 1000 })).records).toEqual(records)
    expect(remaining()).toEqual([119_000, 179_000])
  })

  function modelRestoreRuntime(nowMs: number) {
    const unused = async () => { throw new Error('Unexpected port call in model-only restore') }
    return createPortableDataPayloadRuntime({
      records: { loadSettings: unused, loadProviders: async () => JSON.parse(mockRecords.get(providersKey)!),
        loadSkills: unused, loadMcpServers: unused, loadLanguagePreferenceSource: unused },
      conversations: { loadAll: unused, loadReplacementSnapshot: unused },
      knowledge: { loadRestoreRevision: unused, exportSnapshot: unused, importMemoriesForReview: unused },
      workspaces: { listScopeIds: unused, exportWorkspaceState: unused, loadRestoreSource: unused },
      usage: { load: unused, replace: unused }, documents: { loadSnapshot: unused },
      recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
      now: () => nowMs, reportFailure: jest.fn(),
    })
  }

  it.each(['reviewed', 'planned'] as const)('preserves model edits on the same connection after the backup is %s', async stage => {
    const nowMs = Date.now()
    const payload = modelRestoreRuntime(nowMs)
    const backup = createPortableBackupEnvelope({ app: 'islemind', version: 2, exportedAt: nowMs,
      conversations: [], settings: null, providers: [{ ...provider, manualModels: ['restored'] }],
    }, { mode: 'selective', categories: ['models'] }, nowMs)
    mockRecords.set(providersKey, JSON.stringify([{ ...provider, manualModels: ['current'] }]))
    const edited = JSON.stringify([{ ...provider, manualModels: ['new local'] }])
    const save = () => { mockRecords.set(providersKey, edited) }

    const result = await payload.importJson(JSON.stringify(backup), { confirmRestore: () => {
      if (stage === 'planned') mockBeforeEnvelopeWrite.mockImplementationOnce(save)
      else save()
      return true
    } })

    expect(result).toMatchObject({ ok: false, reason: 'preview_changed' })
    expect(mockRecords.get(providersKey)).toBe(edited)
    expect(mockRawWrites).not.toHaveBeenCalledWith(providersKey)
    expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
  })

  it.each(['normal commit', 'cleanup retry'] as const)('finishes a model-only restore with a malformed old provider row: %s', async completion => {
    const nowMs = Date.now()
    const records = await seedBackoff(nowMs)
    const savedProvider: AIProvider = { ...provider, presetId: 'custom-endpoint', detectedPresetId: 'custom-endpoint',
      wireProtocol: 'openai-compatible', clientCompatibilityProfile: 'auto' }
    mockRecords.set(providersKey, JSON.stringify([savedProvider, { name: 'Missing identity' }]))
    if (completion === 'cleanup retry') {
      mockBeforeRecoveryRemove.mockImplementation(key => {
        if (key.startsWith(PORTABLE_IMPORT_RECOVERY_BLOB_STORAGE_KEY_PREFIX) && key.endsWith('/application_records')) {
          throw new Error('Committed application sidecar cleanup interrupted')
        }
      })
    }
    const payload = modelRestoreRuntime(nowMs)
    const manualModels = ['restored-model']
    const backup = createPortableBackupEnvelope({ app: 'islemind', version: 2, exportedAt: nowMs,
      conversations: [], settings: null, providers: [{ ...savedProvider, manualModels }],
    }, { mode: 'selective', categories: ['models'] }, nowMs)

    const result = await payload.importJson(JSON.stringify(backup), { confirmRestore: async () => true })

    expect(JSON.parse(mockRecords.get(providersKey)!)).toEqual([expect.objectContaining({ id: provider.id, manualModels })])
    if (completion === 'cleanup retry') {
      expect(result).toMatchObject({ ok: false, reason: 'recovery_required' })
      expect(JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!)).toMatchObject({ phase: 'committed' })
      mockBeforeRecoveryRemove.mockReset()
      await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'committed' })
    } else {
      expect(result).toMatchObject({ ok: true })
    }
    expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
    expect((await healthStorage.load({ nowMs: nowMs + 1000 })).records).toEqual(records)
  })

  it.each(['normal commit', 'cleanup retry'] as const)('clears both backoff stores only for a changed endpoint: %s', async completion => {
    const nowMs = Date.now()
    const unchangedProvider = {
      ...provider, id: 'unchanged-connection', name: 'Unchanged connection', baseUrl: 'https://unrelated.example.test/v1',
    }
    const originalProviders = [provider, unchangedProvider]
    mockRecords.set(providersKey, JSON.stringify(originalProviders))
    const records = await seedBackoff(nowMs, originalProviders)
    const changedRemaining = seedPendingRetryAfter(provider.id, nowMs)
    const unchangedRemaining = seedPendingRetryAfter(unchangedProvider.id, nowMs)
    const providerMetadata = [{ ...provider, baseUrl: 'https://new.example.test/v1' }, unchangedProvider]
    if (completion === 'cleanup retry') {
      mockClearAllCompactStates.mockRejectedValueOnce(new Error('Interrupted before sidecar cleanup'))
    }

    await expect(importPortableApplicationDataWithRecovery(() => ({ ...plan(['providers']), providerMetadata })))
      .resolves.toMatchObject({ status: completion === 'normal commit' ? 'committed' : 'recovery_required' })
    if (completion === 'cleanup retry') await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'committed' })

    expect(JSON.parse(mockRecords.get(providersKey)!)).toEqual(providerMetadata)
    expect((await healthStorage.load({ nowMs: nowMs + 1000 })).records)
      .toEqual(records.filter(record => record.providerId === unchangedProvider.id))
    expect(changedRemaining()).toEqual([0, 0])
    expect(unchangedRemaining()).toEqual([119_000, 179_000])
  })
})

function settingsBackupRuntime(agents?: ReturnType<typeof createAgentDefinition>[]) {
  const unused = async () => { throw new Error('Unexpected port call in settings-only restore') }
  return createPortableDataPayloadRuntime({
    records: {
      loadSettings: async () => JSON.parse(mockRecords.get('@islemind/settings') ?? 'null'),
      // Also the fallback returned by a non-strict language read on failure.
      loadLanguagePreferenceSource: async () => 'system',
      loadAgentDefinitions: async () => agents ?? mockSqliteAgents?.loadSnapshot() ?? [],
      loadProviders: unused, loadSkills: unused, loadMcpServers: unused,
    },
    conversations: { loadAll: unused, loadReplacementSnapshot: unused },
    knowledge: { exportSnapshot: unused, importMemoriesForReview: unused, loadRestoreRevision: unused },
    workspaces: { listScopeIds: unused, exportWorkspaceState: unused, loadRestoreSource: unused },
    usage: { load: unused, replace: unused }, documents: { loadSnapshot: unused },
    recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
    now: () => 3, reportFailure: jest.fn(),
  })
}

it('does not let restored Agent instructions inherit an earlier schedule, including a disabled later revision', async () => {
  const fixture = openSqliteImportFixture()
  mockSqliteAgents = createSqliteAgentDefinitionRepository(fixture.provider)
  const plans = createSqliteAgentTaskExecutionPlanRepository(fixture.provider)
  try {
    const agent = await mockSqliteAgents.save(createAgentDefinition({ id: 'research', name: 'Research',
      providerId: 'provider', modelId: 'model' }))
    const once = await plans.createOnce({ id: 'one', conversationId: 'chat', agentId: agent.id, agentRevision: agent.revision,
      text: 'Synthetic request', repeat: 'once', timeZone: 'UTC', firstDueAt: 9000, enabled: true, analysisOnly: true }, { now: 1 })
    const updated = await mockSqliteAgents.save({ ...agent, instructions: 'Second local instruction' }, agent)
    const weekly = await plans.createOnce({ id: 'two', conversationId: 'chat', agentId: agent.id, agentRevision: updated.revision,
      text: 'Synthetic request', repeat: 'weekly', timeZone: 'UTC', firstDueAt: 9000, enabled: false, analysisOnly: true }, { now: 2 })
    await mockSqliteAgents.remove(updated)
    const replacement = { ...agent, instructions: 'Different instructions from backup' }
    const other = { ...agent, id: 'other' }
    const payload = settingsBackupRuntime([replacement, other])
    mockRecords.delete('@islemind/settings')
    const { json } = await payload.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })
    // Review the actual local snapshot, not the separate backup used for export.
    expect(await settingsBackupRuntime().importJson(json, { confirmRestore: () => true })).toMatchObject({ ok: true })
    expect(await mockSqliteAgents.get(agent.id)).toEqual({ ...replacement, revision: updated.revision + 1 })
    expect(await mockSqliteAgents.get(other.id)).toEqual(other)
    expect(await plans.listAll({})).toEqual([once, weekly])
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally {
    mockSqliteAgents = undefined
    fixture.close()
  }
})

it.each([1, Number.MAX_SAFE_INTEGER])('preserves a newer local revision or refuses an exhausted schedule pin (%s)', async pin => {
  const fixture = openSqliteImportFixture()
  mockSqliteAgents = createSqliteAgentDefinitionRepository(fixture.provider)
  const plans = createSqliteAgentTaskExecutionPlanRepository(fixture.provider)
  try {
    const original = await mockSqliteAgents.save(createAgentDefinition({ id: 'research', name: 'Research',
      providerId: 'provider', modelId: 'model' }))
    const local = await mockSqliteAgents.save({ ...original, instructions: 'Local edit' }, original)
    const daily = await plans.createOnce({ id: 'daily', conversationId: 'chat', agentId: local.id, agentRevision: pin,
      text: 'Synthetic request', repeat: 'daily', timeZone: 'UTC', firstDueAt: 9000, enabled: true, analysisOnly: true }, { now: 1 })
    const payload = settingsBackupRuntime([original])
    mockRecords.delete('@islemind/settings')
    const { json } = await payload.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })
    const result = await settingsBackupRuntime().importJson(json, { confirmRestore: () => true })
    if (pin === Number.MAX_SAFE_INTEGER) {
      expect(result).toMatchObject({ ok: false, reason: 'persistence_failed' })
      expect(await mockSqliteAgents.get(local.id)).toEqual(local)
    } else {
      expect(result).toMatchObject({ ok: true })
      expect(await mockSqliteAgents.get(local.id)).toEqual({ ...original, revision: local.revision + 1 })
    }
    expect(await plans.listAll({})).toEqual([daily])
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally {
    mockSqliteAgents = undefined
    fixture.close()
  }
})

it.each([false, true])('keeps local preferences when the selected backup has no settings snapshot (Agent: %s)', async withAgent => {
  const settingsKey = '@islemind/settings'
  const languageKey = '@islemind/language-source'
  const local = '{ "theme": "dark", "language": "ja", "fontSize": 21 }'
  const agent = createAgentDefinition({ id: 'research', name: 'Research', providerId: 'provider', modelId: 'model' })
  const fixture = openSqliteImportFixture()
  mockSqliteAgents = createSqliteAgentDefinitionRepository(fixture.provider)
  const payload = settingsBackupRuntime()
  try {
    if (withAgent) await mockSqliteAgents.save(agent)
    mockRecords.delete(settingsKey)
    const { json } = await payload.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })
    if (withAgent) await mockSqliteAgents.remove(agent)
    mockRecords.set(settingsKey, local)
    mockRecords.set(languageKey, 'user')
    const confirmRestore = jest.fn(() => true)
    expect(await payload.importJson(json, { confirmRestore })).toMatchObject({ ok: true })
    expect(confirmRestore).toHaveBeenCalledWith(expect.objectContaining({
      actions: withAgent ? [{ category: 'settings', id: agent.id, action: 'replace' }] : [],
    }))
    expect(await mockSqliteAgents.loadSnapshot()).toEqual(withAgent ? [agent] : [])
    expect(mockRecords.get(settingsKey)).toBe(local)
    expect(mockRecords.get(languageKey)).toBe('user')
    expect(mockRawWrites).not.toHaveBeenCalledWith(settingsKey)
    expect(mockRawWrites).not.toHaveBeenCalledWith(languageKey)
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally {
    mockSqliteAgents = undefined
    fixture.close()
  }
})

it.each([
  'edited during review', 'deleted during review', 'created during review', 'recreated with the same revision',
  'edited after approval', 'unrelated edit', 'unchanged',
] as const)('binds a selective Agent restore to the reviewed configuration: %s', async change => {
  const fixture = openSqliteImportFixture()
  const agents = createSqliteAgentDefinitionRepository(fixture.provider)
  mockSqliteAgents = agents
  const original = createAgentDefinition({ id: 'research', name: 'Research', providerId: 'provider', modelId: 'model' })
  const neighbor = { ...original, id: 'neighbor', name: 'Other agent' }
  const json = JSON.stringify(createPortableBackupEnvelope({
    app: 'islemind', version: 2, exportedAt: 3, conversations: [], providers: [], settings: null,
    agentDefinitions: [{ ...original, instructions: 'Instructions from the backup' }],
  }, { mode: 'selective', categories: ['settings'] }, 3))
  const payload = settingsBackupRuntime()
  try {
    if (change !== 'created during review') await agents.save(original)
    await agents.save(neighbor)
    const edit = async () => {
      if (change === 'deleted during review' || change === 'recreated with the same revision') await agents.remove(original)
      if (change !== 'deleted during review') {
        const edited = change === 'unrelated edit' ? neighbor : original
        await agents.save({ ...edited, instructions: 'Saved while reviewing the backup' },
          change === 'created during review' || change === 'recreated with the same revision' ? undefined : edited)
      }
    }
    let expected = await agents.loadSnapshot()
    const confirmRestore = jest.fn(async () => {
      if (change === 'edited after approval') mockBeforeEnvelopeWrite.mockImplementationOnce(async () => {
        await edit()
        expected = await agents.loadSnapshot()
      })
      else if (change !== 'unchanged') await edit()
      if (change !== 'edited after approval') expected = await agents.loadSnapshot()
      return true
    })
    const result = await payload.importJson(json, { confirmRestore })
    expect(confirmRestore).toHaveBeenCalledTimes(1)
    if (change === 'unchanged' || change === 'unrelated edit') {
      expect(result).toMatchObject({ ok: true })
      expect(await agents.get(original.id)).toMatchObject({ instructions: 'Instructions from the backup' })
      expect(await agents.get(neighbor.id)).toEqual(expected.find(agent => agent.id === neighbor.id))
    } else {
      expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'preview_changed' })
      expect(await agents.loadSnapshot()).toEqual(expected)
      expect(mockRawWrites).not.toHaveBeenCalledWith('@islemind/settings')
      // A fresh review can apply the same backup without a stuck recovery.
      expect(await payload.importJson(json, { confirmRestore: () => true })).toMatchObject({ ok: true })
      expect(await agents.get(original.id)).toMatchObject({ instructions: 'Instructions from the backup' })
    }
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
    expect([...mockRecords.keys()].some(key => key.startsWith(PORTABLE_IMPORT_RECOVERY_BLOB_STORAGE_KEY_PREFIX))).toBe(false)
  } finally {
    mockSqliteAgents = undefined
    fixture.close()
  }
})

it.each([undefined, 'system'] as const)('applies only explicit language sources in selective settings imports: %s', async source => {
  const languageKey = '@islemind/language-source'
  mockRecords.set(languageKey, 'user')
  const backup = createPortableBackupEnvelope({
    app: 'islemind', version: 2, conversations: [], providers: [], exportedAt: 1,
    settings: { theme: 'dark', language: 'ja', defaultProvider: null, fontSize: 20, hapticsEnabled: true },
    languagePreferenceSource: source,
  }, { mode: 'selective', categories: ['settings'] }, 1)
  expect(await settingsBackupRuntime().importJson(JSON.stringify(backup))).toMatchObject({ ok: true })
  expect(JSON.parse(mockRecords.get('@islemind/settings')!)).toMatchObject({ theme: 'dark', fontSize: 20 })
  expect(mockRecords.get(languageKey)).toBe(source ?? 'user')
  if (!source) expect(mockRawWrites).not.toHaveBeenCalledWith(languageKey)
})

it('preserves a settings save after preparation without leaving a pending recovery', async () => {
  const settingsKey = '@islemind/settings'
  const languageKey = '@islemind/language-source'
  const newerSettings = '{"themeId":"monet"}'
  mockRecords.set(languageKey, 'user')
  mockBeforeEnvelopeWrite.mockImplementation(envelope => {
    if (envelope.phase === 'applying' && envelope.activeParticipantIndex !== undefined &&
        envelope.participants[envelope.activeParticipantIndex] === 'application_records') {
      mockRecords.set(settingsKey, newerSettings)
    }
  })

  const result = await importPortableApplicationDataWithRecovery(() => ({
    ...plan(['settings']), languagePreferenceSource: 'system',
  }))

  expect(mockRecords.get(settingsKey)).toBe(newerSettings)
  expect(mockRecords.get(languageKey)).toBe('user')
  expect(mockRawWrites).not.toHaveBeenCalledWith(settingsKey)
  expect(mockRawWrites).not.toHaveBeenCalledWith(languageKey)
  expect(result).toMatchObject({ status: 'rolled_back', reason: 'preview_changed' })
  expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
  expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
})

it('rolls back settings and language when a storage write can fail after taking effect', async () => {
  const settingsKey = '@islemind/settings'
  const languageKey = '@islemind/language-source'
  const originalSettings = mockRecords.get(settingsKey)
  mockRecords.set(languageKey, 'user')
  let settingsAtFailure: string | undefined
  mockRawWrites.mockImplementation((key: string) => {
    if (key !== languageKey || settingsAtFailure !== undefined) return
    settingsAtFailure = mockRecords.get(settingsKey)
    mockRecords.set(languageKey, 'system')
    throw new Error('Language write interrupted after persisting')
  })

  try {
    const result = await importPortableApplicationDataWithRecovery(() => ({
      ...plan(['settings']), languagePreferenceSource: 'system',
    }))

    expect(settingsAtFailure).toBe('null')
    expect(mockRecords.get(settingsKey)).toBe(originalSettings)
    expect(mockRecords.get(languageKey)).toBe('user')
    expect(result).toEqual({ status: 'rolled_back', cancellationObserved: false })
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally {
    mockRawWrites.mockReset()
  }
})

it.each(['updated', 'created'] as const)('rejects a restore when a reviewed document was %s before preparation', async change => {
  if (change === 'created') mockDocuments = []
  const newer = { ...document, revision: 'newer', body: 'Saved after preview', updatedAt: 20 }

  await expect(importPortableApplicationDataWithRecovery(() => {
    const reviewedDocumentRevisions = new Map([[document.id, mockDocuments[0]?.revision ?? null]])
    mockDocuments = [newer]
    return { ...plan(['settings', 'documents']), reviewedDocumentRevisions }
  })).resolves.toMatchObject({ status: 'rolled_back', reason: 'preview_changed' })

  expect(mockDocuments).toEqual([newer])
  expect(mockDocumentWrite).not.toHaveBeenCalled()
  expect(mockRawWrites).not.toHaveBeenCalledWith('@islemind/settings')
  expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
})

it('restores a reviewed document without losing an edit to a document absent from the backup', async () => {
  const unselected = { ...document, id: 'unselected-document' }
  mockDocuments = [{ ...document }, unselected]
  const newer = { ...unselected, revision: 'newer', body: 'Saved after preview', updatedAt: 20 }

  await expect(importPortableApplicationDataWithRecovery(() => {
    const reviewedDocumentRevisions = new Map([[document.id, mockDocuments[0].revision]])
    mockDocuments[1] = newer
    return { ...plan(), reviewedDocumentRevisions }
  })).resolves.toMatchObject({ status: 'committed' })

  expect(mockDocuments.find(item => item.id === document.id)?.title).toBe('Restored')
  expect(mockDocuments.find(item => item.id === unselected.id)).toEqual(newer)
  expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
})

it('keeps a newer document save and rolls back earlier import changes when the document compare fails before writing', async () => {
  const initialKnowledge = structuredClone(mockKnowledge)
  const newer = { ...document, revision: 'newer', body: 'Newer saved text', updatedAt: 20 }
  mockKnowledgeWrite.mockImplementation(async value => { mockKnowledge = structuredClone(value) })
    .mockImplementationOnce(async value => {
      mockKnowledge = structuredClone(value)
      mockDocuments = [newer]
    })

  expect(await importPortableApplicationDataWithRecovery(() => plan(['knowledge', 'documents']))).toMatchObject({ status: 'rolled_back' })
  expect(mockDocuments).toEqual([newer])
  expect(mockDocumentWrite).toHaveBeenCalledTimes(1)
  expect(mockKnowledgeWrite).toHaveBeenCalledTimes(2)
  expect(mockKnowledge).toEqual(initialKnowledge)
  expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
})

it.each(['immediately', 'on recovery'] as const)('rolls back an uncertain document write %s without overwriting concurrent unselected changes', async rollback => {
  mockDocumentWrite.mockImplementationOnce(async value => {
    mockDocuments = structuredClone([...value])
    mockKnowledge.documents[0].updatedAt = 20
    mockConversations[0].updatedAt = 20
    mockRecords.set('@islemind/settings', '{"themeId":"monet"}')
    throw new Error('document write interrupted')
  })
  if (rollback === 'on recovery') mockDocumentWrite.mockRejectedValueOnce(new Error('document rollback interrupted'))
  expect(await importPortableApplicationDataWithRecovery(() => plan())).toMatchObject({
    status: rollback === 'immediately' ? 'rolled_back' : 'recovery_required',
  })
  if (rollback === 'on recovery') {
    expect(mockDocuments[0].title).toBe('Restored')
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'restored' })
  }
  expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  expect(mockDocuments[0].title).toBe('Before')
  expect(mockKnowledgeWrite).not.toHaveBeenCalled()
  expect(mockConversationWrite).not.toHaveBeenCalled()
  expect(mockKnowledge.documents[0].updatedAt).toBe(20)
  expect(mockConversations[0].updatedAt).toBe(20)
  expect(mockRecords.get('@islemind/settings')).toBe('{"themeId":"monet"}')
})

it('still applies and verifies knowledge when that category has a real change', async () => {
  mockKnowledgeWrite.mockImplementation(async value => { mockKnowledge = structuredClone(value) })
  expect(await importPortableApplicationDataWithRecovery(() => plan(['knowledge']))).toMatchObject({ status: 'committed' })
  expect(mockKnowledgeWrite).toHaveBeenCalledTimes(1)
  expect(mockKnowledge.documents).toEqual([])
  expect(mockDocuments[0].title).toBe('Before')
})

function openSqliteImportFixture() {
  const { DatabaseSync } = require('node:sqlite')
  const native = new DatabaseSync(':memory:')
  const executor: SqliteExecutor = {
    async exec(source) { native.exec(source) },
    async run(source, parameters = []) {
      const result = native.prepare(source).run(...parameters)
      return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(source: string, parameters: readonly SqliteValue[] = []) {
      return (native.prepare(source).get(...parameters) ?? null) as Row | null
    },
    async getAll<Row extends object>(source: string, parameters: readonly SqliteValue[] = []) {
      return native.prepare(source).all(...parameters) as Row[]
    },
  }
  let beforeTransaction: (() => Promise<void>) | undefined
  let beforeCommit: (() => Promise<void>) | undefined
  mockSqlite = { ...executor, async transaction(work) {
    if (beforeTransaction) {
      const callback = beforeTransaction
      beforeTransaction = undefined
      await callback()
    }
    const finish = beforeCommit
    beforeCommit = undefined
    native.exec('BEGIN IMMEDIATE')
    try {
      const result = await work(executor)
      await finish?.()
      native.exec('COMMIT')
      return result
    } catch (error) {
      native.exec('ROLLBACK')
      throw error
    }
  } }
  const provider = { get: async () => mockSqlite! }
  const runs = createSqliteAssistantRunPersistence(provider)
  const conversations = createSqliteConversationRepository(provider)
  mockSqliteConversations = conversations
  return {
    native, executor, provider, runs, conversations,
    beforeNextTransaction(callback: () => Promise<void>) { beforeTransaction = callback },
    beforeNextCommit(callback: () => Promise<void>) { beforeCommit = callback },
    close() {
      mockSqliteConversations = undefined
      mockSqlite = undefined
      native.close()
    },
  }
}

function createUsageRestoreTestRecord(id: string, inputTokens: number): UsageRecord {
  return {
    schema: USAGE_RECORD_SCHEMA, id, occurredAt: 10, completedAt: 11, providerId: 'test-provider',
    providerName: 'Test provider', requestedModel: 'model-1', upstreamModel: 'model-1', operationSource: 'chat',
    dataSource: 'live-provider', measurementSource: 'provider', status: 'success', durationMs: 1,
    attempt: 0, attemptReason: 'initial', tokens: { inputTokens }, costProvenance: 'unavailable',
  }
}

function openKnowledgeDateFixture() {
  const fixture = openSqliteImportFixture()
  const clock = { now: () => 40 }
  const repository = createSqliteKnowledgeRepository(fixture.provider, { clock })
  const knowledge = createPortableKnowledgeSnapshotService({
    repository, clock, fallbackChunkTitle: () => 'Retained section', replaceSnapshot: repository.replaceSnapshot,
  })
  mockSqliteKnowledge = repository
  mockPortableKnowledge = knowledge
  const unused = async () => { throw new Error('Unexpected port call in knowledge-only date restore') }
  const reportFailure = jest.fn()
  const payload = createPortableDataPayloadRuntime({
    records: { loadSettings: unused, loadProviders: unused, loadSkills: unused, loadMcpServers: unused, loadLanguagePreferenceSource: unused },
    conversations: { loadAll: unused, loadReplacementSnapshot: unused },
    knowledge: { ...knowledge, loadRestoreRevision: repository.loadRestoreRevision },
    workspaces: { listScopeIds: unused, exportWorkspaceState: unused, loadRestoreSource: unused },
    usage: { load: unused, replace: unused }, documents: { loadSnapshot: unused },
    recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
    now: clock.now, reportFailure,
  })
  const selection = { mode: 'selective' as const, categories: ['knowledge' as const] }
  return { repository, payload, selection, clock, reportFailure, executor: fixture.executor, close() {
    mockSqliteKnowledge = undefined
    mockPortableKnowledge = undefined
    fixture.close()
  } }
}

it('retains local knowledge after a damaged backup and accepts a corrected restore', async () => {
  const { repository, payload, selection, close } = openKnowledgeDateFixture()
  try {
    const document: KnowledgeDocumentRecord = { schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'notes', title: 'Notes',
      mimeType: 'text/plain', size: 12, chunkCount: 1, status: 'ready', createdAt: 10, updatedAt: 10 }
    const chunk: KnowledgeChunkRecord = { schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: 'notes-0', documentId: document.id,
      title: document.title, content: 'Local notes', ordinal: 0, createdAt: 10 }
    await repository.saveDocument(document, [chunk])
    const before = await repository.loadSnapshot()
    const exported = await payload.exportPayload({ selection })
    const { context } = exported
    if (!context) throw new Error('Missing exported knowledge')
    const backup = (content: string) => JSON.stringify(createPortableBackupEnvelope({
      ...exported, context: { ...context, chunks: [{ ...context.chunks[0], content }] },
    }, selection))

    expect(await payload.importJson(backup('  '))).toMatchObject({ ok: false, reason: 'invalid_structure' })
    expect(await repository.loadSnapshot()).toEqual(before)
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
    expect(await payload.importJson(backup('Restored notes'))).toMatchObject({ ok: true, kind: 'islemind' })
    expect(await repository.listChunks(document.id)).toMatchObject([{ content: 'Restored notes' }])
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally { close() }
})

it.each([
  'edited memory', 'deleted memory', 'new memory with same ID', 'new duplicate text', 'new equivalent fact',
  'superseded fact', 'edited document', 'new document', 'deleted document', 'changed after planning',
  'other scope', 'unrelated additions', 'retrieval only',
] as const)('selective knowledge restore checks the reviewed merge targets: %s', async change => {
  const { repository, payload, selection, close } = openKnowledgeDateFixture()
  const memory = { id: 'selected', content: 'Stored memory', status: 'active', sourceKind: 'manual', createdAt: 1, updatedAt: 1 } as const
  const note = { schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'saved note', title: 'Notes', mimeType: 'text/plain',
    size: 10, chunkCount: 1, status: 'ready', createdAt: 1, updatedAt: 1 } as const
  const passage = { schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: 'old', documentId: note.id,
    title: note.title, content: 'Stored text', ordinal: 0, createdAt: 1 } as const
  const fact = { ...memory, id: 'other', subject: 'User', key: 'Home-city', value: 'Kyoto' }
  const incoming = { ...memory, id: ' selected ', content: 'Restored   memory' }
  const incomingFact = { ...fact, id: 'incoming', subject: 'ＵＳＥＲ', key: 'home city', value: 'KYOTO' }
  const json = JSON.stringify(createPortableBackupEnvelope({
    app: 'islemind', version: 2, exportedAt: 2, conversations: [], providers: [], settings: null,
    context: {
      memories: [incoming, change === 'superseded fact' ? { ...incomingFact, value: 'Tokyo', supersedesId: fact.id } : incomingFact],
      documents: [{ ...note, id: ' saved   note ' }], chunks: [{ ...passage, id: 'new', content: 'Restored text' }],
    },
  }, selection))
  try {
    if (change !== 'new memory with same ID') await repository.saveMemory(memory)
    if (change !== 'new document') await repository.saveDocument(note, [passage])
    let expected = await repository.loadSnapshot()
    const confirmRestore = jest.fn(async () => {
      if (change === 'edited memory' || change === 'new memory with same ID') {
        await repository.saveMemory({ ...memory, content: 'Local edit' })
      }
      if (change === 'deleted memory') await repository.deleteMemory(memory.id)
      if (change === 'new duplicate text') {
        await repository.saveMemory({ ...memory, id: 'other', content: 'Restored memory', status: 'disabled' })
      }
      if (change === 'new equivalent fact' || change === 'superseded fact') await repository.saveMemory(fact)
      if (change === 'edited document' || change === 'new document') {
        await repository.saveDocument(note, [{ ...passage, content: 'Local edit' }])
      }
      if (change === 'deleted document') await repository.deleteDocument(note.id)
      if (change === 'changed after planning') mockBeforeEnvelopeWrite.mockImplementationOnce(async () => {
        await repository.updateMemoryStatus(memory.id, 'disabled')
        expected = await repository.loadSnapshot()
      })
      if (change === 'other scope') await repository.saveMemory({ ...fact, conversationId: 'other-chat' })
      if (change === 'unrelated additions') {
        await repository.saveMemory({ ...fact, key: 'country' })
        await repository.saveDocument({ ...note, id: 'another' }, [{ ...passage, id: 'another-0', documentId: 'another' }])
      }
      if (change === 'retrieval only') await repository.markFtsHits(await repository.searchFts({ query: 'Stored', limit: 1 }))
      expected = await repository.loadSnapshot()
      return true
    })
    const result = await payload.importJson(json, { confirmRestore })
    expect(confirmRestore).toHaveBeenCalledTimes(1)
    if (change === 'other scope' || change === 'unrelated additions' || change === 'retrieval only') {
      expect(result).toMatchObject({ ok: true })
      const after = await repository.loadSnapshot()
      expect(after.memories).toContainEqual(expect.objectContaining({ id: memory.id, content: 'Restored memory' }))
      expect(after.chunks).toContainEqual(expect.objectContaining({ id: 'new', content: 'Restored text' }))
      if (change !== 'retrieval only') expect(after.memories).toContainEqual(expected.memories.find(item => item.id === 'other'))
      if (change === 'unrelated additions') expect(after.documents).toContainEqual(expect.objectContaining({ id: 'another' }))
      if (change === 'retrieval only') expect(expected.chunks[0].lastHitAt).toBe(40)
    } else {
      expect(result).toMatchObject({ ok: false, reason: 'preview_changed' })
      expect(mockBeforeKnowledgeReplacement).not.toHaveBeenCalled()
      expect(await repository.loadSnapshot()).toEqual(expected)
      if (change === 'edited document') expect(await payload.importJson(json, { confirmRestore: () => true })).toMatchObject({ ok: true })
    }
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
    expect(mockSecureRecords.size).toBe(0)
  } finally { close() }
})

it('excludes temporary self-test documents and their chunks from backup without changing the local snapshot', async () => {
  const { repository, payload, selection, close } = openKnowledgeDateFixture()
  const title = 'Self test islemind_canary_abc_1'
  try {
    for (const id of ['knowledge-self-test-abc-1-xyz', 'knowledge-document-abc-1-xyz']) {
      await repository.saveDocument({ schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id, title, mimeType: 'text/plain',
        size: 80, chunkCount: 1, status: 'ready', createdAt: 10, updatedAt: 10 }, [
        { schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: `chunk-${id}`, documentId: id, title, content: title, ordinal: 0, createdAt: 10 },
      ])
    }
    const before = await repository.loadSnapshot()
    const { context } = await payload.exportPayload({ selection })
    expect(context?.documents.map(item => item.id)).toEqual(['knowledge-document-abc-1-xyz'])
    expect(context?.chunks.map(item => item.documentId)).toEqual(['knowledge-document-abc-1-xyz'])
    expect(await repository.loadSnapshot()).toEqual(before)
  } finally { close() }
})

it('excludes only temporary self-test memories from both knowledge and Mem0 backups', async () => {
  const { repository, payload, selection, close } = openKnowledgeDateFixture()
  const conversationId = 'self-test-islemind_canary_abc_1'
  const manual: KnowledgeMemoryWrite = { conversationId, scope: { kind: 'conversation', id: conversationId },
    content: 'User preference: islemind_canary_abc_1 preferred answer = mint-echo', status: 'active', sourceKind: 'manual' }
  const extracted: KnowledgeMemoryWrite = { ...manual, content: 'Paraphrased candidate', status: 'pending',
    sourceKind: 'model', sourceMessageIds: ['self-test-user-islemind_canary_abc_1'] }
  try {
    await repository.saveMemory({ ...manual, id: 'temporary' })
    await repository.saveMemory({ ...extracted, id: 'paraphrased' })
    await repository.saveMemory({ ...extracted, id: 'automatic', sourceKind: 'deterministic' })
    await repository.saveMemory({ ...manual, id: 'copy', scope: { kind: 'user', id: 'local-user' } })
    await repository.saveMemory({ ...manual, id: 'reviewed', lastConfirmedAt: 20 })
    await repository.saveMemory({ ...extracted, id: 'confirmed', status: 'active', lastConfirmedAt: 20 })
    await repository.saveMemory({ ...extracted, id: 'other', sourceMessageIds: ['another-message'] })
    const before = await repository.loadSnapshot()
    const { context, mem0 } = await payload.exportPayload({ selection })
    const retained = ['confirmed', 'copy', 'other', 'reviewed']
    expect(context?.memories.map(item => item.id).sort()).toEqual(retained)
    expect(mem0?.memories.map(item => item.id).sort()).toEqual(retained)
    expect(await repository.loadSnapshot()).toEqual(before)
  } finally { close() }
})

it.each([0, 8_640_000_000_000_000, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER])(
  'reads retained local source date %s through reopened SQLite without rewriting it', async updatedAt => {
    const fixture = openSqliteImportFixture()
    const repository = createSqliteKnowledgeRepository(fixture.provider, { clock: { now: () => 40 } })
    const document: KnowledgeDocumentRecord = { schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'retained-source-document', title: 'Retained date source',
      mimeType: 'text/plain', size: 128, chunkCount: 1, status: 'ready' as const, createdAt: 0, updatedAt }
    const chunks: KnowledgeChunkRecord[] = [{ schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: 'retained-source-chunk', documentId: document.id,
      title: document.title, content: 'Retained source text 日本語 😀', ordinal: 0, createdAt: 0 }]
    const original = JSON.stringify({ document, chunks })
    try {
      await repository.saveDocument(document, chunks)
      const memory = await repository.saveMemory({ id: 'retained-source-memory', content: 'Retained source memory 日本語 😀',
        status: 'active', scope: { kind: 'conversation', id: 'retained-source-conversation' }, sourceKind: 'manual', createdAt: 0, updatedAt })
      const before = JSON.stringify(await repository.loadSnapshot())
      const reopened = createSqliteKnowledgeRepository(fixture.provider, { clock: { now: () => 41 } })
      expect(await reopened.readLocalSource({ type: 'knowledge', documentId: document.id })).toEqual({ type: 'knowledge', document, chunks })
      expect(await reopened.readLocalSource({ type: 'memory', memoryId: memory.id, conversationId: 'retained-source-conversation' }))
        .toEqual({ type: 'memory', memory })
      expect(JSON.stringify(await reopened.loadSnapshot())).toBe(before)
      expect(JSON.stringify({ document, chunks })).toBe(original)
    } finally { fixture.close() }
  },
)

const importedMemoryDateCases: { kind: 'Mem0' | 'knowledge backup'; value: number | string; expected: number; isoFallback?: string }[] = [
  { kind: 'Mem0', value: 8_640_000_000_000_001, expected: 40 },
  { kind: 'Mem0', value: '8640000000000001', expected: 40 },
  { kind: 'knowledge backup', value: 8_640_000_000_000_001, expected: 40 },
  { kind: 'Mem0', value: 8_640_000_000_000_001, expected: 120, isoFallback: '1970-01-01T00:00:00.120Z' },
  { kind: 'Mem0', value: 0, expected: 0 },
  { kind: 'Mem0', value: 8_640_000_000_000_000, expected: 8_640_000_000_000_000 },
  { kind: 'knowledge backup', value: 0, expected: 0 },
  { kind: 'knowledge backup', value: 8_640_000_000_000_000, expected: 8_640_000_000_000_000 },
]

it('preserves a committed Mem0 import when cancellation arrives before its result', async () => {
  const { repository, payload, reportFailure, close } = openKnowledgeDateFixture()
  const controller = new AbortController()
  const originalImport = repository.importMemories
  const importMemories = jest.spyOn(repository, 'importMemories').mockImplementation(async (memories, options) => {
    const imported = await originalImport(memories, options)
    controller.abort()
    return imported
  })
  try {
    const result = await payload.importJson(JSON.stringify({ memories: [{ id: 'committed-memory', memory: 'Committed imported memory' }] }),
      { signal: controller.signal })

    expect(controller.signal.aborted).toBe(true)
    expect(result).toEqual({ ok: true, kind: 'mem0', memories: 1 })
    expect(await repository.listMemories()).toEqual([expect.objectContaining({
      id: 'committed-memory', content: 'Committed imported memory', status: 'pending',
    })])
    expect(reportFailure).not.toHaveBeenCalled()
  } finally {
    importMemories.mockRestore()
    close()
  }
})

it.each(['cancellation', 'storage failure'] as const)('rolls back a Mem0 import stopped by %s during its SQLite write', async stop => {
  const { repository, payload, executor, close } = openKnowledgeDateFixture()
  const controller = new AbortController()
  const originalRun = executor.run
  const retained = await repository.saveMemory({ id: 'retained-memory', content: 'Retained local memory',
    status: 'active', sourceKind: 'manual', createdAt: 10, updatedAt: 10 })
  const write = jest.spyOn(executor, 'run').mockImplementationOnce(async (source, parameters) => {
    const result = await originalRun(source, parameters)
    controller.abort()
    if (stop === 'storage failure') throw new Error('Memory write failed')
    return result
  })
  try {
    const result = await payload.importJson(JSON.stringify({ memories: [
      { id: 'cancelled-memory', memory: 'Cancelled imported memory' },
      { id: 'unwritten-memory', memory: 'Unwritten imported memory' },
    ] }), { signal: controller.signal })

    expect(write).toHaveBeenCalledTimes(1)
    expect(controller.signal.aborted).toBe(true)
    expect(result).toEqual({ ok: false, kind: 'invalid',
      reason: stop === 'cancellation' ? 'operation_cancelled' : 'persistence_failed' })
    expect(await repository.listMemories()).toEqual([retained])
  } finally {
    write.mockRestore()
    close()
  }
})

it.each(importedMemoryDateCases)('round-trips $kind date $value through SQLite import and backup export', async ({ kind, value, expected, isoFallback }) => {
  const { repository, payload, selection, clock, reportFailure, close } = openKnowledgeDateFixture()
  const systemNow = jest.spyOn(Date, 'now').mockReturnValue(clock.now())
  const memory = { id: 'imported-date', content: 'Retained imported memory', status: 'active' as const, sourceKind: 'manual' as const,
    createdAt: Number(value), updatedAt: Number(value), validFrom: 0, validUntil: 8_640_000_000_000_000 }
  const incoming = kind === 'Mem0'
    ? { schema: 'islemind.mem0.v1', memories: [{ id: memory.id, memory: memory.content,
      metadata: { islemind_created_at_ms: value, islemind_updated_at_ms: value, islemind_source_kind: memory.sourceKind,
        islemind_valid_from_ms: memory.validFrom, islemind_valid_until_ms: memory.validUntil },
      created_at: isoFallback, updated_at: isoFallback }] }
    : createPortableBackupEnvelope({ app: 'islemind', version: 2, exportedAt: 30, conversations: [], providers: [], settings: null,
      context: { memories: [memory], documents: [], chunks: [] } }, selection, 30)
  const json = JSON.stringify(incoming)
  try {
    const local = await repository.saveMemory({ id: 'retained-local', content: 'Retained local memory', status: 'active',
      sourceKind: 'manual', createdAt: 10, updatedAt: 10 })
    expect((await payload.importJson(json)).ok).toBe(true)
    const exported = await payload.exportPayload({ selection })
    expect(exported.context!.memories.find(item => item.id === memory.id)).toMatchObject({ id: memory.id, content: memory.content,
      status: kind === 'Mem0' ? 'pending' : 'active', createdAt: expected, updatedAt: expected,
      validFrom: memory.validFrom, validUntil: memory.validUntil })
    expect(exported.mem0!.memories.find(item => item.id === memory.id)).toMatchObject({ id: memory.id, memory: memory.content,
      created_at: new Date(expected).toISOString(), updated_at: new Date(expected).toISOString() })
    expect((await repository.loadSnapshot()).memories).toContainEqual(local)
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
    expect(reportFailure).not.toHaveBeenCalled()
    expect(JSON.stringify(incoming)).toBe(json)
  } finally {
    systemNow.mockRestore()
    close()
  }
})

it.each(['createdAt', 'updatedAt'] as const)('exports an existing SQLite memory with invalid %s without rewriting its data', async field => {
  const { repository, payload, selection, reportFailure, close } = openKnowledgeDateFixture()
  const invalid = 8_640_000_000_000_001
  try {
    const legacy = await repository.saveMemory({ id: 'legacy-date', content: 'Retained legacy memory', status: 'active',
      sourceKind: 'manual', createdAt: 2, updatedAt: 3, [field]: invalid })
    await repository.saveMemory({ id: 'valid-date', content: 'Retained valid memory', status: 'active',
      sourceKind: 'manual', createdAt: 4, updatedAt: 5 })
    const before = JSON.stringify(await repository.loadSnapshot())
    const exported = await payload.exportPayload({ selection })
    expect(exported.context!.memories.find(item => item.id === legacy.id)).toMatchObject({ id: legacy.id, content: legacy.content,
      createdAt: legacy.createdAt, updatedAt: legacy.updatedAt })
    const serialized = JSON.parse(JSON.stringify(exported))
    const mem0 = serialized.mem0.memories.find((item: { id: string }) => item.id === legacy.id)
    const isoField = field === 'createdAt' ? 'created_at' : 'updated_at'
    expect(mem0).not.toHaveProperty(isoField)
    const validField = field === 'createdAt' ? 'updatedAt' : 'createdAt'
    expect(mem0[field === 'createdAt' ? 'updated_at' : 'created_at']).toBe(new Date(legacy[validField]).toISOString())
    expect(mem0).toMatchObject({ id: legacy.id, memory: legacy.content, metadata: {
      islemind_created_at_ms: legacy.createdAt, islemind_updated_at_ms: legacy.updatedAt,
    } })
    const valid = exported.mem0!.memories.find(item => item.id === 'valid-date')!
    expect(valid.created_at).toBe(new Date(4).toISOString())
    expect(valid.updated_at).toBe(new Date(5).toISOString())
    expect(JSON.stringify(await repository.loadSnapshot())).toBe(before)
    expect(reportFailure).not.toHaveBeenCalled()
  } finally { close() }
})

it.each(['before preparation', 'during apply', 'before interrupted cleanup'] as const)('preserves unreadable local usage added %s instead of overwriting it', async timing => {
  const fixture = openSqliteImportFixture()
  const usage = createSqliteUsagePortableSnapshotRepository(fixture.provider)
  const records = createSqliteUsageRecordRepository(fixture.provider)
  mockUsage = usage
  try {
    const original = createUsageRestoreTestRecord('original', 7)
    const incoming = { ...await usage.load(), records: [createUsageRestoreTestRecord('backup', 11)] }
    await records.append(original)
    const addUnreadable = async () => {
      await records.append(createUsageRestoreTestRecord('unreadable', 23))
      fixture.native.prepare('UPDATE usage_records SET recordJson = ? WHERE id = ?').run('{incomplete', 'unreadable')
    }
    if (timing === 'during apply') mockBeforeUsageReplacement.mockImplementationOnce(addUnreadable)
    else await addUnreadable()
    if (timing === 'before interrupted cleanup') mockBeforeRecoveryRemove.mockImplementation(key => {
      if (key === PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY) throw new Error('Journal cleanup interrupted')
    })

    const result = await importPortableApplicationDataWithRecovery(() => ({ ...plan(['usage', 'documents']), usage: incoming }))
    if (timing === 'before interrupted cleanup') {
      expect(result).toEqual({ status: 'recovery_required', cancellationObserved: false })
      expect(JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!)).toMatchObject({ phase: 'restored' })
      mockBeforeRecoveryRemove.mockReset()
      await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'restored' })
    } else {
      expect(result).toMatchObject({ status: 'rolled_back', cancellationObserved: false,
        reason: timing === 'during apply' ? 'preview_changed' : 'usage_unreadable' })
    }
    if (timing !== 'during apply') expect(mockBeforeUsageReplacement).not.toHaveBeenCalled()
    expect(mockDocumentWrite).not.toHaveBeenCalled()
    expect(await records.listAll()).toEqual([original])
    expect(fixture.native.prepare('SELECT recordJson FROM usage_records WHERE id = ?').get('unreadable'))
      .toEqual({ recordJson: '{incomplete' })
    expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
    await expect(importPortableApplicationDataWithRecovery(() => plan(['documents']))).resolves.toMatchObject({ status: 'committed' })
    expect(mockDocuments[0].title).toBe('Restored')
  } finally {
    mockUsage = undefined
    fixture.close()
  }
})

it.each(['during review', 'after approval', 'migration marker'] as const)(
  'requires a fresh usage review when the local ledger changes: %s', async timing => {
    const fixture = openSqliteImportFixture()
    const usage = createSqliteUsagePortableSnapshotRepository(fixture.provider)
    const records = createSqliteUsageRecordRepository(fixture.provider)
    mockUsage = usage
    const unused = async () => { throw new Error('Unexpected port in a usage-only restore') }
    const payload = createPortableDataPayloadRuntime({
      records: { loadSettings: unused, loadProviders: unused, loadSkills: unused, loadMcpServers: unused, loadLanguagePreferenceSource: unused },
      conversations: { loadAll: unused, loadReplacementSnapshot: unused },
      knowledge: { exportSnapshot: unused, importMemoriesForReview: unused, loadRestoreRevision: unused },
      workspaces: { listScopeIds: unused, exportWorkspaceState: unused, loadRestoreSource: unused },
      usage, documents: { loadSnapshot: unused },
      recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
      now: () => 30, reportFailure: jest.fn(),
    })
    try {
      const original = createUsageRestoreTestRecord('original', 7)
      const incoming = createUsageRestoreTestRecord('backup', 11)
      const concurrent = createUsageRestoreTestRecord('concurrent', 23)
      await records.append(original)
      const json = JSON.stringify(createPortableBackupEnvelope({
        app: 'islemind', version: 2, exportedAt: 30, conversations: [], settings: null, providers: [], skills: [], mcpServers: [],
        usage: { ...await usage.load(), records: [incoming] },
      }, { mode: 'selective', categories: ['usage'] }, 30))
      const change = async () => {
        if (timing === 'migration marker') await records.importOnce(LEGACY_CONVERSATION_USAGE_IMPORT, [])
        else await records.append(concurrent)
      }
      const confirmRestore = jest.fn(async () => {
        if (timing === 'after approval') mockBeforeEnvelopeWrite.mockImplementationOnce(change)
        else await change()
        return true
      })

      const result = await payload.importJson(json, { confirmRestore })
      expect(confirmRestore).toHaveBeenCalledTimes(1)
      expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'preview_changed' })
      expect(mockBeforeUsageReplacement).not.toHaveBeenCalled()
      expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
      expect([...mockRecords.keys()].some(key => key.startsWith(PORTABLE_IMPORT_RECOVERY_BLOB_STORAGE_KEY_PREFIX))).toBe(false)
      expect(await usage.load()).toMatchObject({
        records: timing === 'migration marker' ? [original] : [original, concurrent],
        legacyConversationUsageImported: timing === 'migration marker',
      })

      await expect(payload.importJson(json, { confirmRestore: () => true })).resolves.toMatchObject({ ok: true })
      expect(mockBeforeUsageReplacement).toHaveBeenCalledTimes(1)
      expect((await usage.load()).records).toEqual([incoming])
    } finally {
      mockUsage = undefined
      fixture.close()
    }
  },
)

it.each(['unchanged source', 'usage during apply', 'price during apply', 'usage during rollback'] as const)(
  'protects the SQLite usage ledger when restoring with %s', async timing => {
    const fixture = openSqliteImportFixture()
    const usage = createSqliteUsagePortableSnapshotRepository(fixture.provider)
    const records = createSqliteUsageRecordRepository(fixture.provider)
    mockUsage = usage
    const original = createUsageRestoreTestRecord('original', 7)
    const backup = createUsageRestoreTestRecord('backup', 11)
    const concurrent = createUsageRestoreTestRecord('concurrent', 23)
    const price = { id: 'local-price', modelPattern: 'model-1', displayName: 'Local price', version: 'v1',
      effectiveFrom: 0, source: 'manual', rates: {
        inputNanodollarsPerMillionTokens: 12, outputNanodollarsPerMillionTokens: 16, reasoningBilling: 'included-in-output',
      } } as const
    let localWriteVerified = false
    try {
      expect(await records.append(original)).toBe(true)
      const source = await usage.load()
      const incoming = { ...source, records: [backup] }
      const writeDuringReplacement = async () => {
        if (timing === 'price during apply') {
          await records.savePricingEntry(price)
          expect(await records.listPricingEntries()).toEqual([price])
        } else {
          expect(await records.append(concurrent)).toBe(true)
          expect(await records.listAll()).toContainEqual(concurrent)
        }
        localWriteVerified = true
      }
      if (timing === 'usage during rollback') {
        mockBeforeEnvelopeWrite.mockImplementation(envelope => {
          if (envelope.phase === 'applying' && envelope.activeParticipantIndex === undefined &&
              envelope.participants[envelope.appliedParticipantCount - 1] === 'usage') {
            mockBeforeUsageReplacement.mockImplementationOnce(async () => {
              fixture.beforeNextTransaction(writeDuringReplacement)
            })
            throw new Error('Interrupted after usage commit, before journal completion')
          }
        })
      } else if (timing !== 'unchanged source') {
        mockBeforeUsageReplacement.mockImplementationOnce(async () => {
          fixture.beforeNextTransaction(writeDuringReplacement)
        })
      }

      const result = await importPortableApplicationDataWithRecovery(() => ({ ...plan(['usage']), usage: incoming }))
      const readBack = () => createSqliteUsagePortableSnapshotRepository(fixture.provider).load()
      expect(localWriteVerified).toBe(timing !== 'unchanged source')
      if (timing === 'usage during rollback') {
        expect(result).toMatchObject({ status: 'recovery_required' })
        const journal = mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!
        const envelope = JSON.parse(journal) as PortableImportRecoveryEnvelopeV1
        expect(envelope.phase).toBe('rollback_required')
        expect(envelope.participants[envelope.restoreParticipantIndex!]).toBe('usage')
        await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'recovery_required' })
        expect(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(journal)
        await expect(readBack()).resolves.toMatchObject({ records: [concurrent, backup] })
      } else if (timing === 'unchanged source') {
        expect(result).toMatchObject({ status: 'committed' })
        await expect(readBack()).resolves.toEqual(incoming)
      } else {
        expect(result).toMatchObject({ status: 'rolled_back', reason: 'preview_changed' })
        await expect(readBack()).resolves.toMatchObject(timing === 'price during apply'
          ? { records: [original], pricingEntries: [price] }
          : { records: [original, concurrent], pricingEntries: [] })
      }
      if (timing !== 'usage during rollback') expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
    } finally {
      mockUsage = undefined
      fixture.close()
    }
  },
)

it.each(['unchanged', 'new local attempt'] as const)(
  'recovers a v1 usage journal after upgrade with %s', async (localState) => {
    const fixture = openSqliteImportFixture()
    const records = createSqliteUsageRecordRepository(fixture.provider)
    const snapshots = createSqliteUsagePortableSnapshotRepository(fixture.provider)
    mockUsage = snapshots
    const original = createUsageRestoreTestRecord('local', 7)
    const imported = createUsageRestoreTestRecord('imported', 11)
    const newer = createUsageRestoreTestRecord('newer', 23)
    const asV1 = ({ records, dailyRollups, pricingEntries }: UsagePortableSnapshot): UsagePortableSnapshot => ({
      schema: LEGACY_USAGE_PORTABLE_SNAPSHOT_SCHEMA, records, dailyRollups, pricingEntries,
    })
    try {
      expect(await records.append(original)).toBe(true)
      const source = asV1(await snapshots.load())
      const target = { ...source, records: [imported] }
      mockBeforeEnvelopeWrite.mockImplementation(envelope => {
        if (envelope.phase === 'rollback_required' || (envelope.phase === 'applying' &&
          envelope.activeParticipantIndex === undefined && envelope.participants[envelope.appliedParticipantCount - 1] === 'usage')) {
          throw new Error('Interrupted after the usage transaction and before the journal transition')
        }
      })
      await expect(importPortableApplicationDataWithRecovery(() => ({ ...plan(['usage']), usage: target })))
        .rejects.toMatchObject({ code: 'write_failed' })
      expect(await records.listAll()).toEqual([imported])

      // Use the older participant list and marker-less sidecar, as stored by V1.
      const journal = JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!) as PortableImportRecoveryEnvelopeV1
      const index = journal.activeParticipantIndex!
      expect(journal.participants[index]).toBe('usage')
      const raw = JSON.stringify({ schema: 'islemind.portable-import-usage.v1', operationId: journal.operationId, selected: true, source, target })
      const digest = `sha256:${require('node:crypto').createHash('sha256').update(raw).digest('hex')}`
      const usageKey = `${PORTABLE_IMPORT_RECOVERY_BLOB_STORAGE_KEY_PREFIX}${journal.operationId}/usage`
      mockRecords.set(usageKey, raw)
      mockRecords.set(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY, JSON.stringify({
        ...journal, participants: journal.participants.slice(0, index + 1),
        preparedBackups: [...journal.preparedBackups.slice(0, index), { participantId: 'usage', digest }],
      }))
      expect(await records.importOnce(LEGACY_CONVERSATION_USAGE_IMPORT, [])).toBe(true)
      if (localState === 'new local attempt') expect(await records.append(newer)).toBe(true)
      mockBeforeEnvelopeWrite.mockReset()
      mockUsage = createSqliteUsagePortableSnapshotRepository(fixture.provider)

      if (localState === 'unchanged') {
        await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'restored' })
        expect(await mockUsage.load()).toMatchObject({ records: [original], legacyConversationUsageImported: true })
        expect(mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
        expect(mockRecords.has(usageKey)).toBe(false)
      } else {
        await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'recovery_required' })
        expect(await mockUsage.load()).toMatchObject({ records: [newer, imported], legacyConversationUsageImported: true })
        const pending = JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!) as PortableImportRecoveryEnvelopeV1
        expect(pending.phase).toBe('rollback_required')
        expect(pending.participants[pending.restoreParticipantIndex!]).toBe('usage')
        expect(mockRecords.get(usageKey)).toBe(raw)
      }
    } finally {
      mockUsage = undefined
      fixture.close()
    }
  },
)

it.each(['none', 'application sidecar', 'journal removal'] as const)(
  'retains unselected chat continuation, compaction usage and logs during document restore (%s)', async interruption => {
    const fixture = openSqliteImportFixture()
    const conversationId = 'unselected-chat'
    const providerId = 'unselected-provider'
    const model = 'unselected-model'
    const compact = createProviderCompactStateRepository({ now: () => 20, openDatabase: async () => ({
      execAsync: sql => fixture.executor.exec(sql),
      runAsync: (sql, ...values) => fixture.executor.run(sql, values),
      async getAllAsync<Row>(sql: string, ...values: SqliteValue[]) {
        return fixture.native.prepare(sql).all(...values) as Row[]
      },
    }) })
    const usage = createProviderCompactUsageStore({ now: () => 20, random: () => 0.5 })
    const originalLog = 'Synthetic local diagnostic entry\n'
    let log = originalLog
    mockClearAllCompactStates.mockImplementation(compact.clearAllCompactStates)
    mockClearCompactUsageRecords.mockImplementation(usage.clearCompactUsageRecords)
    mockClearRuntimeLog.mockImplementation(async () => { log = '' })
    const usageRecord = usage.recordCompactUsage({ mode: 'auto', providerId, model, inputTokens: 240, outputTokens: 40 })
    const assertRetained = async () => {
      expect(await compact.listActiveCompactStates(conversationId, providerId, model)).toEqual([
        expect.objectContaining({ id: 'saved-continuation', responseId: 'synthetic-response' }),
      ])
      expect(usage.listCompactUsageRecords()).toEqual([usageRecord])
      expect(log).toBe(originalLog)
    }
    try {
      await compact.saveCompactState({ id: 'saved-continuation', conversationId, providerId, model, responseId: 'synthetic-response',
        compactItemJson: '{}', sourceMessageStartIndex: 0, sourceMessageEndIndex: 1, status: 'active', createdAt: 10, updatedAt: 10 })
      mockBeforeRecoveryRemove.mockImplementation(key => {
        if ((interruption === 'application sidecar' && key.endsWith('/application_records')) ||
          (interruption === 'journal removal' && key === PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)) throw new Error('Interrupted cleanup')
      })
      await expect(importPortableApplicationDataWithRecovery(() => plan())).resolves.toMatchObject({
        status: interruption === 'none' ? 'committed' : 'recovery_required',
      })
      expect(mockDocuments[0]).toMatchObject({ id: document.id, title: 'Restored' })
      await assertRetained()

      mockBeforeRecoveryRemove.mockReset()
      await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: interruption === 'none' ? 'none' : 'committed' })
      await assertRetained()
    } finally {
      mockBeforeRecoveryRemove.mockReset()
      if (mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)) await recoverInterruptedPortableImport()
      fixture.close()
    }
  },
)

it.each(['missing table', 'missing state', 'invalid message'] as const)('stops incomplete backups but still exports documents from SQLite: %s', async failure => {
  const fixture = openSqliteImportFixture()
  let nextId = 0
  const documents = createSqliteDocumentRepository({ databaseProvider: fixture.provider, createId: () => `doc-${++nextId}`, now: () => 20 })
  const unused = async () => { throw new Error('Unexpected port call in this export fixture') }
  const payload = createPortableDataPayloadRuntime({
    records: { loadSettings: async () => null, loadProviders: async () => [], loadSkills: async () => [],
      loadMcpServers: async () => [], loadLanguagePreferenceSource: async () => 'system' },
    conversations: fixture.conversations,
    knowledge: { loadRestoreRevision: unused, exportSnapshot: async () => ({ memories: [], documents: [], chunks: [] }), importMemoriesForReview: unused },
    workspaces: { listScopeIds: async () => [], exportWorkspaceState: async () => ({ entries: [], activeScopeLinks: {} }), loadRestoreSource: unused },
    usage: { load: async () => ({ schema: 'islemind.usage-portable-snapshot.v1', records: [], dailyRollups: [], pricingEntries: [] }), replace: unused },
    documents,
    recovery: { importApplication: unused },
    now: () => 30,
    reportFailure: jest.fn(),
  })
  try {
    const saved = await documents.create({ title: 'Local notes', body: 'Exact synthetic body\nSecond line.' })
    await fixture.conversations.save(conversationBeforeImport)
    await fixture.conversations.save({ ...conversationBeforeImport, id: 'intact' })
    const exportJsonFile = jest.fn(async () => ({ uri: 'memory-backup' }))
    const application = createPortableDataApplication({
      payload: { ...payload, clearAllData: unused }, transfer: { exportJsonFile, selectJsonFile: unused },
    })
    if (failure === 'missing table') {
      fixture.native.exec('ALTER TABLE conversation_record_state RENAME TO unavailable_conversation_state')
    } else if (failure === 'missing state') {
      fixture.native.prepare('DELETE FROM conversation_record_state WHERE conversationId = ?').run(conversationBeforeImport.id)
    } else {
      fixture.native.prepare('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?')
        .run('{incomplete', conversationBeforeImport.id)
    }
    for (const selection of [{ mode: 'full' }, { mode: 'selective', categories: ['conversations'] },
      { mode: 'selective', categories: ['workspaces'] }] as const) {
      await expect(application.exportToJsonFileDetailed({ selection })).rejects.toThrow(
        failure === 'missing table' ? 'no such table: conversation_record_state' : ConversationRepositoryDataError,
      )
    }
    expect(exportJsonFile).not.toHaveBeenCalled()

    const { json } = await payload.exportJson({ selection: { mode: 'selective', categories: ['documents'] } })
    expect(JSON.parse(json)).toMatchObject({ selection: { mode: 'selective', categories: ['documents'] },
      payload: { savedDocuments: [saved], conversations: [], providers: [], settings: null } })
    expect(await documents.get(saved.id)).toEqual(saved)
  } finally { fixture.close() }
})

it.each([
  ['conversations', 'conversation_record_state'],
  ['knowledge', 'knowledge_documents'],
] as const)('restores a selected document from backup while unselected %s storage is unreadable', async (category, table) => {
  const fixture = openSqliteImportFixture()
  const documents = createSqliteDocumentRepository({ databaseProvider: fixture.provider, createId: () => 'doc-local', now: () => 20 })
  const knowledge = createSqliteKnowledgeRepository(fixture.provider, { clock: { now: () => 20 } })
  mockSqliteKnowledge = knowledge
  try {
    const local = await documents.create({ title: 'Local notes', body: 'Original body' })
    const restored = { ...local, title: 'Restored notes', body: 'Backup body\nSecond line.', revision: 'backup-1', updatedAt: 30 }
    mockDocuments = [local]
    mockDocumentWrite.mockImplementation(async (...args) => {
      await documents.replaceSnapshot(...args)
      mockDocuments = [...await documents.loadSnapshot()]
    })
    await fixture.conversations.save(conversationBeforeImport)
    await knowledge.saveMemory({ id: 'local-memory', content: 'Local knowledge', status: 'active', sourceKind: 'manual', confidence: 1, createdAt: 10, updatedAt: 10 })
    const knowledgeBefore = await knowledge.loadSnapshot()
    fixture.native.exec(`ALTER TABLE ${table} RENAME TO unavailable_source`)
    const restoring = (categories: PortableApplicationImportPlan['selection']['categories']) => importPortableApplicationDataWithRecovery(() => ({
      ...plan(categories), conversations: [conversationFromBackup], savedDocuments: [restored],
    }))

    await expect(restoring(['documents', category])).resolves.toMatchObject({ status: 'rolled_back' })
    expect(await documents.get(local.id)).toEqual(local)
    let committedOperation: string | undefined
    mockBeforeEnvelopeWrite.mockImplementation(envelope => {
      if (envelope.phase === 'committed') committedOperation = envelope.operationId
    })
    await expect(restoring(['documents'])).resolves.toMatchObject({ status: 'committed' })
    // Restoring a saved document assigns a new revision under the restore operation.
    expect(committedOperation).toEqual(expect.any(String))
    expect(await documents.get(local.id)).toEqual({ ...restored, revision: `import:${committedOperation}:0` })

    fixture.native.exec(`ALTER TABLE unavailable_source RENAME TO ${table}`)
    expect(await fixture.conversations.loadRecord(conversationBeforeImport.id)).toEqual(conversationBeforeImport)
    expect(await knowledge.loadSnapshot()).toEqual(knowledgeBefore)
  } finally {
    mockSqliteKnowledge = undefined
    fixture.close()
  }
})

it.each([
  'with same-content local memories',
  'after building the plan',
  'before the replacement transaction',
  'retrieval before the replacement transaction',
  'after committing knowledge with a concurrent save',
  'rolling back same-content local memories',
  'recovering after an interruption and retrieval',
  'recovering after an interruption and a new indexed document',
] as const)(
  'restores knowledge without discarding a local memory: %s', async timing => {
    const fixture = openSqliteImportFixture()
    const clock = { now: () => 40 }
    const repository = createSqliteKnowledgeRepository(fixture.provider, { clock })
    const knowledge = createPortableKnowledgeSnapshotService({
      repository, clock, fallbackChunkTitle: () => 'Knowledge fixture', replaceSnapshot: repository.replaceSnapshot,
    })
    mockSqliteKnowledge = repository
    mockPortableKnowledge = knowledge
    const unused = async () => { throw new Error('Unexpected port call in knowledge-only restore') }
    const payload = createPortableDataPayloadRuntime({
      records: { loadSettings: unused, loadProviders: unused, loadSkills: unused, loadMcpServers: unused, loadLanguagePreferenceSource: unused },
      conversations: { loadAll: unused, loadReplacementSnapshot: unused },
      knowledge: { ...knowledge, loadRestoreRevision: repository.loadRestoreRevision },
      workspaces: { listScopeIds: unused, exportWorkspaceState: unused, loadRestoreSource: unused },
      usage: { load: unused, replace: unused },
      documents: { loadSnapshot: unused },
      recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
      now: clock.now,
      reportFailure: jest.fn(),
    })
    const memory = (id: string, at: number) => ({
      id, content: `Synthetic memory ${id}`, status: 'active', sourceKind: 'manual', confidence: 1, createdAt: at, updatedAt: at,
    } satisfies KnowledgeMemoryWrite)
    const imported = memory('from-backup', 30)
    const importedMemory = expect.objectContaining({ id: imported.id, content: imported.content })
    const backup = createPortableBackupEnvelope({
      app: 'islemind', version: 2, exportedAt: 30, conversations: [], providers: [], settings: null,
      context: { memories: [imported], documents: [], chunks: [] },
    }, { mode: 'selective', categories: ['knowledge'] }, 30)
    try {
      const existing = memory('existing', 10)
      const retained = [await repository.saveMemory(existing)]
      const retrievalBeforeApply = timing === 'retrieval before the replacement transaction'
      const retrievalBeforeRecovery = timing === 'recovering after an interruption and retrieval'
      const documentAddedBeforeRecovery = timing === 'recovering after an interruption and a new indexed document'
      const interruptedBeforeRecovery = retrievalBeforeRecovery || documentAddedBeforeRecovery
      const concurrentRetrieval = retrievalBeforeApply || retrievalBeforeRecovery
      const rollbackWithoutConcurrentSave = timing === 'rolling back same-content local memories' || interruptedBeforeRecovery
      const rollbackWithConcurrentSave = timing === 'after committing knowledge with a concurrent save'
      if (timing === 'with same-content local memories' || timing === 'rolling back same-content local memories') {
        retained.unshift(await repository.saveMemory({ ...memory('same-content', 15), content: existing.content }))
        expect((await repository.loadSnapshot()).memories).toEqual(retained)
        expect(retained.map(({ id }) => id)).toEqual(['same-content', 'existing'])
      }
      const chunk = {
        schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: 'chunk', documentId: 'doc', title: 'Document',
        content: 'Synthetic document chunk', ordinal: 0, createdAt: 10, embeddingProvider: 'provider',
      } as const
      const readEmbedding = () => fixture.executor.getFirst<{ source: string; model: string; embeddingJson: string }>(
        'SELECT source, model, embeddingJson FROM chunk_embeddings WHERE chunkId = ?', [chunk.id],
      )
      const embedding = { source: 'provider', model: 'synthetic-vector', embeddingJson: '[1,0]' }
      const document = {
        schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: chunk.documentId, title: chunk.title, mimeType: 'text/plain',
        size: chunk.content.length, chunkCount: 1, status: 'ready', createdAt: 10, updatedAt: 10,
      } as const
      const saveIndexedDocument = async () => {
        await repository.saveDocument(document, [chunk])
        const hybrid = createSqliteKnowledgeHybridIndex(fixture.provider, {
          repository, clock, queryEmbedding: { resolve: unused },
          resolveProviderEmbeddingState: () => ({ configured: true, supportsEmbeddings: true }),
          embedWithProvider: async () => ({ embedding: [1, 0], model: embedding.model }),
        })
        await expect(hybrid.upgradeProviderEmbeddings([chunk], { provider: 'offline-fixture', signal: new AbortController().signal }))
          .resolves.toMatchObject({ succeeded: 1 })
        await expect(readEmbedding()).resolves.toEqual(embedding)
      }
      if (concurrentRetrieval) await saveIndexedDocument()
      let retrievalCompleted = false
      const retrieveRetainedRecords = async () => {
        const hits = await repository.searchMemories({ query: 'existing', limit: 1, statuses: ['active'], scopes: [retained[0].scope] })
        expect(hits.map(({ id }) => id)).toEqual([existing.id])
        const chunks = await repository.searchFts({ query: 'document', limit: 1 })
        expect(chunks.map(({ id }) => id)).toEqual([chunk.id])
        await repository.markFtsHits(chunks)
        const hitSnapshot = await repository.loadSnapshot()
        expect(hitSnapshot.memories.find(({ id }) => id === existing.id)).toEqual({ ...retained[0], lastHitAt: clock.now() })
        expect(hitSnapshot.chunks).toEqual([{ ...chunk, lastHitAt: clock.now() }])
        retrievalCompleted = true
      }
      let saved: Awaited<ReturnType<typeof repository.saveMemory>> | undefined
      let appliedMemories: Awaited<ReturnType<typeof repository.loadSnapshot>>['memories'] | undefined
      const saveConcurrentMemory = async () => {
        saved = await repository.saveMemory(memory('concurrent-save', 20))
        expect((await repository.loadSnapshot()).memories).toContainEqual(saved)
      }
      if (timing === 'after building the plan') {
        mockBeforeEnvelopeWrite.mockImplementationOnce(async (envelope) => {
          expect(envelope.phase).toBe('preparing')
          await saveConcurrentMemory()
        })
      } else if (timing === 'before the replacement transaction') {
        mockBeforeKnowledgeReplacement.mockImplementationOnce(async () => {
          fixture.beforeNextTransaction(saveConcurrentMemory)
        })
      } else if (retrievalBeforeApply) {
        mockBeforeKnowledgeReplacement.mockImplementationOnce(async () => {
          fixture.beforeNextTransaction(retrieveRetainedRecords)
        })
      } else if (rollbackWithConcurrentSave || rollbackWithoutConcurrentSave) {
        mockBeforeEnvelopeWrite.mockImplementation(async envelope => {
          if (envelope.phase === 'applying' && envelope.activeParticipantIndex === undefined &&
              envelope.participants[envelope.appliedParticipantCount - 1] === 'knowledge') {
            appliedMemories = (await repository.loadSnapshot()).memories
            if (rollbackWithConcurrentSave) await saveConcurrentMemory()
            if (retrievalBeforeRecovery) await retrieveRetainedRecords()
            throw new Error('Interrupted after knowledge commit, before journal completion')
          }
          if (interruptedBeforeRecovery && envelope.phase === 'rollback_required') {
            throw new Error('Interrupted before recording rollback')
          }
        })
      }

      const result = await payload.importJson(JSON.stringify(backup))
      if (interruptedBeforeRecovery) {
        expect((await repository.loadSnapshot()).memories).toContainEqual(importedMemory)
        const journal = JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!) as PortableImportRecoveryEnvelopeV1
        expect(journal.phase).toBe('applying')
        expect(journal.participants[journal.activeParticipantIndex!]).toBe('knowledge')
        if (documentAddedBeforeRecovery) {
          await saveIndexedDocument()
          const hits = await repository.searchFts({ query: 'document', limit: 1 })
          expect(hits.map(({ id }) => id)).toEqual([chunk.id])
          await repository.markFtsHits(hits)
        }
        mockBeforeEnvelopeWrite.mockReset()
        mockSqliteKnowledge = createSqliteKnowledgeRepository(fixture.provider, { clock })
        const reads = documentAddedBeforeRecovery ? jest.spyOn(fixture.executor, 'getAll') : undefined
        try {
          await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'restored' })
          if (reads) {
            expect(reads.mock.calls.map(([sql]) => sql).filter(sql => /\bFROM\s+knowledge_(?:documents|chunks)\b/i.test(sql)))
              .toEqual([])
          }
        } finally {
          reads?.mockRestore()
        }
      }
      const { memories, documents, chunks } = await repository.loadSnapshot()
      const importedMemories = memories.filter(({ id }) => id === imported.id)
      if (concurrentRetrieval) {
        expect(retrievalCompleted).toBe(true)
      }
      if (concurrentRetrieval || documentAddedBeforeRecovery) {
        expect(documents).toEqual([document])
        expect(chunks).toEqual([{ ...chunk, lastHitAt: clock.now() }])
        await expect(readEmbedding()).resolves.toEqual(embedding)
      }
      if (documentAddedBeforeRecovery) {
        const hits = await repository.searchFts({ query: 'document', limit: 1 })
        expect(hits.map(({ id }) => id)).toEqual([chunk.id])
      }
      if (timing === 'after building the plan' || timing === 'before the replacement transaction' || rollbackWithConcurrentSave) {
        expect(saved?.id).toBe('concurrent-save')
      }
      const expectedRetained = concurrentRetrieval ? retained.map((memory) => ({ ...memory, lastHitAt: clock.now() })) : retained
      expect(memories.filter(({ id }) => id !== imported.id)).toEqual(saved ? [saved, ...expectedRetained] : expectedRetained)
      if (rollbackWithConcurrentSave || rollbackWithoutConcurrentSave) {
        expect(appliedMemories).toContainEqual(importedMemory)
      }
      if (rollbackWithConcurrentSave) {
        expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'recovery_required' })
        expect(importedMemories).toEqual([importedMemory])
        const journal = mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!
        const envelope = JSON.parse(journal) as PortableImportRecoveryEnvelopeV1
        expect(envelope.phase).toBe('rollback_required')
        expect(envelope.participants[envelope.restoreParticipantIndex!]).toBe('knowledge')

        await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'recovery_required' })
        expect((await repository.loadSnapshot()).memories).toEqual(memories)
        expect(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(journal)
        return
      }
      await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'none' })
      if (timing === 'before the replacement transaction' || rollbackWithoutConcurrentSave) {
        expect(result).toEqual({
          ok: false, kind: 'invalid', reason: rollbackWithoutConcurrentSave ? 'persistence_failed' : 'preview_changed',
        })
        expect(importedMemories).toEqual([])
      } else {
        expect(result).toEqual({ ok: true, kind: 'islemind', conversations: 0 })
        expect(importedMemories).toEqual([importedMemory])
      }
    } finally {
      try {
        if (mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)) {
          mockBeforeEnvelopeWrite.mockReset()
          mockRecords.clear()
          await recoverInterruptedPortableImport()
        }
      } finally {
        mockSqliteKnowledge = undefined
        mockPortableKnowledge = undefined
        fixture.close()
      }
    }
  },
)

it.each([
  {
    change: 'replacement bodies',
    memoryChange: { content: 'Restored note' },
    chunkChange: { content: 'Restored passage' },
    oldChunkQuery: 'original',
    newChunkQuery: 'restored',
  },
  {
    change: 'a changed memory status and a changed chunk title',
    memoryChange: { status: 'disabled' as const },
    chunkChange: { title: 'Restored heading' },
    oldChunkQuery: 'sourceheading',
    newChunkQuery: 'restored',
  },
])('does not carry a late retrieval hit to $change using the same IDs', async ({ memoryChange, chunkChange, oldChunkQuery, newChunkQuery }) => {
  const fixture = openSqliteImportFixture()
  const repository = createSqliteKnowledgeRepository(fixture.provider, { clock: { now: () => 40 } })
  try {
    const memory = await repository.saveMemory({
      id: 'memory', content: 'Original note', status: 'active', sourceKind: 'manual', createdAt: 10, updatedAt: 10,
    })
    const chunk = {
      schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: 'chunk', documentId: 'doc', title: 'Sourceheading',
      content: 'Original passage', ordinal: 0, createdAt: 10,
    } as const
    await repository.saveDocument({
      schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: chunk.documentId, title: 'Document',
      mimeType: 'text/plain', size: chunk.content.length, chunkCount: 1, status: 'ready', createdAt: 10, updatedAt: 10,
    }, [chunk])
    const before = await repository.loadSnapshot()
    const target = {
      ...before,
      memories: [{ ...memory, ...memoryChange, lastHitAt: 30 }],
      chunks: [{ ...chunk, ...chunkChange, lastHitAt: 30 }],
    }

    const memorySearch = { query: 'original', limit: 1, statuses: ['active'], scopes: [memory.scope] } as const
    const oldChunkHits = await repository.searchFts({ query: oldChunkQuery, limit: 1 })
    expect(oldChunkHits.map(({ id }) => id)).toEqual([chunk.id])
    fixture.beforeNextTransaction(() => repository.replaceSnapshot(target, { expectedSnapshots: [before] }))
    expect((await repository.searchMemories(memorySearch)).map(({ id }) => id)).toEqual([memory.id])
    await repository.markFtsHits(oldChunkHits)
    expect(await repository.loadSnapshot()).toEqual(target)

    expect(await repository.searchMemories(memorySearch)).toEqual([])
    expect(await repository.searchFts({ query: oldChunkQuery, limit: 1 })).toEqual([])
    expect((await repository.searchFts({ query: newChunkQuery, limit: 1 })).map(({ id }) => id)).toEqual([chunk.id])
  } finally {
    fixture.close()
  }
})

it('keeps the newer hit time when memory and chunk hits finish out of order', async () => {
  const fixture = openSqliteImportFixture()
  let now = 10
  const repository = createSqliteKnowledgeRepository(fixture.provider, { clock: { now: () => now } })
  try {
    const memory = await repository.saveMemory({ id: 'memory', content: 'Field notes', status: 'active', sourceKind: 'manual' })
    const chunk = {
      schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: 'chunk', documentId: 'doc', title: 'Field notes',
      content: 'Observation record', ordinal: 0, createdAt: now,
    } as const
    await repository.saveDocument({
      schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: chunk.documentId, title: chunk.title, mimeType: 'text/plain',
      size: chunk.content.length, chunkCount: 1, status: 'ready', createdAt: now, updatedAt: now,
    }, [chunk])
    const input = { query: 'field', limit: 1, statuses: ['active'], scopes: [memory.scope] } as const
    const chunkHits = await repository.searchFts({ query: 'field', limit: 1 })
    expect(chunkHits.map(({ id }) => id)).toEqual([chunk.id])
    now = 20
    fixture.beforeNextTransaction(async () => {
      now = 30
      expect((await repository.searchMemories(input)).map(({ id }) => id)).toEqual([memory.id])
    })
    expect((await repository.searchMemories(input)).map(({ id }) => id)).toEqual([memory.id])
    fixture.beforeNextTransaction(async () => {
      now = 40
      await repository.markFtsHits(chunkHits)
    })
    await repository.markFtsHits(chunkHits)
    const snapshot = await repository.loadSnapshot()
    expect(snapshot).toMatchObject({
      memories: [{ ...memory, lastHitAt: 30 }],
      chunks: [{ ...chunk, lastHitAt: 40 }],
    })
  } finally {
    fixture.close()
  }
})

it('rejects a memory-only replacement that would change a document', async () => {
  const fixture = openSqliteImportFixture()
  const repository = createSqliteKnowledgeRepository(fixture.provider)
  try {
    const document = {
      schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'doc', title: 'Existing document', mimeType: 'text/plain',
      size: 0, chunkCount: 0, status: 'ready', createdAt: 10, updatedAt: 10,
    } as const
    await repository.saveDocument(document, [])
    const before = await repository.loadSnapshot()
    const target = { ...before, documents: [{ ...document, title: 'Unreviewed document' }] }
    await expect(repository.replaceSnapshot(target, { expectedSnapshots: [before], memoriesOnly: true }))
      .rejects.toBeInstanceOf(KnowledgeSnapshotConflictError)
    expect(await repository.loadSnapshot()).toEqual(before)
  } finally {
    fixture.close()
  }
})

const idempotencyKey = `islemind.chat-workspace-writeback.v1:sha256:${'a'.repeat(64)}`

async function savePendingWorkspaceReceipt(
  runs: ReturnType<typeof createSqliteAssistantRunPersistence>,
  id: ReturnType<typeof asAssistantRunId>,
  conversationId: string,
  assistantMessageId: string,
) {
  await runs.save({ id, conversationId, responseMessageId: assistantMessageId, status: 'paused',
    kind: 'chat', providerId: 'provider', model: 'model', contextSnapshotId: asContextSnapshotId('context'),
    createdAt: 2, journalSequence: 0, workspaceWritebackHandoff: {
      schema: 'islemind.assistant-conversation-workspace-writeback-handoff.v1', assistantRunId: id,
      conversationId, assistantMessageId, workspaceId: 'scope', repositoryAuthorityRevision: 1,
      latestUserInput: 'fixture', orderedCharacterIds: [], occurredAt: 3, idempotencyKey,
      policy: { schema: 'islemind.assistant-conversation-workspace-writeback-policy.v1', summary: 'commit',
        characterUpdates: 'review', lorebookUpdates: 'review', relationshipMemoryUpdates: 'review', sceneUpdates: 'review' },
    } })
}

const conversationBeforeImport: Conversation = {
  id: 'chat', providerId: 'provider', model: 'model', title: 'Before import', systemPrompt: '',
  temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 2,
  messages: [{ id: 'changed', role: 'assistant', content: 'original answer', timestamp: 2, status: 'done' }],
}
const conversationFromBackup: Conversation = {
  ...conversationBeforeImport, messages: [{ ...conversationBeforeImport.messages[0], content: 'imported answer' }],
}
const receiptRunId = asAssistantRunId('before-import-run')

it.each([
  'no deletion', 'unrelated workspace deleted', 'reviewed workspace deleted',
  'unreadable linked conversation', 'workspace added at capacity',
  'unrelated workspace updated', 'reviewed workspace recreated with private memory', 'reviewed writeback updated',
  'before merge', 'after merge', 'after prepare', 'after workspace backup', 'interrupted legacy apply',
] as const)(
  'preserves newer local changes during selective workspace restore: %s', async changeAt => {
    const fixture = openSqliteImportFixture()
    let time = 10
    const now = () => time
    const storage = { databaseProvider: fixture.provider, codec: tavernSnapshotCodec }
    const repository = createSqliteTavernWorkspaceRepository({ ...storage, now })
    const application = createTavernWorkspaceApplication({ now, persistence: createTavernWorkspacePersistence({
      repository, createEmptySnapshot: createEmptyTavernSnapshot, cloneSnapshot: cloneCanonicalTavernSnapshot, now,
    }) })
    const review = createChatWorkspaceReviewRuntime({ application, now, scopePort: createSqliteChatWorkspaceReviewScopePort({
      runtime: 'native', ...storage, createEmptySnapshot: createEmptyTavernSnapshot,
    }) })
    const conversationId = conversationBeforeImport.id
    const workspaceId = 'retained-workspace'
    const emptyWorkspaceId = 'empty-workspace'
    const emptyWorkspaceChat = 'empty-workspace-chat'
    const reviewedWorkspaceId = 'reviewed-workspace'
    const importedWorkspaceId = 'new-workspace'
    const selectedWorkspace = upsertTavernCharacter(createEmptyTavernSnapshot(time), { id: 'new-character', name: 'From backup' }, time)
    const recreatedWithPrivateMemory = changeAt === 'reviewed workspace recreated with private memory'
    const reviewedWorkspaceUpdated = recreatedWithPrivateMemory || changeAt === 'reviewed writeback updated'
    const newerWriteback = {
      id: 'newer-writeback', summaryDraft: { id: 'newer-draft', summary: 'Newer summary', unresolvedThreads: [], promises: [], importantChanges: [] },
    }
    const signal = new AbortController().signal
    const clearPrivate = async () => {
      time = 20
      const loaded = await review.loadReview({ conversationId }, { signal })
      expect(loaded.status).toBe('ready')
      if (loaded.status !== 'ready') throw new Error('Chat review fixture did not resolve the workspace.')
      const expected = { workspaceId, revision: loaded.projection.revision }
      const requested = await review.clearPrivateMemory({ conversationId, expected }, { signal })
      expect(requested.status).toBe('confirmation_required')
      if (requested.status !== 'confirmation_required') throw new Error('Chat review fixture has no private memory.')
      expect(await review.clearPrivateMemory({ conversationId, expected, confirmation: requested.confirmation }, { signal }))
        .toMatchObject({ status: 'updated', projection: { counts: { totalPrivateRelationshipMemoryCount: 0 } } })
    }
    const backups = new Map<string, string>()
    const createBackup = jest.fn(async (id: string, value: string) => {
      if (backups.has(id)) return 'exists' as const
      backups.set(id, value)
      if (changeAt === 'after workspace backup') await clearPrivate()
      return 'created' as const
    })
    const workspaceImport = createTavernPortableWorkspaceImportRuntime({ repository, now, backups: {
      read: async id => backups.get(id), create: createBackup,
    }, digest: { digest: value => `sha256:${require('crypto').createHash('sha256').update(value).digest('hex')}` } })
    const restoreWorkspaceBackup = jest.fn(workspaceImport.restore)
    mockWorkspaceRecovery = {
      matchesTavernRestoreSourceRevision: application.matchesTavernRestoreSourceRevision,
      resolvePortableTavernWorkspaceBackupId: async ({ operationId }) => operationId,
      importPortableTavernWorkspaceState: ({ conversationIds, signal, ...input }) =>
        workspaceImport.importWorkspace({ ...input, activeScopeOptions: { conversationIds } }, { signal }),
      restorePortableTavernWorkspaceBackup: restoreWorkspaceBackup,
      cleanupPortableTavernWorkspaceBackup: async id => { backups.delete(id) },
    }
    try {
      const character = { id: 'character', name: 'Retained character' }
      const privateSnapshot = upsertTavernRelationshipMemory(upsertTavernCharacter(createEmptyTavernSnapshot(time), character, time),
        { id: 'private-memory', characterId: character.id, kind: 'boundary', content: 'Only present before clearing', userVisible: false }, time)
      await application.saveTavernSnapshot(upsertTavernPendingWriteback(privateSnapshot, {
        id: 'local-writeback', summaryDraft: { id: 'local-draft', summary: 'Pending summary', unresolvedThreads: [], promises: [], importantChanges: [] },
      }, time), workspaceId)
      await application.saveTavernSnapshot(createEmptyTavernSnapshot(time), emptyWorkspaceId)
      await application.saveTavernSnapshot(recreatedWithPrivateMemory ? selectedWorkspace : createEmptyTavernSnapshot(time), reviewedWorkspaceId)
      await application.setTavernActiveScopeId(conversationId, workspaceId)
      await application.setTavernActiveScopeId(emptyWorkspaceChat, emptyWorkspaceId)
      await fixture.conversations.save(conversationBeforeImport)
      await fixture.conversations.save({ ...conversationBeforeImport, id: emptyWorkspaceChat })
      if (changeAt === 'interrupted legacy apply') {
        mockWorkspaceRecovery.importPortableTavernWorkspaceState = async () => { throw new Error('Interrupted before the workspace backup') }
        mockBeforeEnvelopeWrite.mockImplementation(envelope => {
          if (envelope.phase === 'rollback_required') throw new Error('Interrupted before saving the rollback transition')
        })
        const legacyPlan = { ...plan(['workspaces']), tavernEntries: [{ scopeId: importedWorkspaceId, snapshot: selectedWorkspace }] }
        await expect(importPortableApplicationDataWithRecovery(() => legacyPlan)).rejects.toMatchObject({ code: 'write_failed' })
        const stored = JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!) as PortableImportRecoveryEnvelopeV1
        expect(stored).toMatchObject({ phase: 'applying', activeParticipantIndex: 0 })
        const planKey = `${PORTABLE_IMPORT_RECOVERY_BLOB_STORAGE_KEY_PREFIX}${stored.operationId}/workspaces`
        const rawPlan = mockRecords.get(planKey)!
        expect(JSON.parse(rawPlan)).toMatchObject({ schema: 'islemind.portable-import-workspaces.v1', selected: true })
        expect(JSON.parse(rawPlan)).not.toHaveProperty('expectedSourceRevision')
        expect(backups.size).toBe(0)
        await clearPrivate()
        mockBeforeEnvelopeWrite.mockReset()
        await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'recovery_required' })
        expect(restoreWorkspaceBackup).toHaveBeenCalledWith(stored.operationId)
        expect(mockRecords.get(planKey)).toBe(rawPlan)
        expect((await application.loadTavernSnapshot(workspaceId)).relationshipMemories).toEqual([])
        expect(await application.listTavernScopeIds()).not.toContain(importedWorkspaceId)
        return
      }
      const unused = async () => { throw new Error('Unexpected port call in workspaces-only restore') }
      const payload = createPortableDataPayloadRuntime({
        records: { loadSettings: unused, loadProviders: unused, loadSkills: unused, loadMcpServers: unused, loadLanguagePreferenceSource: unused },
        conversations: fixture.conversations, knowledge: { loadRestoreRevision: unused, exportSnapshot: unused, importMemoriesForReview: unused },
        workspaces: { listScopeIds: application.listTavernScopeIds, exportWorkspaceState: application.exportTavernWorkspaceState,
          loadRestoreSource: application.loadTavernRestoreSource },
        usage: { load: unused, replace: unused }, documents: { loadSnapshot: unused },
        recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
        now, reportFailure: jest.fn(),
      })
      const backup = createPortableBackupEnvelope({ app: 'islemind', version: 2, exportedAt: time,
        conversations: [], providers: [], settings: null, tavernSnapshots: {
          [reviewedWorkspaceId]: selectedWorkspace, [importedWorkspaceId]: selectedWorkspace,
        },
      }, { mode: 'selective', categories: ['workspaces'] }, time)
      if (changeAt === 'after merge') mockBeforeEnvelopeWrite.mockImplementationOnce(clearPrivate)
      if (changeAt === 'after prepare') mockBeforeEnvelopeWrite.mockImplementation(async envelope => {
        if (envelope.phase === 'applying' && envelope.activeParticipantIndex === 0) await clearPrivate()
      })

      if (changeAt === 'unreadable linked conversation') {
        const before = await repository.load()
        fixture.native.prepare('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?')
          .run('{incomplete', conversationId)
        expect((await fixture.conversations.loadAll()).map(chat => chat.id)).toEqual([emptyWorkspaceChat])
        const result = await payload.importJson(JSON.stringify(backup), { confirmRestore: async () => true })
        expect({ result, link: await application.resolveTavernActiveScopeId(conversationId), backups: createBackup.mock.calls.length })
          .toEqual({ result: { ok: false, kind: 'invalid', reason: 'persistence_failed' }, link: workspaceId, backups: 0 })
        expect(mockBeforeEnvelopeWrite).not.toHaveBeenCalled()
        expect(await repository.load()).toEqual(before)
        return
      }

      if (changeAt === 'workspace added at capacity') {
        const empty = createEmptyTavernSnapshot(time)
        const snapshots = { ...backup.payload.tavernSnapshots }
        // Three local workspaces, one incoming addition, and one replacement.
        for (let index = 0; index < MAX_TAVERN_WORKSPACE_SCOPES - 4; index++) {
          snapshots[`extra-${index}`] = empty
        }
        backup.payload.tavernSnapshots = snapshots
        const confirmRestore = jest.fn(async () => {
          await application.saveTavernSnapshot(empty, 'added-during-review')
          return true
        })
        const result = await payload.importJson(JSON.stringify(backup), { confirmRestore })
        expect(confirmRestore).toHaveBeenCalledTimes(1)
        expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'workspace_limit_exceeded' })
        expect(mockBeforeEnvelopeWrite).not.toHaveBeenCalled()
        expect(createBackup).not.toHaveBeenCalled()
        expect(await application.listTavernScopeIds()).toEqual(['added-during-review', emptyWorkspaceId, workspaceId, reviewedWorkspaceId])
        return
      }

      const confirmRestore = jest.fn(async () => {
        if (changeAt === 'before merge') await clearPrivate()
        if (changeAt === 'unrelated workspace deleted') await application.clearTavernSnapshot(emptyWorkspaceId)
        if (changeAt === 'reviewed workspace deleted') await application.clearTavernSnapshot(reviewedWorkspaceId)
        if (changeAt === 'unrelated workspace updated' || changeAt === 'reviewed writeback updated') {
          const target = changeAt === 'unrelated workspace updated' ? workspaceId : reviewedWorkspaceId
          const snapshot = await application.loadTavernSnapshot(target)
          await application.saveTavernSnapshot(upsertTavernPendingWriteback(snapshot, newerWriteback, time), target)
        }
        if (recreatedWithPrivateMemory) {
          // Recreation starts again at the same per-scope revision, with the same timestamp and public content.
          await application.clearTavernSnapshot(reviewedWorkspaceId)
          await application.saveTavernSnapshot(upsertTavernRelationshipMemory(selectedWorkspace, {
            id: 'newer-private-memory', characterId: 'new-character', kind: 'boundary', content: 'Saved after review', userVisible: false,
          }, time), reviewedWorkspaceId)
        }
        return true
      })
      const result = await payload.importJson(JSON.stringify(backup), { confirmRestore })
      expect(confirmRestore).toHaveBeenCalledWith(expect.objectContaining({
        actions: expect.arrayContaining([
          { category: 'workspaces', id: reviewedWorkspaceId, action: 'replace' },
          { category: 'workspaces', id: importedWorkspaceId, action: 'create' },
        ]),
        conflicts: [{ category: 'workspaces', id: reviewedWorkspaceId }],
      }))
      const latest = await application.loadTavernSnapshot(workspaceId)
      expect(latest.pendingWritebacks.map(({ id }) => id).sort()).toEqual(
        changeAt === 'unrelated workspace updated' ? ['local-writeback', 'newer-writeback'] : ['local-writeback'],
      )
      const scopeIds = await application.listTavernScopeIds()
      const linked = await application.resolveTavernActiveScopeId(emptyWorkspaceChat)
      if (changeAt === 'unrelated workspace deleted') {
        expect(scopeIds).not.toContain(emptyWorkspaceId)
        expect(linked).not.toBe(emptyWorkspaceId)
      } else {
        expect(scopeIds).toContain(emptyWorkspaceId)
        expect(linked).toBe(emptyWorkspaceId)
      }
      if (changeAt === 'after workspace backup') {
        expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'recovery_required' })
        expect(latest.relationshipMemories).toEqual([])
        expect(scopeIds).not.toContain(importedWorkspaceId)
        // The before-image already exists and diverges from the repository.
        expect(backups.size).toBe(1)
        expect(await recoverInterruptedPortableImport()).toMatchObject({ status: 'recovery_required' })
        expect((await application.loadTavernSnapshot(workspaceId)).relationshipMemories).toEqual([])
        return
      }
      if (changeAt === 'reviewed workspace deleted') {
        expect({ result, scopeIds }).toEqual({
          result: { ok: false, kind: 'invalid', reason: 'preview_changed' },
          scopeIds: [emptyWorkspaceId, workspaceId],
        })
        expect(mockBeforeEnvelopeWrite).not.toHaveBeenCalled()
      } else if (reviewedWorkspaceUpdated) {
        const revised = await application.loadTavernSnapshot(reviewedWorkspaceId)
        expect({ result, scopeIds, relationships: revised.relationshipMemories.map(({ id }) => id),
          pending: revised.pendingWritebacks.map(({ id }) => id) }).toEqual({
          result: { ok: false, kind: 'invalid', reason: 'preview_changed' },
          scopeIds: [emptyWorkspaceId, workspaceId, reviewedWorkspaceId],
          relationships: recreatedWithPrivateMemory ? ['newer-private-memory'] : [],
          pending: changeAt === 'reviewed writeback updated' ? ['newer-writeback'] : [],
        })
        expect(mockBeforeEnvelopeWrite).not.toHaveBeenCalled()
      } else if (changeAt === 'after merge' || changeAt === 'after prepare') {
        expect({ result, scopeIds, privateMemoryCount: latest.relationshipMemories.length }).toEqual({
          result: { ok: false, kind: 'invalid', reason: 'preview_changed' },
          scopeIds: expect.not.arrayContaining([importedWorkspaceId]), privateMemoryCount: 0,
        })
        expect(createBackup).not.toHaveBeenCalled()
      } else {
        expect(result).toMatchObject({ ok: true })
        expect(scopeIds).toContain(importedWorkspaceId)
        expect((await application.loadTavernSnapshot(reviewedWorkspaceId)).characters.map(({ id }) => id)).toEqual(['new-character'])
        expect(latest.relationshipMemories.map(({ id }) => id)).toEqual(changeAt === 'before merge' ? [] : ['private-memory'])
      }
      expect(backups.size).toBe(0)
      expect([...mockRecords.keys()].filter(key => key === PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY ||
        key.startsWith(PORTABLE_IMPORT_RECOVERY_BLOB_STORAGE_KEY_PREFIX))).toEqual([])
    } finally { fixture.close() }
  },
)

it.each([
  'unchanged', 'reply finished', 'chat created', 'chat deleted', 'document edited', 'document created',
  'document deleted', 'first document', 'legacy without documents',
  'memory added', 'memory edited', 'chunk edited', 'knowledge deleted', 'knowledge metadata',
  'knowledge added after plan', 'retrieval only', 'explicit empty knowledge', 'legacy without knowledge',
  'agent unchanged', 'agent edited', 'agent created', 'agent deleted', 'first agent', 'legacy without agents',
] as const)(
  'binds full restore to the local data seen in the preview: %s', async change => {
    const fixture = openSqliteImportFixture()
    const { conversations, runs } = fixture
    const repository = createSqliteKnowledgeRepository(fixture.provider, { clock: { now: () => 40 } })
    mockSqliteKnowledge = repository
    mockPortableKnowledge = createPortableKnowledgeSnapshotService({ repository, clock: { now: () => 40 },
      replaceSnapshot: repository.replaceSnapshot, fallbackChunkTitle: () => 'Retained section' })
    const agents = createSqliteAgentDefinitionRepository(fixture.provider)
    mockSqliteAgents = agents
    const agent = createAgentDefinition({ id: 'research', name: 'Research', providerId: 'provider', modelId: 'model' })
    const agentChange = change.includes('agent')
    const legacyAgents = change === 'legacy without agents'
    const unused = async () => { throw new Error('Unexpected port call during full restore') }
    const payload = createPortableDataPayloadRuntime({
      records: { loadSettings: unused, loadProviders: async () => [], loadSkills: async () => [],
        loadMcpServers: async () => [], loadLanguagePreferenceSource: unused, loadAgentDefinitions: () => agents.loadSnapshot() },
      conversations,
      knowledge: { exportSnapshot: unused, importMemoriesForReview: unused, loadRestoreRevision: repository.loadRestoreRevision },
      workspaces: { listScopeIds: async () => [], exportWorkspaceState: unused, loadRestoreSource: unused },
      usage: { load: unused, replace: unused }, documents: { loadSnapshot: async () => structuredClone(mockDocuments) },
      recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
      now: () => 4, reportFailure: jest.fn(),
    })
    mockWorkspaceRecovery = {
      matchesTavernRestoreSourceRevision: unused, resolvePortableTavernWorkspaceBackupId: async ({ operationId }) => operationId,
      importPortableTavernWorkspaceState: async ({ backupId }) => ({ ok: true, value: {
        status: 'unchanged', backupId, backupDigest: 'empty', sourceRepositoryRevision: 0, repositoryRevision: 0,
        effect: 'not_committed', cancellationObserved: false,
      } }),
      restorePortableTavernWorkspaceBackup: unused, cleanupPortableTavernWorkspaceBackup: async () => {},
    }
    const legacy = change === 'legacy without documents'
    const absentKnowledge = change === 'legacy without knowledge'
    const incoming: PortableDataExportPayload = { app: 'islemind', version: 2, exportedAt: 4,
      conversations: [conversationFromBackup], providers: [], settings: null, context: { memories: [], documents: [], chunks: [] },
      ...(agentChange && !legacyAgents ? { agentDefinitions: [] } : {}),
    }
    const json = JSON.stringify(absentKnowledge ? { ...incoming, version: 1, context: undefined, savedDocuments: [] }
      : legacy ? incoming : createPortableBackupEnvelope({ ...incoming, savedDocuments: [] }, { mode: 'full' }, 4))
    try {
      await conversations.save(conversationBeforeImport)
      await runs.listWorkspaceWritebackRecoveryTargets()
      const memory = { id: 'memory', content: 'Local memory', status: 'active', sourceKind: 'manual', createdAt: 1, updatedAt: 1 } as const
      const note = { schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'note', title: 'Local note', mimeType: 'text/plain',
        size: 10, chunkCount: 1, status: 'ready', createdAt: 1, updatedAt: 1 } as const
      const chunk = { schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: 'passage', documentId: note.id,
        title: note.title, content: 'Local text', ordinal: 0, createdAt: 1 } as const
      if (['memory edited', 'chunk edited', 'knowledge deleted', 'knowledge metadata', 'retrieval only',
        'explicit empty knowledge', 'legacy without knowledge'].includes(change)) {
        await repository.saveMemory(memory)
        await repository.saveDocument(note, [chunk])
      }
      let expectedKnowledge = await repository.loadSnapshot()
      if (agentChange && change !== 'first agent') await agents.save(agent)
      if (change === 'first document') mockDocuments = []
      let expectedChats: readonly Conversation[] = []
      let expectedDocuments: SavedDocument[] = []
      let expectedAgents = await agents.loadSnapshot()
      const confirmRestore = jest.fn(async () => {
        if (change === 'memory added') await repository.saveMemory(memory)
        if (change === 'memory edited') await repository.saveMemory({ ...memory, content: 'Newer memory' })
        if (change === 'chunk edited') await repository.saveDocument(note, [{ ...chunk, content: 'Newer text' }])
        if (change === 'knowledge deleted') await repository.deleteDocument(note.id)
        if (change === 'knowledge metadata') await repository.updateDocumentStatus(note.id, 'error', 'Index pending')
        if (change === 'retrieval only') {
          const hits = await repository.searchFts({ query: 'local', limit: 1 })
          await repository.markFtsHits(hits)
          await repository.searchMemories({ query: 'local', limit: 1, statuses: ['active'], scopes: [{ kind: 'user', id: 'local-user' }] })
        }
        expectedKnowledge = await repository.loadSnapshot()
        if (change === 'knowledge added after plan') mockBeforeEnvelopeWrite.mockImplementationOnce(async () => {
          await repository.saveDocument(note, [chunk])
          expectedKnowledge = await repository.loadSnapshot()
        })
        if (change === 'reply finished') await conversations.save({ ...conversationBeforeImport,
          messages: [{ ...conversationBeforeImport.messages[0], content: 'Reply saved during preview' }] })
        if (change === 'chat created') await conversations.save({ ...conversationBeforeImport, id: 'new-chat' })
        if (change === 'chat deleted') await conversations.remove(conversationBeforeImport.id)
        if (change === 'document edited') mockDocuments = [{ ...document, body: 'Edited', revision: 'later' }]
        if (change === 'document deleted') mockDocuments = []
        if (change === 'document created' || change === 'first document' || legacy) {
          mockDocuments.push({ ...document, id: 'z-new-note', revision: 'new-note-revision' })
        }
        if (change === 'agent edited') await agents.save({ ...agent, instructions: 'Saved during review' }, agent)
        if (change === 'agent deleted') await agents.remove(agent)
        if (change === 'agent created' || change === 'first agent' || legacyAgents) {
          await agents.save({ ...agent, id: 'new-agent', name: 'New agent' })
        }
        expectedChats = await conversations.loadReplacementSnapshot()
        expectedDocuments = structuredClone(mockDocuments)
        expectedAgents = await agents.loadSnapshot()
        return true
      })
      const result = await payload.importJson(json, { confirmRestore })
      expect(confirmRestore).toHaveBeenCalledTimes(1)
      if (legacy || absentKnowledge || legacyAgents || change === 'unchanged' || change === 'agent unchanged'
        || change === 'retrieval only' || change === 'explicit empty knowledge') {
        expect(result).toMatchObject({ ok: true })
        expect((await conversations.loadRecord(conversationBeforeImport.id))?.messages[0].content).toBe('imported answer')
        expect(mockDocuments).toEqual(legacy ? expectedDocuments : [])
        expect(await repository.loadSnapshot()).toEqual(absentKnowledge ? expectedKnowledge : { memories: [], documents: [], chunks: [] })
        if (absentKnowledge) expect(mockBeforeKnowledgeReplacement).not.toHaveBeenCalled()
        if (change === 'retrieval only') {
          expect(expectedKnowledge.memories[0].lastHitAt).toBe(40)
          expect(expectedKnowledge.chunks[0].lastHitAt).toBe(40)
        }
        expect(await agents.loadSnapshot()).toEqual(legacyAgents ? expectedAgents : [])
      } else {
        expect(result).toMatchObject({ ok: false, reason: 'preview_changed' })
        expect(await conversations.loadReplacementSnapshot()).toEqual(expectedChats)
        expect(await repository.loadSnapshot()).toEqual(expectedKnowledge)
        expect(mockBeforeKnowledgeReplacement).not.toHaveBeenCalled()
        expect(mockDocuments).toEqual(expectedDocuments)
        expect(await agents.loadSnapshot()).toEqual(expectedAgents)
        expect(mockRawWrites).not.toHaveBeenCalledWith('@islemind/settings')
        expect(mockDocumentWrite).not.toHaveBeenCalled()
      }
      expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
      expect(mockSecureRecords.size).toBe(0)
      if (change === 'reply finished' || change === 'document created' || change === 'chunk edited' || change === 'agent created') {
        expect(await payload.importJson(json, { confirmRestore: () => true })).toMatchObject({ ok: true })
        expect((await conversations.loadRecord(conversationBeforeImport.id))?.messages[0].content).toBe('imported answer')
        expect(mockDocuments).toEqual([])
        expect(await repository.loadSnapshot()).toEqual({ memories: [], documents: [], chunks: [] })
        expect(await agents.loadSnapshot()).toEqual([])
        expect(mockSecureRecords.size).toBe(0)
      }
    } finally {
      mockSqliteKnowledge = undefined
      mockPortableKnowledge = undefined
      mockSqliteAgents = undefined
      fixture.close()
    }
  },
)

it.each(['no deletion', 'unrelated chat deleted', 'reviewed chat deleted'] as const)('applies the reviewed conversation restore: %s', async change => {
  const fixture = openSqliteImportFixture()
  const { conversations, runs } = fixture
  try {
    const laterMessage: Conversation['messages'][number] = { id: 'local-only', role: 'user', content: 'later local message', timestamp: 3, status: 'done' }
    const unrelated = { ...conversationBeforeImport, id: 'unrelated-chat' }
    const added = { ...conversationFromBackup, id: 'added-chat' }
    await conversations.save({ ...conversationBeforeImport, messages: [...conversationBeforeImport.messages, laterMessage] })
    await conversations.save(unrelated)
    await runs.listWorkspaceWritebackRecoveryTargets()
    const unused = async () => { throw new Error('Unexpected port call in conversations-only restore') }
    const payload = createPortableDataPayloadRuntime({
      records: { loadSettings: unused, loadProviders: unused, loadSkills: unused, loadMcpServers: unused, loadLanguagePreferenceSource: unused },
      conversations,
      knowledge: { loadRestoreRevision: unused, exportSnapshot: unused, importMemoriesForReview: unused },
      workspaces: { listScopeIds: unused, exportWorkspaceState: unused, loadRestoreSource: unused },
      usage: { load: unused, replace: unused }, documents: { loadSnapshot: unused },
      recovery: { importApplication: ({ buildPlan }, options) => importPortableApplicationDataWithRecovery(buildPlan, options) },
      now: () => 4, reportFailure: jest.fn(),
    })
    const backup = createPortableBackupEnvelope({ app: 'islemind', version: 2, exportedAt: 4,
      conversations: [conversationFromBackup, added], providers: [], settings: null,
    }, { mode: 'selective', categories: ['conversations'] }, 4)
    const confirmRestore = jest.fn(async () => {
      if (change === 'reviewed chat deleted') await conversations.remove(conversationBeforeImport.id)
      if (change === 'unrelated chat deleted') await conversations.remove(unrelated.id)
      return true
    })

    const result = await payload.importJson(JSON.stringify(backup), { confirmRestore })
    expect(confirmRestore).toHaveBeenCalledWith(expect.objectContaining({
      actions: [
        { category: 'conversations', id: conversationFromBackup.id, action: 'replace' },
        { category: 'conversations', id: added.id, action: 'create' },
      ],
      conflicts: [{ category: 'conversations', id: conversationFromBackup.id }],
    }))
    const readTranscript = async (id: string) => (await conversations.loadRecord(id))?.messages.map(({ content }) => content)
    const transcripts = {
      matched: await readTranscript(conversationBeforeImport.id),
      added: await readTranscript(added.id),
      unrelated: await readTranscript(unrelated.id),
    }
    if (change === 'reviewed chat deleted') {
      expect({ result, transcripts }).toMatchObject({
        result: { ok: false, reason: 'preview_changed' },
        transcripts: { matched: undefined, added: undefined, unrelated: ['original answer'] },
      })
    } else {
      expect(result).toMatchObject({ ok: true })
      expect(transcripts).toEqual({
        matched: ['imported answer'], added: ['imported answer'],
        unrelated: change === 'unrelated chat deleted' ? undefined : ['original answer'],
      })
    }
  } finally { fixture.close() }
})

function isApplyingConversations(envelope: PortableImportRecoveryEnvelopeV1): boolean {
  return envelope.phase === 'applying' && envelope.activeParticipantIndex !== undefined &&
    envelope.participants[envelope.activeParticipantIndex] === 'conversations'
}

async function readMessageAndReceipt(executor: SqliteExecutor) {
  return executor.getFirst<{ content: string; supersededBy: string | null }>(
    `SELECT json_extract(message.messageJson, '$.content') AS content,
       run.workspaceWritebackReceiptSupersededBy AS supersededBy
     FROM conversation_message_records AS message JOIN assistant_runs AS run
       ON run.conversationId = message.conversationId AND run.responseMessageId = message.id
     WHERE run.id = ?`, [receiptRunId],
  )
}

it('continues a documents-only restore when an unselected conversation changes after preparation', async () => {
  const fixture = openSqliteImportFixture()
  const { conversations, runs } = fixture
  let renamed = false
  try {
    await conversations.save(conversationBeforeImport)
    await savePendingWorkspaceReceipt(runs, receiptRunId, conversationBeforeImport.id, 'changed')
    mockBeforeEnvelopeWrite.mockImplementation(envelope => {
      if (!isApplyingConversations(envelope)) return
      fixture.beforeNextTransaction(async () => {
        renamed = await conversations.renameRecord(conversationBeforeImport.id, 'Renamed during document import', 30)
      })
    })
    const documentsWrite = mockDocumentWrite.getMockImplementation()!
    mockDocumentWrite.mockImplementationOnce(async (...args) => {
      // Let the rename run even when applying the unselected conversations is a no-op.
      await conversations.loadReplacementSnapshot()
      await documentsWrite(...args)
    })

    await expect(importPortableApplicationDataWithRecovery(() => plan(['documents'])))
      .resolves.toMatchObject({ status: 'committed' })

    expect(renamed).toBe(true)
    expect(mockDocuments.map(item => item.title)).toEqual(['Restored'])
    expect(await conversations.loadRecord(conversationBeforeImport.id)).toMatchObject({ title: 'Renamed during document import', updatedAt: 30 })
    expect(await readMessageAndReceipt(fixture.executor)).toEqual({ content: 'original answer', supersededBy: null })
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally { fixture.close() }
})

it('retries committed pin cleanup after restart without transferring local pins to reused IDs', async () => {
  const fixture = openSqliteImportFixture()
  const { conversations, provider, runs } = fixture
  const reused = { ...conversationBeforeImport, id: 'reused' }
  const omitted = { ...conversationBeforeImport, id: 'omitted' }
  try {
    await conversations.replaceAll([conversationBeforeImport, reused, omitted])
    await runs.listWorkspaceWritebackRecoveryTargets()
    for (const id of [conversationBeforeImport.id, reused.id, omitted.id]) await conversations.setHistoryPin(id, true)
    mockPruneHistoryPins.mockRejectedValueOnce(new Error('Interrupted during pin cleanup'))
    const target = [conversationFromBackup, { ...reused, createdAt: 2 }]
    await expect(importPortableApplicationDataWithRecovery(() => ({ ...plan(['conversations']), conversations: target })))
      .resolves.toMatchObject({ status: 'recovery_required' })
    expect(JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!)).toMatchObject({ phase: 'committed' })
    const retained = [expect.objectContaining({ id: conversationBeforeImport.id, preview: 'imported answer' })]
    expect(await conversations.loadPinnedHistoryRows()).toEqual(retained)

    mockSqliteConversations = createSqliteConversationRepository(provider)
    await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'committed' })
    expect(mockPruneHistoryPins).toHaveBeenCalledTimes(2)
    // Reintroducing the old identities distinguishes actual cleanup from filtering the current view.
    await mockSqliteConversations.save(reused)
    await mockSqliteConversations.save(omitted)
    expect(await mockSqliteConversations.loadPinnedHistoryRows()).toEqual(retained)
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally { fixture.close() }
})

it('invalidates the merge prepared from a stale conversation snapshot before applying any category', async () => {
  const fixture = openSqliteImportFixture()
  const { conversations, runs } = fixture
  let renamed = false
  try {
    await conversations.save(conversationBeforeImport)
    await savePendingWorkspaceReceipt(runs, receiptRunId, conversationBeforeImport.id, 'changed')

    await expect(importPortableApplicationDataWithRecovery(async () => {
      const conversationMergeBase = await conversations.loadReplacementSnapshot()
      renamed = await conversations.renameRecord(conversationBeforeImport.id, 'Renamed before prepare', 30)
      return { ...plan(['settings', 'conversations']), conversationMergeBase, conversations: [conversationFromBackup] }
    })).resolves.toMatchObject({ status: 'rolled_back', reason: 'preview_changed' })

    expect(renamed).toBe(true)
    expect(await conversations.loadRecord(conversationBeforeImport.id)).toMatchObject({ title: 'Renamed before prepare', updatedAt: 30 })
    expect(await readMessageAndReceipt(fixture.executor)).toEqual({ content: 'original answer', supersededBy: null })
    expect(mockRawWrites).not.toHaveBeenCalledWith('@islemind/settings')
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally { fixture.close() }
})

it('keeps a rename committed immediately before the conversation replacement transaction and rolls back earlier settings', async () => {
  const fixture = openSqliteImportFixture()
  const { conversations, runs } = fixture
  let renamed = false
  let settingsAtReplacement: string | undefined
  try {
    await conversations.save(conversationBeforeImport)
    await savePendingWorkspaceReceipt(runs, receiptRunId, conversationBeforeImport.id, 'changed')
    mockBeforeEnvelopeWrite.mockImplementation(envelope => {
      if (!isApplyingConversations(envelope)) return
      fixture.beforeNextTransaction(async () => {
        settingsAtReplacement = mockRecords.get('@islemind/settings')
        renamed = await conversations.renameRecord(conversationBeforeImport.id, 'Renamed while importing', 30)
      })
    })

    await expect(importPortableApplicationDataWithRecovery(() => ({
      ...plan(['settings', 'conversations']), conversationMergeBase: [conversationBeforeImport],
      conversations: [conversationFromBackup],
    }))).resolves.toMatchObject({ status: 'rolled_back', reason: 'preview_changed' })

    expect(renamed).toBe(true)
    expect(await conversations.loadRecord(conversationBeforeImport.id)).toMatchObject({ title: 'Renamed while importing', updatedAt: 30 })
    expect(await readMessageAndReceipt(fixture.executor)).toEqual({ content: 'original answer', supersededBy: null })
    expect(settingsAtReplacement).toBe('null')
    expect(mockRecords.get('@islemind/settings')).toBe('{"themeId":"minimal"}')
    expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
  } finally { fixture.close() }
})

function bindImportChatPersistence(
  conversations: ReturnType<typeof createSqliteConversationRepository>,
  overrides: Partial<ConversationStorePersistencePort> = {},
) {
  const persistence: ConversationStorePersistencePort = {
    loadHistoryPage: input => conversations.loadHistoryPage(input),
    loadRecord: (id, signal) => conversations.loadRecord(id, signal),
    saveRecord: conversation => conversations.save(conversation),
    deleteRecord: id => conversations.remove(id),
    replaceRecords: values => conversations.replaceAll(values),
    readActiveSelection: async () => null,
    writeActiveSelection: async () => undefined,
    ...overrides,
  }
  bindConversationStorePersistence(persistence)
  return () => releaseConversationStorePersistence(persistence)
}

function DraftEditor({ id }: { id: string }) {
  const [content, setContent] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const draft = useComposerDraftPersistence({ persistenceKey: id, content, setContent, attachments, setAttachments, sending: false })
  return createElement(TextInput, { testID: 'open-editor', value: content, editable: draft.ready, onChangeText(value: string) {
    draft.markChanged()
    setContent(value)
  } })
}

it.each(['same ID', 'omitted ID', 'unchanged ID', 'clean rollback'] as const)(
  'keeps the right draft owner after a portable import: %s', async replacement => {
    const fixture = openSqliteImportFixture()
    const { conversations, runs } = fixture
    const rolledBack = replacement === 'clean rollback'
    const editorReplaced = replacement === 'same ID' || replacement === 'omitted ID'
    let holdHistoryRead = false
    let enteredHydration!: () => void
    let finishHydration!: () => void
    const hydrationStarted = new Promise<void>(resolve => { enteredHydration = resolve })
    const hydrationGate = new Promise<void>(resolve => { finishHydration = resolve })
    let enteredCleanup!: () => void
    let finishCleanup!: () => void
    const cleanupStarted = new Promise<void>(resolve => { enteredCleanup = resolve })
    const cleanupGate = new Promise<void>(resolve => { finishCleanup = resolve })
    const releasePersistence = bindImportChatPersistence(conversations, {
      async loadHistoryPage(input) {
        if (holdHistoryRead) {
          enteredHydration()
          await hydrationGate
        }
        return conversations.loadHistoryPage(input)
      },
    })
    let storedDrafts: unknown = null
    const storage = {
      read: async () => storedDrafts,
      write: async (value: unknown) => { storedDrafts = value },
      remove: async () => { storedDrafts = null },
    }
    const drafts = createConversationComposerDraftPersistence({ storage })
    bindConversationComposerDraftPersistence(drafts)
    let screen: Awaited<ReturnType<typeof render>> | undefined
    let importing: ReturnType<typeof importPortableApplicationDataWithRecovery> | undefined
    try {
      const key = conversationBeforeImport.id
      const initialDraft = 'Previously saved draft'
      const savedDuringEditing = 'Newer saved draft'
      const edit = 'Unsaved edit from the old transcript'
      await conversations.save(conversationBeforeImport)
      const otherChat = { ...conversationBeforeImport, id: 'other-chat' }
      if (replacement === 'unchanged ID') await conversations.save(otherChat)
      await runs.listWorkspaceWritebackRecoveryTargets()
      await drafts.save(key, initialDraft)
      const { useChatStore } = await import('@/store/chatStore')
      await useChatStore.getState().load()

      function OpenChat() {
        // Match the addressed chat route: no canonical record in the projection, no editor.
        const id = useChatStore(state => state.conversations.find(chat => chat.id === key)?.id)
        return id ? createElement(DraftEditor, { id }) : null
      }
      screen = await render(createElement(OpenChat))
      expect(screen.getByTestId('open-editor').props.value).toBe(initialDraft)
      await fireEvent.changeText(screen.getByTestId('open-editor'), edit)
      if (editorReplaced) await drafts.save(key, savedDuringEditing)

      holdHistoryRead = !rolledBack
      const target = replacement === 'omitted ID' || rolledBack ? [] : replacement === 'unchanged ID'
        ? [conversationBeforeImport, { ...otherChat, title: 'Restored companion chat' }] : [conversationFromBackup]
      let absentDuringRollback = false
      if (rolledBack) {
        // Park behind the dirty editor, then simulate its deferred lookup during restore.
        await drafts.defer!(key, 'still-parked', 'Parked before restore', [])
        // The change really reached SQLite, but a later participant forces the journal to restore it.
        mockKnowledgeWrite.mockImplementationOnce(async () => {
          absentDuringRollback = !await conversations.loadRecord(key)
          await loadDeferredConversationComposerDraft(key)
          throw new Error('Fixture knowledge write failed')
        }).mockResolvedValueOnce(undefined)
      } else if (editorReplaced) {
        mockClearRuntimeLog.mockImplementationOnce(() => { enteredCleanup(); return cleanupGate })
      }
      await act(async () => {
        importing = importPortableApplicationDataWithRecovery(() => ({
          ...plan(rolledBack ? ['conversations', 'knowledge'] : ['conversations']), conversations: target,
        }))
        await Promise.race([editorReplaced ? cleanupStarted : hydrationStarted, importing])
      })
      if (rolledBack) {
        await expect(importing).resolves.toMatchObject({ status: 'rolled_back' })
        expect(absentDuringRollback).toBe(true)
        expect(await conversations.loadRecord(key)).toEqual(conversationBeforeImport)
        expect(await drafts.loadDeferred!(key)).toMatchObject({ submissionId: 'still-parked' })
        expect(screen.getByTestId('open-editor').props.editable).toBe(true)
        expect(screen.getByTestId('open-editor').props.value).toBe(edit)
        await screen.unmount()
        screen = undefined
        expect(await drafts.load(key)).toMatchObject({ content: edit })
        return
      }
      if (editorReplaced) {
        expect(screen.getByTestId('open-editor').props.editable).toBe(false)
        await act(async () => {
          finishCleanup()
          await Promise.race([hydrationStarted, importing])
        })
      }
      expect(screen.queryByTestId('open-editor')).toBeNull()
      expect(await conversations.loadRecord(key)).toEqual(target[0])
      const savedWhileEditorWasGone = await drafts.load(key)

      await act(async () => {
        finishHydration()
        await expect(importing).resolves.toMatchObject({ status: 'committed' })
      })
      const expectedDraft = editorReplaced ? savedDuringEditing : edit
      expect(savedWhileEditorWasGone).toMatchObject({ content: expectedDraft })
      expect(await drafts.load(key)).toMatchObject({ content: expectedDraft })
      if (target.length) expect(screen.getByTestId('open-editor').props.value).toBe(expectedDraft)
    } finally {
      finishCleanup()
      finishHydration()
      await importing?.catch(() => undefined)
      await screen?.unmount()
      releaseConversationComposerDraftPersistence(drafts)
      releasePersistence()
      fixture.close()
    }
  },
)

it.each(['newer durable draft', 'unchanged durable draft', 'save after hydration', 'unmounted old editor'] as const)(
  'recovers a failed autosave safely across a same-ID portable restore: %s', async variant => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const fixture = openSqliteImportFixture()
    const { conversations, runs } = fixture
    const releasePersistence = bindImportChatPersistence(conversations)
    const key = conversationBeforeImport.id
    const initialDraft = 'Text originally loaded by the old editor'
    const failedDraft = 'Edit the old editor could not save'
    const competingDraft = 'Newer draft saved independently'
    const unmountBeforeRestore = variant === 'unmounted old editor'
    const conflictBeforeHydration = variant === 'newer durable draft' || unmountBeforeRestore
    const conflictAfterHydration = variant === 'save after hydration'
    let stored: unknown = null
    const write = jest.fn(async (value: unknown) => { stored = value })
    const storage = {
      read: async () => stored,
      write,
      remove: async () => { stored = null },
      runExclusive: async <Result>(work: () => Promise<Result>) => work(),
    }
    const drafts = createConversationComposerDraftPersistence({ storage })
    const independentOwner = createConversationComposerDraftPersistence({ storage })
    bindConversationComposerDraftPersistence(drafts)
    let oldEditor: Awaited<ReturnType<typeof render>> | undefined
    let restoredEditor: Awaited<ReturnType<typeof render>> | undefined
    let releaseCleanup!: () => void
    let cleanupStarted!: () => void
    const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve })
    const enteredCleanup = new Promise<void>(resolve => { cleanupStarted = resolve })
    let importing: ReturnType<typeof importPortableApplicationDataWithRecovery> | undefined
    try {
      await conversations.save(conversationBeforeImport)
      await runs.listWorkspaceWritebackRecoveryTargets()
      await independentOwner.save(key, initialDraft)
      const { useChatStore } = await import('@/store/chatStore')
      await useChatStore.getState().load()
      oldEditor = await render(createElement(DraftEditor, { id: key }))
      expect(oldEditor.getByTestId('open-editor').props.value).toBe(initialDraft)

      write.mockClear().mockRejectedValueOnce(new Error('Fixture draft write failed'))
      await fireEvent.changeText(oldEditor.getByTestId('open-editor'), failedDraft)
      await act(async () => { jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS) })
      expect(write).toHaveBeenCalledTimes(1)
      expect(await independentOwner.load(key)).toMatchObject({ content: initialDraft })
      if (unmountBeforeRestore) {
        write.mockRejectedValueOnce(new Error('Fixture unmount retry failed'))
        await oldEditor.unmount()
        oldEditor = undefined
        expect(await drafts.load(key)).toMatchObject({ content: initialDraft })
      }
      if (conflictBeforeHydration) await independentOwner.save(key, competingDraft)
      const durableBeforeRestore = await independentOwner.load(key)
      expect(durableBeforeRestore).toMatchObject({ content: conflictBeforeHydration ? competingDraft : initialDraft })

      // Hold the real import after commit so the old editor is retired before unmount.
      mockClearRuntimeLog.mockImplementationOnce(() => { cleanupStarted(); return cleanupGate })
      await act(async () => {
        importing = importPortableApplicationDataWithRecovery(() => ({ ...plan(['conversations']), conversations: [conversationFromBackup] }))
        await Promise.race([enteredCleanup, importing])
      })
      if (oldEditor) {
        expect(oldEditor.getByTestId('open-editor').props.editable).toBe(false)
        await oldEditor.unmount()
        oldEditor = undefined
      }
      await act(async () => {
        releaseCleanup()
        await expect(importing).resolves.toMatchObject({ status: 'committed' })
      })
      expect(useChatStore.getState().getCurrent()).toMatchObject(conversationFromBackup)
      expect(await independentOwner.load(key)).toEqual(durableBeforeRestore)

      restoredEditor = await render(createElement(DraftEditor, { id: key }))
      expect(restoredEditor.getByTestId('open-editor').props.value).toBe(conflictBeforeHydration ? competingDraft : failedDraft)
      if (conflictAfterHydration) await independentOwner.save(key, competingDraft)
      write.mockClear()
      await act(async () => { jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS) })
      const conflict = conflictBeforeHydration || conflictAfterHydration
      const expectedText = conflict ? competingDraft : failedDraft
      expect(await independentOwner.load(key)).toMatchObject({ content: expectedText })
      expect(restoredEditor.getByTestId('open-editor').props.value).toBe(expectedText)
      expect(write).toHaveBeenCalledTimes(conflict ? 0 : 1)
    } finally {
      releaseCleanup()
      await importing?.catch(() => undefined)
      await oldEditor?.unmount()
      await restoredEditor?.unmount()
      releaseConversationComposerDraftPersistence(drafts)
      releasePersistence()
      fixture.close()
      jest.useRealTimers()
    }
  },
)

it('drains an earlier queued Composer send before planning a conversation restore', async () => {
  const fixture = openSqliteImportFixture()
  const { conversations, runs } = fixture
  let startGate!: () => void
  let releaseGate!: () => void
  const started = new Promise<void>(resolve => { startGate = resolve })
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const releasePersistence = bindImportChatPersistence(conversations, {
    async renameRecord() { startGate(); await gate; return false },
  })
  try {
    await conversations.save(conversationBeforeImport)
    // The coordinator's long-lived run repository can already be initialized against another fixture.
    await runs.listWorkspaceWritebackRecoveryTargets()
    const holding = renameConversationRecord(conversationBeforeImport.id, 'Blocked operation', 3)
    await started
    const draft = { id: 'composer-pre-import', role: 'user', content: 'Queued before restore', timestamp: 4, status: 'done' } as const
    const writing = saveConversationUserTurn(conversationBeforeImport, draft.id,
      current => ({ ...current, messages: [...current.messages, draft] }), current => current, () => {})
    const buildPlan = jest.fn(async () => ({
      ...plan(['conversations']), conversationMergeBase: await conversations.loadReplacementSnapshot(),
      conversations: [conversationFromBackup],
    }))
    const importing = importPortableApplicationDataWithRecovery(buildPlan)
    const settled = Promise.allSettled([holding, writing, importing])
    // Let the in-memory import reach the blocked queue before allowing the send to write.
    await new Promise<void>(resolve => setImmediate(resolve))
    const plannedBeforeDrain = buildPlan.mock.calls.length
    releaseGate()
    const [, written, result] = await settled

    expect(plannedBeforeDrain).toBe(0)
    expect(written).toMatchObject({ status: 'fulfilled', value: { messages: [...conversationBeforeImport.messages, draft] } })
    expect((await buildPlan.mock.results[0].value).conversationMergeBase[0].messages.at(-1)).toEqual(draft)
    expect(result).toMatchObject({ status: 'fulfilled', value: { status: 'committed' } })
    expect((await conversations.loadRecord(conversationBeforeImport.id))?.messages).toEqual(conversationFromBackup.messages)
  } finally {
    releaseGate()
    releasePersistence()
    fixture.close()
  }
})

it('leaves a finishing reply alone before adopting a backup with the same conversation ID', async () => {
  const fixture = openSqliteImportFixture()
  const { conversations, runs } = fixture
  const releasePersistence = bindImportChatPersistence(conversations)
  const { useChatStore } = await import('@/store/chatStore')
  const { useChatStreamingStore } = await import('@/store/chatStreamingStore')
  const { getActiveStream, setActiveStream, clearActiveStream } = await import('@/services/chatStreamLifecycle')
  const conversationId = conversationBeforeImport.id
  const message = { ...conversationBeforeImport.messages[0], status: 'streaming' as const }
  const streaming = useChatStreamingStore.getState()
  try {
    await conversations.save({ ...conversationBeforeImport, messages: [message] })
    await runs.listWorkspaceWritebackRecoveryTargets()
    await useChatStore.getState().load()
    setActiveStream(conversationId, { controller: new AbortController(), messageId: message.id })
    streaming.setStreaming(conversationId, message.id)
    // Ordinary reply finalization flushes once and releases the transport
    // before awaiting tool revision or supplemental evidence.
    await streaming.flushStreamingMessage(conversationId, message.id)
    clearActiveStream(conversationId)
    expect(getActiveStream(conversationId)).toBeUndefined()
    expect(useChatStreamingStore.getState().activeStreams.size).toBe(0)
    streaming.appendContent(conversationId, message.id, 'completed synthetic reply')

    let finalizationFailure: unknown
    const buildPlan = jest.fn(async () => {
      // Before the fix this ran under the restore gate. Even if the reviewed
      // preview is stale and there is no replacement, the reply cannot flush.
      await streaming.flushStreamingMessage(conversationId, message.id).catch(error => {
        finalizationFailure = error
        streaming.clearStreaming(conversationId, message.id)
      })
      return undefined
    })
    const result = await importPortableApplicationDataWithRecovery(buildPlan)
    expect(finalizationFailure).toBeUndefined()
    expect(result).toMatchObject({ status: 'rolled_back', reason: 'chat_reply_active' })
    expect(buildPlan).not.toHaveBeenCalled()
    expect(mockRawWrites).not.toHaveBeenCalled()
    expect(await conversations.loadRecord(conversationId)).toMatchObject({ messages: [message] })

    await streaming.flushStreamingMessage(conversationId, message.id)
    useChatStore.getState().updateMessage(conversationId, message.id, { status: 'done' })
    const retryPlan = jest.fn(async () => ({
      ...plan(['conversations']), conversationMergeBase: await conversations.loadReplacementSnapshot(),
      conversations: [conversationFromBackup],
    }))
    await expect(importPortableApplicationDataWithRecovery(retryPlan)).resolves.toMatchObject({ status: 'committed' })
    expect((await retryPlan.mock.results[0].value).conversationMergeBase[0].messages[0]).toMatchObject({
      id: message.id, status: 'done', content: 'completed synthetic reply',
    })
    expect(await conversations.loadRecord(conversationId)).toMatchObject(conversationFromBackup)
    expect(useChatStore.getState().getCurrent()).toMatchObject(conversationFromBackup)
  } finally {
    clearActiveStream(conversationId)
    streaming.clearStreaming(conversationId, message.id)
    releasePersistence()
    fixture.close()
  }
})

it('rejects stale record saves through restored chat hydration and preserves receipt ownership', async () => {
  const fixture = openSqliteImportFixture()
  const { conversations, runs, executor } = fixture
  const saveRecord = jest.fn((snapshot: Conversation) => conversations.save(snapshot))
  let enterHydration!: () => void
  let completeHydration!: () => void
  const hydrationStarted = new Promise<void>(resolve => { enterHydration = resolve })
  const hydrationGate = new Promise<void>(resolve => { completeHydration = resolve })
  const releasePersistence = bindImportChatPersistence(conversations, {
    saveRecord,
    async loadHistoryPage(input) {
      enterHydration()
      await hydrationGate
      return conversations.loadHistoryPage(input)
    },
  })
  try {
    await conversations.save(conversationBeforeImport)
    await savePendingWorkspaceReceipt(runs, receiptRunId, conversationBeforeImport.id, 'changed')
    let adopted: Awaited<ReturnType<typeof readMessageAndReceipt>> | undefined
    let writeAfterAdoption: unknown
    let operationId: string | undefined
    mockBeforeEnvelopeWrite.mockImplementation(async envelope => {
      if (envelope.phase !== 'applying' || envelope.activeParticipantIndex !== undefined ||
          envelope.participants[envelope.appliedParticipantCount - 1] !== 'conversations') return
      operationId = envelope.operationId
      adopted = await readMessageAndReceipt(executor)
      try {
        await saveConversationRecord({ ...conversationBeforeImport, title: 'Stale edit from the old transcript' })
      } catch (error) {
        writeAfterAdoption = error
      }
    })

    let importSettled = false
    const importing = importPortableApplicationDataWithRecovery(() => ({
      ...plan(['conversations']), conversations: [conversationFromBackup],
    })).finally(() => { importSettled = true })
    const settled = Promise.allSettled([importing])
    const hydrationEntered = await Promise.race([hydrationStarted.then(() => true), settled.then(() => false)])
    await new Promise<void>(resolve => setImmediate(resolve))
    const settledBeforeHydration = importSettled
    const writeDuringHydration = hydrationEntered ? await saveConversationRecord({
      ...conversationBeforeImport, title: 'Stale edit while the restored chat is loading',
    }).catch((error: unknown) => error) : undefined
    completeHydration()
    const [result] = await settled

    expect(hydrationEntered).toBe(true)
    expect(settledBeforeHydration).toBe(false)
    expect(result).toMatchObject({ status: 'fulfilled', value: { status: 'committed' } })
    expect(operationId).toEqual(expect.any(String))
    expect(adopted).toEqual({ content: 'imported answer', supersededBy: operationId })
    expect(writeAfterAdoption).toEqual(new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR))
    expect(writeDuringHydration).toEqual(new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR))
    expect(saveRecord).not.toHaveBeenCalled()
    expect(await conversations.loadRecord(conversationFromBackup.id)).toMatchObject(conversationFromBackup)
    expect(await readMessageAndReceipt(executor)).toEqual(adopted)
    const { useChatStore } = await import('@/store/chatStore')
    expect(useChatStore.getState().getCurrent()).toMatchObject({
      id: conversationFromBackup.id, messages: conversationFromBackup.messages,
    })
  } finally {
    completeHydration()
    releasePersistence()
    fixture.close()
  }
})

it('keeps a restore committed and clears the old chat cache when the replacement history read fails', async () => {
  const fixture = openSqliteImportFixture()
  const { conversations, runs } = fixture
  const loadHistoryPage = jest.fn(conversations.loadHistoryPage)
  const releasePersistence = bindImportChatPersistence(conversations, { loadHistoryPage })
  try {
    await conversations.save(conversationBeforeImport)
    await savePendingWorkspaceReceipt(runs, receiptRunId, conversationBeforeImport.id, 'changed')
    const { useChatStore } = await import('@/store/chatStore')
    await useChatStore.getState().load()
    expect(useChatStore.getState().getCurrent()).toMatchObject(conversationBeforeImport)
    loadHistoryPage.mockRejectedValueOnce(new Error('Fixture history read failed'))

    await expect(importPortableApplicationDataWithRecovery(() => ({
      ...plan(['conversations']), conversations: [conversationFromBackup],
    }))).resolves.toMatchObject({ status: 'committed' })

    expect(useChatStore.getState()).toMatchObject({
      conversations: [], currentId: null, historyRows: [], hasLoadedHistoryPage: false, historyPageFailed: true,
    })
    expect(await conversations.loadRecord(conversationFromBackup.id)).toMatchObject(conversationFromBackup)
    await useChatStore.getState().load()
    expect(useChatStore.getState().getCurrent()).toMatchObject(conversationFromBackup)
  } finally {
    releasePersistence()
    fixture.close()
  }
})

it.each(['documents', 'conversations'] as const)('keeps the open chat draft when an interrupted restore never begins applying %s', async category => {
  const fixture = openSqliteImportFixture()
  const { conversations } = fixture
  const loadHistoryPage = jest.fn(conversations.loadHistoryPage)
  const writeActiveSelection = jest.fn(async () => undefined)
  const releasePersistence = bindImportChatPersistence(conversations, { loadHistoryPage, writeActiveSelection })
  try {
    await conversations.save(conversationBeforeImport)
    const { useChatStore } = await import('@/store/chatStore')
    await useChatStore.getState().load()
    const draftId = useChatStore.getState().createDraft('fixture-provider', 'draft-model')
    useChatStore.getState().updateConversation(draftId, { systemPrompt: 'Keep this unsent instruction' })
    loadHistoryPage.mockClear()
    writeActiveSelection.mockClear()

    mockBeforeEnvelopeWrite.mockImplementation(envelope => {
      if (envelope.phase === 'applying') throw new Error('Interrupted before applying any data')
    })
    await expect(importPortableApplicationDataWithRecovery(() => ({
      ...plan([category]), conversations: [conversationFromBackup],
    }))).rejects.toMatchObject({ code: 'write_failed' })
    expect(JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!)).toMatchObject({ phase: 'prepared' })
    expect(useChatStore.getState().getCurrent()).toMatchObject({ id: draftId })

    mockBeforeEnvelopeWrite.mockReset()
    await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'restored' })
    expect(useChatStore.getState().getCurrent()).toMatchObject({ id: draftId, systemPrompt: 'Keep this unsent instruction' })
    expect(useChatStore.getState().draftConversationIds.has(draftId)).toBe(true)
    expect(await conversations.loadRecord(draftId)).toBeUndefined()
    expect(await conversations.loadRecord(conversationBeforeImport.id)).toMatchObject(conversationBeforeImport)
    expect(mockDocuments).toEqual([document])
    expect(loadHistoryPage).not.toHaveBeenCalled()
    expect(writeActiveSelection).not.toHaveBeenCalled()
    useChatStore.getState().updateConversation(draftId, { systemPrompt: 'Continue editing after recovery' })
    expect(useChatStore.getState().getCurrent()).toMatchObject({ id: draftId, systemPrompt: 'Continue editing after recovery' })
  } finally {
    mockBeforeEnvelopeWrite.mockReset()
    if (mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)) await recoverInterruptedPortableImport()
    releasePersistence()
    fixture.close()
  }
})

it.each(['before commit', 'after cleanup'] as const)(
  'keeps an open chat draft when a document-only restore is interrupted %s', async point => {
    const fixture = openSqliteImportFixture()
    const { conversations } = fixture
    const loadHistoryPage = jest.fn(conversations.loadHistoryPage)
    const writeActiveSelection = jest.fn(async () => undefined)
    const releasePersistence = bindImportChatPersistence(conversations, { loadHistoryPage, writeActiveSelection })
    const journalKey = PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY
    try {
      await conversations.save(conversationBeforeImport)
      const { useChatStore } = await import('@/store/chatStore')
      await useChatStore.getState().load()
      const draftId = useChatStore.getState().createDraft('fixture-provider', 'draft-model')
      useChatStore.getState().updateConversation(draftId, { systemPrompt: 'Keep this document draft' })
      loadHistoryPage.mockClear()
      writeActiveSelection.mockClear()

      if (point === 'before commit') {
        mockBeforeEnvelopeWrite.mockImplementation(envelope => {
          if (envelope.phase === 'committed') throw new Error('Interrupted before recording commit')
        })
        await expect(importPortableApplicationDataWithRecovery(() => plan())).rejects.toMatchObject({ code: 'write_failed' })
      } else {
        mockRawWrites.mockImplementation((key: string) => {
          if (key === journalKey && JSON.parse(mockRecords.get(key) ?? 'null')?.phase === 'committed') {
            throw new Error('Interrupted before removing the committed journal')
          }
        })
        await expect(importPortableApplicationDataWithRecovery(() => plan())).resolves.toMatchObject({ status: 'recovery_required' })
      }
      expect(JSON.parse(mockRecords.get(journalKey)!)).toMatchObject({ phase: point === 'before commit' ? 'applying' : 'committed' })
      expect([...mockRecords.keys()].some(key => key.endsWith('/conversations'))).toBe(point === 'before commit')
      expect(mockDocuments[0].title).toBe('Restored')
      expect(useChatStore.getState().getCurrent()?.id).toBe(draftId)

      mockBeforeEnvelopeWrite.mockReset()
      mockRawWrites.mockReset()
      await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: point === 'before commit' ? 'restored' : 'committed' })
      expect(mockPruneHistoryPins).not.toHaveBeenCalled()
      expect(mockDocuments[0].title).toBe(point === 'before commit' ? document.title : 'Restored')
      expect(await conversations.loadRecord(conversationBeforeImport.id)).toEqual(conversationBeforeImport)
      expect(useChatStore.getState().getCurrent()).toMatchObject({ id: draftId, systemPrompt: 'Keep this document draft' })
      expect(useChatStore.getState().draftConversationIds.has(draftId)).toBe(true)
      expect(loadHistoryPage).not.toHaveBeenCalled()
      expect(writeActiveSelection).not.toHaveBeenCalled()
    } finally {
      mockBeforeEnvelopeWrite.mockReset()
      mockRawWrites.mockReset()
      if (mockRecords.has(journalKey)) await recoverInterruptedPortableImport()
      releasePersistence()
      fixture.close()
    }
  },
)

it.each(['interrupted', 'committed'] as const)(
  'persists the final active chat without adopting a temporary selection: %s', async outcome => {
    const fixture = openSqliteImportFixture()
    const { conversations, runs } = fixture
    const preferred = { ...conversationBeforeImport, id: 'preferred-chat', updatedAt: 10 }
    const recent = { ...conversationBeforeImport, id: 'recent-chat', updatedAt: 20 }
    const imported = { ...conversationFromBackup, id: 'imported-chat', updatedAt: 30 }
    let activeSelection: string | null = preferred.id
    const writeActiveSelection = jest.fn(async (id: string | null) => { activeSelection = id })
    const releasePersistence = bindImportChatPersistence(conversations, {
      readActiveSelection: async () => activeSelection,
      writeActiveSelection,
    })
    try {
      await conversations.replaceAll([preferred, recent])
      await runs.listWorkspaceWritebackRecoveryTargets()
      const { useChatStore } = await import('@/store/chatStore')
      await useChatStore.getState().load()
      expect(useChatStore.getState().currentId).toBe(preferred.id)
      writeActiveSelection.mockClear()

      if (outcome === 'interrupted') {
        mockBeforeEnvelopeWrite.mockImplementation(envelope => {
          if (envelope.phase === 'committed') throw new Error('Fixture interrupted before recording commit')
        })
      }
      const importing = importPortableApplicationDataWithRecovery(() => ({
        ...plan(['conversations']), conversations: [imported],
      }))
      if (outcome === 'interrupted') {
        await expect(importing).rejects.toMatchObject({ code: 'write_failed' })
        const provisionalSelection = activeSelection
        const provisionalView = useChatStore.getState().currentId
        mockBeforeEnvelopeWrite.mockReset()
        await expect(recoverInterruptedPortableImport()).resolves.toEqual({ status: 'restored' })

        expect(provisionalView).toBe(imported.id)
        expect(provisionalSelection).toBe(preferred.id)
        expect(writeActiveSelection.mock.calls).toEqual([[preferred.id]])
        expect(useChatStore.getState().currentId).toBe(preferred.id)
        expect(await conversations.loadRecord(imported.id)).toBeUndefined()
      } else {
        await expect(importing).resolves.toMatchObject({ status: 'committed' })
        expect(writeActiveSelection.mock.calls).toEqual([[imported.id]])
        expect(useChatStore.getState().currentId).toBe(imported.id)
        expect(await conversations.loadRecord(preferred.id)).toBeUndefined()
      }
    } finally {
      mockBeforeEnvelopeWrite.mockReset()
      if (mockRecords.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)) await recoverInterruptedPortableImport()
      releasePersistence()
      fixture.close()
    }
  },
)

it.each(['before_commit', 'after_commit', 'after_commit_then_edit', 'legacy_receipt_only'] as const)(
  'recovers a conversation import interrupted %s without leaving message and receipt ownership out of sync', async point => {
    const fixture = openSqliteImportFixture()
    const { conversations, runs, executor } = fixture
    const committed = point === 'after_commit' || point === 'after_commit_then_edit'
    const chatStore = point === 'after_commit' ? (await import('@/store/chatStore')).useChatStore : undefined
    const releasePersistence = chatStore ? bindImportChatPersistence(conversations) : undefined
    let operationId: string | undefined
    let beforeCommit: Awaited<ReturnType<typeof readMessageAndReceipt>> | undefined
    try {
      await conversations.save(conversationBeforeImport)
      await savePendingWorkspaceReceipt(runs, receiptRunId, conversationBeforeImport.id, 'changed')
      if (chatStore) await chatStore.getState().load()
      mockBeforeEnvelopeWrite.mockImplementation(envelope => {
        if (isApplyingConversations(envelope)) {
          operationId = envelope.operationId
          if (point === 'before_commit') {
            fixture.beforeNextCommit(async () => {
              beforeCommit = await readMessageAndReceipt(executor)
              throw new Error('Interrupted inside the SQLite transaction')
            })
          } else if (point === 'legacy_receipt_only') {
            fixture.beforeNextTransaction(async () => {
              // A previous version committed this marker in a separate transaction.
              await executor.run('UPDATE assistant_runs SET workspaceWritebackReceiptSupersededBy = ? WHERE id = ?',
                [envelope.operationId, receiptRunId])
              throw new Error('Interrupted after the legacy receipt-only write')
            })
          }
        }
        if (committed && envelope.phase === 'applying' &&
            envelope.participants[envelope.appliedParticipantCount - 1] === 'conversations' &&
            envelope.activeParticipantIndex === undefined) {
          throw new Error('Interrupted after SQLite commit, before journal completion')
        }
        // Freeze the journal on the active participant, as on process loss.
        if (envelope.phase === 'rollback_required') throw new Error('Interrupted before recording rollback')
      })

      await expect(importPortableApplicationDataWithRecovery(() => ({
        ...plan(['conversations']), conversations: [conversationFromBackup],
      }))).rejects.toMatchObject({ code: 'write_failed' })

      expect(operationId).toEqual(expect.any(String))
      const active = JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!)
      expect(isApplyingConversations(active)).toBe(true)
      if (point === 'before_commit') {
        expect(beforeCommit).toEqual({ content: 'imported answer', supersededBy: operationId })
      }
      expect(await readMessageAndReceipt(executor)).toEqual({
        content: committed ? 'imported answer' : 'original answer',
        supersededBy: point === 'before_commit' ? null : operationId,
      })
      if (chatStore) {
        expect(chatStore.getState().getCurrent()).toMatchObject(conversationFromBackup)
        await expect(saveConversationRecord(conversationBeforeImport)).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
      }

      mockBeforeEnvelopeWrite.mockReset()
      mockSqliteConversations = createSqliteConversationRepository(fixture.provider)
      if (point === 'after_commit_then_edit') {
        const title = 'Saved after the interruption'
        expect(await conversations.renameRecord(conversationBeforeImport.id, title, 30)).toBe(true)
        expect(await recoverInterruptedPortableImport()).toEqual({ status: 'recovery_required' })
        expect(await conversations.loadRecord(conversationBeforeImport.id)).toMatchObject({ title, updatedAt: 30 })
        expect(await readMessageAndReceipt(executor)).toEqual({ content: 'imported answer', supersededBy: operationId })
        expect(JSON.parse(mockRecords.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)!)).toMatchObject({
          operationId, phase: 'rollback_required',
        })
        return
      }
      expect(await recoverInterruptedPortableImport()).toEqual({ status: 'restored' })
      expect(await readMessageAndReceipt(executor)).toEqual({ content: 'original answer', supersededBy: null })
      if (chatStore) {
        expect(chatStore.getState().getCurrent()).toMatchObject(conversationBeforeImport)
        await expect(saveConversationRecord({ ...conversationBeforeImport, title: 'Saved after recovery' })).resolves.toBeUndefined()
      }
      expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
    } finally {
      releasePersistence?.()
      fixture.close()
    }
  },
)

it.each(['committed', 'rolled_back', 'restored'] as const)(
  'recovers only receipts and pins still owned by the conversation after an import is %s', async outcome => {
    const fixture = openSqliteImportFixture()
    const { native, provider, runs, conversations } = fixture
    const message = (id: string, content: string): Conversation['messages'][number] => ({
      id, role: 'assistant', content, status: 'done', timestamp: 2,
    })
    const source: Conversation = {
      id: 'chat-a', providerId: 'provider', model: 'model', title: 'Chat', systemPrompt: '',
      temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 2,
      messages: [message('changed', 'original answer'), message('unchanged', 'unchanged answer')],
    }
    const target = { ...source, messages: [message('changed', 'imported answer'), source.messages[1]] }
    // The backup order differs from SQLite's binary ID order for these tied timestamps.
    const other = { ...source, id: 'chat-Z', messages: [message('changed', 'unrelated answer')] }
    const omitted = { ...source, id: 'omitted' }
    const ids = [asAssistantRunId('old-run'), asAssistantRunId('unchanged-run'), asAssistantRunId('unrelated-run')]
    const identities = [[source.id, 'changed'], [source.id, 'unchanged'], [other.id, 'changed']] as const
    try {
      await conversations.replaceAll([source, other, omitted])
      const retainedPin = await conversations.setHistoryPin(other.id, true)
      const omittedPin = await conversations.setHistoryPin(omitted.id, true)
      for (const [index, [conversationId, assistantMessageId]] of identities.entries()) {
        await savePendingWorkspaceReceipt(runs, ids[index], conversationId, assistantMessageId)
      }
      // Knowledge follows conversations. Fail there to exercise a rollback after replacement.
      mockKnowledgeWrite.mockImplementation(async value => { mockKnowledge = structuredClone(value) }).mockImplementationOnce(async () => {
        if (outcome === 'restored') {
          native.exec(`CREATE TRIGGER interrupt_conversation_restore BEFORE DELETE ON conversation_records
            BEGIN SELECT RAISE(ABORT, 'Interrupted restore'); END;`)
        }
        throw new Error('Interrupted after replacing conversations.')
      })
      const categories: PortableApplicationImportPlan['selection']['categories'] = outcome === 'committed'
        ? ['conversations'] : ['conversations', 'knowledge']
      const result = await importPortableApplicationDataWithRecovery(() => ({
        ...plan(categories), conversations: [target, other],
      }))
      expect(result.status).toBe(outcome === 'restored' ? 'recovery_required' : outcome)

      // Reopen the repositories in startup order, including recovery of an incomplete import.
      mockSqliteConversations = createSqliteConversationRepository(provider)
      if (outcome === 'restored') {
        expect(await mockSqliteConversations.loadPinnedHistoryRows()).toEqual([retainedPin])
        const recover = jest.fn(async () => {})
        await expect(withSettledPortableImport(recover)).rejects.toThrow('Portable import recovery requires attention.')
        expect(recover).not.toHaveBeenCalled()
        native.exec('DROP TRIGGER interrupt_conversation_restore')
      }
      expect(await recoverInterruptedPortableImport()).toEqual({ status: outcome === 'restored' ? 'restored' : 'none' })
      expect(mockPruneHistoryPins).toHaveBeenCalledTimes(outcome === 'committed' ? 1 : 0)
      expect(await mockSqliteConversations.loadPinnedHistoryRows())
        .toEqual(outcome === 'committed' ? [retainedPin] : [retainedPin, omittedPin])
      const reopened = createSqliteAssistantRunPersistence(provider)
      const receipts = createAssistantConversationWorkspaceWritebackRecoveryRuntime({
        listTargets: () => reopened.listWorkspaceWritebackRecoveryTargets(),
        async lookupReceipt(identity) {
          return { status: 'committed', receipt: { ...identity, workspaceId: 'scope', idempotencyKey,
            expectedAuthorityRevision: 1, authorityRevision: 2, outcomeStatus: 'applied', createdAt: 4 } }
        },
        async projectWorkspaceWritebackOutcome(projection, { signal }) {
          const trace: ProcessTrace = { id: `workspace-writeback:${projection.assistantRunId}`, title: 'Workspace writeback',
            type: 'system', status: 'done', startedAt: 4, completedAt: 4, durationMs: 0,
            metadata: { assistantRunId: projection.assistantRunId, status: 'applied', origin: 'recovered' } }
          return (await mockSqliteConversations!.persistRecoveredWorkspaceWritebackTrace(
            projection.conversationId, projection.assistantMessageId, trace, signal,
          )).outcome
        },
        markReconciled: item => reopened.markWorkspaceWritebackReceiptReconciled(item.assistantRunId),
      })
      const report = await withSettledPortableImport(() => receipts.reconcile({ signal: new AbortController().signal }))
      expect(report).toMatchObject({ failedReceiptCount: 0, projectedReceiptCount: outcome === 'committed' ? 2 : 3 })
      const saved = await mockSqliteConversations.loadRecord(source.id)
      expect(saved?.messages[0].content).toBe(outcome === 'committed' ? 'imported answer' : 'original answer')
      expect(saved?.messages[0].retrievalTrace?.map(trace => trace.id) ?? [])
        .toEqual(outcome === 'committed' ? [] : ['workspace-writeback:old-run'])
      expect(saved?.messages[1].retrievalTrace?.map(trace => trace.id)).toEqual(['workspace-writeback:unchanged-run'])
      expect((await mockSqliteConversations.loadRecord(other.id))?.messages[0].retrievalTrace?.map(trace => trace.id))
        .toEqual(['workspace-writeback:unrelated-run'])
      expect(await reopened.get(ids[0])).toMatchObject({ status: 'paused' })
    } finally {
      fixture.close()
    }
  },
)
