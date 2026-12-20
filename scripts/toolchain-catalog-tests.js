const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { transformTypeScriptModule } = require('./node-ts-support')

const root = path.resolve(__dirname, '..')
const originalResolve = Module._resolveFilename
const originalLoad = Module._load
const CATALOG_SECRET = 'sk-toolchain-catalog-source-must-not-leak'
const persistedValues = new Map()
let storageLoadCalls = 0
let storageSaveCalls = 0
let skillLoadCalls = 0
let mcpLoadCalls = 0
let activeCatalogLoadProbe = null
let storageReadFailure = null
let storageWriteFailure = null
let storageReadFailureAfterWrite = null
let persistedSkillsOverride = null
let activeCatalogWriteProbe = null
let storageDeleteFailure = null
let storageDeleteCalls = 0

registerTypeScriptSupport()

const toolchainControlPlane = require('../src/bootstrap/toolchainControlPlane.ts')
const {
  applyAndPersistToolchainControlPlaneAction,
  buildControlPlaneCatalogSnapshot,
  buildPersistedToolchainCatalogSnapshot,
  clearToolchainRegistrationRecords,
  createPortableSkillRegistrationActionRequest,
  createPortableSkillToolchainManifest,
  createControlPlaneActionRequest: createToolchainControlPlaneActionRequest,
  exportRegisteredCatalog,
  importRegisteredCatalog,
} = toolchainControlPlane
const { createDefaultToolchainRuntimes, TOOLCHAIN_REGISTERED_CATALOG_POLICY } = require('../src/bootstrap/toolchainComposition.ts')

function registerTypeScriptSupport() {
  Module._resolveFilename = function resolveAlias(request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return originalResolve.call(this, path.join(root, 'src', request.slice(2)), parent, isMain, options)
    }
    return originalResolve.call(this, request, parent, isMain, options)
  }

  Module._load = function loadWithCatalogMocks(request, parent, isMain) {
    if (request === 'expo-crypto') {
      return {
        CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
        CryptoEncoding: { HEX: 'hex' },
        digestStringAsync: async (_algorithm, value) => createHash('sha256').update(value).digest('hex'),
      }
    }
    if (request === 'expo-sqlite') {
      return {
        openDatabaseAsync: async () => {
          throw new Error('expo-sqlite is unavailable in the Node toolchain catalog harness')
        },
      }
    }
    if (request === '@/bootstrap/applicationDataRecords') {
      return {
        readApplicationDataRecord: async (key) => {
          storageLoadCalls += 1
          await activeCatalogLoadProbe?.wait('storage')
          if (storageReadFailure) throw storageReadFailure
          return persistedValues.get(key) ?? null
        },
        writeApplicationDataRecord: async (key, value) => {
          storageSaveCalls += 1
          await activeCatalogWriteProbe?.wait()
          if (storageWriteFailure) throw storageWriteFailure
          persistedValues.set(key, value)
          if (storageReadFailureAfterWrite) storageReadFailure = storageReadFailureAfterWrite
        },
        deleteApplicationDataRecord: async (key) => {
          storageDeleteCalls += 1
          if (storageDeleteFailure) throw storageDeleteFailure
          persistedValues.delete(key)
        },
      }
    }
    if (request === '@/bootstrap/conversationSkills') {
      return {
        listSkills: async () => {
          skillLoadCalls += 1
          await activeCatalogLoadProbe?.wait('skills')
          if (persistedSkillsOverride !== null) return persistedSkillsOverride
          return [{
            id: 'research-helper',
            name: 'Research helper',
            description: 'Summarize approved local notes.',
            systemPrompt: `Never expose ${CATALOG_SECRET}`,
            version: '1.2.3',
            tags: ['research'],
            variables: [
              { name: 'topic', type: 'text', required: true, defaultValue: CATALOG_SECRET },
              { name: '../unsafe', type: 'text', required: false },
            ],
            layer: 'base',
            priority: 0,
            createdAt: 2_000_000_000_000,
            updatedAt: 2_000_000_000_000,
          }]
        },
      }
    }
    if (request === '@/bootstrap/mcpCatalog') {
      return {
        listMcpServers: async () => {
          mcpLoadCalls += 1
          await activeCatalogLoadProbe?.wait('mcp')
          return [{
            id: 'documentation-server',
            name: 'Documentation',
            url: `https://mcp.example.test/v1?token=${CATALOG_SECRET}`,
            transport: 'streamable-http',
            enabled: true,
            status: 'connected',
            version: '1.0.0',
            manifestTtlMs: 60_000,
            tools: [{
              name: 'search_docs',
              description: 'Search the approved documentation index.',
              inputSchema: {
                type: 'object',
                properties: {
                  query: { type: 'string' },
                  '../unsafe': { type: 'string' },
                },
                required: ['query', '../unsafe'],
              },
              permission: 'read-only',
              serverId: 'documentation-server',
              enabled: true,
            }],
            resources: [],
            prompts: [],
            approvedToolNames: ['search_docs'],
            createdAt: 2_000_000_000_000,
            updatedAt: 2_000_000_000_000,
          }]
        },
      }
    }
    return originalLoad.call(this, request, parent, isMain)
  }

  const hook = function compileTypeScript(module, filename) {
    const source = fs.readFileSync(filename, 'utf8')
    module._compile(transformTypeScriptModule(source, filename), filename)
  }
  hook.isToolchainCatalogHook = true
  require.extensions['.ts'] = hook
  require.extensions['.tsx'] = hook
}

function createCatalogLoadProbe() {
  const started = new Set()
  let resolveAllStarted
  let release
  const allStarted = new Promise((resolve) => { resolveAllStarted = resolve })
  const released = new Promise((resolve) => { release = resolve })
  return {
    allStarted,
    release,
    async wait(kind) {
      started.add(kind)
      if (started.size === 3) resolveAllStarted()
      await released
    },
  }
}

function createCatalogWriteProbe() {
  let resolveStarted
  let release
  let fail
  const started = new Promise(resolve => { resolveStarted = resolve })
  const released = new Promise((resolve, reject) => { release = resolve; fail = reject })
  return {
    started, release, fail,
    async wait() {
      resolveStarted()
      await released
    },
  }
}

async function waitForProbe(started) {
  let timeout
  try {
    await Promise.race([
      started,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Catalog probe did not start')), 1_000) }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

async function run() {
  assert.equal(fs.existsSync(path.join(root, 'src/services/toolchainCatalog.ts')), false, 'legacy toolchain catalog facade stays deleted')
  assert.equal(fs.existsSync(path.join(root, 'src/services/toolchainControlPlaneStore.ts')), false, 'legacy toolchain control-plane store stays deleted')
  assert.equal(Object.hasOwn(toolchainControlPlane, 'loadToolchainRegistrationRecords'), false, 'registration-record loading remains private to bootstrap composition')
  assert.equal(Object.hasOwn(toolchainControlPlane, 'saveToolchainRegistrationRecords'), false, 'dead broad registration save API is not re-exported')
  const controlPlaneSource = fs.readFileSync(path.join(root, 'src/bootstrap/toolchainControlPlane.ts'), 'utf8')
  assert.equal(controlPlaneSource.includes('ToolchainPersistedCatalogSnapshot'), false, 'bootstrap uses only the canonical control-plane catalog snapshot type')

  const loadProbe = createCatalogLoadProbe()
  activeCatalogLoadProbe = loadProbe
  const snapshotPromise = buildPersistedToolchainCatalogSnapshot({
    now: 2_000_000_000_000,
    source: 'settings-catalog',
    projectId: 'islemind-local',
    rawCommand: `islemind catalog --token ${CATALOG_SECRET}`,
    permissionGrants: [
      { permission: 'task.run' },
      { permission: 'network.remote' },
    ],
  })
  const allLoadsStartedConcurrently = await Promise.race([
    loadProbe.allStarted.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 100)),
  ])
  loadProbe.release()
  const snapshot = await snapshotPromise
  activeCatalogLoadProbe = null
  assert.equal(allLoadsStartedConcurrently, true, 'skills, MCP servers, and persisted registrations begin loading concurrently')
  assert.deepEqual(
    { skills: skillLoadCalls, mcp: mcpLoadCalls, storage: storageLoadCalls },
    { skills: 1, mcp: 1, storage: 1 },
    'one catalog build performs one load per concrete source',
  )

  assert.equal(snapshot.registry.schema, 'islemind.toolchain-registry.v0', 'catalog builds a versioned registry snapshot')
  assert.equal(snapshot.installPlan.schema, 'islemind.toolchain-install-plan.v0', 'catalog builds a versioned install plan')
  assert.equal(snapshot.doctor.schema, 'islemind.toolchain-doctor.v0', 'catalog builds a versioned doctor report')
  assert.equal(snapshot.androidControlPlane.schema, 'islemind.toolchain-android-control-plane.v0', 'catalog builds a versioned Android control plane')
  assert.equal(snapshot.registry.generatedAt, 2_000_000_000_000, 'catalog reuses the supplied timestamp for registry evidence')
  assert.equal(snapshot.installPlan.generatedAt, 2_000_000_000_000, 'catalog reuses the supplied timestamp for install-plan evidence')
  assert.equal(snapshot.doctor.generatedAt, 2_000_000_000_000, 'catalog reuses the supplied timestamp for doctor evidence')
  assert.equal(snapshot.androidControlPlane.generatedAt, 2_000_000_000_000, 'catalog reuses the supplied timestamp for control-plane evidence')

  const portableSkill = snapshot.registry.entries.find((entry) => entry.id.startsWith('islemind.skill.research-helper-'))
  const mcpTool = snapshot.registry.entries.find((entry) => entry.kind === 'mcp' && entry.id !== 'islemind.mcp.serve')
  const cliDoctor = snapshot.registry.entries.find((entry) => entry.id === 'islemind.cli.doctor')
  assert.ok(portableSkill, 'persisted skills are admitted through the toolchain manifest boundary')
  assert.ok(mcpTool, 'enabled persisted Streamable HTTP MCP tools are admitted through the toolchain manifest boundary')
  assert.ok(cliDoctor, 'the same catalog includes the official CLI adapter surface')
  assert.equal(snapshot.androidControlPlane.toolCards.some((card) => card.id === portableSkill.id), true, 'Android control-plane cards include persisted skills')
  assert.equal(snapshot.androidControlPlane.toolCards.some((card) => card.id === mcpTool.id), true, 'Android control-plane cards include persisted MCP tools')
  assert.equal(snapshot.registry.counts.ready > 0, true, 'catalog reports ready app-action and paired-runtime tools')
  assert.equal(snapshot.registry.counts.total, snapshot.androidControlPlane.registryCounts.total, 'registry and Android control-plane counts stay aligned')
  assert.equal(JSON.stringify(snapshot).includes(CATALOG_SECRET), false, 'catalog views omit skill prompts, variable defaults, endpoint queries, and secrets')

  const registrationRequest = createToolchainControlPlaneActionRequest({
    snapshot: snapshot.androidControlPlane,
    actionKind: 'register-app-action',
    toolId: portableSkill.id,
    now: 2_000_000_000_001,
  })
  assert.equal(registrationRequest.ok, true, 'a visible persisted-skill card can create a registration action')
  const storageSavesBeforeReadFailure = storageSaveCalls
  storageReadFailure = new Error('injected toolchain catalog record read failure')
  await assert.rejects(
    () => applyAndPersistToolchainControlPlaneAction({
      actionRequest: registrationRequest.request,
      now: 2_000_000_000_002,
    }),
    (error) => error === storageReadFailure,
    'toolchain mutation propagates a strict registered-catalog read failure',
  )
  storageReadFailure = null
  assert.equal(storageSaveCalls, storageSavesBeforeReadFailure, 'toolchain mutation performs no write after a registered-catalog read failure')
  const registrationResult = await applyAndPersistToolchainControlPlaneAction({
    actionRequest: registrationRequest.request,
    now: 2_000_000_000_002,
  })
  assert.equal(registrationResult.ok, true, 'registration action applies through the persisted control-plane store')
  assert.equal(registrationResult.application?.status, 'applied', 'registration action reaches the applied state')
  const persistedRegistrationEnvelope = persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')
  assert.equal(persistedRegistrationEnvelope?.recordCount, 1, 'successful registration persists one target catalog record')
  assert.equal(persistedRegistrationEnvelope?.records?.[0]?.toolId, portableSkill.id, 'persisted registration preserves the admitted tool identity')
  assert.equal(storageSaveCalls, 1, 'successful registration with an envelope performs exactly one durable save')
  const exportedRegistrationEnvelope = exportRegisteredCatalog({
    records: persistedRegistrationEnvelope.records,
    source: 'toolchain-catalog-test',
    projectId: 'islemind-local',
    now: 2_000_000_000_002,
  })
  assert.equal(importRegisteredCatalog(exportedRegistrationEnvelope).length, 1, 'bootstrap export/import wrappers preserve a validated registration record')
  assert.deepEqual(
    importRegisteredCatalog({ ...exportedRegistrationEnvelope, schema: 'islemind.toolchain-registered-catalog-persistence.v999' }),
    [],
    'bootstrap import rejects an incoherent persisted registration envelope',
  )
  const restoredCatalog = await buildPersistedToolchainCatalogSnapshot({ now: 2_000_000_000_003 })
  assert.equal(restoredCatalog.androidControlPlane.registeredToolCards.some((card) => card.toolId === portableSkill.id), true, 'persisted registration records feed Android control-plane cards')
  assert.equal(JSON.stringify(persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')).includes(CATALOG_SECRET), false, 'persisted registration state omits skill prompts, endpoint queries, and secrets')

  const additionalRegistrationRequest = createToolchainControlPlaneActionRequest({
    snapshot: snapshot.androidControlPlane,
    actionKind: 'register-app-action',
    toolId: 'islemind.registry.list',
    now: 2_000_000_000_010,
  })
  assert.equal(additionalRegistrationRequest.ok, true, 'the existing official registry tool supports another real registration')
  const registrationContext = {
    runtimes: createDefaultToolchainRuntimes(2_000_000_000_011).filter((runtime) => runtime.id !== 'termux-local'),
    permissionGrants: [{ permission: 'task.run' }],
    requestedScopesByToolId: { [mcpTool.id]: { networkHosts: ['mcp.example.test'] } },
    runtimePreference: ['desktop', 'android-app', 'remote'],
    now: 2_000_000_000_011,
  }
  const loadsBeforeAdditionalRegistration = { skills: skillLoadCalls, mcp: mcpLoadCalls, storage: storageLoadCalls }
  const savesBeforeAdditionalRegistration = storageSaveCalls
  storageReadFailureAfterWrite = new Error('injected read failure after a successful registration write')
  let additionalRegistrationResult
  try {
    additionalRegistrationResult = await applyAndPersistToolchainControlPlaneAction({
      ...registrationContext,
      actionRequest: additionalRegistrationRequest.request,
    })
  } finally {
    storageReadFailureAfterWrite = null
    storageReadFailure = null
  }
  assert.equal(additionalRegistrationResult.ok, true, 'successful registration does not depend on a storage readback')
  assert.equal(additionalRegistrationResult.application?.status, 'applied', 'the additional registration reaches the applied state')
  assert.equal(storageSaveCalls, savesBeforeAdditionalRegistration + 1, 'registration with a returned catalog performs one durable write')
  assert.deepEqual(
    { skills: skillLoadCalls, mcp: mcpLoadCalls, storage: storageLoadCalls },
    {
      skills: loadsBeforeAdditionalRegistration.skills + 1,
      mcp: loadsBeforeAdditionalRegistration.mcp + 1,
      storage: loadsBeforeAdditionalRegistration.storage + 1,
    },
    'preparing the post-registration catalog performs no additional skills, MCP, or storage read',
  )
  const registrationCatalog = additionalRegistrationResult.catalogSnapshot
  assert.ok(registrationCatalog, 'an applied persisted registration returns its complete catalog snapshot')
  const additionalEnvelope = persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')
  assert.equal(additionalEnvelope.recordCount, 2, 'another real registration preserves the previously persisted record')
  assert.deepEqual(
    additionalEnvelope.records.find((record) => record.toolId === portableSkill.id),
    persistedRegistrationEnvelope.records[0],
    'the existing registration record remains unchanged',
  )
  assert.deepEqual(
    registrationCatalog.androidControlPlane.registeredToolCards.map((card) => card.toolId).sort(),
    [portableSkill.id, 'islemind.registry.list'].sort(),
    'the returned catalog includes both the existing and newly registered tools',
  )
  assert.equal(registrationCatalog.androidControlPlane.registeredCounts.total, additionalEnvelope.recordCount, 'returned registration counts include the full persisted envelope')
  assert.deepEqual(registrationCatalog.androidControlPlane.registryCounts, registrationCatalog.registry.counts, 'returned registry and control-plane counts agree')
  assert.deepEqual(registrationCatalog.androidControlPlane.installCounts, registrationCatalog.installPlan.counts, 'returned install-plan and control-plane counts agree')
  assert.equal(registrationCatalog.androidControlPlane.doctorStatus, registrationCatalog.doctor.status, 'returned doctor and control-plane status agree')
  const restoredRegistrationCatalog = await buildPersistedToolchainCatalogSnapshot({
    ...registrationContext,
    projectId: additionalRegistrationRequest.request.projectId,
    now: additionalRegistrationResult.application.appliedAt,
  })
  assert.deepEqual(registrationCatalog, restoredRegistrationCatalog, 'the returned complete catalog matches a later persisted build with the mutation inputs')

  const envelopeBeforeWriteFailure = persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')
  const savesBeforeWriteFailure = storageSaveCalls
  storageWriteFailure = new Error('injected toolchain registration write failure')
  try {
    await assert.rejects(
      () => applyAndPersistToolchainControlPlaneAction({
        ...registrationContext,
        actionRequest: additionalRegistrationRequest.request,
        now: 2_000_000_000_012,
      }),
      (error) => error === storageWriteFailure,
      'a rejected registration write propagates instead of returning a successful catalog',
    )
  } finally {
    storageWriteFailure = null
  }
  assert.equal(storageSaveCalls, savesBeforeWriteFailure + 1, 'a rejected registration write is attempted exactly once')
  assert.equal(persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG'), envelopeBeforeWriteFailure, 'a rejected write leaves the persisted registrations unchanged')

  const noGrantSnapshot = await buildPersistedToolchainCatalogSnapshot({
    now: 2_000_000_000_004,
    permissionGrants: [],
  })
  const grantableCard = noGrantSnapshot.androidControlPlane.toolCards.find((card) => card.actionKinds.includes('grant-permission'))
  assert.ok(grantableCard, 'fixture exposes a permission action that does not create a registration envelope')
  const grantPermissionRequest = createToolchainControlPlaneActionRequest({
    snapshot: noGrantSnapshot.androidControlPlane,
    actionKind: 'grant-permission',
    toolId: grantableCard.id,
    now: 2_000_000_000_005,
  })
  assert.equal(grantPermissionRequest.ok, true, 'bootstrap creates a valid non-registration control-plane request')
  const savesBeforeNoEnvelope = storageSaveCalls
  const grantPermissionResult = await applyAndPersistToolchainControlPlaneAction({
    actionRequest: grantPermissionRequest.request,
    permissionGrants: [],
    now: 2_000_000_000_006,
  })
  assert.equal(grantPermissionResult.ok, true, 'non-registration control-plane action still applies')
  assert.equal(grantPermissionResult.application?.registrationEnvelope, undefined, 'non-registration action produces no registration envelope')
  assert.equal(Object.hasOwn(grantPermissionResult, 'catalogSnapshot'), false, 'an action without a registration envelope does not attach a catalog snapshot')
  assert.equal(storageSaveCalls, savesBeforeNoEnvelope, 'successful action without a registration envelope does not write catalog storage')

  const savesBeforeFailure = storageSaveCalls
  const rejectedApplication = await applyAndPersistToolchainControlPlaneAction({
    actionRequest: { ...registrationRequest.request, schema: 'islemind.toolchain-control-plane-action-request.v999' },
    now: 2_000_000_000_007,
  })
  assert.equal(rejectedApplication.ok, false, 'forged control-plane request fails closed')
  assert.equal(Object.hasOwn(rejectedApplication, 'catalogSnapshot'), false, 'a failed action does not attach a catalog snapshot')
  assert.equal(storageSaveCalls, savesBeforeFailure, 'failed control-plane application does not write catalog storage')

  const boundarySkills = Array.from({ length: 49 }, (_, index) => ({
    id: `catalog-boundary-${index}`,
    name: `Catalog skill ${index}`,
    systemPrompt: 'Summarize local notes.',
    version: '1.0.0',
    tags: [],
    layer: 'base',
    priority: 0,
    createdAt: 2_000_000_000_000,
    updatedAt: 2_000_000_000_000,
  }))
  const appRuntime = createDefaultToolchainRuntimes(2_000_000_000_100).find(runtime => runtime.id === 'android-app')
  assert.ok(appRuntime, 'boundary registrations use the actual Android app runtime')
  const boundaryRecords = boundarySkills.map((skill, index) => TOOLCHAIN_REGISTERED_CATALOG_POLICY.createRegistrationRecord({
    manifest: createPortableSkillToolchainManifest(skill),
    actionRequest: registrationRequest.request,
    registrationKind: 'app-action',
    runtime: appRuntime,
    androidDisposition: 'app-only',
    now: 2_000_000_000_100 + index,
  }))
  assert.equal(boundaryRecords.every(record => TOOLCHAIN_REGISTERED_CATALOG_POLICY.isTrustedRegistrationRecord(record)), true, 'all boundary registrations satisfy the real catalog contract')
  const boundaryInput = { skills: boundarySkills, mcpServers: [], now: 2_000_000_001_000 }
  const boundaryCatalog = buildControlPlaneCatalogSnapshot({ ...boundaryInput, registrationRecords: boundaryRecords })
  const expectedRegisteredIds = boundaryRecords.map(record => record.toolId).sort()
  assert.equal(boundaryCatalog.androidControlPlane.registeredToolCards.length, 48, 'registered cards remain bounded at the display limit')
  assert.equal(boundaryCatalog.androidControlPlane.registeredToolCards.some(card => card.toolId === boundaryRecords[0].toolId), false, 'the oldest registered skill is outside the display window')
  assert.deepEqual(boundaryCatalog.registeredToolIds?.slice().sort(), expectedRegisteredIds, 'catalog identities include all 49 trusted registrations despite the display limit')
  const duplicateCatalog = buildControlPlaneCatalogSnapshot({
    ...boundaryInput,
    registrationRecords: [boundaryRecords[0], boundaryRecords[0], { ...boundaryRecords[1], schema: 'unsupported-registration' }],
  })
  assert.deepEqual(duplicateCatalog.registeredToolIds, [boundaryRecords[0].toolId], 'catalog identities deduplicate trusted records and exclude unsupported records')
  assert.deepEqual(buildControlPlaneCatalogSnapshot(boundaryInput).registeredToolIds, [], 'catalog identities are empty when no registrations exist')
  const boundaryEnvelope = exportRegisteredCatalog({ records: boundaryRecords, source: 'toolchain-catalog-test', now: boundaryInput.now })
  assert.equal(boundaryEnvelope.recordCount, 49, 'the persisted catalog supports more records than the display window')
  persistedValues.set('TOOLCHAIN_REGISTERED_CATALOG', boundaryEnvelope)
  const persistedBoundaryCatalog = await buildPersistedToolchainCatalogSnapshot({ now: boundaryInput.now })
  assert.deepEqual(persistedBoundaryCatalog.registeredToolIds?.slice().sort(), expectedRegisteredIds, 'persisted catalog reads retain every registered identity')
  assert.deepEqual(registrationCatalog.registeredToolIds?.slice().sort(), additionalEnvelope.records.map(record => record.toolId).sort(), 'successful registration returns the complete trusted identity set')

  try {
    for (const skillCount of [41, 42, 80]) {
      const persistedSkills = Array.from({ length: skillCount }, (_, index) => ({
        id: `catalog-selection-${skillCount}-${index}`,
        name: `Catalog selection ${skillCount} skill ${index}`,
        systemPrompt: 'Summarize local notes.',
        version: '1.0.0',
        tags: [],
        layer: 'base',
        priority: 0,
        createdAt: 2_000_000_000_000,
        updatedAt: 2_000_000_000_000,
      }))
      persistedSkillsOverride = persistedSkills
      const selectedSkill = persistedSkills[persistedSkills.length - 1]
      const selectedToolId = createPortableSkillToolchainManifest(selectedSkill).id
      const sharedCatalog = await buildPersistedToolchainCatalogSnapshot()
      assert.equal(sharedCatalog.androidControlPlane.toolCards.length, 48, `${skillCount} persisted skills retain the shared display limit`)
      assert.equal(
        sharedCatalog.androidControlPlane.toolCards.some(card => card.id === selectedToolId),
        skillCount === 41,
        `the selected skill has the expected visibility at the ${skillCount}-skill boundary`,
      )
      if (skillCount === 80) {
        assert.equal(sharedCatalog.installPlan.tools.some(tool => tool.id === selectedToolId), false, 'the last of 80 persisted skills is also beyond the shared install-plan capacity')
      }

      const savesBeforeRequest = storageSaveCalls
      const selectedRegistrationRequest = createPortableSkillRegistrationActionRequest(selectedSkill)
      assert.equal(selectedRegistrationRequest.ok, true, `the last of ${skillCount} persisted skills can create its own registration request`)
      assert.deepEqual(selectedRegistrationRequest.request.toolIds, [selectedToolId], 'a selected-skill request targets only the selected skill')
      assert.equal(selectedRegistrationRequest.request.actionKind, 'register-app-action', 'selected-skill registration uses the Android app-action route')
      assert.equal(selectedRegistrationRequest.request.route, 'registry-registration', 'selected-skill registration preserves the registry-registration contract')
      assert.equal(storageSaveCalls, savesBeforeRequest, 'creating a selected-skill registration request does not write storage')

      const loadsBeforeSelection = { skills: skillLoadCalls, mcp: mcpLoadCalls, storage: storageLoadCalls }
      const envelopeBeforeSelection = persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')
      const selectedRegistrationResult = await applyAndPersistToolchainControlPlaneAction({
        actionRequest: selectedRegistrationRequest.request,
        now: selectedRegistrationRequest.request.generatedAt + 1,
      })
      assert.equal(selectedRegistrationResult.ok, true, `the last of ${skillCount} persisted skills registers through the real persisted application path`)
      assert.equal(selectedRegistrationResult.application?.status, 'applied', 'selected-skill registration reaches the applied state')
      assert.deepEqual(
        { skills: skillLoadCalls, mcp: mcpLoadCalls, storage: storageLoadCalls },
        { skills: loadsBeforeSelection.skills + 1, mcp: loadsBeforeSelection.mcp + 1, storage: loadsBeforeSelection.storage + 1 },
        'selected-skill registration reloads each persisted source exactly once',
      )
      assert.equal(storageSaveCalls, savesBeforeRequest + 1, 'selected-skill registration performs exactly one durable write')
      assert.deepEqual(selectedRegistrationResult.application.registrationRecords.map(record => record.toolId), [selectedToolId], 'selected-skill registration creates only the selected record')
      const selectedEnvelope = persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')
      assert.equal(selectedEnvelope.recordCount, envelopeBeforeSelection.recordCount + 1, 'selected-skill registration preserves all earlier records')
      assert.equal(selectedEnvelope.records.some(record => record.toolId === selectedToolId), true, 'the selected skill is durably registered')
      assert.ok(selectedRegistrationResult.catalogSnapshot, 'selected-skill registration returns its catalog snapshot')
      assert.deepEqual(
        selectedRegistrationResult.catalogSnapshot.registeredToolIds?.slice().sort(),
        selectedEnvelope.records.map(record => record.toolId).sort(),
        'selected-skill registration returns every persisted identity beyond the display window',
      )

      persistedSkillsOverride = persistedSkills.slice(0, -1)
      const savesBeforeRemovedSelection = storageSaveCalls
      const skillLoadsBeforeRemovedSelection = skillLoadCalls
      const removedSelectionResult = await applyAndPersistToolchainControlPlaneAction({
        actionRequest: selectedRegistrationRequest.request,
        now: selectedRegistrationRequest.request.generatedAt + 2,
      })
      assert.equal(removedSelectionResult.ok, false, 'a stale selected-skill request is rejected after the persisted skill is removed')
      assert.equal(removedSelectionResult.errorCode, 'tool_unavailable', 'a removed selected skill fails through normal manifest availability validation')
      assert.equal(skillLoadCalls, skillLoadsBeforeRemovedSelection + 1, 'a stale selected-skill request reloads the persisted skill list')
      assert.equal(Object.hasOwn(removedSelectionResult, 'catalogSnapshot'), false, 'a rejected stale request does not return a new catalog snapshot')
      assert.equal(storageSaveCalls, savesBeforeRemovedSelection, 'a removed selected skill cannot write registration storage')
      assert.equal(persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG'), selectedEnvelope, 'a rejected stale request leaves durable registrations unchanged')
    }
  } finally {
    persistedSkillsOverride = null
  }

  const concurrentSkills = boundarySkills.slice(0, 4).map((skill, index) => ({
    ...skill, id: `catalog-concurrent-${index}`,
  }))
  persistedSkillsOverride = concurrentSkills
  const concurrentRequests = concurrentSkills.map(skill => createPortableSkillRegistrationActionRequest(skill))
  assert.equal(concurrentRequests.every(result => result.ok), true, 'both concurrent skills can create registration requests')
  const envelopeBeforeConcurrentRegistrations = persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')
  const concurrentLoadProbe = createCatalogLoadProbe()
  activeCatalogLoadProbe = concurrentLoadProbe
  try {
    const registrations = concurrentRequests.slice(0, 2).map(({ request }) => applyAndPersistToolchainControlPlaneAction({
      actionRequest: request, now: request.generatedAt + 1,
    }))
    const loadsStarted = await Promise.race([
      concurrentLoadProbe.allStarted.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 100)),
    ])
    concurrentLoadProbe.release()
    const results = await Promise.all(registrations)
    assert.equal(loadsStarted, true, 'the first concurrent registration loads its sources before continuing')
    assert.equal(results.every(result => result.ok && result.application?.status === 'applied'), true, 'both concurrent registrations apply')
    const concurrentToolIds = concurrentSkills.slice(0, 2).map(skill => createPortableSkillToolchainManifest(skill).id)
    const expectedToolIds = [...envelopeBeforeConcurrentRegistrations.records.map(record => record.toolId), ...concurrentToolIds]
    assert.deepEqual(
      importRegisteredCatalog(persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')).map(record => record.toolId).sort(),
      expectedToolIds.slice().sort(),
      'concurrent registrations preserve both new records and every existing record',
    )
    assert.deepEqual(
      results[1].catalogSnapshot?.registeredToolIds.slice().sort(),
      expectedToolIds.slice().sort(),
      'the later queued registration returns the complete persisted identity set',
    )
  } finally {
    concurrentLoadProbe.release()
    activeCatalogLoadProbe = null
    persistedSkillsOverride = null
  }

  persistedSkillsOverride = concurrentSkills
  const writeFailureProbe = createCatalogWriteProbe()
  activeCatalogWriteProbe = writeFailureProbe
  const failedWrite = new Error('Synthetic queued registration write failure')
  const failedRegistration = applyAndPersistToolchainControlPlaneAction({
    actionRequest: concurrentRequests[2].request, now: concurrentRequests[2].request.generatedAt + 1,
  })
  const failedRegistrationExpectation = assert.rejects(failedRegistration, error => error === failedWrite, 'the original write error reaches its caller')
  let queuedRegistration
  try {
    await waitForProbe(writeFailureProbe.started)
    activeCatalogWriteProbe = null
    const envelopeBeforeFailedWrite = persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')
    queuedRegistration = applyAndPersistToolchainControlPlaneAction({
      actionRequest: concurrentRequests[3].request, now: concurrentRequests[3].request.generatedAt + 1,
    })
    writeFailureProbe.fail(failedWrite)
    const [, queuedResult] = await Promise.all([failedRegistrationExpectation, queuedRegistration])
    assert.equal(queuedResult.ok, true, 'an already queued registration still applies after the preceding write fails')
    assert.deepEqual(
      importRegisteredCatalog(persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')).map(record => record.toolId).sort(),
      [...envelopeBeforeFailedWrite.records.map(record => record.toolId), createPortableSkillToolchainManifest(concurrentSkills[3]).id].sort(),
      'failure recovery preserves earlier records and saves only the successful queued registration',
    )
  } finally {
    writeFailureProbe.fail(failedWrite)
    activeCatalogWriteProbe = null
    await failedRegistrationExpectation
    await queuedRegistration
    persistedSkillsOverride = null
  }

  persistedSkillsOverride = concurrentSkills
  const resetWriteProbe = createCatalogWriteProbe()
  activeCatalogWriteProbe = resetWriteProbe
  const registrationBeforeClear = applyAndPersistToolchainControlPlaneAction({
    actionRequest: concurrentRequests[2].request, now: concurrentRequests[2].request.generatedAt + 2,
  })
  let clearing
  try {
    await waitForProbe(resetWriteProbe.started)
    activeCatalogWriteProbe = null
    const deletesBeforeClear = storageDeleteCalls
    clearing = clearToolchainRegistrationRecords()
    let clearSettled = false
    void clearing.then(() => { clearSettled = true }, () => { clearSettled = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(clearSettled, false, 'catalog clearing waits for an in-flight registration write')
    assert.equal(storageDeleteCalls, deletesBeforeClear, 'catalog clearing does not delete ahead of an in-flight registration')
    resetWriteProbe.release()
    const [registered] = await Promise.all([registrationBeforeClear, clearing])
    assert.equal(registered.ok, true, 'the earlier registration finishes before catalog clearing')
    assert.equal(storageDeleteCalls, deletesBeforeClear + 1, 'catalog clearing performs one strict delete')
    assert.equal(persistedValues.has('TOOLCHAIN_REGISTERED_CATALOG'), false, 'an earlier registration cannot recreate the catalog after clearing')

    const registrationAfterClear = await applyAndPersistToolchainControlPlaneAction({
      actionRequest: concurrentRequests[0].request, now: concurrentRequests[0].request.generatedAt + 3,
    })
    assert.equal(registrationAfterClear.ok, true, 'new registrations can run after catalog clearing')
    assert.deepEqual(registrationAfterClear.catalogSnapshot?.registeredToolIds, [createPortableSkillToolchainManifest(concurrentSkills[0]).id], 'a new registration reads the empty catalog after clearing')

    const envelopeBeforeFailedClear = persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG')
    const deleteFailure = new Error('Synthetic toolchain catalog delete failure')
    storageDeleteFailure = deleteFailure
    await assert.rejects(clearToolchainRegistrationRecords(), error => error === deleteFailure, 'catalog deletion propagates the original storage failure')
    assert.equal(persistedValues.get('TOOLCHAIN_REGISTERED_CATALOG'), envelopeBeforeFailedClear, 'failed catalog clearing preserves the saved registrations')
    const registrationAfterFailedClear = await applyAndPersistToolchainControlPlaneAction({
      actionRequest: concurrentRequests[1].request, now: concurrentRequests[1].request.generatedAt + 4,
    })
    assert.equal(registrationAfterFailedClear.ok, true, 'a failed catalog deletion does not poison the mutation queue')
    assert.deepEqual(
      registrationAfterFailedClear.catalogSnapshot?.registeredToolIds.slice().sort(),
      concurrentSkills.slice(0, 2).map(skill => createPortableSkillToolchainManifest(skill).id).sort(),
      'registration after a failed delete retains the existing record',
    )
    storageDeleteFailure = null
    await clearToolchainRegistrationRecords()
    assert.equal(persistedValues.has('TOOLCHAIN_REGISTERED_CATALOG'), false, 'catalog deletion can be retried successfully')
  } finally {
    resetWriteProbe.release()
    activeCatalogWriteProbe = null
    storageDeleteFailure = null
    await registrationBeforeClear
    await clearing
    persistedSkillsOverride = null
  }

  console.log('Toolchain persisted catalog tests passed')
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = { run }
