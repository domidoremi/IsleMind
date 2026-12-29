import { describe, expect, it, jest } from '@jest/globals'
import { createHash } from 'node:crypto'
import type {
  PortableBackupCategory,
  PortableBackupSelection,
  PortableDataExportPayload,
  PortableDataImportFailureReason,
  PortableDataRestorePreview,
} from '../contracts'
import { UsageRecordRepositoryDataError, type UsagePortableSnapshotRepository } from '@/modules/diagnostics'
import { SAVED_DOCUMENT_SCHEMA, type SavedDocument } from '@/modules/documents'
import { resolveSearchProvider } from '@/modules/integrations'
import { KnowledgeImportOwnershipError } from '@/modules/knowledge'
import { chooseCredentialForModel, getProviderApiEndpoint } from '@/modules/providers'
import {
  cloneCanonicalTavernSnapshot,
  createEmptyTavernSnapshot,
  createKeyValueTavernWorkspaceRepository,
  createTavernPortableWorkspaceImportRuntime,
  createTavernWorkspaceApplication,
  createTavernWorkspacePersistence,
  MAX_TAVERN_WORKSPACE_LINKS,
  MAX_TAVERN_WORKSPACE_SCOPES,
  tavernSnapshotCodec,
  upsertTavernCharacter,
  upsertTavernPendingWriteback,
  upsertTavernRelationshipMemory,
} from '@/modules/workspaces'
import type { AIProvider } from '@/types/providerContracts'
import type { McpServerConfig } from '@/types/mcpContracts'
import type { SkillDefinition } from '@/types/skillContracts'
import { getModelConfig } from '@/types/modelCatalog'
import type { Settings } from '@/types/settingsContracts'
import { getProviderSelectableModels } from '@/utils/providerModels'
import {
  createPortableDataPayloadRuntime,
  type PortableDataApplicationImportPlan,
  type PortableDataPayloadRuntimeDependencies,
} from './portableDataPayload'
import { createPortableBackupEnvelope } from './portableBackupPolicy'
import { createPortableDataApplication } from './portableDataApplication'

const retiredOpenAICompatiblePresetId = ['custom', 'openai', 'compatible'].join('-')
const retiredAnthropicCompatiblePresetId = ['custom', 'anthropic', 'compatible'].join('-')

it.each<[field: 'createdAt' | 'updatedAt' | 'timestamp', value: number | string]>([
  ['createdAt', -8_640_000_000_000_001], ['createdAt', 8_640_000_000_000_001], ['createdAt', 'invalid-time'],
  ['updatedAt', -8_640_000_000_000_001], ['updatedAt', 8_640_000_000_000_001], ['updatedAt', 'invalid-time'],
  ['timestamp', -8_640_000_000_000_001], ['timestamp', 8_640_000_000_000_001],
])('rejects an invalid conversation %s of %s before preview or restore', async (field, value) => {
  const payload = await runtime().payloadRuntime.exportPayload()
  const conversation = { id: 'synthetic-time', title: 'Retained notes', providerId: null, model: null,
    createdAt: 1, updatedAt: 2, messages: [{ id: 'question', role: 'user', content: 'Retained text', timestamp: 2 }] }
  const incoming = { ...payload, conversations: [field === 'timestamp'
    ? { ...conversation, messages: [{ ...conversation.messages[0], timestamp: value }] }
    : { ...conversation, [field]: value }] }
  const json = JSON.stringify(incoming)
  const target = runtime()
  const confirmRestore = jest.fn(async () => true)

  expect(await target.payloadRuntime.importJson(json, { confirmRestore })).toEqual({ ok: false, kind: 'invalid', reason: 'invalid_structure' })
  expect(confirmRestore).not.toHaveBeenCalled()
  expect(target.importedPlans).toEqual([])
  expect(JSON.stringify(incoming)).toBe(json)
})

it.each(['', '   '])('rejects a conversation with a blank ID before preview or restore (%p)', async id => {
  const payload = await runtime().payloadRuntime.exportPayload()
  const incoming = { ...payload, conversations: [{
    id, title: 'Retained notes', providerId: null, model: null, createdAt: 1, updatedAt: 2,
    messages: [{ id: 'question', role: 'user' as const, content: 'Retained text', timestamp: 2 }],
  }] }
  const target = runtime()
  const confirmRestore = jest.fn(async () => true)

  expect(await target.payloadRuntime.importJson(JSON.stringify(incoming), { confirmRestore })).toEqual({
    ok: false, kind: 'invalid', reason: 'invalid_structure',
  })
  expect(confirmRestore).not.toHaveBeenCalled()
  expect(target.importedPlans).toEqual([])
})

it.each(['', '   '])('rejects a provider with a blank ID before preview or restore (%p)', async id => {
  const payload = await runtime().payloadRuntime.exportPayload()
  const incoming = { ...payload, providers: [provider({ id })] }
  const target = runtime()
  const confirmRestore = jest.fn(async () => true)

  expect(await target.payloadRuntime.importJson(JSON.stringify(incoming), { confirmRestore })).toEqual({
    ok: false, kind: 'invalid', reason: 'invalid_structure',
  })
  expect(confirmRestore).not.toHaveBeenCalled()
  expect(target.importedPlans).toEqual([])
})

it.each(['full', 'selective'] as const)('rejects a %s backup with missing knowledge text before preview or recovery', async mode => {
  const exported = await runtime().payloadRuntime.exportPayload()
  const context = {
    memories: [],
    documents: [{ id: 'd1', title: 'Notes', mimeType: 'text/plain', size: 12, chunkCount: 1,
      status: 'ready' as const, createdAt: 1, updatedAt: 1 }],
    chunks: [{ id: 'c1', documentId: 'd1', title: 'Notes', content: '', ordinal: 0, createdAt: 1 }],
  }
  const backup = createPortableBackupEnvelope({ ...exported, context }, { mode, categories: ['knowledge'] })
  const target = runtime()
  const confirmRestore = jest.fn(async () => true)

  expect(await target.payloadRuntime.importJson(JSON.stringify(backup), { confirmRestore })).toEqual({
    ok: false, kind: 'invalid', reason: 'invalid_structure',
  })
  expect(confirmRestore).not.toHaveBeenCalled()
  expect(target.importedPlans).toEqual([])
})

it('requires a selected knowledge snapshot but ignores unselected data and supports legacy backups', async () => {
  const { payloadRuntime, importedPlans, dependencies } = runtime()
  const revision = jest.spyOn(dependencies.knowledge, 'loadRestoreRevision')
  const payload = await payloadRuntime.exportPayload()
  const selected = createPortableBackupEnvelope(payload, { mode: 'selective', categories: ['knowledge'] })
  const confirmRestore = jest.fn(async () => true)
  for (const context of [undefined, null, { memories: [], documents: [], chunks: {} }]) {
    const invalid = { ...selected, payload: { ...selected.payload, context } }
    expect(await payloadRuntime.importJson(JSON.stringify(invalid), { confirmRestore })).toMatchObject({ ok: false, reason: 'invalid_structure' })
  }
  expect(confirmRestore).not.toHaveBeenCalled()
  expect(importedPlans).toEqual([])

  const unrelated = createPortableBackupEnvelope(payload, { mode: 'selective', categories: ['skills'] })
  const ignored = { ...unrelated, payload: { ...unrelated.payload, context: { documents: [{}] } } }
  expect(await payloadRuntime.importJson(JSON.stringify(ignored), { confirmRestore })).toMatchObject({ ok: true })
  expect(confirmRestore).toHaveBeenCalledWith(expect.objectContaining({ counts: expect.objectContaining({ knowledge: 0 }) }))
  expect(importedPlans[0].knowledge).toEqual({ memories: [], documents: [], chunks: [] })
  expect(await payloadRuntime.importJson(JSON.stringify({ ...payload, version: 1, context: undefined }), { confirmRestore })).toMatchObject({ ok: true })
  expect(importedPlans[1].knowledge).toBeUndefined()
  expect(revision).not.toHaveBeenCalled()
})

it('binds a selective knowledge plan to the preview time only when confirmation is requested', async () => {
  const { payloadRuntime, importedPlans, dependencies } = runtime()
  const revision = jest.spyOn(dependencies.knowledge, 'loadRestoreRevision')
  const payload = await payloadRuntime.exportPayload()
  const backup = JSON.stringify(createPortableBackupEnvelope(payload, { mode: 'selective', categories: ['knowledge'] }))
  expect(await payloadRuntime.importJson(backup)).toMatchObject({ ok: true })
  expect(revision).not.toHaveBeenCalled()
  expect(importedPlans[0].reviewedKnowledgeTargets).toBeUndefined()

  const clock = jest.spyOn(dependencies, 'now').mockReturnValue(10)
  expect(await payloadRuntime.importJson(backup, { confirmRestore: () => {
    clock.mockReturnValue(20)
    return true
  } })).toMatchObject({ ok: true })
  expect(importedPlans[1].reviewedKnowledgeRevision).toBe('revision')
  expect(importedPlans[1].reviewedKnowledgeTargets).toEqual({ reviewedAt: 10, memories: [], documentIds: [], chunkOwners: new Map() })
})

it.each([
  { mode: 'full', outcome: 'cancelled', reason: 'operation_cancelled' },
  { mode: 'full', outcome: 'failed', reason: 'persistence_failed' },
  { mode: 'selective', outcome: 'cancelled', reason: 'operation_cancelled' },
  { mode: 'selective', outcome: 'failed', reason: 'persistence_failed' },
  { mode: 'selective', outcome: 'incompatible scopes', reason: 'invalid_structure' },
] as const)('stops a $mode restore when the knowledge preview read is $outcome', async ({ mode, outcome, reason }) => {
  const { payloadRuntime, dependencies, importedPlans } = runtime()
  const payload = await payloadRuntime.exportPayload()
  const memory = { id: 'note', content: 'My notes', status: 'pending' as const, createdAt: 1, updatedAt: 1 }
  const backup = JSON.stringify(mode === 'full' ? payload : createPortableBackupEnvelope({
    ...payload, context: { memories: [memory], documents: [], chunks: [] },
  }, { mode, categories: ['knowledge'] }))
  const controller = new AbortController()
  const confirmRestore = jest.fn(() => true)
  const revision = jest.spyOn(dependencies.knowledge, 'loadRestoreRevision').mockImplementationOnce(async () => {
    if (outcome === 'incompatible scopes') throw new KnowledgeImportOwnershipError('memory')
    if (outcome === 'failed') throw new Error('Unavailable knowledge database')
    controller.abort()
    return 'stale'
  })

  expect(await payloadRuntime.importJson(backup, { confirmRestore, signal: controller.signal })).toMatchObject({
    ok: false, reason,
  })
  expect(revision).toHaveBeenCalledWith(mode === 'full' ? { signal: controller.signal } : {
    signal: controller.signal, selective: { reviewedAt: 1, memories: [expect.objectContaining(memory)], documentIds: [], chunkOwners: new Map() },
  })
  expect(confirmRestore).not.toHaveBeenCalled()
  expect(importedPlans).toEqual([])
})

const duplicateIdentityCases = [
  {
    label: 'provider', category: 'providers' as const,
    duplicate(payload: PortableDataExportPayload) {
      payload.providers = [provider({ id: 'duplicate-provider', name: 'First connection' }),
        provider({ id: 'duplicate-provider', name: 'Second connection' })]
    },
  },
  {
    label: 'skill', category: 'skills' as const,
    duplicate(payload: PortableDataExportPayload) {
      const skill = (name: string): SkillDefinition => ({
        schema: 'islemind.skill.v1', id: 'duplicate-skill', name, layer: 'base', tags: [], priority: 0,
        systemPrompt: '', createdAt: 1, updatedAt: 1,
      })
      payload.skills = [skill('First skill'), skill('Second skill')]
    },
  },
  {
    label: 'MCP server', category: 'mcp' as const,
    duplicate(payload: PortableDataExportPayload) {
      const server = (name: string): McpServerConfig => ({
        id: 'duplicate-mcp-server', name, url: 'https://example.com', transport: 'sse', enabled: false,
        status: 'disconnected', manifestTtlMs: 1, tools: [], resources: [], prompts: [], approvedToolNames: [],
        createdAt: 1, updatedAt: 1,
      })
      payload.mcpServers = [server('First server'), server('Second server')]
    },
  },
] as const

it.each(duplicateIdentityCases.flatMap(testCase => (['full', 'selective'] as const).map(mode => ({ ...testCase, mode }))))(
  'rejects duplicate $label IDs before reviewing a $mode backup file', async ({ category, duplicate, mode }) => {
    const source = runtime()
    const exported = await source.payloadRuntime.exportPayload()
    duplicate(exported)
    const backup = createPortableBackupEnvelope(exported,
      mode === 'selective' ? { mode, categories: [category] } : { mode }, 3)
    const target = runtime()
    const confirmRestore = jest.fn(async () => true)

    expect(await target.payloadRuntime.importJson(JSON.stringify(backup), { confirmRestore })).toEqual({
      ok: false, kind: 'invalid', reason: 'invalid_structure',
    })
    expect(confirmRestore).not.toHaveBeenCalled()
    expect(target.importedPlans).toEqual([])
  },
)

it('preserves valid conversation date boundaries and supplies missing legacy metadata on restore', async () => {
  const payload = await runtime().payloadRuntime.exportPayload()
  const conversation = { id: 'synthetic-time', title: 'Retained notes', providerId: null, model: null,
    createdAt: 1, updatedAt: 2, messages: [{ id: 'question', role: 'user', content: 'Retained text', timestamp: 2, status: 'done', estimatedTokens: false }] }
  for (const value of [-8_640_000_000_000_000, 0, 1, 8_640_000_000_000_000]) {
    const incoming = { ...conversation, createdAt: value, updatedAt: value, messages: [{ ...conversation.messages[0], timestamp: value }] }
    const target = runtime()
    expect((await target.payloadRuntime.importJson(JSON.stringify({ ...payload, conversations: [incoming] }))).ok).toBe(true)
    expect(target.importedPlans[0].conversations[0]).toMatchObject(incoming)
  }
  for (const missing of [undefined, null]) {
    const target = runtime()
    expect((await target.payloadRuntime.importJson(JSON.stringify({ ...payload,
      conversations: [{ ...conversation, createdAt: missing, updatedAt: missing }],
    }))).ok).toBe(true)
    const restored = target.importedPlans[0].conversations[0]
    expect(Number.isFinite(new Date(restored.createdAt).getTime())).toBe(true)
    expect(Number.isFinite(new Date(restored.updatedAt).getTime())).toBe(true)
    expect(restored.messages).toEqual(conversation.messages)
  }
})

it('preserves a connection whose exact ID is all through backup export and restore', async () => {
  const source = provider({ id: 'all' })
  const exported = await runtime([], [], null, [source]).payloadRuntime.exportPayload()
  const target = runtime()

  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  expect(target.importedPlans[0].providerMetadata).toContainEqual(expect.objectContaining({ id: 'all' }))
})

it('round-trips deployment overrides with models and rejects invalid limits before restoring', async () => {
  const source = provider({ models: ['custom'], modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1',
    models: { custom: { contextWindow: 65536, maxOutputTokens: 1024, supportsTools: false, supportedParameters: [] } } } })
  const exported = await runtime([], [], null, [source]).payloadRuntime.exportPayload()
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  const restored = target.importedPlans[0].providerMetadata[0]
  expect(restored.modelDeploymentOverrides).toEqual(source.modelDeploymentOverrides)
  expect(getModelConfig('custom', restored.type, restored).maxOutputTokens).toBe(1024)
  exported.providers![0].modelDeploymentOverrides!.models.custom.contextWindow = -1
  const invalid = runtime()
  expect((await invalid.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(false)
  expect(invalid.importedPlans).toHaveLength(0)
})

it('preserves a successful empty catalog after a failed refresh through backup restore', async () => {
  const source = provider({ models: [], modelCatalogKnown: true, lastModelSyncStatus: 'bad',
    lastTestStatus: 'ok', lastTestModel: 'stale', enabledModels: ['stale'],
    credentialGroups: [{ id: 'empty', label: 'Empty', enabled: true, availableModels: [], modelCatalogKnown: true, lastModelSyncStatus: 'bad' }] })
  const exported = await runtime([], [], null, [source]).payloadRuntime.exportPayload()
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  expect(target.importedPlans[0].providerMetadata[0]).toMatchObject({ modelCatalogKnown: true, lastModelSyncStatus: 'bad', models: [],
    credentialGroups: [{ modelCatalogKnown: true, availableModels: [], lastModelSyncStatus: 'bad' }] })
})

it('restores replaced-key model history without turning it into an available catalog', async () => {
  const source = provider({ models: [], manualModels: [], enabledModels: ['old-model'],
    credentialGroups: [{ id: 'replaced', label: 'Replaced', enabled: true, availableModels: [],
      modelCatalogKnown: false, invalidatedCatalogModels: ['old-model'] }] })
  const exported = await runtime([], [], null, [source]).payloadRuntime.exportPayload()
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  expect(target.importedPlans[0].providerMetadata[0]).toMatchObject({ models: [], enabledModels: ['old-model'],
    credentialGroups: [{ availableModels: [], modelCatalogKnown: false, invalidatedCatalogModels: ['old-model'] }] })
})

it.each([{ categories: ['providers'] }, { categories: ['models'] }, { categories: ['providers', 'models'] }] as const)(
  'does not attribute an earlier catalog to a retained key when restoring $categories', async ({ categories }) => {
    const oldGroup = { id: 'a', label: 'A', enabled: true, availableModels: ['old-only', 'shared'], lastModelSyncStatus: 'ok' as const }
    const otherGroup = { id: 'b', label: 'B', enabled: true, availableModels: ['shared', 'current-only'], lastModelSyncStatus: 'ok' as const }
    const source = provider({ models: ['old-only', 'shared'], manualModels: ['explicit'], enabledModels: ['old-only', 'shared', 'explicit'],
      lastModelSyncStatus: 'ok', credentialGroups: [oldGroup, { ...otherGroup, availableModels: ['shared'] }],
      credentialSelection: { strategy: 'balanced', preferredGroupId: 'a' } })
    const current = provider({ models: ['shared', 'current-only'], manualModels: ['local'], lastModelSyncStatus: 'ok',
      credentialGroups: [{ ...oldGroup, availableModels: [], modelCatalogKnown: false, lastModelSyncStatus: 'idle', invalidatedCatalogModels: ['old-only', 'shared'] }, otherGroup],
      credentialSelection: source.credentialSelection })
    const { json } = await runtime([], [], null, [source]).payloadRuntime.exportJson({ selection: { mode: 'selective', categories: [...categories] } })
    const target = runtime([], [], null, [current])
    expect((await target.payloadRuntime.importJson(json)).ok).toBe(true)
    const [plan] = target.importedPlans
    expect(plan.preserveSecureState).toBe(true)
    const [metadata] = plan.providerMetadata
    const restored = { ...metadata, credentialGroups: metadata.credentialGroups?.map(group => ({ ...group, apiKey: `synthetic-current-${group.id}` })) }
    expect(chooseCredentialForModel(restored, 'old-only').source).toEqual({ kind: 'none' })
    expect(chooseCredentialForModel(restored, 'shared').source).toEqual({ kind: 'group', groupId: 'b' })
    expect(chooseCredentialForModel(restored, 'current-only').source).toEqual({ kind: 'group', groupId: 'b' })
    expect(restored.credentialGroups?.[0]).toMatchObject({ availableModels: [], modelCatalogKnown: false, lastModelSyncStatus: 'idle' })
    expect(getProviderSelectableModels(restored).sort()).toEqual(categories.some(category => category === 'models')
      ? ['explicit', 'shared'] : ['current-only', 'local', 'shared'])
  },
)

it.each([{ categories: ['models'] }, { categories: ['providers', 'models'] }] as const)(
  'does not give a primary key the backup catalog when restoring $categories', async ({ categories }) => {
    const source = provider({ models: ['old-only', 'shared'], manualModels: ['explicit'], enabledModels: ['old-only', 'shared', 'explicit'],
      lastModelSyncStatus: 'ok' })
    const current = provider({ models: ['current-only', 'shared'], manualModels: [], lastModelSyncStatus: 'ok' })
    const { json } = await runtime([], [], null, [source]).payloadRuntime.exportJson({ selection: { mode: 'selective', categories } })
    const target = runtime([], [], null, [current])
    expect((await target.payloadRuntime.importJson(json)).ok).toBe(true)
    const [metadata] = target.importedPlans[0].providerMetadata
    expect(metadata.models).toEqual(['current-only', 'shared'])
    expect(getProviderSelectableModels(metadata).sort()).toEqual(['explicit', 'shared'])
    const restored = { ...metadata, apiKey: 'synthetic-current-primary' }
    expect(chooseCredentialForModel(restored, 'old-only').source).toEqual({ kind: 'none' })
    expect(chooseCredentialForModel(restored, 'shared').source).toEqual({ kind: 'primary' })
  },
)

it.each(['removed', 'unchanged', 'retargeted'] as const)('does not reuse a test result for a %s alias after models-only restore', async change => {
  const alias = 'tested-alias', model = 'gpt-4o-mini', replacement = 'gpt-4o'
  const current = provider({ models: [], manualModels: [], credentialGroups: [], invalidatedCatalogModels: [model],
    modelAliases: [{ alias, model }], lastTestStatus: 'ok', lastTestModel: alias })
  const source = provider({ models: [], manualModels: [], modelAliases: change === 'removed' ? []
    : [{ alias, model: change === 'retargeted' ? replacement : model }] })
  const { json } = await runtime([], [], null, [source]).payloadRuntime.exportJson({
    selection: { mode: 'selective', categories: ['models'] },
  })
  const target = runtime([], [], null, [current])
  expect((await target.payloadRuntime.importJson(json)).ok).toBe(true)
  const [restored] = target.importedPlans[0].providerMetadata
  expect(getProviderSelectableModels(restored)).toEqual(change === 'removed' ? [] : [alias])
  expect(restored).toMatchObject({ models: [], manualModels: [], credentialGroups: [], invalidatedCatalogModels: [model],
    lastTestStatus: change === 'unchanged' ? 'ok' : 'idle', lastTestModel: change === 'unchanged' ? alias : undefined })
})

it('keeps a matched connection and its key bindings while adding a new disconnected connection', async () => {
  const source = provider({ name: 'Backup compatible', baseUrl: 'https://backup.invalid/v1', wireProtocol: 'anthropic-compatible',
    enabled: true, models: ['backup-model'], manualModels: [], lastModelSyncStatus: 'ok',
    credentialGroups: [{ id: 'a', label: 'A', enabled: true, source: { kind: 'primary' }, availableModels: ['backup-model'] }] })
  const current = provider({ name: 'Current compatible', baseUrl: 'https://current.invalid/v1', enabled: false,
    credentialGroups: [{ id: 'a', label: 'A', enabled: false, availableModels: [] }],
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'a' } })
  const unrelated = provider({ id: 'unrelated', baseUrl: 'https://other.invalid/v1', models: [], manualModels: ['local'] })
  const { json } = await runtime([], [], null, [source, { ...source, id: 'new-connection' }]).payloadRuntime.exportJson({
    selection: { mode: 'selective', categories: ['providers', 'models'] },
  })
  const target = runtime([], [], null, [current, unrelated])
  const confirmRestore = jest.fn(async (_preview: import('../contracts').PortableDataRestorePreview) => true)
  expect((await target.payloadRuntime.importJson(json, { confirmRestore })).ok).toBe(true)
  const [existing, stillUnrelated, created] = target.importedPlans[0].providerMetadata
  expect(getProviderApiEndpoint(existing)).toBe('https://current.invalid/v1/chat/completions')
  expect(existing).toMatchObject({ name: current.name, enabled: false, credentialSelection: current.credentialSelection,
    credentialGroups: [{ id: 'a', enabled: false, availableModels: [] }] })
  expect(existing.credentialGroups![0].source).toBeUndefined()
  expect(existing.invalidatedCatalogModels).toContain('backup-model')
  expect(stillUnrelated).toMatchObject({ ...unrelated })
  expect(created).toMatchObject({ id: 'new-connection', baseUrl: source.baseUrl, enabled: false, models: [],
    credentialGroups: [{ id: 'a', availableModels: [] }] })
  expect(created.credentialGroups![0].source).toBeUndefined()
  expect(getProviderSelectableModels(created)).toEqual([])
  expect(confirmRestore.mock.calls[0][0].actions).toEqual(expect.arrayContaining([
    { category: 'providers', id: source.id, action: 'skip' },
    { category: 'providers', id: created.id, action: 'create' },
  ]))
})

it.each([false, true])('does not recreate a skipped connection deleted during review (another conflict added: %s)', async added => {
  const incoming = provider()
  const other = provider({ id: 'other' })
  const live = [provider()]
  const target = runtime([], [], null, live)
  const { json } = await runtime([], [], null, [incoming, other]).payloadRuntime.exportJson({
    selection: { mode: 'selective', categories: ['providers'] },
  })
  const confirmRestore = jest.fn(async (_preview: PortableDataRestorePreview) => {
    live.pop()
    if (added) live.push(other)
    return true
  })

  const result = await target.payloadRuntime.importJson(json, { confirmRestore })
  expect(confirmRestore.mock.calls[0][0].actions).toContainEqual({ category: 'providers', id: incoming.id, action: 'skip' })
  expect(result).toMatchObject({ ok: false, reason: 'preview_changed' })
  expect(target.importedPlans).toEqual([])
})

it.each([true, false])('reviews model configuration by connection when restoring connections: %s', async restoreConnections => {
  const incoming = provider({ models: ['older-catalog'], manualModels: ['manual'], enabledModels: [] })
  const unmatched = provider({ id: 'unmatched', models: ['manual'], manualModels: ['manual'] })
  const target = runtime([], [], null, [provider({ manualModels: ['current'] }), provider({ id: 'other', models: ['manual'] })])
  const envelope = createPortableBackupEnvelope({
    app: 'islemind', version: 2, providers: [incoming, unmatched], conversations: [], settings: null, exportedAt: 1,
  }, { mode: 'selective', categories: restoreConnections ? ['models', 'providers'] : ['models'] })
  const confirmRestore = jest.fn(async (_preview: import('../contracts').PortableDataRestorePreview) => true)

  expect((await target.payloadRuntime.importJson(JSON.stringify(envelope), { confirmRestore })).ok).toBe(true)
  const [review] = confirmRestore.mock.calls[0]
  expect(review.counts.models).toBe(2)
  expect(review.actions.filter(({ category }) => category === 'models')).toEqual([
    { category: 'models', id: incoming.id, action: 'replace' },
    { category: 'models', id: unmatched.id, action: restoreConnections ? 'create' : 'skip' },
  ])
  expect(review.conflicts.filter(({ category }) => category === 'models')).toEqual([{ category: 'models', id: incoming.id }])
  const restored = target.importedPlans[0].providerMetadata
  expect(restored.find(({ id }) => id === incoming.id)).toMatchObject({ manualModels: ['manual'], enabledModels: [] })
  expect(restored.some(({ id }) => id === unmatched.id)).toBe(restoreConnections)
})

it.each(['added', 'removed'] as const)('requires a fresh review when a model settings owner is %s', async change => {
  const incoming = provider({ manualModels: ['restored'] })
  const live = change === 'removed' ? [provider({ manualModels: ['current'] })] : []
  const target = runtime([], [], null, live)
  const { json } = await runtime([], [], null, [incoming]).payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['models'] } })

  const result = await target.payloadRuntime.importJson(json, { async confirmRestore() {
    if (change === 'added') live.push(provider({ manualModels: ['new local'] }))
    else live.pop()
    return true
  } })
  expect(result).toMatchObject({ ok: false, reason: 'preview_changed' })
  expect(target.importedPlans).toEqual([])
})

it.each([
  { enabledModels: [] },
  { modelAliases: [{ alias: 'local', model: 'current' }] },
  { modelParameterOverrides: { schema: 'islemind.provider-model-parameters.v1', models: { current: { maxTokens: 200 } } } },
  { modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1', models: { current: { contextWindow: 65536 } } } },
] satisfies Partial<AIProvider>[])('does not overwrite changed model preferences on a reviewed connection: %j', async edits => {
  const live = [provider({ manualModels: ['current'] })]
  const target = runtime([], [], null, live)
  const { json } = await runtime([], [], null, [provider()]).payloadRuntime.exportJson({
    selection: { mode: 'selective', categories: ['providers', 'models'] },
  })

  const result = await target.payloadRuntime.importJson(json, { async confirmRestore() {
    Object.assign(live[0], edits)
    return true
  } })
  expect(result).toMatchObject({ ok: false, reason: 'preview_changed' })
  expect(target.importedPlans).toEqual([])
})

it.each(['models', 'providers'] as const)('merges unreviewed local changes when restoring only %s', async category => {
  const live = [provider({ manualModels: ['current'] }), provider({ id: 'neighbor' })]
  const target = runtime([], [], null, live)
  const { json } = await runtime([], [], null, [provider({ manualModels: ['backup'] })]).payloadRuntime.exportJson({
    selection: { mode: 'selective', categories: [category] },
  })

  const result = await target.payloadRuntime.importJson(json, { async confirmRestore() {
    live[0] = { ...live[0], models: ['catalog'], lastModelSyncStatus: 'ok', lastTestStatus: 'ok' }
    if (category === 'providers') live[0].manualModels = ['local']
    live[1].manualModels = ['other edit']
    return true
  } })
  expect(result.ok).toBe(true)
  expect(target.importedPlans[0].providerMetadata).toMatchObject([
    { id: live[0].id, manualModels: [category === 'models' ? 'backup' : 'local'], models: ['catalog'], lastTestStatus: 'ok' },
    { id: 'neighbor', manualModels: ['other edit'] },
  ])
})

const modelConfigurationChanges: { field: string; value: Partial<AIProvider> }[] = [
  { field: 'manual models', value: { manualModels: ['new-local-model'] } },
  { field: 'enabled models', value: { enabledModels: [] } },
  { field: 'aliases', value: { modelAliases: [{ alias: 'friendly', model: 'new-local-model' }] } },
  { field: 'parameters', value: { modelParameterOverrides: { schema: 'islemind.provider-model-parameters.v1', models: { custom: { maxTokens: 512 } } } } },
  { field: 'deployment overrides', value: { modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1', models: { custom: { contextWindow: 32768 } } } } },
]

it.each(modelConfigurationChanges.flatMap(change => [false, true].map(restoreConnections => ({ ...change, restoreConnections }))))(
  'requires a fresh review when selected $field change (restoring connections: $restoreConnections)', async ({ value, restoreConnections }) => {
    const live = [provider({ manualModels: ['before-review'] })]
    const target = runtime([], [], null, live)
    const { json } = await runtime([], [], null, [provider({ manualModels: ['from-backup'] })]).payloadRuntime.exportJson({
      selection: { mode: 'selective', categories: restoreConnections ? ['providers', 'models'] : ['models'] },
    })

    const result = await target.payloadRuntime.importJson(json, { async confirmRestore() {
      Object.assign(live[0], value)
      return true
    } })

    expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'preview_changed' })
    expect(target.importedPlans).toEqual([])
    expect(live[0]).toMatchObject(value)
  },
)

it('keeps a detached model configuration snapshot during a restore review', async () => {
  const live = [provider({ manualModels: ['before-review'] })]
  const target = runtime([], [], null, live)
  const { json } = await runtime([], [], null, [provider({ manualModels: ['from-backup'] })]).payloadRuntime.exportJson({
    selection: { mode: 'selective', categories: ['models'] },
  })

  const result = await target.payloadRuntime.importJson(json, { async confirmRestore() {
    live[0].manualModels!.push('new-local-model')
    return true
  } })

  expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'preview_changed' })
  expect(target.importedPlans).toEqual([])
  expect(live[0].manualModels).toEqual(['before-review', 'new-local-model'])
})

it('preserves unrelated model edits and current connection metadata during a model restore review', async () => {
  const live = [provider({ manualModels: ['before-review'] }), provider({ id: 'unrelated', manualModels: ['other-before'] })]
  const target = runtime([], [], null, live)
  const { json } = await runtime([], [], null, [provider({ manualModels: ['from-backup'] })]).payloadRuntime.exportJson({
    selection: { mode: 'selective', categories: ['models'] },
  })

  const result = await target.payloadRuntime.importJson(json, { async confirmRestore() {
    live[0] = { ...live[0], name: 'Renamed while reviewing', models: ['fresh-catalog'], lastModelSyncAt: 200 }
    live[1] = { ...live[1], manualModels: ['other-after'] }
    return true
  } })

  expect(result).toMatchObject({ ok: true })
  expect(target.importedPlans[0].providerMetadata).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: live[0].id, name: live[0].name, models: ['fresh-catalog'], manualModels: ['from-backup'] }),
    expect.objectContaining({ id: 'unrelated', manualModels: ['other-after'] }),
  ]))
})

it('preserves model edits made during a providers-only restore review', async () => {
  const live = [provider({ manualModels: ['before-review'] })]
  const target = runtime([], [], null, live)
  const { json } = await runtime([], [], null, [provider()]).payloadRuntime.exportJson({
    selection: { mode: 'selective', categories: ['providers'] },
  })

  const result = await target.payloadRuntime.importJson(json, { async confirmRestore() {
    live[0] = { ...live[0], manualModels: ['new-local-model'] }
    return true
  } })

  expect(result).toMatchObject({ ok: true })
  expect(target.importedPlans[0].providerMetadata[0].manualModels).toEqual(['new-local-model'])
})

it('retains the catalog in a full legacy restore that supplies its own credentials', async () => {
  const source = provider({ models: ['old-only'], manualModels: [], credentialGroups: [
    { id: 'a', label: 'A', apiKey: 'synthetic-backup-credential', enabled: true, availableModels: ['old-only'], lastModelSyncStatus: 'ok' },
  ] })
  const target = runtime()
  expect((await target.payloadRuntime.importJson(payload(source))).ok).toBe(true)
  const plan = target.importedPlans[0]
  expect(plan.preserveSecureState).toBe(false)
  expect(plan.credentialProviders[0].credentialGroups![0].apiKey).toBe('synthetic-backup-credential')
  expect(getProviderSelectableModels(plan.providerMetadata[0])).toEqual(['old-only'])
})

it('keeps device-specific destinations while selectively restoring other settings', async () => {
  const incoming = { theme: 'dark', proxyMode: 'custom-base-url', proxyBaseUrl: 'https://backup-proxy.invalid',
    customSearchEndpoint: 'https://backup-search.invalid', observabilitySinkEndpointUrl: 'https://backup-logs.invalid' } as Settings
  const current = { theme: 'light', proxyMode: 'off', proxyBaseUrl: 'https://current-proxy.invalid',
    customSearchEndpoint: 'https://current-search.invalid' } as Settings
  const source = runtime([], [], incoming)
  const { json } = await source.payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })
  const target = runtime([], [], current)
  expect((await target.payloadRuntime.importJson(json)).ok).toBe(true)
  const [plan] = target.importedPlans
  expect(plan.settings).toMatchObject({ ...current, theme: 'dark' })
  expect(plan.settings?.observabilitySinkEndpointUrl).toBeUndefined()
  const full = runtime([], [], current)
  expect((await full.payloadRuntime.importJson((await source.payloadRuntime.exportJson()).json)).ok).toBe(true)
  expect(full.importedPlans[0].settings).toMatchObject({ ...incoming })
})

it.each([
  { name: 'legacy off', incoming: { webSearchMode: 'off' }, provider: 'off' },
  { name: 'legacy native', incoming: { webSearchMode: 'native' }, provider: 'native' },
  { name: 'legacy disabled', incoming: { webSearchMode: 'native', webSearchEnabled: false }, provider: 'off' },
  // Older envelopes accept a plain settings record. An unsupported mode must not keep search active.
  { name: 'unknown legacy mode', incoming: { webSearchMode: 'future-mode' as Settings['webSearchMode'] }, provider: 'off' },
  { name: 'modern provider with contradictory fallback', incoming: { webSearchMode: 'off', searchProvider: 'google', webSearchEnabled: true }, provider: 'google' },
  { name: 'omitted search preferences', incoming: {}, provider: 'tavily' },
] as const)('selectively restores search settings: $name', async ({ incoming, provider }) => {
  const current: Settings = { theme: 'light', language: 'en', defaultProvider: null, fontSize: 16, hapticsEnabled: true,
    searchProvider: 'tavily', webSearchEnabled: true, webSearchMode: 'tavily', customSearchEndpoint: 'https://local-search.invalid' }
  const backup = createPortableBackupEnvelope({
    app: 'islemind', version: 'searchProvider' in incoming ? 2 : 1, exportedAt: 1, conversations: [], providers: [],
    settings: { theme: 'dark', language: 'en', defaultProvider: null, fontSize: 20, hapticsEnabled: true,
      ...incoming, customSearchEndpoint: 'https://backup-search.invalid' },
  }, { mode: 'selective', categories: ['settings'] }, 1)
  const target = runtime([], [], current)

  await expect(target.payloadRuntime.importJson(JSON.stringify(backup))).resolves.toMatchObject({ ok: true })
  const restored = target.importedPlans[0].settings!
  expect(restored).toMatchObject({ theme: 'dark', fontSize: 20, customSearchEndpoint: current.customSearchEndpoint })
  expect(resolveSearchProvider(restored)).toBe(provider)
})

it.each([undefined, ['providers'], ['models'], ['providers', 'models']] as const)('preserves removed-group catalog history through backup selection %j', async categories => {
  const source = provider({ models: [], manualModels: [], enabledModels: ['removed-model'],
    credentialGroups: [], invalidatedCatalogModels: ['removed-model'] })
  const exported = await runtime([], [], null, [source]).payloadRuntime.exportJson(categories
    ? { selection: { mode: 'selective', categories: [...categories] } } : undefined)
  const current = { ...source, invalidatedCatalogModels: ['current-removed'] }
  const unrelated = { ...source, id: 'other-connection', invalidatedCatalogModels: undefined }
  const target = runtime([], [], null, [current, unrelated])
  expect((await target.payloadRuntime.importJson(exported.json)).ok).toBe(true)
  const restored = target.importedPlans[0].providerMetadata
  expect(restored[0]).toMatchObject({ models: [], credentialGroups: [], invalidatedCatalogModels: categories === undefined
    ? ['removed-model'] : categories[0] === 'models' ? ['current-removed'] : ['current-removed', 'removed-model'] })
  if (categories) expect(restored.find(value => value.id === unrelated.id)?.invalidatedCatalogModels).toBeUndefined()
})

it.each([undefined, ['models'], ['providers']] as const)('does not transfer server feedback through a restore with selection %j', async categories => {
  const source = provider({ baseUrl: 'https://source.invalid/v1', models: ['custom'],
    modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1', models: { custom: { contextWindow: 65536 } } },
    modelDeploymentObservations: { schema: 'islemind.provider-model-observations.v2', models: { custom: [
      { contextWindow: 8192, observedAt: 1 }, { maxOutputTokens: 128, observedAt: 2, credentialGroupId: 'key-b' },
    ] } } })
  const { payloadRuntime } = runtime([], [], null, [source])
  expect(JSON.stringify(await payloadRuntime.exportPayload())).not.toContain('modelDeploymentObservations')
  const exported = await payloadRuntime.exportJson(categories
    ? { selection: { mode: 'selective', categories: [...categories] } } : undefined)
  expect(exported.json).not.toContain('modelDeploymentObservations')
  // Inject older runtime evidence after projection to exercise actual parsing and merging.
  const incoming = JSON.parse(exported.json)
  const incomingPayload = incoming.payload ?? incoming
  incomingPayload.providers[0].modelDeploymentObservations = { schema: 'islemind.provider-model-observations.v1',
    models: { custom: { contextWindow: 1024, observedAt: 3 } } }
  const target = runtime([], [], null, [{ ...source, baseUrl: 'https://target.invalid/v1' }])
  expect((await target.payloadRuntime.importJson(JSON.stringify(incoming))).ok).toBe(true)
  const restored = target.importedPlans[0].providerMetadata[0]
  expect(restored.modelDeploymentObservations).toBeUndefined()
  expect(restored.modelDeploymentOverrides).toEqual(source.modelDeploymentOverrides)
})

it('round-trips full large catalogs, tail metadata, aliases and selections through backup', async () => {
  const models = Array.from({ length: 1200 }, (_, i) => `portable-catalog-${i}`)
  const source = provider({
    models, manualModels: [], lastModelSyncStatus: 'ok', enabledModels: ['tail-alias'],
    modelAliases: [{ alias: 'tail-alias', model: models[1199] }],
    modelConfigs: models.map(id => ({ ...getModelConfig(id, 'openai-compatible'), contextWindow: 196608 })),
    credentialGroups: [
      { id: 'a', label: 'A', enabled: true, availableModels: models, lastModelSyncStatus: 'ok' },
      { id: 'b', label: 'B', enabled: false, availableModels: [models[1199]], lastModelSyncStatus: 'ok' },
    ],
  })
  const exported = await runtime([], [], null, [source]).payloadRuntime.exportPayload()
  expect(exported.providers![0].models).toHaveLength(1200)
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  const restored = target.importedPlans[0].providerMetadata[0]
  expect(restored.models).toHaveLength(1200)
  expect(restored.credentialGroups![0].availableModels).toHaveLength(1200)
  expect(restored.credentialGroups![1]).toMatchObject({ enabled: false, availableModels: [models[1199]] })
  expect(restored.modelConfigs!.find(config => config.id === models[1199])!.contextWindow).toBe(196608)
  expect(restored.enabledModels).toEqual(['tail-alias'])
  expect(restored.modelAliases).toEqual(source.modelAliases)
})

it('restores a conversation bound to a non-primary group member with its independent plan snapshot', async () => {
  const exported = await runtime().payloadRuntime.exportPayload()
  const routingPlan = { schema: 'islemind.model-routing-plan.v1' as const, id: 'group', name: 'Group', mode: 'group' as const,
    primary: { providerId: 'a', model: 'shared' }, crossProvider: 'ask' as const,
    group: { model: 'shared', strategy: 'round-robin' as const, members: [{ providerId: 'a', model: 'shared' }, { providerId: 'b', model: 'alias' }] } }
  exported.conversations = [{ id: 'group-chat', title: 'Group', providerId: 'b', model: 'alias', routingPlan,
    systemPrompt: '', temperature: 0, maxTokens: 1, createdAt: 1, updatedAt: 2, messages: [] }]
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  expect(target.importedPlans[0].conversations[0].routingPlan).toEqual(routingPlan)
  exported.conversations[0].providerId = 'unlisted'
  expect((await runtime().payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(false)
})

it.each([
  { mode: 'full', duplicate: 'conversation' },
  { mode: 'selective', duplicate: 'conversation' },
  { mode: 'legacy', duplicate: 'conversation' },
  { mode: 'selective', duplicate: 'message' },
] as const)('rejects duplicate $duplicate IDs before reviewing a $mode backup file', async ({ mode, duplicate }) => {
  const { dependencies } = runtime()
  const question = { id: 'question', role: 'user' as const, content: 'First question', timestamp: 2, status: 'done' as const }
  const nextQuestion = { ...question, content: 'Second question', timestamp: 3 }
  const first = {
    id: 'duplicate-chat', title: 'First transcript', providerId: null, model: null,
    systemPrompt: '', temperature: 0, maxTokens: 1, createdAt: 1, updatedAt: 3, messages: [question],
  }
  const backup = createPortableBackupEnvelope({
    app: 'islemind', version: mode === 'legacy' ? 1 : 2, exportedAt: 3, providers: [], settings: null,
    conversations: duplicate === 'conversation'
      ? [first, { ...first, title: 'Second transcript', messages: [nextQuestion] }]
      : [{ ...first, messages: [question, nextQuestion] }],
  }, mode === 'selective' ? { mode, categories: ['conversations'] } : { mode: 'full' }, 3)
  const importApplication = jest.fn(dependencies.recovery.importApplication)
  const confirmRestore = jest.fn(async () => true)
  const payload = createPortableDataPayloadRuntime({ ...dependencies, recovery: { importApplication } })
  const application = createPortableDataApplication({
    payload: { ...payload, clearAllData: async () => undefined },
    transfer: {
      selectJsonFile: async () => ({ ok: true, json: JSON.stringify(mode === 'legacy' ? backup.payload : backup) }),
      exportJsonFile: async () => ({ uri: 'unused' }),
    },
  })

  expect(await application.importFromJsonFileDetailed({ confirmRestore })).toEqual({
    ok: false, kind: 'invalid', reason: 'invalid_structure',
  })
  expect(confirmRestore).not.toHaveBeenCalled()
  expect(importApplication).not.toHaveBeenCalled()
})

it.each([{ enabledModels: [] }, { enabledModels: ['chosen-model'] }])('preserves model selections through portable restore: %j', async ({ enabledModels }) => {
  const exported = await runtime().payloadRuntime.exportPayload()
  exported.providers = [provider({ enabledModels })]
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  expect(target.importedPlans[0].providerMetadata[0].enabledModels).toEqual(enabledModels)
  const invalid = { ...exported, providers: [{ ...exported.providers[0], enabledModels: [''] }] }
  const refused = runtime()
  expect((await refused.payloadRuntime.importJson(JSON.stringify(invalid))).ok).toBe(false)
  expect(refused.importedPlans).toHaveLength(0)
})

it('preserves key selection through backup restore and rejects malformed selection before applying', async () => {
  const exported = await runtime().payloadRuntime.exportPayload()
  exported.providers = [provider({ credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'key-b' } })]
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  expect(target.importedPlans[0].providerMetadata[0].credentialSelection).toEqual(exported.providers[0].credentialSelection)
  const invalid = { ...exported, providers: [{ ...exported.providers[0], credentialSelection: { strategy: 'future' } }] }
  const refused = runtime()
  expect((await refused.payloadRuntime.importJson(JSON.stringify(invalid))).ok).toBe(false)
  expect(refused.importedPlans).toHaveLength(0)
})

it('retains exact document attachment snapshots in portable history and rejects live document handles', async () => {
  const exported = await runtime().payloadRuntime.exportPayload()
  const textSnapshot = { schema: 'islemind.document-attachment.v1' as const, documentId: 'doc', revision: 'r1',
    title: 'Original title', text: 'Original saved text', updatedAt: 2 }
  exported.conversations = [{ id: 'snapshot-chat', title: 'Snapshot', providerId: null, model: null,
    systemPrompt: '', temperature: 0, maxTokens: 1, createdAt: 1, updatedAt: 2,
    messages: [{ id: 'user', role: 'user', status: 'done', timestamp: 2, content: 'Question',
      attachments: [{ id: 'attachment', type: 'text', uri: '', mimeType: 'text/plain', size: 19, name: textSnapshot.title, textSnapshot }] }] }]
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  expect(target.importedPlans[0].conversations[0].messages[0].attachments?.[0].textSnapshot).toEqual(textSnapshot)
  Object.assign(exported.conversations[0].messages[0].attachments![0].textSnapshot!, { unrelatedMetadata: 'not part of captured text' })
  const normalized = runtime()
  expect((await normalized.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  expect(normalized.importedPlans[0].conversations[0].messages[0].attachments?.[0].textSnapshot).not.toHaveProperty('unrelatedMetadata')
  exported.conversations[0].messages[0].attachments![0].savedDocumentId = 'doc'
  expect((await runtime().payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(false)
})

it('preserves all answer versions and rejects invalid selection/attempt references on import', async () => {
  const exported = await runtime().payloadRuntime.exportPayload()
  const messages = ['first', 'second', 'stopped'].map((id, index) => ({ id, role: 'assistant' as const, content: id,
    timestamp: index + 1, status: index === 2 ? 'cancelled' as const : 'done' as const,
    ...(index ? { answerVersionOf: 'first' } : {}),
    usageExecution: { schema: 'islemind.message-usage-reference.v1' as const, responseExecutionId: `run-${id}`, requestIds: [`req-${id}`] } }))
  exported.conversations = [{ id: 'versions', title: 'Versions', providerId: null, model: null, systemPrompt: '',
    temperature: 0, maxTokens: 10, createdAt: 1, updatedAt: 4, messages, answerVersionSelections: { first: 'first' } }]
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  const imported = target.importedPlans[0].conversations[0]
  expect(imported.answerVersionSelections).toEqual({ first: 'first' })
  expect(imported.messages.map(message => [message.id, message.answerVersionOf, message.usageExecution])).toEqual(messages.map(message => [message.id, message.answerVersionOf, message.usageExecution]))
  exported.conversations[0].answerVersionSelections = { first: 'stopped' }
  expect((await runtime().payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(false)
  exported.conversations[0].answerVersionSelections = { first: 'second' }
  exported.conversations[0].messages[1].answerVersionOf = 'foreign'
  expect((await runtime().payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(false)
})

it('preserves the accounting owner of an unmeasured cancelled turn through portable restore', async () => {
  const exported = await runtime().payloadRuntime.exportPayload()
  exported.conversations = [{ id: 'stopped', title: 'Stopped', providerId: 'p', model: 'm', systemPrompt: '',
    temperature: 0, maxTokens: 10, createdAt: 1, updatedAt: 4, messages: [{ id: 'answer', role: 'assistant',
      content: '', status: 'cancelled', timestamp: 1, durationMs: 3, usageAccounting: 'provider-attempts' }] }]
  const target = runtime()
  expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
  const restored = target.importedPlans[0].conversations[0].messages[0]
  expect(restored.usageAccounting).toBe('provider-attempts')
  expect(restored.durationMs).toBe(3)
  expect(restored.usage).toBeUndefined()
  expect(restored.usageExecution).toBeUndefined()
})

it('round-trips scene templates, provenance and explicit scopes through a complete portable import', async () => {
  const scene = { schema: 'islemind.scene-plan.v1' as const, id: 'scene', name: 'Research', revision: 2,
    configuration: { enabledTools: [], knowledgeSources: [], contextPolicy: null, toolDeclarationMode: 'auto' as const } }
  const source = runtime([], [], { scenePlans: [scene], theme: 'light', language: 'en', defaultProvider: null, fontSize: 14, hapticsEnabled: false })
  const exported = await source.payloadRuntime.exportPayload()
  exported.conversations = [{ id: 'conversation', title: 'History', providerId: 'p', model: 'm',
    systemPrompt: '', temperature: 0.6, maxTokens: 10, createdAt: 1, updatedAt: 2, messages: [],
    enabledTools: [], knowledgeSources: [], toolDeclarationModeOverride: 'auto',
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', tools: 'none', knowledge: 'none' },
    scenePlanSource: { schema: 'islemind.conversation-scene-plan.v1', id: scene.id, name: scene.name, revision: 2, appliedAt: 2 } }]
  const target = runtime()
  const result = await target.payloadRuntime.importJson(JSON.stringify(exported))
  expect(result.ok).toBe(true)
  expect(target.importedPlans[0].settings?.scenePlans).toEqual([scene])
  expect(target.importedPlans[0].conversations[0]).toMatchObject({ toolDeclarationModeOverride: 'auto',
    resourceScopeOverride: { tools: 'none', knowledge: 'none' }, scenePlanSource: { id: 'scene', revision: 2 } })
  const invalid = { ...exported, conversations: [{ ...exported.conversations[0], resourceScopeOverride: { schema: 'future', tools: 'all' } }] }
  expect((await runtime().payloadRuntime.importJson(JSON.stringify(invalid))).ok).toBe(false)
})

function keyValueWorkspaceFixture(now: () => number) {
  let stored: string | null = null
  const storage = {
    get: jest.fn(async () => stored),
    async set(_key: string, value: string) { stored = value },
    async remove() { stored = null },
  }
  const repository = createKeyValueTavernWorkspaceRepository({ storage, codec: tavernSnapshotCodec, now })
  const workspaces = createTavernWorkspaceApplication({
    persistence: createTavernWorkspacePersistence({
      repository, createEmptySnapshot: createEmptyTavernSnapshot, cloneSnapshot: cloneCanonicalTavernSnapshot, now,
    }),
    now,
  })
  return { repository, workspaces, storage }
}

it.each([undefined, false, true])('exports workspaces from one repository snapshot (include pending: %s)', async pendingOption => {
  const { dependencies } = runtime()
  const { now } = dependencies
  const empty = createEmptyTavernSnapshot(now())
  const privateNote = 'Private relationship note outside the backup'
  const pendingGoal = 'Proposed scene change awaiting review'
  const review = upsertTavernPendingWriteback(upsertTavernRelationshipMemory(empty, {
    id: 'private-memory', characterId: 'character', content: privateNote, userVisible: false,
  }, now()), {
    id: 'pending-writeback',
    sceneChangeProposal: { sceneId: 'scene', narrativeGoal: pendingGoal, reason: 'Requires review', requiresUserConfirmation: true },
  }, now())
  const { repository, workspaces, storage } = keyValueWorkspaceFixture(now)
  expect(await repository.replaceAll({
    expectedRepositoryRevision: 0,
    scopes: [
      { scopeId: 'linked-empty', snapshot: empty },
      { scopeId: 'foreign-empty', snapshot: empty },
      { scopeId: 'review', snapshot: review },
    ],
    activeScopeLinks: { 'known-chat': 'linked-empty', 'unknown-chat': 'foreign-empty' },
  })).toMatchObject({ ok: true })
  storage.get.mockClear()

  const payloadRuntime = createPortableDataPayloadRuntime({
    ...dependencies,
    conversations: {
      ...dependencies.conversations,
      loadReplacementSnapshot: async () => [{ id: 'known-chat', title: 'Local chat', providerId: null, model: null, messages: [],
        systemPrompt: '', temperature: 0, maxTokens: 10, createdAt: now(), updatedAt: now() }],
    },
    workspaces: { ...dependencies.workspaces, exportWorkspaceState: workspaces.exportTavernWorkspaceState },
  })
  const exportJsonFile = jest.fn(async (_json: string) => ({ uri: 'memory-backup' }))
  const application = createPortableDataApplication({
    payload: { ...payloadRuntime, clearAllData: async () => undefined },
    transfer: { exportJsonFile, selectJsonFile: async () => ({ ok: false, reason: 'selection_cancelled' }) },
  })

  const selection = { mode: 'selective', categories: ['workspaces'] } as const
  const includePending = pendingOption ?? false
  const tavern = pendingOption === undefined ? undefined : { includeHiddenMemory: false, includePendingWritebacks: includePending }
  const exporting = application.exportToJsonFileDetailed({ selection, tavern })
  if (tavern) {
    tavern.includeHiddenMemory = true
    tavern.includePendingWritebacks = !includePending
  }
  const result = await exporting

  expect(storage.get).toHaveBeenCalledTimes(1)
  expect(exportJsonFile).toHaveBeenCalledTimes(1)
  const [json] = exportJsonFile.mock.calls[0]
  const backup = JSON.parse(json)
  expect(backup).toMatchObject({ schema: 'islemind.portable-backup.v2', selection, payload: { conversations: [] } })
  expect(backup.payload.tavernActiveScopes).toEqual({ 'known-chat': 'linked-empty' })
  expect(Object.keys(backup.payload.tavernSnapshots)).toEqual(['linked-empty', 'review'])
  expect(backup.payload.tavernSnapshots['linked-empty']).toEqual(empty)
  expect(backup.payload.tavernSnapshots.review.relationshipMemories).toEqual([])
  expect(json).not.toContain(privateNote)
  expect(backup.payload.tavernSnapshots.review.pendingWritebacks).toEqual(includePending
    ? [expect.objectContaining({ id: 'pending-writeback', sceneChangeProposal: expect.objectContaining({ narrativeGoal: pendingGoal }) })]
    : [])
  expect(result.tavernSnapshotAudits).toEqual(backup.payload.tavernSnapshotAudits)
  expect(backup.payload.tavernSnapshotAudits.review).toMatchObject({
    hiddenRelationshipMemoryOmitted: 1,
    includePendingWritebacks: includePending,
    pendingWritebackOmitted: includePending ? 0 : 1,
    pendingSceneChangeOmitted: includePending ? 0 : 1,
  })
})

it.each(['confirmed selective', 'unconfirmed selective', 'confirmed full'] as const)(
  'uses only the existing workspace reads during %s restore', async variant => {
    const { dependencies, importedPlans } = runtime()
    const { now } = dependencies
    const { workspaces, storage } = keyValueWorkspaceFixture(now)
    const scopeId = 'unlinked-empty'
    const empty = createEmptyTavernSnapshot(now())
    await workspaces.saveTavernSnapshot(empty, scopeId)
    storage.get.mockClear()
    const payloadRuntime = createPortableDataPayloadRuntime({
      ...dependencies,
      workspaces: {
        listScopeIds: workspaces.listTavernScopeIds,
        exportWorkspaceState: workspaces.exportTavernWorkspaceState,
        loadRestoreSource: workspaces.loadTavernRestoreSource,
      },
    })
    const full = variant === 'confirmed full'
    const backup = createPortableBackupEnvelope({
      app: 'islemind', version: 2, exportedAt: now(), settings: null, conversations: [], providers: [],
      tavernSnapshots: { [scopeId]: empty },
    }, full ? { mode: 'full' } : { mode: 'selective', categories: ['workspaces'] }, now())

    let readsBeforePlan = 0
    const result = await payloadRuntime.importJson(JSON.stringify(backup), variant === 'unconfirmed selective' ? {} : {
      confirmRestore: async preview => {
        expect(preview.actions).toContainEqual({ category: 'workspaces', id: scopeId, action: 'replace' })
        expect(storage.get).toHaveBeenCalledTimes(1)
        await workspaces.saveTavernSnapshot(upsertTavernPendingWriteback(empty, {
          id: 'newer', summaryDraft: { id: 'newer-draft', summary: 'New content', unresolvedThreads: [], promises: [], importantChanges: [] },
        }, now()), scopeId)
        readsBeforePlan = storage.get.mock.calls.length
        return true
      },
    })

    expect(storage.get).toHaveBeenCalledTimes(readsBeforePlan + (full ? 0 : 1))
    if (variant === 'confirmed selective') {
      expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'preview_changed' })
      expect(importedPlans).toHaveLength(0)
    } else {
      expect(result).toMatchObject({ ok: true })
      expect(importedPlans[0].tavernEntries).toEqual([{ scopeId, snapshot: empty }])
    }
  },
)

it.each([false, true])('uses the stored workspace ID when reviewing an old backup alias (edited: %s)', async edited => {
  const { dependencies } = runtime()
  const { now } = dependencies
  const { workspaces } = keyValueWorkspaceFixture(now)
  const scopeId = 'archive-room'
  const oldScopeId = 'archive room'
  const conversationId = 'known-chat'
  const newScopeId = 'new-room'
  const empty = createEmptyTavernSnapshot(now())
  const incoming = upsertTavernCharacter(empty, { id: 'incoming-character', name: 'From backup' }, now())
  const updated = upsertTavernPendingWriteback(empty, {
    id: 'newer', summaryDraft: { id: 'newer-draft', summary: 'New local content', unresolvedThreads: [], promises: [], importantChanges: [] },
  }, now())
  await workspaces.saveTavernSnapshot(empty, scopeId)
  const applyWorkspace = jest.fn(workspaces.importTavernWorkspaceState)
  const payloadRuntime = createPortableDataPayloadRuntime({
    ...dependencies,
    conversations: {
      ...dependencies.conversations,
      loadReplacementSnapshot: async () => [{ id: conversationId, title: 'Local chat', providerId: null, model: null, messages: [],
        systemPrompt: '', temperature: 0, maxTokens: 10, createdAt: now(), updatedAt: now() }],
    },
    workspaces: {
      listScopeIds: workspaces.listTavernScopeIds,
      exportWorkspaceState: workspaces.exportTavernWorkspaceState,
      loadRestoreSource: workspaces.loadTavernRestoreSource,
    },
    recovery: {
      async importApplication({ buildPlan }) {
        const plan = await buildPlan()
        if (!plan) return { status: 'rolled_back', cancellationObserved: false, reason: 'preview_changed' }
        await applyWorkspace(plan.tavernEntries, plan.tavernActiveScopeLinks, { conversationIds: plan.conversationIds })
        return { status: 'committed', cancellationObserved: false }
      },
    },
  })
  const backup = createPortableBackupEnvelope({
    app: 'islemind', version: 1, exportedAt: now(), settings: null, conversations: [], providers: [],
    tavernActiveScopes: { [conversationId]: oldScopeId },
  }, { mode: 'selective', categories: ['workspaces'] }, now())
  const json = JSON.stringify({
    ...backup, payload: { ...backup.payload, tavernSnapshots: { [oldScopeId]: incoming, [newScopeId]: {} } },
  })
  const confirmRestore = jest.fn(async (_preview: PortableDataRestorePreview) => {
    if (edited) await workspaces.saveTavernSnapshot(updated, scopeId)
    return true
  })

  const result = await payloadRuntime.importJson(json, { confirmRestore })

  expect({
    result,
    preview: confirmRestore.mock.calls[0]?.[0],
    writes: applyWorkspace.mock.calls.length,
    scopeIds: await workspaces.listTavernScopeIds(),
    workspace: await workspaces.loadTavernSnapshot(scopeId),
    link: await workspaces.resolveTavernActiveScopeId(conversationId),
  }).toEqual({
    result: edited ? { ok: false, kind: 'invalid', reason: 'preview_changed' } : { ok: true, kind: 'islemind', conversations: 0 },
    preview: expect.objectContaining({
      counts: expect.objectContaining({ workspaces: 2 }),
      actions: [
        { category: 'workspaces', id: scopeId, action: 'replace' },
        { category: 'workspaces', id: newScopeId, action: 'create' },
      ],
      conflicts: [{ category: 'workspaces', id: scopeId }],
    }),
    writes: edited ? 0 : 1,
    scopeIds: edited ? [scopeId] : [scopeId, newScopeId],
    workspace: edited ? updated : incoming,
    link: edited ? conversationId : scopeId,
  })
  if (!edited) expect(await workspaces.loadTavernSnapshot(newScopeId)).toEqual(empty)
})

it.each([
  { description: 'duplicate effective IDs', mode: 'selective', snapshots: { 'archive room': {}, 'archive-room': {} } },
  { description: 'an empty ID', mode: 'selective', snapshots: { '': {} } },
  { description: 'an unusable ID in a full backup', mode: 'full', snapshots: { '!!!': {} } },
  { description: 'a null workspace collection in an old backup', mode: 'legacy', snapshots: null },
  { description: 'an array workspace collection in an old backup', mode: 'legacy', snapshots: [] },
  { description: 'a null workspace snapshot', mode: 'legacy', snapshots: { default: null } },
  { description: 'an array workspace snapshot', mode: 'selective', snapshots: { default: [] } },
  { description: 'a primitive workspace snapshot', mode: 'full', snapshots: { default: 'invalid' } },
] as const)('rejects $description before workspace review or recovery', async ({ mode, snapshots }) => {
  const { dependencies } = runtime()
  const { now } = dependencies
  const { workspaces, storage } = keyValueWorkspaceFixture(now)
  const importApplication = jest.fn(dependencies.recovery.importApplication)
  const confirmRestore = jest.fn(async () => true)
  const payloadRuntime = createPortableDataPayloadRuntime({
    ...dependencies,
    recovery: { importApplication },
    workspaces: {
      listScopeIds: workspaces.listTavernScopeIds,
      exportWorkspaceState: workspaces.exportTavernWorkspaceState,
      loadRestoreSource: workspaces.loadTavernRestoreSource,
    },
  })
  const backup = createPortableBackupEnvelope({
    app: 'islemind', version: mode === 'legacy' ? 1 : 2, exportedAt: now(), settings: null, conversations: [], providers: [],
  }, { mode: mode === 'legacy' ? 'full' : mode, categories: ['workspaces'] }, now())
  const payload = { ...backup.payload, tavernSnapshots: snapshots }
  const json = JSON.stringify(mode === 'legacy' ? payload : { ...backup, payload })

  expect(await payloadRuntime.importJson(json, { confirmRestore })).toEqual({
    ok: false, kind: 'invalid', reason: 'invalid_structure',
  })
  expect(storage.get).not.toHaveBeenCalled()
  expect(confirmRestore).not.toHaveBeenCalled()
  expect(importApplication).not.toHaveBeenCalled()
})

it.each(['selective', 'full', 'no preview', 'concurrent creation', 'replace at limit'] as const)(
  'checks the effective workspace count before restoring: %s', async variant => {
    const { dependencies, importedPlans } = runtime()
    const { now } = dependencies
    const { repository, workspaces } = keyValueWorkspaceFixture(now)
    const snapshot = createEmptyTavernSnapshot(now())
    const scopes = Array.from({ length: MAX_TAVERN_WORKSPACE_SCOPES }, (_, index) => ({ scopeId: `room-${index}`, snapshot }))
    const concurrent = variant === 'concurrent creation'
    const full = variant === 'full'
    const replace = variant === 'replace at limit'
    expect(await repository.replaceAll({ expectedRepositoryRevision: 0, activeScopeLinks: {},
      scopes: concurrent ? scopes.slice(1) : scopes })).toMatchObject({ ok: true })
    const importApplication = jest.fn(dependencies.recovery.importApplication)
    const confirmRestore = jest.fn(async () => {
      if (concurrent) await workspaces.saveTavernSnapshot(snapshot, 'room-0')
      return true
    })
    const payloadRuntime = createPortableDataPayloadRuntime({ ...dependencies, recovery: { importApplication },
      workspaces: { ...dependencies.workspaces, loadRestoreSource: workspaces.loadTavernRestoreSource,
        listScopeIds: workspaces.listTavernScopeIds } })
    const backup = createPortableBackupEnvelope({
      app: 'islemind', version: 2, exportedAt: now(), settings: null, conversations: [], providers: [],
      tavernSnapshots: { ...(full ? Object.fromEntries(scopes.map(scope => [scope.scopeId, snapshot])) : {}),
        [replace ? 'room 0' : 'new-room']: snapshot },
    }, full ? { mode: 'full' } : { mode: 'selective', categories: ['workspaces'] }, now())

    const result = await payloadRuntime.importJson(JSON.stringify(backup), variant === 'no preview' ? {} : { confirmRestore })
    expect(result).toMatchObject(replace ? { ok: true } : { ok: false, kind: 'invalid', reason: 'workspace_limit_exceeded' })
    expect(confirmRestore).toHaveBeenCalledTimes(concurrent || replace ? 1 : 0)
    expect(importApplication).toHaveBeenCalledTimes(concurrent || replace || variant === 'no preview' ? 1 : 0)
    expect(importedPlans).toHaveLength(replace ? 1 : 0)
    if (replace) expect(importedPlans[0].tavernEntries).toHaveLength(MAX_TAVERN_WORKSPACE_SCOPES)
  },
)

it.each(['new owner', 'existing owner', 'unknown owner', 'missing target', 'no preview', 'full', 'new chat in backup'] as const)(
  'counts only valid workspace links after merging by conversation: %s', async variant => {
    const { dependencies, importedPlans } = runtime()
    const { now } = dependencies
    const { repository, workspaces, storage } = keyValueWorkspaceFixture(now)
    const snapshot = createEmptyTavernSnapshot(now())
    const chats = Array.from({ length: MAX_TAVERN_WORKSPACE_LINKS + 1 }, (_, index) => ({
      id: `chat-${index}`, title: 'Local chat', providerId: null, model: null, messages: [],
      systemPrompt: '', temperature: 0, maxTokens: 10, createdAt: now(), updatedAt: now(),
    }))
    const activeScopeLinks = Object.fromEntries(chats.slice(1).map(({ id }) => [id, 'prior']))
    expect(await repository.replaceAll({ expectedRepositoryRevision: 0, activeScopeLinks,
      scopes: [{ scopeId: 'prior', snapshot }, { scopeId: 'target', snapshot }] })).toMatchObject({ ok: true })
    storage.get.mockClear()
    const importApplication = jest.fn(dependencies.recovery.importApplication)
    const confirmRestore = jest.fn(async () => true)
    const newChat = variant === 'new chat in backup'
    const loadReplacementSnapshot = jest.fn(async () => newChat ? chats.slice(1) : chats)
    const payloadRuntime = createPortableDataPayloadRuntime({ ...dependencies, recovery: { importApplication },
      conversations: { ...dependencies.conversations, loadReplacementSnapshot },
      workspaces: { ...dependencies.workspaces, loadRestoreSource: workspaces.loadTavernRestoreSource,
        listScopeIds: workspaces.listTavernScopeIds } })
    const full = variant === 'full'
    const owner = variant === 'existing owner' ? 'chat 1' : variant === 'unknown owner' ? 'unknown' : 'chat-0'
    const backup = createPortableBackupEnvelope({
      app: 'islemind', version: 2, exportedAt: now(), settings: null, conversations: full ? chats : newChat ? [chats[0]] : [], providers: [],
      tavernSnapshots: full ? { prior: snapshot, target: snapshot } : undefined,
      tavernActiveScopes: { ...(full ? activeScopeLinks : {}), [owner]: variant === 'missing target' ? 'missing' : 'target' },
    }, full ? { mode: 'full' } : { mode: 'selective', categories: newChat ? ['workspaces', 'conversations'] : ['workspaces'] }, now())
    const noPreview = variant === 'no preview'
    const overLimit = variant === 'new owner' || full || noPreview || newChat
    const result = await payloadRuntime.importJson(JSON.stringify(backup), noPreview ? {} : { confirmRestore })

    expect(result).toMatchObject(overLimit ? { ok: false, kind: 'invalid', reason: 'workspace_link_limit_exceeded' } : { ok: true })
    expect(confirmRestore).toHaveBeenCalledTimes(overLimit ? 0 : 1)
    expect(importApplication).toHaveBeenCalledTimes(overLimit && !noPreview ? 0 : 1)
    expect(loadReplacementSnapshot).toHaveBeenCalledTimes(full ? 0 : variant === 'unknown owner' ? 2 : 1)
    expect(importedPlans).toHaveLength(overLimit ? 0 : 1)
    if (!overLimit) {
      expect(Object.keys(importedPlans[0].tavernActiveScopeLinks)).toHaveLength(MAX_TAVERN_WORKSPACE_LINKS)
      expect(importedPlans[0].tavernActiveScopeLinks['chat-1']).toBe(variant === 'existing owner' ? 'target' : 'prior')
      expect(storage.get).toHaveBeenCalledTimes(2)
    }
  },
)

it('ignores unused workspace keys when the backup selects only providers', async () => {
  const { payloadRuntime, importedPlans, dependencies } = runtime()
  const { now } = dependencies
  const backup = createPortableBackupEnvelope({
    app: 'islemind', version: 2, exportedAt: now(), settings: null, conversations: [], providers: [provider()],
  }, { mode: 'selective', categories: ['providers'] }, now())
  const empty = createEmptyTavernSnapshot(now())
  backup.payload.tavernSnapshots = { 'archive room': empty, 'archive-room': empty, '!!!': empty }
  backup.payload.tavernActiveScopes = { conversation: 'archive-room' }
  const confirmRestore = jest.fn(async (_preview: PortableDataRestorePreview) => true)

  expect(await payloadRuntime.importJson(JSON.stringify(backup), { confirmRestore })).toMatchObject({ ok: true })
  expect(confirmRestore.mock.calls[0]?.[0]).toMatchObject({ counts: { workspaces: 0 } })
  expect(confirmRestore.mock.calls[0]?.[0].hasWorkspaceLinkCandidates).toBeUndefined()
  expect(importedPlans[0].tavernEntries).toEqual([])
})

const priorRoom = 'local-room'
const recentRoom = 'recent-room'
const backupRoom = 'backup-room'
const emptyLocalRoom = 'empty-local-room'
const primaryChat = 'primary-chat'
const otherChat = 'other-chat'

it.each<{
  description: string
  primaryBefore?: 'implicit'
  linkOwner?: string
  linkTarget?: string | null
  linksOnly?: boolean
  full?: boolean
  switchLink?: { owner: string; target: string | null; afterMerge?: boolean }
  expected: string
  expectedOther?: string
  linkHint?: boolean
  stale?: boolean
}>([
  { description: 'protects a newer link for the same chat', linkOwner: 'primary chat',
    switchLink: { owner: primaryChat, target: recentRoom }, expected: recentRoom, stale: true },
  { description: 'protects a new link from an implicit setting', primaryBefore: 'implicit', linksOnly: true,
    switchLink: { owner: primaryChat, target: recentRoom }, expected: recentRoom, stale: true },
  { description: 'protects a return to the implicit setting', switchLink: { owner: primaryChat, target: null },
    expected: primaryChat, stale: true },
  { description: 'keeps an unrelated chat switch', switchLink: { owner: otherChat, target: recentRoom },
    expected: backupRoom, expectedOther: recentRoom },
  { description: 'accepts a switch that already matches the backup', switchLink: { owner: primaryChat, target: backupRoom }, expected: backupRoom },
  { description: 'keeps a chat switch omitted by the backup', linkTarget: null,
    switchLink: { owner: primaryChat, target: recentRoom }, expected: recentRoom },
  { description: 'uses the existing repository fence after planning', switchLink: { owner: primaryChat, target: recentRoom, afterMerge: true },
    expected: recentRoom, stale: true },
  { description: 'restores a link for a local chat with no explicit setting', primaryBefore: 'implicit', linksOnly: true, expected: backupRoom, linkHint: true },
  { description: 'links a chat to an existing unlinked empty workspace', linkTarget: emptyLocalRoom, linksOnly: true, expected: emptyLocalRoom },
  { description: 'ignores a link for an unknown chat', linkOwner: 'unknown-chat', expected: priorRoom, linkHint: true },
  { description: 'ignores a link to a missing workspace', linkTarget: 'missing-room', expected: priorRoom },
  { description: 'ignores a self link', linkOwner: 'primary chat', linkTarget: primaryChat, expected: priorRoom, linkHint: false },
  { description: 'ignores an invalid workspace ID', linkTarget: '!!!', expected: priorRoom, linkHint: false },
  { description: 'still replaces associations on full restore', full: true, expected: backupRoom, expectedOther: otherChat, linkHint: true },
  { description: 'does not admit a local-only target on full restore', full: true, linkTarget: recentRoom,
    expected: primaryChat, expectedOther: otherChat, linkHint: false },
])('workspace association restore: $description', async scenario => {
  const { dependencies } = runtime()
  const { now } = dependencies
  const { repository, workspaces } = keyValueWorkspaceFixture(now)
  const newRoom = 'new-room'
  const snapshot = upsertTavernCharacter(createEmptyTavernSnapshot(now()), { id: 'character', name: 'A character' }, now())
  for (const room of [priorRoom, recentRoom, backupRoom]) await workspaces.saveTavernSnapshot(snapshot, room)
  await workspaces.saveTavernSnapshot(createEmptyTavernSnapshot(now()), emptyLocalRoom)
  if (!scenario.primaryBefore) await workspaces.setTavernActiveScopeId(primaryChat, priorRoom)
  await workspaces.setTavernActiveScopeId(otherChat, priorRoom)
  const localChats = [primaryChat, otherChat].map(id => ({ id, title: id, providerId: null, model: null, messages: [],
    systemPrompt: '', temperature: 0, maxTokens: 10, createdAt: now(), updatedAt: now() }))
  const backups = new Map<string, string>()
  const workspaceImport = createTavernPortableWorkspaceImportRuntime({
    repository, now, digest: { digest: value => `sha256:${createHash('sha256').update(value).digest('hex')}` },
    backups: { read: async id => backups.get(id), async create(id, value) {
      if (backups.has(id)) return 'exists'
      backups.set(id, value)
      return 'created'
    } },
  })
  const apply = jest.fn(workspaceImport.importWorkspace)
  const switchLink = async () => {
    const changed = scenario.switchLink
    if (changed) await workspaces.setTavernActiveScopeId(changed.owner, changed.target)
  }
  const payloadRuntime = createPortableDataPayloadRuntime({
    ...dependencies,
    conversations: { ...dependencies.conversations, loadReplacementSnapshot: async () => localChats },
    workspaces: { listScopeIds: workspaces.listTavernScopeIds, exportWorkspaceState: workspaces.exportTavernWorkspaceState,
      loadRestoreSource: workspaces.loadTavernRestoreSource },
    recovery: { async importApplication({ buildPlan }) {
      const plan = await buildPlan()
      if (!plan) return { status: 'rolled_back', cancellationObserved: false, reason: 'preview_changed' }
      if (scenario.switchLink?.afterMerge) await switchLink()
      const outcome = await apply({ backupId: 'workspace-link-review', entries: plan.tavernEntries,
        activeScopeLinks: plan.tavernActiveScopeLinks, activeScopeOptions: { conversationIds: plan.conversationIds },
        expectedSourceRevision: plan.tavernMergeBaseRevision })
      if (!outcome.ok && outcome.error.code !== 'source_revision_changed') throw new Error(outcome.error.message)
      return outcome.ok ? { status: 'committed', cancellationObserved: false }
        : { status: 'rolled_back', cancellationObserved: false, reason: 'preview_changed' }
    } },
  })
  const backup = createPortableBackupEnvelope({
    app: 'islemind', version: 2, exportedAt: now(), settings: null, providers: [], conversations: scenario.full ? localChats : [],
    tavernSnapshots: scenario.linksOnly ? undefined : scenario.full ? { [newRoom]: snapshot, [backupRoom]: snapshot } : { [newRoom]: snapshot },
    tavernActiveScopes: scenario.linkTarget === null ? undefined : { [scenario.linkOwner ?? primaryChat]: scenario.linkTarget ?? backupRoom },
  }, scenario.full ? { mode: 'full' } : { mode: 'selective', categories: ['workspaces'] }, now())

  const confirmRestore = jest.fn(async (_preview: PortableDataRestorePreview) => {
    if (!scenario.switchLink?.afterMerge) await switchLink()
    return true
  })
  const result = await payloadRuntime.importJson(JSON.stringify(backup), { confirmRestore })
  const rooms = await workspaces.listTavernScopeIds()

  expect({
    status: result.ok ? 'committed' : result.reason,
    links: await workspaces.exportTavernActiveScopeLinks(),
    primary: await workspaces.resolveTavernActiveScopeId(primaryChat),
    other: await workspaces.resolveTavernActiveScopeId(otherChat),
    addedRoom: rooms.includes(newRoom),
    keptEmptyRoom: rooms.includes(emptyLocalRoom),
    applyCalls: apply.mock.calls.length,
    backups: backups.size,
  }).toEqual({
    status: scenario.stale ? 'preview_changed' : 'committed',
    links: {
      ...(scenario.expected === primaryChat ? {} : { [primaryChat]: scenario.expected }),
      ...(scenario.full ? {} : { [otherChat]: scenario.expectedOther ?? priorRoom }),
    },
    primary: scenario.expected,
    other: scenario.expectedOther ?? priorRoom,
    addedRoom: !scenario.stale && !scenario.linksOnly,
    keptEmptyRoom: !scenario.full,
    applyCalls: scenario.stale && !scenario.switchLink?.afterMerge ? 0 : 1,
    backups: scenario.stale ? 0 : 1,
  })
  const preview = confirmRestore.mock.calls[0]?.[0]
  if (scenario.linksOnly) expect(preview.counts.workspaces).toBe(0)
  if (scenario.linkHint !== undefined) expect(preview.hasWorkspaceLinkCandidates).toBe(scenario.linkHint ? true : undefined)
})

const emptyUsageSnapshot = {
  schema: 'islemind.usage-portable-snapshot.v1',
  records: [],
  dailyRollups: [],
  pricingEntries: [],
} as const
const populatedUsageSnapshot = {
  ...emptyUsageSnapshot,
  pricingEntries: [{
    id: 'manual-price-1',
    providerId: 'portable-custom-provider',
    modelPattern: 'current-model',
    displayName: 'Portable price',
    version: '2026-08-30',
    effectiveFrom: 1,
    source: 'manual',
    rates: {
      inputNanodollarsPerMillionTokens: 1,
      outputNanodollarsPerMillionTokens: 2,
      reasoningBilling: 'included-in-output',
    },
  }],
} as const

function usageRepository(
  snapshot = emptyUsageSnapshot,
): UsagePortableSnapshotRepository {
  return {
    load: async () => snapshot,
    replace: async () => undefined,
  }
}

function provider(overrides: Partial<AIProvider> = {}): AIProvider {
  return {
    id: 'portable-custom-provider',
    type: 'openai-compatible',
    presetId: 'custom-endpoint',
    detectedPresetId: 'custom-endpoint',
    wireProtocol: 'openai-compatible',
    name: 'Portable custom provider',
    apiKey: '',
    models: [],
    enabled: true,
    ...overrides,
  }
}

function payload(providerMetadata: unknown): string {
  return JSON.stringify({
    app: 'islemind',
    version: 1,
    conversations: [],
    settings: null,
    providers: [providerMetadata],
    exportedAt: 1,
  })
}

function recordImportedPlan(importedPlans: PortableDataApplicationImportPlan[]): PortableDataPayloadRuntimeDependencies['recovery'] {
  return {
    async importApplication({ buildPlan }) {
      const plan = await buildPlan()
      if (!plan) return { status: 'rolled_back', cancellationObserved: false, reason: 'preview_changed' }
      importedPlans.push(plan)
      return { status: 'committed', cancellationObserved: false }
    },
  }
}

function runtime(documents: SavedDocument[] = [], agents: import('@/modules/assistant-runtime/agentDefinition').AgentDefinition[] = [], settings: Settings | null = null, providers: AIProvider[] = []) {
  const importedPlans: PortableDataApplicationImportPlan[] = []
  const dependencies: PortableDataPayloadRuntimeDependencies = {
    records: {
      loadSettings: async () => settings,
      loadProviders: async () => providers,
      loadSkills: async () => [],
      loadAgentDefinitions: async () => agents,
      loadMcpServers: async () => [],
      loadLanguagePreferenceSource: async () => 'system',
    },
    conversations: { loadAll: async () => [], loadReplacementSnapshot: async () => [] },
    knowledge: {
      loadRestoreRevision: async () => 'revision',
      exportSnapshot: async () => ({ memories: [], documents: [], chunks: [] }),
      importMemoriesForReview: async () => undefined,
    },
    workspaces: {
      listScopeIds: async () => [],
      exportWorkspaceState: async () => ({ entries: [], activeScopeLinks: {} }),
      loadRestoreSource: async () => { throw new Error('Unexpected workspace restore') },
    },
    usage: usageRepository(),
    documents: { loadSnapshot: async () => documents },
    recovery: recordImportedPlan(importedPlans),
    now: () => 1,
    reportFailure: () => undefined,
  }
  return {
    payloadRuntime: createPortableDataPayloadRuntime(dependencies),
    dependencies,
    importedPlans,
  }
}

describe('portable export selection', () => {
  it('keeps the selected categories when the caller reuses its array during a read', async () => {
    const { payloadRuntime } = runtime([], [], null, [provider({ models: ['selected-model'] })])
    const categories: PortableBackupCategory[] = ['models']
    const exporting = payloadRuntime.exportPayload({ selection: { mode: 'selective', categories } })
    categories[0] = 'providers'

    const result = await exporting
    expect(result.providers[0].models).toEqual(['selected-model'])
  })

  it('does not label a knowledge-only backup as full when the caller changes mode mid-export', async () => {
    const { payloadRuntime } = runtime()
    const selection: PortableBackupSelection = { mode: 'selective', categories: ['knowledge'] }
    const exporting = payloadRuntime.exportJson({ selection })
    selection.mode = 'full'

    const backup = JSON.parse((await exporting).json)
    expect(backup.selection).toEqual({ mode: 'selective', categories: ['knowledge'] })
    expect(backup.payload.mem0.memories).toEqual([])
  })
})

describe('portable export cancellation', () => {
  it('does not start reading a pre-cancelled backup', async () => {
    const { dependencies, payloadRuntime } = runtime()
    const read = jest.spyOn(dependencies.knowledge, 'exportSnapshot')
    const controller = new AbortController()
    const reason = new Error('Cancelled before export')
    controller.abort(reason)

    await expect(payloadRuntime.exportPayload({ signal: controller.signal })).rejects.toBe(reason)
    expect(read).not.toHaveBeenCalled()
  })

  it('keeps the original signal for all snapshot reads and skips workspaces after cancellation', async () => {
    const { dependencies, payloadRuntime } = runtime()
    const knowledge = jest.spyOn(dependencies.knowledge, 'exportSnapshot')
    const documents = jest.spyOn(dependencies.documents, 'loadSnapshot')
    const usage = jest.spyOn(dependencies.usage, 'load')
    const workspaces = jest.spyOn(dependencies.workspaces, 'exportWorkspaceState')
    const controller = new AbortController()
    const options = { signal: controller.signal }
    const reason = new Error('Cancelled while reading snapshots')
    const result = payloadRuntime.exportJson(options)
    options.signal = new AbortController().signal
    controller.abort(reason)

    await expect(result).rejects.toBe(reason)
    for (const read of [knowledge, documents, usage]) expect(read).toHaveBeenCalledWith({ signal: controller.signal })
    expect(workspaces).not.toHaveBeenCalled()
  })

  it('stops assembling a backup when cancellation arrives during workspace export', async () => {
    const { dependencies, payloadRuntime } = runtime()
    const controller = new AbortController()
    const reason = new Error('Cancelled during workspace export')
    const now = jest.spyOn(dependencies, 'now')
    dependencies.workspaces.exportWorkspaceState = async () => {
      controller.abort(reason)
      return { entries: [], activeScopeLinks: {} }
    }

    await expect(payloadRuntime.exportPayload({ signal: controller.signal })).rejects.toBe(reason)
    expect(now).not.toHaveBeenCalled()
  })

  it('checks the original signal before handing the prepared backup to the file transfer', async () => {
    const { payloadRuntime } = runtime()
    const controller = new AbortController()
    const reason = new Error('Cancelled before file transfer')
    const options = { signal: controller.signal }
    const exportJsonFile = jest.fn(async () => ({ uri: 'unused' }))
    const application = createPortableDataApplication({
      payload: { ...payloadRuntime, clearAllData: async () => undefined, exportJson: async () => ({ json: '{}' }) },
      transfer: { exportJsonFile, selectJsonFile: async () => ({ ok: false, reason: 'selection_cancelled' }) },
    })
    const result = application.exportToJsonFileDetailed(options)
    options.signal = new AbortController().signal
    controller.abort(reason)

    await expect(result).rejects.toBe(reason)
    expect(exportJsonFile).not.toHaveBeenCalled()
  })
})

describe('portable backup JSON decoding', () => {
  it.each([
    { format: 'payload', selection: undefined },
    { format: 'backup envelope', selection: { mode: 'full' as const } },
  ])('restores a BOM-prefixed $format with the same preview and data as plain JSON', async ({ selection }) => {
    const providerName = 'Portable\uFEFF provider'
    const source = runtime([], [], null, [provider({ name: providerName })])
    const { json } = await source.payloadRuntime.exportJson({ selection })
    const bomJson = `\uFEFF${json}`
    const plain = runtime()
    const withBom = runtime()
    const confirmPlain = jest.fn(async (_preview: PortableDataRestorePreview) => true)
    const confirmWithBom = jest.fn(async (_preview: PortableDataRestorePreview) => true)

    const plainResult = await plain.payloadRuntime.importJson(json, { confirmRestore: confirmPlain })
    expect(plainResult).toEqual({ ok: true, kind: 'islemind', conversations: 0 })
    await expect(withBom.payloadRuntime.importJson(bomJson, {
      confirmRestore: confirmWithBom,
    })).resolves.toEqual(plainResult)
    expect(confirmWithBom).toHaveBeenCalledTimes(1)
    expect(confirmWithBom.mock.calls).toEqual(confirmPlain.mock.calls)
    expect(plain.importedPlans).toHaveLength(1)
    expect(withBom.importedPlans).toEqual([{ ...plain.importedPlans[0], portableSource: bomJson }])
    expect(withBom.importedPlans[0].providerMetadata[0].name).toBe(providerName)
  })

  it.each<[string, (json: string) => string]>([
    ['malformed JSON', json => `\uFEFF${json.slice(0, -1)}`],
    ['two leading BOMs', json => `\uFEFF\uFEFF${json}`],
    ['a BOM after whitespace', json => ` \uFEFF${json}`],
  ])('rejects %s before preview or restore', async (_description, createInput) => {
    const { json } = await runtime().payloadRuntime.exportJson()
    const target = runtime()
    const confirmRestore = jest.fn(async () => true)

    await expect(target.payloadRuntime.importJson(createInput(json), { confirmRestore })).resolves.toEqual({
      ok: false, kind: 'invalid', reason: 'invalid_json',
    })
    expect(confirmRestore).not.toHaveBeenCalled()
    expect(target.importedPlans).toEqual([])
  })
})

it.each<[
  Awaited<ReturnType<PortableDataPayloadRuntimeDependencies['recovery']['importApplication']>>,
  PortableDataImportFailureReason,
]>([
  [{ status: 'recovery_required', cancellationObserved: false }, 'recovery_required'],
  [{ status: 'recovery_required', cancellationObserved: true }, 'recovery_required'],
  [{ status: 'rolled_back', cancellationObserved: true, reason: 'cancelled_waiting_for_lock' }, 'operation_cancelled'],
  [{ status: 'rolled_back', cancellationObserved: true }, 'operation_cancelled'],
  [{ status: 'rolled_back', cancellationObserved: false, reason: 'protected_storage_required' }, 'protected_storage_required'],
  [{ status: 'rolled_back', cancellationObserved: false, reason: 'usage_unreadable' }, 'usage_unreadable'],
  [{ status: 'rolled_back', cancellationObserved: true, reason: 'usage_unreadable' }, 'operation_cancelled'],
  [{ status: 'rolled_back', cancellationObserved: false }, 'persistence_failed'],
])('reports durable file import outcome %j as %s', async (outcome, reason) => {
  const { dependencies } = runtime()
  const controller = new AbortController()
  const reportFailure = jest.fn(() => {
    if (outcome.status === 'recovery_required' && !outcome.cancellationObserved) throw new Error('Diagnostics unavailable')
  })
  const payloadRuntime = createPortableDataPayloadRuntime({
    ...dependencies,
    recovery: { async importApplication() {
      if (outcome.cancellationObserved) controller.abort()
      return outcome
    } },
    reportFailure,
  })
  const refresh = jest.fn(async () => undefined)
  const application = createPortableDataApplication({
    payload: { ...payloadRuntime, clearAllData: async () => undefined },
    transfer: {
      selectJsonFile: async () => ({ ok: true, json: payload(provider()) }),
      exportJsonFile: async () => ({ uri: 'unused' }),
    },
    projections: { refresh },
  })

  await expect(application.importFromJsonFileDetailed({ signal: controller.signal })).resolves.toEqual({ ok: false, kind: 'invalid', reason })
  expect(refresh).not.toHaveBeenCalled()
  expect(reportFailure).toHaveBeenCalledTimes(outcome.reason === 'cancelled_waiting_for_lock' ? 0 : 1)
})

it('preserves file selection cancellation on a runtime without Promise.finally', async () => {
  const { payloadRuntime } = runtime()
  const importJson = jest.fn(payloadRuntime.importJson)
  const selection = Object.assign(Promise.resolve({ ok: false, reason: 'selection_cancelled' } as const), {
    finally: undefined,
  })
  const application = createPortableDataApplication({
    payload: { ...payloadRuntime, importJson, clearAllData: async () => undefined },
    transfer: {
      selectJsonFile: () => selection,
      exportJsonFile: async () => ({ uri: 'unused' }),
    },
  })

  await expect(application.importFromJsonFileDetailed()).resolves.toEqual({
    ok: false, kind: 'invalid', reason: 'selection_cancelled',
  })
  expect(importJson).not.toHaveBeenCalled()
})

it('notifies the file selection caller on failure without swallowing the error', async () => {
  const { payloadRuntime } = runtime()
  const error = new Error('File selection failed unexpectedly')
  const onFileSelectionSettled = jest.fn()
  const application = createPortableDataApplication({
    payload: { ...payloadRuntime, clearAllData: async () => undefined },
    transfer: {
      selectJsonFile: async () => { throw error },
      exportJsonFile: async () => ({ uri: 'unused' }),
    },
  })

  await expect(application.importFromJsonFileDetailed({ onFileSelectionSettled })).rejects.toBe(error)
  expect(onFileSelectionSettled).toHaveBeenCalledTimes(1)
})

it('preserves the successful file import while its restored settings are waiting to load', async () => {
  const { dependencies } = runtime()
  const payloadRuntime = createPortableDataPayloadRuntime({
    ...dependencies,
    recovery: { async importApplication() {
      return { status: 'committed', cancellationObserved: false, settingsRefreshPending: true }
    } },
  })
  const application = createPortableDataApplication({
    payload: { ...payloadRuntime, clearAllData: async () => undefined },
    transfer: {
      selectJsonFile: async () => ({ ok: true, json: payload(provider()) }),
      exportJsonFile: async () => ({ uri: 'unused' }),
    },
  })

  await expect(application.importFromJsonFileDetailed()).resolves.toMatchObject({
    ok: true, kind: 'islemind', settingsRefreshPending: true,
  })
})

it('still resets preferences to defaults when a full backup has no settings snapshot', async () => {
  const { json } = await runtime().payloadRuntime.exportJson()
  const { payloadRuntime, importedPlans } = runtime([], [], { theme: 'dark' } as Settings)
  expect(await payloadRuntime.importJson(json)).toMatchObject({ ok: true })
  expect(importedPlans[0]).toMatchObject({ settings: null, languagePreferenceSource: 'system' })
})

describe('portable Agent definitions', () => {
  const { createAgentDefinition } = require('@/modules/assistant-runtime/agentDefinition') as typeof import('@/modules/assistant-runtime/agentDefinition')
  const agent = createAgentDefinition({ id: 'agent-1', name: 'Research', providerId: 'provider', modelId: 'model' })
  it.each(['selective', 'full'] as const)('captures the %s Agent review before the confirmation can change local data', async mode => {
    const neighbor = { ...agent, id: 'neighbor', name: 'Other agent' }
    const live = [structuredClone(agent), neighbor]
    const { payloadRuntime, importedPlans } = runtime([], live)
    const backup = createPortableBackupEnvelope({
      app: 'islemind', version: 2, exportedAt: 1, conversations: [], providers: [], settings: null,
      agentDefinitions: mode === 'full' ? [] : [agent, { ...agent, id: 'new-agent' }],
    }, mode === 'full' ? { mode } : { mode, categories: ['settings'] }, 1)
    const reviewed = structuredClone(mode === 'full' ? live : [agent])
    await payloadRuntime.importJson(JSON.stringify(backup), { confirmRestore: () => {
      // The fixture shares objects to ensure the plan owns an immutable-in-time snapshot.
      live[0].instructions = 'Saved while reviewing'
      return true
    } })
    expect(importedPlans[0].reviewedAgentDefinitions).toEqual(reviewed)
    expect(live[0].instructions).toBe('Saved while reviewing')
  })

  it('exports configuration with settings, previews it, and never exports run approval state', async () => {
    const { payloadRuntime, importedPlans } = runtime([], [agent])
    const all = await payloadRuntime.exportPayload()
    expect(all.agentDefinitions).toEqual([agent])
    expect((await payloadRuntime.exportPayload({ selection: { mode: 'selective', categories: ['documents'] } })).agentDefinitions).toBeUndefined()
    const json = (await payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })).json
    expect(await payloadRuntime.importJson(json, { confirmRestore: (preview) => {
      expect(preview.actions).toContainEqual({ category: 'settings', id: agent.id, action: 'replace' })
      return true
    } })).toMatchObject({ ok: true })
    expect(importedPlans[0].agentDefinitions).toEqual([agent])
    expect(json).not.toContain('continuationToken')
  })
  it('preserves absent legacy collections and rejects grants, duplicate IDs and execution credentials before writes', async () => {
    const { payloadRuntime, importedPlans } = runtime([], [agent])
    const legacy = JSON.parse(payload(provider()))
    await payloadRuntime.importJson(JSON.stringify(legacy))
    expect(importedPlans[0].agentDefinitions).toBeUndefined()
    for (const invalid of [[agent, agent], [{ ...agent, grants: ['write'] }], [{ ...agent, continuationToken: 'not-a-capability' }]]) {
      expect(await payloadRuntime.importJson(JSON.stringify({ ...legacy, agentDefinitions: invalid }))).toMatchObject({ ok: false, reason: 'invalid_structure' })
    }
    expect(importedPlans).toHaveLength(1)
  })
})

describe('portable saved documents', () => {
  const document: SavedDocument = {
    schema: SAVED_DOCUMENT_SCHEMA, id: 'doc-1', revision: 'write-1', title: 'My edited draft',
    body: 'Human edits', createdAt: 1, updatedAt: 2,
    origin: { conversationId: 'chat', conversationTitle: 'Original chat', messageId: 'answer',
      messageStatus: 'cancelled', messageTimestamp: 1, originalText: 'Partial answer', citations: [] },
    reviewContext: { acceptedAt: 2, title: 'Reviewed draft', body: 'Earlier proposed text [S1]', sources: [
      { citationId: 'source-1', type: 'knowledge', documentId: 'knowledge-1', title: 'Reviewed source', updatedAt: 1, text: 'Exact retained source.\n' },
    ] },
  }

  it('includes editable text and immutable captured provenance in full and documents-only backups', async () => {
    const { payloadRuntime } = runtime([document])
    expect((await payloadRuntime.exportPayload()).savedDocuments).toEqual([document])
    const selective = await payloadRuntime.exportPayload({ selection: { mode: 'selective', categories: ['documents'] } })
    expect(selective.savedDocuments).toEqual([document])
    expect(selective.conversations).toEqual([])
    expect(selective.context?.documents).toEqual([])
    expect((await payloadRuntime.exportPayload({ selection: { mode: 'selective', categories: ['conversations'] } })).savedDocuments).toBeUndefined()
  })

  it('previews same-ID document replacement and honours refusal before calling recovery', async () => {
    const { payloadRuntime, importedPlans } = runtime([document])
    const json = (await payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['documents'] } })).json
    const result = await payloadRuntime.importJson(json, { confirmRestore: (preview) => {
      expect(preview.counts.documents).toBe(1)
      expect(preview.actions).toContainEqual({ category: 'documents', id: 'doc-1', action: 'replace' })
      return false
    } })
    expect(result).toMatchObject({ ok: false, reason: 'operation_cancelled' })
    expect(importedPlans).toEqual([])
  })

  it.each(['edited', 'deleted'] as const)('requires a new confirmation if a selected document is %s while its restore preview is open', async change => {
    const live = [{ ...document }]
    const { payloadRuntime, importedPlans } = runtime(live)
    const json = (await payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['documents'] } })).json
    const result = await payloadRuntime.importJson(json, { confirmRestore: (preview) => {
      expect(preview.actions).toContainEqual({ category: 'documents', id: document.id, action: 'replace' })
      if (change === 'deleted') live.pop()
      else live[0] = { ...document, revision: 'write-2', body: 'A new local edit', updatedAt: 3 }
      return true
    } })
    expect(result).toMatchObject({ ok: false, reason: 'preview_changed' })
    expect(importedPlans).toEqual([])
  })

  it('binds only documents the backup would change when confirming a selective restore', async () => {
    const live = [{ ...document }, { ...document, id: 'unrelated' }]
    const { payloadRuntime, importedPlans } = runtime(live)
    const envelope = createPortableBackupEnvelope({
      app: 'islemind', version: 1, exportedAt: 1, conversations: [], providers: [], settings: null,
      savedDocuments: [document, { ...document, id: 'new-document' }],
    }, { mode: 'selective', categories: ['documents'] }, 1)
    const result = await payloadRuntime.importJson(JSON.stringify(envelope), { confirmRestore: () => {
      live[1] = { ...live[1], revision: 'write-2', body: 'Another document saved', updatedAt: 3 }
      return true
    } })
    expect(result.ok).toBe(true)
    expect(importedPlans[0]?.reviewedDocumentRevisions).toEqual(new Map<string, string | null>([
      [document.id, document.revision], ['new-document', null],
    ]))
  })

  it('hands selected documents to recovery without converting them to Knowledge or successful answers', async () => {
    const { payloadRuntime, importedPlans } = runtime([document])
    const json = (await payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['documents'] } })).json
    expect(await payloadRuntime.importJson(json)).toMatchObject({ ok: true })
    expect(importedPlans[0].savedDocuments).toEqual([document])
    expect(importedPlans[0].knowledge).toMatchObject({ documents: [] })
    expect(importedPlans[0].savedDocuments?.[0].origin?.messageStatus).toBe('cancelled')
    expect(importedPlans[0].savedDocuments?.[0].reviewContext).toEqual(document.reviewContext)
  })

  it('normalizes a legacy v1 document but refuses malformed retained context before recovery', async () => {
    const { payloadRuntime, importedPlans } = runtime([document])
    const old = JSON.parse(payload(provider()))
    const { reviewContext: _review, ...withoutReview } = document
    const legacy = { ...withoutReview, schema: 'islemind.saved-document.v1' }
    expect(await payloadRuntime.importJson(JSON.stringify({ ...old, savedDocuments: [legacy] }))).toMatchObject({ ok: true })
    expect(importedPlans[0].savedDocuments).toEqual([withoutReview])
    for (const invalid of [{ ...document, reviewContext: { ...document.reviewContext, sources: [] } }, { ...legacy, reviewContext: document.reviewContext }]) {
      expect(await payloadRuntime.importJson(JSON.stringify({ ...old, savedDocuments: [invalid] }))).toMatchObject({ ok: false, reason: 'invalid_structure' })
    }
    expect(importedPlans).toHaveLength(1)
  })

  it('preserves absence in a legacy full backup and rejects missing selected or malformed documents before recovery', async () => {
    const { payloadRuntime, importedPlans } = runtime([document])
    await payloadRuntime.importJson(payload(provider()))
    expect(importedPlans[0].savedDocuments).toBeUndefined()
    const count = importedPlans.length
    const old = JSON.parse(payload(provider()))
    for (const savedDocuments of [[{ ...document, schema: 'unknown' }], [document, document]]) {
      expect(await payloadRuntime.importJson(JSON.stringify({ ...old, savedDocuments }))).toMatchObject({ ok: false, reason: 'invalid_structure' })
    }
    expect(await payloadRuntime.importJson(JSON.stringify({ schema: 'islemind.portable-backup.v2', version: 2,
      selection: { mode: 'selective', categories: ['documents'] }, payload: old, createdAt: 1 })))
      .toMatchObject({ ok: false, reason: 'invalid_structure' })
    expect(importedPlans).toHaveLength(count)
  })
})

describe('portable model favorites', () => {
  const favorites = [
    { providerId: 'connection-a', modelId: 'requested-alias' },
    { providerId: 'connection-b', modelId: 'requested-alias' },
  ]
  const settings = {
    defaultProvider: 'different-default',
    lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: 'preferred', model: 'different-model' },
    modelDisplayAliases: [{ ...favorites[0], displayName: 'Friendly name' }],
    modelFavorites: favorites,
  } as unknown as Settings

  it('round-trips connection/requested identities with settings in full and selective backups', async () => {
    const source = runtime([], [], settings)
    expect((await source.payloadRuntime.exportPayload()).settings?.modelFavorites).toEqual(favorites)
    expect((await source.payloadRuntime.exportPayload({ selection: { mode: 'selective', categories: ['models'] } })).settings).toBeNull()
    const json = (await source.payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })).json
    const target = runtime()
    expect((await target.payloadRuntime.importJson(json)).ok).toBe(true)
    expect(target.importedPlans[0].settings).toMatchObject({ ...settings })
    expect(target.importedPlans[0].providerMetadata).toEqual([])
  })

  it('restores an explicitly empty favorite list while preserving omitted legacy fields during selective import', async () => {
    const source = runtime([], [], { defaultProvider: 'restored-default', modelFavorites: [] } as unknown as Settings)
    const exported = JSON.parse((await source.payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })).json)
    const target = runtime([], [], settings)
    expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
    expect(target.importedPlans[0].settings).toMatchObject({ defaultProvider: 'restored-default', modelFavorites: [] })
    delete exported.payload.settings.modelFavorites
    exported.payload.version = 1
    expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
    expect(target.importedPlans[1].settings?.modelFavorites).toEqual(favorites)
  })

  it.each([1, 2])('normalizes favorite entries in payload v%s without changing historical model attribution', async (version) => {
    const target = runtime()
    const result = await target.payloadRuntime.importJson(JSON.stringify({
      app: 'islemind', version, exportedAt: 1, providers: [],
      settings: { ...settings, modelFavorites: [...favorites, favorites[0], null, { providerId: 'bad', modelId: '' }] },
      conversations: [{ id: 'history', title: 'Archive', providerId: 'historical-connection', model: 'historical-model',
        messages: [{ id: 'reply', role: 'assistant', content: 'Saved answer', timestamp: 1, status: 'done',
          providerId: 'actual-connection', model: 'actual-model' }] }],
    }))
    expect(result.ok).toBe(true)
    expect(target.importedPlans[0].settings?.modelFavorites).toEqual(favorites)
    expect(target.importedPlans[0].conversations[0]).toMatchObject({ providerId: 'historical-connection', model: 'historical-model' })
    expect(target.importedPlans[0].conversations[0].messages[0]).toMatchObject({ providerId: 'actual-connection', model: 'actual-model' })
  })
})

describe('portable tool declaration settings', () => {
  it.each(['full', 'auto'] as const)('round-trips explicit %s settings in a selective backup', async mode => {
    const source = runtime([], [], { toolDeclarationMode: mode } as Settings)
    const json = (await source.payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })).json
    const target = runtime([], [], { toolDeclarationMode: mode === 'full' ? 'auto' : 'full' } as Settings)
    expect((await target.payloadRuntime.importJson(json)).ok).toBe(true)
    expect(target.importedPlans[0].settings?.toolDeclarationMode).toBe(mode)
  })

  it('preserves an existing mode when a legacy selective backup omits it and normalizes an explicit bad value', async () => {
    const source = runtime([], [], {} as Settings)
    const exported = JSON.parse((await source.payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['settings'] } })).json)
    const target = runtime([], [], { toolDeclarationMode: 'auto' } as Settings)
    expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
    expect(target.importedPlans[0].settings?.toolDeclarationMode).toBe('auto')
    exported.payload.settings.toolDeclarationMode = 'unknown'
    expect((await target.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
    expect(target.importedPlans[1].settings?.toolDeclarationMode).toBe('full')
    const fresh = runtime()
    delete exported.payload.settings.toolDeclarationMode
    expect((await fresh.payloadRuntime.importJson(JSON.stringify(exported))).ok).toBe(true)
    expect(fresh.importedPlans[0].settings).not.toHaveProperty('toolDeclarationMode')
  })
})

describe('portable model preference compatibility', () => {
  const preference = { schema: 'islemind.global-model-preference.v1', providerId: 'remembered', model: 'alias' }
  const history = [{ id: 'old', role: 'assistant', content: 'Historical answer', timestamp: 1, status: 'done' }]
  const base = { id: 'unbound', title: 'Archive', providerId: null, model: null, messages: history }

  it.each([1, 2])('imports payload v%s without binding unbound history or changing the configured default', async (version) => {
    const { payloadRuntime, importedPlans } = runtime()
    const result = await payloadRuntime.importJson(JSON.stringify({
      app: 'islemind', version, providers: [], conversations: [base], exportedAt: 1,
      settings: { defaultProvider: 'legacy-default', lastPreferredModel: preference },
    }))
    expect(result.ok).toBe(true)
    expect(importedPlans[0].settings).toMatchObject({ defaultProvider: 'legacy-default', lastPreferredModel: preference })
    expect(importedPlans[0].conversations[0]).toMatchObject({ providerId: null, model: null })
    expect(importedPlans[0].conversations[0].messages[0].providerId).toBeUndefined()
    expect(importedPlans[0].conversations[0].messages[0].model).toBeUndefined()
  })

  it('rejects future payload or preference versions before changing application state', async () => {
    const { payloadRuntime, importedPlans } = runtime()
    for (const input of [
      { version: 99, settings: null },
      { version: 2, settings: { lastPreferredModel: { ...preference, schema: 'islemind.global-model-preference.v99' } } },
    ]) {
      expect((await payloadRuntime.importJson(JSON.stringify({ app: 'islemind', providers: [], conversations: [base], exportedAt: 1, ...input }))).ok).toBe(false)
    }
    expect(importedPlans).toHaveLength(0)
  })

  it('writes payload v2 and retains the existing v2 backup envelope', async () => {
    const { payloadRuntime } = runtime()
    expect((await payloadRuntime.exportPayload()).version).toBe(2)
    const exported = JSON.parse((await payloadRuntime.exportJson({ selection: { mode: 'full' } })).json)
    expect(exported.schema).toBe('islemind.portable-backup.v2')
    expect(exported.payload.version).toBe(2)
  })

  it('round-trips actual message attribution independently of current preference and rejects future protocol versions', async () => {
    const { payloadRuntime, importedPlans } = runtime()
    const generationProtocol = { schema: 'islemind.message-protocol.v1', adapterId: 'anthropic' }
    const attributed = { ...base, providerId: 'current-C', model: 'model-C', messages: [
      ...history, { ...history[0], id: 'new', providerId: 'actual-B', model: 'upstream-B', generationProtocol },
    ] }
    const json = JSON.stringify({ app: 'islemind', version: 2, providers: [], conversations: [attributed], exportedAt: 1, settings: null })
    expect((await payloadRuntime.importJson(json)).ok).toBe(true)
    expect(importedPlans[0].conversations[0].messages[1]).toMatchObject({ providerId: 'actual-B', model: 'upstream-B', generationProtocol })
    expect(importedPlans[0].conversations[0].messages[0].providerId).toBeUndefined()
    expect((await payloadRuntime.importJson(json.replace('islemind.message-protocol.v1', 'islemind.message-protocol.v99'))).ok).toBe(false)
    expect(importedPlans).toHaveLength(1)
  })
})

describe('portable provider identity validation', () => {
  it('imports the current custom endpoint identity with an explicit wire protocol', async () => {
    const { payloadRuntime, importedPlans } = runtime()

    await expect(payloadRuntime.importJson(payload(provider()))).resolves.toEqual({
      ok: true,
      kind: 'islemind',
      conversations: 0,
    })
    expect(importedPlans).toHaveLength(1)
    expect(importedPlans[0].providerMetadata[0]).toMatchObject({
      presetId: 'custom-endpoint',
      detectedPresetId: 'custom-endpoint',
      wireProtocol: 'openai-compatible',
    })
    expect(importedPlans[0].usage).toBeUndefined()
  })

  it.each([
    { presetId: retiredOpenAICompatiblePresetId },
    { detectedPresetId: retiredAnthropicCompatiblePresetId },
    { presetId: 'unknown-provider-preset' },
    { wireProtocol: 'unknown-compatible' },
  ])('rejects unsupported provider identity metadata before recovery %#', async (invalidIdentity) => {
    const { payloadRuntime, importedPlans } = runtime()

    await expect(
      payloadRuntime.importJson(payload({ ...provider(), ...invalidIdentity })),
    ).resolves.toEqual({ ok: false, kind: 'invalid', reason: 'invalid_structure' })
    expect(importedPlans).toHaveLength(0)
  })

  it('serializes selective exports as v2 envelopes', async () => {
    const importedPlans: PortableDataApplicationImportPlan[] = []
    const payloadRuntime = createPortableDataPayloadRuntime({
      records: {
        loadSettings: async () => ({ theme: 'dark' }) as never,
        loadProviders: async () => [provider({
          models: ['current-model'],
          manualModels: ['current-model'],
        })],
        loadSkills: async () => [],
        loadMcpServers: async () => [],
        loadLanguagePreferenceSource: async () => 'system',
      },
      conversations: { loadAll: async () => [], loadReplacementSnapshot: async () => [] },
      knowledge: {
        loadRestoreRevision: async () => 'revision',
        exportSnapshot: async () => ({ memories: [], documents: [], chunks: [] }),
        importMemoriesForReview: async () => undefined,
      },
      workspaces: {
        listScopeIds: async () => [],
        exportWorkspaceState: async () => { throw new Error('Unexpected workspace export') },
        loadRestoreSource: async () => { throw new Error('Unexpected workspace restore') },
      },
      usage: usageRepository(),
      documents: { loadSnapshot: async () => [] },
      recovery: recordImportedPlan(importedPlans),
      now: () => 10,
      reportFailure: () => undefined,
    })

    const serialized = await payloadRuntime.exportJson({
      selection: { mode: 'selective', categories: ['models'] },
    })
    const envelope = JSON.parse(serialized.json)
    expect(envelope).toMatchObject({
      schema: 'islemind.portable-backup.v2',
      version: 2,
      selection: { mode: 'selective', categories: ['models'] },
      payload: {
        app: 'islemind',
        settings: null,
        conversations: [],
      },
    })
    expect(envelope.payload.providers[0].models).toEqual(['current-model'])
    expect(importedPlans).toHaveLength(0)
  })

  it('reports malformed usage in an incoming backup before preparing a local restore', async () => {
    const { payloadRuntime, importedPlans } = runtime()
    const { json } = await payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['usage'] } })
    const envelope = JSON.parse(json)
    envelope.payload.usage.records = [{ id: 'incomplete' }]
    await expect(payloadRuntime.importJson(JSON.stringify(envelope))).resolves.toEqual({
      ok: false, kind: 'invalid', reason: 'invalid_structure',
    })
    expect(importedPlans).toHaveLength(0)
  })

  it('binds a full restore to the reviewed usage without running export-time migration', async () => {
    const { dependencies, importedPlans } = runtime()
    const loadForExport = jest.fn(async () => populatedUsageSnapshot)
    const load = jest.fn(async () => emptyUsageSnapshot)
    const payloadRuntime = createPortableDataPayloadRuntime({ ...dependencies, usage: { ...dependencies.usage, load, loadForExport } })
    const { json } = await payloadRuntime.exportJson()
    const controller = new AbortController()
    const confirmRestore = jest.fn(() => true)
    await expect(payloadRuntime.importJson(json, { signal: controller.signal, confirmRestore })).resolves.toMatchObject({ ok: true })
    expect(loadForExport).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith({ signal: controller.signal })
    expect(load.mock.invocationCallOrder[0]).toBeLessThan(confirmRestore.mock.invocationCallOrder[0])
    expect(importedPlans[0]).toMatchObject({ usage: populatedUsageSnapshot, reviewedUsage: emptyUsageSnapshot })
  })

  it.each(['unreadable', 'cancelled'] as const)('stops before confirmation if the usage baseline is %s', async reason => {
    const { payloadRuntime, dependencies, importedPlans } = runtime()
    const { json } = await payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['usage'] } })
    const controller = new AbortController()
    const confirmRestore = jest.fn(() => true)
    jest.spyOn(dependencies.usage, 'load').mockImplementationOnce(async () => {
      if (reason === 'unreadable') throw new UsageRecordRepositoryDataError()
      controller.abort()
      return emptyUsageSnapshot
    })
    await expect(payloadRuntime.importJson(json, { signal: controller.signal, confirmRestore })).resolves.toEqual({
      ok: false, kind: 'invalid', reason: reason === 'unreadable' ? 'usage_unreadable' : 'operation_cancelled',
    })
    expect(confirmRestore).not.toHaveBeenCalled()
    expect(importedPlans).toHaveLength(0)
  })

  it('skips the usage baseline for unselected and legacy backups without a usage replacement', async () => {
    const { payloadRuntime, dependencies, importedPlans } = runtime()
    const { json } = await payloadRuntime.exportJson({ selection: { mode: 'selective', categories: ['documents'] } })
    const load = jest.spyOn(dependencies.usage, 'load')
    for (const input of [json, payload(provider())]) {
      await expect(payloadRuntime.importJson(input, { confirmRestore: () => true })).resolves.toMatchObject({ ok: true })
    }
    expect(load).not.toHaveBeenCalled()
    expect(importedPlans).toHaveLength(2)
  })

  it('exports and imports usage as an independent selective category', async () => {
    let usageLoadCount = 0
    const importedPlans: PortableDataApplicationImportPlan[] = []
    const payloadRuntime = createPortableDataPayloadRuntime({
      records: {
        loadSettings: async () => ({ theme: 'dark' }) as never,
        loadProviders: async () => [provider()],
        loadSkills: async () => [],
        loadMcpServers: async () => [],
        loadLanguagePreferenceSource: async () => 'system',
      },
      conversations: { loadAll: async () => [], loadReplacementSnapshot: async () => [] },
      knowledge: {
        loadRestoreRevision: async () => 'revision',
        exportSnapshot: async () => ({ memories: [], documents: [], chunks: [] }),
        importMemoriesForReview: async () => undefined,
      },
      workspaces: {
        listScopeIds: async () => [],
        exportWorkspaceState: async () => { throw new Error('Unexpected workspace export') },
        loadRestoreSource: async () => { throw new Error('Unexpected workspace restore') },
      },
      documents: { loadSnapshot: async () => [] },
      usage: {
        load: async () => {
          usageLoadCount += 1
          return populatedUsageSnapshot
        },
        replace: async () => undefined,
      },
      recovery: recordImportedPlan(importedPlans),
      now: () => 10,
      reportFailure: () => undefined,
    })

    const serialized = await payloadRuntime.exportJson({
      selection: { mode: 'selective', categories: ['usage'] },
    })
    const envelope = JSON.parse(serialized.json)
    expect(usageLoadCount).toBe(1)
    expect(envelope.payload).toMatchObject({
      providers: [],
      conversations: [],
      settings: null,
      usage: populatedUsageSnapshot,
    })

    await expect(payloadRuntime.importJson(serialized.json)).resolves.toEqual({
      ok: true,
      kind: 'islemind',
      conversations: 0,
    })
    expect(importedPlans).toHaveLength(1)
    expect(importedPlans[0]).toMatchObject({
      selection: { mode: 'selective', categories: ['usage'] },
      preserveSecureState: true,
      usage: populatedUsageSnapshot,
    })
  })

  it('merges selected model data without replacing provider metadata or secure state', async () => {
    const importedPlans: PortableDataApplicationImportPlan[] = []
    const currentProvider = provider({
      name: 'Current provider metadata',
      models: ['current-model'],
      manualModels: ['current-model'],
    })
    const payloadRuntime = createPortableDataPayloadRuntime({
      records: {
        loadSettings: async () => ({ theme: 'dark' }) as never,
        loadProviders: async () => [currentProvider],
        loadSkills: async () => [],
        loadMcpServers: async () => [],
        loadLanguagePreferenceSource: async () => 'user',
      },
      conversations: { loadAll: async () => [], loadReplacementSnapshot: async () => [] },
      knowledge: {
        loadRestoreRevision: async () => 'revision',
        exportSnapshot: async () => ({ memories: [], documents: [], chunks: [] }),
        importMemoriesForReview: async () => undefined,
      },
      workspaces: {
        listScopeIds: async () => [],
        exportWorkspaceState: async () => { throw new Error('Unexpected workspace export') },
        loadRestoreSource: async () => { throw new Error('Unexpected workspace restore') },
      },
      usage: usageRepository(),
      documents: { loadSnapshot: async () => [] },
      recovery: recordImportedPlan(importedPlans),
      now: () => 10,
      reportFailure: () => undefined,
    })
    const importedProvider = provider({
      name: 'Backup provider shell',
      models: ['restored-model'],
      manualModels: ['restored-model'],
      enabledModels: [],
      modelParameterOverrides: { schema: 'islemind.provider-model-parameters.v1', models: { 'restored-model': { maxTokens: 200 } } },
    })
    const envelope = createPortableBackupEnvelope({
      app: 'islemind',
      version: 1,
      conversations: [],
      settings: null,
      providers: [importedProvider],
      context: { memories: [], documents: [], chunks: [] },
      exportedAt: 10,
    }, { mode: 'selective', categories: ['models'] }, 10)

    await expect(payloadRuntime.importJson(JSON.stringify(envelope))).resolves.toEqual({
      ok: true,
      kind: 'islemind',
      conversations: 0,
    })
    expect(importedPlans).toHaveLength(1)
    expect(importedPlans[0]).toMatchObject({
      selection: { mode: 'selective', categories: ['models'] },
      preserveSecureState: true,
    })
    expect(importedPlans[0].providerMetadata[0]).toMatchObject({
      name: 'Current provider metadata',
      manualModels: ['restored-model'],
      enabledModels: [],
      modelParameterOverrides: importedProvider.modelParameterOverrides,
    })
    expect(getProviderSelectableModels(importedPlans[0].providerMetadata[0])).toEqual([])
  })
})
