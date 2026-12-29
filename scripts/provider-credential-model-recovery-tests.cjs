const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { stripTypeScriptTypes } = require('node:module')
const { test } = require('node:test')

// Load the actual application modules without installing a
// transpiler or emitting build files. All storage and filesystem effects below
// are confined to synthetic in-memory ports.
function typeScriptModuleUrl(relativePath, imports = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8')
  let javascript = stripTypeScriptTypes(source, { mode: 'transform' })
  for (const [specifier, url] of Object.entries(imports)) javascript = javascript.replaceAll(`'${specifier}'`, JSON.stringify(url))
  return `data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`
}

async function loadTypeScript(relativePath, imports = {}) {
  return import(typeScriptModuleUrl(relativePath, imports))
}

const localKnowledgeModelPolicyUrl = typeScriptModuleUrl('src/modules/knowledge/domain/localKnowledgeModelPolicy.ts')
const modules = Promise.all([
  loadTypeScript('src/modules/providers/providerCredentialStorage.ts'),
  loadTypeScript('src/core/secureKeyValueStorage.ts'),
  loadTypeScript('src/modules/knowledge/application/localModelArtifactInstaller.ts', {
    '../domain/localKnowledgeModelPolicy': localKnowledgeModelPolicyUrl,
  }),
])
const migrationKey = 'islemind.credentials.v2.migration'
const searchKey = 'islemind.key.tavily'

function memoryStorage(entries = []) {
  const values = new Map(entries)
  const hooks = {}
  const calls = []
  return {
    values, hooks, calls,
    port: {
      async getItem(key) {
        calls.push(['read', key])
        const override = await hooks.get?.(key)
        return override === undefined ? values.get(key) ?? null : override
      },
      async setItem(key, value) {
        calls.push(['write', key])
        if (await hooks.set?.(key, value) !== false) values.set(key, value)
      },
      async removeItem(key) {
        calls.push(['delete', key])
        if (await hooks.remove?.(key) !== false) values.delete(key)
      },
    },
  }
}

test('credential identities preserve punctuation and Unicode without crossing scopes', async () => {
  const [providers] = await modules
  const { providerCredentialStorageKey: primary, providerCredentialGroupStorageKey: group } = providers
  const keys = [
    primary('audit:a'), primary('audit/a'), primary('audit_a'),
    primary('audit.group'), group('audit', 'group'),
    primary('tavily'), searchKey, primary('模型'), primary('\ud800'), primary('\ufffd'),
    group('a.b', 'c'), group('a', 'b.c'),
  ]
  assert.equal(new Set(keys).size, keys.length)
  for (const key of keys) assert.match(key, /^[A-Za-z0-9._-]+$/)
  assert.throws(() => primary(''), { code: 'invalid_identity' })
  assert.throws(() => primary('a'.repeat(257)), { code: 'invalid_identity' })
})

test('real credential writes, reads and deletes stay isolated for formerly colliding identities', async () => {
  const [providers, secure] = await modules
  const fixture = memoryStorage([[searchKey, 'synthetic-search-secret']])
  const storage = providers.createProviderCredentialStorage(secure.createVerifiedSecureKeyValueStorage(fixture.port))
  const identities = [
    { providerId: 'audit:a' }, { providerId: 'audit/a' }, { providerId: 'audit_a' },
    { providerId: 'audit.group' }, { providerId: 'audit', groupId: 'group' },
    { providerId: 'tavily' }, { providerId: '模型' }, { providerId: '\ud800' },
  ]
  await storage.applyMutations(identities.map((slot, index) => ({ ...slot, credential: `synthetic-${index}` })))
  const read = slot => slot.groupId === undefined ? storage.getProviderCredential(slot.providerId)
    : storage.getCredentialGroupCredential(slot.providerId, slot.groupId)
  for (const [index, slot] of identities.entries()) assert.equal(await read(slot), `synthetic-${index}`)
  await storage.deleteProviderCredential('audit:a')
  assert.equal(await read(identities[0]), null)
  for (const [index, slot] of identities.entries()) if (index) assert.equal(await read(slot), `synthetic-${index}`)
  assert.equal(fixture.values.get(searchKey), 'synthetic-search-secret')
})

test('legacy migration copies and verifies unique safe primary and group identities before deleting sources', async () => {
  const [providers, secure] = await modules
  const primary = providers.providerCredentialStorageKey('existing-provider')
  const group = providers.providerCredentialGroupStorageKey('existing-provider', 'primary')
  const fixture = memoryStorage([
    ['islemind.key.existing-provider', 'synthetic-primary'],
    ['islemind.key.existing-provider.primary', 'synthetic-group'],
  ])
  const storage = providers.createProviderCredentialStorage(secure.createVerifiedSecureKeyValueStorage(fixture.port))
  const migration = storage.migrateLegacyCredentials(
    [{ providerId: 'existing-provider', credentialGroupIds: ['primary'] }],
    [searchKey],
    async () => [{ providerId: 'existing-provider' }, { providerId: 'existing-provider', groupId: 'primary' }],
  )
  const queuedRead = storage.getProviderCredentials('existing-provider', ['primary'])
  await migration
  assert.deepEqual(await queuedRead, { credential: 'synthetic-primary', credentialGroups: [{ groupId: 'primary', credential: 'synthetic-group' }] })
  assert.equal(fixture.values.has('islemind.key.existing-provider'), false)
  assert.equal(fixture.values.has('islemind.key.existing-provider.primary'), false)
  assert.equal(fixture.values.get(migrationKey), 'complete')
  for (const [canonical, legacy] of [[primary, 'islemind.key.existing-provider'], [group, 'islemind.key.existing-provider.primary']]) {
    const write = fixture.calls.findIndex(([operation, key]) => operation === 'write' && key === canonical)
    const verified = fixture.calls.findIndex(([operation, key], index) => index > write && operation === 'read' && key === canonical)
    const removed = fixture.calls.findIndex(([operation, key]) => operation === 'delete' && key === legacy)
    assert.ok(write >= 0 && verified > write && removed > verified)
  }
})

test('ambiguous, shared and reserved legacy identities remain unclaimed and unread', async () => {
  const [providers] = await modules
  const entries = [
    ['islemind.key.provider_a', 'synthetic-lossy'],
    ['islemind.key.a.b', 'synthetic-shared'],
    ['islemind.key.dot.id', 'synthetic-dot'],
    [searchKey, 'synthetic-search'],
  ]
  const fixture = memoryStorage(entries)
  const storage = providers.createProviderCredentialStorage(fixture.port)
  await storage.migrateLegacyCredentials([
    { providerId: 'provider_a' }, { providerId: 'provider/a' },
    { providerId: 'a.b' }, { providerId: 'a', credentialGroupIds: ['b'] },
    { providerId: 'dot.id' }, { providerId: 'tavily' },
  ], [searchKey])
  for (const [key, value] of entries) {
    assert.equal(fixture.values.get(key), value)
    assert.equal(fixture.calls.some(([operation, candidate]) => operation === 'read' && candidate === key), false)
  }
  assert.equal(await storage.getProviderCredential('provider/a'), null)
  assert.equal(await storage.getProviderCredential('provider_a'), null)
  assert.equal(await storage.getProviderCredential('a.b'), null)
  assert.equal(await storage.getCredentialGroupCredential('a', 'b'), null)
  assert.equal(await storage.getProviderCredential('tavily'), null)
})

test('completed migration prevents subsequently imported identities from claiming leftover legacy keys', async () => {
  const [providers] = await modules
  const fixture = memoryStorage([['islemind.key.imported-provider', 'synthetic-leftover'], [searchKey, 'synthetic-search']])
  const initialStorage = providers.createProviderCredentialStorage(fixture.port)
  await initialStorage.migrateLegacyCredentials([{ providerId: 'original-provider' }], [searchKey])
  const reopenedStorage = providers.createProviderCredentialStorage(fixture.port)
  await reopenedStorage.migrateLegacyCredentials([{ providerId: 'imported-provider' }, { providerId: 'tavily' }], [searchKey], async () => {
    assert.fail('v2 journals must not reread legacy recovery sidecars')
  })
  assert.equal(await reopenedStorage.getProviderCredential('imported-provider'), null)
  assert.equal(await reopenedStorage.getProviderCredential('tavily'), null)
  assert.equal(fixture.values.get('islemind.key.imported-provider'), 'synthetic-leftover')
  assert.equal(fixture.values.get(searchKey), 'synthetic-search')
})

test('an explicitly stored v2 credential wins over the legacy value', async () => {
  const [providers] = await modules
  const key = providers.providerCredentialStorageKey('existing-provider')
  const fixture = memoryStorage([[key, 'synthetic-new'], ['islemind.key.existing-provider', 'synthetic-old']])
  const storage = providers.createProviderCredentialStorage(fixture.port)
  await storage.migrateLegacyCredentials([{ providerId: 'existing-provider' }], [])
  assert.equal(await storage.getProviderCredential('existing-provider'), 'synthetic-new')
  assert.equal(fixture.values.get('islemind.key.existing-provider'), 'synthetic-old')
})

for (const scenario of [
  { name: 'reserved search identity', inventory: [{ providerId: 'tavily' }], slot: { providerId: 'tavily' } },
  { name: 'a new imported identity', inventory: [], slot: { providerId: 'imported-provider' } },
  { name: 'a lossy identity', inventory: [{ providerId: 'audit/a' }], slot: { providerId: 'audit/a' } },
  { name: 'a primary/group collision', inventory: [{ providerId: 'a.b' }, { providerId: 'a', credentialGroupIds: ['b'] }], slot: { providerId: 'a', groupId: 'b' } },
]) {
  test(`unmigrated recovery refuses ${scenario.name} before creating any v2 credential`, async () => {
    const [providers] = await modules
    const fixture = memoryStorage([['islemind.key.existing-provider', 'synthetic-safe'], [searchKey, 'synthetic-search']])
    const storage = providers.createProviderCredentialStorage(fixture.port)
    await assert.rejects(storage.migrateLegacyCredentials(
      [{ providerId: 'existing-provider' }, ...scenario.inventory], [searchKey], async () => [scenario.slot],
    ), { code: 'legacy_recovery_required' })
    assert.equal([...fixture.values.keys()].some(key => key.startsWith('islemind.credentials.v2.')), false)
    assert.equal(fixture.values.get('islemind.key.existing-provider'), 'synthetic-safe')
    assert.equal(fixture.values.get(searchKey), 'synthetic-search')
  })
}

for (const mode of ['write-error', 'verification-mismatch']) {
  test(`migration preserves the source and retries after a ${mode}`, async () => {
    const [providers] = await modules
    const key = providers.providerCredentialStorageKey('existing-provider')
    const fixture = memoryStorage([['islemind.key.existing-provider', 'synthetic-source']])
    fixture.hooks.set = candidate => {
      if (candidate !== key) return
      if (mode === 'write-error') throw new Error('synthetic-platform-detail')
      return false
    }
    const storage = providers.createProviderCredentialStorage(fixture.port)
    await assert.rejects(storage.migrateLegacyCredentials([{ providerId: 'existing-provider' }], []), error => {
      assert.equal(error.code, mode === 'write-error' ? 'write_failed' : 'verification_failed')
      assert.doesNotMatch(String(error), /synthetic-source|synthetic-platform-detail/)
      return true
    })
    assert.equal(fixture.values.get('islemind.key.existing-provider'), 'synthetic-source')
    assert.equal(fixture.values.has(key), false)
    assert.equal(fixture.values.has(migrationKey), false)
    fixture.hooks.set = undefined
    await storage.migrateLegacyCredentials([{ providerId: 'existing-provider' }], [])
    assert.equal(await storage.getProviderCredential('existing-provider'), 'synthetic-source')
    assert.equal(fixture.values.has('islemind.key.existing-provider'), false)
  })
}

for (const mode of ['delete-error', 'delete-verification-mismatch']) {
  test(`migration retains the verified copy and recovers after a ${mode}`, async () => {
    const [providers] = await modules
    const legacyKey = 'islemind.key.existing-provider'
    const fixture = memoryStorage([[legacyKey, 'synthetic-source']])
    fixture.hooks.remove = candidate => {
      if (candidate !== legacyKey) return
      if (mode === 'delete-error') throw new Error('synthetic-delete-detail')
      return false
    }
    const storage = providers.createProviderCredentialStorage(fixture.port)
    await assert.rejects(storage.migrateLegacyCredentials([{ providerId: 'existing-provider' }], []), {
      code: mode === 'delete-error' ? 'delete_failed' : 'verification_failed',
    })
    assert.equal(await storage.getProviderCredential('existing-provider'), 'synthetic-source')
    assert.equal(fixture.values.get(legacyKey), 'synthetic-source')
    assert.equal(fixture.values.has(migrationKey), false)
    fixture.hooks.remove = undefined
    const reopenedStorage = providers.createProviderCredentialStorage(fixture.port)
    await reopenedStorage.migrateLegacyCredentials([{ providerId: 'existing-provider' }], [])
    assert.equal(fixture.values.has(legacyKey), false)
    assert.equal(await reopenedStorage.getProviderCredential('existing-provider'), 'synthetic-source')
  })
}

test('v2 mutations preserve metadata rollback and current-credential checks', async () => {
  const [providers, secure] = await modules
  const fixture = memoryStorage([[searchKey, 'synthetic-search']])
  const storage = providers.createProviderCredentialStorage(secure.createVerifiedSecureKeyValueStorage(fixture.port))
  await storage.setProviderCredential('audit/a', 'synthetic-old')
  const metadataFailure = new Error('synthetic-metadata-failure')
  await assert.rejects(storage.applyMutations([
    { providerId: 'audit/a', credential: 'synthetic-new' },
    { providerId: 'audit:a', credential: 'synthetic-other' },
  ], { commitMetadata() { throw metadataFailure } }), error => error === metadataFailure)
  assert.equal(await storage.getProviderCredential('audit/a'), 'synthetic-old')
  assert.equal(await storage.getProviderCredential('audit:a'), null)
  let executed = 0
  await storage.runIfCredentialCurrent({ providerId: 'audit:a' }, 'synthetic-old', async () => { executed++ })
  await storage.runIfCredentialCurrent({ providerId: 'audit/a' }, 'synthetic-old', async () => { executed++ })
  assert.equal(executed, 1)
  assert.equal(fixture.values.get(searchKey), 'synthetic-search')
})

// Exercise the production bootstrap guard and recovery coordinator as well as
// the real durable journal store. Only unrelated UI/database services are
// replaced through module imports; application recovery functions are unchanged.
const recoveryFixtureRegistry = new Map()
const registrySymbol = Symbol.for('islemind.credential-recovery-test-fixtures')
globalThis[registrySymbol] = recoveryFixtureRegistry
let recoveryFixtureSequence = 0
function stubModule(id, values) {
  recoveryFixtureRegistry.set(id, values)
  const javascript = Object.keys(values).map(name => `export const ${name} = globalThis[Symbol.for('islemind.credential-recovery-test-fixtures')].get(${JSON.stringify(id)})[${JSON.stringify(name)}]`).join('\n')
  return `data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`
}

async function productionRecoveryFixture() {
  const [providers, secure] = await modules
  const { UsageRecordRepositoryDataError } = await loadTypeScript('src/modules/diagnostics/contracts.ts')
  const fixtureId = ++recoveryFixtureSequence
  const fixtureKeys = []
  const stub = (specifier, values) => {
    const id = `${fixtureId}:${specifier}`
    fixtureKeys.push(id)
    return stubModule(id, values)
  }
  const result = await loadTypeScript('src/core/result.ts')
  const core = await loadTypeScript('src/core/portableImportRecovery.ts', { './result': stub('result', result) })
  const coreUrl = stub('@/core', core)
  const storageModule = await loadTypeScript('src/platform/storage/portableImportRecoveryStore.ts', { '@/core': coreUrl })
  const records = new Map()
  const recoveryStore = storageModule.createAsyncStoragePortableImportRecoveryStore({
    storage: {
      getItem: async key => records.get(key) ?? null,
      setItem: async (key, value) => { records.set(key, value) },
      removeItem: async key => { records.delete(key) },
    },
    digest: async text => `sha256:${createHash('sha256').update(text).digest('hex')}`,
  })
  const secrets = memoryStorage()
  const secureStorage = secure.createVerifiedSecureKeyValueStorage(secrets.port)
  const credentials = providers.createProviderCredentialStorage(secureStorage)
  const state = { pending: false, refreshed: 0 }
  const noop = () => undefined
  const conflict = class extends Error {}
  const services = {
    '@/platform/storage': { createAsyncStoragePortableImportRecoveryStore: () => recoveryStore,
      createExpoSqliteDatabaseProvider: noop, createSqlitePortableImportRecoveryBlobStorage: noop },
    '@/modules/conversations': { isMessageResponseActive: () => false,
      sameConversationReplacementSnapshot: (left, right) => JSON.stringify(left) === JSON.stringify(right) },
    '@/modules/knowledge': { KnowledgeSnapshotConflictError: conflict },
    '@/modules/data-management': { PortableImportRecoveryPendingError: conflict },
    '@/modules/tasks': { readSqliteAgentTaskRevisionPins: () => {
      throw new Error('Unexpected task revision read in credential recovery fixture')
    } },
    '@/modules/diagnostics': { LEGACY_USAGE_PORTABLE_SNAPSHOT_SCHEMA: 'legacy', USAGE_PORTABLE_SNAPSHOT_SCHEMA: 'current',
      parseUsagePortableSnapshot: noop, sameUsagePortableSnapshot: () => {
        throw new Error('Unexpected usage snapshot comparison in credential recovery fixture')
      }, UsageRecordRepositoryDataError, UsageSnapshotConflictError: conflict },
    '@/modules/providers': { providerDeploymentEndpointKey: () => '', retireProviderEndpointRetryState: noop },
    './conversationPersistence': { conversationPersistence: { loadReplacementSnapshot: async () => [] } },
    './knowledgeRepository': { knowledgeRepository: {}, replaceKnowledgeContextSnapshot: noop },
    './knowledgePortableSnapshot': { portableKnowledgeSnapshot: {} },
    './secureCredentialStorage': { KNOWN_SEARCH_SECURE_KEYS: [searchKey], OBSERVABILITY_SINK_API_KEY: 'islemind.key.observability-sink',
      providerCredentialStorage: credentials, secureKeyValueStorage: secureStorage },
    './providerHealthRepository': { removeProviderHealthRecordsByProviderId: noop },
    './providerCompactStateRepository': { clearAllCompactStates: noop },
    './providerCompactUsage': { clearCompactUsageRecords: noop },
    './tavernWorkspace': { cleanupPortableTavernWorkspaceBackup: noop, importPortableTavernWorkspaceState: noop,
      matchesTavernRestoreSourceRevision: async () => { throw new Error('Unexpected tavern revision check in credential recovery fixture') },
      resolvePortableTavernWorkspaceBackupId: noop, restorePortableTavernWorkspaceBackup: noop },
    '@/platform/native/runtimeLog': { clearRuntimeLog: noop },
    './usageStatisticsRuntime': { usagePortableSnapshotRepository: {} },
    '@/modules/documents': { DocumentConflictError: conflict, matchesSavedDocumentRevisions: noop, parseSavedDocuments: noop },
    './documentLibrary': { documentLibrary: {} },
    '@/modules/assistant-runtime': { createSqliteAssistantRunPersistence: () => ({}), parseAgentDefinitions: noop, AgentDefinitionConflictError: conflict },
    './agentDefinitionRepository': { agentDefinitionRepository: {} },
    '@/services/runtimeHealthLog': { logStorageOperationFailure: noop },
    '@/services/chatStreamLifecycle': { listActiveStreamConversationIds: () => [] },
    '@/presentation/features/conversations/conversationStorePersistenceCommand': {
      isConversationStorePersistenceBound: () => false, isConversationStoreRestoreBlocked: () => false,
      notifyConversationEditorInvalidation: noop,
      withConversationStoreRestore: work => work({ pending: false, setPending: noop }),
    },
    '@/store/settingsStore': { withSettingsRestore: work => work({ pending: state.pending,
      refresh: async () => { state.refreshed++ }, setPending: pending => { state.pending = pending } }) },
    './providerModelAvailabilityRuntime': { providerModelAvailabilityRuntime: { withAllMutation: work => work() } },
  }
  const imports = Object.fromEntries(Object.entries(services).map(([specifier, values]) => [specifier, stub(specifier, values)]))
  imports['@/core'] = coreUrl
  const recovery = await loadTypeScript('src/bootstrap/portableImportRecovery.ts', imports)
  return { core, recovery, recoveryStore, records, secrets, credentials, state,
    envelopeKey: storageModule.PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY,
    dispose() { for (const key of fixtureKeys) recoveryFixtureRegistry.delete(key) } }
}

async function seedLegacyRecovery(fixture, sourceId, secureProviderId = sourceId) {
  const { recoveryStore: store, core, secrets, records } = fixture
  const providerRecord = '@islemind/providers'
  const source = JSON.stringify([{ id: sourceId }])
  const target = JSON.stringify([{ id: 'tavily', enabled: false, baseUrl: 'https://synthetic-import.invalid' }])
  records.set(providerRecord, target)
  const operationId = 'synthetic-legacy-recovery'
  const sourceRef = `islemind.recovery.portable-import.v1.${operationId}.0.source`
  const targetRef = `islemind.recovery.portable-import.v1.${operationId}.0.target`
  const sourceRaw = 'islemind.portable-import-secret.v1:value:synthetic-legacy-secret'
  const targetRaw = 'islemind.portable-import-secret.v1:null'
  secrets.values.set(sourceRef, sourceRaw)
  secrets.values.set(targetRef, targetRaw)
  secrets.values.set(`islemind.key.${sourceId.replace(/[^a-zA-Z0-9._-]/g, '_')}`, 'synthetic-legacy-secret')
  secrets.values.set(searchKey, 'synthetic-search-secret')
  const backups = [
    ['workspaces', { schema: 'islemind.portable-import-workspaces.v1', operationId, selected: false,
      backupId: '', entries: [], activeScopeLinks: {}, conversationIds: [] }],
    ['application_records', { schema: 'islemind.portable-import-application-records.v1', operationId,
      records: ['@islemind/settings', providerRecord, '@islemind/skills', '@islemind/mcp-servers', '@islemind/language-source']
        .map(key => ({ key, source: key === providerRecord ? source : null, target: key === providerRecord ? target : null })) }],
    ['conversations', { schema: 'islemind.portable-import-conversations.v1', operationId, source: [], target: [] }],
    ['secure_state', { schema: 'islemind.portable-import-secure-manifest.v1', operationId, items: [{
      kind: 'provider', providerId: secureProviderId, sourceRef, targetRef,
      sourceDigest: await store.digest(sourceRaw), targetDigest: await store.digest(targetRaw),
    }] }],
    ['knowledge', { schema: 'islemind.portable-import-knowledge.v1', operationId,
      source: { memories: [], documents: [], chunks: [] }, target: { memories: [], documents: [], chunks: [] } }],
  ]
  let envelope = core.createPortableImportRecoveryEnvelope({ operationId, sourceDigest: await store.digest('synthetic-import'),
    participants: backups.map(([id]) => id), now: 1 })
  for (const [id, backup] of backups) {
    const raw = JSON.stringify(backup)
    await store.createBlob(operationId, id, raw)
    envelope = core.markPortableImportParticipantPrepared(envelope, id, await store.digest(raw), 1)
  }
  envelope = core.markPortableImportPrepared(envelope, 1)
  for (let index = 0; index <= 3; index++) {
    envelope = core.beginPortableImportParticipant(envelope, index, 1)
    if (index < 3) envelope = core.completePortableImportParticipant(envelope, index, 1)
  }
  await store.writeEnvelope(core.requirePortableImportRollback(envelope, 3, 1), null)
}

test('the production guard recovers a trusted legacy journal from its source inventory', async () => {
  const fixture = await productionRecoveryFixture()
  try {
    await seedLegacyRecovery(fixture, 'existing-provider')
    assert.deepEqual(await fixture.recovery.recoverInterruptedPortableImport(), { status: 'restored' })
    assert.equal(await fixture.credentials.getProviderCredential('existing-provider'), 'synthetic-legacy-secret')
    assert.equal(await fixture.credentials.getProviderCredential('tavily'), null)
    assert.deepEqual(JSON.parse(fixture.records.get('@islemind/providers')), [{ id: 'existing-provider' }])
    assert.equal(fixture.secrets.values.get(searchKey), 'synthetic-search-secret')
    assert.equal(fixture.records.has(fixture.envelopeKey), false)
    assert.equal(fixture.state.pending, false)
    assert.equal(fixture.state.refreshed, 1)
  } finally { fixture.dispose() }
})

test('invalid legacy metadata leaves old keys unclaimed without preventing a later metadata repair', async () => {
  const fixture = await productionRecoveryFixture()
  try {
    fixture.records.set('@islemind/providers', JSON.stringify([{ name: 'Legacy row without an identity' }]))
    fixture.secrets.values.set('islemind.key.original-provider', 'synthetic-leftover')
    assert.deepEqual(await fixture.recovery.recoverInterruptedPortableImport(), { status: 'none' })
    fixture.records.set('@islemind/providers', JSON.stringify([{ id: 'original-provider' }]))
    assert.deepEqual(await fixture.recovery.recoverInterruptedPortableImport(), { status: 'none' })
    assert.equal(await fixture.credentials.getProviderCredential('original-provider'), null)
    assert.equal(fixture.secrets.values.get('islemind.key.original-provider'), 'synthetic-leftover')
  } finally { fixture.dispose() }
})

for (const [sourceId, secureProviderId] of [['existing-provider', 'tavily'], ['audit/a', 'audit/a']]) {
  test(`the production guard retains an ambiguous legacy journal and blocks edits: ${secureProviderId}`, async () => {
    const fixture = await productionRecoveryFixture()
    try {
      await seedLegacyRecovery(fixture, sourceId, secureProviderId)
      const before = fixture.records.get(fixture.envelopeKey)
      await assert.rejects(fixture.recovery.recoverInterruptedPortableImport(), { code: 'legacy_recovery_required' })
      assert.equal(fixture.records.get(fixture.envelopeKey), before)
      assert.equal([...fixture.secrets.values.keys()].some(key => key.startsWith('islemind.credentials.v2.')), false)
      assert.equal(fixture.secrets.values.get(searchKey), 'synthetic-search-secret')
      assert.equal(fixture.state.pending, true)
      assert.equal(fixture.state.refreshed, 0)
    } finally { fixture.dispose() }
  })
}

const modelRoot = 'file:///owned/islemind-models/'
const model = {
  id: 'owned-model', name: 'Synthetic model', sizeBytes: 1, downloadBaseUrl: 'https://fixture.invalid',
  files: [{ path: 'model.onnx', bytes: 1, sha256: 'f'.repeat(64) }],
}
const finalDirectory = `${modelRoot}${model.id}/`
const temporaryDirectory = `${modelRoot}${model.id}.tmp-42/`
const backupDirectory = `${modelRoot}${model.id}.bak-42/`

function memoryFiles(hasOld = true) {
  const values = new Map([[modelRoot, { directory: true }]])
  if (hasOld) {
    values.set(finalDirectory, { directory: true })
    values.set(`${finalDirectory}model.onnx`, { content: 'synthetic-old', size: 1 })
  }
  const hooks = {}
  const operations = []
  function check(signal) {
    if (signal?.aborted) throw Object.assign(new Error('Synthetic cancellation'), { name: 'AbortError' })
  }
  function info(uri) { return { exists: values.has(uri), size: values.get(uri)?.size ?? 0 } }
  const port = {
    async ensureDirectory(uri, signal) {
      check(signal)
      if (!values.has(uri)) values.set(uri, { directory: true })
    },
    async listDirectory(uri, signal) {
      check(signal)
      return [...new Set([...values.keys()].filter(key => key.startsWith(uri) && key !== uri)
        .map(key => key.slice(uri.length).split('/')[0]))]
    },
    async getInfo(uri, signal) {
      check(signal)
      const result = info(uri)
      await hooks.afterInfo?.(uri)
      return result
    },
    async delete(uri, signal) {
      check(signal)
      operations.push(['delete', uri])
      await hooks.beforeDelete?.(uri)
      for (const key of values.keys()) if (key === uri || key.startsWith(uri.endsWith('/') ? uri : `${uri}/`)) values.delete(key)
    },
    async move(from, to, signal) {
      check(signal)
      operations.push(['move', from, to])
      await hooks.beforeMove?.(from, to)
      assert.equal(values.has(from), true, 'source directory exists')
      assert.equal(values.has(to), false, 'destination directory does not exist')
      const moved = [...values.entries()].filter(([key]) => key === from || key.startsWith(from))
      for (const [key, value] of moved) { values.delete(key); values.set(to + key.slice(from.length), value) }
      await hooks.afterMove?.(from, to)
    },
    async download(_url, uri, progress, signal) {
      check(signal)
      values.set(uri, { content: 'synthetic-new', size: 1, sha256: model.files[0].sha256 })
      progress(1)
      return { status: 200 }
    },
    async sha256File(uri, signal) { check(signal); return values.get(uri)?.sha256 },
  }
  return { values, hooks, operations, port }
}

async function installFixture(fixture, signal) {
  const [, , installers] = await modules
  const installer = installers.createLocalModelArtifactInstaller(fixture.port, { now: () => 42 })
  return { installer, installing: installer.install(model, { rootDirectory: modelRoot, signal }) }
}

function assertOldModel(fixture) {
  assert.equal(fixture.values.get(`${finalDirectory}model.onnx`)?.content, 'synthetic-old')
  assert.equal(fixture.values.has(backupDirectory), false)
}

test('a failed first backup move does not delete the installed model', async () => {
  const fixture = memoryFiles()
  fixture.hooks.beforeMove = from => { if (from === finalDirectory) throw new Error('Synthetic backup move failure') }
  const { installing } = await installFixture(fixture)
  await assert.rejects(installing, /Synthetic backup move failure/)
  assertOldModel(fixture)
  assert.equal(fixture.operations.some(([operation, uri]) => operation === 'delete' && uri === finalDirectory), false)
  assert.equal(fixture.values.has(temporaryDirectory), false)
})

test('cancellation between reading the old installation and backing it up preserves it', async () => {
  const fixture = memoryFiles()
  const controller = new AbortController()
  fixture.hooks.afterInfo = uri => { if (uri === finalDirectory) controller.abort() }
  const { installing } = await installFixture(fixture, controller.signal)
  await assert.rejects(installing, { name: 'AbortError' })
  assertOldModel(fixture)
  assert.equal(fixture.operations.some(([operation, uri]) => operation === 'delete' && uri === finalDirectory), false)
})

test('a failed staged-directory move restores the old installation', async () => {
  const fixture = memoryFiles()
  fixture.hooks.beforeMove = from => { if (from === temporaryDirectory) throw new Error('Synthetic installation move failure') }
  const { installing } = await installFixture(fixture)
  await assert.rejects(installing, /Synthetic installation move failure/)
  assertOldModel(fixture)
  assert.equal(fixture.values.has(temporaryDirectory), false)
})

test('cancellation after backing up restores the old installation without the cancelled signal', async () => {
  const fixture = memoryFiles()
  const controller = new AbortController()
  fixture.hooks.afterMove = from => { if (from === finalDirectory) controller.abort() }
  const { installing } = await installFixture(fixture, controller.signal)
  await assert.rejects(installing, { name: 'AbortError' })
  assertOldModel(fixture)
})

test('cancellation after installing removes only the new directory and restores the backup', async () => {
  const fixture = memoryFiles()
  const controller = new AbortController()
  fixture.hooks.afterMove = from => { if (from === temporaryDirectory) controller.abort() }
  const { installing } = await installFixture(fixture, controller.signal)
  await assert.rejects(installing, { name: 'AbortError' })
  assertOldModel(fixture)
  assert.equal(fixture.operations.filter(([operation, uri]) => operation === 'delete' && uri === finalDirectory).length, 1)
})

test('a failed restoration retains its backup and later stale cleanup preserves the only copy', async () => {
  const fixture = memoryFiles()
  fixture.hooks.beforeMove = from => {
    if (from === temporaryDirectory) throw new Error('Synthetic installation failure')
    if (from === backupDirectory) throw new Error('Synthetic restoration failure')
  }
  const { installer, installing } = await installFixture(fixture)
  await assert.rejects(installing, error => error instanceof AggregateError && error.errors.length === 2)
  assert.equal(fixture.values.has(finalDirectory), false)
  assert.equal(fixture.values.get(`${backupDirectory}model.onnx`)?.content, 'synthetic-old')
  fixture.hooks.beforeMove = undefined
  await installer.cleanupStaleDirectories(model.id, modelRoot)
  assert.equal(fixture.values.get(`${backupDirectory}model.onnx`)?.content, 'synthetic-old')
  assert.equal(fixture.operations.some(([operation, uri]) => operation === 'delete' && uri.replace(/\/$/, '') === backupDirectory.replace(/\/$/, '')), false)
})

test('a backup cleanup failure after commit keeps the new installation and reports success', async () => {
  const fixture = memoryFiles()
  fixture.hooks.beforeDelete = uri => { if (uri === backupDirectory) throw new Error('Synthetic cleanup failure') }
  const { installing } = await installFixture(fixture)
  assert.equal((await installing).directoryUri, finalDirectory)
  assert.equal(fixture.values.get(`${finalDirectory}model.onnx`)?.content, 'synthetic-new')
  assert.equal(fixture.values.get(`${backupDirectory}model.onnx`)?.content, 'synthetic-old')
})

test('successful replacement deletes its backup only after the verified model is installed', async () => {
  const fixture = memoryFiles()
  fixture.hooks.beforeDelete = uri => {
    if (uri === backupDirectory) assert.equal(fixture.values.get(`${finalDirectory}model.onnx`)?.content, 'synthetic-new')
  }
  const { installing } = await installFixture(fixture)
  assert.equal((await installing).bytes, 1)
  assert.equal(fixture.values.get(`${finalDirectory}model.onnx`)?.content, 'synthetic-new')
  assert.equal(fixture.values.has(backupDirectory), false)
  assert.equal(fixture.values.has(temporaryDirectory), false)
})

test('initial model installation succeeds without a previous installation', async () => {
  const fixture = memoryFiles(false)
  const { installing } = await installFixture(fixture)
  assert.equal((await installing).sha256['model.onnx'], model.files[0].sha256)
  assert.equal(fixture.values.get(`${finalDirectory}model.onnx`)?.content, 'synthetic-new')
})

test('an explicit model deletion also discards its recoverable backup and temporary directories', async () => {
  const [, , installers] = await modules
  const fixture = memoryFiles(false)
  fixture.values.set(backupDirectory, { directory: true })
  fixture.values.set(`${backupDirectory}model.onnx`, { content: 'synthetic-old', size: 1 })
  fixture.values.set(temporaryDirectory, { directory: true })
  fixture.values.set(`${modelRoot}unrelated-model.bak-42/`, { directory: true })
  const installer = installers.createLocalModelArtifactInstaller(fixture.port)
  await installer.deleteInstalledModel(model.id, modelRoot)
  assert.equal(fixture.values.has(backupDirectory), false)
  assert.equal(fixture.values.has(temporaryDirectory), false)
  assert.equal(fixture.values.has(`${modelRoot}unrelated-model.bak-42/`), true)
})
