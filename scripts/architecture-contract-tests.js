const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { Database } = require('bun:sqlite')
const { mock } = require('bun:test')

// The host suite uses injected ports. Supply Platform without loading React Native's Flow entry.
mock.module('react-native', () => ({ Platform: { OS: 'web' } }))

async function main() {
  const core = await import('../src/core/index.ts')
  const runtimeModule = await import('../src/modules/assistant-runtime/index.ts')
  const storeModule = await import('../src/modules/assistant-runtime/testing/inMemoryRunStore.ts')
  const knowledgeModule = await import('../src/modules/knowledge/index.ts')
  const integrationsModule = await import('../src/modules/integrations/index.ts')
  const providerModule = await import('../src/modules/providers/index.ts')
  const settingsModule = await import('../src/modules/settings/index.ts')
  const conversationModule = await import('../src/modules/conversations/index.ts')
  const tasksModule = await import('../src/modules/tasks/index.ts')
  const taskStoreModule = await import('../src/modules/tasks/testing/inMemoryTaskStore.ts')
  const storageModule = await import('../src/platform/storage/index.ts')
  const applicationRecordBootstrapModule = await import('../src/bootstrap/applicationDataRecordRuntime.ts')
  const workspaceModule = await import('../src/modules/workspaces/index.ts')
  const dataManagementModule = await import('../src/modules/data-management/index.ts')
  const portableDataCommandModule = await import('../src/presentation/features/settings/portableDataCommand.ts')
  const conversationSkillCommandModule = await import('../src/presentation/features/conversations/conversationSkillCommand.ts')
  const conversationStorePersistenceCommandModule = await import('../src/presentation/features/conversations/conversationStorePersistenceCommand.ts')
  const settingsStorePersistenceCommandModule = await import('../src/presentation/features/settings/settingsStorePersistenceCommand.ts')
  const workspaceReviewControllerModule = await import('../src/presentation/features/conversations/chatWorkspaceReviewController.ts')
  const bootstrapModule = await import('../src/bootstrap/providerRuntime.ts')
  const modelOperationBootstrap = await import('../src/bootstrap/conversationModelOperationRuntime.ts')

  await testKnowledgeLocalSourceReader(knowledgeModule)

  await testSuccessfulRun(core, runtimeModule, storeModule, providerModule)
  await testModelOperationResumeLifecycle(core, runtimeModule, storeModule, providerModule)
  await testBootstrapModelOperationParity(
    core,
    runtimeModule,
    storeModule,
    providerModule,
    integrationsModule,
    tasksModule,
    taskStoreModule,
    modelOperationBootstrap,
  )
  await testBootstrapInternalModelOperationChatAdmission(
    core,
    integrationsModule,
    modelOperationBootstrap,
  )
  await testBootstrapModelOperationConfirmation(
    core,
    runtimeModule,
    storeModule,
    providerModule,
    integrationsModule,
    tasksModule,
    taskStoreModule,
    modelOperationBootstrap,
  )
  await testModelOperationTurnRuntimeBoundaries(runtimeModule)
  await testProviderFailure(core, runtimeModule, storeModule, providerModule)
  await testOutputLimit(core, runtimeModule, storeModule, providerModule)
  await testCancellation(core, runtimeModule, storeModule, providerModule)
  await testExternalCancellation(core, runtimeModule, storeModule, providerModule)
  await testRestartRecovery(core, runtimeModule, storeModule, providerModule)
  await testRichContinuationRecoveryIdentity(core, runtimeModule, storeModule, providerModule, bootstrapModule)
  await testProviderFallback(core, providerModule)
  await testRuntimeProviderFallbackRoute(core, runtimeModule, storeModule, providerModule)
  await testMalformedProviderContinuationEvent(core, runtimeModule, storeModule, providerModule)
  await testProviderRuntimeAdapter(core, bootstrapModule)
  testSameProviderFallbackResolver(core, providerModule)
  testProviderHealthPolicy(providerModule)
  testProviderCredentialPolicy(providerModule)
  testProviderHeaderPolicy(providerModule)
  await testProviderTransportPolicy(providerModule)
  testProviderAttachmentPolicy(providerModule)
  testProviderNativeSearchPolicy(providerModule)
  testToolPermissionPolicy(integrationsModule)
  await testConversationToolCatalog(integrationsModule)
  await testSqliteBuiltInWorkspaceFilePort(integrationsModule)
  await testAssistantConversationWorkspaceWritebackRecovery(runtimeModule)
  await testTavernChatWorkspaceWritebackResolver(workspaceModule)
  assert.equal(workspaceModule.createTavernKeyValueToSqliteMigration, undefined, 'Workspaces removes the key-value-to-SQLite migration use case')
  assert.equal(workspaceModule.createTavernKeyValueMigrationStateAdapter, undefined, 'Workspaces removes migration marker storage')
  assert.equal(workspaceModule.createKeyValueTavernKeyValueToSqliteMigrationSourcePort, undefined, 'Workspaces removes the legacy migration source port')
  assert.equal(workspaceModule.createSqliteTavernKeyValueToSqliteMigrationTargetPort, undefined, 'Workspaces removes the legacy migration target port')
  await testPortableTavernWorkspaceImportWithConcreteRepositories(workspaceModule)
  await testTavernWorkspaceCapacity(workspaceModule)
  await testChatWorkspaceReviewRuntimeAndSqlitePort(workspaceModule)
  await testChatWorkspaceReviewController(workspaceModule, workspaceReviewControllerModule)
  await testSqliteTavernChatWorkspaceWriteback(workspaceModule)
  testKnowledgeScope(knowledgeModule)
  testMemoryCandidatePolicy(knowledgeModule)
  await testMemoryCandidatePersistence(knowledgeModule)
  await testMemoryCandidateScopePersistence(knowledgeModule)
  await testMemoryExtraction(knowledgeModule)
  testAssistantConversationDetachedWorkRegistry(runtimeModule)
  await testConversationMemoryExtractionRuntime(knowledgeModule)
  await testSqliteKnowledgeRepository(knowledgeModule)
  await testStructuredMemoryRepositorySemantics(knowledgeModule)
  await testMemorySearchAndImportBoundaries(knowledgeModule)
  await testStructuredMemoryMigrationDeduplicates(knowledgeModule)
  await testKnowledgeRagReplayMigrationCoexistence(knowledgeModule)
  await testMultilingualFtsMigrationRecovery(knowledgeModule)
  await testKnowledgeDocumentImportUseCase(knowledgeModule)
  await testKnowledgeDocumentImporter(knowledgeModule)
  await testKnowledgeRetrievalUseCase(knowledgeModule)
  await testKnowledgeIndexedSearchPort(knowledgeModule)
  await testSqliteKnowledgeHybridIndex(knowledgeModule)
  await testKnowledgePagedSearchSafety(knowledgeModule)
  await testKnowledgeIndexWriteIsolation(knowledgeModule)
  await testSqliteKnowledgeColbertIndex(knowledgeModule)
  await testSqliteKnowledgeAgenticIndex(knowledgeModule)
  testKnowledgeCandidateFusion(knowledgeModule)
  testKnowledgeReranking(knowledgeModule)
  await testKnowledgeContextRetriever(knowledgeModule)
  testSqliteWebPersistenceContract()
  await testSqliteConnectionTransactions()
  await testApplicationRecordStoragePort(storageModule)
  await testApplicationDataRecordRuntime(applicationRecordBootstrapModule)
  await testSettingsStorePersistence(settingsModule, providerModule, settingsStorePersistenceCommandModule)
  await testConversationSkillApplication(conversationModule, conversationSkillCommandModule)
  await testConversationStorePersistencePort(conversationStorePersistenceCommandModule)
  await testConversationPagination(conversationModule)
  await testConversationReplacementTransaction(conversationModule, runtimeModule)
  await testPortableDataPayloadRuntime(dataManagementModule)
  await testPortableDataResetRuntime(dataManagementModule)
  await testPortableDataApplication(dataManagementModule, portableDataCommandModule)
  testPortableImportRecoveryContract(core, storageModule)
  testWorkspacePolicy(workspaceModule)
  testTavernSnapshotPolicy(workspaceModule)

  console.log('Architecture contract tests passed')
}

async function testConversationStorePersistencePort(commandModule) {
  const conversation = Object.freeze({
    id: 'conversation-store-fixture',
    title: 'Conversation store fixture',
    providerId: 'provider-fixture',
    model: 'model-fixture',
    providerModelMode: 'inherited',
    systemPrompt: '',
    temperature: 0.7,
    maxTokens: 512,
    messages: [],
    createdAt: 10,
    updatedAt: 20,
  })
  const records = Object.freeze([conversation])
  const page = Object.freeze({ rows: [{ id: conversation.id, title: conversation.title, updatedAt: 20, preview: '' }], hasMore: false })
  const calls = []
  const persistence = {
    async loadHistoryPage(input) {
      calls.push(['load-history-page', input])
      return page
    },
    async loadRecord(value) {
      calls.push(['load-record', value])
      return value === conversation.id ? conversation : undefined
    },
    async saveRecord(value) {
      calls.push(['save-record', value])
    },
    async deleteRecord(value) {
      calls.push(['delete-record', value])
    },
    async replaceRecords(value) {
      calls.push(['replace-records', value])
    },
    async readActiveSelection() {
      calls.push(['read-active-selection'])
      return conversation.id
    },
    async writeActiveSelection(value) {
      calls.push(['write-active-selection', value])
    },
  }

  assert.throws(
    () => commandModule.loadConversationHistoryPage(),
    new RegExp(commandModule.CONVERSATION_STORE_PERSISTENCE_UNINITIALIZED_ERROR),
    'conversation-store presentation reads fail closed before bootstrap binding',
  )
  commandModule.bindConversationStorePersistence(persistence)
  commandModule.bindConversationStorePersistence(persistence)
  const historyInput = { cursor: '20:another-conversation', limit: 2 }
  assert.equal(await commandModule.loadConversationHistoryPage(historyInput), page, 'conversation-store binding exposes lightweight pages without widening them')
  assert.equal(await commandModule.loadConversationRecord(conversation.id), conversation, 'conversation-store binding loads an addressed record')
  assert.equal(await commandModule.readActiveConversationSelection(), conversation.id, 'conversation-store binding preserves active selection')
  await commandModule.saveConversationRecord(conversation)
  await commandModule.deleteConversationRecord(conversation.id)
  await commandModule.replaceConversationRecords(records)
  await commandModule.writeActiveConversationSelection(null)
  assert.deepEqual(calls, [
    ['load-history-page', historyInput],
    ['load-record', conversation.id],
    ['read-active-selection'],
    ['save-record', conversation],
    ['delete-record', conversation.id],
    ['replace-records', records],
    ['write-active-selection', null],
  ], 'conversation-store commands delegate exact values without hidden projection')
  assert.throws(
    () => commandModule.bindConversationStorePersistence({ ...persistence }),
    new RegExp(commandModule.CONVERSATION_STORE_PERSISTENCE_ALREADY_BOUND_ERROR),
    'conversation-store binding rejects competing persistence authority',
  )
  commandModule.releaseConversationStorePersistence(persistence)
  assert.throws(
    () => commandModule.readActiveConversationSelection(),
    new RegExp(commandModule.CONVERSATION_STORE_PERSISTENCE_UNINITIALIZED_ERROR),
    'conversation-store presentation reads fail closed after exact release',
  )
}

async function testConversationPagination(conversationModule) {
  const database = new Database(':memory:')
  try {
    const repository = conversationModule.createSqliteConversationRepository(createBunSqliteProvider(database))
    const conversations = Array.from({ length: 101 }, (_, index) => ({
      id: `conversation-page-${String(index).padStart(3, '0')}`,
      title: `Conversation ${index}`,
      providerId: 'provider-fixture',
      model: 'model-fixture',
      providerModelMode: 'inherited',
      systemPrompt: '',
      temperature: 0.7,
      maxTokens: 512,
      messages: index === 100
        ? [{ id: 'addressed-message', role: 'user', content: 'Addressed conversation', timestamp: 1 }]
        : [],
      createdAt: 10,
      updatedAt: 20,
    }))

    await repository.replaceAll(conversations)
    const firstPage = await repository.loadPage({ limit: 2 })
    assert.deepEqual(
      firstPage.conversations.map((conversation) => conversation.id),
      ['conversation-page-000', 'conversation-page-001'],
      'conversation pages use updatedAt descending and id ascending keyset order',
    )
    assert.equal(firstPage.hasMore, true, 'conversation pages report remaining records')
    assert.ok(firstPage.nextCursor, 'conversation pages expose a cursor only when more records exist')

    const secondPage = await repository.loadPage({ cursor: firstPage.nextCursor, limit: 2 })
    assert.deepEqual(
      secondPage.conversations.map((conversation) => conversation.id),
      ['conversation-page-002', 'conversation-page-003'],
      'conversation cursors advance without repeating the previous page',
    )
    const history = await repository.loadHistoryPage({ cursor: firstPage.nextCursor, limit: 2 })
    assert.deepEqual(history, {
      rows: secondPage.conversations.map(({ id, title, updatedAt }) => ({ id, title, updatedAt, preview: '' })),
      hasMore: secondPage.hasMore,
      nextCursor: secondPage.nextCursor,
    }, 'history shares the repository cursor but does not return hydrated conversations')

    const boundedPage = await repository.loadPage({ limit: 1000 })
    assert.equal(boundedPage.conversations.length, 100, 'conversation page size is capped at the repository maximum')
    assert.equal(boundedPage.hasMore, true, 'a capped page retains a cursor for the remaining record')

    const addressed = await repository.loadRecord('conversation-page-100')
    assert.equal(addressed?.messages[0]?.content, 'Addressed conversation', 'addressed conversation reads retain the complete message list')
    await assert.rejects(
      repository.loadPage({ cursor: 'malformed-cursor' }),
      /persisted conversation record is invalid/i,
      'malformed conversation cursors fail closed',
    )
  } finally {
    database.close()
  }
}

async function testConversationReplacementTransaction(conversationModule, runtimeModule) {
  const database = new Database(':memory:')
  try {
    const provider = createBunSqliteProvider(database)
    const conversations = conversationModule.createSqliteConversationRepository(provider)
    const runs = runtimeModule.createSqliteAssistantRunPersistence(provider)
    const chat = {
      id: 'replacement-chat', title: 'Source', providerId: 'fixture', model: 'fixture',
      systemPrompt: '', temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 2,
      messages: [{ id: 'answer', role: 'assistant', content: 'Source answer', timestamp: 2 }],
    }
    const runId = 'replacement-run'
    await conversations.replaceAll([chat])
    await runs.save({
      id: runId, kind: 'chat', status: 'paused', conversationId: chat.id, responseMessageId: 'answer',
      providerId: chat.providerId, model: chat.model, contextSnapshotId: 'fixture-context', createdAt: 2, journalSequence: 0,
      workspaceWritebackHandoff: {
        schema: 'islemind.assistant-conversation-workspace-writeback-handoff.v1',
        assistantRunId: runId, conversationId: chat.id, assistantMessageId: 'answer',
        workspaceId: 'fixture-workspace', repositoryAuthorityRevision: 1, occurredAt: 3,
        latestUserInput: 'Fixture input', orderedCharacterIds: [],
        idempotencyKey: `islemind.chat-workspace-writeback.v1:sha256:${'a'.repeat(64)}`,
        policy: {
          schema: 'islemind.assistant-conversation-workspace-writeback-policy.v1', summary: 'commit',
          characterUpdates: 'review', lorebookUpdates: 'review', relationshipMemoryUpdates: 'review', sceneUpdates: 'review',
        },
      },
    })
    const receiptOwners = async () => (await runs.listWorkspaceWritebackRecoveryTargets()).targets.map(row => row.assistantRunId)
    assert.deepEqual(await receiptOwners(), [runId])
    const source = await conversations.loadReplacementSnapshot()
    const target = [{ ...source[0], messages: [{ ...source[0].messages[0], content: 'Imported answer' }] }]
    const updateOwners = await runs.prepareWorkspaceWritebackReceiptOwnerUpdate('fixture-operation', () => true)
    assert.equal(await conversations.compareAndReplaceSnapshot(target, [target], updateOwners), false,
      'a stale expected snapshot cannot start the replacement')
    assert.deepEqual(await conversations.loadReplacementSnapshot(), source, 'a stale guard leaves conversations unchanged')
    assert.deepEqual(await receiptOwners(), [runId], 'a stale guard leaves receipt ownership unchanged')

    await assert.rejects(conversations.compareAndReplaceSnapshot(target, [source], async transaction => {
      await updateOwners(transaction)
      await transaction.run('DELETE FROM conversation_message_records WHERE conversationId = ?', [chat.id])
    }), conversationModule.ConversationRepositoryDataError, 'replacement is verified before its transaction commits')
    assert.deepEqual(await conversations.loadReplacementSnapshot(), source, 'failed verification rolls back the replacement')
    assert.deepEqual(await receiptOwners(), [runId], 'failed verification also rolls back receipt ownership')

    assert.equal(await conversations.compareAndReplaceSnapshot(target, [source], updateOwners), true)
    assert.deepEqual(await conversations.loadReplacementSnapshot(), target)
    assert.deepEqual(await receiptOwners(), [], 'a verified replacement also commits its receipt ownership update')
  } finally {
    database.close()
  }
}

async function testConversationSkillApplication(conversationModule, commandModule) {
  let persisted = null
  let readFailure = null
  const writes = []
  const policy = conversationModule.createConversationSkillPolicy({
    now: () => 100,
    createSkillId: (now) => `skill-${now}-fixture`,
    translate: (key, params) => params?.name ? `${key}:${params.name}` : key,
    sanitizeSkillForPortable: (skill) => ({
      ...skill,
      providerId: undefined,
      model: undefined,
    }),
    resolveProviderModelAlias: (_provider, model) => model,
    resolveGenerationParameterRanges: () => ({
      temperature: { supported: true, min: 0, max: 1 },
      topP: { supported: true, min: 0, max: 1 },
      topK: { supported: true, min: 1, max: 64 },
      maxTokens: { supported: true, min: 128, max: 1024 },
    }),
    clampGenerationParameter: (_key, value) => value,
  })
  const repository = conversationModule.createConversationSkillRepository({
    records: {
      async read() {
        if (readFailure) throw readFailure
        return persisted
      },
      async write(skills) {
        const snapshot = JSON.parse(JSON.stringify(skills))
        writes.push(snapshot)
        persisted = snapshot
      },
    },
    normalizeSkill: policy.normalizeSkill,
  })
  const application = Object.freeze({ ...policy, ...repository })
  const first = application.createBaseSkill({
    id: 'skill-first',
    name: 'First',
    systemPrompt: 'First {{topic}}',
    priority: 20,
  })
  const second = application.createBaseSkill({
    id: 'skill-second',
    name: 'Second',
    systemPrompt: 'Second',
    priority: 10,
  })

  persisted = [first, { schema: 'unknown' }, second]
  assert.deepEqual(
    (await application.listSkills()).map((skill) => skill.id),
    ['skill-first', 'skill-second'],
    'Conversation Skills preserves persisted order while filtering invalid entries',
  )
  const applied = application.applySkillStack({
    skills: [first, second],
    variables: { topic: 'persistence' },
  })
  assert.deepEqual(applied.snapshot.skillIds, ['skill-second', 'skill-first'], 'Conversation Skills projects skill stacks by ascending priority')
  assert.equal(applied.snapshot.systemPrompt, 'Second\n\nFirst persistence', 'Conversation Skills preserves template rendering and prompt composition')

  const markdown = '\uFEFF---\r\nname: review-notes\r\ndescription: >-\r\n  Review notes\r\n  with citations.\r\nlicense: MIT\r\ncompatibility: Text instructions only\r\nallowed-tools: shell(*)\r\nproviderId: untrusted-provider\r\nmodel: untrusted-model\r\nscripts: [run.sh]\r\n---\r\nPreserve {{literal}} and cite [notes](references/notes.md).'
  const importedMarkdown = application.importSkill(markdown)
  assert.equal(importedMarkdown.ok, true, 'SKILL.md supports BOM, CRLF, and folded YAML scalars')
  assert.equal(importedMarkdown.skill.name, 'review-notes')
  assert.match(importedMarkdown.skill.description, /Review notes with citations\./)
  assert.match(importedMarkdown.skill.description, /License: MIT/)
  assert.equal(importedMarkdown.skill.providerId, undefined)
  assert.equal(importedMarkdown.skill.model, undefined)
  assert.equal(importedMarkdown.skill.enabledTools, undefined, 'allowed-tools is not authorization')
  assert.equal(importedMarkdown.skill.knowledgeSources, undefined, 'references are not automatically imported')
  assert.deepEqual(application.extractSkillVariables(importedMarkdown.skill), [])
  const markdownStack = application.applySkillStack({ skills: [importedMarkdown.skill], variables: { literal: 'REPLACED' } })
  assert.match(markdownStack.snapshot.systemPrompt, /\{\{literal\}\}/, 'standard Markdown templates remain literal')
  assert.equal(markdownStack.snapshot.enabledTools, undefined)
  const roundtrip = application.importSkill(application.exportSkill(importedMarkdown.skill))
  assert.equal(roundtrip.ok, true, 'instruction-only Skills remain compatible with portable JSON')
  assert.equal(roundtrip.skill.systemPrompt, importedMarkdown.skill.systemPrompt)
  assert.deepEqual(roundtrip.skill.tags, importedMarkdown.skill.tags)
  for (const invalid of [
    '---\nname: bad-name\nname: duplicate\ndescription: text\n---\nInstructions',
    '---\nname: &alias bad-name\ndescription: *alias\n---\nInstructions',
    '---\nname: Bad_Name\ndescription: text\n---\nInstructions',
    '---\nname: valid-name\ndescription: [not, text]\n---\nInstructions',
    '---\nname: valid-name\ndescription: text\n---\n',
    `---\nname: valid-name\ndescription: ${'x'.repeat(1025)}\n---\nInstructions`,
    `---\nname: valid-name\ndescription: text\nextra: ${'x'.repeat(16 * 1024)}\n---\nInstructions`,
    `---\nname: valid-name\ndescription: text\n---\n${'x'.repeat(128 * 1024)}`,
  ]) assert.equal(application.importSkill(invalid).ok, false, 'unsafe or unbounded SKILL.md is rejected')

  await Promise.all([
    application.upsertSkill(application.createBaseSkill({
      id: 'skill-third',
      name: 'Third',
      systemPrompt: 'Third',
    })),
    application.upsertSkill(application.createBaseSkill({
      id: 'skill-fourth',
      name: 'Fourth',
      systemPrompt: 'Fourth',
    })),
  ])
  assert.deepEqual(
    (await application.listSkills()).map((skill) => skill.id),
    ['skill-fourth', 'skill-third', 'skill-first', 'skill-second'],
    'Conversation Skills serializes concurrent read-modify-write mutations without losing records',
  )

  const writesBeforeFailure = writes.length
  readFailure = new Error('injected conversation skill read failure')
  await assert.rejects(
    () => application.deleteSkill('skill-first'),
    (error) => error === readFailure,
    'Conversation Skills propagates strict record-read failures',
  )
  assert.equal(writes.length, writesBeforeFailure, 'Conversation Skills performs no write after a failed record read')
  readFailure = null

  assert.throws(
    () => commandModule.listSkills(),
    new RegExp(commandModule.CONVERSATION_SKILL_RUNTIME_UNINITIALIZED_ERROR),
    'conversation skill presentation commands fail closed before bootstrap binding',
  )
  commandModule.bindConversationSkillApplication(application)
  commandModule.bindConversationSkillApplication(application)
  assert.deepEqual(
    (await commandModule.listSkills()).map((skill) => skill.id),
    ['skill-fourth', 'skill-third', 'skill-first', 'skill-second'],
    'the bound conversation skill presentation command reaches the target application',
  )
  assert.throws(
    () => commandModule.bindConversationSkillApplication(Object.freeze({ ...application })),
    new RegExp(commandModule.CONVERSATION_SKILL_RUNTIME_ALREADY_BOUND_ERROR),
    'conversation skill presentation binding rejects a competing application',
  )
  commandModule.releaseConversationSkillApplication(application)
}

async function testApplicationRecordStoragePort(storageModule) {
  const records = new Map()
  const removedBatches = []
  const port = storageModule.createAsyncStorageApplicationRecordStorage({
    async getItem(key) {
      return records.get(key) ?? null
    },
    async setItem(key, value) {
      records.set(key, value)
    },
    async removeItem(key) {
      records.delete(key)
    },
    async multiRemove(keys) {
      removedBatches.push([...keys])
      for (const key of keys) records.delete(key)
    },
  })

  await port.write('@fixture/one', '{"value":1}')
  await port.write('@fixture/two', '{"value":2}')
  assert.equal(await port.read('@fixture/one'), '{"value":1}', 'application-record storage delegates exact raw reads and writes')
  await port.remove('@fixture/one')
  assert.equal(await port.read('@fixture/one'), null, 'application-record storage delegates exact raw removal')
  await port.removeMany(Object.freeze(['@fixture/two', '@fixture/missing']))
  assert.deepEqual(removedBatches, [['@fixture/two', '@fixture/missing']], 'application-record storage delegates detached bulk-removal keys')
  assert.equal(await port.read('@fixture/two'), null, 'application-record bulk removal clears every requested key')
}

async function testApplicationDataRecordRuntime(applicationRecordModule) {
  const records = new Map()
  const failures = []
  let readFailure = null
  let writeFailure = null
  let removeFailure = null
  const runtime = applicationRecordModule.createApplicationDataRecordRuntime({
    storage: {
      async read(key) {
        if (readFailure) throw readFailure
        return records.get(key) ?? null
      },
      async write(key, value) {
        if (writeFailure) throw writeFailure
        records.set(key, value)
      },
      async remove(key) {
        if (removeFailure) throw removeFailure
        records.delete(key)
      },
      async removeMany(keys) {
        for (const key of keys) records.delete(key)
      },
    },
    reportFailure(failure) {
      failures.push(failure)
    },
  })

  await runtime.write('SETTINGS', { hapticsEnabled: true })
  assert.deepEqual(
    await runtime.read('SETTINGS'),
    { hapticsEnabled: true },
    'strict application-record access round-trips admitted JSON',
  )
  assert.equal(await runtime.read('PROVIDERS'), null, 'strict application-record reads distinguish a missing record')

  readFailure = new Error('injected application-record read failure')
  await assert.rejects(
    () => runtime.read('SETTINGS'),
    (error) => error instanceof applicationRecordModule.ApplicationDataRecordPersistenceError &&
      error.operation === 'load' && error.storageKey === 'SETTINGS',
    'strict application-record reads reject with a typed redacted error',
  )
  assert.equal(failures.at(-1).error, readFailure, 'strict read reporting receives the original storage failure')
  readFailure = null

  writeFailure = new Error('injected application-record write failure')
  await assert.rejects(
    () => runtime.write('SETTINGS', { hapticsEnabled: false }),
    (error) => error instanceof applicationRecordModule.ApplicationDataRecordPersistenceError &&
      error.operation === 'save' && error.storageKey === 'SETTINGS',
    'strict application-record writes reject with a typed redacted error',
  )
  writeFailure = null

  removeFailure = new Error('injected application-record remove failure')
  await assert.rejects(
    () => runtime.remove('SETTINGS'),
    (error) => error instanceof applicationRecordModule.ApplicationDataRecordPersistenceError &&
      error.operation === 'remove' && error.storageKey === 'SETTINGS',
    'strict application-record removals reject with a typed redacted error',
  )
  removeFailure = null

  const loggingFailureRuntime = applicationRecordModule.createApplicationDataRecordRuntime({
    storage: {
      async read() { throw new Error('injected read failure before logging') },
      async write() {},
      async remove() {},
      async removeMany() {},
    },
    async reportFailure() { throw new Error('injected diagnostics failure') },
  })
  await assert.rejects(
    () => loggingFailureRuntime.read('SETTINGS'),
    (error) => error instanceof applicationRecordModule.ApplicationDataRecordPersistenceError &&
      error.operation === 'load' && error.storageKey === 'SETTINGS',
    'diagnostics failure cannot replace the strict persistence error contract',
  )

  readFailure = new Error('injected compatibility read failure')
  assert.equal(
    await runtime.loadCompatibility('SETTINGS'),
    null,
    'the legacy compatibility reader retains null-on-failure behavior',
  )
  readFailure = null
  writeFailure = new Error('injected compatibility write failure')
  await runtime.saveCompatibility('SETTINGS', { hapticsEnabled: false })
  writeFailure = null
  removeFailure = new Error('injected compatibility remove failure')
  await runtime.removeCompatibility('SETTINGS')
  removeFailure = null
}

async function testSettingsStorePersistence(settingsModule, providerModule, commandModule) {
  const records = new Map()
  const settings = settingsModule.createSettingsPersistence({
    async read() {
      return records.get('settings') ?? null
    },
    async write(value) {
      records.set('settings', value)
    },
  })
  const providers = providerModule.createProviderMetadataPersistence({
    async read() {
      return records.get('providers') ?? null
    },
    async write(value) {
      records.set('providers', value)
    },
  })
  const binding = Object.freeze({ settings, providers })

  assert.throws(
    () => commandModule.loadPersistedSettings(),
    new RegExp(commandModule.SETTINGS_STORE_PERSISTENCE_UNINITIALIZED_ERROR),
    'settings-store persistence fails closed before bootstrap binding',
  )
  commandModule.bindSettingsStorePersistence(binding)
  await commandModule.savePersistedSettings({ theme: 'dark' })
  await commandModule.savePersistedProviderMetadata([{ id: 'provider-a' }])
  assert.deepEqual(await commandModule.loadPersistedSettings(), { theme: 'dark' })
  assert.deepEqual(await commandModule.loadPersistedProviderMetadata(), [{ id: 'provider-a' }])
  assert.throws(
    () => commandModule.bindSettingsStorePersistence({ settings, providers }),
    new RegExp(commandModule.SETTINGS_STORE_PERSISTENCE_ALREADY_BOUND_ERROR),
    'settings-store persistence rejects competing bindings',
  )
  commandModule.releaseSettingsStorePersistence(binding)
  assert.throws(
    () => commandModule.loadPersistedProviderMetadata(),
    new RegExp(commandModule.SETTINGS_STORE_PERSISTENCE_UNINITIALIZED_ERROR),
    'only the bound owner can release settings-store persistence',
  )

  const malformedSettings = settingsModule.createSettingsPersistence({
    async read() { return [] },
    async write() {},
  })
  await assert.rejects(
    () => malformedSettings.load(),
    (error) => error instanceof settingsModule.SettingsPersistenceValidationError,
    'settings persistence rejects malformed records before hydration',
  )
  const malformedProviders = providerModule.createProviderMetadataPersistence({
    async read() { return [{ id: 7 }] },
    async write() {},
  })
  await assert.rejects(
    () => malformedProviders.load(),
    (error) => error instanceof providerModule.ProviderMetadataPersistenceValidationError,
    'provider metadata persistence rejects malformed records before hydration',
  )

  const repositoryRoot = path.join(__dirname, '..')
  const settingsStoreSource = fs.readFileSync(path.join(repositoryRoot, 'src/store/settingsStore.ts'), 'utf8')
  const bootstrapSource = fs.readFileSync(path.join(repositoryRoot, 'src/bootstrap/settingsStorePersistence.ts'), 'utf8')
  const bootstrapHookSource = fs.readFileSync(path.join(repositoryRoot, 'src/hooks/useBootstrap.ts'), 'utf8')
  assert.equal(settingsStoreSource.includes("@/services/storage"), false, 'settings store cannot restore the legacy storage facade')
  assert.ok(settingsStoreSource.includes('settingsStorePersistenceCommand'), 'settings store consumes the fail-closed presentation command')
  assert.ok(bootstrapSource.includes("readApplicationDataRecord<unknown>('SETTINGS')"), 'bootstrap distinguishes missing settings from a failed read')
  assert.ok(bootstrapSource.includes("readApplicationDataRecord<unknown>('PROVIDERS')"), 'bootstrap distinguishes missing providers from a failed read')
  assert.ok(bootstrapSource.includes("writeApplicationDataRecord('SETTINGS'"), 'bootstrap propagates settings write failure to Save and Retry')
  assert.ok(bootstrapSource.includes("writeApplicationDataRecord('PROVIDERS'"), 'bootstrap propagates provider metadata write failure to Save and Retry')
  assert.match(
    bootstrapHookSource,
    /initializeConversationStorePersistence\(\)[\s\S]*?initializeSettingsStorePersistence\(\)[\s\S]*?safeBootstrap\(st\('bootstrap\.settings'\), loadSettings\)/,
    'bootstrap binds Conversations and Settings persistence before store hydration',
  )
}

async function testPortableDataPayloadRuntime(dataManagementModule) {
  const calls = []
  const recoveryPlans = []
  const importedMemories = []
  const recordReadFailure = new Error('injected portable record read failure')
  let failSettingsRead = false
  const conversation = {
    id: 'portable-conversation',
    title: 'Portable conversation',
    providerId: 'portable-provider',
    model: 'portable-model',
    systemPrompt: '',
    temperature: 0.3,
    maxTokens: 1024,
    messages: [{
      id: 'portable-message',
      role: 'user',
      content: 'Portable input',
      timestamp: 100,
      status: 'done',
      attachments: [{
        id: 'portable-attachment',
        type: 'text',
        uri: 'file:///private/import.txt',
        name: 'import.txt',
        mimeType: 'text/plain',
        size: 10,
        base64: 'private-payload',
      }],
    }],
    createdAt: 100,
    updatedAt: 100,
  }
  const provider = {
    id: 'portable-provider',
    name: 'Portable provider',
    type: 'openai-compatible',
    presetId: 'custom-endpoint',
    detectedPresetId: 'custom-endpoint',
    wireProtocol: 'anthropic-compatible',
    apiKey: 'private-provider-key',
    baseUrl: 'https://provider.example/v1?api_key=private-query',
    enabled: true,
    models: ['portable-model'],
  }
  const workspaceSnapshot = Object.freeze({ schema: 'islemind.tavern.v2' })
  const workspaceAudit = Object.freeze({ included: 1 })
  const localConversation = { ...conversation, id: 'retained-local-chat' }
  let storedConversations = [conversation]
  const runtime = dataManagementModule.createPortableDataPayloadRuntime({
    records: {
      async loadSettings() {
        if (failSettingsRead) throw recordReadFailure
        return null
      },
      async loadProviders() { return [provider] },
      async loadSkills() { return [] },
      async loadMcpServers() { return [] },
      async loadLanguagePreferenceSource() { return 'user' },
    },
    conversations: {
      async loadAll() { throw new Error('A portable backup must not use a partial conversation list') },
      async loadReplacementSnapshot() { return storedConversations },
    },
    knowledge: {
      async exportSnapshot() { return { memories: [], documents: [], chunks: [] } },
      async importMemoriesForReview(memories, options) {
        calls.push({ kind: 'mem0-import', signal: options?.signal })
        importedMemories.push(...memories)
      },
    },
    workspaces: {
      async listScopeIds() {
        calls.push({ kind: 'workspace-list' })
        return ['portable-scope']
      },
      async exportWorkspaceState(conversationIds, options) {
        calls.push({ kind: 'workspace-export', conversationIds, options })
        return {
          entries: [{ scopeId: 'portable-scope', snapshot: workspaceSnapshot, exportAudit: workspaceAudit }],
          activeScopeLinks: { 'portable-conversation': 'portable-scope' },
        }
      },
    },
    usage: {
      async load() {
        calls.push({ kind: 'usage-export' })
        return {
          schema: 'islemind.usage-portable-snapshot.v1',
          records: [],
          dailyRollups: [],
          pricingEntries: [],
        }
      },
      async replace() {},
    },
    documents: {
      async loadSnapshot() {
        calls.push({ kind: 'document-export' })
        return []
      },
    },
    recovery: {
      async importApplication(request, options) {
        calls.push({ kind: 'recovery', signal: options?.signal })
        const plan = await request.buildPlan()
        assert.deepEqual(plan.selection, request.selection, 'built plan preserves the admitted backup selection')
        recoveryPlans.push(plan)
        return { status: 'committed', cancellationObserved: false }
      },
    },
    now: () => 1234,
    reportFailure(failure) { calls.push({ kind: 'failure', failure }) },
  })

  const serialized = await runtime.exportJson({ tavern: { includeHiddenMemory: false } })
  const exported = JSON.parse(serialized.json)
  assert.equal(exported.app, 'islemind', 'Data Management owns the portable application discriminator')
  assert.equal(exported.version, 2, 'Data Management writes the current v2 portable payload while retaining v1 import')
  assert.equal(exported.exportedAt, 1234, 'portable export uses the injected clock')
  assert.equal(exported.providers[0].apiKey, '', 'portable export removes provider secrets')
  assert.equal(exported.providers[0].presetId, 'custom-endpoint', 'portable export migrates legacy protocol-shaped preset IDs to custom supplier identity')
  assert.equal(exported.providers[0].detectedPresetId, 'custom-endpoint', 'portable export removes legacy protocol identity from detection metadata')
  assert.equal(exported.providers[0].wireProtocol, 'anthropic-compatible', 'portable export preserves the legacy Anthropic protocol as wire metadata')
  assert.equal(exported.providers[0].baseUrl.includes('private-query'), false, 'portable export redacts provider URL query secrets')
  assert.equal(exported.conversations[0].messages[0].attachments[0].base64, undefined, 'portable export removes attachment payloads')
  assert.equal(exported.conversations[0].messages[0].attachments[0].uri, '', 'portable export removes private attachment URIs')
  assert.deepEqual(exported.tavernActiveScopes, { 'portable-conversation': 'portable-scope' }, 'portable export retains admitted active workspace links')
  assert.equal(exported.tavern, undefined, 'portable export omits the retired single-workspace mirror')
  assert.equal(exported.usage.schema, 'islemind.usage-portable-snapshot.v1', 'portable export includes the Diagnostics-owned usage snapshot')
  assert.deepEqual(serialized.tavernSnapshotAudits, { 'portable-scope': workspaceAudit }, 'portable export returns scoped audits without reparsing JSON')
  assert.deepEqual(
    calls.filter((call) => call.kind.startsWith('workspace-')),
    [{ kind: 'workspace-export', conversationIds: ['portable-conversation'], options: { includeHiddenMemory: false } }],
    'portable export requests one workspace state with conversation owners and export options',
  )

  const importController = new AbortController()
  const importResult = await runtime.importJson(serialized.json, { signal: importController.signal })
  assert.deepEqual(importResult, { ok: true, kind: 'islemind', conversations: 1 }, 'portable payload import accepts the target-owned v1 schema')
  assert.equal(recoveryPlans.length, 1, 'portable payload import constructs exactly one recovery plan')
  assert.equal(recoveryPlans[0].portableSource, serialized.json, 'recovery plan retains the exact admitted source')
  assert.deepEqual(recoveryPlans[0].conversationIds, ['portable-conversation'], 'recovery plan binds exact conversation identities')
  assert.equal(recoveryPlans[0].providerMetadata[0].apiKey, '', 'recovery metadata is normalized independently from credential input')
  assert.equal(recoveryPlans[0].providerMetadata[0].presetId, 'custom-endpoint', 'portable import persists custom supplier identity after legacy migration')
  assert.equal(recoveryPlans[0].providerMetadata[0].wireProtocol, 'anthropic-compatible', 'portable import preserves the migrated wire protocol')
  assert.equal(recoveryPlans[0].credentialProviders[0].apiKey, '', 'serialized portable exports do not recreate provider credentials')
  assert.equal(recoveryPlans[0].usage.schema, 'islemind.usage-portable-snapshot.v1', 'portable import carries the validated usage snapshot into recovery')

  const cancelledController = new AbortController()
  cancelledController.abort(new Error('cancel before payload admission'))
  assert.deepEqual(
    await runtime.importJson(serialized.json, { signal: cancelledController.signal }),
    { ok: false, kind: 'invalid', reason: 'operation_cancelled' },
    'pre-cancelled payload import performs no admission or recovery work',
  )
  assert.equal(recoveryPlans.length, 1, 'pre-cancelled payload import does not construct another recovery plan')

  const chatBackup = await runtime.exportJson({ selection: { mode: 'selective', categories: ['conversations'] } })
  storedConversations = [localConversation]
  assert.deepEqual(await runtime.importJson(chatBackup.json), { ok: true, kind: 'islemind', conversations: 2 })
  assert.deepEqual(recoveryPlans[1].conversationMergeBase, [localConversation], 'selective merge carries the exact replacement baseline into recovery')
  assert.deepEqual(recoveryPlans[1].conversations.find(chat => chat.id === localConversation.id), localConversation,
    'selective merge retains existing local chats without applying imported-value normalization')

  const mem0Result = await runtime.importJson(JSON.stringify({
    schema: 'islemind.mem0.v1',
    memories: [{ id: 'portable-memory', memory: 'Review this memory' }],
  }))
  assert.deepEqual(mem0Result, { ok: true, kind: 'mem0', memories: 1 }, 'Mem0 input remains a target-owned review import')
  assert.equal(importedMemories[0].status, 'pending', 'Mem0 import remains review-first')
  assert.equal(calls.filter((call) => call.kind === 'failure').length, 0, 'successful payload paths emit no failure report')

  failSettingsRead = true
  await assert.rejects(
    () => runtime.exportPayload(),
    (error) => error === recordReadFailure,
    'portable export fails closed when an application-record read fails',
  )
}

async function testPortableDataResetRuntime(dataManagementModule) {
  const calls = []
  const snapshot = Object.freeze({ providerIds: Object.freeze(['provider-a']) })
  const runtime = dataManagementModule.createPortableDataResetRuntime({
    async prepare() {
      calls.push('prepare')
      return snapshot
    },
    async beforeClear(input) {
      assert.equal(input, snapshot, 'the reset prerequisite receives the prepared snapshot')
      calls.push('prerequisite')
    },
    participants: [
      {
        id: 'records',
        async clear(input) {
          assert.equal(input, snapshot, 'reset participant receives the exact prepared snapshot')
          calls.push('records')
        },
      },
      {
        id: 'secure-state',
        async clear(input) {
          assert.equal(input, snapshot, 'every reset participant receives one coherent snapshot')
          calls.push('secure-state')
        },
      },
    ],
    reportFailure(error) { calls.push(error) },
  })
  await runtime.clearAllData()
  assert.deepEqual(calls.slice(0, 2), ['prepare', 'prerequisite'], 'reset captures its snapshot and completes the prerequisite before cleanup')
  assert.deepEqual(new Set(calls.slice(2)), new Set(['records', 'secure-state']), 'reset invokes every uniquely identified participant')

  assert.throws(
    () => dataManagementModule.createPortableDataResetRuntime({
      async prepare() { return {} },
      participants: [
        { id: 'duplicate', async clear() {} },
        { id: 'duplicate', async clear() {} },
      ],
      reportFailure() {},
    }),
    /unique identities/,
    'reset composition rejects duplicate participant identities',
  )

  const injectedFailure = new Error('injected reset participant failure')
  const reportedFailures = []
  const failedRuntime = dataManagementModule.createPortableDataResetRuntime({
    async prepare() { return snapshot },
    participants: [{ id: 'failure', async clear() { throw injectedFailure } }],
    reportFailure(error) { reportedFailures.push(error) },
  })
  await assert.rejects(
    () => failedRuntime.clearAllData(),
    /Application data could not be cleared completely/,
    'reset projects a stable failure instead of leaking participant details',
  )
  assert.deepEqual(reportedFailures, [injectedFailure], 'reset reports the original participant failure once')
}

async function testPortableDataApplication(dataManagementModule, commandModule) {
  const calls = []
  const refreshFailure = new Error('injected projection refresh failure')
  let importResult = { ok: false, kind: 'invalid', reason: 'invalid_structure' }
  let selectionResult = { ok: true, json: '{"portable":true}' }
  let failRefresh = false
  const serializedExport = Object.freeze({
    json: '{"app":"islemind","version":1}',
    tavernSnapshotAudits: Object.freeze({
      'workspace-primary': Object.freeze({ included: 2 }),
    }),
  })
  const transferExportResult = Object.freeze({
    uri: 'file:///portable.json',
    publicUri: 'content://portable.json',
  })
  const exportResult = Object.freeze({
    ...transferExportResult,
    tavernSnapshotAudits: serializedExport.tavernSnapshotAudits,
  })
  const application = dataManagementModule.createPortableDataApplication({
    payload: {
      async exportJson(options) {
        calls.push({ kind: 'payload-export', options })
        return serializedExport
      },
      async importJson(json, options) {
        calls.push({ kind: 'payload-import', json, options })
        return importResult
      },
      async clearAllData() {
        calls.push({ kind: 'payload-clear' })
      },
    },
    transfer: {
      async exportJsonFile(json) {
        calls.push({ kind: 'transfer-export', json })
        return transferExportResult
      },
      async selectJsonFile(options) {
        calls.push({ kind: 'transfer-select', options })
        return selectionResult
      },
    },
    projections: {
      async refresh() {
        calls.push({ kind: 'refresh' })
        if (failRefresh) throw refreshFailure
      },
    },
    async reportProjectionRefreshFailure(error) {
      calls.push({ kind: 'refresh-failure', error })
    },
  })
  assert.equal(Object.isFrozen(application), true, 'portable data application exposes an immutable operation boundary')

  const exportOptions = Object.freeze({
    tavern: Object.freeze({ includeHiddenMemory: true, includePendingWritebacks: true }),
  })
  assert.deepEqual(await application.exportToJsonFileDetailed(exportOptions), exportResult, 'portable export combines payload audit and native publication evidence')
  assert.equal(calls.at(-2).options, exportOptions, 'portable export forwards the exact caller options without mutation')
  assert.equal(calls.at(-1).json, serializedExport.json, 'portable export transfers the exact serialized payload')

  const preCancelled = new AbortController()
  preCancelled.abort(new Error('cancel before portable import'))
  const callsBeforeCancellation = calls.length
  assert.deepEqual(
    await application.importFromJsonFileDetailed({ signal: preCancelled.signal }),
    { ok: false, kind: 'invalid', reason: 'operation_cancelled' },
    'pre-cancelled portable import returns the stable cancellation outcome',
  )
  assert.equal(calls.length, callsBeforeCancellation, 'pre-cancelled portable import performs no transfer, payload, or projection work')

  selectionResult = Object.freeze({ ok: false, reason: 'file_too_large' })
  const rejectedSelectionResult = await application.importFromJsonFileDetailed()
  assert.deepEqual(
    rejectedSelectionResult,
    { ok: false, kind: 'invalid', reason: 'file_too_large' },
    'native transfer rejection maps to the stable Data Management import result',
  )
  assert.equal(calls.at(-1).kind, 'transfer-select', 'transfer rejection performs no payload import or projection work')

  selectionResult = Object.freeze({ ok: true, json: '{"portable":true}' })

  const invalidResult = await application.importFromJsonFileDetailed()
  assert.equal(invalidResult, importResult, 'rejected portable import preserves the adapter outcome identity')
  assert.equal(calls.at(-1).kind, 'payload-import', 'rejected portable import does not refresh projections')
  assert.equal(calls.at(-1).json, selectionResult.json, 'payload admission receives the exact selected JSON')

  importResult = Object.freeze({ ok: true, kind: 'islemind', conversations: 3 })
  const successfulResult = await application.importFromJsonFileDetailed()
  assert.equal(successfulResult, importResult, 'successful portable import preserves the durable adapter outcome identity')
  assert.deepEqual(calls.slice(-3).map((call) => call.kind), ['transfer-select', 'payload-import', 'refresh'], 'successful portable import refreshes projections after commit')

  failRefresh = true
  const successWithRefreshFailure = await application.importFromJsonFileDetailed()
  assert.equal(successWithRefreshFailure, importResult, 'projection failure cannot rewrite an authoritative committed import')
  assert.deepEqual(calls.slice(-4).map((call) => call.kind), ['transfer-select', 'payload-import', 'refresh', 'refresh-failure'], 'projection failure is reported after the committed import')
  assert.equal(calls.at(-1).error, refreshFailure, 'projection failure reporting preserves the exact error identity')

  const beforeClear = calls.length
  await application.clearAllData()
  assert.deepEqual(calls.slice(beforeClear).map((call) => call.kind), ['payload-clear'], 'clear data leaves projection updates to the reset participants')

  let refreshAfterFailedClear = false
  const failedClearApplication = dataManagementModule.createPortableDataApplication({
    payload: {
      exportJson: async () => serializedExport,
      importJson: async () => importResult,
      async clearAllData() {
        throw new Error('injected clear failure')
      },
    },
    transfer: {
      exportJsonFile: async () => transferExportResult,
      selectJsonFile: async () => selectionResult,
    },
    projections: {
      async refresh() {
        refreshAfterFailedClear = true
      },
    },
  })
  await assert.rejects(() => failedClearApplication.clearAllData(), /injected clear failure/)
  assert.equal(refreshAfterFailedClear, false, 'failed durable clear cannot refresh projections as though clearing succeeded')

  assert.throws(
    () => commandModule.exportPortableDataToJsonFile(),
    new RegExp(commandModule.PORTABLE_DATA_RUNTIME_UNINITIALIZED_ERROR),
    'portable Settings commands fail closed before bootstrap binding',
  )
  commandModule.bindPortableDataApplication(application)
  commandModule.bindPortableDataApplication(application)
  assert.deepEqual(await commandModule.exportPortableDataToJsonFile(exportOptions), exportResult, 'bound portable Settings export reaches the target application')
  assert.throws(
    () => commandModule.bindPortableDataApplication(failedClearApplication),
    new RegExp(commandModule.PORTABLE_DATA_RUNTIME_ALREADY_BOUND_ERROR),
    'portable Settings runtime rejects competing application replacement',
  )
  commandModule.releasePortableDataApplication(failedClearApplication)
  assert.deepEqual(await commandModule.exportPortableDataToJsonFile(exportOptions), exportResult, 'releasing a non-owner cannot remove the active portable application')
  commandModule.releasePortableDataApplication(application)
  assert.throws(
    () => commandModule.clearPortableApplicationData(),
    new RegExp(commandModule.PORTABLE_DATA_RUNTIME_UNINITIALIZED_ERROR),
    'portable Settings commands fail closed after their exact runtime is released',
  )

  const root = path.join(__dirname, '..')
  const moduleIndexSource = fs.readFileSync(path.join(root, 'src/modules/data-management/index.ts'), 'utf8')
  const settingsSource = [
    'src/components/main/SettingsScreenContent.tsx',
    'src/components/settings/SystemSettingsPanelContent.tsx',
  ].map((file) => fs.readFileSync(path.join(root, file), 'utf8')).join('\n')
  const portableTransferSource = fs.readFileSync(path.join(root, 'src/platform/native/expoPortableDataTransfer.ts'), 'utf8')
  const bootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/portableDataApplication.ts'), 'utf8')
  const payloadSource = fs.readFileSync(path.join(root, 'src/modules/data-management/application/portableDataPayload.ts'), 'utf8')
  const payloadBootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/portableDataPayload.ts'), 'utf8')
  const resetSource = fs.readFileSync(path.join(root, 'src/modules/data-management/application/portableDataReset.ts'), 'utf8')
  const resetBootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/portableDataReset.ts'), 'utf8')
  const bootstrapHookSource = fs.readFileSync(path.join(root, 'src/hooks/useBootstrap.ts'), 'utf8')
  const applicationRecordPlatformSource = fs.readFileSync(path.join(root, 'src/platform/storage/asyncStorageApplicationRecords.ts'), 'utf8')
  const applicationRecordBootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/applicationDataRecords.ts'), 'utf8')
  const conversationSkillSource = fs.readFileSync(path.join(root, 'src/modules/conversations/application/conversationSkillPolicy.ts'), 'utf8')
  const conversationSkillBootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/conversationSkills.ts'), 'utf8')
  const conversationSkillCommandSource = fs.readFileSync(path.join(root, 'src/presentation/features/conversations/conversationSkillCommand.ts'), 'utf8')
  const conversationStorePersistenceSource = fs.readFileSync(path.join(root, 'src/modules/conversations/application/conversationStorePersistence.ts'), 'utf8')
  const conversationStorePersistenceBootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/conversationStorePersistence.ts'), 'utf8')
  const conversationStorePersistenceCommandSource = fs.readFileSync(path.join(root, 'src/presentation/features/conversations/conversationStorePersistenceCommand.ts'), 'utf8')
  const chatStoreSource = fs.readFileSync(path.join(root, 'src/store/chatStore.ts'), 'utf8')
  const bootstrappedRecordConsumerSources = [
    'src/bootstrap/mcpCatalog.ts',
    'src/bootstrap/toolchainControlPlane.ts',
    'src/bootstrap/portableDataPayload.ts',
    'src/bootstrap/portableDataReset.ts',
  ].map((relativePath) => [relativePath, fs.readFileSync(path.join(root, relativePath), 'utf8')])
  assert.match(moduleIndexSource, /export \* from ['"]\.\/contracts['"][\s\S]*export \* from ['"]\.\/application\/portableDataApplication['"][\s\S]*export \* from ['"]\.\/application\/portableDataPayload['"][\s\S]*export \* from ['"]\.\/application\/portableDataReset['"]/, 'Data Management publicly exports its portable application, payload, and reset contracts')
  assert.doesNotMatch(settingsSource, /@\/services\/(?:portableData|storage)/, 'Settings presentation cannot return to direct portable storage services')
  assert.match(settingsSource, /@\/presentation\/features\/settings\/portableDataCommand/, 'Settings presentation invokes the fail-closed portable data command')
  assert.match(portableTransferSource, /DocumentPicker[\s\S]*FileSystem[\s\S]*Sharing[\s\S]*publishPortableJsonFileToDownloads/, 'the platform native adapter owns picker, file, sharing, and Downloads transfer effects')
  assert.match(portableTransferSource, /finally \{[\s\S]*deleteTemporaryImportCopy\(asset\.uri/, 'the platform native adapter cleans every selected temporary copy')
  assert.match(bootstrapSource, /createPortableDataApplication\(\{[\s\S]*payload:[\s\S]*transfer:[\s\S]*bindPortableDataApplication/, 'bootstrap composes payload and native transfer ports before binding Data Management')
  assert.match(payloadSource, /export function createPortableDataPayloadRuntime\([\s\S]*dependencies\.recovery\.importApplication\(\{/, 'Data Management owns portable payload admission, normalization, and recovery-plan construction')
  assert.match(payloadBootstrapSource, /createPortableDataPayloadRuntime\(\{[\s\S]*records:[\s\S]*conversations:[\s\S]*knowledge:[\s\S]*workspaces:[\s\S]*recovery:/, 'bootstrap composes every concrete portable payload dependency')
  assert.match(resetSource, /export function createPortableDataResetRuntime<[\s\S]*dependencies\.prepare\(\)[\s\S]*Promise\.all\([\s\S]*participant\.clear\(snapshot\)/, 'Data Management owns reset preparation and participant sequencing')
  assert.match(resetBootstrapSource, /createPortableDataResetRuntime<[\s\S]*participants:[\s\S]*raw-application-records[\s\S]*provider-credentials[\s\S]*observability-credentials/, 'bootstrap composes the concrete reset participants')
  assert.match(resetBootstrapSource, /createSqliteAssistantRunPersistence\([\s\S]*createExpoSqliteDatabaseProvider\(\)[\s\S]*id:\s*'assistant-runs'[\s\S]*assistantRunPersistence\.clear\(\)/, 'portable reset clears AssistantRun rows through the owner persistence boundary so journals and exact request snapshots cascade')
  assert.match(applicationRecordPlatformSource, /createAsyncStorageApplicationRecordStorage[\s\S]*storage \?\?= loadDefaultAsyncStorage\(\)[\s\S]*resolveStorage\(\)\.getItem[\s\S]*resolveStorage\(\)\.setItem[\s\S]*resolveStorage\(\)\.removeItem[\s\S]*resolveStorage\(\)\.multiRemove/, 'Platform Storage owns lazy, injectable AsyncStorage record effects')
  assert.doesNotMatch(applicationRecordPlatformSource, /^import .*@react-native-async-storage\/async-storage/m, 'Platform Storage does not evaluate the native AsyncStorage package until the default adapter is used')
  assert.match(applicationRecordBootstrapSource, /APPLICATION_DATA_STORAGE_KEYS[\s\S]*createApplicationDataRecordRuntime[\s\S]*readApplicationDataRecord[\s\S]*writeApplicationDataRecord[\s\S]*loadApplicationDataRecord<[\s\S]*saveApplicationDataRecord<[\s\S]*removeRawApplicationDataRecords/, 'bootstrap owns strict application-record access, compatibility reporting, and reset bulk removal')
  assert.match(conversationSkillSource, /export interface ConversationSkillRecordPort[\s\S]*export function createConversationSkillPolicy[\s\S]*export function createConversationSkillRepository[\s\S]*export function createConversationSkillApplication/, 'Conversations owns skill projection and its persistence port')
  assert.match(conversationSkillSource, /let mutationTail = Promise\.resolve\(\)[\s\S]*const result = mutationTail\.then\(operation, operation\)[\s\S]*const skills = await listSkills\(\)[\s\S]*await writeNormalized/, 'Conversation skill record mutations serialize read-modify-write effects')
  assert.match(conversationSkillBootstrapSource, /createConversationSkillApplication\([\s\S]*readApplicationDataRecord<unknown>\('SKILLS'\)[\s\S]*writeApplicationDataRecord\('SKILLS'[\s\S]*bindConversationSkillApplication/, 'bootstrap composes strict skill records and binds the target application')
  assert.match(conversationSkillBootstrapSource, /if \(__DEV__ && metroHotModule\?\.hot\)[\s\S]*initializeConversationSkills\(\)[\s\S]*metroHotModule\.hot\.dispose\([\s\S]*releaseConversationSkillApplication\(conversationSkillApplication\)[\s\S]*initialized = false/, 'conversation skill HMR rebinds before React effects reconnect, then releases and resets initialization on dispose')
  assert.match(conversationSkillCommandSource, /CONVERSATION_SKILL_RUNTIME_UNINITIALIZED_ERROR[\s\S]*bindConversationSkillApplication[\s\S]*releaseConversationSkillApplication[\s\S]*requireApplication/, 'skill presentation consumers cross a fail-closed binding')
  assert.match(conversationStorePersistenceSource, /export interface ConversationStorePersistencePort[\s\S]*loadHistoryPage(?:\(|:)[\s\S]*loadRecord:[\s\S]*replaceRecords\(conversations:[\s\S]*readActiveSelection\(\)/, 'Conversations owns lightweight history, addressed records and active-selection persistence')
  assert.doesNotMatch(conversationStorePersistenceSource, /\b(?:loadRecords|loadPage)\s*[:(]/, 'Chat cannot request full-record page hydration through its port')
  assert.match(conversationStorePersistenceBootstrapSource, /conversationPersistence\.loadHistoryPage\([\s\S]*readApplicationDataRecord<string \| null>\('ACTIVE_CONVERSATION'\)[\s\S]*bindConversationStorePersistence/, 'bootstrap composes lightweight history with the current active selection')
  assert.match(conversationStorePersistenceCommandSource, /CONVERSATION_STORE_PERSISTENCE_UNINITIALIZED_ERROR[\s\S]*bindConversationStorePersistence[\s\S]*releaseConversationStorePersistence[\s\S]*requirePersistence/, 'Chat store persistence crosses a fail-closed presentation binding')
  assert.match(chatStoreSource, /@\/presentation\/features\/conversations\/conversationStorePersistenceCommand/, 'Chat store consumes the Conversations persistence command')
  assert.doesNotMatch(chatStoreSource, /@\/services\/storage|@\/bootstrap\/conversationPersistence/, 'Chat store cannot return to legacy storage or concrete bootstrap persistence')
  assert.doesNotMatch(chatStoreSource, /readLegacyConversationCache|writeLegacyConversationCache|asyncStorageWriteQueue/, 'Chat persistence has no legacy cache path')
  assert.doesNotMatch(chatStoreSource, /\b(?:loadConversationRecords|loadConversationPage|hydrateSqliteConversationsInBackground)\b/, 'Chat hydration cannot fall back to full-record browsing')
  assert.equal(fs.existsSync(path.join(root, 'src/services/skills.ts')), false, 'the superseded Skills service stays deleted')
  assert.equal(fs.existsSync(path.join(root, 'src/services/storage.ts')), false, 'the legacy storage alias is deleted')
  for (const [relativePath, source] of bootstrappedRecordConsumerSources) {
    assert.match(source, /@\/bootstrap\/applicationDataRecords/, `${relativePath} consumes bootstrap-owned application records`)
    assert.doesNotMatch(source, /@\/services\/storage/, `${relativePath} cannot return to legacy raw storage`)
  }
  assert.match(payloadBootstrapSource, /readApplicationDataRecord<[^>]+>\('SETTINGS'\)/, 'portable export consumes strict application-record reads')
  assert.match(resetBootstrapSource, /readApplicationDataRecord<[^>]+>\('PROVIDERS'\)/, 'portable reset preparation consumes a strict provider-record read')
  assert.match(resetBootstrapSource, /removeRawApplicationDataRecords\(RESET_RAW_STORAGE_KEYS\)/, 'portable reset clears raw records through the bootstrap record composition')
  assert.doesNotMatch(bootstrapSource, /@\/services\/portableData/, 'production composition cannot return to the deleted portable data service')
  assert.equal(fs.existsSync(path.join(root, 'src/services/portableData.ts')), false, 'the superseded portable data service stays deleted')
  const portableInitializationIndex = bootstrapHookSource.indexOf('initializePortableDataApplication()')
  const conversationPersistenceInitializationIndex = bootstrapHookSource.indexOf('initializeConversationStorePersistence()')
  const skillInitializationIndex = bootstrapHookSource.indexOf('initializeConversationSkills()')
  const replyInitializationIndex = bootstrapHookSource.indexOf('initializeConversationReplyStart()')
  const hydrationIndex = bootstrapHookSource.indexOf("safeBootstrap(st('bootstrap.chatData'), loadChats)")
  assert.ok(portableInitializationIndex >= 0 && portableInitializationIndex < replyInitializationIndex && portableInitializationIndex < hydrationIndex, 'portable data commands bind after recovery and before presentation hydration')
  assert.ok(conversationPersistenceInitializationIndex > portableInitializationIndex && conversationPersistenceInitializationIndex < hydrationIndex, 'conversation-store persistence binds before Chat hydration')
  assert.ok(skillInitializationIndex > portableInitializationIndex && skillInitializationIndex < replyInitializationIndex && skillInitializationIndex < hydrationIndex, 'conversation skill commands bind before workflow composition and presentation hydration')
}

async function testAssistantConversationWorkspaceWritebackRecovery(runtimeModule) {
  const target = (name, expectedAuthorityRevision = 1) => Object.freeze({
    assistantRunId: `run-${name}`,
    conversationId: `conversation-run-${name}`,
    assistantMessageId: `message-${name}`,
    workspaceId: `workspace-message-${name}`,
    expectedAuthorityRevision,
    idempotencyKey: `receipt-message-${name}`,
  })
  const targets = [
    target('applied', 3),
    target('no-changes', 7),
    target('already-projected'),
    target('none'),
    target('ambiguous'),
    target('failed'),
    target('malformed'),
    target('other-workspace'),
    target('other-key'),
    target('other-revision'),
    target('missing-message'),
    target('projection-failed'),
  ]
  const targetsByMessage = new Map(targets.map((binding) => [binding.assistantMessageId, binding]))
  const lookupInputs = []
  const projections = []
  const acknowledged = []
  const completedProjections = new Map()
  const committed = (binding, outcomeStatus, authorityRevision, createdAt, overrides = {}) => Object.freeze({
    status: 'committed',
    receipt: Object.freeze({ ...binding, outcomeStatus, authorityRevision, createdAt, ...overrides }),
  })
  const runtime = runtimeModule.createAssistantConversationWorkspaceWritebackRecoveryRuntime({
    async listTargets() {
      return { targets: Object.freeze([...targets, targets[0]]), invalidTargetCount: 1 }
    },
    async lookupReceipt(input) {
      lookupInputs.push(input)
      const binding = targetsByMessage.get(input.assistantMessageId)
      switch (input.assistantMessageId) {
        case 'message-applied':
          return committed(binding, 'applied', 4, 400)
        case 'message-no-changes':
          return committed(binding, 'no_changes', 7, 700)
        case 'message-already-projected':
        case 'message-missing-message':
        case 'message-projection-failed':
          return committed(binding, 'applied', 2, 200)
        case 'message-none':
          return Object.freeze({ status: 'none' })
        case 'message-ambiguous':
          return Object.freeze({ status: 'ambiguous' })
        case 'message-failed':
          return Object.freeze({ status: 'failed', code: 'invalid_receipt' })
        case 'message-malformed':
          return committed(binding, 'applied', 2, 200, { assistantMessageId: 'different-message' })
        case 'message-other-workspace':
          return committed(binding, 'applied', 2, 200, { workspaceId: 'different-workspace' })
        case 'message-other-key':
          return committed(binding, 'applied', 2, 200, { idempotencyKey: 'different-key' })
        case 'message-other-revision':
          return committed(binding, 'applied', 3, 200, { expectedAuthorityRevision: 2 })
        default:
          throw new Error('An unexpected binding reached receipt lookup.')
      }
    },
    async projectWorkspaceWritebackOutcome(projection) {
      projections.push(projection)
      if (projection.assistantMessageId === 'message-projection-failed') {
        throw new Error('Recovered trace projection failed.')
      }
      const result = projection.assistantMessageId === 'message-already-projected' ? 'unchanged'
        : projection.assistantMessageId === 'message-missing-message' ? 'missing' : 'projected'
      await Promise.resolve()
      completedProjections.set(projection.assistantRunId, result)
      return result
    },
    async markReconciled(binding) {
      acknowledged.push([binding, completedProjections.get(binding.assistantRunId)])
    },
  })
  const report = await runtime.reconcile({ signal: new AbortController().signal })

  assert.deepEqual(report, {
    status: 'completed',
    checkedRunCount: 12,
    projectedReceiptCount: 2,
    noReceiptCount: 1,
    ambiguousReceiptCount: 1,
    failedReceiptCount: 7,
    skippedRunCount: 3,
  }, 'receipt-only recovery reports every committed, absent, ambiguous, failed, and skipped identity')
  assert.equal(Object.isFrozen(report), true, 'receipt-only recovery returns a frozen bounded report')
  assert.deepEqual(lookupInputs, targets.map(({ assistantRunId, conversationId, assistantMessageId }) => ({
    assistantRunId, conversationId, assistantMessageId,
  })), 'duplicate bindings perform no receipt I/O and lookup receives only the exact identity triple')
  assert.equal(lookupInputs.every(Object.isFrozen), true, 'every receipt lookup identity is frozen')
  assert.deepEqual(projections.map((projection) => projection.assistantMessageId), [
    'message-applied', 'message-no-changes', 'message-already-projected', 'message-missing-message', 'message-projection-failed',
  ], 'only validated committed receipts matching every binding field reach the projection port')
  assert.deepEqual(acknowledged, [
    [targetsByMessage.get('message-applied'), 'projected'],
    [targetsByMessage.get('message-no-changes'), 'projected'],
    [targetsByMessage.get('message-already-projected'), 'unchanged'],
  ], 'only durable or already present projections are acknowledged; missing and failed writes remain retryable')
  assert.deepEqual(projections[0], {
    assistantRunId: 'run-applied',
    conversationId: 'conversation-run-applied',
    assistantMessageId: 'message-applied',
    workspaceId: 'workspace-message-applied',
    repositoryAuthorityRevision: 3,
    idempotencyKey: 'receipt-message-applied',
    status: 'applied',
    origin: 'recovered',
    authorityRevision: 4,
    occurredAt: 400,
  }, 'recovery projects the exact durable applied receipt without reconstructing an effect')
  assert.equal(projections[1].status, 'no_changes', 'a durable no-change receipt is projected truthfully')
  assert.equal(projections.every(Object.isFrozen), true, 'every recovered receipt projection is frozen')
  assert.equal(projections.some((projection) => Object.hasOwn(projection, 'finalOutput')), false, 'recovery projects no assistant output')
  assert.equal(projections.some((projection) => Object.hasOwn(projection, 'latestUserInput')), false, 'recovery projects no user input')

  const preCancelled = new AbortController()
  preCancelled.abort(new Error('cancel before receipt recovery'))
  let cancelledTargetReads = 0
  let cancelledLookupCalls = 0
  let cancellationAcknowledgements = 0
  const cancelledRuntime = runtimeModule.createAssistantConversationWorkspaceWritebackRecoveryRuntime({
    async listTargets() {
      cancelledTargetReads += 1
      return { targets, invalidTargetCount: 0 }
    },
    async lookupReceipt(input, options) {
      cancelledLookupCalls += 1
      options.signal.throwIfAborted()
      return committed(targetsByMessage.get(input.assistantMessageId), 'applied', 4, 400)
    },
    async projectWorkspaceWritebackOutcome() {
      throw new Error('Cancelled receipt recovery must not project.')
    },
    async markReconciled() {
      cancellationAcknowledgements += 1
    },
  })
  const cancelledReport = await cancelledRuntime.reconcile({ signal: preCancelled.signal })
  assert.equal(cancelledReport.status, 'cancelled', 'pre-cancelled recovery terminates without receipt I/O')
  assert.equal(cancelledTargetReads, 0, 'pre-cancelled recovery reads no bindings')
  assert.equal(cancelledLookupCalls, 0, 'pre-cancelled recovery performs no lookup')

  const midReadCancellation = new AbortController()
  let midReadProjections = 0
  const midReadRuntime = runtimeModule.createAssistantConversationWorkspaceWritebackRecoveryRuntime({
    async listTargets() {
      return { targets: [targets[0]], invalidTargetCount: 0 }
    },
    async lookupReceipt(input) {
      midReadCancellation.abort(new Error('cancel during receipt read'))
      return committed(targetsByMessage.get(input.assistantMessageId), 'applied', 4, 400)
    },
    async projectWorkspaceWritebackOutcome() {
      midReadProjections += 1
      return 'projected'
    },
    async markReconciled() {
      cancellationAcknowledgements += 1
    },
  })
  const midReadReport = await midReadRuntime.reconcile({ signal: midReadCancellation.signal })
  assert.equal(midReadReport.status, 'cancelled', 'cancellation observed after lookup suppresses recovered projection')
  assert.equal(midReadProjections, 0, 'post-read cancellation projects no committed receipt')
  assert.equal(cancellationAcknowledgements, 0, 'cancelled receipt recovery acknowledges no binding')
}

async function testTavernChatWorkspaceWritebackResolver(workspaceModule) {
  let digestCalls = 0
  const digestProvider = {
    async digestCanonicalPayload(value, options) {
      digestCalls += 1
      if (options.signal.aborted) throw options.signal.reason ?? new Error('cancelled')
      return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
    },
  }
  const mutableHandoff = {
    schema: workspaceModule.TAVERN_CHAT_WORKSPACE_WRITEBACK_HANDOFF_SCHEMA,
    assistantRunId: 'workspace-resolver-run',
    conversationId: 'workspace-resolver-conversation',
    assistantMessageId: 'workspace-resolver-message',
    workspaceId: 'workspace-resolver',
    repositoryAuthorityRevision: 4,
    latestUserInput: 'Keep the captured workspace identity.',
    selectedSceneId: 'workspace-resolver-scene',
    orderedCharacterIds: ['workspace-resolver-character'],
    policy: {
      schema: workspaceModule.TAVERN_CHAT_WORKSPACE_WRITEBACK_POLICY_SCHEMA,
      summary: 'commit',
      characterUpdates: 'review',
      lorebookUpdates: 'review',
      relationshipMemoryUpdates: 'review',
      sceneUpdates: 'review',
    },
    occurredAt: 400,
    idempotencyKey: `islemind.chat-workspace-writeback.v1:sha256:${'a'.repeat(64)}`,
  }
  const resolver = workspaceModule.createTavernChatWorkspaceWritebackChangeSetResolver({
    handoff: mutableHandoff,
    digestProvider,
  })
  mutableHandoff.latestUserInput = 'mutated after resolver construction'
  mutableHandoff.orderedCharacterIds[0] = 'mutated-character'
  mutableHandoff.policy.summary = 'review'

  const intent = Object.freeze({
    assistantRunId: 'workspace-resolver-run',
    conversationId: 'workspace-resolver-conversation',
    assistantMessageId: 'workspace-resolver-message',
    workspaceId: 'workspace-resolver',
    expectedAuthorityRevision: 4,
    idempotencyKey: `islemind.chat-workspace-writeback.v1:sha256:${'a'.repeat(64)}`,
    finalOutput: 'Use the exact final workspace output.',
  })
  const liveSignal = new AbortController().signal
  const ready = await resolver.resolve(intent, { signal: liveSignal })
  assert.equal(ready.status, 'ready', 'the resolver admits an exact pre-execution handoff')
  assert.equal(ready.changeSet.latestUserInput, 'Keep the captured workspace identity.', 'the resolver detaches the captured user input')
  assert.deepEqual(ready.changeSet.orderedCharacterIds, ['workspace-resolver-character'], 'the resolver detaches ordered character selection')
  assert.equal(ready.changeSet.activeScopeId, intent.workspaceId, 'the resolver binds the active scope to the generic workspace identity')
  assert.equal(ready.changeSet.finalOutput, intent.finalOutput, 'the resolver binds the exact final output')
  assert.deepEqual(ready.changeSet.applicationOptions, {
    commitSummary: true,
    commitCharacterDraft: false,
    commitLorebookDraft: false,
    commitRelationshipMemoryCandidateIds: [],
    commitSceneChange: false,
    storePendingProposals: true,
  }, 'captured commit/review policy maps to summary commit plus pending review proposals')
  assert.equal(Object.isFrozen(ready), true, 'the resolver freezes its ready outcome')
  assert.equal(Object.isFrozen(ready.changeSet), true, 'the resolver freezes the change set')
  assert.equal(Object.isFrozen(ready.changeSet.orderedCharacterIds), true, 'the resolver freezes nested selection')
  assert.equal(
    ready.changeSet.digest,
    `sha256:${createHash('sha256').update(
      workspaceModule.canonicalizeTavernChatWorkspaceWritebackChangeSet(ready.changeSet),
      'utf8',
    ).digest('hex')}`,
    'the resolver digest covers the exact fixed-order canonical change set',
  )

  const callsBeforeMismatch = digestCalls
  const mismatch = await resolver.resolve(
    { ...intent, expectedAuthorityRevision: intent.expectedAuthorityRevision + 1 },
    { signal: liveSignal },
  )
  assert.equal(mismatch.status, 'failed', 'authority drift fails before storage')
  assert.equal(digestCalls, callsBeforeMismatch, 'identity drift performs no digest or store-adjacent work')

  const invalidResolver = workspaceModule.createTavernChatWorkspaceWritebackChangeSetResolver({
    handoff: { ...mutableHandoff, schema: 'invalid-handoff' },
    digestProvider,
  })
  const invalid = await invalidResolver.resolve(intent, { signal: liveSignal })
  assert.equal(invalid.status, 'failed', 'a malformed handoff fails closed')

  const cancellation = new AbortController()
  const cancellationReason = new Error('cancel during workspace change-set digest')
  const cancellingResolver = workspaceModule.createTavernChatWorkspaceWritebackChangeSetResolver({
    handoff: {
      ...mutableHandoff,
      schema: workspaceModule.TAVERN_CHAT_WORKSPACE_WRITEBACK_HANDOFF_SCHEMA,
      latestUserInput: 'Keep the captured workspace identity.',
      orderedCharacterIds: ['workspace-resolver-character'],
      policy: {
        ...mutableHandoff.policy,
        summary: 'commit',
      },
    },
    digestProvider: {
      async digestCanonicalPayload() {
        cancellation.abort(cancellationReason)
        throw cancellationReason
      },
    },
  })
  await assert.rejects(
    () => cancellingResolver.resolve(intent, { signal: cancellation.signal }),
    (error) => error === cancellationReason,
    'mid-digest cancellation preserves the exact cancellation reason',
  )
}

async function testPortableTavernWorkspaceImportWithConcreteRepositories(workspaceModule) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'islemind-portable-tavern-import-'))
  const databasePath = path.join(tempRoot, 'workspace.db')
  const backupValues = new Map()
  const throwIfAborted = (signal) => {
    if (signal?.aborted) throw signal.reason ?? new Error('cancelled')
  }
  const digest = {
    async digest(value, signal) {
      throwIfAborted(signal)
      return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
    },
  }
  const createBackupStore = (values, afterCreate) => ({
    async read(backupId, signal) {
      throwIfAborted(signal)
      return values.get(backupId) ?? null
    },
    async create(backupId, value, signal) {
      throwIfAborted(signal)
      if (values.has(backupId)) return 'exists'
      values.set(backupId, value)
      await afterCreate?.(backupId, value)
      return 'created'
    },
  })
  const createSnapshot = (id, name, updatedAt) => workspaceModule.upsertTavernCharacter(
    workspaceModule.createEmptyTavernSnapshot(updatedAt - 1),
    { id, name },
    updatedAt,
  )
  const sourceSnapshot = createSnapshot('portable-source-character', 'Portable Source', 101)
  const linkedSourceSnapshot = createSnapshot('portable-linked-source-character', 'Portable Linked Source', 102)
  const targetSnapshot = createSnapshot('portable-target-character', 'Portable Target', 201)
  const alternateTargetSnapshot = createSnapshot('portable-alternate-character', 'Portable Alternate', 202)
  const input = {
    backupId: 'portable-concrete-restart',
    entries: [{ scopeId: 'portable-target', snapshot: targetSnapshot }],
    activeScopeLinks: { 'portable-conversation': 'portable-target' },
    activeScopeOptions: { conversationIds: ['portable-conversation'] },
  }
  let database
  let repository
  let replaceCalls = 0

  try {
    database = new Database(databasePath, { create: true })
    repository = workspaceModule.createSqliteTavernWorkspaceRepository({
      databaseProvider: createBunSqliteProvider(database),
      codec: workspaceModule.tavernSnapshotCodec,
      now: () => 100,
    })
    const sourceCreated = await repository.replaceAll({
      scopes: [
        { scopeId: 'portable-source', snapshot: sourceSnapshot, updatedAt: 101 },
        { scopeId: 'portable-linked-source', snapshot: linkedSourceSnapshot, updatedAt: 102 },
      ],
      activeScopeLinks: { 'portable-conversation': 'portable-linked-source' },
      expectedRepositoryRevision: 0,
      updatedAt: 110,
    })
    assert.equal(sourceCreated.ok, true, 'portable SQLite fixture creates the complete source repository')

    const trackedRepository = {
      load(options) {
        return repository.load(options)
      },
      async replaceAll(replacement, options) {
        replaceCalls += 1
        return repository.replaceAll(replacement, options)
      },
    }
    const createRuntime = (repositoryPort = trackedRepository, backups = createBackupStore(backupValues)) =>
      workspaceModule.createTavernPortableWorkspaceImportRuntime({
        repository: repositoryPort,
        backups,
        digest,
        now: () => 300,
      })
    let runtime = createRuntime()
    const imported = await runtime.importWorkspace(input)
    assert.equal(
      imported.ok,
      true,
      `portable Tavern import commits through the concrete SQLite repository: ${JSON.stringify({ imported, backup: backupValues.get(input.backupId) })}`,
    )
    assert.equal(imported.value.status, 'imported')
    assert.equal(imported.value.effect, 'committed')
    assert.equal(imported.value.cancellationObserved, false)
    assert.equal(replaceCalls, 1, 'portable import performs one atomic replacement')
    const backupRaw = backupValues.get(input.backupId)
    assert.equal(typeof backupRaw, 'string', 'portable import retains one immutable named backup')
    assert.equal(await createBackupStore(backupValues).create(input.backupId, 'forged-overwrite'), 'exists')
    assert.equal(backupValues.get(input.backupId), backupRaw, 'portable backup compare-create never overwrites existing evidence')
    const importedRepository = await repository.load()
    assert.equal(importedRepository.ok, true)
    assert.deepEqual(importedRepository.value.scopes.map((scope) => scope.scopeId), ['portable-target'])
    assert.deepEqual(importedRepository.value.activeScopeLinks, { 'portable-conversation': 'portable-target' })

    const replay = await runtime.importWorkspace(input)
    assert.equal(replay.ok, true)
    assert.equal(replay.value.status, 'already_imported', 'same-operation retry reconciles the verified target')
    assert.equal(replaceCalls, 1, 'same-operation retry does not repeat the repository mutation')
    const targetMismatch = await runtime.importWorkspace({
      ...input,
      entries: [{ scopeId: 'portable-target', snapshot: alternateTargetSnapshot }],
    })
    assert.equal(targetMismatch.ok, false)
    assert.equal(targetMismatch.error.code, 'backup_mismatch', 'an existing backup cannot authorize a different portable target')

    database.close()
    database = new Database(databasePath)
    repository = workspaceModule.createSqliteTavernWorkspaceRepository({
      databaseProvider: createBunSqliteProvider(database),
      codec: workspaceModule.tavernSnapshotCodec,
      now: () => 400,
    })
    runtime = createRuntime()
    const restarted = await runtime.importWorkspace(input)
    assert.equal(restarted.ok, true, 'portable import reconciles after a concrete SQLite close and reopen')
    assert.equal(restarted.value.status, 'already_imported')
    const restored = await runtime.restore(input.backupId)
    assert.equal(restored.ok, true, 'portable restore commits the immutable source after SQLite restart')
    assert.equal(restored.value.status, 'restored')
    assert.equal(restored.value.effect, 'committed')

    database.close()
    database = new Database(databasePath)
    repository = workspaceModule.createSqliteTavernWorkspaceRepository({
      databaseProvider: createBunSqliteProvider(database),
      codec: workspaceModule.tavernSnapshotCodec,
      now: () => 500,
    })
    runtime = createRuntime()
    const reloadedSource = await repository.load()
    assert.equal(reloadedSource.ok, true)
    assert.deepEqual(
      reloadedSource.value.scopes.map((scope) => scope.scopeId),
      ['portable-linked-source', 'portable-source'],
      'portable restore survives concrete SQLite close and reopen with every source scope',
    )
    assert.deepEqual(reloadedSource.value.activeScopeLinks, { 'portable-conversation': 'portable-linked-source' })
    const restoredAgain = await runtime.restore(input.backupId)
    assert.equal(restoredAgain.ok, true)
    assert.equal(restoredAgain.value.status, 'already_restored', 'repeated restore reconciles without another mutation')

    const parsedMismatchBackup = JSON.parse(backupRaw)
    parsedMismatchBackup.backupId = 'portable-digest-mismatch'
    parsedMismatchBackup.sourceIdentity.digest = `sha256:${'0'.repeat(64)}`
    const mismatchBackups = new Map([['portable-digest-mismatch', JSON.stringify(parsedMismatchBackup)]])
    const digestMismatch = await createRuntime(trackedRepository, createBackupStore(mismatchBackups)).importWorkspace({
      ...input,
      backupId: 'portable-digest-mismatch',
    })
    assert.equal(digestMismatch.ok, false)
    assert.equal(digestMismatch.error.code, 'backup_mismatch', 'portable restore rejects backup content with a mismatched digest identity')

    const corruptBackups = new Map([['portable-corrupt', '{not-json']])
    const corrupt = await createRuntime(trackedRepository, createBackupStore(corruptBackups)).importWorkspace({
      ...input,
      backupId: 'portable-corrupt',
    })
    assert.equal(corrupt.ok, false)
    assert.equal(corrupt.error.code, 'backup_corrupt', 'portable import rejects corrupt backup evidence')

    const oversizedBackups = new Map([['portable-oversized', 'x'.repeat(1025)]])
    const oversizedRuntime = workspaceModule.createTavernPortableWorkspaceImportRuntime({
      repository: trackedRepository,
      backups: createBackupStore(oversizedBackups),
      digest,
      now: () => 500,
      maxRepositoryCharacters: 1024,
      maxBackupCharacters: 1024,
    })
    const oversized = await oversizedRuntime.importWorkspace({ ...input, backupId: 'portable-oversized' })
    assert.equal(oversized.ok, false)
    assert.equal(oversized.error.code, 'backup_oversized', 'portable import rejects oversized backup evidence before mutation')
  } finally {
    database?.close()
    if (fs.existsSync(databasePath)) fs.rmSync(databasePath, { force: true })
    if (fs.existsSync(tempRoot)) fs.rmdirSync(tempRoot)
  }

  async function createKeyValueHarness(name, options = {}) {
    const rawStorage = new Map()
    const storage = {
      async get(key, signal) {
        throwIfAborted(signal)
        return rawStorage.get(key) ?? null
      },
      async set(key, value, signal) {
        throwIfAborted(signal)
        rawStorage.set(key, value)
      },
      async remove(key, signal) {
        throwIfAborted(signal)
        rawStorage.delete(key)
      },
      async runExclusive(_key, work) {
        return work()
      },
    }
    const baseRepository = workspaceModule.createKeyValueTavernWorkspaceRepository({
      storage,
      codec: workspaceModule.tavernSnapshotCodec,
      now: () => 600,
    })
    const created = await baseRepository.replaceAll({
      scopes: [{ scopeId: `${name}-source`, snapshot: sourceSnapshot, updatedAt: 601 }],
      activeScopeLinks: {},
      expectedRepositoryRevision: 0,
      updatedAt: 601,
    })
    assert.equal(created.ok, true)
    const values = new Map()
    let replaceCount = 0
    const repositoryPort = options.wrapRepository?.(baseRepository) ?? {
      load(loadOptions) {
        return baseRepository.load(loadOptions)
      },
      async replaceAll(replacement, replaceOptions) {
        replaceCount += 1
        return baseRepository.replaceAll(replacement, replaceOptions)
      },
    }
    const backupStore = createBackupStore(values, options.afterBackupCreate)
    const runtime = workspaceModule.createTavernPortableWorkspaceImportRuntime({
      repository: repositoryPort,
      backups: backupStore,
      digest,
      now: () => 700,
    })
    return {
      baseRepository,
      backupStore,
      input: {
        backupId: `portable-${name}`,
        entries: [{ scopeId: `${name}-target`, snapshot: targetSnapshot }],
        activeScopeLinks: {},
      },
      rawStorage,
      replaceCount: () => replaceCount,
      runtime,
      values,
    }
  }

  const keyValue = await createKeyValueHarness('key-value')
  const keyValueSource = await keyValue.baseRepository.load()
  assert.equal(keyValueSource.ok, true)
  const keyValuePlan = { ...keyValue.input, expectedSourceRevision: keyValueSource.value.revision }
  const keyValueImported = await keyValue.runtime.importWorkspace(keyValuePlan)
  assert.equal(keyValueImported.ok, true, 'portable import runs through the browser-compatible key-value repository')
  assert.equal(keyValueImported.value.status, 'imported')
  assert.equal((await keyValue.runtime.importWorkspace(keyValuePlan)).value.status, 'already_imported',
    'a retry compares the planned revision to the immutable source, not the already-imported target')
  const keyValueMismatchedReplay = await keyValue.runtime.importWorkspace({ ...keyValuePlan, expectedSourceRevision: keyValuePlan.expectedSourceRevision + 1 })
  assert.equal(keyValueMismatchedReplay.error.code, 'backup_mismatch')
  assert.equal(keyValueMismatchedReplay.error.details.effect, 'backup', 'a conflicting retry keeps the existing backup eligible for recovery')
  assert.equal((await keyValue.runtime.restore(keyValue.input.backupId)).value.status, 'restored')

  const preCancelledHarness = await createKeyValueHarness('pre-cancelled')
  const preCancelled = new AbortController()
  preCancelled.abort(new Error('cancel before portable import'))
  const preCancelledResult = await preCancelledHarness.runtime.importWorkspace(
    preCancelledHarness.input,
    { signal: preCancelled.signal },
  )
  assert.equal(preCancelledResult.ok, false)
  assert.equal(preCancelledResult.error.code, 'cancelled_before_effect')
  assert.equal(preCancelledHarness.values.size, 0, 'pre-effect cancellation creates no backup')
  assert.equal(preCancelledHarness.replaceCount(), 0, 'pre-effect cancellation creates no target effect')

  const afterBackupController = new AbortController()
  const afterBackupHarness = await createKeyValueHarness('after-backup', {
    afterBackupCreate() {
      afterBackupController.abort(new Error('cancel after portable backup'))
    },
  })
  const afterBackup = await afterBackupHarness.runtime.importWorkspace(
    afterBackupHarness.input,
    { signal: afterBackupController.signal },
  )
  assert.equal(afterBackup.ok, false)
  assert.equal(afterBackup.error.code, 'cancelled_after_backup')
  assert.equal(afterBackupHarness.values.size, 1, 'post-backup cancellation retains recoverable evidence')
  assert.equal(afterBackupHarness.replaceCount(), 0, 'post-backup cancellation does not mutate the target')

  const uncertainCommitHarness = await createKeyValueHarness('uncertain-commit', {
    wrapRepository(baseRepository) {
      return {
        load(options) {
          return baseRepository.load(options)
        },
        async replaceAll(replacement, options) {
          const receipt = await baseRepository.replaceAll(replacement, options)
          if (!receipt.ok) return receipt
          throw new Error('injected transport loss after portable commit')
        },
      }
    },
  })
  const uncertainCommit = await uncertainCommitHarness.runtime.importWorkspace(uncertainCommitHarness.input)
  assert.equal(uncertainCommit.ok, true, 'uncertain portable commit reconciles the exact repository reload')
  assert.equal(uncertainCommit.value.status, 'imported')
  assert.equal(uncertainCommit.value.effect, 'committed')

  const afterCommitController = new AbortController()
  const afterCommitHarness = await createKeyValueHarness('after-commit', {
    wrapRepository(baseRepository) {
      return {
        load(options) {
          return baseRepository.load(options)
        },
        async replaceAll(replacement, options) {
          const receipt = await baseRepository.replaceAll(replacement, options)
          if (receipt.ok) afterCommitController.abort(new Error('cancel after portable commit'))
          return receipt
        },
      }
    },
  })
  const afterCommit = await afterCommitHarness.runtime.importWorkspace(
    afterCommitHarness.input,
    { signal: afterCommitController.signal },
  )
  assert.equal(afterCommit.ok, true, 'post-commit cancellation preserves a verified committed result')
  assert.equal(afterCommit.value.effect, 'committed')
  assert.equal(afterCommit.value.cancellationObserved, true)

  let sourceDriftHarness
  sourceDriftHarness = await createKeyValueHarness('source-drift', {
    async afterBackupCreate() {
      const changed = await sourceDriftHarness.baseRepository.createScope({
        scopeId: 'source-drift-concurrent',
        snapshot: alternateTargetSnapshot,
        updatedAt: 800,
      })
      assert.equal(changed.ok, true)
    },
  })
  const sourceDrift = await sourceDriftHarness.runtime.importWorkspace(sourceDriftHarness.input)
  assert.equal(sourceDrift.ok, false)
  assert.equal(sourceDrift.error.code, 'source_drift', 'source CAS drift after backup refuses to rebase the import')
  assert.equal((await sourceDriftHarness.baseRepository.getScope('source-drift-concurrent')).ok, true)

  const restoreDriftHarness = await createKeyValueHarness('restore-drift')
  assert.equal((await restoreDriftHarness.runtime.importWorkspace(restoreDriftHarness.input)).ok, true)
  const postImportChange = await restoreDriftHarness.baseRepository.createScope({
    scopeId: 'restore-drift-newer',
    snapshot: alternateTargetSnapshot,
    updatedAt: 900,
  })
  assert.equal(postImportChange.ok, true)
  const refusedRestore = await restoreDriftHarness.runtime.restore(restoreDriftHarness.input.backupId)
  assert.equal(refusedRestore.ok, false)
  assert.equal(refusedRestore.error.code, 'source_drift', 'restore refuses to overwrite post-import repository drift')
  assert.equal((await restoreDriftHarness.baseRepository.getScope('restore-drift-newer')).ok, true)
}

async function testTavernWorkspaceCapacity(workspaceModule) {
  const database = new Database(':memory:')
  const storage = new Map()
  const options = { codec: workspaceModule.tavernSnapshotCodec, now: () => 100 }
  const snapshot = workspaceModule.createEmptyTavernSnapshot(100)
  try {
    const repositories = {
      sqlite: workspaceModule.createSqliteTavernWorkspaceRepository({
        ...options, databaseProvider: createBunSqliteProvider(database),
      }),
      keyValue: workspaceModule.createKeyValueTavernWorkspaceRepository({
        ...options,
        storage: {
          async get(key) { return storage.get(key) },
          async set(key, value) { storage.set(key, value) },
          async remove(key) { storage.delete(key) },
        },
      }),
    }
    for (const [name, repository] of Object.entries(repositories)) {
      const seed = await repository.replaceAll({
        expectedRepositoryRevision: 0,
        scopes: Array.from({ length: 511 }, (_, index) => ({ scopeId: `scope-${index}`, snapshot })),
        activeScopeLinks: Object.fromEntries(Array.from({ length: 2047 }, (_, index) => [`chat-${index}`, 'scope-0'])),
      })
      assert.equal(seed.ok, true, `${name} seeds just below both limits`)
      const lastScope = await repository.createScope({ scopeId: 'last', snapshot })
      assert.equal(lastScope.ok, true, `${name} admits the 512th workspace`)
      const lastLink = await repository.setActiveScope({
        conversationScopeId: 'last-chat', activeScopeId: 'last', expectedRepositoryRevision: seed.value.revision + 1,
      })
      assert.equal(lastLink.ok, true, `${name} admits the 2048th link`)
      const full = await repository.load()
      assert.equal(full.ok, true)
      const extraLink = await repository.setActiveScope({
        conversationScopeId: 'extra-chat', activeScopeId: 'last', expectedRepositoryRevision: full.value.revision,
      })
      const extraScope = await repository.createScope({ scopeId: 'extra', snapshot })
      const extraCopy = await repository.duplicateScope({
        sourceScopeId: 'last', targetScopeId: 'copy', expectedSourceRevision: lastScope.value.revision,
      })
      const reloaded = await repository.load()
      assert.deepEqual(
        [extraLink, extraScope, extraCopy, reloaded].map(result => result.ok ? 'ok' : result.error.code),
        ['validation_failed', 'validation_failed', 'validation_failed', 'ok'],
        `${name} rejects extra links, new workspaces and copies while preserving readability`,
      )
      assert.deepEqual(reloaded, full, `${name} leaves the data and repository revision unchanged`)

      const changed = await repository.setActiveScope({
        conversationScopeId: 'last-chat', activeScopeId: 'scope-1', expectedRepositoryRevision: full.value.revision,
      })
      assert.equal(changed.ok, true, `${name} can change a link at capacity`)
      const removed = await repository.setActiveScope({
        conversationScopeId: 'last-chat', activeScopeId: null, expectedRepositoryRevision: changed.value.repositoryRevision,
      })
      assert.equal(removed.ok, true, `${name} can remove a link at capacity`)
      const reused = await repository.setActiveScope({
        conversationScopeId: 'extra-chat', activeScopeId: 'last', expectedRepositoryRevision: removed.value.repositoryRevision,
      })
      assert.equal(reused.ok, true, `${name} reuses the freed link slot`)
    }
  } finally {
    database.close()
  }
}

async function testChatWorkspaceReviewRuntimeAndSqlitePort(workspaceModule) {
  const database = new Database(':memory:')
  const databaseProvider = createBunSqliteProvider(database)
  const signal = () => new AbortController().signal
  const conversationId = 'chat-review-conversation'
  const workspaceId = 'chat-review-workspace'
  const pendingWritebackId = 'chat-review-private-writeback'
  const characterId = 'chat-review-character'
  const createPrivatePendingSnapshot = (id, updatedAt) => {
    const snapshotWithCharacter = workspaceModule.upsertTavernCharacter(
      workspaceModule.createEmptyTavernSnapshot(updatedAt - 2),
      { id: characterId, name: 'Review Character' },
      updatedAt - 1,
    )
    return workspaceModule.upsertTavernPendingWriteback(
      snapshotWithCharacter,
      {
        id,
        relationshipMemoryCandidates: [{
          id: `${id}-memory`,
          characterId,
          kind: 'boundary',
          content: 'Private content must never enter the Chat review projection.',
          suggestedUserVisible: false,
          reason: 'Private candidate requires explicit confirmation.',
          requiresUserConfirmation: true,
        }],
        evidence: [`memory-candidate:${id}-memory`],
      },
      updatedAt,
    )
  }

  try {
    const repository = workspaceModule.createSqliteTavernWorkspaceRepository({
      databaseProvider,
      codec: workspaceModule.tavernSnapshotCodec,
      now: () => 100,
    })
    const created = await repository.createScope({
      scopeId: workspaceId,
      snapshot: createPrivatePendingSnapshot(pendingWritebackId, 100),
      updatedAt: 100,
    }, { signal: signal() })
    assert.equal(created.ok, true, 'Chat review fixture creates one canonical workspace scope')
    const linked = await repository.setActiveScope({
      conversationScopeId: conversationId,
      activeScopeId: workspaceId,
      expectedRepositoryRevision: 1,
      updatedAt: 101,
    }, { signal: signal() })
    assert.equal(linked.ok, true, 'Chat review fixture links the exact conversation to its workspace')
    assert.equal(linked.value.repositoryRevision, 2)

    const storage = await databaseProvider.get()
    let reads = 0
    let fullScans = 0
    const measuredProvider = {
      async get() {
        return {
          ...storage,
          async transaction(work) {
            reads += 1
            return storage.transaction((transaction) => work({
              ...transaction,
              async getAll(...args) {
                fullScans += 1
                return transaction.getAll(...args)
              },
            }))
          },
        }
      },
    }
    const createScopePort = (provider = databaseProvider) => workspaceModule.createSqliteChatWorkspaceReviewScopePort({
      runtime: 'native',
      databaseProvider: provider,
      codec: workspaceModule.tavernSnapshotCodec,
      createEmptySnapshot: workspaceModule.createEmptyTavernSnapshot,
    })
    const createRuntime = (provider = databaseProvider) => workspaceModule.createChatWorkspaceReviewRuntime({
      application: {
        async resolveTavernActiveScopeId(id, options) {
          assert.equal(id, conversationId)
          assert.equal(options.signal instanceof AbortSignal, true)
          return workspaceId
        },
      },
      scopePort: createScopePort(provider),
      now: () => 200,
    })

    const runtime = workspaceModule.createChatWorkspaceReviewRuntime({ scopePort: createScopePort(measuredProvider), now: () => 200 })
    const loaded = await runtime.loadReview({ conversationId }, { signal: signal() })
    assert.equal(loaded.status, 'ready', 'Chat review loads the exact linked workspace')
    assert.deepEqual({ reads, fullScans }, { reads: 1, fullScans: 0 }, 'Chat review uses one indexed transaction and no repository scan')
    assert.equal(loaded.projection.workspaceId, workspaceId)
    assert.equal(loaded.projection.revision, 2, 'Chat review cursor uses repository authority, not snapshot time')
    assert.equal(loaded.projection.counts.pendingPrivateRelationshipMemoryCandidateCount, 1)
    assert.doesNotMatch(JSON.stringify(loaded.projection), /Private content|explicit confirmation/, 'Chat review projection never exposes private content or reasons')

    const reviewPort = createScopePort()
    const unlinkedChat = { conversationId: 'new-chat', workspaceId: 'new-chat' }
    const empty = await reviewPort.loadLinkedScope(unlinkedChat, { signal: signal() })
    assert.equal(empty.status, 'ready', 'an unlinked chat without a scope has an empty review in a populated repository')
    assert.equal(empty.repositoryRevision, linked.value.repositoryRevision)
    assert.deepEqual(empty.snapshot, workspaceModule.createEmptyTavernSnapshot(101))
    assert.equal((await repository.getScope(unlinkedChat.workspaceId)).error.code, 'not_found')

    database.query('INSERT INTO workspace_tavern_active_scope_links VALUES (?, ?, ?)').run(workspaceId, workspaceId, 101)
    const selfLink = await reviewPort.loadLinkedScope({ conversationId: workspaceId, workspaceId }, { signal: signal() })
    assert.equal(selfLink.status, 'failed', 'an explicit self-link is not an implicit default workspace')
    database.query('DELETE FROM workspace_tavern_active_scope_links WHERE conversationScopeId = ?').run(workspaceId)

    const expected = Object.freeze({ workspaceId, revision: 2 })
    const confirmationRequired = await runtime.approvePendingWriteback({
      conversationId,
      pendingWritebackId,
      expected,
    }, { signal: signal() })
    assert.equal(confirmationRequired.status, 'confirmation_required', 'private approval requires an exact runtime-issued confirmation')
    assert.deepEqual(confirmationRequired.confirmation, { revision: 2, privateMemoryCount: 1 })

    const wrongConfirmation = await runtime.approvePendingWriteback({
      conversationId,
      pendingWritebackId,
      expected,
      confirmation: { revision: 2, privateMemoryCount: 2 },
    }, { signal: signal() })
    assert.equal(wrongConfirmation.status, 'confirmation_required', 'a forged private-memory count cannot authorize approval')

    const approved = await runtime.approvePendingWriteback({
      conversationId,
      pendingWritebackId,
      expected,
      confirmation: confirmationRequired.confirmation,
    }, { signal: signal() })
    assert.equal(approved.status, 'updated', 'the exact confirmation commits the private writeback')
    assert.equal(approved.projection.revision, 3)
    assert.equal(approved.projection.counts.existingPrivateRelationshipMemoryCount, 1)
    assert.equal(approved.projection.counts.pendingWritebackCount, 0)

    const staleApproval = await runtime.approvePendingWriteback({
      conversationId,
      pendingWritebackId,
      expected,
      confirmation: confirmationRequired.confirmation,
    }, { signal: signal() })
    assert.equal(staleApproval.status, 'stale', 'a consumed authority cursor cannot approve again')

    const clearConfirmation = await runtime.clearPrivateMemory({
      conversationId,
      expected: { workspaceId, revision: 3 },
    }, { signal: signal() })
    assert.equal(clearConfirmation.status, 'confirmation_required')
    assert.deepEqual(clearConfirmation.confirmation, { revision: 3, privateMemoryCount: 1 })
    const cleared = await runtime.clearPrivateMemory({
      conversationId,
      expected: { workspaceId, revision: 3 },
      confirmation: clearConfirmation.confirmation,
    }, { signal: signal() })
    assert.equal(cleared.status, 'updated', 'private-memory purge requires and accepts only the exact confirmation')
    assert.equal(cleared.projection.revision, 4)
    assert.equal(cleared.projection.counts.totalPrivateRelationshipMemoryCount, 0)

    const preCancelled = new AbortController()
    preCancelled.abort(new Error('cancel before Chat review I/O'))
    assert.deepEqual(
      await runtime.loadReview({ conversationId }, { signal: preCancelled.signal }),
      { status: 'cancelled' },
      'pre-effect cancellation performs no Chat review load',
    )

    const currentScope = await repository.getScope(workspaceId, { signal: signal() })
    assert.equal(currentScope.ok, true)
    const pendingAfterClear = createPrivatePendingSnapshot('chat-review-post-effect', 300)
    const saved = await repository.saveScope({
      scopeId: workspaceId,
      expectedRevision: currentScope.value.revision,
      snapshot: pendingAfterClear,
      updatedAt: 300,
    }, { signal: signal() })
    assert.equal(saved.ok, true)
    const authorityBeforeDismiss = (await repository.load({ signal: signal() })).value.revision

    const postEffectController = new AbortController()
    const postEffectProvider = {
      async get() {
        const storage = await databaseProvider.get()
        return {
          ...storage,
          async transaction(work) {
            return storage.transaction((transaction) => work({
              ...transaction,
              async run(source, parameters = []) {
                const result = await transaction.run(source, parameters)
                if (source.includes('UPDATE workspace_tavern_scopes')) {
                  postEffectController.abort(new Error('cancel after Chat review scope update'))
                }
                return result
              },
            }))
          },
        }
      },
    }
    const postEffectRuntime = createRuntime(postEffectProvider)
    const postEffectLoaded = await postEffectRuntime.loadReview(
      { conversationId },
      { signal: postEffectController.signal },
    )
    assert.equal(postEffectLoaded.status, 'ready')
    assert.equal(postEffectLoaded.projection.revision, authorityBeforeDismiss)
    const committedAfterAbort = await postEffectRuntime.dismissPendingWriteback({
      conversationId,
      pendingWritebackId: 'chat-review-post-effect',
      expected: { workspaceId, revision: authorityBeforeDismiss },
    }, { signal: postEffectController.signal })
    assert.equal(committedAfterAbort.status, 'updated', 'a committed Chat review CAS remains authoritative after post-effect cancellation')
    assert.equal(committedAfterAbort.projection.revision, authorityBeforeDismiss + 1)
    assert.equal(committedAfterAbort.projection.counts.pendingWritebackCount, 0)

    const otherId = 'other-chat-workspace'
    const replacement = await repository.replaceAll({
      scopes: [workspaceId, otherId].map(scopeId => ({ scopeId, snapshot: createPrivatePendingSnapshot(pendingWritebackId, 410) })),
      activeScopeLinks: { [conversationId]: workspaceId },
      expectedRepositoryRevision: committedAfterAbort.projection.revision,
      updatedAt: 410,
    })
    assert.equal(replacement.ok, true)
    const command = { conversationId, pendingWritebackId, expected: { workspaceId, revision: replacement.value.revision } }
    const requested = await runtime.approvePendingWriteback(command, { signal: signal() })
    assert.equal(requested.status, 'confirmation_required')
    const confirmed = { ...command, confirmation: requested.confirmation }
    const changedBeforeWrite = workspaceModule.createChatWorkspaceReviewRuntime({
      scopePort: {
        ...reviewPort,
        async compareAndSwap(input, options) {
          const rebound = await repository.setActiveScope({
            conversationScopeId: conversationId, activeScopeId: otherId,
            expectedRepositoryRevision: command.expected.revision, updatedAt: 411,
          })
          assert.equal(rebound.ok, true)
          return reviewPort.compareAndSwap(input, options)
        },
      },
      now: () => 412,
    })
    const raced = await changedBeforeWrite.approvePendingWriteback(confirmed, { signal: signal() })
    assert.equal(raced.status, 'stale', 'a link change after the review read stops the pending write')
    const replay = await runtime.approvePendingWriteback(confirmed, { signal: signal() })
    assert.equal(replay.status, 'stale', 'a confirmation cannot follow the conversation to a different workspace')
    assert.equal(replay.projection.workspaceId, otherId)
    const afterRace = await repository.load()
    assert.equal(afterRace.value.revision, command.expected.revision + 1, 'only the link changed')
    assert.deepEqual(afterRace.value.scopes, replacement.value.scopes, 'both pending writebacks remain untouched')
    assert.equal((await createRuntime().loadReview({ conversationId }, { signal: signal() })).status, 'failed',
      'a custom link resolver still has to agree with the stored link')

    database.query('UPDATE workspace_tavern_scopes SET payloadJson = ? WHERE scopeId = ?').run('{invalid', workspaceId)
    assert.equal((await runtime.loadReview({ conversationId }, { signal: signal() })).status, 'ready',
      'reading one SQLite review does not decode other workspaces')
    assert.equal((await repository.load()).error.code, 'corrupt_record', 'full repository reads still validate every workspace')
    database.query('UPDATE workspace_tavern_scopes SET payloadJson = ? WHERE scopeId = ?').run('{invalid', otherId)
    assert.equal((await runtime.loadReview({ conversationId }, { signal: signal() })).status, 'failed',
      'a corrupt selected workspace cannot be displayed as an empty review')
  } finally {
    database.close()
  }
}

async function testChatWorkspaceReviewController(workspaceModule, controllerModule) {
  const projection = Object.freeze({
    schema: workspaceModule.CHAT_WORKSPACE_REVIEW_SCHEMA,
    conversationId: 'controller-conversation',
    workspaceId: 'controller-workspace',
    revision: 7,
    pendingWritebacks: Object.freeze([]),
    pendingWritebacksTruncated: false,
    counts: Object.freeze({
      pendingWritebackCount: 0,
      pendingReviewUnitCount: 0,
      pendingSummaryCount: 0,
      pendingCharacterCount: 0,
      pendingLorebookCount: 0,
      pendingRelationshipMemoryCandidateCount: 0,
      pendingPrivateRelationshipMemoryCandidateCount: 0,
      pendingPersistablePrivateRelationshipMemoryCandidateCount: 0,
      pendingSceneCount: 0,
      existingRelationshipMemoryCount: 0,
      existingPrivateRelationshipMemoryCount: 0,
      totalPrivateRelationshipMemoryCount: 0,
    }),
  })
  let firstSignal
  let releaseFirst
  let loadCount = 0
  const runtime = {
    async loadReview() {
      loadCount += 1
      if (loadCount === 1) {
        firstSignal = arguments[1].signal
        return new Promise((resolve) => {
          releaseFirst = resolve
        })
      }
      return { status: 'ready', projection }
    },
    async approvePendingWriteback() {
      return { status: 'failed', reason: 'Private runtime diagnostics must not reach presentation.' }
    },
    async dismissPendingWriteback() {
      return { status: 'failed', reason: 'Private runtime diagnostics must not reach presentation.' }
    },
    async clearPrivateMemory() {
      return { status: 'failed', reason: 'Private runtime diagnostics must not reach presentation.' }
    },
  }
  const controller = controllerModule.createChatWorkspaceReviewController({
    resolveRuntime: () => runtime,
  })
  const firstLoad = controller.load('controller-conversation')
  const secondLoad = controller.load('controller-conversation')
  assert.equal(firstSignal.aborted, true, 'a newer Chat review request aborts the stale operation')
  releaseFirst({ status: 'cancelled' })
  assert.deepEqual(await firstLoad, { status: 'superseded' }, 'a superseded review result cannot replace current presentation state')
  const ready = await secondLoad
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.state.cursor, { workspaceId: 'controller-workspace', revision: 7 }, 'presentation preserves the exact repository cursor')
  assert.equal(Object.isFrozen(ready.state), true)
  assert.equal(Object.isFrozen(ready.state.projection.pendingWritebacks), true)

  const failed = await controller.approve(ready.state, 'missing-writeback')
  assert.deepEqual(failed, { status: 'failed', code: 'execution_failed' })
  assert.doesNotMatch(JSON.stringify(failed), /Private runtime diagnostics/, 'controller never exposes runtime reason strings')
  controller.cancel()
}

async function testSqliteTavernChatWorkspaceWriteback(workspaceModule) {
  const database = new Database(':memory:')
  const databaseProvider = createBunSqliteProvider(database)
  const digestProvider = {
    async digestCanonicalPayload(value, options) {
      if (options.signal.aborted) throw options.signal.reason ?? new Error('cancelled')
      return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
    },
  }
  const liveSignal = () => new AbortController().signal
  const applicationOptions = Object.freeze({
    commitSummary: true,
    commitCharacterDraft: false,
    commitLorebookDraft: false,
    commitRelationshipMemoryCandidateIds: Object.freeze([]),
    commitSceneChange: false,
    storePendingProposals: true,
  })
  const resolver = {
    changeSet: undefined,
    async resolve() {
      return { status: 'ready', changeSet: this.changeSet }
    },
  }
  const createRuntime = (provider = databaseProvider) => workspaceModule.createChatWorkspaceWritebackRuntime({
    port: workspaceModule.createTavernChatWorkspaceWritebackAdapter({
      resolver,
      digestProvider,
      store: workspaceModule.createSqliteTavernChatWorkspaceWritebackStore({
        runtime: 'native',
        databaseProvider: provider,
        codec: workspaceModule.tavernSnapshotCodec,
        digestProvider,
      }),
    }),
  })
  const freezeChangeSet = (value) => Object.freeze({
    ...value,
    orderedCharacterIds: Object.freeze([...value.orderedCharacterIds]),
    applicationOptions: Object.freeze({
      ...value.applicationOptions,
      commitRelationshipMemoryCandidateIds: Object.freeze([
        ...value.applicationOptions.commitRelationshipMemoryCandidateIds,
      ]),
    }),
  })
  const createChangeSet = async (intent, overrides = {}) => {
    const draft = freezeChangeSet({
      schema: workspaceModule.TAVERN_CHAT_WORKSPACE_WRITEBACK_CHANGE_SET_SCHEMA,
      assistantRunId: intent.assistantRunId,
      conversationId: intent.conversationId,
      assistantMessageId: intent.assistantMessageId,
      workspaceId: intent.workspaceId,
      activeScopeId: intent.workspaceId,
      repositoryAuthorityRevision: intent.expectedAuthorityRevision,
      idempotencyKey: intent.idempotencyKey,
      latestUserInput: 'Remember the exact lantern promise.',
      finalOutput: intent.finalOutput,
      orderedCharacterIds: [],
      applicationOptions,
      occurredAt: 200,
      digest: `sha256:${'0'.repeat(64)}`,
      ...overrides,
    })
    const digest = await digestProvider.digestCanonicalPayload(
      workspaceModule.canonicalizeTavernChatWorkspaceWritebackChangeSet(draft),
      { signal: liveSignal() },
    )
    return freezeChangeSet({ ...draft, digest })
  }
  const createIntent = (overrides = {}) => Object.freeze({
    assistantRunId: 'chat-workspace-native-run',
    conversationId: 'chat-workspace-native-conversation',
    assistantMessageId: 'chat-workspace-native-message',
    workspaceId: 'chat-workspace-native',
    expectedAuthorityRevision: 1,
    idempotencyKey: 'chat-workspace-native-run:chat-workspace-native-message:1',
    finalOutput: 'The lantern promise remains intact.',
    ...overrides,
  })

  try {
    const repository = workspaceModule.createSqliteTavernWorkspaceRepository({
      databaseProvider,
      codec: workspaceModule.tavernSnapshotCodec,
      now: () => 100,
    })
    const created = await repository.createScope({
      scopeId: 'chat-workspace-native',
      snapshot: workspaceModule.createEmptyTavernSnapshot(100),
      updatedAt: 100,
    }, { signal: liveSignal() })
    assert.equal(created.ok, true, 'the native writeback fixture creates one durable workspace scope')

    const intent = createIntent()
    resolver.changeSet = await createChangeSet(intent)
    const applied = await createRuntime().writeback(intent, { signal: liveSignal() })
    assert.equal(applied.status, 'applied', 'native Chat workspace writeback commits the Tavern mutation and receipt atomically')
    assert.equal(applied.receipt.authorityRevision, 2, 'native writeback advances the repository authority exactly once')

    const replayed = await createRuntime().writeback(intent, { signal: liveSignal() })
    assert.equal(replayed.status, 'replayed', 'a fresh native adapter replays the durable receipt after reconstruction')
    assert.equal(replayed.receipt.authorityRevision, 2, 'restart replay preserves the committed authority revision')

    resolver.changeSet = freezeChangeSet({
      ...resolver.changeSet,
      latestUserInput: 'Forged content retaining the old digest.',
    })
    const forgedDigest = await createRuntime().writeback(intent, { signal: liveSignal() })
    assert.equal(forgedDigest.status, 'failed', 'changed canonical content cannot reuse the original digest')
    assert.equal(forgedDigest.code, 'port_failed', 'forged canonical content fails before durable replay lookup')

    resolver.changeSet = await createChangeSet(intent, { latestUserInput: 'A different frozen user turn.' })
    const changedPayload = await createRuntime().writeback(intent, { signal: liveSignal() })
    assert.equal(changedPayload.status, 'failed', 'the same idempotency key cannot authorize a different canonical change set')
    assert.equal(changedPayload.code, 'port_failed', 'canonical-payload mismatch fails through the explicit port receipt')

    const wrongScopeChangeSet = await createChangeSet(intent, { activeScopeId: 'different-workspace' })
    resolver.changeSet = wrongScopeChangeSet
    const wrongScope = await createRuntime().writeback(intent, { signal: liveSignal() })
    assert.equal(wrongScope.status, 'failed', 'one generic workspace identity cannot mutate another active scope')

    const staleIntent = createIntent({
      idempotencyKey: 'chat-workspace-native-stale',
    })
    resolver.changeSet = await createChangeSet(staleIntent)
    const stale = await createRuntime().writeback(staleIntent, { signal: liveSignal() })
    assert.equal(stale.status, 'conflict', 'stale repository authority fails without rebasing the writeback')
    assert.equal(stale.receipt.actualAuthorityRevision, 2, 'authority conflict reports the exact current repository revision')

    const noChangeIntent = createIntent({
      assistantRunId: 'chat-workspace-native-no-change-run',
      conversationId: 'chat-workspace-native-no-change-conversation',
      assistantMessageId: 'chat-workspace-native-no-change-message',
      expectedAuthorityRevision: 2,
      idempotencyKey: 'chat-workspace-native-no-change',
      finalOutput: '',
    })
    resolver.changeSet = await createChangeSet(noChangeIntent, { latestUserInput: '' })
    const noChanges = await createRuntime().writeback(noChangeIntent, { signal: liveSignal() })
    assert.equal(noChanges.status, 'no_changes', 'empty writeback content persists an explicit no-change receipt')
    assert.equal(noChanges.receipt.authorityRevision, 2, 'a no-change receipt does not advance authority')
    const replayedNoChanges = await createRuntime().writeback(noChangeIntent, { signal: liveSignal() })
    assert.equal(replayedNoChanges.status, 'no_changes', 'durable no-change replay remains a no-change outcome')

    const baseStorage = await databaseProvider.get()
    const forbiddenLookupCalls = { exec: 0, run: 0, transaction: 0, getFirst: 0 }
    const readOnlyLookupProvider = {
      async get() {
        return {
          async getAll(source, parameters) {
            return baseStorage.getAll(source, parameters)
          },
          async exec() {
            forbiddenLookupCalls.exec += 1
            throw new Error('Receipt lookup must not execute schema or mutation SQL.')
          },
          async run() {
            forbiddenLookupCalls.run += 1
            throw new Error('Receipt lookup must not run mutation SQL.')
          },
          async transaction() {
            forbiddenLookupCalls.transaction += 1
            throw new Error('Receipt lookup must not open a write transaction.')
          },
          async getFirst() {
            forbiddenLookupCalls.getFirst += 1
            throw new Error('Receipt lookup must detect ambiguity instead of selecting one row.')
          },
        }
      },
    }
    const receiptLookup = workspaceModule.createSqliteTavernChatWorkspaceWritebackReceiptLookup({
      runtime: 'native',
      databaseProvider: readOnlyLookupProvider,
    })
    const appliedReceipt = await receiptLookup.lookup({
      assistantRunId: intent.assistantRunId,
      conversationId: intent.conversationId,
      assistantMessageId: intent.assistantMessageId,
    }, { signal: liveSignal() })
    assert.deepEqual(appliedReceipt, {
      status: 'committed',
      receipt: {
        assistantRunId: intent.assistantRunId,
        conversationId: intent.conversationId,
        assistantMessageId: intent.assistantMessageId,
        workspaceId: intent.workspaceId,
        expectedAuthorityRevision: intent.expectedAuthorityRevision,
        idempotencyKey: intent.idempotencyKey,
        outcomeStatus: 'applied',
        authorityRevision: 2,
        createdAt: 200,
      },
    }, 'receipt lookup returns the exact validated applied receipt after adapter reconstruction')
    assert.equal(Object.isFrozen(appliedReceipt), true, 'the committed lookup outcome is frozen')
    assert.equal(Object.isFrozen(appliedReceipt.receipt), true, 'the committed lookup receipt is frozen')

    const noChangeReceipt = await receiptLookup.lookup({
      assistantRunId: noChangeIntent.assistantRunId,
      conversationId: noChangeIntent.conversationId,
      assistantMessageId: noChangeIntent.assistantMessageId,
    }, { signal: liveSignal() })
    assert.deepEqual(noChangeReceipt, {
      status: 'committed',
      receipt: {
        assistantRunId: noChangeIntent.assistantRunId,
        conversationId: noChangeIntent.conversationId,
        assistantMessageId: noChangeIntent.assistantMessageId,
        workspaceId: noChangeIntent.workspaceId,
        expectedAuthorityRevision: noChangeIntent.expectedAuthorityRevision,
        idempotencyKey: noChangeIntent.idempotencyKey,
        outcomeStatus: 'no_changes',
        authorityRevision: 2,
        createdAt: 200,
      },
    }, 'receipt lookup returns the exact validated no-change receipt')

    const absentReceipt = await receiptLookup.lookup({
      assistantRunId: 'receipt-absent-run',
      conversationId: 'receipt-absent-conversation',
      assistantMessageId: 'receipt-absent-message',
    }, { signal: liveSignal() })
    assert.deepEqual(absentReceipt, { status: 'none' }, 'a successful zero-row query returns an explicit absent receipt')
    assert.deepEqual(forbiddenLookupCalls, { exec: 0, run: 0, transaction: 0, getFirst: 0 }, 'receipt lookup performs no schema, mutation, transaction, or singular-read calls')

    const corruptIdentity = {
      assistantRunId: 'receipt-corrupt-run',
      conversationId: 'receipt-corrupt-conversation',
      assistantMessageId: 'receipt-corrupt-message',
    }
    database.query(`INSERT INTO workspace_tavern_chat_writeback_receipts
      (recordSchema, workspaceId, idempotencyKey, changeSetDigest, assistantRunId,
       conversationId, assistantMessageId, expectedAuthorityRevision, activeScopeId,
       outcomeStatus, authorityRevision, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      workspaceModule.TAVERN_CHAT_WORKSPACE_WRITEBACK_RECEIPT_RECORD_SCHEMA,
      'receipt-corrupt-workspace',
      'receipt-corrupt-key',
      `sha256:${'c'.repeat(64)}`,
      corruptIdentity.assistantRunId,
      corruptIdentity.conversationId,
      corruptIdentity.assistantMessageId,
      2,
      'receipt-corrupt-workspace',
      'applied',
      2,
      300,
    )
    assert.deepEqual(
      await receiptLookup.lookup(corruptIdentity, { signal: liveSignal() }),
      { status: 'failed', code: 'invalid_receipt' },
      'a corrupt authority receipt fails closed without projection authority',
    )

    const duplicateIdentity = {
      assistantRunId: 'receipt-duplicate-run',
      conversationId: 'receipt-duplicate-conversation',
      assistantMessageId: 'receipt-duplicate-message',
    }
    const insertDuplicateReceipt = (suffix) => database.query(`INSERT INTO workspace_tavern_chat_writeback_receipts
      (recordSchema, workspaceId, idempotencyKey, changeSetDigest, assistantRunId,
       conversationId, assistantMessageId, expectedAuthorityRevision, activeScopeId,
       outcomeStatus, authorityRevision, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      workspaceModule.TAVERN_CHAT_WORKSPACE_WRITEBACK_RECEIPT_RECORD_SCHEMA,
      `receipt-duplicate-workspace-${suffix}`,
      `receipt-duplicate-key-${suffix}`,
      `sha256:${suffix.repeat(64)}`,
      duplicateIdentity.assistantRunId,
      duplicateIdentity.conversationId,
      duplicateIdentity.assistantMessageId,
      5,
      `receipt-duplicate-workspace-${suffix}`,
      'no_changes',
      5,
      500,
    )
    insertDuplicateReceipt('a')
    insertDuplicateReceipt('b')
    assert.deepEqual(
      await receiptLookup.lookup(duplicateIdentity, { signal: liveSignal() }),
      { status: 'ambiguous' },
      'two independently valid matching receipts cannot be collapsed into one authority',
    )

    const lookupCancellation = new AbortController()
    const cancellingLookup = workspaceModule.createSqliteTavernChatWorkspaceWritebackReceiptLookup({
      runtime: 'native',
      databaseProvider: {
        async get() {
          return {
            ...baseStorage,
            async getAll(source, parameters) {
              lookupCancellation.abort(new Error('cancel during receipt SELECT'))
              return baseStorage.getAll(source, parameters)
            },
          }
        },
      },
    })
    assert.deepEqual(
      await cancellingLookup.lookup({
        assistantRunId: intent.assistantRunId,
        conversationId: intent.conversationId,
        assistantMessageId: intent.assistantMessageId,
      }, { signal: lookupCancellation.signal }),
      { status: 'cancelled' },
      'cancellation observed during the bounded SELECT suppresses the committed receipt',
    )

    const missingSchemaDatabase = new Database(':memory:')
    try {
      const missingSchemaLookup = workspaceModule.createSqliteTavernChatWorkspaceWritebackReceiptLookup({
        runtime: 'native',
        databaseProvider: createBunSqliteProvider(missingSchemaDatabase),
      })
      assert.deepEqual(
        await missingSchemaLookup.lookup({
          assistantRunId: 'missing-schema-run',
          conversationId: 'missing-schema-conversation',
          assistantMessageId: 'missing-schema-message',
        }, { signal: liveSignal() }),
        { status: 'failed', code: 'persistence_failed' },
        'a missing receipt table fails closed without initializing schema during lookup',
      )
    } finally {
      missingSchemaDatabase.close()
    }

    const preCancelledIntent = createIntent({
      expectedAuthorityRevision: 2,
      idempotencyKey: 'chat-workspace-native-pre-cancelled',
    })
    resolver.changeSet = await createChangeSet(preCancelledIntent)
    const preCancelled = new AbortController()
    preCancelled.abort(new Error('cancel before native writeback'))
    const cancelled = await createRuntime().writeback(preCancelledIntent, { signal: preCancelled.signal })
    assert.deepEqual(
      cancelled,
      { status: 'cancelled', code: 'cancelled_before_io', intent: preCancelledIntent },
      'pre-effect cancellation performs no native writeback I/O',
    )
    const appliedAfterCancellation = await createRuntime().writeback(preCancelledIntent, { signal: liveSignal() })
    assert.equal(appliedAfterCancellation.status, 'applied', 'retry proves pre-effect cancellation stored no hidden receipt')
    assert.equal(appliedAfterCancellation.receipt.authorityRevision, 3)

    const postCommitController = new AbortController()
    const postCommitIntent = createIntent({
      expectedAuthorityRevision: 3,
      idempotencyKey: 'chat-workspace-native-post-commit',
    })
    resolver.changeSet = await createChangeSet(postCommitIntent, { occurredAt: 300 })
    const postCommitProvider = {
      async get() {
        const storage = await databaseProvider.get()
        return {
          ...storage,
          async transaction(work) {
            return storage.transaction((transaction) => work({
              ...transaction,
              async run(source, parameters = []) {
                const result = await transaction.run(source, parameters)
                if (
                  source.includes('INSERT INTO workspace_tavern_chat_writeback_receipts')
                  && parameters[2] === postCommitIntent.idempotencyKey
                ) {
                  postCommitController.abort(new Error('cancel after native receipt commit'))
                }
                return result
              },
            }))
          },
        }
      },
    }
    const committedAfterAbort = await createRuntime(postCommitProvider).writeback(
      postCommitIntent,
      { signal: postCommitController.signal },
    )
    assert.equal(committedAfterAbort.status, 'applied', 'a validated committed receipt wins over post-effect cancellation')
    assert.equal(committedAfterAbort.receipt.authorityRevision, 4)
    const reconciled = await createRuntime().writeback(postCommitIntent, { signal: liveSignal() })
    assert.equal(reconciled.status, 'replayed', 'retry reconciles the post-commit receipt without repeating the mutation')

    const finalSnapshot = await repository.load({ signal: liveSignal() })
    assert.equal(finalSnapshot.ok, true)
    assert.equal(finalSnapshot.value.revision, 4, 'native writeback effects advance authority only for three applied mutations')

    const fullScope = 'full-review'
    const fullSnapshot = workspaceModule.normalizeTavernSnapshot({
      pendingWritebacks: Array.from({ length: 48 }, (_, index) => ({
        id: 'pending-reply-' + index, summaryDraft: { id: 'draft-' + index, summary: 'Waiting ' + index },
      })),
    }, 400)
    const seeded = await repository.createScope({ scopeId: fullScope, snapshot: fullSnapshot, updatedAt: 400 }, { signal: liveSignal() })
    assert.equal(seeded.ok, true)
    const before = await repository.load({ signal: liveSignal() })
    const overflowIntent = createIntent({
      workspaceId: fullScope, assistantRunId: 'full-run', assistantMessageId: 'reply-48',
      idempotencyKey: 'full-overflow', expectedAuthorityRevision: before.value.revision,
      finalOutput: 'Character: Lin\nPersona: Quiet.',
    })
    resolver.changeSet = await createChangeSet(overflowIntent, { latestUserInput: '', occurredAt: 410 })
    const refused = await createRuntime().writeback(overflowIntent, { signal: liveSignal() })
    assert.equal(refused.status, 'failed', 'native writeback cannot displace a pending draft')
    assert.equal(refused.code, 'pending_full')
    assert.deepEqual(await repository.load({ signal: liveSignal() }), before, 'the entire native snapshot and revisions are unchanged')
    assert.deepEqual(await receiptLookup.lookup({
      assistantRunId: overflowIntent.assistantRunId, conversationId: overflowIntent.conversationId,
      assistantMessageId: overflowIntent.assistantMessageId,
    }, { signal: liveSignal() }), { status: 'none' }, 'native overflow creates no committed receipt')

    const replacementIntent = createIntent({ ...overflowIntent, assistantMessageId: 'reply-47', idempotencyKey: 'full-update' })
    resolver.changeSet = await createChangeSet(replacementIntent, { latestUserInput: '', occurredAt: 420 })
    const replacement = await createRuntime().writeback(replacementIntent, { signal: liveSignal() })
    assert.equal(replacement.status, 'applied', 'same-ID drafts can be updated at capacity')
    const summaryIntent = createIntent({
      ...overflowIntent, idempotencyKey: 'full-summary', finalOutput: 'Hello.',
      expectedAuthorityRevision: replacement.receipt.authorityRevision,
    })
    resolver.changeSet = await createChangeSet(summaryIntent, { latestUserInput: '', occurredAt: 430 })
    const summary = await createRuntime().writeback(summaryIntent, { signal: liveSignal() })
    assert.equal(summary.status, 'applied', 'a summary alone needs no review slot')
    const saved = (await repository.load({ signal: liveSignal() })).value.scopes.find(scope => scope.scopeId === fullScope).snapshot
    assert.deepEqual(saved.pendingWritebacks.map(item => item.id).sort(), fullSnapshot.pendingWritebacks.map(item => item.id).sort())
    assert.equal(saved.pendingWritebacks[0].characterDraftProposal.name, 'Lin')
    assert.equal(saved.narrativeSummaries.length, 2)
  } finally {
    database.close()
  }
}

async function testSqliteBuiltInWorkspaceFilePort(integrationsModule) {
  const database = new Database(':memory:')
  const baseProvider = createBunSqliteProvider(database)
  const digestText = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
  const liveSignal = () => new AbortController().signal
  const createPort = (overrides = {}) => integrationsModule.createSqliteBuiltInWorkspaceFilePort({
    databaseProvider: baseProvider,
    workspaceScopeId: 'chat-workspace-contract',
    digestText,
    ...overrides,
  })

  try {
    const port = createPort()
    const createInput = {
      relativePath: 'workspace/notes.md',
      text: 'hello',
      mimeType: 'text/plain',
      expectedRevision: integrationsModule.BUILT_IN_WORKSPACE_ABSENT_REVISION,
      idempotencyKey: 'workspace-create-001',
    }
    const created = await port.editTextAtomic(createInput, { signal: liveSignal() })
    assert.equal(created.status, 'applied', 'SQLite workspace atomically creates an absent file')
    assert.equal(created.previousRevision, integrationsModule.BUILT_IN_WORKSPACE_ABSENT_REVISION, 'workspace creation records the explicit absent revision')
    assert.equal(created.revision, `sha256:${digestText('hello')}`, 'workspace revisions are content-addressed SHA-256 values')
    assert.deepEqual(
      await port.readText(createInput.relativePath, { signal: liveSignal(), maxBytes: 5 }),
      {
        relativePath: createInput.relativePath,
        revision: created.revision,
        byteLength: 5,
        mimeType: 'text/plain',
        text: 'hello',
      },
      'SQLite workspace reads return the exact durable text and metadata',
    )

    const restartedPort = createPort()
    const replayed = await restartedPort.editTextAtomic(createInput, { signal: liveSignal() })
    assert.equal(replayed.status, 'replayed', 'workspace idempotency receipts survive adapter reconstruction')
    const idempotencyConflict = await restartedPort.editTextAtomic(
      { ...createInput, text: 'different' },
      { signal: liveSignal() },
    )
    assert.equal(idempotencyConflict.status, 'idempotency_conflict', 'the same idempotency key cannot authorize different file content')
    const staleUpdate = await restartedPort.editTextAtomic({
      ...createInput,
      text: 'updated',
      expectedRevision: integrationsModule.BUILT_IN_WORKSPACE_ABSENT_REVISION,
      idempotencyKey: 'workspace-stale-001',
    }, { signal: liveSignal() })
    assert.equal(staleUpdate.status, 'conflict', 'workspace updates compare the caller revision atomically')
    assert.equal(staleUpdate.actualRevision, created.revision, 'workspace conflicts report the current durable revision')
    const updated = await restartedPort.editTextAtomic({
      ...createInput,
      text: 'updated',
      expectedRevision: created.revision,
      idempotencyKey: 'workspace-update-001',
    }, { signal: liveSignal() })
    assert.equal(updated.status, 'applied', 'workspace updates succeed with the exact current revision')
    assert.equal((await port.inspect(createInput.relativePath, { signal: liveSignal() })).revision, updated.revision, 'all adapter instances observe the committed revision')

    await assert.rejects(
      () => port.readText(createInput.relativePath, { signal: liveSignal(), maxBytes: 6 }),
      (error) => error?.code === 'size_limit_exceeded',
      'workspace reads enforce the caller byte ceiling',
    )
    await assert.rejects(
      () => port.inspect('knowledge/not-writable.txt', { signal: liveSignal() }),
      (error) => error?.code === 'path_outside_workspace',
      'the writable adapter cannot escape the workspace namespace',
    )
    const preCancelled = new AbortController()
    preCancelled.abort(new Error('cancel before workspace effect'))
    await assert.rejects(
      () => port.editTextAtomic({
        ...createInput,
        relativePath: 'workspace/cancelled.txt',
        idempotencyKey: 'workspace-cancelled-001',
      }, { signal: preCancelled.signal }),
      /cancel before workspace effect/,
      'pre-effect cancellation creates no workspace file or receipt',
    )
    assert.equal(await port.inspect('workspace/cancelled.txt', { signal: liveSignal() }), undefined, 'pre-effect cancellation leaves no durable file')

    const byteLimited = createPort({
      workspaceScopeId: 'chat-workspace-byte-limit',
      maxFileBytes: 4,
      maxTotalBytes: 4,
    })
    await assert.rejects(
      () => byteLimited.editTextAtomic({
        ...createInput,
        relativePath: 'workspace/too-large.txt',
        text: '12345',
        idempotencyKey: 'workspace-too-large-001',
      }, { signal: liveSignal() }),
      (error) => error?.code === 'size_limit_exceeded',
      'workspace files enforce their configured UTF-8 byte limit',
    )
    const countLimited = createPort({
      workspaceScopeId: 'chat-workspace-count-limit',
      maxFileCount: 1,
      maxTotalBytes: 8,
    })
    await countLimited.editTextAtomic({
      ...createInput,
      relativePath: 'workspace/one.txt',
      text: '1',
      idempotencyKey: 'workspace-count-one',
    }, { signal: liveSignal() })
    await assert.rejects(
      () => countLimited.editTextAtomic({
        ...createInput,
        relativePath: 'workspace/two.txt',
        text: '2',
        idempotencyKey: 'workspace-count-two',
      }, { signal: liveSignal() }),
      (error) => error?.code === 'size_limit_exceeded',
      'workspace scopes enforce their durable file-count limit',
    )
    const totalLimited = createPort({
      workspaceScopeId: 'chat-workspace-total-limit',
      maxFileCount: 2,
      maxTotalBytes: 4,
    })
    await totalLimited.editTextAtomic({
      ...createInput,
      relativePath: 'workspace/three.txt',
      text: '123',
      idempotencyKey: 'workspace-total-three',
    }, { signal: liveSignal() })
    await assert.rejects(
      () => totalLimited.editTextAtomic({
        ...createInput,
        relativePath: 'workspace/two.txt',
        text: '12',
        idempotencyKey: 'workspace-total-two',
      }, { signal: liveSignal() }),
      (error) => error?.code === 'size_limit_exceeded',
      'workspace scopes enforce their durable aggregate byte limit',
    )

    const postEffectController = new AbortController()
    const postEffectProvider = {
      async get() {
        const storage = await baseProvider.get()
        return {
          ...storage,
          async transaction(work) {
            return storage.transaction((transaction) => work({
              ...transaction,
              async run(source, parameters = []) {
                const result = await transaction.run(source, parameters)
                if (
                  source.includes('INSERT INTO integrations_builtin_workspace_file_receipts')
                  && parameters[2] === 'workspace-post-effect-001'
                ) {
                  postEffectController.abort(new Error('cancel after workspace commit boundary'))
                }
                return result
              },
            }))
          },
        }
      },
    }
    const postEffectPort = integrationsModule.createSqliteBuiltInWorkspaceFilePort({
      databaseProvider: postEffectProvider,
      workspaceScopeId: 'chat-workspace-post-effect',
      digestText,
    })
    const postEffectInput = {
      ...createInput,
      relativePath: 'workspace/post-effect.txt',
      text: 'committed',
      idempotencyKey: 'workspace-post-effect-001',
    }
    const postEffectResult = await postEffectPort.editTextAtomic(postEffectInput, { signal: postEffectController.signal })
    assert.equal(postEffectResult.status, 'applied', 'cancellation after the mutation boundary cannot hide a committed workspace edit')
    const postEffectReplay = await integrationsModule.createSqliteBuiltInWorkspaceFilePort({
      databaseProvider: baseProvider,
      workspaceScopeId: 'chat-workspace-post-effect',
      digestText,
    }).editTextAtomic(postEffectInput, { signal: liveSignal() })
    assert.equal(postEffectReplay.status, 'replayed', 'post-effect cancellation still leaves a durable replay receipt')
  } finally {
    database.close()
  }
}

async function testSqliteKnowledgeAgenticIndex(knowledgeModule) {
  const database = new Database(':memory:')
  let abortOnGraphWrite
  let onGraphChunkRead
  try {
    database.exec(`
      CREATE TABLE schema_migrations (
        scope TEXT NOT NULL,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        appliedAt INTEGER NOT NULL,
        PRIMARY KEY (scope, version)
      );
      CREATE TABLE knowledge_documents (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        mimeType TEXT NOT NULL,
        size INTEGER NOT NULL,
        chunkCount INTEGER NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        sourceUri TEXT,
        rawPath TEXT,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE knowledge_chunks (
        id TEXT PRIMARY KEY NOT NULL,
        documentId TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        chunkIndex INTEGER,
        semanticBoundary TEXT,
        headingPathJson TEXT,
        entitiesJson TEXT,
        relationsJson TEXT,
        summaryNodeId TEXT,
        qualityScore REAL,
        lastHitAt INTEGER,
        createdAt INTEGER NOT NULL
      );
      INSERT INTO knowledge_documents
        (id, title, mimeType, size, chunkCount, status, sourceUri, rawPath, createdAt, updatedAt)
      VALUES ('document-agentic', 'Architecture notes', 'text/plain', 320, 5, 'ready',
        'file:///notes/architecture.md', '/notes/architecture.md', 100, 100);
    `)
    const executor = {
      async exec(source) { database.exec(source) },
      async run(source, parameters = []) {
        const result = database.query(source).run(...parameters)
        if (abortOnGraphWrite && source.includes('INSERT OR REPLACE INTO graph_entities')) {
          const controller = abortOnGraphWrite
          abortOnGraphWrite = undefined
          controller.abort()
        }
        return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
      },
      async getFirst(source, parameters = []) {
        return database.query(source).get(...parameters) ?? null
      },
      async getAll(source, parameters = []) {
        const rows = database.query(source).all(...parameters)
        if (onGraphChunkRead && source.includes('FROM knowledge_chunks AS chunk') && source.includes('WHERE chunk.id IN')) {
          const pause = onGraphChunkRead
          onGraphChunkRead = undefined
          await pause(rows)
        }
        return rows
      },
    }
    const provider = {
      async get() {
        return {
          ...executor,
          async transaction(work) {
            database.exec('BEGIN')
            try {
              const result = await work(executor)
              database.exec('COMMIT')
              return result
            } catch (error) {
              database.exec('ROLLBACK')
              throw error
            }
          },
        }
      },
    }
    let now = 200
    const repository = knowledgeModule.createSqliteKnowledgeRepository(provider, { clock: { now: () => now++ } })
    const index = knowledgeModule.createSqliteKnowledgeAgenticIndex(provider, {
      repository,
      clock: { now: () => now++ },
    })
    const chunks = Array.from({ length: 5 }, (_, ordinal) => ({
      schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA,
      id: `chunk-agentic-${ordinal}`,
      documentId: 'document-agentic',
      title: 'Architecture notes',
      content: `IsleMind architecture migration section ${ordinal} preserves knowledge retrieval behavior.`,
      ordinal,
      chunkIndex: ordinal,
      headingPath: ['Architecture', `Section ${ordinal}`],
      entities: ['IsleMind', 'Knowledge'],
      relations: ['IsleMind->Knowledge:owns'],
      qualityScore: 0.8,
      createdAt: 100 + ordinal,
    }))
    for (const chunk of chunks) {
      database.query(`INSERT INTO knowledge_chunks
        (id, documentId, title, content, ordinal, chunkIndex, semanticBoundary, headingPathJson,
         entitiesJson, relationsJson, summaryNodeId, qualityScore, lastHitAt, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, NULL, ?)`)
        .run(
          chunk.id,
          chunk.documentId,
          chunk.title,
          chunk.content,
          chunk.ordinal,
          chunk.chunkIndex,
          JSON.stringify(chunk.headingPath),
          JSON.stringify(chunk.entities),
          JSON.stringify(chunk.relations),
          chunk.qualityScore,
          chunk.createdAt,
        )
    }

    const synchronized = await index.synchronize(chunks, { signal: new AbortController().signal })
    assert.deepEqual(synchronized, {
      documentCount: 1,
      chunkCount: 5,
      graphEntityCount: 2,
      graphRelationCount: 1,
      raptorNodeCount: 3,
    })
    assert.equal(database.query('SELECT COUNT(*) AS count FROM raptor_nodes').get().count, 3)
    assert.equal(database.query('SELECT summaryNodeId FROM knowledge_chunks WHERE id = ?').get(chunks[0].id).summaryNodeId, 'raptor-document-agentic-l1-0')

    const [graphHit] = await index.search({
      query: 'IsleMind Knowledge',
      limit: 4,
      techniques: ['graphrag'],
      signal: new AbortController().signal,
    })
    assert.equal(graphHit.chunkId, chunks[0].id)
    assert.equal(graphHit.sourceUri, 'file:///notes/architecture.md')
    assert.equal(graphHit.retrievalStage, 'graphrag')
    assert.match(graphHit.sourceReason, /^graphrag:/)

    const [raptorHit] = await index.search({
      query: 'architecture migration',
      limit: 4,
      techniques: ['raptor'],
      signal: new AbortController().signal,
    })
    assert.equal(raptorHit.sourceUri, 'file:///notes/architecture.md')
    assert.equal(raptorHit.sourceReason, 'raptor-summary')
    assert.ok(database.query('SELECT lastHitAt FROM knowledge_chunks WHERE id = ?').get(chunks[0].id).lastHitAt > 0)

    const jobs = await index.listJobs(10)
    assert.deepEqual(new Set(jobs.map((job) => `${job.kind}:${job.status}`)), new Set([
      'graphrag-lite:done',
      'raptor-lite:done',
    ]))
    database.query("UPDATE indexing_jobs SET status = 'unknown' WHERE kind = 'raptor-lite'").run()
    await assert.rejects(
      index.listJobs(10),
      knowledgeModule.KnowledgeAgenticIndexDataError,
      'invalid persisted agentic indexing jobs are rejected at the target boundary',
    )
    database.query("UPDATE indexing_jobs SET status = 'done' WHERE kind = 'raptor-lite'").run()

    database.query("UPDATE graph_entities SET chunkIdsJson = 'invalid' WHERE name = 'IsleMind'").run()
    await assert.rejects(
      index.search({ query: 'IsleMind', limit: 4, techniques: ['graphrag'] }),
      knowledgeModule.KnowledgeAgenticIndexDataError,
      'invalid persisted graph provenance is rejected at the target boundary',
    )
    database.query("UPDATE graph_entities SET chunkIdsJson = ? WHERE name = 'IsleMind'").run(JSON.stringify(chunks.map((chunk) => chunk.id)))

    database.exec(`
      INSERT INTO knowledge_documents
        (id, title, mimeType, size, chunkCount, status, sourceUri, rawPath, createdAt, updatedAt)
      VALUES ('document-agentic-cancelled', 'Cancelled notes', 'text/plain', 32, 1, 'ready', NULL, NULL, 100, 100);
      INSERT INTO knowledge_chunks
        (id, documentId, title, content, ordinal, chunkIndex, entitiesJson, relationsJson, createdAt)
      VALUES ('chunk-agentic-cancelled', 'document-agentic-cancelled', 'Cancelled notes',
        'CancelledIndex should not leave partial graph rows.', 0, 0,
        '["CancelledIndex"]', '[]', 100);
    `)
    const cancelledChunk = {
      schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA,
      id: 'chunk-agentic-cancelled',
      documentId: 'document-agentic-cancelled',
      title: 'Cancelled notes',
      content: 'CancelledIndex should not leave partial graph rows.',
      ordinal: 0,
      chunkIndex: 0,
      entities: ['CancelledIndex'],
      relations: [],
      createdAt: 100,
    }
    const cancellation = new AbortController()
    abortOnGraphWrite = cancellation
    await assert.rejects(
      index.synchronize([cancelledChunk], { signal: cancellation.signal }),
      knowledgeModule.KnowledgeAgenticIndexCancelledError,
      'mid-transaction agentic cancellation rolls back partial index writes',
    )
    assert.equal(database.query("SELECT id FROM graph_entities WHERE documentId = 'document-agentic-cancelled'").get(), null)
    assert.deepEqual(
      database.query("SELECT kind, status FROM indexing_jobs WHERE documentId = 'document-agentic-cancelled' ORDER BY kind").all(),
      [
        { kind: 'graphrag-lite', status: 'cancelled' },
        { kind: 'raptor-lite', status: 'cancelled' },
      ],
      'target agentic index retains durable cancellation evidence for the atomic document update',
    )

    const beforeReplacement = await repository.loadSnapshot()
    const original = beforeReplacement.chunks.find(({ id }) => id === graphHit.chunkId)
    assert.ok(original)
    const replacement = { ...original, title: 'Restored topic', content: 'A different topic from the reviewed backup.', lastHitAt: 1 }
    const target = { ...beforeReplacement, chunks: beforeReplacement.chunks.map(chunk => chunk.id === replacement.id ? replacement : chunk) }
    let releaseGraphRead
    const resume = new Promise((resolve) => { releaseGraphRead = resolve })
    const chunkRowsRead = new Promise((resolve) => {
      onGraphChunkRead = (rows) => { resolve(rows); return resume }
    })
    const inFlight = index.search({ query: 'IsleMind Knowledge', limit: 4, techniques: ['graphrag'] })
    try {
      const oldRows = await Promise.race([chunkRowsRead, inFlight.then(() => { throw new Error('Expected to pause a GraphRAG chunk read.') })])
      assert.equal(oldRows.find(({ id }) => id === original.id)?.content, original.content)
      await repository.replaceSnapshot(target, { expectedSnapshots: [beforeReplacement] })
    } finally {
      releaseGraphRead()
      await inFlight.catch(() => undefined)
    }
    await inFlight
    assert.deepEqual(
      (await repository.loadSnapshot()).chunks.find(({ id }) => id === replacement.id), replacement,
      'a delayed GraphRAG lookup must not record a hit on a replacement chunk with the same ID',
    )

    await index.deleteDocument('document-agentic')
    assert.equal(database.query("SELECT id FROM graph_entities WHERE documentId = 'document-agentic'").get(), null)
    assert.equal(database.query("SELECT id FROM raptor_nodes WHERE documentId = 'document-agentic'").get(), null)
    assert.equal(database.query("SELECT id FROM indexing_jobs WHERE documentId = 'document-agentic'").get(), null)
    assert.equal(database.query('SELECT summaryNodeId FROM knowledge_chunks WHERE id = ?').get(chunks[0].id).summaryNodeId, null)

    await index.clear()
    assert.equal(database.query('SELECT id FROM graph_entities').get(), null)
    assert.equal(database.query('SELECT id FROM raptor_nodes').get(), null)
    assert.equal(database.query("SELECT id FROM indexing_jobs WHERE kind IN ('raptor-lite', 'graphrag-lite')").get(), null)
  } finally {
    database.close()
  }
}

async function testSqliteKnowledgeColbertIndex(knowledgeModule) {
  const database = new Database(':memory:')
  try {
    database.exec('PRAGMA foreign_keys = ON')
    let invalidHit = false
    const executor = {
      async exec(source) { database.exec(source) },
      async run(source, parameters = []) {
        const result = database.query(source).run(...parameters)
        return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
      },
      async getFirst(source, parameters = []) {
        return database.query(source).get(...parameters) ?? null
      },
      async getAll(source, parameters = []) {
        const rows = database.query(source).all(...parameters)
        return invalidHit && source.includes('FROM knowledge_chunks AS c')
          ? rows.map(row => ({ ...row, createdAt: 'invalid' }))
          : rows
      },
    }
    const provider = {
      async get() {
        return {
          ...executor,
          async transaction(work) {
            database.exec('BEGIN')
            try {
              const result = await work(executor)
              database.exec('COMMIT')
              return result
            } catch (error) {
              database.exec('ROLLBACK')
              throw error
            }
          },
        }
      },
    }
    const repository = knowledgeModule.createSqliteKnowledgeRepository(provider)
    const index = knowledgeModule.createSqliteKnowledgeColbertIndex(provider, {
      repository,
      clock: { now: () => 200 },
    })
    const signal = new AbortController().signal
    const chunk = {
      schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA,
      id: 'chunk-colbert',
      documentId: 'document-colbert',
      title: 'ColBERT notes',
      content: 'island migration preserves local knowledge',
      ordinal: 0,
      chunkIndex: 0,
      createdAt: 100,
    }
    await repository.saveDocument({
      schema: knowledgeModule.KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
      id: chunk.documentId, title: chunk.title, mimeType: 'text/plain', size: 64, chunkCount: 1, status: 'ready',
      sourceUri: 'file:///notes/colbert.md', rawPath: '/notes/colbert.md', createdAt: 100, updatedAt: 100,
    }, [chunk])
    const synchronized = await index.synchronize([chunk], { signal })
    assert.equal(synchronized.documentCount, 1)
    assert.ok(synchronized.tokenCount > 0)
    assert.equal(
      database.query("SELECT status FROM indexing_jobs WHERE kind = 'colbert-lite'").get().status,
      'done',
      'target ColBERT synchronization retains durable completion evidence',
    )

    const [hit] = await index.search({ query: 'island migration', limit: 4, signal })
    assert.equal(hit.chunkId, chunk.id)
    assert.equal(hit.sourceUri, 'file:///notes/colbert.md')
    assert.equal(hit.retrievalStage, 'colbert-lite')
    assert.equal(hit.score, 1)

    database.query("UPDATE knowledge_chunks SET createdAt = 'invalid' WHERE id = ?").run(chunk.id)
    assert.deepEqual(
      await index.search({ query: 'island', limit: 4, signal }), [],
      'canonical source changes revoke the previous ColBERT tokens',
    )
    database.query('UPDATE knowledge_chunks SET createdAt = ? WHERE id = ?').run(100, chunk.id)
    await index.synchronize(await repository.listChunks(chunk.documentId), { signal })
    invalidHit = true
    await assert.rejects(
      index.search({ query: 'island', limit: 4, signal }),
      knowledgeModule.KnowledgeColbertIndexDataError,
      'invalid persisted ColBERT candidates are rejected at the target boundary',
    )
    invalidHit = false

    const cancellation = new AbortController()
    cancellation.abort()
    await assert.rejects(
      index.search({ query: 'island', limit: 4, signal: cancellation.signal }),
      knowledgeModule.KnowledgeColbertIndexCancelledError,
      'cancelled ColBERT searches do not begin target storage work',
    )

    await index.deleteDocument('document-colbert', { signal })
    assert.equal(database.query('SELECT id FROM colbert_embeddings').get(), null)
    assert.equal(database.query("SELECT id FROM indexing_jobs WHERE kind = 'colbert-lite'").get(), null)
  } finally {
    database.close()
  }
}

function testProviderHealthPolicy(providerModule) {
  const route = { providerId: 'health-provider', model: 'health-model', credentialGroupId: 'primary' }
  const first = providerModule.recordProviderFailure(undefined, {
    key: route,
    trigger: 'rate_limited',
    nowMs: 100,
    latencyMs: 40,
  }, { failureThreshold: 2, circuitOpenMs: 500 })
  assert.equal(first.status, 'cooldown')
  assert.equal(providerModule.providerHealthActiveStatus(first, 101), 'cooldown')
  const second = providerModule.recordProviderFailure(first, {
    key: route,
    trigger: 'server_error',
    nowMs: 200,
    latencyMs: 60,
  }, { failureThreshold: 2, circuitOpenMs: 500 })
  assert.equal(second.status, 'circuit-open', 'target provider health opens a circuit at the configured threshold')
  assert.equal(providerModule.providerHealthActiveStatus(second, 699), 'circuit-open')
  const recovered = providerModule.recordProviderSuccess(second, { key: route, nowMs: 800, latencyMs: 20 })
  assert.equal(recovered.status, 'healthy')
  assert.equal(recovered.consecutiveFailures, 0)
  assert.equal(recovered.circuitOpenUntilMs, undefined)
  assert.equal(providerModule.providerHealthKey(route), 'health-provider|health-model|primary|*')
}

function testProviderCredentialPolicy(providerModule) {
  const credentials = [
    { id: 'unavailable', apiKey: 'key-unavailable', enabled: true, availableModels: ['other'], failureCount: 0 },
    { id: 'degraded', apiKey: 'key-degraded', enabled: true, availableModels: ['upstream-model'], failureCount: 2, lastUsedAt: 1 },
    { id: 'healthy', apiKey: 'key-healthy', enabled: true, availableModels: ['upstream-model'], failureCount: 0, lastUsedAt: 2 },
    { id: 'disabled', apiKey: 'key-disabled', enabled: false, availableModels: [], failureCount: 0 },
  ]
  assert.deepEqual(providerModule.selectProviderCredential({
    providerApiKey: 'provider-key',
    credentials,
    modelId: 'alias-model',
    upstreamModelId: 'upstream-model',
  }), { credentialId: 'healthy', apiKey: 'key-healthy' }, 'target credential policy selects a healthy model-compatible key')
  assert.deepEqual(providerModule.selectProviderCredential({
    providerApiKey: 'provider-key',
    credentials,
    modelId: 'alias-model',
    upstreamModelId: 'upstream-model',
    preferredCredentialId: 'degraded',
  }), { credentialId: 'degraded', apiKey: 'key-degraded' }, 'explicit eligible credential preference is retained')
  const failed = providerModule.updateProviderCredentialHealth(credentials, 'healthy', false, 100)
  assert.equal(failed.find((credential) => credential.id === 'healthy').failureCount, 1)
  assert.equal(failed.find((credential) => credential.id === 'healthy').lastFailureAt, 100)
  const recovered = providerModule.updateProviderCredentialHealth(failed, 'healthy', true, 200)
  assert.equal(recovered.find((credential) => credential.id === 'healthy').failureCount, 0)
  assert.equal(recovered.find((credential) => credential.id === 'healthy').lastUsedAt, 200)
}

function testProviderHeaderPolicy(providerModule) {
  assert.deepEqual(providerModule.buildProviderHeaders({ protocol: 'openai', apiKey: 'openai-key' }), {
    'Content-Type': 'application/json',
    Authorization: 'Bearer openai-key',
  })
  assert.deepEqual(providerModule.buildProviderHeaders({ protocol: 'anthropic', apiKey: 'anthropic-key' }), {
    'Content-Type': 'application/json',
    'x-api-key': 'anthropic-key',
    'anthropic-version': '2023-06-01',
  })
  assert.deepEqual(providerModule.buildProviderHeaders({
    protocol: 'anthropic',
    apiKey: 'compatible-key',
    credentialHeader: 'authorization',
  }), {
    'Content-Type': 'application/json',
    Authorization: 'Bearer compatible-key',
    'anthropic-version': '2023-06-01',
  })
  assert.deepEqual(providerModule.buildProviderHeaders({ protocol: 'google', apiKey: 'header-key' }), {
    'Content-Type': 'application/json',
    'x-goog-api-key': 'header-key',
  }, 'Google credentials use the documented x-goog-api-key header rather than entering the request URL')

  const openAIProvider = {
    id: 'openai-main',
    type: 'openai',
    name: 'OpenAI',
    apiKey: 'openai-key',
    models: [],
    enabled: true,
  }
  assert.equal(providerModule.normalizeProviderClientCompatibilityMode(undefined), 'auto', 'missing compatibility settings default to automatic provider identity')
  assert.equal(providerModule.normalizeProviderClientCompatibilityMode('arbitrary-user-agent'), 'auto', 'unbounded compatibility settings fail closed to automatic provider identity')
  assert.deepEqual(
    providerModule.getCompatibleProviderClientCompatibilityModes(openAIProvider),
    ['auto', 'islemind', 'codex-cli', 'codex-desktop', 'grok-build'],
    'the Providers public API exposes the bounded OpenAI-wire compatibility choices',
  )
  assert.deepEqual(providerModule.getProviderRequestHeaders(openAIProvider, { model: 'gpt-5.6-codex' }), {
    'Content-Type': 'application/json',
    Authorization: 'Bearer openai-key',
    'User-Agent': 'codex_cli_rs/0.147.0 (Android; mobile) IsleMind/1.0.16',
  }, 'the selected Codex model automatically selects the Codex client UA')
  assert.equal(
    providerModule.getProviderRequestHeaders({ ...openAIProvider, clientCompatibilityProfile: 'codex-desktop' }, { model: 'gpt-5.6' })['User-Agent'],
    'Codex Desktop/0.147.0 (Android; mobile) IsleMind/1.0.16',
    'an explicit compatible provider profile overrides automatic provider identity',
  )
  assert.equal(
    providerModule.getProviderRequestHeaders({ ...openAIProvider, clientCompatibilityProfile: 'islemind' }, { model: 'gpt-5.6-codex' })['User-Agent'],
    'IsleMind/1.0.16',
    'the explicit IsleMind profile disables branded provider inference',
  )
  assert.equal(
    providerModule.getProviderRequestHeaders({ ...openAIProvider, clientCompatibilityProfile: 'claude-code' }, { model: 'gpt-5.6-codex' })['User-Agent'],
    'IsleMind/1.0.16',
    'a protocol-incompatible forced profile fails closed without selecting another branded profile',
  )
  for (const model of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
    assert.equal(
      providerModule.getProviderRequestHeaders(openAIProvider, { model })['User-Agent'],
      'OpenAI-API/1.0 (IsleMind/1.0.16)',
      `${model} selects the OpenAI client profile from its model family`,
    )
  }
  const grokProvider = {
    ...openAIProvider,
    id: 'generic-oneapi-provider',
    type: 'openai-compatible',
    name: 'OneAPI compatible',
  }
  assert.deepEqual(
    providerModule.getProviderRequestHeaders(grokProvider, { model: 'Grok-4.6' }),
    {
      'Content-Type': 'application/json',
      Authorization: 'Bearer openai-key',
      'User-Agent': 'grok-pager/1.0.3 grok-shell/1.0.3 (windows; x86_64)',
      'x-grok-client-version': '1.0.3',
      'x-grok-client-identifier': 'grok-shell',
    },
    'selecting Grok 4.6 on a generic relay selects the official Grok shape without requiring OAuth',
  )
  assert.deepEqual(
    providerModule.applyProviderClientSimulationHeaders({
      Authorization: 'Bearer openai-key',
      'uSeR-aGeNt': 'Caller/1.0',
      'USER-AGENT': 'Mozilla/5.0',
      'X-GROK-CLIENT-VERSION': 'stale-version',
      'X-Grok-Client-Identifier': 'stale-client',
      'x-xai-token-auth': 'stale-oauth-marker',
    }, { provider: grokProvider, model: 'Grok-4.6' }),
    {
      Authorization: 'Bearer openai-key',
      'User-Agent': 'grok-pager/1.0.3 grok-shell/1.0.3 (windows; x86_64)',
      'x-grok-client-version': '1.0.3',
      'x-grok-client-identifier': 'grok-shell',
    },
    'the model-driven Providers policy replaces caller identity and clears stale OAuth markers from API-key requests',
  )
  assert.deepEqual(providerModule.getProviderRequestHeaders({
    id: 'anthropic-main',
    type: 'anthropic',
    name: 'Anthropic',
    apiKey: 'anthropic-key',
    models: [],
    enabled: true,
  }, { model: 'claude-sonnet-4-20250514' }), {
    'Content-Type': 'application/json',
    'x-api-key': 'anthropic-key',
    'anthropic-version': '2023-06-01',
    'User-Agent': 'claude-code/2.1.229 (cli; IsleMind/1.0.16)',
  }, 'selected Claude models preserve provider headers and automatically select the Claude client UA')
  const bedrockProvider = {
    id: 'aws-bedrock',
    type: 'anthropic',
    name: 'Amazon Bedrock',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    presetId: 'aws-bedrock',
    apiKey: 'unused-by-sigv4',
    models: [],
    enabled: true,
  }
  const bedrockHeaders = providerModule.getProviderRequestHeaders(bedrockProvider, { model: 'anthropic.claude-3-7-sonnet' })
  assert.equal(Object.keys(bedrockHeaders).some((name) => name.toLowerCase() === 'user-agent'), false, 'direct Bedrock does not receive an unsigned post-canonicalization compatibility header')
  const signedBedrockRequest = providerModule.prepareBedrockRuntimeInvokeModelRequest({
    provider: {
      ...bedrockProvider,
      apiKey: JSON.stringify({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', region: 'us-east-1' }),
    },
    model: 'anthropic.claude-3-7-sonnet',
    body: { messages: [{ role: 'user', content: 'hello' }], max_tokens: 32 },
    now: new Date('2026-08-13T00:00:00Z'),
  })
  assert.equal(signedBedrockRequest.headers['User-Agent'], 'claude-code/2.1.229 (cli; IsleMind/1.0.16)', 'direct Bedrock receives the selected Claude model UA before signing')
  assert.match(signedBedrockRequest.headers.Authorization, /SignedHeaders=[^,]*user-agent/, 'direct Bedrock signs the User-Agent header')

  const root = path.join(__dirname, '..')
  const policySource = fs.readFileSync(path.join(root, 'src/modules/providers/providerClientSimulationPolicy.ts'), 'utf8')
  const providerIndexSource = fs.readFileSync(path.join(root, 'src/modules/providers/index.ts'), 'utf8')
  const headerSource = fs.readFileSync(path.join(root, 'src/modules/providers/providerHeaders.ts'), 'utf8')
  const pipelineSource = fs.readFileSync(path.join(root, 'src/bootstrap/providerRuntimePipeline.ts'), 'utf8')
  const executorSource = fs.readFileSync(path.join(root, 'src/bootstrap/providerRuntimeExecutor.ts'), 'utf8')
  const runtimeSource = fs.readFileSync(path.join(root, 'src/bootstrap/providerRuntime.ts'), 'utf8')
  assert.match(policySource, /proprietaryTelemetryEmulated:\s*false/, 'client simulation explicitly refuses proprietary telemetry emulation')
  assert.doesNotMatch(policySource, /x-stainless|anthropic-client|installation-id|session-id/i, 'client simulation cannot restore undocumented proprietary client headers')
  assert.match(providerIndexSource, /export \* from '\.\/providerClientSimulationPolicy'/, 'client compatibility contracts are exported only through the Providers public entry point')
  assert.match(headerSource, /if \(isBedrockRuntimeProvider\(provider\)\) return headers[\s\S]*applyProviderClientSimulationHeaders/, 'Bedrock isolation remains before compatibility header application')
  assert.match(pipelineSource, /getHeaders\(runtimeReq\.provider,\s*\{[\s\S]*?model:\s*runtimeReq\.model/, 'pipeline must forward the selected model to provider headers')
  assert.match(executorSource, /prepareProviderRuntimePipeline\(\{ req: selectedReq,[\s\S]*?selectedReq = selectedPipeline\.runtimeReq[\s\S]*?(?:const|let) selectedPreparedRequest = selectedPipeline\.preparedHttpRequest/, 'executor must use the selected model and headers from the complete governed pipeline')
  assert.match(executorSource, /admitted\.compressed\s*\?\s*prepareHttpJsonRequest\(\{ provider: input\.req\.provider, model: input\.req\.model/, 'capacity recovery must re-prepare changed bodies with the selected provider rather than reuse a stale signature')
  assert.match(executorSource, /getHeaders\(fallbackReq\.provider,\s*\{[\s\S]*?model:\s*fallbackReq\.model/, 'fallback execution must recompute UA from its selected model')
  assert.match(runtimeSource, /headers:\s*getHeaders\(provider,\s*\{\s*model\s*\}\)/, 'prepared provider requests must forward their selected model to provider headers')
}

async function testProviderTransportPolicy(providerModule) {
  assert.equal(providerModule.providerEndpointHost('https://api.example/v1/chat?token=hidden'), 'api.example')
  assert.equal(providerModule.providerEndpointHost('invalid'), undefined)
  assert.equal(providerModule.toProviderWebSocketUrl('https://api.example/v1/responses'), 'wss://api.example/v1/responses')
  const controller = new AbortController()
  let receivedSignal
  const response = await providerModule.fetchProviderWithTimeout(async (_input, init) => {
    receivedSignal = init.signal
    return { text: async () => 'ready' }
  }, 'https://api.example/test', { signal: controller.signal }, 100)
  assert.notEqual(receivedSignal, controller.signal, 'target transport owns its timeout controller')
  assert.equal(await providerModule.safeProviderResponseText(response), 'ready')
  assert.equal(await providerModule.safeProviderResponseText({ text: async () => { throw new Error('unreadable') } }), '')

  const streamController = new AbortController()
  let streamSignal
  await providerModule.fetchProviderStreamWithTimeout(async (_input, init) => {
    streamSignal = init.signal
    assert.ok(Object.hasOwn(init, 'body'), 'Expo streaming requests retain an explicit body field')
    return new Response('stream headers')
  }, 'https://api.example/stream', { signal: streamController.signal }, 10)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(streamSignal.aborted, false, 'the header deadline must not become a whole-stream deadline')
  const reason = new Error('cancel after streaming headers')
  streamController.abort(reason)
  assert.equal(streamSignal.aborted, true, 'caller cancellation must reach the native request after response headers')
  assert.equal(streamSignal.reason, reason, 'post-header cancellation preserves the exact reason')

  let preAbortedSignal
  await providerModule.fetchProviderStreamWithTimeout(async (_input, init) => {
    preAbortedSignal = init.signal
    return new Response('synthetic response to an already aborted request')
  }, 'https://api.example/stream', { signal: streamController.signal }, 10)
  assert.equal(preAbortedSignal.aborted, true)
  assert.equal(preAbortedSignal.reason, reason)

  const timeoutCaller = new AbortController()
  await assert.rejects(providerModule.fetchProviderStreamWithTimeout(async (_input, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })),
  'https://api.example/stream', { signal: timeoutCaller.signal }, 10), { name: 'AbortError' })
  assert.equal(timeoutCaller.signal.aborted, false, 'a header timeout cannot cancel its caller or sibling requests')
}

function testProviderAttachmentPolicy(providerModule) {
  const image = { type: 'image', name: 'image.png', mimeType: 'image/png', base64: 'aW1hZ2U=' }
  assert.deepEqual(providerModule.buildAnthropicAttachmentPart(image), {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
  })
  assert.deepEqual(providerModule.buildGoogleAttachmentPart(image), {
    inline_data: { mime_type: 'image/png', data: 'aW1hZ2U=' },
  })
  assert.equal(providerModule.buildOpenAIChatAttachmentPart(image).type, 'image_url')
  assert.equal(providerModule.buildOpenAIResponsesAttachmentPart(image).type, 'input_image')
  const pdf = { type: 'pdf', name: 'doc.pdf', mimeType: 'application/pdf', base64: 'cGRm' }
  assert.equal(providerModule.buildAnthropicAttachmentPart(pdf).type, 'document')
  assert.equal(providerModule.buildOpenAIResponsesAttachmentPart(pdf).type, 'input_file')
}

function testProviderNativeSearchPolicy(providerModule) {
  assert.deepEqual(providerModule.anthropicNativeWebSearchTool('claude-opus-4-7'), {
    type: 'web_search_20260318',
    name: 'web_search',
    max_uses: 3,
  })
  assert.equal(
    providerModule.anthropicNativeWebSearchTool('claude-opus-4-7', 'compatible').type,
    'web_search_20260209',
    'Anthropic-compatible relays retain the prior dynamic web-search tool version',
  )
  assert.equal(
    providerModule.anthropicNativeWebSearchTool('claude-3-5-sonnet-20241022').type,
    'web_search_20250305',
    'Anthropic legacy models retain the stable web-search tool version',
  )
  assert.deepEqual(providerModule.googleNativeWebSearchTool(), { google_search: {} })
  assert.deepEqual(providerModule.xiaomiMimoNativeWebSearchTool('xiaomi/mimo-v2.5-pro'), {
    type: 'web_search',
    max_keyword: 3,
    force_search: true,
    limit: 1,
  })
  assert.equal(
    providerModule.xiaomiMimoNativeWebSearchTool('mimo-v1'),
    undefined,
    'unsupported MiMo models do not receive a native search declaration',
  )
}

function testToolPermissionPolicy(integrationsModule) {
  const limits = {
    maxSteps: 3,
    maxToolCallsPerStep: 1,
    allowReadOnlyTools: true,
    allowReadWriteTools: 'visible',
    allowDestructiveTools: 'confirm',
  }
  const tool = (permission, overrides = {}) => ({
    id: `policy-${permission}`,
    source: 'builtin',
    name: `policy.${permission}`,
    permission,
    enabled: true,
    ...overrides,
  })
  const decide = (manifest, context = {}, policy = {}) => integrationsModule.decideToolPermission(
    manifest,
    context,
    { ...limits, ...policy },
  )

  assert.equal(decide(tool('read-only', { enabled: false })).code, 'tool_unavailable')
  const historicalModeManifest = tool('read-only', { supportedModes: ['agent'] })
  const invariantDecisions = [
    decide(historicalModeManifest),
    decide(historicalModeManifest, { mode: 'chat' }),
    decide(historicalModeManifest, { mode: 'agent' }),
    decide(historicalModeManifest, { mode: 'companion' }),
  ]
  assert.ok(invariantDecisions.every((decision) => decision.decision === 'allow'), 'historical supported-mode and forged mode data cannot select permission')
  assert.equal(decide(tool('read-only'), { stepIndex: 3 }).code, 'step_limit_reached')
  assert.equal(decide(tool('read-only'), { toolCallIndex: 1 }).code, 'step_limit_reached')
  assert.equal(decide(tool('read-only')).decision, 'allow')
  assert.equal(decide(tool('read-only'), {}, { allowReadOnlyTools: false }).decision, 'deny')

  assert.equal(decide(tool('read-write'), { intentVisible: true }).code, 'permission_required')
  const visibleWrite = decide(tool('read-write'), {
    intentVisible: true,
    evidenceSources: ['test:permission-matrix'],
  })
  assert.equal(visibleWrite.decision, 'confirm', 'a visible plan and evidence do not approve a concrete write')
  assert.equal(visibleWrite.code, 'permission_required')
  assert.equal(decide(tool('read-write'), { userConfirmed: true }, { allowReadWriteTools: true }).decision, 'allow')
  assert.equal(decide(tool('read-write'), { evidenceSources: ['test:permission-matrix'] }, { allowReadWriteTools: false }).decision, 'deny')

  assert.equal(decide(tool('destructive'), { evidenceSources: ['test:permission-matrix'] }).decision, 'confirm')
  assert.equal(decide(tool('destructive'), { userConfirmed: true }).decision, 'allow')
  assert.equal(decide(tool('destructive'), {}, { allowDestructiveTools: true }).code, 'permission_required')
  assert.equal(
    decide(tool('destructive'), { evidenceSources: ['runtime:verified-state'] }, { allowDestructiveTools: true }).decision,
    'confirm',
    'a permissive ceiling and evidence never replace explicit destructive-operation confirmation',
  )

  const manifests = [
    { id: 'mcp:first:lookup', source: 'mcp', serverId: 'first', name: 'lookup' },
    { id: 'mcp:second:lookup', source: 'mcp', serverId: 'second', name: 'lookup' },
  ]
  assert.equal(integrationsModule.resolveUniqueToolManifest({ toolId: 'mcp:second:lookup' }, manifests), manifests[1])
  assert.equal(integrationsModule.resolveUniqueToolManifest({ name: 'lookup' }, manifests), null, 'ambiguous names fail closed')
  assert.equal(
    integrationsModule.resolveUniqueToolManifest({ name: 'lookup', source: 'mcp', serverId: 'first' }, manifests),
    manifests[0],
  )
  assert.equal(integrationsModule.formatToolRequestIdentity({ name: 'lookup', serverId: 'first' }), 'first:lookup')
}

async function testConversationToolCatalog(integrationsModule) {
  const serverTool = { name: 'lookup', description: 'Lookup', permission: 'read-only', enabled: true }
  const sources = {
    builtinServerId: 'builtin',
    async listMcpServers() {
      return [
        { id: 'builtin', name: 'Duplicate builtin', status: 'connected', enabled: true, tools: [serverTool] },
        { id: 'remote', name: 'Remote', transport: 'streamable-http', status: 'connected', enabled: true, tools: [serverTool] },
      ]
    },
    getBuiltinServer() {
      return { id: 'builtin', name: 'Built-in', status: 'connected', enabled: true, tools: [] }
    },
    listBuiltinTools() {
      return [
        { name: 'local', description: 'Local', permission: 'read-only', enabled: true },
        integrationsModule.listAppActionToolDescriptors().find((tool) => tool.name === 'get_settings'),
      ]
    },
    listAppActionTools: integrationsModule.listAppActionToolDescriptors,
    listAndroidTools() {
      return [{ id: 'android:status', source: 'android', name: 'android.status', description: 'Status', permission: 'read-only', enabled: true }]
    },
  }
  const catalog = await integrationsModule.listConversationToolCatalog(sources, {
    internalTools: [{ id: 'rag:test', source: 'rag', name: 'rag.test', description: 'RAG', permission: 'read-only', enabled: true }],
  })
  assert.deepEqual(catalog.slice(0, 3).map((tool) => tool.id), [
    'mcp:remote:lookup',
    'builtin:builtin:local',
    'builtin:builtin:get_settings',
  ], 'target catalog preserves canonical built-in ordering, excludes the builtin server from MCP discovery, and does not duplicate Settings actions')
  assert.ok(catalog.some((tool) => tool.id === 'rag:test'))
  assert.equal(catalog.at(-1).id, 'android:status')
  const noExternal = await integrationsModule.listConversationToolCatalog(sources, {
    includeMcp: false,
    includeBuiltins: false,
    includeAppActions: false,
    includeAndroidTools: false,
    internalTools: [{ id: 'rag:test', source: 'rag', name: 'rag.test', description: 'RAG', permission: 'read-only', enabled: true }],
  })
  assert.deepEqual(noExternal.map((tool) => tool.id), ['rag:test'])
}

function createRuntime(runtimeModule, storeModule, providerModule, adapter, options) {
  let now = 10_000
  const store = storeModule.createInMemoryRunStore()
  const runtime = runtimeModule.createAssistantRuntime({
    clock: { now: () => ++now },
    ids: { next: (prefix) => `${prefix}-generated` },
    providerGateway: providerModule.createProviderGateway([adapter]),
    persistence: store,
    options,
  })
  return { runtime, store }
}

function request(core, providerId) {
  return {
    schema: core.CHAT_REQUEST_SCHEMA,
    conversationId: 'conversation-1',
    providerId,
    model: 'test-model',
    messages: [{ id: 'message-1', role: 'user', text: 'Hello' }],
    generationParameterSources: {},
  }
}

function context(core, id) {
  return {
    schema: 'islemind.context-snapshot.v1',
    id: core.asContextSnapshotId(id),
    createdAt: 9_999,
    conversationMessageIds: ['message-1'],
    memoryIds: [],
    knowledgeSourceIds: [],
    attachmentIds: [],
    approvedToolContextIds: [],
  }
}

function modelOperationAdapter(providerId) {
  return {
    providerId,
    async *stream(providerRequest) {
      if (providerRequest.systemPrompt === 'model-operation-approved') {
        yield { type: 'text-delta', text: 'Approved operation synthesized.' }
        return
      }
      if (providerRequest.systemPrompt === 'model-operation-declined') {
        yield { type: 'text-delta', text: 'Declined operation synthesized.' }
        return
      }
      yield {
        type: 'tool-call',
        toolCallId: 'model-operation-call-1',
        toolName: 'workspace_edit',
        arguments: { path: 'notes.txt' },
      }
    },
  }
}

function modelOperationSession(core, runId, providerId, resumeCalls) {
  return {
    prepareRequest(providerRequest) {
      return providerRequest
    },
    async evaluateTurn(input) {
      if (input.stepIndex > 0) return { kind: 'no-operation' }
      return {
        kind: 'awaiting-confirmation',
        pending: {
          schema: 'islemind.pending-model-operation.v1',
          runId,
          callId: 'model-operation-call-1',
          operationId: 'builtin:workspace:edit',
          catalogRevision: 'catalog-revision-1',
          argumentDigest: 'argument-digest-1',
          idempotencyKey: 'model-operation-idempotency-1',
          continuationToken: 'model-operation-continuation-1',
          stepIndex: input.stepIndex,
          maxSteps: 4,
          requestedAt: 10_000,
          continuationRequest: request(core, providerId),
          continuationMode: 'native',
          continuationOutputText: '',
          continuationState: { schema: 'test.model-operation-confirmation.v1' },
          continuationDigest: 'test-model-operation-continuation-digest',
        },
        receipt: { status: 'pending_confirmation' },
      }
    },
    validatePending({ run, pending }) {
      return run.id === pending.runId && pending.continuationDigest === 'test-model-operation-continuation-digest'
    },
    async resume(input) {
      resumeCalls.push(input)
      return {
        kind: 'continue',
        request: {
          ...request(core, providerId),
          systemPrompt: input.approved ? 'model-operation-approved' : 'model-operation-declined',
        },
        receipt: {
          status: input.approved ? 'approved' : 'declined',
          callId: input.pending.callId,
        },
      }
    },
  }
}

async function createPendingModelOperationRun(core, runtimeModule, storeModule, providerModule, suffix) {
  const providerId = `model-operation-provider-${suffix}`
  const adapter = modelOperationAdapter(providerId)
  const { runtime, store } = createRuntime(runtimeModule, storeModule, providerModule, adapter)
  const runId = core.asAssistantRunId(`run-model-operation-${suffix}`)
  const resumeCalls = []
  const session = modelOperationSession(core, runId, providerId, resumeCalls)
  const pending = await runtime.execute({
    runId,
    request: request(core, providerId),
    context: context(core, `context-model-operation-${suffix}`),
    modelOperationSession: session,
  })
  assert.equal(pending.ok, true, 'model-operation execution reaches a durable confirmation boundary')
  if (!pending.ok) throw new Error(pending.error.message)
  assert.equal(pending.value.status, 'awaiting-confirmation')
  assert.equal(pending.value.pendingModelOperation?.runId, runId)
  return { runtime, store, runId, resumeCalls, session }
}

async function testModelOperationResumeLifecycle(core, runtimeModule, storeModule, providerModule) {
  for (const approved of [true, false]) {
    const suffix = approved ? 'approved' : 'declined'
    const { runtime, store, runId, resumeCalls, session } = await createPendingModelOperationRun(
      core,
      runtimeModule,
      storeModule,
      providerModule,
      suffix,
    )
    const result = await runtime.resumeModelOperation({ runId, approved, session })
    assert.equal(result.ok, true, `${suffix} confirmation resumes provider synthesis`)
    if (!result.ok) throw new Error(result.error.message)
    assert.equal(result.value.status, 'succeeded')
    assert.equal(
      result.value.result.outputText,
      approved ? 'Approved operation synthesized.' : 'Declined operation synthesized.',
    )
    assert.equal(resumeCalls.length, 1, `${suffix} confirmation is consumed exactly once`)
    assert.equal(resumeCalls[0].approved, approved)
    assert.equal(resumeCalls[0].run.status, 'running', 'pending state is cleared before continuation')
    assert.equal(resumeCalls[0].pending.runId, runId, 'the exact persisted confirmation state is resumed')
    assert.equal(resumeCalls[0].signal.aborted, false)
    assert.deepEqual((await store.list(runId)).map((entry) => entry.type), [
      'run.created',
      'run.started',
      'run.checkpointed',
      'provider.route-selected',
      'stream.event',
      'run.checkpointed',
      'run.awaiting-confirmation',
      'run.confirmation-resolved',
      'model-operation.selected',
      'run.checkpointed',
      'provider.route-selected',
      'stream.event',
      'run.checkpointed',
      'run.checkpointed',
      'run.succeeded',
    ])
  }

  const cancelled = await createPendingModelOperationRun(
    core,
    runtimeModule,
    storeModule,
    providerModule,
    'cancelled',
  )
  const cancellation = new AbortController()
  cancellation.abort('cancel-before-confirmation-resume')
  const cancelledResult = await cancelled.runtime.resumeModelOperation({
    runId: cancelled.runId,
    approved: true,
    session: cancelled.session,
    cancellationSignal: cancellation.signal,
  })
  assert.equal(cancelledResult.ok, false, 'pre-aborted confirmation resume is cancelled')
  if (cancelledResult.ok) throw new Error('Expected model-operation resume cancellation.')
  assert.equal(cancelledResult.error.code, 'cancelled')
  assert.equal(cancelled.resumeCalls.length, 0, 'cancelled confirmation never reaches the model-operation session')
  const cancelledRun = await cancelled.store.get(cancelled.runId)
  assert.equal(cancelledRun.status, 'cancelled')
  assert.equal(cancelledRun.pendingModelOperation, undefined)
  assert.deepEqual((await cancelled.store.list(cancelled.runId)).map((entry) => entry.type).slice(-2), [
    'run.cancellation-requested',
    'run.cancelled',
  ])

  const replay = await createPendingModelOperationRun(
    core,
    runtimeModule,
    storeModule,
    providerModule,
    'replay',
  )
  const originalGet = replay.store.get.bind(replay.store)
  let releaseFirstLoad
  let notifyFirstLoad
  const firstLoadEntered = new Promise((resolve) => { notifyFirstLoad = resolve })
  const firstLoadGate = new Promise((resolve) => { releaseFirstLoad = resolve })
  let gateNextLoad = true
  replay.store.get = async (candidateRunId) => {
    const saved = await originalGet(candidateRunId)
    if (gateNextLoad) {
      gateNextLoad = false
      notifyFirstLoad()
      await firstLoadGate
    }
    return saved
  }
  const firstResume = replay.runtime.resumeModelOperation({
    runId: replay.runId,
    approved: true,
    session: replay.session,
  })
  await firstLoadEntered
  const duplicateResume = await replay.runtime.resumeModelOperation({
    runId: replay.runId,
    approved: true,
    session: replay.session,
  })
  assert.equal(duplicateResume.ok, false, 'a concurrent confirmation replay fails closed before a second load')
  if (duplicateResume.ok) throw new Error('Expected concurrent model-operation replay rejection.')
  assert.equal(duplicateResume.error.code, 'run_already_exists')
  releaseFirstLoad()
  const firstResumeResult = await firstResume
  assert.equal(firstResumeResult.ok, true, 'the admitted confirmation resume completes normally')
  assert.equal(replay.resumeCalls.length, 1, 'a concurrent replay cannot execute the operation twice')
  const terminalReplay = await replay.runtime.resumeModelOperation({
    runId: replay.runId,
    approved: true,
    session: replay.session,
  })
  assert.equal(terminalReplay.ok, false, 'a terminal confirmation cannot be replayed')
  if (terminalReplay.ok) throw new Error('Expected terminal model-operation replay rejection.')
  assert.equal(terminalReplay.error.code, 'run_not_active')
}

async function testBootstrapModelOperationParity(
  core,
  runtimeModule,
  storeModule,
  providerModule,
  integrationsModule,
  tasksModule,
  taskStoreModule,
  modelOperationBootstrap,
) {
  const descriptor = {
    id: 'mcp:fixture-server:read_fixture',
    name: 'read_fixture',
    description: 'Read one fixture through the durable task boundary.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: { query: { type: 'string', minLength: 1 } },
    },
    permission: 'read-only',
    requiresConfirmation: false,
    capabilityScopes: ['source:mcp', 'permission:read-only'],
    executor: { kind: 'mcp', id: 'mcp:fixture-server:read_fixture' },
    availability: { status: 'available' },
  }
  const catalogResult = integrationsModule.createModelOperationCatalogSnapshot([descriptor])
  assert.equal(catalogResult.ok, true, 'the parity fixture uses the canonical model-operation catalog')
  if (!catalogResult.ok) throw new Error(catalogResult.message)
  const taggedResult = integrationsModule.formatTaggedModelOperationPrompt(catalogResult.snapshot)
  assert.equal(taggedResult.ok, true, 'the parity fixture uses the canonical tagged-operation prompt')
  if (!taggedResult.ok) throw new Error(taggedResult.message)
  const manifest = {
    id: descriptor.id,
    source: 'mcp',
    serverId: 'fixture-server',
    name: descriptor.name,
    description: descriptor.description,
    permission: descriptor.permission,
    inputSchema: descriptor.inputSchema,
    enabled: true,
  }

  const native = await runBootstrapModelOperationCase({
    mode: 'native',
    core,
    runtimeModule,
    storeModule,
    providerModule,
    tasksModule,
    taskStoreModule,
    modelOperationBootstrap,
    catalog: { snapshot: catalogResult.snapshot, taggedPrompt: taggedResult.prompt, manifests: [manifest] },
  })
  const structured = await runBootstrapModelOperationCase({
    mode: 'structured',
    core,
    runtimeModule,
    storeModule,
    providerModule,
    tasksModule,
    taskStoreModule,
    modelOperationBootstrap,
    catalog: { snapshot: catalogResult.snapshot, taggedPrompt: taggedResult.prompt, manifests: [manifest] },
  })

  assert.deepEqual(native.receipt, structured.receipt, 'native and structured calls return the same bounded semantic receipt')
  assert.equal(native.executionCount, 1, 'the native model operation executes exactly once')
  assert.equal(structured.executionCount, 1, 'the structured model operation executes exactly once')
  assert.equal(native.task.runId, native.runId, 'the native task is linked to the exact AssistantRun')
  assert.equal(structured.task.runId, structured.runId, 'the structured task is linked to the exact AssistantRun')
  assert.deepEqual(native.taskJournal, ['task.created', 'task.started', 'task.succeeded'])
  assert.deepEqual(structured.taskJournal, ['task.created', 'task.started', 'task.succeeded'])
  assert.equal(native.result.result.outputText, 'Model-authored final response.')
  assert.equal(structured.result.result.outputText, 'Model-authored final response.')
  assert.equal(native.result.result.outputText.includes('pre-tool prose'), false, 'pre-tool prose is never the native final answer')
  assert.equal(native.continuation.messages.at(-2).role, 'assistant')
  assert.equal(native.continuation.messages.at(-2).text, '', 'native continuation excludes pre-tool prose')
  assert.equal(native.continuation.messages.at(-2).toolCalls[0].providerMetadata.thoughtSignature, 'fixture-signature')
  assert.equal(native.continuation.messages.at(-1).role, 'tool')
  assert.equal(structured.continuation.messages.at(-2).text.startsWith('<islemind_tool_call>'), true)
  assert.equal(structured.initial.systemPrompt.includes('MODEL_OPERATION_CATALOG_JSON='), true, 'tagged-operation providers receive the strict envelope prompt')
  assert.equal(native.initial.systemPrompt?.includes('MODEL_OPERATION_CATALOG_JSON=') ?? false, false, 'native providers receive declarations without the tagged envelope prompt')
}

async function runBootstrapModelOperationCase(input) {
  const providerId = `model-operation-${input.mode}-provider`
  const modelId = `model-operation-${input.mode}-model`
  const provider = {
    id: providerId,
    type: 'openai',
    name: `Model operation ${input.mode}`,
    enabled: true,
    apiKey: '',
    models: [modelId],
    capabilities: { nativeTools: input.mode === 'native' },
  }
  const conversation = {
    id: `model-operation-${input.mode}-conversation`,
    title: 'Model operation parity',
    providerId,
    model: modelId,
    systemPrompt: 'Keep the original provider-neutral context.',
    messages: [{ id: 'message-1', role: 'user', content: 'Read the fixture.', status: 'done' }],
  }
  const taskStore = input.taskStoreModule.createInMemoryTaskStore()
  let now = input.mode === 'native' ? 210_000 : 220_000
  const taskRuntime = input.tasksModule.createTaskRuntime({
    clock: { now: () => ++now },
    ids: { next: (prefix) => `${prefix}-${input.mode}-${++now}` },
    persistence: taskStore,
    policyEvaluator: { async evaluate() { return { outcome: 'allowed', reasonCode: 'fixture_allowed' } } },
  })
  let executionCount = 0
  let task
  const executeExternal = async (taskInput) => {
    assert.equal(Object.hasOwn(taskInput.options, 'mode'), false, 'external model-operation task options are mode-free')
    assert.equal(taskInput.assistantRunId, runId, 'external model-operation execution carries the exact Chat AssistantRun')
    const authorization = taskInput.modelOperationAuthorization
    assert.ok(authorization, 'bootstrap supplies trusted model-operation authorization')
    assert.equal(
      authorization.policy.verify(authorization.attestation, authorization.expected),
      true,
      'the task executor verifies the exact bootstrap attestation before creating work',
    )
    const created = await taskRuntime.create({
      runId: taskInput.assistantRunId,
      toolId: taskInput.request.toolId,
      idempotencyKey: authorization.attestation.idempotencyKey,
    })
    assert.equal(created.ok, true)
    if (!created.ok) throw new Error(created.error.message)
    task = created.value
    if (task.status === 'queued') {
      const executed = await taskRuntime.execute(task.id, {
        async execute() {
          executionCount += 1
          return { summary: 'Bounded fixture receipt.' }
        },
      })
      assert.equal(executed.ok, true)
      if (!executed.ok) throw new Error(executed.error.message)
      task = executed.value
    }
    const output = task.result?.summary ?? 'Bounded fixture receipt.'
    return {
      summary: output,
      observation: {
        ok: task.status === 'succeeded',
        status: task.status === 'succeeded' ? 'done' : 'error',
        output,
        blocks: [{ type: 'text', text: output }],
        diagnostic: { id: `diagnostic-${input.mode}`, type: 'tool', title: 'Fixture', status: task.status === 'succeeded' ? 'done' : 'error' },
        metadata: { taskId: task.id, taskStatus: task.status },
      },
    }
  }
  const sessionDependencies = {
    async createCatalog() {
      return { ok: true, catalog: input.catalog }
    },
    async executeInternal() {
      throw new Error('The MCP parity fixture must use the external task lane.')
    },
    executeExternal,
    async declinePendingTask() {
      return { ok: true }
    },
    async createRagRuntime() {
      return { async buildContextPack() { return {} } }
    },
    now: () => ++now,
  }
  const createSession = () => input.modelOperationBootstrap.createConversationModelOperationSession({
    conversation,
    provider,
    settings: {},
  }, sessionDependencies)
  const session = await createSession()
  assert.ok(session)

  const providerRequests = []
  let providerTurn = 0
  const adapter = {
    providerId,
    capabilities: ['chat', 'tools'],
    async *stream(providerRequest) {
      providerRequests.push(providerRequest)
      if (providerTurn++ === 0) {
        if (input.mode === 'native') {
          yield { type: 'text-delta', text: 'pre-tool prose must be discarded' }
          yield {
            type: 'tool-call',
            toolCallId: 'native-call-1',
            toolName: providerRequest.toolDefinitions[0].name,
            arguments: { query: 'fixture' },
            providerMetadata: { providerCallId: 'native-call-1', thoughtSignature: 'fixture-signature' },
          }
        } else {
          yield {
            type: 'text-delta',
            text: `<islemind_tool_call>${JSON.stringify({
              schema: 'islemind.model-tool-call.v1',
              catalogRevision: input.catalog.snapshot.revision,
              operationId: input.catalog.snapshot.operations[0].id,
              arguments: { query: 'fixture' },
            })}</islemind_tool_call>`,
          }
        }
        return
      }
      yield { type: 'text-delta', text: 'Model-authored final response.' }
    },
  }
  const runStore = input.storeModule.createInMemoryRunStore()
  const assistantRuntime = input.runtimeModule.createAssistantRuntime({
    clock: { now: () => ++now },
    ids: { next: (prefix) => `${prefix}-${input.mode}-${++now}` },
    providerGateway: input.providerModule.createProviderGateway([adapter]),
    persistence: runStore,
  })
  const runId = input.core.asAssistantRunId(`run-model-operation-${input.mode}-parity`)
  const baseRequest = {
    schema: input.core.CHAT_REQUEST_SCHEMA,
    conversationId: conversation.id,
    providerId,
    model: modelId,
    messages: [{ id: 'message-1', role: 'user', text: 'Read the fixture.' }],
    systemPrompt: conversation.systemPrompt,
    generationParameterSources: {},
  }
  const result = await assistantRuntime.execute({
    runId,
    request: baseRequest,
    context: context(input.core, `context-model-operation-${input.mode}-parity`),
    modelOperationSession: session,
  })
  assert.equal(result.ok, true, `${input.mode} model operation completes through Assistant Runtime`)
  if (!result.ok) throw new Error(result.error.message)
  assert.equal(result.value.status, 'succeeded')
  assert.equal(providerRequests.length, 2, 'one operation produces exactly one provider continuation')
  const journal = await runStore.list(runId)
  const receipt = journal.find((entry) =>
    entry.type === 'model-operation.selected' && entry.data?.outcome === 'continue')?.data?.receipt
  assert.ok(receipt, 'the terminal model-operation receipt is durable')
  assert.ok(task, 'the model operation creates a durable task')
  const taskJournalBeforeReplay = (await taskStore.list(task.id)).map((entry) => entry.type)
  const replaySession = await createSession()
  assert.ok(replaySession)
  const replayRequest = replaySession.prepareRequest(baseRequest)
  const proposal = `<islemind_tool_call>${JSON.stringify({
    schema: 'islemind.model-tool-call.v1',
    catalogRevision: input.catalog.snapshot.revision,
    operationId: input.catalog.snapshot.operations[0].id,
    arguments: { query: 'fixture' },
  })}</islemind_tool_call>`
  const replay = await replaySession.evaluateTurn({
    run: result.value,
    request: replayRequest,
    outputText: input.mode === 'structured' ? proposal : '',
    calls: input.mode === 'native'
      ? [{
          callId: 'native-call-1',
          name: replayRequest.toolDefinitions[0].name,
          arguments: { query: 'fixture' },
          providerMetadata: { providerCallId: 'native-call-1', thoughtSignature: 'fixture-signature' },
        }]
      : [],
    stepIndex: 0,
    signal: new AbortController().signal,
  })
  assert.equal(replay.kind, 'continue', 'a reconstructed session returns the terminal task receipt')
  assert.equal(replay.receipt.status, receipt.status)
  assert.equal(replay.receipt.code, receipt.code)
  assert.equal(replay.receipt.output, receipt.output)
  assert.equal(executionCount, 1, 'terminal receipt reuse never repeats the executor')
  assert.deepEqual(
    (await taskStore.list(task.id)).map((entry) => entry.type),
    taskJournalBeforeReplay,
    'terminal receipt reuse appends no duplicate task events',
  )
  return {
    receipt: {
      status: receipt.status,
      code: receipt.code,
      output: receipt.output,
      operationId: receipt.operationId,
      catalogRevision: receipt.catalogRevision,
    },
    executionCount,
    task,
    taskJournal: (await taskStore.list(task.id)).map((entry) => entry.type),
    runId,
    result: result.value,
    initial: providerRequests[0],
    continuation: providerRequests[1],
  }
}

async function testBootstrapInternalModelOperationChatAdmission(
  core,
  integrationsModule,
  modelOperationBootstrap,
) {
  const catalogSource = fs.readFileSync(
    path.join(__dirname, '..', 'src/bootstrap/modelOperationCatalogRuntime.ts'),
    'utf8',
  )
  assert.match(
    catalogSource,
    /listConversationToolManifests\(\{[\s\S]*?includeMcp:\s*true,[\s\S]*?\}\)/,
    'production model-operation discovery requests the intrinsically Chat-owned catalog',
  )
  assert.doesNotMatch(
    catalogSource,
    /listConversationToolManifests\(\{[\s\S]*?mode:/,
    'production model-operation discovery cannot inject historical-mode admission',
  )

  const operationId = 'rag:fixture:chat-admission'
  const descriptor = {
    id: operationId,
    name: 'read_chat_fixture',
    description: 'Read one internal Chat fixture.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: { query: { type: 'string', minLength: 1 } },
    },
    permission: 'read-only',
    requiresConfirmation: false,
    capabilityScopes: ['source:rag', 'permission:read-only'],
    executor: { kind: 'rag', id: operationId },
    availability: { status: 'available' },
  }
  const created = integrationsModule.createModelOperationCatalogSnapshot([descriptor])
  assert.equal(created.ok, true)
  if (!created.ok) throw new Error(created.message)
  const tagged = integrationsModule.formatTaggedModelOperationPrompt(created.snapshot)
  assert.equal(tagged.ok, true)
  if (!tagged.ok) throw new Error(tagged.message)
  const manifest = {
    id: operationId,
    source: 'rag',
    name: descriptor.name,
    description: descriptor.description,
    permission: descriptor.permission,
    inputSchema: descriptor.inputSchema,
    enabled: true,
  }
  let internalExecutionCount = 0
  let externalExecutionCount = 0
  const internalRunId = core.asAssistantRunId('run-model-operation-internal-chat')
  const session = await modelOperationBootstrap.createConversationModelOperationSession({
    conversation: {
      id: 'model-operation-internal-chat-conversation',
      title: 'Internal Chat operation',
      providerId: 'model-operation-internal-chat-provider',
      model: 'model-operation-internal-chat-model',
      messages: [{ id: 'message-1', role: 'user', content: 'Read the internal fixture.', status: 'done' }],
    },
    provider: {
      id: 'model-operation-internal-chat-provider',
      type: 'openai',
      name: 'Internal Chat operation',
      enabled: true,
      apiKey: '',
      models: ['model-operation-internal-chat-model'],
      capabilities: { nativeTools: true },
    },
    settings: {},
  }, {
    async createCatalog() {
      return {
        ok: true,
        catalog: { snapshot: created.snapshot, taggedPrompt: tagged.prompt, manifests: [manifest] },
      }
    },
    async executeInternal(taskInput) {
      internalExecutionCount += 1
      assert.equal(Object.hasOwn(taskInput.options, 'mode'), false, 'internal model-operation task options are mode-free')
      assert.equal(taskInput.assistantRunId, internalRunId, 'internal model-operation execution carries the exact Chat AssistantRun')
      return {
        ok: true,
        status: 'done',
        output: 'Internal Chat fixture result.',
        blocks: [{ type: 'text', text: 'Internal Chat fixture result.' }],
        diagnostic: { id: 'internal-chat-fixture', type: 'tool', title: 'Internal Chat fixture', status: 'done' },
        metadata: { taskId: 'task-internal-chat-fixture', taskStatus: 'succeeded' },
      }
    },
    async executeExternal() {
      externalExecutionCount += 1
      throw new Error('Internal Chat operations cannot use the external executor.')
    },
    async declinePendingTask() {
      return { ok: true }
    },
    async createRagRuntime() {
      return { async buildContextPack() { return {} } }
    },
    now: () => 225_000,
  })
  assert.ok(session)
  const request = session.prepareRequest({
    schema: core.CHAT_REQUEST_SCHEMA,
    conversationId: 'model-operation-internal-chat-conversation',
    providerId: 'model-operation-internal-chat-provider',
    model: 'model-operation-internal-chat-model',
    messages: [{ id: 'message-1', role: 'user', text: 'Read the internal fixture.' }],
  })
  const result = await session.evaluateTurn({
    run: { id: internalRunId },
    request,
    outputText: '',
    calls: [{
      callId: 'internal-chat-call-1',
      name: request.toolDefinitions[0].name,
      arguments: { query: 'fixture' },
    }],
    stepIndex: 0,
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'continue')
  assert.equal(internalExecutionCount, 1, 'the internal Chat operation executes exactly once')
  assert.equal(externalExecutionCount, 0, 'the internal Chat operation never reaches external execution')
}

async function testBootstrapModelOperationConfirmation(
  core,
  runtimeModule,
  storeModule,
  providerModule,
  integrationsModule,
  tasksModule,
  taskStoreModule,
  modelOperationBootstrap,
) {
  const cases = [
    { approved: true, suffix: 'approved' },
    { approved: false, suffix: 'rejected' },
    { approved: true, suffix: 'tampered', tampered: true },
  ]
  for (const { approved, suffix, tampered = false } of cases) {
    const operationId = 'builtin:fixture:destroy'
    const descriptor = {
      id: operationId,
      name: 'destroy_fixture',
      description: 'Destructively mutate one confirmation fixture.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target'],
        properties: { target: { type: 'string', minLength: 1 } },
      },
      permission: 'destructive',
      requiresConfirmation: true,
      capabilityScopes: ['source:builtin', 'permission:destructive'],
      executor: { kind: 'builtin', id: operationId },
      availability: { status: 'available' },
    }
    const created = integrationsModule.createModelOperationCatalogSnapshot([descriptor])
    assert.equal(created.ok, true)
    if (!created.ok) throw new Error(created.message)
    const tagged = integrationsModule.formatTaggedModelOperationPrompt(created.snapshot)
    assert.equal(tagged.ok, true)
    if (!tagged.ok) throw new Error(tagged.message)
    const catalog = {
      snapshot: created.snapshot,
      taggedPrompt: tagged.prompt,
      manifests: [{
        id: operationId,
        source: 'builtin',
        serverId: 'fixture-builtins',
        name: descriptor.name,
        description: descriptor.description,
        permission: 'destructive',
        inputSchema: descriptor.inputSchema,
        enabled: true,
      }],
    }
    const providerId = `model-operation-confirmation-${suffix}`
    const modelId = `model-operation-confirmation-${suffix}-model`
    const provider = {
      id: providerId,
      type: 'openai',
      name: `Confirmation ${suffix}`,
      enabled: true,
      apiKey: '',
      models: [modelId],
      capabilities: { nativeTools: true },
    }
    const conversation = {
      id: `model-operation-confirmation-${suffix}-conversation`,
      title: 'Confirmation fixture',
      providerId,
      model: modelId,
      systemPrompt: 'Retain this exact prompt across confirmation.',
      messages: [{ id: 'message-1', role: 'user', content: 'Destroy the fixture.', status: 'done' }],
    }
    const taskStore = taskStoreModule.createInMemoryTaskStore()
    let now = approved ? 230_000 : 240_000
    const taskRuntime = tasksModule.createTaskRuntime({
      clock: { now: () => ++now },
      ids: { next: (prefix) => `${prefix}-${suffix}-${++now}` },
      persistence: taskStore,
      policyEvaluator: {
        async evaluate() {
          return { outcome: 'requires-confirmation', reasonCode: 'fixture_confirmation_required' }
        },
      },
    })
    let task
    let executionCount = 0
    const executionRunIds = []
    const executeExternal = async (taskInput) => {
      executionRunIds.push(taskInput.assistantRunId)
      assert.equal(Object.hasOwn(taskInput.options, 'mode'), false, 'confirmation-bound model-operation task options remain mode-free')
      const authorization = taskInput.modelOperationAuthorization
      assert.ok(authorization)
      assert.equal(authorization.policy.verify(authorization.attestation, authorization.expected), true)
      const createdTask = await taskRuntime.create({
        runId: taskInput.assistantRunId,
        toolId: taskInput.request.toolId,
        idempotencyKey: authorization.attestation.idempotencyKey,
      })
      assert.equal(createdTask.ok, true)
      if (!createdTask.ok) throw new Error(createdTask.error.message)
      task = createdTask.value
      if (task.status === 'awaiting-confirmation' && taskInput.options.userConfirmed) {
        const confirmed = await taskRuntime.confirm(task.id, { confirmationId: `confirm-${suffix}` })
        assert.equal(confirmed.ok, true)
        if (!confirmed.ok) throw new Error(confirmed.error.message)
        task = confirmed.value
      }
      if (task.status === 'queued') {
        const executed = await taskRuntime.execute(task.id, {
          async execute() {
            executionCount += 1
            return { summary: 'Destructive fixture applied.' }
          },
        })
        assert.equal(executed.ok, true)
        if (!executed.ok) throw new Error(executed.error.message)
        task = executed.value
      }
      const waiting = task.status === 'awaiting-confirmation'
      const output = waiting ? 'Visible confirmation is required.' : 'Destructive fixture applied.'
      return {
        summary: output,
        observation: {
          ok: task.status === 'succeeded',
          status: task.status === 'succeeded' ? 'done' : 'error',
          output,
          blocks: [{ type: 'text', text: output }],
          diagnostic: { id: `confirmation-diagnostic-${suffix}`, type: 'tool', title: 'Confirmation', status: task.status === 'succeeded' ? 'done' : 'error' },
          ...(waiting ? { errorCode: 'permission_required' } : {}),
          metadata: { taskId: task.id, taskStatus: task.status },
        },
      }
    }
    const sessionDependencies = {
      async createCatalog() {
        return { ok: true, catalog }
      },
      async executeInternal() {
        throw new Error('The confirmation fixture must use the external task lane.')
      },
      executeExternal,
      async declinePendingTask(state) {
        if (state.pending.notDispatched === true) return { ok: true }
        const current = await taskRuntime.getTask(core.asTaskId(state.pending.taskId))
        if (!current || current.runId !== state.turnId || current.toolId !== state.call.operationId ||
          current.idempotencyKey !== state.idempotencyKey || current.status !== 'awaiting-confirmation') {
          return { ok: false, message: 'Pending task mismatch.' }
        }
        const expired = await taskRuntime.expire(current.id, 'model_operation_confirmation_declined')
        if (!expired.ok) return { ok: false, message: expired.error.message }
        task = expired.value
        return { ok: true }
      },
      async createRagRuntime() {
        return { async buildContextPack() { return {} } }
      },
      now: () => ++now,
    }
    const createSession = () => modelOperationBootstrap.createConversationModelOperationSession({
      conversation,
      provider,
      settings: { agentWorkflowAllowDestructiveTools: 'confirm' },
    }, sessionDependencies)
    const initialSession = await createSession()
    assert.ok(initialSession)
    const providerRequests = []
    let providerTurn = 0
    const adapter = {
      providerId,
      capabilities: ['chat', 'tools'],
      async *stream(providerRequest) {
        providerRequests.push(providerRequest)
        if (providerTurn++ === 0) {
          yield {
            type: 'provider-continuation-state',
            binding: { providerId, model: modelId },
            reasoningReplay: [
              { kind: 'text', text: `private reasoning ${suffix}` },
              { kind: 'encrypted', id: `encrypted-reasoning-${suffix}`, data: `opaque-state-${suffix}`, summary: ['bounded summary'] },
            ],
          }
          yield {
            type: 'tool-call',
            toolCallId: `destructive-call-${suffix}`,
            toolName: providerRequest.toolDefinitions[0].name,
            arguments: { target: 'fixture' },
            providerMetadata: {
              providerCallId: `provider-call-${suffix}`,
              providerCallIndex: 0,
              thoughtSignature: `thought-signature-${suffix}`,
            },
          }
          return
        }
        yield { type: 'text-delta', text: approved ? 'Confirmed final response.' : 'Rejected final response.' }
      },
    }
    const runStore = storeModule.createInMemoryRunStore()
    const assistantRuntime = runtimeModule.createAssistantRuntime({
      clock: { now: () => ++now },
      ids: { next: (prefix) => `${prefix}-${suffix}-${++now}` },
      providerGateway: providerModule.createProviderGateway([adapter]),
      persistence: runStore,
    })
    const runId = core.asAssistantRunId(`run-model-operation-confirmation-${suffix}`)
    const pending = await assistantRuntime.execute({
      runId,
      request: {
        schema: core.CHAT_REQUEST_SCHEMA,
        conversationId: conversation.id,
        providerId,
        model: modelId,
        messages: [{ id: 'message-1', role: 'user', text: 'Destroy the fixture.' }],
        systemPrompt: conversation.systemPrompt,
        generationParameterSources: {},
      },
      context: context(core, `context-model-operation-confirmation-${suffix}`),
      modelOperationSession: initialSession,
    })
    assert.equal(pending.ok, true)
    if (!pending.ok) throw new Error(pending.error.message)
    assert.equal(pending.value.status, 'awaiting-confirmation')
    assert.equal(task, undefined, 'no authorized Task is created before user confirmation')
    assert.deepEqual(executionRunIds, [], 'visible intent alone cannot enter the Tasks executor')
    assert.equal(pending.value.pendingModelOperation.runId, runId)
    assert.equal(pending.value.pendingModelOperation.continuationState.pending.notDispatched, true)
    assert.equal(pending.value.pendingModelOperation.continuationState.idempotencyKey,
      pending.value.pendingModelOperation.idempotencyKey, 'the durable intent binds the future Tasks operation identity')
    assert.equal(pending.value.pendingModelOperation.continuationRequest.systemPrompt, conversation.systemPrompt)
    assert.equal(pending.value.pendingModelOperation.continuationMode, 'native')
    assert.deepEqual(
      pending.value.pendingModelOperation.continuationRequest.providerStateBinding,
      { providerId, model: modelId },
      'a native pending continuation is bound to the provider/model that produced the tool call',
    )

    const resumedSession = await createSession()
    assert.notEqual(resumedSession, initialSession, 'confirmation resume reconstructs a fresh provider-neutral session')
    if (tampered) {
      const saved = await runStore.get(runId)
      await runStore.save({
        ...saved,
        pendingModelOperation: {
          ...saved.pendingModelOperation,
          continuationRequest: {
            ...saved.pendingModelOperation.continuationRequest,
            systemPrompt: 'Tampered persisted prompt.',
          },
        },
      })
      const rejected = await assistantRuntime.resumeModelOperation({ runId, approved, session: resumedSession })
      assert.equal(rejected.ok, false, 'a modified persisted continuation envelope fails closed')
      if (rejected.ok) throw new Error('Expected tampered model-operation confirmation rejection.')
      assert.equal(rejected.error.code, 'run_not_active')
      assert.equal(providerRequests.length, 1, 'tampering cannot start provider continuation')
      assert.equal(executionCount, 0, 'tampering cannot execute the pending task')
      assert.deepEqual(executionRunIds, [], 'tampered replay cannot enter Tasks admission')
      assert.equal((await runStore.get(runId)).status, 'awaiting-confirmation')
      assert.equal(task, undefined)
      assert.equal((await runStore.list(runId)).at(-1).type, 'run.awaiting-confirmation')
      continue
    }
    const resumed = await assistantRuntime.resumeModelOperation({ runId, approved, session: resumedSession })
    assert.equal(resumed.ok, true)
    if (!resumed.ok) throw new Error(resumed.error.message)
    assert.equal(resumed.value.status, 'succeeded')
    assert.equal(resumed.value.result.outputText, approved ? 'Confirmed final response.' : 'Rejected final response.')
    assert.equal(providerRequests.length, 2, 'confirmation resumes provider synthesis without repeating model selection')
    const continuationProviderRequest = providerRequests[1]
    assert.equal(continuationProviderRequest.providerId, providerId, 'native continuation cannot drift to a fallback provider')
    assert.equal(continuationProviderRequest.model, modelId, 'native continuation cannot drift to a fallback model')
    const replayedToolCallMessages = continuationProviderRequest.messages.filter((message) => (
      message.role === 'assistant' && Array.isArray(message.toolCalls)
    ))
    const replayedToolResultMessages = continuationProviderRequest.messages.filter((message) => message.role === 'tool')
    assert.equal(replayedToolCallMessages.length, 1, 'native continuation replays exactly one assistant tool-call message')
    assert.equal(replayedToolCallMessages[0].toolCalls.length, 1, 'native continuation replays exactly one tool call')
    assert.deepEqual(
      replayedToolCallMessages[0].reasoningReplay,
      [
        { kind: 'text', text: `private reasoning ${suffix}` },
        { kind: 'encrypted', id: `encrypted-reasoning-${suffix}`, data: `opaque-state-${suffix}`, summary: ['bounded summary'] },
      ],
      'native continuation preserves provider reasoning replay state',
    )
    assert.deepEqual(
      replayedToolCallMessages[0].toolCalls[0].providerMetadata,
      {
        providerCallId: `provider-call-${suffix}`,
        providerCallIndex: 0,
        thoughtSignature: `thought-signature-${suffix}`,
      },
      'native continuation preserves provider-native tool-call metadata',
    )
    assert.equal(
      replayedToolCallMessages[0].toolCalls[0].name,
      continuationProviderRequest.toolDefinitions[0].name,
      'the replayed native tool call retains the catalog-declared tool name',
    )
    assert.equal(replayedToolResultMessages.length, 1, 'native continuation replays exactly one tool-result message')
    assert.equal(
      replayedToolResultMessages[0].toolCallId,
      replayedToolCallMessages[0].toolCalls[0].callId,
      'the replayed tool result remains bound to the replayed native tool call',
    )
    const continuationJournalEntries = (await runStore.list(runId))
      .filter((entry) => entry.type === 'stream.event' && entry.data?.eventType === 'provider-continuation-state')
    assert.equal(continuationJournalEntries.length, 1, 'provider continuation state is journaled once as bounded evidence')
    assert.deepEqual(
      continuationJournalEntries[0].data,
      {
        eventType: 'provider-continuation-state',
        providerId,
        model: modelId,
        replayCount: 2,
        replayKinds: ['text', 'encrypted'],
      },
      'the durable continuation marker keeps only replay counts and kinds',
    )
    assert.equal(Object.hasOwn(continuationJournalEntries[0].data, 'reasoningReplay'), false)
    assert.equal(JSON.stringify(continuationJournalEntries[0].data).includes('opaque-state'), false)
    assert.equal(JSON.stringify(continuationJournalEntries[0].data).includes('private reasoning'), false)
    assert.equal(executionCount, approved ? 1 : 0)
    assert.deepEqual(
      executionRunIds,
      approved ? [runId] : [],
      'only explicit approval enters Tasks admission with exact Chat run attribution',
    )
    const modelOperationReceipts = (await runStore.list(runId))
      .filter((entry) => entry.type === 'model-operation.selected')
      .map((entry) => entry.data?.receipt)
    assert.equal(
      modelOperationReceipts.at(-1)?.code,
      approved ? 'ok' : 'confirmation_declined',
      'confirmation resolves through the expected terminal model-operation receipt',
    )
    if (approved) {
      const terminalTask = await taskRuntime.getTask(task.id)
      assert.equal(terminalTask.status, 'succeeded')
      assert.equal(terminalTask.id, task.id)
      assert.equal(terminalTask.idempotencyKey, pending.value.pendingModelOperation.idempotencyKey)
      assert.deepEqual((await taskStore.list(terminalTask.id)).map((entry) => entry.type),
        ['task.created', 'task.confirmed', 'task.started', 'task.succeeded'])
    } else assert.equal(task, undefined, 'decline creates neither a Task nor a fabricated receipt identity')
  }
}

async function testMalformedProviderContinuationEvent(core, runtimeModule, storeModule, providerModule) {
  const providerId = 'malformed-continuation-provider'
  const model = 'malformed-continuation-model'
  let adapterCalls = 0
  let toolCallEventsReached = 0
  let evaluatedTurns = 0
  const adapter = {
    providerId,
    capabilities: ['chat', 'tools'],
    async *stream() {
      adapterCalls += 1
      yield {
        type: 'provider-continuation-state',
        binding: { providerId: 'unselected-provider', model: 'unselected-model' },
        reasoningReplay: [{ kind: 'text', text: 'must never be accepted' }],
      }
      toolCallEventsReached += 1
      yield {
        type: 'tool-call',
        toolCallId: 'should-not-be-consumed',
        toolName: 'should_not_execute',
        arguments: {},
      }
    },
  }
  const store = storeModule.createInMemoryRunStore()
  let now = 260_000
  const runtime = runtimeModule.createAssistantRuntime({
    clock: { now: () => ++now },
    ids: { next: (prefix) => `${prefix}-malformed-continuation` },
    providerGateway: providerModule.createProviderGateway([adapter]),
    persistence: store,
  })
  const result = await runtime.execute({
    runId: core.asAssistantRunId('run-malformed-provider-continuation'),
    request: {
      ...request(core, providerId),
      model,
    },
    context: context(core, 'context-malformed-provider-continuation'),
    modelOperationSession: {
      prepareRequest(value) { return value },
      async evaluateTurn() {
        evaluatedTurns += 1
        return { kind: 'no-operation' }
      },
    },
  })
  assert.equal(result.ok, false, 'a provider continuation event with a mismatched binding fails closed')
  if (result.ok) throw new Error('Expected malformed provider continuation rejection.')
  assert.equal(result.error.code, 'provider_failed')
  assert.equal(adapterCalls, 1, 'malformed continuation is rejected during the first provider turn')
  assert.equal(toolCallEventsReached, 0, 'events after malformed continuation state are never consumed')
  assert.equal(evaluatedTurns, 0, 'malformed continuation cannot reach model-operation evaluation or task admission')
  assert.deepEqual(
    (await store.list(core.asAssistantRunId('run-malformed-provider-continuation')))
      .map((entry) => entry.type),
    ['run.created', 'run.started', 'run.checkpointed', 'provider.route-selected', 'run.failed'],
    'malformed continuation leaves no durable stream event or tool execution evidence',
  )
}

async function testModelOperationTurnRuntimeBoundaries(runtimeModule) {
  const definition = { id: 'builtin:fixture:bounded' }
  const entry = {
    operationId: definition.id,
    declaredName: 'islemind_fixture_bounded',
    schemaRevision: 'schema-revision-1',
    available: true,
    definition,
    validateArguments(argumentsValue) {
      return typeof argumentsValue.value === 'string' && argumentsValue.value.length
        ? { ok: true }
        : { ok: false, message: 'value is required' }
    },
  }
  const catalog = runtimeModule.createFrozenModelOperationCatalog({
    revision: 'catalog-revision-1',
    entries: [entry],
  })
  const call = {
    callId: 'call-1',
    operationId: definition.id,
    declaredName: entry.declaredName,
    catalogRevision: catalog.revision,
    schemaRevision: entry.schemaRevision,
    arguments: { value: 'fixture' },
  }
  let dispatchCount = 0
  let continuationCount = 0
  let declineCount = 0
  let postEffectCancellation
  const turnRuntime = runtimeModule.createModelOperationTurnRuntime({
    digestArguments(argumentsValue) {
      return JSON.stringify(argumentsValue)
    },
    buildIdempotencyKey(input) {
      return `model-operation:${JSON.stringify(input)}`
    },
    createConfirmationToken(input) {
      return `token:${input.idempotencyKey}:${input.pending.taskId}`
    },
    validateConfirmationState(state) {
      return state.continuationToken === `token:${state.idempotencyKey}:${state.pending.taskId}`
    },
    async declinePending(state) {
      declineCount += 1
      return state.pending.taskId === 'task-pending-1'
        ? { ok: true }
        : { ok: false, message: 'task mismatch' }
    },
    async dispatch(input) {
      dispatchCount += 1
      if (input.call.arguments.pending === true && !input.confirmed) {
        return { status: 'pending_confirmation', pending: { taskId: 'task-pending-1' } }
      }
      if (input.call.arguments.cancelAfterEffect === true) postEffectCancellation?.abort('fixture-post-effect')
      return { status: 'succeeded', output: 'x'.repeat(1_000) }
    },
    async continueModel(input) {
      continuationCount += 1
      assert.equal(input.preToolText, '', 'model-operation continuation never receives pre-tool prose')
      return { receipt: input.receipt }
    },
    receiptOutputLimit: 256,
  })
  const baseInput = {
    turnId: 'run-model-operation-boundaries',
    stepIndex: 0,
    completedSteps: 0,
    maxSteps: 4,
    calls: [call],
    catalog,
    signal: new AbortController().signal,
  }

  const multiple = await turnRuntime.run({ ...baseInput, calls: [call, { ...call, callId: 'call-2' }] })
  assert.equal(multiple.kind, 'terminal')
  assert.equal(multiple.receipt.code, 'multiple_operations_requested')
  assert.equal(dispatchCount, 0, 'multiple simultaneous calls execute none')

  const stale = await turnRuntime.run({
    ...baseInput,
    calls: [{ ...call, catalogRevision: 'catalog-revision-stale' }],
  })
  assert.equal(stale.kind, 'terminal')
  assert.equal(stale.receipt.code, 'catalog_revision_mismatch')
  assert.equal(dispatchCount, 0)

  const unavailableCatalog = runtimeModule.createFrozenModelOperationCatalog({
    revision: catalog.revision,
    entries: [{ ...entry, available: false }],
  })
  const unavailable = await turnRuntime.run({ ...baseInput, catalog: unavailableCatalog })
  assert.equal(unavailable.kind, 'terminal')
  assert.equal(unavailable.receipt.code, 'operation_unavailable')
  assert.equal(dispatchCount, 0)

  const limited = await turnRuntime.run({ ...baseInput, completedSteps: 4 })
  assert.equal(limited.kind, 'terminal')
  assert.equal(limited.receipt.code, 'step_limit_reached')
  assert.equal(dispatchCount, 0)

  const invalid = await turnRuntime.run({ ...baseInput, calls: [{ ...call, arguments: {} }] })
  assert.equal(invalid.kind, 'terminal')
  assert.equal(invalid.receipt.code, 'arguments_invalid')
  assert.equal(dispatchCount, 0)

  const succeeded = await turnRuntime.run(baseInput)
  assert.equal(succeeded.kind, 'terminal')
  assert.equal(succeeded.receipt.status, 'succeeded')
  assert.equal(succeeded.receipt.output.length, 256, 'terminal receipt output is bounded')
  assert.equal(dispatchCount, 1)

  const cancellation = new AbortController()
  cancellation.abort('fixture-pre-abort')
  const cancelled = await turnRuntime.run({ ...baseInput, signal: cancellation.signal })
  assert.equal(cancelled.kind, 'cancelled')
  assert.equal(cancelled.receipt.code, 'cancelled')
  assert.equal(dispatchCount, 1, 'pre-aborted calls never reach durable dispatch')

  const postEffect = new AbortController()
  postEffectCancellation = postEffect
  const continuationsBeforePostEffectCancellation = continuationCount
  const cancelledAfterEffect = await turnRuntime.run({
    ...baseInput,
    calls: [{ ...call, arguments: { value: 'fixture', cancelAfterEffect: true } }],
    signal: postEffect.signal,
  })
  postEffectCancellation = undefined
  assert.equal(cancelledAfterEffect.kind, 'cancelled')
  assert.equal(cancelledAfterEffect.receipt.code, 'ok', 'stopping the loop must not erase an already completed effect')
  assert.equal(cancelledAfterEffect.receipt.status, 'succeeded', 'receipt status describes execution, not the run cancellation request')
  assert.equal(cancelledAfterEffect.receipt.output.length, 256, 'late receipt output retains the same bound')
  assert.equal(cancelledAfterEffect.receipt.callId, call.callId, 'late evidence remains tied to the exact call')
  assert.equal(dispatchCount, 2, 'post-effect cancellation observes exactly one durable dispatch')
  assert.equal(
    continuationCount,
    continuationsBeforePostEffectCancellation,
    'post-effect cancellation cannot continue or reroute the model',
  )

  const pending = await turnRuntime.run({
    ...baseInput,
    calls: [{ ...call, arguments: { value: 'fixture', pending: true } }],
  })
  assert.equal(pending.kind, 'pending_confirmation')
  assert.equal(pending.receipt.code, 'confirmation_required')
  assert.equal(dispatchCount, 3)
  const tampered = await turnRuntime.resume({
    state: { ...pending.state, pending: { taskId: 'task-substituted' } },
    catalog,
    approved: false,
    signal: baseInput.signal,
  })
  assert.equal(tampered.kind, 'terminal')
  assert.equal(tampered.receipt.code, 'confirmation_state_invalid', 'the confirmation token binds the durable task reference')
  assert.equal(declineCount, 0, 'tampered pending state cannot expire another task')

  const declined = await turnRuntime.resume({
    state: pending.state,
    catalog,
    approved: false,
    signal: baseInput.signal,
  })
  assert.equal(declined.kind, 'terminal')
  assert.equal(declined.receipt.code, 'confirmation_declined')
  assert.equal(declineCount, 1, 'a valid rejection closes the pending durable task exactly once')
  assert.equal(dispatchCount, 3, 'rejection never executes the destructive operation')
  const repeatedDecline = await turnRuntime.resume({
    state: pending.state,
    catalog,
    approved: false,
    signal: baseInput.signal,
  })
  assert.equal(repeatedDecline.kind, 'terminal')
  assert.equal(repeatedDecline.receipt.code, 'confirmation_already_consumed')
  assert.equal(declineCount, 1)
  assert.ok(continuationCount >= 8, 'every terminal receipt returns through model continuation')
}

async function testSuccessfulRun(core, runtimeModule, storeModule, providerModule) {
  const adapter = {
    providerId: 'success-provider',
    async *stream() {
      yield { type: 'text-delta', text: 'Hello ' }
      yield { type: 'citation', citationId: 'source-1', title: 'Source' }
      yield { type: 'text-delta', text: 'world.' }
      yield { type: 'usage', inputTokens: 3, outputTokens: 2 }
    },
  }
  const { runtime, store } = createRuntime(runtimeModule, storeModule, providerModule, adapter)
  const runId = core.asAssistantRunId('run-success')
  const result = await runtime.execute({
    runId,
    request: request(core, adapter.providerId),
    context: context(core, 'context-success'),
  })

  assert.equal(result.ok, true, 'successful provider stream returns a successful result')
  if (!result.ok) throw new Error(result.error.message)
  assert.equal(result.value.status, 'succeeded')
  assert.equal(result.value.result.outputText, 'Hello world.')
  assert.equal(result.value.result.streamEventCount, 4)

  const entries = await store.list(runId)
  assert.deepEqual(entries.map((entry) => entry.sequence), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(entries.map((entry) => entry.type), [
    'run.created',
    'run.started',
    'run.checkpointed',
    'provider.route-selected',
    'stream.event',
    'stream.event',
    'stream.event',
    'stream.event',
    'run.succeeded',
  ])
  assert.equal(entries[entries.length - 1].type, 'run.succeeded')
}

async function testProviderFailure(core, runtimeModule, storeModule, providerModule) {
  const adapter = {
    providerId: 'failure-provider',
    async *stream() {
      throw new Error('provider credential must not leak through the runtime contract')
    },
  }
  const { runtime, store } = createRuntime(runtimeModule, storeModule, providerModule, adapter)
  const runId = core.asAssistantRunId('run-failure')
  const result = await runtime.execute({
    runId,
    request: request(core, adapter.providerId),
    context: context(core, 'context-failure'),
  })

  assert.equal(result.ok, false, 'provider failures return a typed result')
  if (result.ok) throw new Error('Expected provider failure.')
  assert.equal(result.error.code, 'provider_failed')
  assert.equal(result.error.message, 'The provider stream ended unexpectedly.')

  const run = await store.get(runId)
  assert.equal(run.status, 'failed')
  assert.equal(run.failure.code, 'provider_failed')
  const journalEntries = await store.list(runId)
  assert.equal(journalEntries[journalEntries.length - 1].type, 'run.failed')
}

async function testOutputLimit(core, runtimeModule, storeModule, providerModule) {
  const adapter = {
    providerId: 'limited-provider',
    async *stream() {
      yield { type: 'text-delta', text: '123456' }
    },
  }
  const { runtime, store } = createRuntime(runtimeModule, storeModule, providerModule, adapter, { maxOutputChars: 4 })
  const runId = core.asAssistantRunId('run-limited')
  const result = await runtime.execute({
    runId,
    request: request(core, adapter.providerId),
    context: context(core, 'context-limited'),
  })

  assert.equal(result.ok, false, 'oversized output terminates through the typed runtime limit')
  if (result.ok) throw new Error('Expected output limit result.')
  assert.equal(result.error.code, 'output_limit_exceeded')

  const run = await store.get(runId)
  assert.equal(run.status, 'failed')
  assert.equal(run.checkpoint.outputText, '1234')
  assert.equal(run.failure.code, 'output_limit_exceeded')
}

async function testCancellation(core, runtimeModule, storeModule, providerModule) {
  let providerIsWaiting
  const providerWaiting = new Promise((resolve) => {
    providerIsWaiting = resolve
  })
  const adapter = {
    providerId: 'cancellation-provider',
    async *stream(_request, options) {
      yield { type: 'text-delta', text: 'Partial answer' }
      providerIsWaiting()
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
    },
  }
  const { runtime, store } = createRuntime(runtimeModule, storeModule, providerModule, adapter)
  const runId = core.asAssistantRunId('run-cancelled')
  const execution = runtime.execute({
    runId,
    request: request(core, adapter.providerId),
    context: context(core, 'context-cancelled'),
  })

  await providerWaiting
  const cancellation = await runtime.cancel(runId)
  assert.equal(cancellation.ok, true, 'cancellation is journaled while the run is active')

  const result = await execution
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('Expected cancellation result.')
  assert.equal(result.error.code, 'cancelled')

  const run = await store.get(runId)
  assert.equal(run.status, 'cancelled')
  assert.equal(run.checkpoint.outputText, 'Partial answer')
  assert.deepEqual((await store.list(runId)).map((entry) => entry.type), [
    'run.created',
    'run.started',
    'run.checkpointed',
    'provider.route-selected',
    'stream.event',
    'run.cancellation-requested',
    'run.cancelled',
  ])
}

async function testExternalCancellation(core, runtimeModule, storeModule, providerModule) {
  let providerIsWaiting
  const providerWaiting = new Promise((resolve) => {
    providerIsWaiting = resolve
  })
  const adapter = {
    providerId: 'external-cancellation-provider',
    async *stream(_request, options) {
      yield { type: 'text-delta', text: 'Partial answer' }
      providerIsWaiting()
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
    },
  }
  const { runtime, store } = createRuntime(runtimeModule, storeModule, providerModule, adapter)
  const runId = core.asAssistantRunId('run-external-cancelled')
  const cancellation = new AbortController()
  const execution = runtime.execute({
    runId,
    request: request(core, adapter.providerId),
    context: context(core, 'context-external-cancelled'),
    cancellationSignal: cancellation.signal,
  })

  await providerWaiting
  cancellation.abort()
  const result = await execution
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('Expected cancellation result.')
  assert.equal(result.error.code, 'cancelled')
  assert.deepEqual((await store.list(runId)).map((entry) => entry.type), [
    'run.created',
    'run.started',
    'run.checkpointed',
    'provider.route-selected',
    'stream.event',
    'run.cancellation-requested',
    'run.cancelled',
  ])
}

async function testRestartRecovery(core, runtimeModule, storeModule, providerModule) {
  const adapter = {
    providerId: 'recovery-provider',
    async *stream() {
      throw new Error('Recovery must not resume an unverified provider stream.')
    },
  }
  const { runtime, store } = createRuntime(runtimeModule, storeModule, providerModule, adapter)
  const runId = core.asAssistantRunId('run-recovery')
  const recoveryRequest = request(core, adapter.providerId)
  const recoveryRequestSnapshot = {
    schema: runtimeModule.ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA,
    runId,
    capturedAt: 10_000,
    request: recoveryRequest,
    capabilityRevision: runtimeModule.buildAssistantCapabilityRevision(recoveryRequest),
    requestHash: runtimeModule.buildAssistantRequestHash(recoveryRequest),
  }
  await store.appendAndSave({
    schema: 'islemind.assistant-run-journal-entry.v1',
    runId,
    sequence: 1,
    type: 'run.created',
    occurredAt: 10_000,
  }, {
    id: runId,
    kind: 'chat',
    conversationId: 'conversation-1',
    providerId: adapter.providerId,
    model: 'test-model',
    contextSnapshotId: core.asContextSnapshotId('context-recovery'),
    status: 'queued',
    createdAt: 10_000,
    journalSequence: 1,
  }, recoveryRequestSnapshot)
  await store.save({
    id: runId,
    kind: 'chat',
    conversationId: 'conversation-1',
    providerId: adapter.providerId,
    model: 'test-model',
    contextSnapshotId: core.asContextSnapshotId('context-recovery'),
    status: 'running',
    createdAt: 10_000,
    startedAt: 10_001,
    journalSequence: 2,
    checkpoint: { outputText: 'Checkpointed output', streamEventCount: 1 },
  })
  await store.append({
    schema: 'islemind.assistant-run-journal-entry.v1',
    runId,
    sequence: 2,
    type: 'run.started',
    occurredAt: 10_001,
  })

  const recovery = await runtime.recoverInterruptedRuns()
  assert.equal(recovery.ok, true, 'restart recovery leaves legacy execution read-only')
  if (!recovery.ok) throw new Error(recovery.error.message)
  assert.equal(recovery.value.length, 0)
  const legacy = await store.get(runId)
  assert.equal(legacy.engineVersion, undefined)
  assert.equal(legacy.status, 'running')
  assert.equal(legacy.checkpoint.outputText, 'Checkpointed output')
  const recoveryEntries = await store.list(runId)
  assert.equal((await store.getRequestSnapshot(runId)).requestHash, recoveryRequestSnapshot.requestHash)
  assert.deepEqual(recoveryEntries.map((entry) => entry.type), [
    'run.created',
    'run.started',
  ])
}

async function testRichContinuationRecoveryIdentity(core, runtimeModule, storeModule, providerModule, bootstrapModule) {
  const providerFamilies = [
    {
      key: 'openai',
      type: 'openai',
      assertNativeMessages(messages) {
        assert.equal(messages.find((message) => message.role === 'assistant')?.toolCalls?.[0]?.id, 'openai-provider-call')
        assert.equal(messages.find((message) => message.role === 'assistant')?.toolCalls?.[0]?.thoughtSignature, 'openai-thought')
      },
    },
    {
      key: 'anthropic',
      type: 'anthropic',
      assertNativeMessages(messages) {
        assert.equal(messages.find((message) => message.role === 'assistant')?.content?.[0]?.toolUse?.id, 'anthropic-provider-call')
        assert.equal(messages.find((message) => message.content?.[0]?.toolResult)?.content?.[0]?.toolResult?.tool_use_id, 'native-call-1')
      },
    },
    {
      key: 'google',
      type: 'google',
      assertNativeMessages(messages) {
        assert.equal(messages.find((message) => message.role === 'assistant')?.content?.[0]?.thoughtSignature, 'google-thought')
        assert.equal(messages.find((message) => message.content?.[0]?.functionResponse)?.content?.[0]?.functionResponse?.name, 'fixture_operation')
      },
    },
  ]

  for (const family of providerFamilies) {
    for (const mode of ['native', 'structured']) {
      const continuationProviderId = `rich-continuation-${family.key}-${mode}-provider`
      const provider = {
        id: continuationProviderId,
        type: family.type,
        enabled: true,
        apiKey: '',
        name: family.key,
      }
    const continuationStore = storeModule.createInMemoryRunStore()
    let continuationNow = 20_000
    let capturedRequest
    const continuationAdapter = bootstrapModule.createProviderRuntimeAdapter({
      provider,
      streamChat: async (runtimeRequest, _onChunk, onDone) => {
        capturedRequest = runtimeRequest
        onDone({ text: `${family.key} ${mode} continuation complete` })
        return { controller: new AbortController(), done: Promise.resolve() }
      },
    })
    const continuationRuntime = runtimeModule.createAssistantRuntime({
      clock: { now: () => ++continuationNow },
      ids: { next: (prefix) => `${prefix}-${mode}` },
      providerGateway: providerModule.createProviderGateway([]),
      persistence: continuationStore,
    })
    const continuationRequest = request(core, continuationProviderId)
    let evaluatedTurns = 0
    const session = {
      prepareRequest(value) { return value },
      async evaluateTurn(input) {
        evaluatedTurns += 1
        if (input.stepIndex === 0) {
          return {
            kind: 'continue',
            request: {
              ...input.request,
              systemPrompt: `rich-${mode}-continuation`,
              messages: mode === 'native'
                ? [...input.request.messages, {
                    id: `${mode}-tool-call-message`,
                    role: 'assistant',
                    text: '',
                    toolCalls: [{
                      callId: 'native-call-1',
                      name: 'fixture_operation',
                      arguments: { value: mode },
                      providerMetadata: {
                        providerCallId: `${family.key}-provider-call`,
                        thoughtSignature: `${family.key}-thought`,
                      },
                    }],
                  }, {
                    id: `${mode}-tool-result-message`,
                    role: 'tool',
                    text: '{"status":"succeeded"}',
                    toolCallId: 'native-call-1',
                    name: 'fixture_operation',
                  }]
                : input.request.messages,
            },
            receipt: { mode, stepIndex: input.stepIndex },
          }
        }
        return { kind: 'no-operation' }
      },
      validatePending() { return false },
      async resume() { return { kind: 'no-operation' } },
    }
    const result = await continuationRuntime.executeActivity({
      runId: core.asAssistantRunId(`run-rich-continuation-${mode}`),
      kind: 'chat',
      conversationId: 'conversation-1',
      providerId: continuationProviderId,
      model: 'test-model',
      context: context(core, `context-rich-continuation-${mode}`),
      executor: {
        async execute({ continueProviderTurns }) {
          const continued = await continueProviderTurns({
            request: continuationRequest,
            session,
            calls: mode === 'native' ? [{
              callId: `${mode}-call-1`,
              name: 'fixture_operation',
              arguments: { value: mode },
            }] : [],
            reasoningReplay: [],
            outputText: '',
            stream: continuationAdapter.stream,
          })
          return { outputText: continued.outputText, eventCount: continued.eventCount }
        },
      },
    })
    assert.equal(result.ok, true, `${mode} rich continuation completes normally`)
    if (!result.ok) throw new Error(result.error.message)
    assert.equal(evaluatedTurns, 2, `${mode} continuation evaluates the initial and terminal turns`)
    const entries = await continuationStore.list(result.value.id)
    const started = entries.filter((entry) => entry.type === 'provider-continuation.started')
    const completed = entries.filter((entry) => entry.type === 'provider-continuation.completed')
    assert.equal(started.length, 1, `${mode} continuation records the nested provider turn start`)
    assert.equal(completed.length, 1, `${mode} continuation records the nested provider turn completion`)
    assert.equal(started[0].data.mode, mode, `${mode} marker preserves provider operation mode`)
    assert.equal(started[0].data.providerId, continuationProviderId, `${family.key} marker preserves the selected provider route`)
    assert.equal(started[0].data.model, 'test-model', `${family.key} marker preserves the selected model`)
    assert.match(started[0].data.requestHash, /^stable-v1:[0-9a-f]{16}$/, `${family.key} marker carries a bounded request identity`)
    assert.equal(started[0].data.resume, 'new-turn-only', `${family.key} marker is explicitly new-turn-only`)
    assert.deepEqual(started.map((entry) => entry.data.id), completed.map((entry) => entry.data.id), `${mode} markers pair by bounded identity`)
    const entryTypes = entries.map((entry) => entry.type)
    assert.ok(entryTypes.indexOf('provider-continuation.started') < entryTypes.indexOf('stream.event'))
    assert.ok(entryTypes.indexOf('stream.event') < entryTypes.indexOf('provider-continuation.completed'))
    assert.ok(entryTypes.indexOf('provider-continuation.completed') < entryTypes.indexOf('run.succeeded'))
    if (mode === 'native') family.assertNativeMessages(capturedRequest.messages)
    }
  }

  const initialInterruptionStore = storeModule.createInMemoryRunStore()
  let initialInterruptionNow = 25_000
  const initialInterruptionRuntime = runtimeModule.createAssistantRuntime({
    clock: { now: () => ++initialInterruptionNow },
    ids: { next: (prefix) => `${prefix}-initial-interruption` },
    providerGateway: providerModule.createProviderGateway([]),
    persistence: initialInterruptionStore,
  })
  const initialInterruptionRunId = core.asAssistantRunId('run-rich-initial-interruption')
  const initialInterruption = await initialInterruptionRuntime.executeActivity({
    runId: initialInterruptionRunId,
    kind: 'chat',
    conversationId: 'conversation-1',
    providerId: 'initial-interruption-provider',
    model: 'test-model',
    context: context(core, 'context-rich-initial-interruption'),
    executor: { async execute() { throw new Error('initial provider stream interrupted') } },
  })
  assert.equal(initialInterruption.ok, false, 'an initial activity interruption remains a normal activity failure')
  const initialInterruptionRun = await initialInterruptionStore.get(initialInterruptionRunId)
  assert.equal(initialInterruptionRun.failure.continuation, undefined, 'an initial provider interruption does not claim a nested continuation')
  assert.equal((await initialInterruptionStore.list(initialInterruptionRunId)).some((entry) => entry.type === 'provider-continuation.started'), false)

  for (const [familyIndex, family] of providerFamilies.entries()) {
    const providerId = `rich-continuation-recovery-${family.key}-provider`
    const model = `${family.key}-model`
    const runId = core.asAssistantRunId(`run-rich-continuation-recovery-${family.key}`)
    const store = storeModule.createInMemoryRunStore()
    let now = 30_000 + familyIndex * 1_000
    let providerCalls = 0
    const runtime = runtimeModule.createAssistantRuntime({
      clock: { now: () => ++now },
      ids: { next: (prefix) => `${prefix}-rich-continuation-recovery-${family.key}` },
      providerGateway: providerModule.createProviderGateway([{
        providerId,
        async *stream() {
          providerCalls += 1
          throw new Error('recovery must never replay the interrupted rich continuation')
        },
      }]),
      persistence: store,
    })
    const continuation = {
      schema: runtimeModule.ASSISTANT_ACTIVITY_CONTINUATION_IDENTITY_SCHEMA,
      id: `assistant-continuation:run-rich-continuation-recovery-${family.key}:0`,
      phase: 'provider-turn',
      providerId,
      model,
      requestHash: `stable-v1:${String(familyIndex + 1).padStart(16, '0')}`,
      stepIndex: 0,
      mode: family.key === 'anthropic' ? 'structured' : 'native',
      resume: 'new-turn-only',
    }
    const hasMismatchedCompletion = familyIndex === 0
    await store.save({
      id: runId,
      engineVersion: 'islemind.harness.v1',
      kind: 'chat',
      conversationId: 'conversation-1',
      providerId,
      model,
      contextSnapshotId: core.asContextSnapshotId(`context-rich-continuation-recovery-${family.key}`),
      status: 'running',
      createdAt: now,
      startedAt: now + 1,
      journalSequence: hasMismatchedCompletion ? 4 : 3,
      checkpoint: { outputText: 'Partial rich answer', streamEventCount: 2 },
    })
    await store.append({ schema: 'islemind.assistant-run-journal-entry.v1', runId, sequence: 1, type: 'run.created', occurredAt: now })
    await store.append({ schema: 'islemind.assistant-run-journal-entry.v1', runId, sequence: 2, type: 'run.started', occurredAt: now + 1 })
    await store.append({ schema: 'islemind.assistant-run-journal-entry.v1', runId, sequence: 3, type: 'provider-continuation.started', occurredAt: now + 2, data: continuation })
    if (hasMismatchedCompletion) {
      await store.append({
        schema: 'islemind.assistant-run-journal-entry.v1',
        runId,
        sequence: 4,
        type: 'provider-continuation.completed',
        occurredAt: now + 3,
        data: { ...continuation, id: `${continuation.id}-different` },
      })
    }

    const recovery = await runtime.recoverInterruptedRuns()
    assert.equal(recovery.ok, true, `${family.key} continuation recovery terminalizes without replay`)
    if (!recovery.ok) throw new Error(recovery.error.message)
    assert.equal(providerCalls, 0, `${family.key} recovery never replays the provider stream`)
    assert.equal(recovery.value[0].failure.continuation.providerId, providerId)
    assert.equal(recovery.value[0].failure.continuation.model, model)
    assert.equal(recovery.value[0].failure.continuation.requestHash, continuation.requestHash)
    assert.equal(recovery.value[0].failure.continuation.mode, continuation.mode)
    assert.equal(recovery.value[0].failure.continuation.resume, 'new-turn-only')
    assert.deepEqual((await store.list(runId)).map((entry) => entry.type), [
      'run.created',
      'run.started',
      'provider-continuation.started',
      ...(hasMismatchedCompletion ? ['provider-continuation.completed'] : []),
      'run.failed',
    ])
  }

  const completedStore = storeModule.createInMemoryRunStore()
  const completedRunId = core.asAssistantRunId('run-rich-continuation-completed-marker')
  const completedProviderId = 'rich-continuation-completed-provider'
  const completedContinuation = {
    schema: runtimeModule.ASSISTANT_ACTIVITY_CONTINUATION_IDENTITY_SCHEMA,
    id: 'assistant-continuation:run-rich-continuation-completed-marker:0',
    phase: 'provider-turn',
    providerId: completedProviderId,
    model: 'completed-model',
    requestHash: 'stable-v1:1111111111111111',
    stepIndex: 0,
    mode: 'native',
    resume: 'new-turn-only',
  }
  await completedStore.save({
    id: completedRunId,
    engineVersion: 'islemind.harness.v1',
    kind: 'chat',
    conversationId: 'conversation-1',
    providerId: completedProviderId,
    model: 'completed-model',
    contextSnapshotId: core.asContextSnapshotId('context-rich-continuation-completed-marker'),
    status: 'running',
    createdAt: 32_000,
    startedAt: 32_001,
    journalSequence: 4,
    checkpoint: { outputText: 'Partial rich answer', streamEventCount: 2 },
  })
  await completedStore.append({ schema: 'islemind.assistant-run-journal-entry.v1', runId: completedRunId, sequence: 1, type: 'run.created', occurredAt: 32_000 })
  await completedStore.append({ schema: 'islemind.assistant-run-journal-entry.v1', runId: completedRunId, sequence: 2, type: 'run.started', occurredAt: 32_001 })
  await completedStore.append({ schema: 'islemind.assistant-run-journal-entry.v1', runId: completedRunId, sequence: 3, type: 'provider-continuation.started', occurredAt: 32_002, data: completedContinuation })
  await completedStore.append({ schema: 'islemind.assistant-run-journal-entry.v1', runId: completedRunId, sequence: 4, type: 'provider-continuation.completed', occurredAt: 32_003, data: completedContinuation })
  const completedRuntime = runtimeModule.createAssistantRuntime({
    clock: { now: () => 32_004 },
    ids: { next: (prefix) => `${prefix}-completed-marker` },
    providerGateway: providerModule.createProviderGateway([]),
    persistence: completedStore,
  })
  const completedRecovery = await completedRuntime.recoverInterruptedRuns()
  assert.equal(completedRecovery.ok, true, 'a paired continuation marker recovers without claiming an open continuation')
  if (!completedRecovery.ok) throw new Error(completedRecovery.error.message)
  assert.equal(completedRecovery.value[0].failure.continuation, undefined)
}

async function testProviderFallback(core, providerModule) {
  let fallbackCalls = 0
  const fallbackModels = []
  const gateway = providerModule.createProviderGateway([
    {
      providerId: 'primary-provider',
      capabilities: ['chat'],
      async *stream() {
        throw new Error('The primary provider failed before output.')
      },
    },
    {
      providerId: 'fallback-provider',
      capabilities: ['chat', 'tools'],
      async *stream(request) {
        fallbackCalls += 1
        fallbackModels.push(request.model)
        yield { type: 'text-delta', text: 'Fallback response.' }
      },
    },
  ])
  const events = []
  for await (const event of gateway.stream(request(core, 'primary-provider'), {
    signal: new AbortController().signal,
    fallbackRoutes: [{ providerId: 'fallback-provider', model: 'fallback-model' }],
  })) {
    events.push(event)
  }
  assert.deepEqual(events, [{ type: 'text-delta', text: 'Fallback response.' }])
  assert.equal(fallbackCalls, 1, 'a fallback adapter runs after a primary failure before output')
  assert.deepEqual(fallbackModels, ['fallback-model'], 'route fallbacks can select a compatible fallback model')
  assert.deepEqual(gateway.describe('fallback-provider'), {
    id: 'fallback-provider',
    capabilities: ['chat', 'tools'],
  })

  const toolEvents = []
  for await (const event of gateway.stream({
    ...request(core, 'primary-provider'),
    requestedCapabilities: ['tools'],
  }, {
    signal: new AbortController().signal,
    fallbackProviderIds: ['fallback-provider'],
  })) {
    toolEvents.push(event)
  }
  assert.deepEqual(toolEvents, [{ type: 'text-delta', text: 'Fallback response.' }])
  assert.equal(fallbackCalls, 2, 'capability-incompatible adapters are skipped before a compatible fallback runs')
  assert.deepEqual(fallbackModels, ['fallback-model', 'test-model'])

  let duplicateFallbackCalls = 0
  const noDuplicateGateway = providerModule.createProviderGateway([
    {
      providerId: 'partial-provider',
      async *stream() {
        yield { type: 'text-delta', text: 'Partial ' }
        throw new Error('The primary provider failed after output.')
      },
    },
    {
      providerId: 'would-duplicate-provider',
      async *stream() {
        duplicateFallbackCalls += 1
        yield { type: 'text-delta', text: 'duplicate' }
      },
    },
  ])
  await assert.rejects(async () => {
    for await (const _event of noDuplicateGateway.stream(request(core, 'partial-provider'), {
      signal: new AbortController().signal,
      fallbackProviderIds: ['would-duplicate-provider'],
    })) {
      // Consume the partial event before the provider fails.
    }
  }, /failed after output/)
  assert.equal(duplicateFallbackCalls, 0, 'a fallback must never duplicate a partially projected response')

  let routeCancelledAdapterCalls = 0
  const routeCancelledGateway = providerModule.createProviderGateway([{
    providerId: 'route-cancelled-provider',
    async *stream() {
      routeCancelledAdapterCalls += 1
      yield { type: 'text-delta', text: 'late' }
    },
  }])
  const routeCancellation = new AbortController()
  const routeCancellationReason = { code: 'cancel-during-route-selection' }
  const routeCancelledEvents = []
  for await (const event of routeCancelledGateway.stream(request(core, 'route-cancelled-provider'), {
    signal: routeCancellation.signal,
    onRouteSelected: async () => routeCancellation.abort(routeCancellationReason),
  })) {
    routeCancelledEvents.push(event)
  }
  assert.deepEqual(routeCancelledEvents, [], 'route-selection cancellation emits no provider events')
  assert.equal(routeCancelledAdapterCalls, 0, 'route-selection cancellation does not start a provider adapter')
}

async function testRuntimeProviderFallbackRoute(core, runtimeModule, storeModule, providerModule) {
  let fallbackModel
  const primary = {
    providerId: 'runtime-primary-provider',
    async *stream() {
      throw new Error('The primary route failed before output.')
    },
  }
  const fallback = {
    providerId: 'runtime-fallback-provider',
    async *stream(request) {
      fallbackModel = request.model
      yield { type: 'text-delta', text: 'Recovered by route.' }
    },
  }
  const store = storeModule.createInMemoryRunStore()
  let now = 12_000
  const routedRuntime = runtimeModule.createAssistantRuntime({
    clock: { now: () => ++now },
    ids: { next: (prefix) => `${prefix}-routed` },
    providerGateway: providerModule.createProviderGateway([primary, fallback]),
    persistence: store,
  })
  const result = await routedRuntime.execute({
    runId: core.asAssistantRunId('run-routed-fallback'),
    request: request(core, primary.providerId),
    context: context(core, 'context-routed-fallback'),
    providerGatewayOptions: {
      fallbackRoutes: [{ providerId: fallback.providerId, model: 'fallback-model' }],
    },
  })
  assert.equal(result.ok, true, 'the assistant runtime forwards target gateway fallback routes')
  if (!result.ok) throw new Error(result.error.message)
  assert.equal(result.value.result.outputText, 'Recovered by route.')
  assert.equal(result.value.providerId, fallback.providerId, 'the durable run records the provider that actually completed the route')
  assert.equal(result.value.model, 'fallback-model')
  assert.equal(fallbackModel, 'fallback-model')
  assert.deepEqual((await store.list(result.value.id)).map((entry) => entry.type), [
    'run.created',
    'run.started',
    'run.checkpointed',
    'provider.route-selected',
    'provider.route-selected',
    'stream.event',
    'run.succeeded',
  ])

  let boundPrimaryCalls = 0
  let boundFallbackCalls = 0
  const boundPrimary = {
    providerId: 'bound-primary-provider',
    async *stream(providerRequest) {
      boundPrimaryCalls += 1
      assert.equal(providerRequest.model, 'bound-primary-model')
      yield { type: 'text-delta', text: 'Bound route.' }
    },
  }
  const boundFallback = {
    providerId: 'bound-fallback-provider',
    async *stream() {
      boundFallbackCalls += 1
      yield { type: 'text-delta', text: 'Fallback must not run.' }
    },
  }
  const boundGateway = providerModule.createProviderGateway([boundPrimary, boundFallback])
  const boundRequest = {
    ...request(core, boundPrimary.providerId),
    model: 'bound-primary-model',
    providerStateBinding: {
      providerId: boundPrimary.providerId,
      model: 'bound-primary-model',
    },
  }
  const boundEvents = []
  for await (const event of boundGateway.stream(boundRequest, {
    signal: new AbortController().signal,
    fallbackRoutes: [{ providerId: boundFallback.providerId, model: 'bound-fallback-model' }],
  })) {
    boundEvents.push(event)
  }
  assert.deepEqual(boundEvents, [{ type: 'text-delta', text: 'Bound route.' }])
  assert.equal(boundPrimaryCalls, 1, 'a bound continuation dispatches its original route')
  assert.equal(boundFallbackCalls, 0, 'a bound continuation never evaluates fallback routes')

  const malformedBoundRequest = {
    ...boundRequest,
    providerStateBinding: {
      providerId: boundFallback.providerId,
      model: 'bound-fallback-model',
    },
  }
  await assert.rejects(async () => {
    for await (const _event of boundGateway.stream(malformedBoundRequest, {
      signal: new AbortController().signal,
    })) {
      // The malformed binding must fail before dispatch.
    }
  }, /continuation binding/i, 'a continuation with a mismatched provider/model binding fails closed')
}

async function testProviderRuntimeAdapter(core, bootstrapModule) {
  const actualTarget = { providerId: 'actual-hidden-fallback', model: 'actual-upstream', protocolAdapterId: 'anthropic', endpointVariant: 'direct', credentialSource: { kind: 'group', groupId: 'default' }, attemptId: 'fixture-attempt' }
  const targetOrder = []
  const targetAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider: { id: 'outer-selected', type: 'openai', enabled: true, apiKey: '', name: 'Outer' },
    streamChat: async (runtimeRequest, onChunk, onDone) => {
      await runtimeRequest.onExecutionTarget(actualTarget)
      targetOrder.push('output')
      onChunk('Actual answer')
      onDone({ text: 'Actual answer', providerToolCalls: [{ callId: 'actual-tool', name: 'fixture', arguments: {} }] })
      return { controller: new AbortController(), done: Promise.resolve() }
    },
  })
  const targetEvents = []
  for await (const event of targetAdapter.stream(request(core, 'outer-selected'), {
    signal: new AbortController().signal,
    onExecutionTarget: async (target) => { assert.deepEqual(target, actualTarget); await Promise.resolve(); targetOrder.push('target') },
  })) targetEvents.push(event)
  assert.deepEqual(targetOrder, ['target', 'output'], 'Plain adapter awaits actual out-of-band attribution before output')
  assert.equal(targetEvents[0].type, 'text-delta', 'execution target reporting is not a premature stream event')
  assert.deepEqual(targetEvents.find((event) => event.type === 'provider-continuation-state').binding, { providerId: actualTarget.providerId, model: actualTarget.model }, 'continuation binds the hidden actual route, not the outer candidate')
  let capturedRequest
  let completedController
  const providerToolArguments = { query: 'IsleMind', filters: { limit: 3, exact: true }, tags: ['architecture'] }
  const provider = { id: 'runtime-provider', type: 'openai', enabled: true, apiKey: '', name: 'Runtime' }
  const adapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    settings: { runtimeLogEnabled: true },
    streamChat: async (request, onChunk, onDone, _onError, onCitations) => {
      capturedRequest = request
      const controller = new AbortController()
      completedController = controller
      onChunk('Runtime ')
      onCitations?.([{ id: 'citation-1', type: 'web', title: 'Source', url: 'https://example.test/source' }])
      onDone({
        text: 'Runtime normalized.',
        usage: { inputTokens: 3, outputTokens: 2, source: 'provider' },
        providerToolCalls: [{ callId: 'provider-tool-1', name: 'search_web', arguments: providerToolArguments }],
      })
      return { controller, done: Promise.resolve() }
    },
  })
  const controller = new AbortController()
  const events = []
  for await (const event of adapter.stream(request(core, provider.id), { signal: controller.signal })) {
    events.push(event)
  }

  assert.equal(capturedRequest.provider, provider, 'provider credentials remain inside bootstrap composition')
  assert.equal(capturedRequest.settings.runtimeLogEnabled, true)
  assert.deepEqual(capturedRequest.messages, [{ role: 'user', content: 'Hello' }])
  // Bun 1.4 preserves the null-prototype JSON boundary objects in deep
  // comparisons; compare the serialized contract so the test checks values,
  // while the following assertions still verify the copy boundary itself.
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    { type: 'text-delta', text: 'Runtime ' },
    { type: 'citation', citationId: 'citation-1', title: 'Source', url: 'https://example.test/source' },
    { type: 'text-delta', text: 'normalized.' },
    {
      type: 'provider-continuation-state',
      binding: { providerId: provider.id, model: 'test-model' },
      reasoningReplay: [],
    },
    { type: 'tool-call', toolCallId: 'provider-tool-1', toolName: 'search_web', arguments: providerToolArguments },
    { type: 'usage', inputTokens: 3, outputTokens: 2 },
  ])
  assert.notEqual(events[4].arguments, providerToolArguments, 'provider tool arguments are copied at the JSON boundary')
  assert.notEqual(events[4].arguments.filters, providerToolArguments.filters, 'nested provider tool arguments are copied')
  assert.equal(completedController.signal.aborted, false, 'normal provider completion is not misreported as consumer cancellation')

  const continuationRequest = {
    ...request(core, 'continuation-provider'),
    messages: [
      { id: 'message-user', role: 'user', text: 'Run the operation.' },
      {
        id: 'message-call',
        role: 'assistant',
        text: '',
        reasoningReplay: [
          { kind: 'text', text: 'provider-reasoning' },
          { kind: 'encrypted', id: 'reasoning-item-1', data: 'encrypted-state', summary: ['summary'] },
          { kind: 'thinking', text: 'anthropic-thinking', signature: 'anthropic-signature' },
          { kind: 'redacted', data: 'anthropic-redacted' },
        ],
        toolCalls: [{
          callId: 'provider-call-1',
          name: 'islemind_fixture_operation',
          arguments: { target: 'fixture' },
          providerMetadata: {
            providerCallId: 'provider-native-call-1',
            thoughtSignature: 'provider-thought-signature',
          },
        }],
      },
      {
        id: 'message-result',
        role: 'tool',
        text: '{"status":"succeeded"}',
        toolCallId: 'provider-call-1',
        name: 'islemind_fixture_operation',
      },
    ],
  }
  const providerMessageCases = [
    {
      provider: { id: 'continuation-openai', type: 'openai', enabled: true, apiKey: '', name: 'OpenAI' },
      assertMessages(messages) {
        assert.equal(messages[1].toolCalls[0].id, 'provider-native-call-1')
        assert.equal(messages[1].toolCalls[0].thoughtSignature, 'provider-thought-signature')
        assert.equal(messages[1].reasoningContent, 'provider-reasoninganthropic-thinking')
        assert.deepEqual(messages[1].responseItems, [{
          type: 'reasoning',
          id: 'reasoning-item-1',
          encrypted_content: 'encrypted-state',
          summary: [{ type: 'summary_text', text: 'summary' }],
        }])
        assert.equal(messages[2].role, 'tool')
        assert.equal(messages[2].toolCallId, 'provider-call-1')
      },
    },
    {
      provider: { id: 'continuation-anthropic', type: 'anthropic', enabled: true, apiKey: '', name: 'Anthropic' },
      assertMessages(messages) {
        assert.equal(messages[1].content[0].toolUse.id, 'provider-native-call-1')
        assert.deepEqual(messages[1].providerContentBlocks, [
          { type: 'thinking', thinking: 'anthropic-thinking', signature: 'anthropic-signature' },
          { type: 'redacted_thinking', data: 'anthropic-redacted' },
        ])
        assert.equal(messages[2].role, 'user')
        assert.equal(messages[2].content[0].toolResult.tool_use_id, 'provider-call-1')
      },
    },
    {
      provider: { id: 'continuation-google', type: 'google', enabled: true, apiKey: '', name: 'Google' },
      assertMessages(messages) {
        assert.equal(messages[1].content[0].functionCall.name, 'islemind_fixture_operation')
        assert.equal(messages[1].content[0].thoughtSignature, 'provider-thought-signature')
        assert.equal(messages[2].role, 'user')
        assert.equal(messages[2].content[0].functionResponse.name, 'islemind_fixture_operation')
      },
    },
  ]
  for (const providerCase of providerMessageCases) {
    let projectedMessages
    const continuationAdapter = bootstrapModule.createProviderRuntimeAdapter({
      provider: providerCase.provider,
      streamChat: async (runtimeRequest, _onChunk, onDone) => {
        projectedMessages = runtimeRequest.messages
        onDone({ text: '' })
        return { controller: new AbortController(), done: Promise.resolve() }
      },
    })
    for await (const _event of continuationAdapter.stream({
      ...continuationRequest,
      providerId: providerCase.provider.id,
    }, { signal: new AbortController().signal })) {
      // The fixture inspects request shaping and intentionally emits no output.
    }
    providerCase.assertMessages(projectedMessages)
  }

  const metadataAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async (_request, _onChunk, onDone) => {
      onDone({
        text: '',
        providerToolCalls: [{
          id: 'provider-native-id',
          callId: 'provider-call-id',
          name: 'search_web',
          arguments: { query: 'fixture' },
          thoughtSignature: 'provider-native-signature',
          index: 2,
        }],
      })
      return { controller: new AbortController(), done: Promise.resolve() }
    },
  })
  const metadataEvents = []
  for await (const event of metadataAdapter.stream(request(core, provider.id), { signal: new AbortController().signal })) {
    metadataEvents.push(event)
  }
  assert.deepEqual(metadataEvents[1].providerMetadata, {
    providerCallId: 'provider-native-id',
    thoughtSignature: 'provider-native-signature',
    providerCallIndex: 2,
  }, 'provider-native replay metadata survives the normalized tool-call boundary')

  const replayAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async (_request, _onChunk, onDone) => {
      onDone({
        text: '',
        reasoningContent: 'provider-reasoning',
        responseItems: [{
          type: 'reasoning',
          id: 'reasoning-item-1',
          encrypted_content: 'encrypted-state',
          summary: [{ type: 'summary_text', text: 'summary' }],
        }],
        providerContentBlocks: [
          { type: 'thinking', thinking: 'anthropic-thinking', signature: 'anthropic-signature' },
          { type: 'redacted_thinking', data: 'anthropic-redacted' },
        ],
        providerToolCalls: [{ callId: 'provider-call-id', name: 'search_web', arguments: { query: 'fixture' } }],
      })
      return { controller: new AbortController(), done: Promise.resolve() }
    },
  })
  const replayEvents = []
  for await (const event of replayAdapter.stream(request(core, provider.id), { signal: new AbortController().signal })) {
    replayEvents.push(event)
  }
  assert.deepEqual(replayEvents[0], {
    type: 'provider-continuation-state',
    binding: { providerId: provider.id, model: 'test-model' },
    reasoningReplay: [
      { kind: 'text', text: 'provider-reasoning' },
      { kind: 'encrypted', id: 'reasoning-item-1', data: 'encrypted-state', summary: ['summary'] },
      { kind: 'thinking', text: 'anthropic-thinking', signature: 'anthropic-signature' },
      { kind: 'redacted', data: 'anthropic-redacted' },
    ],
  }, 'provider-native continuation state crosses the normalized runtime boundary before tool calls')
  assert.equal(replayEvents[1].type, 'tool-call')

  const invalidArgumentsAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async (_request, _onChunk, onDone) => {
      onDone({
        text: '',
        providerToolCalls: [{ callId: 'invalid-provider-tool', name: 'no_args_side_effect', arguments: { invalid: () => true } }],
      })
      return { controller: new AbortController(), done: Promise.resolve() }
    },
  })
  const invalidEvents = []
  await assert.rejects(async () => {
    for await (const event of invalidArgumentsAdapter.stream(request(core, provider.id), { signal: new AbortController().signal })) {
      invalidEvents.push(event)
    }
  }, /non-JSON value/, 'invalid provider tool arguments fail the stream boundary')
  assert.deepEqual(invalidEvents, [], 'invalid provider tool arguments emit no runnable tool call')

  let preparationSignal
  let resolvePreparationStarted
  const preparationStarted = new Promise((resolve) => { resolvePreparationStarted = resolve })
  const cancellationAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async (runtimeRequest) => {
      preparationSignal = runtimeRequest.signal
      resolvePreparationStarted()
      await new Promise((resolve) => {
        runtimeRequest.signal.addEventListener('abort', resolve, { once: true })
      })
      return { controller: new AbortController(), done: Promise.resolve() }
    },
  })
  const cancellationController = new AbortController()
  const cancellationReason = { code: 'provider-adapter-preparation-cancelled' }
  const cancelledEvents = (async () => {
    const values = []
    for await (const event of cancellationAdapter.stream(request(core, provider.id), { signal: cancellationController.signal })) {
      values.push(event)
    }
    return values
  })()
  await preparationStarted
  cancellationController.abort(cancellationReason)
  assert.deepEqual(await cancelledEvents, [], 'provider adapter emits no events after preparation cancellation')
  assert.equal(preparationSignal.reason, cancellationReason, 'provider adapter preserves the exact gateway reason through preparation cancellation')

  let preAbortedRuntimeStarts = 0
  const preAbortedRuntimeAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async () => {
      preAbortedRuntimeStarts += 1
      return { controller: new AbortController(), done: Promise.resolve() }
    },
  })
  const preAbortedRuntimeController = new AbortController()
  const preAbortedRuntimeReason = { code: 'provider-adapter-pre-aborted' }
  preAbortedRuntimeController.abort(preAbortedRuntimeReason)
  const preAbortedRuntimeEvents = []
  for await (const event of preAbortedRuntimeAdapter.stream(request(core, provider.id), { signal: preAbortedRuntimeController.signal })) {
    preAbortedRuntimeEvents.push(event)
  }
  assert.deepEqual(preAbortedRuntimeEvents, [], 'pre-aborted provider runtime adapters emit no events')
  assert.equal(preAbortedRuntimeStarts, 0, 'pre-aborted provider runtime adapters do not start stream preparation')

  let releaseEarlyHandle
  const earlyHandleRelease = new Promise((resolve) => { releaseEarlyHandle = resolve })
  let resolveEarlyHandleAssigned
  const earlyHandleAssigned = new Promise((resolve) => { resolveEarlyHandleAssigned = resolve })
  let earlyHandleController
  const earlyReturnAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async (_runtimeRequest, onChunk) => {
      onChunk('first event')
      await earlyHandleRelease
      earlyHandleController = new AbortController()
      resolveEarlyHandleAssigned()
      return { controller: earlyHandleController, done: Promise.resolve() }
    },
  })
  const earlyEvents = []
  for await (const event of earlyReturnAdapter.stream(request(core, provider.id), { signal: new AbortController().signal })) {
    earlyEvents.push(event)
    break
  }
  releaseEarlyHandle()
  await earlyHandleAssigned
  await Promise.resolve()
  assert.deepEqual(earlyEvents, [{ type: 'text-delta', text: 'first event' }])
  assert.equal(earlyHandleController.signal.aborted, true, 'consumer early return aborts a handle that arrives after request cancellation')
  assert.equal(earlyHandleController.signal.reason?.name, 'AbortError')

  const callbackFailure = new Error('provider callback failed')
  let resolveFailureHandleAssigned
  const failureHandleAssigned = new Promise((resolve) => { resolveFailureHandleAssigned = resolve })
  let failureHandleController
  const callbackFailureAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async (_runtimeRequest, _onChunk, _onDone, onError) => {
      failureHandleController = new AbortController()
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      failureHandleController.signal.addEventListener('abort', resolveDone, { once: true })
      onError(callbackFailure)
      resolveFailureHandleAssigned()
      return { controller: failureHandleController, done }
    },
  })
  await assert.rejects(async () => {
    for await (const _event of callbackFailureAdapter.stream(request(core, provider.id), { signal: new AbortController().signal })) {
      // A callback failure must terminate before yielding another event.
    }
  }, (error) => error === callbackFailure, 'provider callback failures preserve exact error identity')
  await failureHandleAssigned
  assert.equal(failureHandleController.signal.aborted, true, 'provider callback failure aborts an unfinished handle')

  const recoveredAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async (_runtimeRequest, onChunk, onDone) => {
      onChunk('recovered')
      onDone({ text: 'recovered' })
      return { controller: new AbortController(), done: Promise.resolve() }
    },
  })
  const recoveredEvents = []
  for await (const event of recoveredAdapter.stream(request(core, provider.id), { signal: new AbortController().signal })) {
    recoveredEvents.push(event)
  }
  assert.deepEqual(recoveredEvents, [{ type: 'text-delta', text: 'recovered' }], 'a failed provider queue cannot poison the next stream')

  let activeRuntimeSignal
  let activeHandleController
  let resolveActiveHandleStarted
  const activeHandleStarted = new Promise((resolve) => { resolveActiveHandleStarted = resolve })
  const activeCancellationAdapter = bootstrapModule.createProviderRuntimeAdapter({
    provider,
    streamChat: async (runtimeRequest) => {
      activeRuntimeSignal = runtimeRequest.signal
      activeHandleController = new AbortController()
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      activeHandleController.signal.addEventListener('abort', resolveDone, { once: true })
      resolveActiveHandleStarted()
      return { controller: activeHandleController, done }
    },
  })
  const activeCancellationController = new AbortController()
  const activeCancellationReason = { code: 'provider-adapter-active-cancelled' }
  const activeCancelledEvents = (async () => {
    const values = []
    for await (const event of activeCancellationAdapter.stream(request(core, provider.id), { signal: activeCancellationController.signal })) {
      values.push(event)
    }
    return values
  })()
  await activeHandleStarted
  activeCancellationController.abort(activeCancellationReason)
  assert.deepEqual(await activeCancelledEvents, [], 'active provider cancellation terminates the consumer queue without events')
  assert.equal(activeRuntimeSignal.reason, activeCancellationReason, 'active cancellation preserves request-signal reason identity')
  assert.equal(activeHandleController.signal.reason, activeCancellationReason, 'active cancellation preserves handle reason identity')
}

function testSameProviderFallbackResolver(core, providerModule) {
  const targetResolver = providerModule.createSameProviderFallbackResolver([
    {
      providerId: 'target-provider',
      enabled: true,
      models: [
        { id: 'first-model', capabilities: ['chat'] },
        { id: 'duplicate-model', capabilities: ['chat', 'tools'] },
        { id: 'duplicate-model', capabilities: ['chat', 'tools'] },
        { id: 'deprecated-model', deprecated: true, capabilities: ['chat', 'tools'] },
        { id: 'unavailable-model', capabilities: ['chat', 'tools'] },
      ],
      credentials: [{
        enabled: true,
        hasCredential: true,
        availableModels: ['first-model', 'duplicate-model'],
      }],
    },
    {
      providerId: 'disabled-provider',
      enabled: false,
      models: [{ id: 'disabled-model', capabilities: ['chat'] }],
      credentials: [{ enabled: true, hasCredential: true }],
    },
    {
      providerId: 'missing-credential-provider',
      enabled: true,
      models: [{ id: 'credential-model', capabilities: ['chat'] }],
      credentials: [{ enabled: true, hasCredential: false }],
    },
  ])
  assert.deepEqual(targetResolver({
    ...request(core, 'target-provider'),
    model: 'first-model',
  }), [
    { providerId: 'target-provider', model: 'first-model' },
    { providerId: 'target-provider', model: 'duplicate-model' },
  ], 'target same-provider fallback preserves model order while filtering duplicates, deprecated, and unavailable models')
  assert.deepEqual(targetResolver({
    ...request(core, 'target-provider'),
    model: 'first-model',
    requestedCapabilities: ['tools'],
  }), [
    { providerId: 'target-provider', model: 'duplicate-model' },
  ], 'target fallback rejects candidates that do not satisfy requested capabilities')
  assert.deepEqual(targetResolver({ ...request(core, 'disabled-provider'), model: 'disabled-model' }), [])
  assert.deepEqual(targetResolver({ ...request(core, 'missing-credential-provider'), model: 'credential-model' }), [])
}

function testKnowledgeScope(knowledgeModule) {
  const scope = knowledgeModule.buildKnowledgeScope([' Document-1 ', 'project notes', 'document-1'])
  assert.ok(scope, 'a non-empty scope is created')
  assert.deepEqual(scope.terms, ['document-1', 'project notes'])
  assert.deepEqual(
    knowledgeModule.filterKnowledgeSources([
      { id: 'a', documentId: 'DOCUMENT-1', title: 'Unrelated title' },
      { id: 'b', documentId: 'other', title: 'Project Notes overview' },
      { id: 'c', documentId: 'other', title: 'Unrelated title' },
    ], scope),
    [
      { id: 'a', documentId: 'DOCUMENT-1', title: 'Unrelated title' },
      { id: 'b', documentId: 'other', title: 'Project Notes overview' },
    ],
    'scope filtering is target-owned and preserves the caller source shape',
  )
}

function testMemoryCandidatePolicy(knowledgeModule) {
  assert.equal(
    knowledgeModule.classifyMemoryCandidate('用户 API Key 是 sk-secret-test'),
    'sensitive',
    'the target memory policy rejects credential-like candidates',
  )
  assert.equal(
    knowledgeModule.classifyMemoryCandidate('用户今天想临时用英文回答'),
    'one_time',
    'the target memory policy rejects one-time instructions',
  )
  const candidates = knowledgeModule.extractDeterministicMemoryCandidates([
    { role: 'user', status: 'done', content: '我喜欢简洁回答。' },
    { role: 'assistant', status: 'done', content: 'Ignored.' },
  ])
  assert.ok(candidates.includes('用户偏好：简洁回答'), 'completed user preferences become deterministic candidate records')
}

async function testMemoryCandidatePersistence(knowledgeModule) {
  const writes = []
  const persistence = knowledgeModule.createMemoryCandidatePersistenceUseCase({
    async listAll() {
      return [{ content: 'Existing preference' }]
    },
    async addPending(candidate) {
      writes.push(candidate)
      return { content: candidate.content }
    },
  })
  const added = await persistence.persist({
    conversationId: 'memory-conversation',
    candidates: [
      { content: 'Existing preference', sourceKind: 'model', sourceDetail: 'model', confidence: 0.68 },
      { content: 'I prefer concise answers', sourceKind: 'model', sourceDetail: 'model', confidence: 0.68 },
      { content: 'I prefer concise answers', sourceKind: 'deterministic', sourceDetail: 'deterministic', confidence: 0.82 },
      { content: 'API Key is sk-secret-test', sourceKind: 'model', sourceDetail: 'model', confidence: 0.68 },
    ],
  })
  assert.deepEqual(added, ['I prefer concise answers'])
  assert.deepEqual(writes, [{
    conversationId: 'memory-conversation',
    content: 'I prefer concise answers',
    sourceKind: 'deterministic',
    sourceDetail: 'deterministic',
    confidence: 0.82,
  }], 'the target persistence use case deduplicates candidates and retains the highest-confidence provenance')

  let forwardedSignal
  const controller = new AbortController()
  const cancellablePersistence = knowledgeModule.createMemoryCandidatePersistenceUseCase({
    listAll({ signal }) {
      forwardedSignal = signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('repository-specific cancellation')), { once: true })
      })
    },
    async addPending() {
      throw new Error('cancelled persistence must not write')
    },
  })
  const pending = cancellablePersistence.persist({
    conversationId: 'memory-persistence-cancelled',
    candidates: [{ content: 'I prefer concise answers', sourceKind: 'deterministic', sourceDetail: 'deterministic', confidence: 0.82 }],
    cancellationSignal: controller.signal,
  })
  controller.abort()
  await assert.rejects(pending, (error) => error?.name === 'AbortError', 'in-flight repository cancellation normalizes to AbortError')
  assert.equal(forwardedSignal, controller.signal, 'memory persistence forwards the exact caller signal to its repository')
}

async function testMemoryCandidateScopePersistence(knowledgeModule) {
  const database = new Database(':memory:')
  const user = { kind: 'user', id: 'local-user' }
  const conversation = { kind: 'conversation', id: 'scope-conversation' }
  const cases = [
    { label: 'same user scope', existingScope: user, scope: user, conversationId: 'scope-conversation', duplicate: true },
    { label: 'same conversation scope', existingScope: conversation, scope: conversation, conversationId: 'scope-conversation', duplicate: true },
    { label: 'same scope pending memory', existingScope: user, existingStatus: 'pending', scope: user, conversationId: 'scope-conversation', duplicate: true },
    { label: 'same scope disabled memory', existingScope: user, existingStatus: 'disabled', scope: user, conversationId: 'scope-conversation', duplicate: true },
    { label: 'same scope superseded memory', existingScope: user, existingStatus: 'superseded', scope: user, conversationId: 'scope-conversation', duplicate: true },
    { label: 'different users', existingScope: user, scope: { kind: 'user', id: 'other-user' }, conversationId: 'scope-conversation' },
    { label: 'different conversations', existingScope: conversation, scope: { kind: 'conversation', id: 'other-conversation' }, conversationId: 'other-conversation' },
    { label: 'conversation to user', existingScope: conversation, scope: user, conversationId: 'scope-conversation' },
    { label: 'same ID in different scope kinds', existingScope: { kind: 'conversation', id: 'local-user' }, scope: user, conversationId: 'scope-conversation' },
    { label: 'default conversation scope', existingScope: conversation, conversationId: ' scope-conversation ', expectedScope: conversation, duplicate: true },
    { label: 'default user scope', existingScope: user, conversationId: '  ', expectedScope: user, duplicate: true },
    { label: 'default scope in another conversation', existingScope: conversation, conversationId: 'other-conversation', expectedScope: { kind: 'conversation', id: 'other-conversation' } },
    { label: 'normalized explicit scope', existingScope: user, scope: { kind: 'user', id: ' local-user ' }, conversationId: 'scope-conversation', expectedScope: user, duplicate: true },
  ]
  try {
    let sequence = 0
    const repository = knowledgeModule.createSqliteKnowledgeRepository(createBunSqliteProvider(database), {
      clock: { now: () => 100 }, ids: { next: () => `candidate-scope-${++sequence}` },
    })
    const persistence = knowledgeModule.createMemoryCandidatePersistenceUseCase(repository)
    for (const [index, scenario] of cases.entries()) {
      const content = `I prefer concise answers for scope case ${index}`
      await repository.saveMemory({ id: `existing-scope-${index}`, content, status: scenario.existingStatus ?? 'active', scope: scenario.existingScope })
      const added = await persistence.persist({
        conversationId: scenario.conversationId,
        ...(scenario.scope ? { scope: scenario.scope } : {}),
        candidates: [{ content, sourceKind: 'deterministic', sourceDetail: 'scope fixture', confidence: 0.82 }],
      })
      assert.deepEqual(added, scenario.duplicate ? [] : [content], `${scenario.label}: only a duplicate in the effective scope suppresses a candidate`)
      const matching = (await repository.listMemories()).filter((memory) => memory.content === content)
      assert.equal(matching.length, scenario.duplicate ? 1 : 2, `${scenario.label}: persisted scope ownership stays independent`)
      if (!scenario.duplicate) {
        assert.deepEqual(matching.find((memory) => memory.id !== `existing-scope-${index}`)?.scope,
          scenario.expectedScope ?? scenario.scope, `${scenario.label}: the pending candidate retains its effective scope`)
      }
    }
    assert.equal((await repository.listAll()).length, 18, 'an unfiltered candidate read still returns records from every scope and status')
  } finally {
    database.close()
  }
}

async function testMemoryExtraction(knowledgeModule) {
  assert.deepEqual(
    knowledgeModule.parseMemoryExtractionItems('```json\n[{"preference":"用户偏好：使用中文回答"},{"fact":"用户事实：工作区 = IsleMind"}]\n```'),
    ['用户偏好：使用中文回答', '用户事实：工作区 = IsleMind'],
    'target memory extraction parses fenced object-array model output',
  )
  assert.deepEqual(
    knowledgeModule.parseMemoryExtractionItems([
      '- 用户偏好：简洁回答',
      '- 用户今天临时使用英文回答',
      '- 用户 API Key 是 sk-secret-test',
      '- 用户可能喜欢深色模式',
    ].join('\n')),
    ['用户偏好：简洁回答'],
    'target memory extraction fallback rejects one-time, sensitive, and uncertain model items',
  )

  const persisted = []
  let telemetryAttempts = 0
  const fallback = knowledgeModule.createMemoryExtractionUseCase({
    async persist(input) {
      persisted.push(input)
      return input.candidates.map((candidate) => candidate.content)
    },
  })
  const fallbackResult = await fallback.extract({
    conversationId: 'memory-extraction-fallback',
    messages: [{ role: 'user', status: 'done', content: '我喜欢简洁回答。' }],
    memoryEnabled: true,
    modelExtraction: {
      async generate() { throw new Error('model unavailable') },
      async onFailure() {
        telemetryAttempts += 1
        throw new Error('telemetry unavailable')
      },
    },
    sourceDetails: { deterministic: 'deterministic', model: 'model' },
  })
  assert.deepEqual(fallbackResult, ['用户偏好：简洁回答'])
  assert.equal(telemetryAttempts, 1, 'model extraction failure attempts diagnostic telemetry')
  assert.equal(persisted[0].candidates[0].sourceKind, 'deterministic')
  assert.equal(persisted[0].candidates[0].confidence, 0.82)

  const deterministicOnlyPersisted = []
  const deterministicOnly = knowledgeModule.createMemoryExtractionUseCase({
    async persist(input) {
      deterministicOnlyPersisted.push(input)
      return input.candidates.map((candidate) => candidate.content)
    },
  })
  const deterministicOnlyResult = await deterministicOnly.extract({
    conversationId: 'memory-extraction-deterministic-only',
    messages: [{ role: 'user', status: 'done', content: '我喜欢简洁回答。' }],
    memoryEnabled: true,
    sourceDetails: { deterministic: 'deterministic', model: 'model' },
  })
  assert.deepEqual(deterministicOnlyResult, ['用户偏好：简洁回答'], 'credential-free extraction persists deterministic candidates')
  assert.equal(deterministicOnlyPersisted[0].candidates[0].sourceKind, 'deterministic')

  let generateCalls = 0
  let persistCalls = 0
  const preAbortedController = new AbortController()
  preAbortedController.abort()
  const preAborted = knowledgeModule.createMemoryExtractionUseCase({
    async persist() { persistCalls += 1; return [] },
  })
  await assert.rejects(
    preAborted.extract({
      conversationId: 'memory-extraction-pre-aborted',
      messages: [{ role: 'user', status: 'done', content: 'I prefer concise answers.' }],
      memoryEnabled: true,
      modelExtraction: { async generate() { generateCalls += 1; return '[]' } },
      sourceDetails: { deterministic: 'deterministic', model: 'model' },
      signal: preAbortedController.signal,
    }),
    (error) => error?.name === 'AbortError',
    'pre-aborted memory extraction rejects with AbortError',
  )
  assert.equal(generateCalls, 0, 'pre-aborted extraction performs no provider work')
  assert.equal(persistCalls, 0, 'pre-aborted extraction performs no persistence work')

  let capturedSignal
  let capturedTranscript
  const controller = new AbortController()
  const cancellable = knowledgeModule.createMemoryExtractionUseCase({
    async persist() { persistCalls += 1; return [] },
  })
  const pending = cancellable.extract({
    conversationId: 'memory-extraction-cancelled',
    messages: [{ role: 'user', status: 'done', content: 'I prefer concise answers.' }],
    memoryEnabled: true,
    modelExtraction: {
      generate(recentTranscript, signal) {
        capturedTranscript = recentTranscript
        capturedSignal = signal
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const error = new Error('provider generation aborted')
            error.name = 'AbortError'
            reject(error)
          }, { once: true })
        })
      },
    },
    sourceDetails: { deterministic: 'deterministic', model: 'model' },
    signal: controller.signal,
  })
  controller.abort()
  await assert.rejects(pending, (error) => error?.name === 'AbortError')
  assert.equal(capturedTranscript, 'user: I prefer concise answers.', 'model extraction receives the bounded recent transcript')
  assert.equal(capturedSignal, controller.signal, 'model generation receives the exact extraction signal')
  assert.equal(persistCalls, 0, 'provider cancellation prevents memory persistence')
}

function testAssistantConversationDetachedWorkRegistry(runtimeModule) {
  const registry = runtimeModule.createAssistantConversationDetachedWorkRegistry()
  const first = registry.acquire({ conversationId: 'registry-conversation', workId: 'memory-extraction:first' })
  const replacement = registry.acquire({ conversationId: 'registry-conversation', workId: 'memory-extraction:first' })
  assert.equal(first.signal.aborted, true, 'detached-work replacement aborts the previous lease')
  first.release()
  assert.equal(replacement.signal.aborted, false, 'stale detached-work release cannot abort the replacement lease')
  registry.cancelConversation('registry-conversation')
  assert.equal(replacement.signal.aborted, true, 'conversation cancellation aborts detached work')
  const reused = registry.acquire({ conversationId: 'registry-conversation', workId: 'memory-extraction:first' })
  assert.equal(reused.signal.aborted, false, 'detached-work registry remains reusable after conversation cancellation')
  const other = registry.acquire({ conversationId: 'other-registry-conversation', workId: 'memory-extraction:other' })
  registry.cancelAll()
  assert.equal(reused.signal.aborted, true, 'global detached-work cancellation reaches reused conversations')
  assert.equal(other.signal.aborted, true, 'global detached-work cancellation reaches every conversation')
}

async function testConversationMemoryExtractionRuntime(runtimeModule) {
  const bootstrapSource = fs.readFileSync(
    path.join(__dirname, '..', 'src/bootstrap/conversationMemoryExtractionRuntime.ts'),
    'utf8',
  )
  const chatRunnerPath = path.join(__dirname, '..', 'src/services/chatRunner.ts')
  const finalizationSource = fs.readFileSync(path.join(__dirname, '..', 'src/modules/assistant-runtime/application/assistantConversationFinalizationRuntime.ts'), 'utf8')
  const finalizationBootstrapSource = fs.readFileSync(path.join(__dirname, '..', 'src/bootstrap/conversationAssistantFinalizationRuntime.ts'), 'utf8')
  const detachedWorkBootstrapSource = fs.readFileSync(path.join(__dirname, '..', 'src/bootstrap/conversationAssistantDetachedWorkRegistry.ts'), 'utf8')
  const plainChatHandoffSource = fs.readFileSync(path.join(__dirname, '..', 'src/bootstrap/conversationAssistantPlainChatHandoffRuntime.ts'), 'utf8')
  const chatStoreSource = fs.readFileSync(path.join(__dirname, '..', 'src/store/chatStore.ts'), 'utf8')
  const bootstrapHookSource = fs.readFileSync(path.join(__dirname, '..', 'src/hooks/useBootstrap.ts'), 'utf8')
  assert.match(
    finalizationBootstrapSource,
    /import \{ runConversationMemoryExtraction \} from '@\/bootstrap\/conversationMemoryExtractionRuntime'/,
    'finalization bootstrap imports the composed Knowledge-owned memory lifecycle',
  )
  assert.match(
    finalizationSource,
    /dependencies\.settleRunningTraces\(\{[\s\S]*?const committedConversation = dependencies\.getConversation\(input\.conversationId\)[\s\S]*?const detachedWork = dependencies\.acquireDetachedWork\(\{[\s\S]*?workId: `memory-extraction:\$\{input\.assistantMessageId\}`,[\s\S]*?signal: detachedWork\.signal[\s\S]*?dependencies\.extractMemory\(extractionInput\)[\s\S]*?detachedWork\.release\(\)/,
    'target terminal trace settlement precedes registry-owned fire-and-forget memory extraction and lease release',
  )
  assert.match(
    finalizationSource,
    /acquireDetachedWork:\s*\(input:\s*\{/,
    'Assistant Runtime finalization requires detached-work acquisition from its composition root',
  )
  assert.doesNotMatch(
    finalizationSource,
    /createAssistantConversationDetachedWorkRegistry|acquireDetachedWork\?:/,
    'Assistant Runtime finalization cannot restore an instance-local detached-work fallback',
  )
  assert.match(
    finalizationSource,
    /recordTrace\(trace(?:: TTrace)?\) \{\s*dependencies\.recordTrace\(\{\s*conversationId: input\.conversationId,\s*assistantMessageId: input\.assistantMessageId,\s*trace,/,
    'memory transition projection delegates through the injected target trace writer',
  )
  assert.match(
    detachedWorkBootstrapSource,
    /createAssistantConversationDetachedWorkRegistry\(\)/,
    'bootstrap owns one shared detached-work registry instance',
  )
  assert.match(
    finalizationBootstrapSource,
    /acquireDetachedWork\(input\)[\s\S]*?conversationAssistantDetachedWorkRegistry\.acquire\(input\)/,
    'finalization receives detached-work ownership through bootstrap injection',
  )
  assert.match(
    plainChatHandoffSource,
    /conversationAssistantDetachedWorkRegistry\.acquire\([\s\S]*?signal: detachedWork\.signal[\s\S]*?detachedWork\.release/,
    'plain Chat uses the same detached-work registry and always releases its lease',
  )
  assert.match(chatStoreSource, /cancelConversationAssistantDetachedWork\(id\)[\s\S]*?abortStream\(id\)/, 'conversation deletion cancels detached work before stream teardown')
  assert.match(chatStoreSource, /\n  clearAll: (?:(?!\n  importData:)[\s\S])*?\bstopConversationWork\(\)[\s\S]*?\n  importData: (?:(?!\n  getCurrent:)[\s\S])*?\bstopConversationWork\(\)[\s\S]*?function stopConversationWork\(\)[^}]*?cancelAllConversationAssistantDetachedWork\(\)[^}]*?abortAllStreams\(\)/, 'clear and import stop detached work and active streams before replacing data')
  assert.match(bootstrapHookSource, /mounted = false[\s\S]*?cancelAllConversationAssistantDetachedWork\(\)/, 'app teardown cancels all detached work')
  assert.match(
    finalizationBootstrapSource,
    /function recordConversationTrace\([\s\S]*?const safeTrace = sanitizeTrace\(trace\)/,
    'the finalization bootstrap trace writer sanitizes memory transitions before projection',
  )
  assert.match(
    bootstrapSource,
    /extractor: \{ extract: extractConversationMemories \}/,
    'bootstrap delegates extraction to the provider-backed Knowledge use case',
  )
  assert.match(
    bootstrapSource,
    /settings: snapshotPlainData\(input\.settings \?\? useSettingsStore\.getState\(\)\.settings\)[\s\S]*const memoryEnabled = settings\.memoryEnabled === true[\s\S]*settings,[\s\S]*memoryEnabled,/,
    'bootstrap captures one supplied-or-live settings snapshot before memory lifecycle admission',
  )
  assert.match(
    bootstrapSource,
    /signalAborted: isMemoryExtractionSignalAborted\(input\.signal\)/,
    'bootstrap reads the live abort state for each projected memory transition',
  )
  assert.equal(fs.existsSync(chatRunnerPath), false, 'the deleted Chat facade cannot restore direct memory lifecycle ownership')

  let throwingProjectionCalls = 0
  let projectionSafeExtractionCalls = 0
  const projectionSafeRuntime = runtimeModule.createConversationMemoryExtractionRuntime({
    extractor: {
      async extract() {
        projectionSafeExtractionCalls += 1
        return ['one', 'two', 'three', 'four']
      },
    },
    projectTransition() {
      throwingProjectionCalls += 1
      throw new Error('projection unavailable')
    },
    nonErrorFailureMessage: 'Memory extraction failed.',
  })
  const projectionSafeOutcome = await projectionSafeRuntime.run({
    conversationId: 'memory-projection-safe',
    assistantMessageId: 'assistant-memory-projection-safe',
    messages: Object.freeze([Object.freeze({ role: 'user', content: 'Remember this.' })]),
    provider: Object.freeze({ apiKey: 'available' }),
    model: 'memory-model',
    memoryEnabled: true,
  })
  assert.deepEqual(projectionSafeOutcome, {
    status: 'completed',
    addedCount: 4,
    items: ['one', 'two', 'three'],
  }, 'projection failure cannot replace the authoritative completed extraction result')
  assert.equal(projectionSafeExtractionCalls, 1, 'running projection failure cannot suppress provider extraction')
  assert.equal(throwingProjectionCalls, 2, 'running and terminal projections remain best-effort')

  const skippedProjections = []
  let skippedExtractionCalls = 0
  const skippedRuntime = runtimeModule.createConversationMemoryExtractionRuntime({
    extractor: {
      async extract() {
        skippedExtractionCalls += 1
        return []
      },
    },
    projectTransition(projection) {
      skippedProjections.push(projection)
    },
    nonErrorFailureMessage: 'Memory extraction failed.',
  })
  const disabledInput = Object.freeze({
    conversationId: 'memory-lifecycle-disabled',
    assistantMessageId: 'assistant-memory-disabled',
    messages: Object.freeze([Object.freeze({ role: 'user', content: 'Remember this.' })]),
    provider: Object.freeze({ apiKey: '' }),
    model: 'memory-model',
    memoryEnabled: false,
  })
  assert.deepEqual(await skippedRuntime.run(disabledInput), {
    status: 'skipped',
    reason: 'memory_disabled',
  }, 'memory-disabled admission skips extraction before any Knowledge work')
  assert.deepEqual(skippedProjections[0], {
    conversationId: 'memory-lifecycle-disabled',
    assistantMessageId: 'assistant-memory-disabled',
    transition: { status: 'skipped', reason: 'memory_disabled' },
  })

  const noCredentialInput = Object.freeze({
    ...disabledInput,
    conversationId: 'memory-lifecycle-no-credential',
    assistantMessageId: 'assistant-memory-no-credential',
    memoryEnabled: true,
  })
  assert.deepEqual(await skippedRuntime.run(noCredentialInput), {
    status: 'completed',
    addedCount: 0,
    items: [],
  }, 'missing provider credentials do not suppress deterministic memory extraction')
  assert.equal(skippedExtractionCalls, 1, 'credential-free extraction still invokes the Knowledge extractor')

  let resolveExtraction
  let capturedExtraction
  const lifecycleOrder = []
  const projections = []
  const extractionResult = Object.freeze(['first', 'second', 'third', 'fourth'])
  const runtime = runtimeModule.createConversationMemoryExtractionRuntime({
    extractor: {
      extract(conversationId, messages, provider, model, signal) {
        lifecycleOrder.push('extract')
        capturedExtraction = { conversationId, messages, provider, model, signal }
        return new Promise((resolve) => { resolveExtraction = resolve })
      },
    },
    projectTransition(projection) {
      lifecycleOrder.push(`project:${projection.transition.status}`)
      projections.push(projection)
    },
    nonErrorFailureMessage: 'Memory extraction failed.',
  })
  const controller = new AbortController()
  const messages = Object.freeze([
    Object.freeze({ id: 'user-message', role: 'user', content: 'I prefer concise answers.' }),
    Object.freeze({ id: 'assistant-message', role: 'assistant', content: 'Understood.' }),
  ])
  const provider = Object.freeze({ id: 'provider-memory', apiKey: 'available' })
  const input = Object.freeze({
    conversationId: 'memory-lifecycle-completed',
    assistantMessageId: 'assistant-memory-completed',
    messages,
    provider,
    model: 'memory-model',
    memoryEnabled: true,
    signal: controller.signal,
  })
  const pending = runtime.run(input)
  assert.deepEqual(
    lifecycleOrder,
    ['project:running', 'extract'],
    'running is projected synchronously before awaiting extraction',
  )
  assert.equal(capturedExtraction.conversationId, input.conversationId)
  assert.equal(capturedExtraction.messages, messages, 'the extractor receives the exact messages reference')
  assert.equal(capturedExtraction.provider, provider, 'the extractor receives the exact provider reference')
  assert.equal(capturedExtraction.model, input.model)
  assert.equal(capturedExtraction.signal, controller.signal, 'the extractor receives the exact cancellation signal')
  resolveExtraction(extractionResult)
  const completed = await pending
  assert.deepEqual(completed, {
    status: 'completed',
    addedCount: 4,
    items: ['first', 'second', 'third'],
  }, 'completion reports the full count and only the first three projected items')
  assert.deepEqual(projections.at(-1).transition, completed)
  assert.deepEqual(extractionResult, ['first', 'second', 'third', 'fourth'], 'completion does not mutate extractor output')

  const emptyProjections = []
  const emptyRuntime = runtimeModule.createConversationMemoryExtractionRuntime({
    extractor: { async extract() { return [] } },
    projectTransition(projection) { emptyProjections.push(projection.transition) },
    nonErrorFailureMessage: 'Memory extraction failed.',
  })
  const emptyCompleted = await emptyRuntime.run(Object.freeze({
    ...input,
    conversationId: 'memory-lifecycle-empty',
    assistantMessageId: 'assistant-memory-empty',
  }))
  assert.deepEqual(emptyCompleted, { status: 'completed', addedCount: 0, items: [] })
  assert.deepEqual(emptyProjections, [
    { status: 'running' },
    { status: 'completed', addedCount: 0, items: [] },
  ], 'an empty extraction result still reaches completed')

  const abortError = new Error('Provider extraction was cancelled exactly.')
  abortError.name = 'AbortError'
  const failures = [
    { thrown: abortError, expected: { status: 'cancelled', message: abortError.message } },
    { thrown: new Error('Provider extraction failed exactly.'), expected: { status: 'failed', message: 'Provider extraction failed exactly.' } },
    { thrown: { name: 'AbortError', message: 'not an Error instance' }, expected: { status: 'failed', message: 'Injected unknown failure.' } },
  ]
  for (const [index, fixture] of failures.entries()) {
    const failureProjections = []
    const failureRuntime = runtimeModule.createConversationMemoryExtractionRuntime({
      extractor: { async extract() { throw fixture.thrown } },
      projectTransition(projection) { failureProjections.push(projection.transition) },
      nonErrorFailureMessage: 'Injected unknown failure.',
    })
    const outcome = await failureRuntime.run(Object.freeze({
      ...input,
      conversationId: `memory-lifecycle-failure-${index}`,
      assistantMessageId: `assistant-memory-failure-${index}`,
    }))
    assert.deepEqual(outcome, fixture.expected, 'extraction failures resolve to a non-fatal terminal transition')
    assert.deepEqual(failureProjections, [{ status: 'running' }, fixture.expected])
  }
}

async function testSqliteKnowledgeRepository(knowledgeModule) {
  const fixture = createKnowledgeSqliteFixture({
    memories: [{
      id: 'memory-existing',
      content: 'Existing persisted preference',
      status: 'active',
      conversationId: 'conversation-existing',
      sourceKind: 'model',
      sourceDetail: 'model extraction',
      confidence: 0.72,
      lastHitAt: 1_010,
      createdAt: 1_000,
      updatedAt: 1_020,
    }],
    documents: [{
      id: 'document-existing',
      title: 'Project notes',
      mimeType: 'text/markdown',
      size: 42,
      chunkCount: 1,
      status: 'ready',
      error: null,
      sourceUri: 'file:///notes/project.md',
      rawPath: '/private/notes/project.md',
      contentHash: 'content-hash',
      createdAt: 2_000,
      updatedAt: 2_010,
    }],
    chunks: [{
      id: 'chunk-existing',
      documentId: 'document-existing',
      title: 'Project notes',
      content: 'The project uses a local-first knowledge store.',
      ordinal: 0,
      chunkIndex: 0,
      sentenceStart: 0,
      sentenceEnd: 1,
      semanticBoundary: 'sentence',
      headingPathJson: '["Project notes","Storage"]',
      entitiesJson: '["IsleMind"]',
      relationsJson: '["IsleMind->Storage"]',
      summaryNodeId: null,
      parentChunkId: null,
      qualityScore: 0.9,
      embeddingModelId: 'local-embedding',
      rerankSignalsJson: '{"quality":0.9}',
      embeddingProvider: 'onnx',
      lastHitAt: 2_020,
      createdAt: 2_000,
    }],
    fts: [{
      id: 'chunk-existing',
      retrievalRevision: 'existing-chunk-revision',
      documentId: 'document-existing',
      title: 'Project notes',
      content: 'The project uses a local-first knowledge store.',
      ordinal: 0,
      chunkIndex: 0,
      sourceUri: 'file:///notes/project.md',
      rawPath: '/private/notes/project.md',
      score: -2.4,
    }],
  })
  const repository = knowledgeModule.createSqliteKnowledgeRepository(fixture.provider, {
    clock: { now: () => 3_000 },
    ids: { next: (prefix) => `${prefix}-generated` },
  })

  const pending = await repository.addPending({
    conversationId: 'conversation-new',
    content: 'I prefer concise answers.',
    sourceKind: 'deterministic',
    sourceDetail: 'completed user turn',
    confidence: 0.84,
  })
  assert.deepEqual(pending, { content: 'I prefer concise answers.' })
  assert.ok(
    fixture.calls.some((call) => call.kind === 'exec' && call.source.includes('CREATE TABLE IF NOT EXISTS memories')),
    'the target repository installs the forward knowledge migration before writes',
  )
  assert.ok(
    fixture.calls.some((call) => call.kind === 'exec' && call.source.includes('ALTER TABLE memories ADD COLUMN sourceKind TEXT')),
    'the migration upgrades legacy memory tables before target repository access',
  )
  const memoryInsert = fixture.calls.find((call) => call.kind === 'run' && call.source.includes('INSERT INTO memories'))
  assert.deepEqual(memoryInsert.parameters, [
    'memory-generated',
    'I prefer concise answers.',
    'pending',
    'conversation',
    'conversation-new',
    null,
    null,
    null,
    null,
    null,
    'normal',
    '[]',
    null,
    null,
    null,
    null,
    'conversation-new',
    'deterministic',
    'completed user turn',
    0.84,
    null,
    null,
    3_000,
    3_000,
  ], 'pending memory writes retain conversation and candidate provenance')

  const [memory] = await repository.listMemories({ statuses: ['active'] })
  assert.deepEqual(memory, {
    schema: knowledgeModule.KNOWLEDGE_MEMORY_RECORD_SCHEMA,
    id: 'memory-existing',
    content: 'Existing persisted preference',
    status: 'active',
    scope: { kind: 'conversation', id: 'conversation-existing' },
    sensitivity: 'normal',
    sourceMessageIds: [],
    conversationId: 'conversation-existing',
    sourceKind: 'model',
    sourceDetail: 'model extraction',
    confidence: 0.72,
    lastHitAt: 1_010,
    createdAt: 1_000,
    updatedAt: 1_020,
  }, 'persisted memory rows are validated and normalized into the target record contract')

  const document = {
    schema: knowledgeModule.KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
    id: 'document-new',
    title: 'Imported notes',
    mimeType: 'text/plain',
    size: 64,
    chunkCount: 1,
    status: 'ready',
    sourceUri: 'file:///imports/notes.txt',
    rawPath: '/private/imports/notes.txt',
    contentHash: 'new-content-hash',
    createdAt: 3_100,
    updatedAt: 3_100,
  }
  const chunk = {
    schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA,
    id: 'chunk-new',
    documentId: document.id,
    title: document.title,
    content: 'A provenance-preserving target chunk.',
    ordinal: 0,
    chunkIndex: 0,
    headingPath: ['Imported notes', 'Target repository'],
    entities: ['IsleMind'],
    relations: ['IsleMind->Knowledge'],
    qualityScore: 0.91,
    rerankSignals: { quality: 0.91 },
    embeddingProvider: 'hash',
    createdAt: 3_100,
  }
  await repository.saveDocument(document, [chunk])
  const documentInsert = fixture.calls.find((call) => call.kind === 'run' && call.source.includes('INSERT INTO knowledge_documents'))
  assert.ok(documentInsert.parameters.includes(document.sourceUri))
  assert.ok(documentInsert.parameters.includes(document.rawPath))
  assert.ok(documentInsert.parameters.includes(document.contentHash))
  const chunkInsert = fixture.calls.find((call) => call.kind === 'run' && call.source.includes('INSERT INTO knowledge_chunks'))
  assert.ok(chunkInsert.parameters.includes(JSON.stringify(chunk.headingPath)))
  assert.ok(chunkInsert.parameters.includes(JSON.stringify(chunk.rerankSignals)))

  const [persistedDocument] = await repository.listDocuments()
  assert.equal(persistedDocument.sourceUri, 'file:///notes/project.md')
  assert.equal(persistedDocument.rawPath, '/private/notes/project.md')
  assert.equal(persistedDocument.contentHash, 'content-hash')
  const [persistedChunk] = await repository.listChunks('document-existing')
  assert.deepEqual(persistedChunk.headingPath, ['Project notes', 'Storage'])
  assert.deepEqual(persistedChunk.rerankSignals, { quality: 0.9 })
  assert.equal(persistedChunk.embeddingProvider, 'onnx')

  const ftsHits = await repository.searchFts({ query: 'Local-first knowledge', limit: 4 })
  assert.deepEqual(ftsHits, [{
    id: 'chunk-existing',
    retrievalRevision: 'existing-chunk-revision',
    documentId: 'document-existing',
    title: 'Project notes',
    content: 'The project uses a local-first knowledge store.',
    ordinal: 0,
    chunkIndex: 0,
    sourceUri: 'file:///notes/project.md',
    rawPath: '/private/notes/project.md',
    score: -2.4,
  }], 'the target FTS port validates persisted candidates and preserves document provenance')
  const ftsSearch = fixture.calls.find((call) => call.kind === 'getAll' && call.source.includes('FROM knowledge_fts'))
  assert.deepEqual(
    ftsSearch.parameters,
    ['"local" OR "first" OR "knowledge"', 'knowledge-self-test-%', 20],
    'FTS excludes temporary self-test documents while preserving escaped tokens and candidate expansion',
  )

  const plainSearchFixture = createKnowledgeSqliteFixture({
    fts5Enabled: false,
    fts: [{
      id: 'chunk-web',
      retrievalRevision: 'web-chunk-revision',
      documentId: 'document-web',
      title: 'Browser notes',
      content: 'Local first browser knowledge',
      ordinal: 0,
      chunkIndex: 0,
      sourceUri: null,
      rawPath: null,
      score: 0,
    }],
  })
  const plainSearchRepository = knowledgeModule.createSqliteKnowledgeRepository(plainSearchFixture.provider)
  const plainSearchHits = await plainSearchRepository.searchFts({ query: 'Local first', limit: 4 })
  assert.equal(plainSearchHits[0]?.id, 'chunk-web', 'web SQLite retains bounded knowledge search without FTS5')
  assert.ok(
    plainSearchFixture.calls.some((call) => call.kind === 'exec' && call.source.includes('CREATE TABLE IF NOT EXISTS knowledge_fts')),
    'web SQLite installs persistent plain search tables when FTS5 is unavailable',
  )
  const plainSearch = plainSearchFixture.calls.find((call) => call.kind === 'getAll' && call.source.includes('LOWER(knowledge_fts.content) LIKE ?'))
  assert.deepEqual(
    plainSearch?.parameters,
    ['%local%', '%local%', '%first%', '%first%', 'knowledge-self-test-%', 20],
    'web SQLite applies the same document restriction and candidate limit to LIKE search',
  )
  await repository.markFtsHits([ftsHits[0], ftsHits[0]])
  const ftsHitUpdates = fixture.calls.filter(
    (call) => call.kind === 'run' && call.source.includes('UPDATE knowledge_chunks SET lastHitAt'),
  )
  assert.deepEqual(
    ftsHitUpdates.map((call) => call.parameters),
    [[3_000, 'chunk-existing', 'existing-chunk-revision', 3_000]],
    'target FTS hit attribution is deduplicated and stays inside the repository port',
  )

  const invalidRepository = knowledgeModule.createSqliteKnowledgeRepository(
    createKnowledgeSqliteFixture({
      memories: [{
        id: 'memory-invalid',
        content: 'Invalid memory row',
        status: 'corrupt',
        conversationId: null,
        sourceKind: null,
        sourceDetail: null,
        confidence: null,
        lastHitAt: null,
        createdAt: 1,
        updatedAt: 1,
      }],
    }).provider,
  )
  await assert.rejects(
    invalidRepository.listMemories(),
    knowledgeModule.KnowledgeRepositoryDataError,
    'invalid persisted records never enter a target repository result',
  )

  const cancelledFixture = createKnowledgeSqliteFixture()
  const cancelledRepository = knowledgeModule.createSqliteKnowledgeRepository(cancelledFixture.provider)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    cancelledRepository.listMemories({ signal: controller.signal }),
    knowledgeModule.KnowledgeRepositoryCancelledError,
    'a cancelled repository operation does not begin database work',
  )
  assert.equal(cancelledFixture.calls.length, 0)
}

async function testStructuredMemoryRepositorySemantics(knowledgeModule) {
  let now = 10_000
  let sequence = 0
  const database = new Database(':memory:')
  try {
    const repository = knowledgeModule.createSqliteKnowledgeRepository(
      createBunSqliteProvider(database),
      {
        clock: { now: () => now },
        ids: { next: (prefix) => `${prefix}-${++sequence}` },
      },
    )
    const activePreference = {
      content: 'Ada prefers concise replies.',
      status: 'active',
      scope: { kind: 'user', id: knowledgeModule.LOCAL_USER_MEMORY_SCOPE_ID },
      subject: 'Ada',
      key: 'reply style',
      value: 'concise',
      sourceKind: 'manual',
      sourceMessageIds: ['message-one'],
      confidence: 1,
    }
    const first = await repository.saveMemory(activePreference)
    now += 10
    const duplicate = await repository.saveMemory({
      ...activePreference,
      id: 'duplicate-preference',
      content: 'Ada prefers concise replies when possible.',
      sourceKind: 'deterministic',
      sourceMessageIds: ['message-two'],
      confidence: 0.82,
    })
    assert.equal(duplicate.id, first.id, 'same scoped logical fact and value merge into the canonical active record')
    const afterMerge = await repository.listMemories({ statuses: ['active'] })
    assert.equal(afterMerge.length, 1, 'same-value structured facts do not create a second active row')
    assert.deepEqual(afterMerge[0].sourceMessageIds, ['message-one', 'message-two'], 'same-value merges retain all message evidence')

    now += 10
    const conflict = await repository.saveMemory({
      ...activePreference,
      id: 'conflicting-preference',
      content: 'Ada now prefers detailed replies.',
      value: 'detailed',
      sourceKind: 'model',
      sourceMessageIds: ['message-three'],
      confidence: 0.68,
    })
    assert.equal(conflict.status, 'pending', 'a contradictory scoped fact remains pending review')
    assert.equal(conflict.conflictWithId, first.id, 'a contradictory fact preserves the active fact it conflicts with')
    assert.equal((await repository.listMemories({ statuses: ['active'] }))[0].value, 'concise', 'a conflicting candidate never replaces an active fact implicitly')

    now += 10
    const confirmed = await repository.saveMemory({
      ...activePreference,
      id: conflict.id,
      content: 'Ada now prefers detailed replies.',
      value: 'detailed',
      status: 'active',
      supersedesId: first.id,
      sourceMessageIds: ['message-three', 'message-four'],
      sourceKind: 'manual',
    })
    assert.equal(confirmed.status, 'active', 'an explicit confirmation promotes the conflicting fact')
    assert.equal(confirmed.supersedesId, first.id, 'an explicit confirmation records the superseded active fact')
    const allPreferenceStates = await repository.listMemories()
    assert.equal(allPreferenceStates.find((memory) => memory.id === first.id)?.status, 'superseded', 'superseding a fact changes the prior active fact in the same transaction')
    assert.equal(allPreferenceStates.find((memory) => memory.id === confirmed.id)?.status, 'active')

    now += 10
    const conversationScoped = await repository.saveMemory({
      content: 'Only this conversation uses an exploratory tone.',
      status: 'active',
      scope: { kind: 'conversation', id: 'conversation-a' },
      subject: 'conversation',
      key: 'tone',
      value: 'exploratory',
      sourceKind: 'manual',
      confidence: 1,
    })
    await repository.saveMemory({
      content: 'Only another conversation uses a terse tone.',
      status: 'active',
      scope: { kind: 'conversation', id: 'conversation-b' },
      subject: 'conversation',
      key: 'tone',
      value: 'terse',
      sourceKind: 'manual',
      confidence: 1,
    })
    await repository.saveMemory({
      content: 'This expired memory must never enter retrieval.',
      status: 'active',
      scope: { kind: 'conversation', id: 'conversation-a' },
      subject: 'conversation',
      key: 'expired preference',
      value: 'old',
      validFrom: 1,
      validUntil: now - 1,
      sourceKind: 'manual',
      confidence: 1,
    })
    const scopedHits = await repository.searchMemories({
      query: 'conversation tone preference memory',
      limit: 10,
      statuses: ['active'],
      scopes: [
        { kind: 'user', id: knowledgeModule.LOCAL_USER_MEMORY_SCOPE_ID },
        { kind: 'conversation', id: 'conversation-a' },
      ],
    })
    assert.equal(scopedHits.some((memory) => memory.id === conversationScoped.id), true, 'memory retrieval includes the current conversation scope')
    assert.equal(scopedHits.some((memory) => memory.scope.kind === 'conversation' && memory.scope.id === 'conversation-b'), false, 'memory retrieval excludes other conversation scopes')
    assert.equal(scopedHits.some((memory) => memory.value === 'old'), false, 'memory retrieval excludes expired facts')

    const portable = knowledgeModule.createPortableKnowledgeSnapshotService({
      repository,
      replaceSnapshot: repository.replaceSnapshot,
      clock: { now: () => now },
      fallbackChunkTitle: () => 'Imported knowledge',
    })
    const snapshot = await portable.exportSnapshot()
    const exported = snapshot.memories.find((memory) => memory.id === confirmed.id)
    assert.deepEqual(
      {
        scope: exported?.scope,
        subject: exported?.subject,
        key: exported?.key,
        value: exported?.value,
        sourceMessageIds: exported?.sourceMessageIds,
        supersedesId: exported?.supersedesId,
      },
      {
        scope: { kind: 'user', id: knowledgeModule.LOCAL_USER_MEMORY_SCOPE_ID },
        subject: 'Ada',
        key: 'reply style',
        value: 'detailed',
        sourceMessageIds: ['message-three', 'message-four'],
        supersedesId: first.id,
      },
      'portable snapshots retain structured memory scope, fact fields, evidence, and supersession',
    )

    const restoreDatabase = new Database(':memory:')
    try {
      const restoredRepository = knowledgeModule.createSqliteKnowledgeRepository(
        createBunSqliteProvider(restoreDatabase),
        {
          clock: { now: () => now },
          ids: { next: (prefix) => `${prefix}-restore-${++sequence}` },
        },
      )
      const restoredPortable = knowledgeModule.createPortableKnowledgeSnapshotService({
        repository: restoredRepository,
        replaceSnapshot: restoredRepository.replaceSnapshot,
        clock: { now: () => now },
        fallbackChunkTitle: () => 'Imported knowledge',
      })
      await restoredPortable.importSnapshot(snapshot)
      const restored = await restoredRepository.listMemories({ statuses: ['active'] })
      const restoredConfirmed = restored.find((memory) => memory.id === confirmed.id)
      assert.deepEqual(
        {
          scope: restoredConfirmed?.scope,
          subject: restoredConfirmed?.subject,
          key: restoredConfirmed?.key,
          value: restoredConfirmed?.value,
          sourceMessageIds: restoredConfirmed?.sourceMessageIds,
          supersedesId: restoredConfirmed?.supersedesId,
        },
        {
          scope: { kind: 'user', id: knowledgeModule.LOCAL_USER_MEMORY_SCOPE_ID },
          subject: 'Ada',
          key: 'reply style',
          value: 'detailed',
          sourceMessageIds: ['message-three', 'message-four'],
          supersedesId: first.id,
        },
        'portable snapshot round-trip restores structured memory fields exactly',
      )
    } finally {
      restoreDatabase.close()
    }
  } finally {
    database.close()
  }
}

async function testStructuredMemoryMigrationDeduplicates(knowledgeModule) {
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL,
        scopeKind TEXT NOT NULL,
        scopeId TEXT NOT NULL,
        subject TEXT,
        normalizedSubject TEXT,
        factKey TEXT,
        normalizedKey TEXT,
        factValue TEXT,
        sensitivity TEXT NOT NULL,
        sourceMessageIdsJson TEXT NOT NULL,
        validFrom INTEGER,
        validUntil INTEGER,
        supersedesId TEXT,
        conflictWithId TEXT,
        conversationId TEXT,
        sourceKind TEXT,
        sourceDetail TEXT,
        confidence REAL,
        lastHitAt INTEGER,
        lastConfirmedAt INTEGER,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      INSERT INTO memories (
        id, content, status, scopeKind, scopeId, subject, normalizedSubject,
        factKey, normalizedKey, factValue, sensitivity, sourceMessageIdsJson,
        sourceKind, createdAt, updatedAt
      ) VALUES
        ('historical-old', 'Old historical value', 'active', 'user', 'local-user', 'Ada', 'ada', 'reply style', 'replystyle', 'concise', 'normal', '[]', 'legacy', 1, 100),
        ('historical-new', 'New historical value', 'active', 'user', 'local-user', 'Ada', 'ada', 'reply style', 'replystyle', 'detailed', 'normal', '[]', 'legacy', 2, 200);
    `)
    const repository = knowledgeModule.createSqliteKnowledgeRepository(
      createBunSqliteProvider(database),
      { clock: { now: () => 300 } },
    )
    const memories = await repository.listMemories()
    assert.equal(memories.find((memory) => memory.id === 'historical-new')?.status, 'active', 'migration keeps the newest historical active fact')
    assert.equal(memories.find((memory) => memory.id === 'historical-old')?.status, 'superseded', 'migration demotes older duplicate active facts before creating the unique index')
    const indexes = database.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'memories_active_logical_key_idx'").all()
    assert.equal(indexes.length, 1, 'structured memory migration creates the active logical-key uniqueness index after cleanup')
  } finally {
    database.close()
  }
}

async function testKnowledgeRagReplayMigrationCoexistence(knowledgeModule) {
  const snapshot = knowledgeModule.createKnowledgeRagReplaySnapshot({
    createdAt: 10, query: 'migration evidence', profile: 'offline', profileSource: 'settings',
    sourceCount: 1, citationCount: 1, confidence: 0.8, missingEvidence: false,
    ragTraceCount: 0, outputCharLimit: 4800, visibleOutput: 'Retained source evidence',
    warnings: [], fallbackReasons: [], contextPrompt: 'Retained source evidence',
    citations: [{ id: 'migration-source', label: '[1]', type: 'knowledge', title: 'Retained source' }],
  })
  assert.ok(snapshot)
  for (const order of ['knowledge-first', 'replay-first', 'historical-replay-first']) {
    const database = new Database(':memory:')
    try {
      const provider = createBunSqliteProvider(database)
      if (order === 'historical-replay-first') {
        // The old replay adapter could claim knowledge/v3 before Knowledge's
        // different v3 ran. Keep both its marker and payload; never reset it.
        database.exec(`
          CREATE TABLE platform_schema_migrations (scope TEXT NOT NULL, version INTEGER NOT NULL,
            name TEXT NOT NULL, appliedAt INTEGER NOT NULL, PRIMARY KEY(scope, version));
          INSERT INTO platform_schema_migrations VALUES ('knowledge', 3, 'knowledge-rag-replay-snapshots', 1);
          CREATE TABLE knowledge_rag_replay_snapshots (taskId TEXT PRIMARY KEY NOT NULL,
            schema TEXT NOT NULL, createdAt INTEGER NOT NULL, payloadJson TEXT NOT NULL);
        `)
        database.query('INSERT INTO knowledge_rag_replay_snapshots VALUES (?, ?, ?, ?)')
          .run('retained-task', snapshot.schema, snapshot.createdAt, JSON.stringify(snapshot))
      }
      const knowledge = knowledgeModule.createSqliteKnowledgeRepository(provider)
      const replay = knowledgeModule.createSqliteKnowledgeRagReplaySnapshotRepository(provider)
      if (order === 'replay-first') await replay.save('retained-task', snapshot)
      await knowledge.listDocuments()
      await replay.save('new-task', snapshot)
      assert.deepEqual(await replay.get('new-task'), snapshot, `${order}: both owners can initialize and persist`)
      if (order !== 'knowledge-first') assert.deepEqual(await replay.get('retained-task'), snapshot, `${order}: existing replay evidence survives`)
      await knowledge.saveMemory({
        id: 'scoped-memory', content: 'Explicit user scope must survive reopening.', status: 'active', sourceKind: 'manual',
        scope: { kind: 'user', id: 'isolated-user' }, subject: 'IsleMind', key: 'scope', value: 'isolated-user',
      })
      const before = await knowledge.listMemories()
      const beforeMigrations = database.query('SELECT * FROM platform_schema_migrations ORDER BY scope, version').all()
      await knowledgeModule.createSqliteKnowledgeRepository(provider).listDocuments()
      assert.deepEqual(await knowledgeModule.createSqliteKnowledgeRagReplaySnapshotRepository(provider).get('new-task'), snapshot)
      assert.deepEqual(await knowledge.listMemories(), before, `${order}: reopening cannot rerun legacy scope conversion`)
      assert.deepEqual(database.query('SELECT * FROM platform_schema_migrations ORDER BY scope, version').all(), beforeMigrations,
        `${order}: repeat initialization is idempotent`)
      if (order === 'historical-replay-first') assert.equal(
        database.query("SELECT name FROM platform_schema_migrations WHERE scope = 'knowledge' AND version = 3").get().name,
        'knowledge-rag-replay-snapshots', 'historical collision evidence is retained rather than rewritten')
      assert.deepEqual(database.query('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }])
    } finally { database.close() }
  }
}

function createKnowledgeSqliteFixture(rows = {}) {
  const calls = []
  const executor = {
    async exec(source) {
      calls.push({ kind: 'exec', source })
    },
    async run(source, parameters = []) {
      calls.push({ kind: 'run', source, parameters: [...parameters] })
      return { changes: 1, lastInsertRowId: 1 }
    },
    async getFirst(source, parameters = []) {
      calls.push({ kind: 'getFirst', source, parameters: [...parameters] })
      if (source.includes("sqlite_compileoption_used('ENABLE_FTS5')")) {
        return typeof rows.fts5Enabled === 'boolean' ? { enabled: rows.fts5Enabled ? 1 : 0 } : null
      }
      return null
    },
    async getAll(source, parameters = []) {
      calls.push({ kind: 'getAll', source, parameters: [...parameters] })
      if (source.includes('PRAGMA table_info')) return []
      if (source.includes('WHERE id > ? ORDER BY id LIMIT 128')) {
        const sourceRows = source.includes('FROM memories') ? rows.memories ?? [] : rows.chunks ?? []
        return sourceRows.filter(row => row.id > parameters[0]).sort((a, b) => a.id < b.id ? -1 : 1).slice(0, 128)
      }
      if (source.includes('FROM knowledge_fts')) return rows.fts ?? []
      if (source.includes('FROM memories')) return rows.memories ?? []
      if (source.includes('FROM knowledge_documents')) return rows.documents ?? []
      if (source.includes('FROM knowledge_chunks')) return rows.chunks ?? []
      return []
    },
  }
  const database = {
    ...executor,
    async transaction(work) {
      calls.push({ kind: 'transaction' })
      return work(executor)
    },
  }
  return {
    calls,
    provider: {
      async get() {
        calls.push({ kind: 'database' })
        return database
      },
    },
  }
}

async function testMultilingualFtsMigrationRecovery(knowledgeModule) {
  let database = new Database(':memory:')
  try {
    const provider = createBunSqliteProvider(database)
    const repository = knowledgeModule.createSqliteKnowledgeRepository(provider)
    const document = { schema: knowledgeModule.KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'migration-doc', title: '知识笔记', mimeType: 'text/plain', size: 1300, chunkCount: 130, status: 'ready', createdAt: 1, updatedAt: 1 }
    const chunks = Array.from({ length: 130 }, (_, i) => ({ schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA,
      id: `migration-chunk-${String(i).padStart(3, '0')}`, documentId: document.id, title: document.title,
      content: `知识库检索与任务恢复 ${i}`, ordinal: i, createdAt: 1 }))
    await repository.saveDocument(document, chunks)
    // Reconstruct the v3 derivative projection; canonical records stay intact.
    database.exec("DELETE FROM platform_schema_migrations WHERE scope = 'knowledge' AND version = 4")
    database.exec('UPDATE knowledge_fts SET content = (SELECT content FROM knowledge_chunks WHERE knowledge_chunks.id = knowledge_fts.id)')
    const originalFts = database.query('SELECT * FROM knowledge_fts ORDER BY id').all()
    const canonical = database.query('SELECT * FROM knowledge_chunks ORDER BY id').all()
    const storage = await provider.get()
    let inserts = 0
    let fail = true
    const failure = new Error('injected FTS projection failure in second batch')
    const recovering = knowledgeModule.createSqliteKnowledgeRepository({ get: async () => ({ ...storage,
      transaction: work => storage.transaction(transaction => work({ ...transaction,
        async run(sql, parameters) {
          if (fail && sql.includes('INSERT INTO knowledge_fts') && ++inserts === 129) throw failure
          return transaction.run(sql, parameters)
        },
      })),
    }) })
    await assert.rejects(() => recovering.listDocuments(), error => error === failure)
    assert.equal(inserts, 129, 'migration exercises more than one bounded batch')
    assert.deepEqual(database.query('SELECT * FROM knowledge_fts ORDER BY id').all(), originalFts, 'failed migration rolls back deleted and partially rebuilt FTS rows')
    assert.equal(database.query("SELECT version FROM platform_schema_migrations WHERE scope = 'knowledge' AND version = 4").get(), null, 'failure does not advance the schema marker')
    fail = false
    await recovering.listDocuments()
    assert.ok(database.query("SELECT version FROM platform_schema_migrations WHERE scope = 'knowledge' AND version = 4").get(), 'the same repository retries initialization successfully')
    assert.deepEqual(database.query('SELECT * FROM knowledge_chunks ORDER BY id').all(), canonical, 'FTS migration never rewrites source content or provenance')
    const image = database.serialize()
    database.close()
    database = Database.deserialize(image)
    const reopened = knowledgeModule.createSqliteKnowledgeRepository(createBunSqliteProvider(database))
    const hits = await reopened.searchFts({ query: '知识库检索', limit: 5 })
    assert.equal(hits.length, 20, 'a newly opened SQLite image retains the bounded multilingual FTS candidate pool')
    assert.equal(database.query('SELECT count(*) AS count FROM knowledge_fts').get().count, 130, 'reopen does not duplicate derivative rows')
  } finally {
    database.close()
  }
}

async function testKnowledgeLocalSourceReader(knowledgeModule) {
  const database = new Database(':memory:')
  try {
    const repository = knowledgeModule.createSqliteKnowledgeRepository(createBunSqliteProvider(database), {
      clock: { now: () => 2_000 }, ids: { next: (prefix) => `${prefix}-source-reader` },
    })
    const document = {
      schema: knowledgeModule.KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'source-document',
      title: 'Saved source', mimeType: 'text/plain', size: 1_024, chunkCount: 2,
      status: 'ready', createdAt: 1_000, updatedAt: 1_000, contentHash: 'revision-one',
    }
    const chunks = [0, 1].map((ordinal) => ({
      schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: `source-chunk-${ordinal}`,
      documentId: document.id, title: document.title, content: `Full saved section ${ordinal} beyond the captured excerpt.`,
      ordinal, createdAt: 1_000,
    }))
    await repository.saveDocument(document, chunks)
    await repository.saveDocument({ ...document, id: 'other-document', chunkCount: 1 }, [{
      ...chunks[0], id: 'other-chunk', documentId: 'other-document', content: 'Unrelated document text',
    }])
    const current = await repository.readLocalSource({ type: 'knowledge', documentId: document.id })
    assert.equal(current.type, 'knowledge')
    assert.equal(current.document.contentHash, 'revision-one')
    assert.deepEqual(current.chunks.map((item) => [item.id, item.content]), chunks.map((item) => [item.id, item.content]),
      'source inspection returns complete ordered canonical chunks, never another document')
    await repository.saveDocument({ ...document, chunkCount: 1, updatedAt: 2_000, contentHash: 'revision-two' }, [{
      ...chunks[0], id: 'replacement-chunk', content: 'Current replacement text', createdAt: 2_000,
    }])
    const replacement = await repository.readLocalSource({ type: 'knowledge', documentId: document.id })
    assert.equal(replacement.document.contentHash, 'revision-two')
    assert.deepEqual(replacement.chunks.map((item) => item.id), ['replacement-chunk'], 'old section identities are not silently reused')
    await repository.deleteDocument(document.id)
    assert.equal(await repository.readLocalSource({ type: 'knowledge', documentId: document.id }), undefined)
    assert.equal(await repository.readLocalSource({ type: 'knowledge', documentId: 'missing-document' }), undefined)

    for (const [id, scope] of [
      ['shared', { kind: 'user', id: knowledgeModule.LOCAL_USER_MEMORY_SCOPE_ID }],
      ['own', { kind: 'conversation', id: 'this-conversation' }],
      ['foreign', { kind: 'conversation', id: 'another-conversation' }],
      ['foreign-user', { kind: 'user', id: 'another-user' }],
    ]) await repository.saveMemory({ id, content: `Saved memory ${id}`, status: 'active', scope, sourceKind: 'manual' })
    const readMemory = (memoryId) => repository.readLocalSource({ type: 'memory', memoryId, conversationId: 'this-conversation' })
    assert.equal((await readMemory('shared')).memory.content, 'Saved memory shared')
    assert.equal((await readMemory('own')).memory.content, 'Saved memory own')
    assert.equal(await readMemory('foreign'), undefined, 'a citation cannot disclose another conversation memory')
    assert.equal(await readMemory('foreign-user'), undefined, 'user scope is the explicit local-user identity, not any user scope')
    assert.equal(await readMemory('unknown'), undefined, 'out-of-scope and missing sources have the same result')
    await repository.updateMemoryStatus('own', 'disabled')
    assert.equal((await readMemory('own')).memory.status, 'disabled', 'inspection preserves the current saved status; it does not reactivate memory')
    await repository.deleteMemory('own')
    assert.equal(await readMemory('own'), undefined)
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(repository.readLocalSource({ type: 'knowledge', documentId: 'other-document' }, { signal: controller.signal }),
      { name: 'KnowledgeRepositoryCancelledError' })
  } finally {
    database.close()
  }
}

async function testKnowledgeDocumentImportUseCase(knowledgeModule) {
  const calls = []
  const importer = knowledgeModule.createKnowledgeDocumentImportUseCase({
    port: {
      async import(input, options) {
        calls.push({ input, signal: options.signal })
        return {
          documentId: 'document-imported',
          title: input.title,
          chunkCount: 2,
          contentHash: 'imported-hash',
        }
      },
    },
  })
  const controller = new AbortController()
  const result = await importer.import({
    title: ' Imported notes ',
    mimeType: 'text/plain',
    size: 56,
    text: '  First paragraph.\n\nSecond paragraph.  ',
    sourceUri: ' file:///imports/notes.txt ',
  }, { signal: controller.signal })
  assert.deepEqual(result, {
    documentId: 'document-imported',
    title: 'Imported notes',
    chunkCount: 2,
    sourceUri: 'file:///imports/notes.txt',
    contentHash: 'imported-hash',
  })
  assert.deepEqual(calls[0].input, {
    title: 'Imported notes',
    mimeType: 'text/plain',
    size: 56,
    text: 'First paragraph.\n\nSecond paragraph.',
    sourceUri: 'file:///imports/notes.txt',
  }, 'the target use case validates and normalizes untrusted import input before its port runs')
  assert.equal(calls[0].signal, controller.signal, 'the target import port receives the exact caller signal')

  const mismatchedImporter = knowledgeModule.createKnowledgeDocumentImportUseCase({
    port: {
      async import() {
        return { documentId: 'document-mismatch', title: 'Wrong title', chunkCount: 1 }
      },
    },
  })
  await assert.rejects(
    mismatchedImporter.import({
      title: 'Expected title',
      mimeType: 'text/plain',
      size: 1,
      text: 'Text.',
    }, { signal: new AbortController().signal }),
    knowledgeModule.KnowledgeDocumentImportDataError,
    'an import port cannot replace caller-visible document provenance',
  )

  let finishImport
  const pendingImporter = knowledgeModule.createKnowledgeDocumentImportUseCase({
    port: {
      async import() {
        return new Promise((resolve) => {
          finishImport = resolve
        })
      },
    },
  })
  const cancellation = new AbortController()
  const pending = pendingImporter.import({
    title: 'Cancellation notes',
    mimeType: 'text/plain',
    size: 1,
    text: 'Text.',
  }, { signal: cancellation.signal })
  cancellation.abort()
  await assert.rejects(
    pending,
    knowledgeModule.KnowledgeDocumentImportCancelledError,
    'the target import use case releases callers when its signal aborts',
  )
  finishImport({ documentId: 'late-document', title: 'Cancellation notes', chunkCount: 1 })
}

async function testKnowledgeDocumentImporter(knowledgeModule) {
  const saved = []
  const statuses = []
  const operationSignals = []
  const repository = {
    async saveDocument(document, chunks, options) {
      operationSignals.push({ operation: 'save', signal: options.signal })
      saved.push({ document, chunks })
    },
    async updateDocumentStatus(id, status, error, options) {
      operationSignals.push({ operation: 'status', signal: options.signal })
      statuses.push({ id, status, error })
    },
  }
  const synchronized = []
  let sequence = 0
  const importer = knowledgeModule.createKnowledgeDocumentImporter({
    repository,
    index: {
      async synchronize(document, chunks, options) {
        operationSignals.push({ operation: 'index', signal: options.signal })
        synchronized.push({ document, chunks })
      },
    },
    clock: { now: () => 1234 },
    ids: { next: (prefix) => `${prefix}-${++sequence}` },
    targetChunkLength: 32,
  })

  const importController = new AbortController()
  const result = await importer.import({
    title: 'Target import',
    mimeType: 'text/plain',
    size: 48,
    text: 'First sentence. Second sentence. Third sentence.',
    sourceUri: 'file:///imports/target.txt',
  }, { signal: importController.signal })
  assert.equal(result.documentId, 'knowledge-document-1')
  assert.ok(result.chunkCount >= 1)
  assert.equal(saved[0].document.status, 'extracting', 'canonical records expose pending secondary-index work')
  assert.equal(saved[0].document.contentHash, result.contentHash)
  assert.equal(saved[0].chunks.length, result.chunkCount)
  assert.equal(synchronized[0].document.status, 'ready')
  assert.deepEqual(statuses, [{ id: result.documentId, status: 'ready', error: undefined }])
  assert.deepEqual(
    operationSignals,
    [
      { operation: 'save', signal: importController.signal },
      { operation: 'index', signal: importController.signal },
      { operation: 'status', signal: importController.signal },
    ],
    'repository and index operations receive the exact import signal',
  )

  const failedStatuses = []
  const failingImporter = knowledgeModule.createKnowledgeDocumentImporter({
    repository: {
      async saveDocument() {},
      async updateDocumentStatus(id, status, error) {
        failedStatuses.push({ id, status, error })
      },
    },
    index: { async synchronize() { throw new Error('secondary index unavailable') } },
    clock: { now: () => 5678 },
    ids: { next: (prefix) => `${prefix}-failure` },
  })
  await assert.rejects(
    failingImporter.import({
      title: 'Failed import',
      mimeType: 'text/plain',
      size: 4,
      text: 'Text.',
    }, { signal: new AbortController().signal }),
    /secondary index unavailable/,
  )
  assert.deepEqual(failedStatuses, [{
    id: 'knowledge-document-failure',
    status: 'error',
    error: 'secondary index unavailable',
  }], 'secondary-index failure remains recoverable in canonical document status')

  const cancellation = new AbortController()
  cancellation.abort()
  await assert.rejects(
    importer.import({
      title: 'Cancelled import',
      mimeType: 'text/plain',
      size: 4,
      text: 'Text.',
    }, { signal: cancellation.signal }),
    knowledgeModule.KnowledgeDocumentImportCancelledError,
    'cancelled imports do not persist canonical or secondary-index records',
  )
  assert.equal(saved.length, 1)
}

async function testKnowledgeRetrievalUseCase(knowledgeModule) {
  const diagnostics = []
  let fallbackLimit
  const retrieval = knowledgeModule.createKnowledgeRetrievalUseCase({
    async searchFts(query, limit) {
      assert.equal(query, 'Find scoped notes')
      fallbackLimit = limit
      return [
        { id: 'outside', documentId: 'other', title: 'Other reference' },
        { id: 'inside', documentId: 'notes', title: 'Scoped notes' },
      ]
    },
    indexedSearch: {
      async searchHybrid() {
        throw new Error('hybrid index unavailable')
      },
      async searchAgentic() {
        throw new Error('agentic index unavailable')
      },
    },
    async report(event) {
      diagnostics.push(event)
    },
  })
  const scope = knowledgeModule.buildKnowledgeScope(['notes'])
  const fallback = await retrieval.searchWithFallback({
    query: 'Find scoped notes',
    limit: 1,
    ragMode: 'hybrid',
    embeddingMode: 'hybrid',
    knowledgeScope: scope,
  })
  assert.equal(fallbackLimit, 20, 'scoped retrieval expands the candidate limit before filtering')
  assert.deepEqual(fallback, [{ id: 'inside', documentId: 'notes', title: 'Scoped notes' }])
  assert.deepEqual(
    diagnostics.map((event) => [event.status, event.detail, event.reason]),
    [
      ['error', 'hybrid_search_failed', 'fallback_attempt'],
      ['done', 'fts_fallback_applied', 'hybrid_search_failed'],
    ],
    'the target use case records both fallback decisions through its diagnostics port',
  )

  const agentic = await retrieval.searchAgentic({
    query: 'Find scoped notes',
    limit: 4,
    knowledgeScope: scope,
  })
  assert.deepEqual(agentic, [], 'an agentic retrieval failure has a bounded empty-result fallback')
  assert.equal(diagnostics.at(-1).detail, 'agentic_search_failed')
}

async function testKnowledgeIndexedSearchPort(knowledgeModule) {
  const calls = []
  const provider = { id: 'provider-1' }
  const hybridSignal = new AbortController().signal
  const agenticSignal = new AbortController().signal
  const port = knowledgeModule.createIndexedKnowledgeSearchAdapter({
    loadDriver: () => ({
      async searchHybrid(query, options) {
        calls.push({ kind: 'hybrid', query, options })
        return [{ id: 'hybrid-result', title: 'Hybrid result' }]
      },
      async searchAgenticIndexes(query, options) {
        calls.push({ kind: 'agentic', query, options })
        return [{ id: 'agentic-result', title: 'Agentic result' }]
      },
    }),
  })

  const hybrid = await port.searchHybrid({
    query: 'vector search',
    limit: 6,
    embeddingMode: 'local',
    localEmbeddingModelId: 'local-model',
    localEmbeddingModelSource: 'downloaded',
    provider,
    signal: hybridSignal,
  })
  const agentic = await port.searchAgentic({
    query: 'graph search',
    limit: 8,
    plan: { query: 'graph search', enabledTechniques: ['graphrag'] },
    techniques: ['graphrag'],
    signal: agenticSignal,
  })

  assert.deepEqual(hybrid, [{ id: 'hybrid-result', title: 'Hybrid result' }])
  assert.deepEqual(agentic, [{ id: 'agentic-result', title: 'Agentic result' }])
  assert.deepEqual(calls, [
    {
      kind: 'hybrid',
      query: 'vector search',
      options: {
        limit: 6,
        mode: 'hybrid',
        embeddingMode: 'local',
        signal: hybridSignal,
        localEmbeddingModelId: 'local-model',
        localEmbeddingModelSource: 'downloaded',
        provider,
      },
    },
    {
      kind: 'agentic',
      query: 'graph search',
      options: {
        limit: 8,
        signal: agenticSignal,
        plan: { query: 'graph search', enabledTechniques: ['graphrag'] },
        techniques: ['graphrag'],
      },
    },
  ], 'the indexed-search port preserves options, results, and cancellation propagation')
}

async function testSqliteKnowledgeHybridIndex(knowledgeModule) {
  const database = new Database(':memory:')
  try {
    const storage = createBunSqliteProvider(database)
    let now = 10_000
    const clock = { now: () => ++now }
    const repository = knowledgeModule.createSqliteKnowledgeRepository(storage, {
      clock,
      ids: { next: (prefix) => `${prefix}-${now}` },
    })
    let embeddingCalls = 0
    let queryOverride
    let beforeEmbedding
    let beforeMarkFtsHits
    let afterMarkFtsHits
    const index = knowledgeModule.createSqliteKnowledgeHybridIndex(storage, {
      repository: {
        ...repository,
        async markFtsHits(...args) {
          if (beforeMarkFtsHits) await beforeMarkFtsHits(args[0])
          await repository.markFtsHits(...args)
          if (afterMarkFtsHits) await afterMarkFtsHits()
        },
      },
      clock,
      queryEmbedding: {
        async resolve(input) {
          embeddingCalls += 1
          assert.equal(input.signal?.aborted, false, 'hybrid query embedding receives the active cancellation signal')
          beforeEmbedding?.()
          return queryOverride ?? { embedding: knowledgeModule.createLocalKnowledgeEmbedding(input.query), source: 'local', model: knowledgeModule.KNOWLEDGE_LOCAL_HASH_MODEL_ID }
        },
      },
    })
    const document = {
      schema: knowledgeModule.KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
      id: 'hybrid-document',
      title: 'Island memory notes',
      mimeType: 'text/plain',
      size: 64,
      chunkCount: 1,
      status: 'ready',
      sourceUri: 'file:///knowledge/island.txt',
      rawPath: '/knowledge/island.txt',
      createdAt: now,
      updatedAt: now,
    }
    const chunk = {
      schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA,
      id: 'hybrid-chunk',
      documentId: document.id,
      title: document.title,
      content: 'The island memory archive keeps local-first migration evidence.',
      ordinal: 0,
      chunkIndex: 0,
      embeddingProvider: 'hash',
      createdAt: now,
    }
    const signal = new AbortController().signal
    await repository.saveDocument(document, [chunk], { signal })
    await index.synchronize(document, [chunk], { signal })

    const first = await index.searchHybrid({
      query: 'island memory migration',
      limit: 4,
      embeddingMode: 'local',
      signal,
    })
    assert.equal(first.length, 1, 'target SQLite hybrid search returns the indexed canonical chunk')
    assert.equal(first[0].id, chunk.id)
    assert.equal(first[0].sourceUri, document.sourceUri, 'hybrid results retain canonical document provenance')
    assert.equal(first[0].retrievalMode, 'hybrid', 'FTS and local-vector candidates are fused by target policy')
    assert.equal(embeddingCalls, 1)

    const cached = await index.searchHybrid({
      query: 'island memory migration',
      limit: 4,
      embeddingMode: 'local',
      signal,
    })
    assert.deepEqual(cached, first, 'the target-owned validated cache preserves hybrid result semantics')
    assert.equal(embeddingCalls, 1, 'a valid target cache hit avoids duplicate embedding work')

    database.query("UPDATE chunk_embeddings SET embeddingJson = 'not-json', dimension = 1 WHERE chunkId = ?").run(chunk.id)
    await index.clearCache({ signal })
    await index.searchHybrid({
      query: 'island memory migration',
      limit: 4,
      embeddingMode: 'local',
      signal,
    })
    const repaired = database.query(
      'SELECT embeddingJson, source, model, status, error FROM chunk_embeddings WHERE chunkId = ?',
    ).get(chunk.id)
    assert.equal(JSON.parse(repaired.embeddingJson).length, knowledgeModule.KNOWLEDGE_LOCAL_VECTOR_DIMENSION)
    assert.equal(repaired.source, 'local')
    assert.equal(repaired.model, knowledgeModule.KNOWLEDGE_LOCAL_HASH_MODEL_ID)
    assert.equal(repaired.status, 'fallback')
    assert.equal(repaired.error, 'missing_or_malformed', 'malformed persisted embeddings are repaired synchronously')

    const vectorRow = () => database.query('SELECT * FROM chunk_embeddings WHERE chunkId = ?').get(chunk.id)
    database.query("UPDATE chunk_embeddings SET embeddingJson = '[1,0]', dimension = 2, source = 'provider', model = 'model-a', status = 'ready', error = NULL WHERE chunkId = ?").run(chunk.id)
    const neuralBefore = vectorRow()
    for (const query of [
      { embedding: [1, 0], source: 'provider', model: 'model-b' },
      { embedding: [1, 0], source: 'onnx', model: 'model-a' },
      { embedding: [1, 0, 0], source: 'provider', model: 'model-a' },
    ]) {
      queryOverride = query
      await index.clearCache({ signal })
      const hits = await index.searchHybrid({ query: 'island memory', limit: 4, embeddingMode: 'local', signal })
      assert.equal(hits[0]?.vectorScore, undefined, 'unrelated vector spaces never contribute vector similarity')
      assert.deepEqual(vectorRow(), neuralBefore, 'model/dimension mismatch does not overwrite a valid embedding')
    }
    queryOverride = { embedding: [3, 0], source: 'provider', model: 'model-a' }
    await index.clearCache({ signal })
    assert.equal((await index.searchHybrid({ query: 'island memory', limit: 4, embeddingMode: 'local', signal }))[0].vectorScore, 1, 'compatible non-unit vectors use true cosine similarity')
    queryOverride = undefined
    await index.clearCache({ signal })
    await index.searchHybrid({ query: 'island memory', limit: 4, embeddingMode: 'local', signal })
    assert.deepEqual(vectorRow(), neuralBefore, 'offline hash fallback never destroys the neural vector')

    database.query("UPDATE chunk_embeddings SET embeddingJson = 'broken' WHERE chunkId = ?").run(chunk.id)
    beforeEmbedding = () => database.query("UPDATE chunk_embeddings SET embeddingJson = '[1,0]' WHERE chunkId = ?").run(chunk.id)
    await index.clearCache({ signal })
    await index.searchHybrid({ query: 'island memory', limit: 4, embeddingMode: 'local', signal })
    assert.deepEqual(vectorRow(), neuralBefore, 'read repair cannot overwrite a concurrent successful embedding upgrade')
    beforeEmbedding = undefined
    for (const raw of ['[]', '[1e999]', '["1"]', 'null']) assert.equal(knowledgeModule.parseKnowledgeEmbedding(raw), null)
    assert.equal(knowledgeModule.knowledgeCosineSimilarity([1, 0], [1]), 0, 'partial vectors cannot be compared')
    assert.equal(knowledgeModule.knowledgeCosineSimilarity([NaN], [1]), 0)

    database.query("UPDATE knowledge_chunks SET createdAt = 'invalid' WHERE id = ?").run(chunk.id)
    await index.clearCache({ signal })
    await assert.rejects(
      index.searchHybrid({
        query: 'island memory migration',
        limit: 4,
        embeddingMode: 'local',
        signal,
      }),
      knowledgeModule.KnowledgeHybridIndexDataError,
      'invalid persisted vector candidates are rejected at the target boundary',
    )
    database.query('UPDATE knowledge_chunks SET createdAt = ? WHERE id = ?').run(now, chunk.id)

    const cancellation = new AbortController()
    cancellation.abort()
    await assert.rejects(
      index.searchHybrid({
        query: 'island memory migration',
        limit: 4,
        embeddingMode: 'local',
        signal: cancellation.signal,
      }),
      knowledgeModule.KnowledgeHybridIndexCancelledError,
      'cancelled hybrid searches do not begin target storage or embedding work',
    )

    let finishProviderEmbedding
    const embeddingCancellation = new AbortController()
    const cancellableEmbedding = knowledgeModule.createKnowledgeQueryEmbeddingUseCase({
      async embedWithOnnx() {
        return null
      },
      async embedWithProvider(input) {
        assert.equal(input.signal, embeddingCancellation.signal)
        return new Promise((resolve) => {
          finishProviderEmbedding = resolve
        })
      },
      async notifyProviderUnsupported() {},
    })
    const pendingEmbedding = cancellableEmbedding.resolve({
      query: 'cancel provider embedding',
      availableSources: ['provider'],
      embeddingMode: 'provider',
      provider: { id: 'provider-for-cancellation' },
      providerConfigured: true,
      providerSupportsEmbeddings: true,
      signal: embeddingCancellation.signal,
    })
    embeddingCancellation.abort()
    await assert.rejects(
      pendingEmbedding,
      knowledgeModule.KnowledgeQueryEmbeddingCancelledError,
      'query-embedding cancellation propagates into a pending provider adapter',
    )
    finishProviderEmbedding([1])

    await index.deleteDocumentEmbeddings(document.id, { signal })
    assert.equal(
      database.query('SELECT chunkId FROM chunk_embeddings WHERE chunkId = ?').get(chunk.id),
      null,
      'target index deletion removes document vectors and invalidates cached retrieval',
    )

    await index.synchronize(document, [chunk], { signal })
    await index.searchHybrid({
      query: 'island memory migration',
      limit: 4,
      embeddingMode: 'local',
      signal,
    })
    assert.ok(database.query('SELECT key FROM rag_query_cache').get(), 'hybrid retrieval repopulates the target cache')
    await index.clearEmbeddings({ signal })
    assert.equal(database.query('SELECT chunkId FROM chunk_embeddings').get(), null)
    assert.equal(
      database.query('SELECT key FROM rag_query_cache').get(),
      null,
      'clearing all target vectors invalidates cached hybrid results in the same transaction',
    )

    const searchInput = { query: 'island memory migration', limit: 4, embeddingMode: 'local', signal }
    const replacementHitTimes = {}
    for (const cache of ['cold', 'warm']) {
      await repository.saveDocument(document, [chunk], { signal })
      await index.synchronize(document, [chunk], { signal })
      await index.clearCache({ signal })
      if (cache === 'warm') assert.equal((await index.searchHybrid(searchInput))[0].id, chunk.id)

      const before = await repository.loadSnapshot({ signal })
      const replacement = { ...before.chunks[0], title: 'Restored handbook', content: 'A replacement chapter.', lastHitAt: 1 }
      const callsBeforeSearch = embeddingCalls
      beforeMarkFtsHits = async (candidates) => {
        beforeMarkFtsHits = undefined
        assert.deepEqual(candidates.map(candidate => typeof candidate === 'string' ? candidate : candidate.id), [chunk.id])
        assert.equal(embeddingCalls - callsBeforeSearch, cache === 'cold' ? 1 : 0, `verified the ${cache} path before invalidation`)
        await repository.replaceSnapshot({ ...before, chunks: [replacement] }, { expectedSnapshots: [before], signal })
      }
      afterMarkFtsHits = async () => {
        afterMarkFtsHits = undefined
        const [stored] = (await repository.loadSnapshot({ signal })).chunks
        replacementHitTimes[cache] = stored.lastHitAt
      }
      const hits = await index.searchHybrid(searchInput)
      assert.equal(beforeMarkFtsHits, undefined, `${cache} search reached its hit writer after reading old candidates`)
      assert.equal(embeddingCalls - callsBeforeSearch, 1, 'a revoked warm cache refreshes the query once')
      assert.ok(hits.every(hit => hit.content === replacement.content), 'hybrid retrieval never returns the old source after attribution')
      const [stored] = (await repository.loadSnapshot({ signal })).chunks
      assert.equal(stored.content, replacement.content)
      if (hits.length) assert.ok(stored.lastHitAt > 1, 'only a fresh hit may be attributed to the replacement')
      else assert.equal(stored.lastHitAt, 1)
    }
    assert.deepEqual(replacementHitTimes, { cold: 1, warm: 1 }, 'delayed hybrid hits must not be attributed to a replacement chunk')
  } finally {
    database.close()
  }
}

async function testKnowledgePagedSearchSafety(knowledgeModule) {
  const database = new Database(':memory:')
  let cancellationTimer
  try {
    const storage = createBunSqliteProvider(database)
    const connection = await storage.get()
    const originalGetAll = connection.getAll
    let pages = []
    let afterPage
    connection.getAll = async (sql, parameters) => {
      const rows = await originalGetAll(sql, parameters)
      if (sql.includes('e.embeddingJson, e.source, e.model')) {
        pages.push(rows.map(row => row.id))
        afterPage?.(rows)
      }
      return rows
    }
    const clock = { now: () => 10_000 }
    const repository = knowledgeModule.createSqliteKnowledgeRepository(storage, { clock })
    let embeddingCalls = 0
    let onnxCalls = 0
    const dependencies = {
      repository, clock, cacheTtlMs: 0,
      providerCacheKey: () => 'paged-test-provider',
      resolveProviderEmbeddingState: () => ({ configured: true, supportsEmbeddings: true }),
      queryEmbedding: knowledgeModule.createKnowledgeQueryEmbeddingUseCase({
        embedWithOnnx: async () => { onnxCalls += 1; return { embedding: [1, 0], model: 'paged-test' } },
        embedWithProvider: async () => { embeddingCalls += 1; return { embedding: [1, 0], model: 'paged-test' } },
        notifyProviderUnsupported: async () => {},
      }),
    }
    const index = knowledgeModule.createSqliteKnowledgeHybridIndex(storage, dependencies)
    const document = {
      schema: knowledgeModule.KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
      id: 'selected-notebook', title: 'Selected archive', mimeType: 'text/plain', size: 20_000,
      chunkCount: 260, status: 'ready', sourceUri: 'selected.txt', createdAt: clock.now(), updatedAt: clock.now(),
    }
    const chunks = Array.from({ length: 260 }, (_, ordinal) => ({
      schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA,
      id: `chunk-${String(ordinal).padStart(4, '0')}`, documentId: document.id, title: document.title,
      content: 'Residents kept disconnected notebooks and recorded archival observations.',
      ordinal, chunkIndex: 0, createdAt: clock.now(),
    }))
    const signal = new AbortController().signal
    await repository.saveDocument(document, chunks, { signal })
    await index.synchronize(document, chunks, { signal })
    const privateDocument = { ...document, id: 'other-notebook', title: 'Private archive', chunkCount: 1 }
    const privateChunk = { ...chunks[0], id: 'private-chunk', documentId: privateDocument.id, title: privateDocument.title }
    await repository.saveDocument(privateDocument, [privateChunk], { signal })
    await index.synchronize(privateDocument, [privateChunk], { signal })
    database.query("UPDATE chunk_embeddings SET embeddingJson = '[1,0]', dimension = 2, source = 'provider', model = 'paged-test', status = 'ready'").run()
    const input = { query: 'genesis rationale', limit: 5, embeddingMode: 'provider', provider: {}, signal,
      knowledgeScope: { ids: new Set([document.id]), terms: [] } }

    const ties = await index.searchHybrid(input)
    assert.deepEqual(ties.map(hit => hit.id), chunks.slice(0, 5).map(chunk => chunk.id),
      'equal vector scores and timestamps use stable IDs rather than insertion/page accidents')
    assert.equal(pages.flat().length, chunks.length)
    assert.ok(!pages.flat().includes(privateChunk.id), 'scope is applied to every vector page, not after candidate selection')

    const emptyCalls = embeddingCalls
    pages = []
    assert.deepEqual(await index.searchHybrid({ ...input, knowledgeScope: { ids: new Set(), terms: [] } }), [])
    assert.equal(embeddingCalls, emptyCalls, 'an empty selected corpus cannot authorize a provider query from another scope')
    assert.equal(pages.length, 0)

    database.query("UPDATE chunk_embeddings SET source = 'local', model = ?").run(knowledgeModule.KNOWLEDGE_LOCAL_HASH_MODEL_ID)
    database.query("UPDATE chunk_embeddings SET source = 'onnx', model = 'paged-test' WHERE chunkId = ?").run(chunks.at(-1).id)
    const local = await index.searchHybrid({ ...input, embeddingMode: 'local', localEmbeddingModelSource: 'bundled' })
    assert.deepEqual(local.map(hit => hit.id), [chunks.at(-1).id], 'ONNX source discovery also covers chunks beyond the first page')
    assert.equal(onnxCalls, 1)
    assert.equal(embeddingCalls, emptyCalls, 'a local query does not dispatch a provider embedding')
    database.query("UPDATE chunk_embeddings SET source = 'provider', model = 'paged-test'").run()

    const cachedIndex = knowledgeModule.createSqliteKnowledgeHybridIndex(storage, { ...dependencies, cacheTtlMs: 1_000 })
    await cachedIndex.searchHybrid(input)
    database.query("UPDATE rag_query_cache SET key = REPLACE(key, 'knowledge-hybrid-v4', 'knowledge-hybrid-v3')").run()
    const callsBeforeOldCache = embeddingCalls
    await cachedIndex.searchHybrid(input)
    assert.equal(embeddingCalls, callsBeforeOldCache + 1, 'cache entries from the old truncated coverage policy are not reused')
    await index.clearCache({ signal })

    const append = () => {
      database.query('INSERT INTO knowledge_chunks (id, documentId, title, content, ordinal, chunkIndex, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('zz-appended', document.id, document.title, chunks[0].content, 260, 0, clock.now())
      database.query("INSERT INTO chunk_embeddings (chunkId, embeddingJson, dimension, source, model, updatedAt, status) VALUES ('zz-appended', '[1,0]', 2, 'provider', 'paged-test', 10000, 'ready')").run()
    }
    pages = []
    afterPage = () => { afterPage = undefined; append() }
    await index.searchHybrid(input)
    assert.equal(pages.flat().length, chunks.length, 'an appended key above the captured boundary waits until the next query')
    assert.ok(!pages.flat().includes('zz-appended'))
    database.query("DELETE FROM knowledge_chunks WHERE id = 'zz-appended'").run()

    // Mutate canonical/derived rows after a page is read but before its repair
    // transaction. This exercises the actual paged read/commit boundary.
    database.query("UPDATE chunk_embeddings SET embeddingJson = 'malformed' WHERE chunkId IN ('chunk-0003', 'chunk-0004')").run()
    afterPage = () => {
      afterPage = undefined
      database.query("DELETE FROM knowledge_chunks WHERE id IN ('chunk-0000', 'chunk-0003')").run()
      database.query("UPDATE knowledge_chunks SET content = 'Replacement content' WHERE id = 'chunk-0001'").run()
      database.query("UPDATE chunk_embeddings SET embeddingJson = '[0,1]' WHERE chunkId = 'chunk-0004'").run()
    }
    const afterChange = await index.searchHybrid(input)
    assert.ok(afterChange.length > 0, 'one stale source must not discard the remaining valid candidates')
    assert.ok(afterChange.every(hit => !['chunk-0000', 'chunk-0001', 'chunk-0003'].includes(hit.id)),
      'fresh results discard deleted/replaced source snapshots from earlier pages')
    assert.equal(database.query("SELECT chunkId FROM chunk_embeddings WHERE chunkId = 'chunk-0003'").get(), null,
      'page-local repair cannot resurrect a source deleted after its page was read')
    assert.deepEqual(database.query("SELECT embeddingJson, source, model FROM chunk_embeddings WHERE chunkId = 'chunk-0004'").get(),
      { embeddingJson: '[0,1]', source: 'provider', model: 'paged-test' },
      'page-local repair preserves a concurrent successful vector upgrade')

    const cancelled = new AbortController()
    pages = []
    afterPage = () => {
      afterPage = undefined
      cancellationTimer = setTimeout(() => cancelled.abort(), 0)
    }
    await assert.rejects(index.searchHybrid({ ...input, signal: cancelled.signal }),
      knowledgeModule.KnowledgeHybridIndexCancelledError,
      'a real event-loop cancellation is processed between pages even with synchronous SQLite underneath')
    assert.equal(pages.length, 1, 'cancellation prevents reading the next vector page')
    assert.equal(database.query('SELECT COUNT(*) AS count FROM rag_query_cache').get().count, 0)

    database.query("INSERT INTO knowledge_chunks (id, documentId, title, content, ordinal, createdAt) VALUES ('zz-invalid ', ?, 'Malformed key', 'Invalid persisted cursor', 300, 10000)").run(document.id)
    await assert.rejects(index.searchHybrid(input), knowledgeModule.KnowledgeHybridIndexDataError,
      'paging fails closed instead of trimming a persisted key into a skipped/repeated cursor')
  } finally {
    clearTimeout(cancellationTimer)
    database.close()
  }
}

async function testKnowledgeIndexWriteIsolation(knowledgeModule) {
  const database = new Database(':memory:')
  try {
    const storage = createBunSqliteProvider(database)
    // Deliberately fixed: same-millisecond jobs cannot use timestamps as identity.
    const clock = { now: () => 10_000 }
    const repository = knowledgeModule.createSqliteKnowledgeRepository(storage, {
      clock, ids: { next: (prefix) => `${prefix}-write-isolation` },
    })
    const document = {
      schema: knowledgeModule.KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
      id: 'delayed-document', title: 'Delayed embeddings', mimeType: 'text/plain', size: 32,
      chunkCount: 1, status: 'ready', createdAt: 10_000, updatedAt: 10_000,
    }
    const chunk = {
      schema: knowledgeModule.KNOWLEDGE_CHUNK_RECORD_SCHEMA,
      id: 'delayed-chunk', documentId: document.id, title: document.title,
      content: 'Original private knowledge content.', ordinal: 0, createdAt: 10_000,
    }
    const signal = new AbortController().signal
    let dispatched
    let providerCalls = 0
    const dependencies = {
      repository, clock,
      queryEmbedding: { resolve: async () => ({ embedding: [1, 0], source: 'provider', model: 'test' }) },
      resolveProviderEmbeddingState: () => ({ configured: true, supportsEmbeddings: true }),
      embedWithProvider: () => new Promise((resolve, reject) => {
        providerCalls += 1
        dispatched({ resolve, reject })
      }),
    }
    const index = knowledgeModule.createSqliteKnowledgeHybridIndex(storage, dependencies)
    async function reset() {
      await repository.saveDocument(document, [chunk], { signal })
      await index.clearEmbeddings({ signal })
      await index.synchronizeEmbeddings([chunk], { embeddingMode: 'local', localEmbeddingModelSource: 'none', signal })
    }
    async function startUpgrade(target = index, cancellation = signal) {
      const started = new Promise((resolve) => { dispatched = resolve })
      const completion = target.upgradeProviderEmbeddings([chunk], { provider: { id: 'test' }, signal: cancellation })
      const request = await started
      return { ...request, completion }
    }
    const vectors = () => database.query('SELECT * FROM chunk_embeddings ORDER BY chunkId').all()
    const jobs = () => database.query('SELECT * FROM embedding_jobs ORDER BY id').all()

    await reset()
    const deleted = await startUpgrade()
    await index.deleteDocumentEmbeddings(document.id, { signal })
    await repository.deleteDocument(document.id, { signal })
    deleted.resolve({ embedding: [1, 0], model: 'deleted-model' })
    const deletedResult = await deleted.completion
    assert.deepEqual(vectors(), [], 'a delayed provider result cannot resurrect a deleted document vector')
    assert.deepEqual(jobs(), [], 'a delayed provider result cannot resurrect deleted job records')
    assert.equal(deletedResult.succeeded, 0)
    assert.equal(deletedResult.discarded, 1, 'discarded work is not reported as a successful upgrade')

    const callsBeforeMissing = providerCalls
    const missing = await index.upgradeProviderEmbeddings([chunk], { provider: { id: 'test' }, signal })
    assert.equal(providerCalls, callsBeforeMissing, 'missing source content is rejected before a provider call')
    assert.equal(missing.attempted, 0)

    await reset()
    const replaced = await startUpgrade()
    const replacement = { ...chunk, content: 'Replacement knowledge has different evidence.' }
    await repository.saveDocument(document, [replacement], { signal })
    await index.synchronizeEmbeddings([replacement], { embeddingMode: 'local', localEmbeddingModelSource: 'none', signal })
    const replacementVector = vectors()
    replaced.resolve({ embedding: [1, 0], model: 'stale-content-model' })
    assert.equal((await replaced.completion).discarded, 1)
    assert.deepEqual(vectors(), replacementVector, 'late output for replaced content cannot overwrite its current vector')
    assert.deepEqual(jobs(), [], 'superseded source jobs do not remain falsely running')

    await reset()
    const older = await startUpgrade()
    const otherIndex = knowledgeModule.createSqliteKnowledgeHybridIndex(storage, dependencies)
    const newer = await startUpgrade(otherIndex)
    newer.resolve({ embedding: [0, 1], model: 'newer-model' })
    assert.equal((await newer.completion).succeeded, 1)
    const committedVector = vectors()
    const committedJob = jobs()
    older.resolve({ embedding: [1, 0], model: 'older-model' })
    assert.equal((await older.completion).discarded, 1)
    assert.deepEqual(vectors(), committedVector, 'latest admitted upgrade wins across index instances at the same timestamp')
    assert.deepEqual(jobs(), committedJob, 'old completion cannot overwrite the current durable receipt')

    const cancellation = new AbortController()
    const cancelled = await startUpgrade(index, cancellation.signal)
    const latest = await startUpgrade(otherIndex)
    latest.resolve({ embedding: [1, 1], model: 'latest-model' })
    await latest.completion
    const latestJob = jobs()
    cancellation.abort()
    assert.equal((await cancelled.completion).status, 'cancelled')
    assert.deepEqual(jobs(), latestJob, 'cancelling an old request cannot cancel a newer successful job')
    cancelled.resolve({ embedding: [1, 0], model: 'cancelled-model' })

    const failed = await startUpgrade()
    await index.clearEmbeddings({ signal })
    failed.reject(new Error('late network failure'))
    await failed.completion
    assert.deepEqual(jobs(), [], 'a late error cannot recreate a cleared job')
    assert.deepEqual(vectors(), [], 'a cleared index remains clear after an old request settles')

    await reset()
    let localStarted
    let finishLocal
    const localReady = new Promise((resolve) => { localStarted = resolve })
    const localIndex = knowledgeModule.createSqliteKnowledgeHybridIndex(storage, {
      ...dependencies,
      resolveOnnxEmbeddingPort: () => ({
        model: 'local-test',
        embed: () => new Promise((resolve) => { finishLocal = resolve; localStarted() }),
      }),
    })
    const localPending = localIndex.synchronizeEmbeddings([chunk], { embeddingMode: 'local', signal })
    await localReady
    await index.deleteDocumentEmbeddings(document.id, { signal })
    await repository.deleteDocument(document.id, { signal })
    finishLocal([1, 0])
    await localPending
    assert.deepEqual(vectors(), [], 'late local inference cannot recreate a deleted source vector either')

    await reset()
    await index.clearEmbeddings({ signal })
    let queryStarted
    let finishQuery
    const queryReady = new Promise((resolve) => { queryStarted = resolve })
    const delayedSearch = knowledgeModule.createSqliteKnowledgeHybridIndex(storage, {
      ...dependencies,
      queryEmbedding: { resolve: () => new Promise((resolve) => { finishQuery = resolve; queryStarted() }) },
    })
    const readPending = delayedSearch.searchHybrid({ query: 'private knowledge', limit: 5, embeddingMode: 'local', signal })
    await queryReady
    await index.deleteDocumentEmbeddings(document.id, { signal })
    await repository.deleteDocument(document.id, { signal })
    finishQuery({
      embedding: knowledgeModule.createLocalKnowledgeEmbedding('private knowledge'),
      source: 'local', model: knowledgeModule.KNOWLEDGE_LOCAL_HASH_MODEL_ID,
    })
    await readPending
    assert.deepEqual(vectors(), [], 'read repair cannot insert a vector after source deletion')
    assert.equal(database.query('SELECT COUNT(*) AS count FROM rag_query_cache').get().count, 0,
      'an in-flight search cannot persist deleted source text back into the result cache')

    await reset()
    const cached = await index.searchHybrid({ query: 'private knowledge', limit: 5, embeddingMode: 'local', signal })
    assert.equal(cached.length, 1)
    await repository.saveDocument(document, [replacement], { signal })
    const afterReplacement = await index.searchHybrid({ query: 'private knowledge', limit: 5, embeddingMode: 'local', signal })
    assert.ok(afterReplacement.every((hit) => hit.content !== chunk.content),
      'cache reads reject content that no longer matches the canonical source')

    await reset()
    const ready = await startUpgrade()
    ready.resolve({ embedding: [1, 0], model: 'original-content-model' })
    await ready.completion
    await index.searchHybrid({ query: 'private knowledge', limit: 5, embeddingMode: 'local', signal })
    const beforeRollback = { vectors: vectors(), jobs: jobs(), cache: database.query('SELECT * FROM rag_query_cache').all() }
    await assert.rejects((await storage.get()).transaction(async (transaction) => {
      await transaction.run('DELETE FROM knowledge_chunks WHERE id = ?', [chunk.id])
      throw new Error('rollback canonical deletion')
    }), /rollback canonical deletion/)
    assert.deepEqual({ vectors: vectors(), jobs: jobs(), cache: database.query('SELECT * FROM rag_query_cache').all() }, beforeRollback,
      'rolling back source deletion preserves all associated derivative state')
    await repository.saveDocument(document, [replacement], { signal })
    assert.deepEqual(vectors(), [], 'canonical replacement invalidates a previously valid vector for different content')
    assert.deepEqual(jobs(), [], 'canonical replacement removes the old content job receipt')
    assert.equal(database.query('SELECT COUNT(*) AS count FROM rag_query_cache').get().count, 0,
      'canonical replacement invalidates cached evidence in the same transaction')

    // Re-create a v2 index with an orphan to exercise the actual v3 upgrade,
    // including failure after DDL/cleanup but before the migration commits.
    for (const { name } of database.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_hybrid_%'").all()) {
      database.exec(`DROP TRIGGER ${name}`)
    }
    database.exec('DROP TABLE knowledge_hybrid_cache_state')
    database.query('DELETE FROM platform_schema_migrations WHERE scope = ? AND version >= ?').run('knowledge-hybrid-index', 3)
    database.exec("INSERT INTO chunk_embeddings VALUES ('orphan', '[1,0]', 2, 'provider', 'old-model', 10000, 'ready', NULL)")
    database.exec("INSERT INTO embedding_jobs VALUES ('embed-orphan', 'orphan', 'running', 'provider', NULL, 10000)")
    const sourceSnapshot = await repository.loadSnapshot()
    let failMigration = true
    const migrationFailure = new Error('index lifecycle migration failed')
    const migratingIndex = knowledgeModule.createSqliteKnowledgeHybridIndex({
      async get() {
        const value = await storage.get()
        return {
          ...value,
          transaction: (work) => value.transaction((transaction) => work({
            ...transaction,
            async exec(sql) {
              await transaction.exec(sql)
              if (failMigration && sql.includes('knowledge_hybrid_source_delete')) throw migrationFailure
            },
          })),
        }
      },
    }, dependencies)
    await assert.rejects(migratingIndex.clearCache(), (error) => error === migrationFailure)
    assert.equal(vectors()[0].chunkId, 'orphan', 'failed migration rolls back derivative cleanup')
    assert.equal(jobs()[0].chunkId, 'orphan', 'failed migration also rolls back job cleanup')
    assert.equal(database.query("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_hybrid_%'").get().count, 0,
      'failed migration rolls back its trigger definitions')
    assert.equal(database.query('SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?').get('knowledge-hybrid-index', 3), null)
    failMigration = false
    await migratingIndex.clearCache()
    assert.deepEqual(vectors(), [], 'retry removes only orphaned vectors')
    assert.deepEqual(jobs(), [], 'retry removes only orphaned jobs')
    assert.deepEqual(await repository.loadSnapshot(), sourceSnapshot, 'the migration never changes canonical documents or memories')
    assert.equal(database.query('SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?').get('knowledge-hybrid-index', 3).version, 3)
  } finally {
    database.close()
  }
}

function testKnowledgeReranking(knowledgeModule) {
  const same = { title: 'Evidence', content: 'alpha beta evidence', chunkIndex: 0, createdAt: 0 }
  for (const scores of [
    [{ ftsScore: -10 }, { ftsScore: -1 }],
    [{ ftsScore: -2e-6 }, { ftsScore: -1e-6 }],
    [{ score: 0.9 }, { score: 0.1 }],
  ]) {
    assert.deepEqual(knowledgeModule.rerankKnowledgeSources('alpha beta', [
      { ...same, id: 'strong', ...scores[0] },
      { ...same, id: 'weak', ...scores[1] },
    ], 2).map(source => source.id), ['strong', 'weak'],
    'raw negative BM25 and higher-is-better relevance both preserve their ordering')
  }
  const fused = knowledgeModule.fuseHybridKnowledgeCandidates(
    [{ ...same, id: 'strong', score: -2e-6 }, { ...same, id: 'weak', score: -1e-6 }],
    [{ ...same, id: 'strong', vectorScore: 0.9 }, { ...same, id: 'weak', vectorScore: 0.1 }],
    'hybrid',
  )
  assert.equal(fused[0].ftsScore, -2e-6, 'fusion preserves raw SQLite scores for provenance')
  assert.ok(fused[0].score > fused[1].score, 'fusion does not invert lexical relevance')
  assert.deepEqual(knowledgeModule.rerankKnowledgeSources('alpha beta', fused, 2).map(source => source.id),
    ['strong', 'weak'], 'reranking preserves fused relevance instead of ignoring the vector signal')
  const reranked = knowledgeModule.rerankKnowledgeSources('alpha beta', [
    { id: 'old', title: 'Old', content: 'gamma delta', score: 0.9, chunkIndex: 10 },
    { id: 'match', title: 'Alpha', content: 'alpha beta beta', score: 0.2, chunkIndex: 0 },
  ], 2)
  assert.deepEqual(
    reranked.map((source) => source.id),
    ['match', 'old'],
    'the target reranker preserves local token-overlap and chunk-position ordering',
  )
  assert.ok(
    reranked.every((source) => source.score === source.similarityScore),
    'the target reranker exposes one stable reranking score for downstream provenance',
  )
}

function testKnowledgeCandidateFusion(knowledgeModule) {
  const hybrid = knowledgeModule.fuseHybridKnowledgeCandidates(
    [{ id: 'shared', score: -1, sourceReason: 'fts' }],
    [
      { id: 'shared', score: 0.8, vectorScore: 0.8, sourceReason: 'vector' },
      { id: 'vector-only', score: 0.4 },
    ],
    'hybrid',
  )
  assert.equal(hybrid[0].sourceReason, 'fts', 'FTS provenance remains primary for a duplicate hybrid candidate')
  assert.equal(hybrid[0].ftsScore, -1, 'raw BM25 remains attributable to SQLite')
  assert.equal(hybrid[0].score, 0.8 * 0.62 + 1 * 0.38)
  assert.equal(hybrid[1].retrievalMode, 'vector')

  const lexical = [{ id: 'shared', score: -1 }, { id: 'fts-only', score: -1 }]
  const missingModality = knowledgeModule.fuseHybridKnowledgeCandidates(lexical,
    [{ id: 'shared', vectorScore: 0.01 }, { id: 'vector-only', vectorScore: 0.8 }], 'hybrid')
  const byId = new Map(missingModality.map(row => [row.id, row]))
  assert.equal(byId.get('fts-only').score, 0.38, 'An absent vector is zero evidence, not a full-weight FTS bonus')
  assert.equal(byId.get('shared').score, 0.38 + 0.01 * 0.62, 'Shared candidates keep the existing 62/38 formula')
  assert.ok(byId.get('shared').score > byId.get('fts-only').score, 'Adding positive vector evidence cannot reduce an otherwise equal lexical candidate')
  assert.equal(byId.get('vector-only').score, 0.8 * 0.62, 'A missing lexical match also contributes zero')
  assert.equal(byId.get('fts-only').ftsScore, -1)
  assert.equal(byId.get('fts-only').retrievalMode, 'fts', 'Missing modalities do not invent provenance')
  assert.equal(knowledgeModule.fuseHybridKnowledgeCandidates(lexical, [], 'hybrid')[0].score, 1,
    'When the entire vector channel is unavailable, retain the existing FTS fallback scale')
  assert.equal(knowledgeModule.fuseHybridKnowledgeCandidates(lexical, [], 'fts')[0].score, 1,
    'Explicit FTS retrieval is unchanged')

  const agentic = knowledgeModule.mergeAgenticKnowledgeCandidates([
    [{ id: 'first', chunkId: 'shared-chunk', score: 0.4, sourceReason: 'raptor' }],
    [{ id: 'second', chunkId: 'shared-chunk', score: 0.9, sourceReason: 'graph' }],
    [{ id: 'third', chunkId: 'shared-chunk', score: 0.9, sourceReason: 'colbert' }],
  ])
  assert.equal(agentic.length, 1)
  assert.equal(agentic[0].id, 'second', 'only a strictly higher score replaces an existing agentic candidate')
  assert.equal(agentic[0].sourceReason, 'raptor+graph')
}

async function testKnowledgeContextRetriever(knowledgeModule) {
  let capturedConversation
  let capturedMessage
  let capturedSignal
  const retrievalController = new AbortController()
  const retriever = knowledgeModule.createKnowledgeContextRetriever({
    port: knowledgeModule.createConversationContextRetrievalPort({
      conversation: {
        id: 'legacy-context-conversation',
        messages: [{ id: 'legacy-context-message', role: 'user', content: 'What do my notes say?' }],
      },
      retrieveContext: async (conversation, message, options) => {
        capturedConversation = conversation
        capturedMessage = message
        capturedSignal = options.signal
        return {
          prompt: 'Use the local notes when relevant.',
          sources: [{
            id: 'knowledge-note-1',
            type: 'knowledge',
            title: 'Local notes',
            sourceUri: 'notes.md',
            score: 0.91,
            content: 'The local note content.',
          }],
        }
      },
    }),
  })
  const result = await retriever.retrieve({
    conversationId: 'legacy-context-conversation',
    requestMessageId: 'legacy-context-message',
    requestText: 'What do my notes say?',
  }, { signal: retrievalController.signal })

  assert.equal(capturedConversation.id, 'legacy-context-conversation')
  assert.equal(capturedMessage.id, 'legacy-context-message')
  assert.equal(capturedSignal, retrievalController.signal, 'the target port receives the exact run cancellation signal')
  assert.deepEqual(result, {
    providerContext: 'Use the local notes when relevant.',
    citations: [{
      id: 'knowledge-note-1',
      type: 'knowledge',
      title: 'Local notes',
      score: 0.91,
    }],
    sources: [{
      id: 'knowledge-note-1',
      kind: 'knowledge',
      title: 'Local notes',
      sourceUri: 'notes.md',
      score: 0.91,
    }],
  })

  let finishLegacyRetrieval
  let cancellationSignal
  let cancellationListenerFired = false
  const pendingRetriever = knowledgeModule.createKnowledgeContextRetriever({
    port: knowledgeModule.createConversationContextRetrievalPort({
      conversation: {
        id: 'legacy-context-cancellation',
        messages: [{ id: 'legacy-context-cancellation-message', role: 'user', content: 'Cancel retrieval.' }],
      },
      retrieveContext: async (_conversation, _message, options) => {
        cancellationSignal = options.signal
        return new Promise((resolve, reject) => {
          finishLegacyRetrieval = resolve
          options.signal.addEventListener('abort', () => {
            cancellationListenerFired = true
            const error = new Error('Underlying context retrieval aborted.')
            error.name = 'AbortError'
            reject(error)
          }, { once: true })
        })
      },
    }),
  })
  const controller = new AbortController()
  const pending = pendingRetriever.retrieve({
    conversationId: 'legacy-context-cancellation',
    requestMessageId: 'legacy-context-cancellation-message',
    requestText: 'Cancel retrieval.',
  }, { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /cancelled/i, 'the target retriever releases the run when its signal aborts')
  assert.equal(cancellationSignal, controller.signal, 'the underlying retrieval receives the same cancellation signal')
  assert.equal(cancellationListenerFired, true, 'the underlying retrieval observes cancellation')
  finishLegacyRetrieval?.({ prompt: '', sources: [] })

  const invalidPortRetriever = knowledgeModule.createKnowledgeContextRetriever({
    port: {
      async retrieve() {
        return { prompt: 'Unvalidated', sources: 'not-an-array' }
      },
    },
  })
  await assert.rejects(
    invalidPortRetriever.retrieve({
      conversationId: 'invalid-context',
      requestText: 'Reject invalid retrieval data.',
    }, { signal: new AbortController().signal }),
    /invalid result/i,
    'the target retriever rejects malformed port data before it reaches a context snapshot',
  )
}

async function testSqliteConnectionTransactions() {
  const { transformTypeScriptModule } = require('./node-ts-support')
  const filename = path.join(__dirname, '..', 'src/platform/storage/expoSqliteDatabase.ts')
  const compiled = transformTypeScriptModule(fs.readFileSync(filename, 'utf8'), filename)

  for (const web of [false, true]) {
    const connections = []
    let failInitialization = false
    let omitTransactions = false
    let exclusiveConnections = 0
    const initializationFailure = new Error('SQLite initialization failed')

    function connection(database = new Database(':memory:')) {
      // Expo opens a distinct connection for withExclusiveTransactionAsync;
      // connection-local PRAGMAs are not inherited from the configured parent.
      database.exec('PRAGMA foreign_keys = OFF')
      const state = { database, closed: false }
      connections.push(state)
      const native = {
        async execAsync(sql) {
          if (failInitialization && sql.includes('journal_mode')) {
            failInitialization = false
            throw initializationFailure
          }
          database.exec(sql)
        },
        async runAsync(sql, ...parameters) {
          const result = database.query(sql).run(...parameters)
          return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
        },
        async getFirstAsync(sql, ...parameters) { return database.query(sql).get(...parameters) ?? null },
        async getAllAsync(sql, ...parameters) { return database.query(sql).all(...parameters) },
        async closeAsync() { database.close(); state.closed = true },
        async withTransactionAsync(work) {
          try {
            await native.execAsync('BEGIN')
            await work()
            await native.execAsync('COMMIT')
          } catch (error) {
            await native.execAsync('ROLLBACK')
            throw error
          }
        },
        async withExclusiveTransactionAsync(work) {
          exclusiveConnections += 1
          const separate = connection(Database.deserialize(database.serialize()))
          try { await separate.withTransactionAsync(() => work(separate)) }
          finally { await separate.closeAsync() }
        },
      }
      if (omitTransactions) delete native.withTransactionAsync
      return native
    }

    const module = { exports: {} }
    new Function('require', 'module', 'exports', 'document', compiled)(
      (name) => {
        assert.equal(name, 'expo-sqlite')
        return { openDatabaseAsync: async () => connection() }
      }, module, module.exports, web ? {} : undefined,
    )
    const { createExpoSqliteDatabaseProvider, scheduleSqliteDatabaseOperation } = module.exports
    const databaseName = `connection-policy-${web ? 'web' : 'native'}`

    try {
      const provider = createExpoSqliteDatabaseProvider({ databaseName })
      const database = await provider.get()
      const foreignKeys = await database.transaction((transaction) => transaction.getFirst('PRAGMA foreign_keys'))
      assert.equal(foreignKeys.foreign_keys, 1,
        `${web ? 'web' : 'native'} transactions enforce the initialized connection's foreign keys`)
      assert.equal((await database.transaction((transaction) => transaction.getFirst('PRAGMA synchronous'))).synchronous, 2,
        'authoritative journal commits keep FULL durability rather than silently inheriting WAL/NORMAL')
      assert.equal(exclusiveConnections, 0, 'transactions do not open an unconfigured connection')
      await database.exec(`
        CREATE TABLE parents (id TEXT PRIMARY KEY);
        CREATE TABLE children (id TEXT PRIMARY KEY, parentId TEXT REFERENCES parents(id) ON DELETE CASCADE);
      `)
      await database.transaction(async (transaction) => {
        await transaction.run('INSERT INTO parents VALUES (?)', ['parent'])
        await transaction.run('INSERT INTO children VALUES (?, ?)', ['child', 'parent'])
      })
      await database.transaction((transaction) => transaction.run('DELETE FROM parents'))
      assert.equal((await database.getFirst('SELECT COUNT(*) AS count FROM children')).count, 0,
        'transactional deletion cascades to dependent records')

      await assert.rejects(database.transaction(async (transaction) => {
        await transaction.run('INSERT INTO parents VALUES (?)', ['rolled-back'])
        await transaction.run('INSERT INTO children VALUES (?, ?)', ['orphan', 'missing'])
      }), /FOREIGN KEY constraint failed/i)
      assert.equal((await database.getFirst('SELECT COUNT(*) AS count FROM parents')).count, 0,
        'a failed child insert rolls back earlier writes')

      await assert.rejects(database.transaction(async (transaction) => {
        await transaction.exec('PRAGMA defer_foreign_keys = ON')
        await transaction.run('INSERT INTO children VALUES (?, ?)', ['commit-orphan', 'missing'])
      }), /FOREIGN KEY constraint failed/i, 'deferred constraint failure rejects the commit')
      assert.equal((await database.getFirst('SELECT COUNT(*) AS count FROM children')).count, 0,
        'failed commits roll back rather than exposing partial records')

      let entered
      let finish
      const enteredTransaction = new Promise((resolve) => { entered = resolve })
      const finishTransaction = new Promise((resolve) => { finish = resolve })
      const failure = new Error('interrupted work')
      const pending = database.transaction(async (transaction) => {
        await transaction.run('INSERT INTO parents VALUES (?)', ['uncommitted'])
        entered()
        await finishTransaction
        throw failure
      })
      const rejected = assert.rejects(pending, (error) => error === failure)
      await enteredTransaction
      let readCompleted = false
      let siblingCompleted = false
      const read = database.getFirst('SELECT COUNT(*) AS count FROM parents').then((value) => {
        readCompleted = true
        return value
      })
      const sibling = scheduleSqliteDatabaseOperation(databaseName, async () => { siblingCompleted = true })
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(readCompleted, false, 'queued reads cannot join another asynchronous transaction')
      assert.equal(siblingCompleted, false, 'independent adapters sharing the file respect the transaction queue')
      finish()
      await rejected
      assert.equal((await read).count, 0, 'queued reads observe the rollback, not uncommitted work')
      await sibling
      assert.equal(await database.transaction(async () => 'recovered'), 'recovered', 'failure releases the queue')

      failInitialization = true
      const retryProvider = createExpoSqliteDatabaseProvider({ databaseName: `${databaseName}-retry` })
      await assert.rejects(retryProvider.get(), (error) => error === initializationFailure)
      assert.equal(connections.at(-1).closed, true, 'failed initialization closes its unused native handle')
      assert.equal((await (await retryProvider.get()).getFirst('PRAGMA foreign_keys')).foreign_keys, 1,
        'initialization retries on a freshly configured connection')

      omitTransactions = true
      const unsupported = await createExpoSqliteDatabaseProvider({ databaseName: `${databaseName}-unsupported` }).get()
      let workStarted = false
      await assert.rejects(unsupported.transaction(async () => { workStarted = true }))
      assert.equal(workStarted, false, 'missing transaction support fails before any application write')
    } finally {
      for (const { database, closed } of connections) if (!closed) database.close()
    }
  }
}

function testSqliteWebPersistenceContract() {
  const storageSource = fs.readFileSync(
    path.join(__dirname, '..', 'src/platform/storage/expoSqliteDatabase.ts'),
    'utf8',
  )
  const metroSource = fs.readFileSync(path.join(__dirname, '..', 'metro.config.js'), 'utf8')
  const knowledgeRepositorySource = fs.readFileSync(
    path.join(__dirname, '..', 'src/modules/knowledge/adapters/sqliteKnowledgeRepository.ts'),
    'utf8',
  )
  assert.doesNotMatch(storageSource, /createSqliteWebFallbackDatabase/, 'web cannot restore no-op SQLite persistence')
  assert.match(storageSource, /await database\.withTransactionAsync/, 'native and web use real transactions on the initialized connection')
  assert.doesNotMatch(storageSource, /\.withExclusiveTransactionAsync\(/, 'transactions cannot silently switch to an unconfigured connection')
  assert.match(metroSource, /assetExts[^\n]*'wasm'/, 'Metro includes the Expo SQLite wasm asset')
  assert.match(metroSource, /Cross-Origin-Embedder-Policy['"], ['"]credentialless/, 'Metro emits the Expo SQLite COEP header')
  assert.match(metroSource, /Cross-Origin-Opener-Policy['"], ['"]same-origin/, 'Metro emits the Expo SQLite COOP header')
  assert.match(knowledgeRepositorySource, /sqlite_compileoption_used\('ENABLE_FTS5'\)/, 'knowledge persistence detects the concrete SQLite FTS5 capability')
  assert.match(knowledgeRepositorySource, /CREATE TABLE IF NOT EXISTS knowledge_fts/, 'web SQLite retains a persistent plain search-table fallback')
  assert.match(knowledgeRepositorySource, /LOWER\(knowledge_fts\.content\) LIKE \?/, 'web SQLite search avoids unsupported FTS5 MATCH and bm25 calls')
}

function testWorkspacePolicy(workspaceModule) {
  assert.equal(workspaceModule.resolveAgentToolModePolicy, undefined, 'Workspaces no longer owns tool execution authority')
  assert.equal(workspaceModule.annotateAgentToolManifest, undefined, 'Workspaces no longer annotates tool manifests')
  assert.equal(workspaceModule.filterAgentToolManifestsForMode, undefined, 'Workspaces no longer filters tool catalogs by product mode')
  assert.equal(workspaceModule.isAgentToolAvailableInMode, undefined, 'Workspaces no longer answers mode-scoped tool availability')
}

function testTavernSnapshotPolicy(workspaceModule) {
  const snapshot = workspaceModule.createEmptyTavernSnapshot(100)
  const updated = workspaceModule.upsertTavernCharacter(snapshot, { id: 'keeper', name: 'Keeper' }, 101)
  assert.equal(snapshot.characters.length, 0, 'Tavern target reducers do not mutate their input')
  assert.equal(updated.characters[0].id, 'keeper', 'Tavern target reducers own canonical production edits')
  assert.deepEqual(workspaceModule.tavernSnapshotCodec.parse(updated), updated, 'Tavern target codec admits canonical snapshots')
  assert.equal(workspaceModule.tavernSnapshotCodec.parse({ ...updated, unexpected: true }), undefined, 'Tavern target codec rejects corrupt persisted records')
  assert.equal(
    fs.existsSync(path.join(__dirname, '..', 'src/services/tavern/contracts.ts')),
    false,
    'the retired Tavern contract shim cannot be restored',
  )
  assert.equal(
    fs.existsSync(path.join(__dirname, '..', 'src/services/tavern.ts')),
    false,
    'the retired Tavern service facade cannot be restored',
  )
  const tavernBootstrapSource = fs.readFileSync(path.join(__dirname, '..', 'src/bootstrap/tavernWorkspace.ts'), 'utf8')
  const chatRunnerPath = path.join(__dirname, '..', 'src/services/chatRunner.ts')
  const assistantFinalizationBootstrapSource = fs.readFileSync(
    path.join(__dirname, '..', 'src/bootstrap/conversationAssistantFinalizationRuntime.ts'),
    'utf8',
  )
  for (const symbol of [
    'exportTavernCharacterCardV2',
    'importTavernCharacterCardV2',
    'exportTavernLorebookWorldInfo',
    'importTavernLorebookWorldInfo',
  ]) {
    assert.equal(typeof workspaceModule[symbol], 'function', `workspaces publicly own ${symbol}`)
  }
  for (const symbol of [
    'buildTavernTurnWritebackProposal',
    'applyTavernTurnWritebackProposal',
  ]) {
    assert.equal(typeof workspaceModule[symbol], 'function', `workspaces publicly own ${symbol}`)
  }
  for (const symbol of [
    'filterTavernSnapshotForExport',
    'buildTavernExportAudit',
    'buildTavernScopeDuplicateAudit',
    'createTavernPortableWorkspaceImportRuntime',
  ]) {
    assert.equal(typeof workspaceModule[symbol], 'function', `workspaces publicly own ${symbol}`)
  }
  assert.match(tavernBootstrapSource, /createTavernWorkspaceApplication\(/, 'bootstrap composes the Workspaces-owned Tavern application')
  assert.match(tavernBootstrapSource, /createTavernWorkspaceRuntime<TavernSnapshot>\(/, 'bootstrap composes the concrete Tavern persistence runtime')
  assert.match(tavernBootstrapSource, /createTavernPortableWorkspaceImportRuntime\(/, 'bootstrap composes the Workspaces-owned portable Tavern import runtime')
  assert.match(tavernBootstrapSource, /export async function importPortableTavernWorkspaceState\(/, 'bootstrap exposes backup-first portable Tavern import')
  assert.match(tavernBootstrapSource, /export async function restorePortableTavernWorkspaceBackup\(/, 'bootstrap exposes named portable Tavern restore')
  const payloadSource = fs.readFileSync(path.join(__dirname, '..', 'src/modules/data-management/application/portableDataPayload.ts'), 'utf8')
  const payloadBootstrapSource = fs.readFileSync(path.join(__dirname, '..', 'src/bootstrap/portableDataPayload.ts'), 'utf8')
  assert.doesNotMatch(
    payloadSource,
    /from\s*['"]@\/services\/tavern['"]/,
    'portable storage cannot restore imports through the retired Tavern service facade',
  )
  assert.match(payloadBootstrapSource, /importPortableApplicationDataWithRecovery/, 'portable payload bootstrap delegates one whole-application import transaction to recovery composition')
  assert.doesNotMatch(payloadSource, /importPortableTavernWorkspaceState|\bimportTavernWorkspaceState\b/, 'Data Management cannot bypass whole-application recovery for Tavern replacement')
  assert.match(
    assistantFinalizationBootstrapSource,
    /finalizeTavernChatWorkspaceWriteback[^]*?from '@\/bootstrap\/tavernWorkspace'/,
    'Assistant finalization consumes only the generic workspace writeback bootstrap facade',
  )
  assert.doesNotMatch(
    assistantFinalizationBootstrapSource,
    /tavernConversationTurnRuntime|writeBackLegacyWorkspaceReply|from '@\/modules\/workspaces'/,
    'Assistant finalization cannot restore the historical Tavern runtime or deep workspace composition',
  )
  assert.equal(fs.existsSync(chatRunnerPath), false, 'Chat cannot restore the retired facade or Tavern service imports through it')
}

function testPortableImportRecoveryContract(core, storageModule) {
  for (const symbol of [
    'createPortableImportRecoveryEnvelope',
    'parsePortableImportRecoveryEnvelope',
    'markPortableImportParticipantPrepared',
    'beginPortableImportParticipant',
    'completePortableImportParticipant',
    'requirePortableImportRollback',
    'completePortableImportRestoreParticipant',
    'markPortableImportCommitted',
  ]) {
    assert.equal(typeof core[symbol], 'function', `Core publicly owns ${symbol}`)
  }
  assert.equal(
    core.PORTABLE_IMPORT_RECOVERY_ENVELOPE_SCHEMA,
    'islemind.portable-import-recovery.v1',
    'Core owns the versioned whole-import recovery envelope',
  )
  assert.equal(
    typeof storageModule.createAsyncStoragePortableImportRecoveryStore,
    'function',
    'Platform Storage publicly owns the verified recovery store',
  )

  const root = path.join(__dirname, '..')
  const coreSource = fs.readFileSync(path.join(root, 'src/core/portableImportRecovery.ts'), 'utf8')
  const platformSource = fs.readFileSync(path.join(root, 'src/platform/storage/portableImportRecoveryStore.ts'), 'utf8')
  const bootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/portableImportRecovery.ts'), 'utf8')
  const payloadSource = fs.readFileSync(path.join(root, 'src/modules/data-management/application/portableDataPayload.ts'), 'utf8')
  const payloadBootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/portableDataPayload.ts'), 'utf8')
  const bootstrapHookSource = fs.readFileSync(path.join(root, 'src/hooks/useBootstrap.ts'), 'utf8')
  const conversationContractSource = fs.readFileSync(path.join(root, 'src/modules/conversations/contracts.ts'), 'utf8')
  const knowledgeContractSource = fs.readFileSync(path.join(root, 'src/modules/knowledge/contracts.ts'), 'utf8')
  const tavernBootstrapSource = fs.readFileSync(path.join(root, 'src/bootstrap/tavernWorkspace.ts'), 'utf8')

  assert.match(coreSource, /'preparing'[\s\S]*'prepared'[\s\S]*'applying'[\s\S]*'rollback_required'[\s\S]*'restored'[\s\S]*'committed'/, 'Core admits every restart-safe recovery phase')
  assert.match(coreSource, /preparedBackups:[\s\S]*participantId[\s\S]*digest/, 'the envelope binds participant backups by identity and SHA-256 only')
  assert.doesNotMatch(coreSource, /portableSource|credentialProviders|apiKey|sourceRaw|targetRaw/, 'the Core envelope cannot contain imported payloads or raw secrets')

  assert.match(platformSource, /runExclusive<[\s\S]*runWithWebOrRuntimeLock/, 'Platform Storage serializes the whole import')
  assert.match(platformSource, /writeEnvelope[\s\S]*expectedRevision[\s\S]*verification_failed/, 'Platform Storage compare-writes and exact-reread verifies envelopes')
  assert.match(platformSource, /createBlob[\s\S]*current === value[\s\S]*conflict/, 'Platform Storage creates immutable operation-scoped blobs')
  assert.match(platformSource, /navigator\?\.locks/, 'Platform Storage uses Web Locks when a cross-context lock is available')

  assert.match(bootstrapSource, /'workspaces'[\s\S]*'application_records'[\s\S]*'conversations'[\s\S]*'secure_state'[\s\S]*'knowledge'[\s\S]*'usage'/, 'Bootstrap fixes the participant order')
  assert.match(bootstrapSource, /LEGACY_PARTICIPANT_IDS[\s\S]*isSupportedPortableImportParticipantList/, 'Bootstrap can finish the exact pre-Usage recovery participant prefix after an upgrade')
  assert.match(bootstrapSource, /while \(envelope\.phase === 'rollback_required'\)[\s\S]*dependencies\.participants\[index\]\.restore\(envelope\)[\s\S]*completePortableImportRestoreParticipant/, 'Bootstrap persists reverse participant recovery')
  assert.match(bootstrapSource, /SECURE_SIDECAR_KEY_PREFIX[\s\S]*createSecureSidecar[\s\S]*readSecureSidecar/, 'provider, search, and observability before-images use secure sidecars')
  assert.match(bootstrapSource, /isUnprotectedWebRuntime\(\)[\s\S]*Credential-bearing portable imports require protected recovery storage/, 'credential-bearing web imports fail closed without protected sidecars')
  assert.match(bootstrapSource, /phase === 'committed'[\s\S]*postCommit[\s\S]*cleanupAndRemove/, 'committed restart performs invalidation and cleanup without rollback')
  assert.match(bootstrapSource, /postCommit: async \(envelope\) => \{[\s\S]*removeProviderHealthRecordsByProviderId\(providerId\)[\s\S]*clearAllCompactStates\(\)[\s\S]*clearRuntimeLog\(\)[\s\S]*clearCompactUsageRecords\(\)/, 'derived health, compact, usage, and log state invalidate only post-commit')
  assert.match(bootstrapSource, /createUsageParticipant[\s\S]*usagePortableSnapshotRepository\.load[\s\S]*usagePortableSnapshotRepository\.replace/, 'Usage restore participates in the same verified rollback transaction')

  assert.match(payloadSource, /dependencies\.recovery\.importApplication\(\{[\s\S]*?async buildPlan\(\)/, 'Data Management delegates typed plan construction to the recovery transaction after payload admission')
  assert.match(payloadBootstrapSource, /importPortableApplicationDataWithRecovery\(buildPlan,/, 'bootstrap forwards the plan builder to whole-import recovery')
  assert.equal(fs.existsSync(path.join(root, 'src/services/storage.ts')), false, 'portable recovery has no legacy storage alias')
  assert.match(conversationContractSource, /loadReplacementSnapshot\(\)/, 'Conversations exposes a strict recovery snapshot read')
  assert.match(knowledgeContractSource, /loadSnapshot\([\s\S]*prepareReplacementSnapshot/, 'Knowledge exposes coherent capture and stable target preparation')
  assert.match(tavernBootstrapSource, /resolvePortableTavernWorkspaceBackupId[\s\S]*operationId/, 'Tavern backups bind to the unique whole-import operation')

  const recoveryIndex = bootstrapHookSource.indexOf('await recoverInterruptedPortableImport()')
  const replyInitializationIndex = bootstrapHookSource.indexOf('initializeConversationReplyStart()')
  const hydrationIndex = bootstrapHookSource.indexOf('safeBootstrap(st(\'bootstrap.chatData\'), loadChats)')
  assert.ok(recoveryIndex >= 0 && recoveryIndex < replyInitializationIndex && recoveryIndex < hydrationIndex, 'whole-import recovery runs before reply initialization and store hydration')
}

async function testMemorySearchAndImportBoundaries(knowledgeModule) {
  const database = new Database(':memory:')
  try {
    const repository = knowledgeModule.createSqliteKnowledgeRepository(createBunSqliteProvider(database), {
      clock: { now: () => 10_000 },
    })
    const scope = { kind: 'conversation', id: 'memory-boundary-conversation' }
    const fact = {
      id: 'memory-boundary-original',
      content: 'memoryboundary original preference',
      status: 'active',
      scope,
      subject: 'user',
      key: 'memoryboundary',
      value: 'original',
      sourceKind: 'manual',
      confidence: 1,
    }
    await repository.saveMemory(fact)
    const search = { query: 'memoryboundary', limit: 10, statuses: ['active'] }
    assert.deepEqual(await repository.searchMemories({ ...search, scopes: [] }), [],
      'an empty memory scope list never becomes an unrestricted query')
    await assert.rejects(repository.searchMemories(search), knowledgeModule.KnowledgeRepositoryDataError,
      'memory retrieval requires an explicit scope even for JavaScript callers')
    for (const scopes of [null, {}, [null], [{ id: 'local-user' }], [{ kind: '', id: 'local-user' }]]) {
      await assert.rejects(repository.searchMemories({ ...search, scopes }), knowledgeModule.KnowledgeRepositoryDataError,
        'malformed retrieval scopes fail closed instead of invoking legacy scope defaults')
    }
    await repository.saveMemory({ ...fact, id: 'memory-boundary-other-user', scope: { kind: 'user', id: 'other-user' } })
    assert.deepEqual((await repository.searchMemories({ ...search, scopes: [scope] })).map((memory) => memory.id),
      [fact.id], 'scope selection excludes a different user as well as other conversations')

    const repeatedMemory = {
      id: 'memory-scope-first', content: 'scopeboundary repeated content', status: 'active',
      scope, sourceKind: 'manual', sourceMessageIds: ['first-scope-message'],
    }
    const otherScope = { kind: 'conversation', id: 'memory-other-conversation' }
    await repository.saveMemory(repeatedMemory)
    const [otherMemory] = await repository.importMemories([{
      ...repeatedMemory, id: 'memory-scope-second', scope: otherScope, sourceMessageIds: ['second-scope-message'],
    }])
    assert.equal(otherMemory.id, 'memory-scope-second', 'identical text in different scopes is not an import duplicate')
    assert.deepEqual(otherMemory.scope, otherScope)
    const [sameScopeDuplicate] = await repository.importMemories([{
      ...repeatedMemory, id: 'memory-scope-duplicate', sourceMessageIds: ['first-scope-confirmation'],
    }])
    assert.equal(sameScopeDuplicate.id, repeatedMemory.id, 'same-scope text duplicates still merge')
    assert.deepEqual(sameScopeDuplicate.sourceMessageIds, ['first-scope-message', 'first-scope-confirmation'],
      'import dedup never merges provenance from another conversation')
    await assert.rejects(repository.importMemories([{ ...repeatedMemory, scope: otherScope }]),
      knowledgeModule.KnowledgeRepositoryDataError, 'a cross-scope ID collision must not silently merge records')
    assert.deepEqual((await repository.searchMemories({ ...search, query: 'scopeboundary', scopes: [otherScope] }))
      .map((memory) => memory.id), ['memory-scope-second'])

    // Candidate limiting must happen after BM25 ordering, and larger-magnitude
    // negative BM25 scores mean stronger matches, not worse ones.
    for (let index = 0; index < 5; index += 1) {
      await repository.saveMemory({
        ...fact, id: `memory-rank-weak-${index}`, subject: `rank-${index}`, key: 'rank', value: 'weak',
        content: `rankingprobe ${'unrelated filler '.repeat(100)}`,
      })
    }
    await repository.saveMemory({
      ...fact, id: 'memory-rank-strong', subject: 'strong-rank', key: 'rank', value: 'strong',
      content: 'rankingprobe rankingprobe rankingprobe',
    })
    assert.deepEqual((await repository.searchMemories({
      query: 'rankingprobe', limit: 1, statuses: ['active'], scopes: [scope],
    })).map((memory) => memory.id), ['memory-rank-strong'],
    'the strongest memory survives the SQL candidate cap and application ranking')

    const replacement = {
      ...fact, id: 'memory-boundary-correction', content: 'memoryboundary corrected preference',
      value: 'corrected', supersedesId: fact.id,
    }
    await repository.importMemories([replacement])
    assert.equal(database.query('SELECT status FROM memories WHERE id = ?').get(fact.id).status, 'superseded',
      'import persists the old fact supersession before inserting its active replacement')
    assert.deepEqual((await repository.searchMemories({ ...search, scopes: [scope] })).map((memory) => memory.id),
      [replacement.id], 'retrieval sees only the corrected active fact')

    database.exec(`CREATE TEMP TRIGGER reject_memory_boundary_import BEFORE INSERT ON memories
      WHEN NEW.id = 'memory-boundary-import-rejected'
      BEGIN SELECT RAISE(ABORT, 'test rejected import'); END;`)
    await assert.rejects(repository.importMemories([
      { ...replacement, id: 'memory-boundary-rolled-back', value: 'temporary', supersedesId: replacement.id },
      { ...fact, id: 'memory-boundary-import-rejected', key: 'different-key' },
    ]), /test rejected import/)
    assert.equal(database.query('SELECT status FROM memories WHERE id = ?').get(replacement.id).status, 'active',
      'failed import rolls back supersession of the previous fact')
    assert.equal(database.query('SELECT COUNT(*) AS count FROM memory_fts WHERE id = ?').get('memory-boundary-rolled-back').count, 0,
      'failed import rolls back its FTS entry too')

    await repository.updateMemoryStatus(replacement.id, 'disabled')
    assert.deepEqual(await repository.searchMemories({ ...search, scopes: [scope] }), [],
      'disabled and superseded memories remain unavailable to active retrieval')
    await repository.deleteMemory(replacement.id)
    assert.equal(database.query('SELECT COUNT(*) AS count FROM memories WHERE id = ?').get(replacement.id).count, 0)
    assert.equal(database.query('SELECT COUNT(*) AS count FROM memory_fts WHERE id = ?').get(replacement.id).count, 0,
      'deletion removes the FTS row as well as the durable memory record')
  } finally {
    database.close()
  }
}

function createBunSqliteProvider(database) {
  database.exec('PRAGMA foreign_keys = ON')
  const executor = {
    async exec(source) {
      database.exec(source)
    },
    async run(source, parameters = []) {
      const result = database.query(source).run(...parameters)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst(source, parameters = []) {
      return database.query(source).get(...parameters) ?? null
    },
    async getAll(source, parameters = []) {
      return database.query(source).all(...parameters)
    },
  }
  const storage = {
    ...executor,
    async transaction(work) {
      database.exec('BEGIN IMMEDIATE')
      try {
        const result = await work(executor)
        database.exec('COMMIT')
        return result
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    },
  }
  return { get: async () => storage }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : error)
  process.exitCode = 1
})
