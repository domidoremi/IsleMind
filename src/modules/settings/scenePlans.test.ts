import type { ScenePlan } from '@/core'
import type { Settings } from '@/types/settingsContracts'
import { createScenePlanManagement, normalizeScenePlan, normalizeScenePlanConfiguration, normalizeScenePlans } from './scenePlans'
import { createSettingsPersistence } from './application/settingsPersistence'
import { sanitizeSettingsForPortableExport } from './settingsPortableExportPolicy'

const plan: ScenePlan = { schema: 'islemind.scene-plan.v1', id: 'research', name: 'Research', revision: 1,
  configuration: { model: { target: { providerId: 'a', model: 'alias' }, routingPlan: {
    schema: 'islemind.model-routing-plan.v1', id: 'route', name: 'Preferred', mode: 'fallback',
    primary: { providerId: 'a', model: 'alias' }, backup: { providerId: 'b', model: 'model' }, crossProvider: 'ask',
  } }, enabledTools: [], knowledgeSources: ['document-a'], contextPolicy: null, toolDeclarationMode: 'auto' } }

test('retains keep/none/inherit distinctions and detaches routing and resource references', () => {
  expect(normalizeScenePlanConfiguration({})).toEqual({})
  expect(normalizeScenePlanConfiguration({ enabledTools: [], contextPolicy: null })).toEqual({ enabledTools: [], contextPolicy: null })
  const input = JSON.parse(JSON.stringify(plan)) as ScenePlan
  const copy = normalizeScenePlan(input)!
  input.configuration.model!.routingPlan!.backup!.model = 'changed'
  input.configuration.knowledgeSources!.push('later')
  expect(copy.configuration.model!.routingPlan!.backup!.model).toBe('model')
  expect(copy.configuration.knowledgeSources).toEqual(['document-a'])
  expect(copy.configuration.model!.routingPlan!.crossProvider).toBe('ask')
})

test.each([
  { ...plan, schema: 'future' }, { ...plan, apiKey: 'synthetic-forbidden-field' }, { ...plan, revision: 0 },
  { ...plan, configuration: { permission: 'allow' } }, { ...plan, configuration: { model: { target: { providerId: 'a', model: 'x', token: 'forbidden' } } } },
  { ...plan, configuration: { knowledgeSources: ['duplicate', 'duplicate'] } },
  { ...plan, configuration: { skillVariables: { topic: 'x' } } },
  { ...plan, configuration: { contextPolicy: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.01 } } },
  { ...plan, configuration: { toolDeclarationMode: 'execute-anything' } },
])('rejects unsupported or authority-bearing template data', value => {
  expect(normalizeScenePlan(value)).toBeUndefined()
  expect(() => normalizeScenePlans([value])).toThrow('scene_plan_invalid')
})

test('bounds templates and resources without dropping an over-budget item', () => {
  expect(() => normalizeScenePlans(Array.from({ length: 51 }, (_, index) => ({ ...plan, id: `scene-${index}` })))).toThrow()
  expect(normalizeScenePlanConfiguration({ enabledTools: Array.from({ length: 129 }, (_, index) => `tool-${index}`) })).toBeUndefined()
  expect(normalizeScenePlans(undefined)).toBeUndefined()
})

test('requires the captured version for both saving and deletion, including overlapping saves', async () => {
  let collection = [plan]
  const persist = jest.fn(async () => undefined)
  const management = createScenePlanManagement({ read: () => collection, publish: value => { collection = value }, persist })
  const first = management.save({ ...plan, name: 'First' }, plan)
  const second = management.save({ ...plan, name: 'Second' }, plan)
  await expect(first).resolves.toMatchObject({ name: 'First', revision: 2 })
  await expect(second).rejects.toThrow('scene_plan_conflict')
  await expect(management.remove(plan.id, plan)).rejects.toThrow('scene_plan_conflict')
  expect(collection[0].name).toBe('First')
  expect(persist).toHaveBeenCalledTimes(1)
})

test.each(['save', 'remove'] as const)('rejects %s of a replacement with the same template ID and revision', async operation => {
  const replacement = { ...plan, name: 'Restored template', configuration: { systemPrompt: 'Restored instructions' } }
  let collection: ScenePlan[] = [replacement]
  const persist = jest.fn(async () => undefined)
  const management = createScenePlanManagement({ read: () => collection, publish: value => { collection = value }, persist })

  await expect(operation === 'save'
    ? management.save({ ...plan, name: 'Local draft' }, plan)
    : management.remove(plan.id, plan)).rejects.toThrow('scene_plan_conflict')
  expect(collection).toEqual([replacement])
  expect(persist).not.toHaveBeenCalled()
})

test.each(['save', 'remove'] as const)('captures the expected template before a queued %s and caller mutation', async operation => {
  let collection = [plan]
  let finish!: () => void
  let entered!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  const persist = jest.fn().mockImplementationOnce(() => { entered(); return pending }).mockResolvedValue(undefined)
  const management = createScenePlanManagement({ read: () => collection, publish: value => { collection = value }, persist })
  const unrelated = { ...plan, id: 'other-scene' }
  const first = management.save(unrelated, null)
  try {
    await started
    const expected = normalizeScenePlan(plan)!
    const replacement = { ...plan, name: 'Restored template' }
    const queued = (operation === 'save'
      ? management.save({ ...plan, name: 'Local draft' }, expected)
      : management.remove(plan.id, expected)).catch(error => error)
    expected.name = replacement.name
    collection = collection.map(item => item.id === plan.id ? replacement : item)
    finish()

    await expect(first).resolves.toEqual(unrelated)
    expect(await queued).toMatchObject({ message: 'scene_plan_conflict' })
    expect(collection).toEqual([replacement, unrelated])
    expect(persist).toHaveBeenCalledTimes(1)
  } finally { finish() }
})

test('accepts equivalent template snapshots with reordered object fields and skill variables', async () => {
  const expected = { ...plan, configuration: { ...plan.configuration, skillIds: ['skill'], skillVariables: { alpha: 'a', beta: 2 } } }
  let collection: ScenePlan[] = [{ configuration: { skillVariables: { beta: 2, alpha: 'a' }, ...plan.configuration, skillIds: ['skill'] },
    revision: expected.revision, name: expected.name, schema: expected.schema, id: expected.id }]
  const persist = jest.fn(async () => undefined)
  const management = createScenePlanManagement({ read: () => collection, publish: value => { collection = value }, persist })

  const saved = await management.save({ ...expected, name: 'Renamed' }, expected)
  expect(saved).toMatchObject({ name: 'Renamed', revision: 2 })
  expect(expected.configuration.skillVariables).toEqual({ alpha: 'a', beta: 2 })
  await management.remove(plan.id, { ...saved, configuration: { ...saved.configuration, skillVariables: { beta: 2, alpha: 'a' } } })
  expect(collection).toEqual([])
  expect(persist).toHaveBeenCalledTimes(2)
})

test('restores only its collection after a failed save, queues correction and retains unrelated changes for retry', async () => {
  let settings = { scenePlans: [plan], theme: 'light' }
  const snapshots: typeof settings[] = []
  let fail = true
  const management = createScenePlanManagement({
    read: () => settings.scenePlans,
    publish: scenePlans => { settings = { ...settings, scenePlans } },
    async persist() {
      snapshots.push(JSON.parse(JSON.stringify(settings)))
      if (fail) { fail = false; settings = { ...settings, scenePlans: settings.scenePlans.map(item => ({ ...item })), theme: 'dark' }; throw Error('storage') }
    },
  })
  await expect(management.save({ ...plan, name: 'Edited' }, plan)).rejects.toThrow('scene_plan_save_failed')
  expect(settings).toEqual({ scenePlans: [plan], theme: 'dark' })
  expect(snapshots).toHaveLength(2)
  expect(snapshots[1]).toEqual(settings)
  await management.save({ ...plan, name: 'Edited' }, plan)
  expect(settings.scenePlans[0]).toMatchObject({ name: 'Edited', revision: 2 })
})

test('failed deletion keeps the prior collection and can be retried', async () => {
  let collection = [plan]
  const persist = jest.fn().mockRejectedValueOnce(Error('storage')).mockResolvedValue(undefined)
  const management = createScenePlanManagement({ read: () => collection, publish: value => { collection = value }, persist })
  await expect(management.remove(plan.id, plan)).rejects.toThrow('scene_plan_save_failed')
  expect(collection).toEqual([plan])
  await management.remove(plan.id, plan)
  expect(collection).toEqual([])
})

test.each(['save', 'remove'] as const)('rejects a stale %s success when the committed template is replaced during persistence', async operation => {
  let collection = [plan]
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const persist = jest.fn(() => pending)
  const management = createScenePlanManagement({ read: () => collection, publish: value => { collection = value }, persist })
  const result = (operation === 'save' ? management.save({ ...plan, name: 'Local edit' }, plan) : management.remove(plan.id, plan)).catch(error => error)
  try {
    await Promise.resolve()
    const replacement = { ...plan, name: 'Newer template', revision: 2 }
    collection = [replacement]
    finish()

    expect(await result).toMatchObject({ message: 'scene_plan_conflict' })
    expect(collection).toEqual([replacement])
    expect(persist).toHaveBeenCalledTimes(1)
  } finally { finish() }
})

test('rejects a stale save success when its committed template is deleted during persistence', async () => {
  let collection = [plan]
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const management = createScenePlanManagement({ read: () => collection, publish: value => { collection = value }, persist: () => pending })
  const result = management.save({ ...plan, name: 'Local edit' }, plan).catch(error => error)
  try {
    await Promise.resolve()
    collection = []
    finish()

    expect(await result).toMatchObject({ message: 'scene_plan_conflict' })
    expect(collection).toEqual([])
  } finally { finish() }
})

test('rejects deletion success after a settings reset even when the resulting template list is still empty', async () => {
  let collection = [plan]
  let resetRevision = 0
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const management = createScenePlanManagement({
    read: () => collection, publish: value => { collection = value }, persist: () => pending, getResetRevision: () => resetRevision,
  })
  const result = management.remove(plan.id, plan).catch(error => error)
  try {
    await Promise.resolve()
    collection = []
    resetRevision++
    finish()

    expect(await result).toMatchObject({ message: 'scene_plan_conflict' })
    expect(collection).toEqual([])
  } finally { finish() }
})

test('accepts a committed template when unrelated templates change during persistence', async () => {
  let collection = [plan]
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const management = createScenePlanManagement({ read: () => collection, publish: value => { collection = value }, persist: () => pending })
  const result = management.save({ ...plan, name: 'Local edit' }, plan)
  try {
    await Promise.resolve()
    collection = [{ ...plan, id: 'other' }, { ...collection[0] }]
    finish()

    await expect(result).resolves.toMatchObject({ name: 'Local edit', revision: 2 })
    expect(collection.map(item => item.id)).toEqual(['other', plan.id])
  } finally { finish() }
})

test('does not restore the last plan if settings are cleared during a deletion', async () => {
  let collection = [plan]
  let resetRevision = 0
  const persist = jest.fn(async () => {
    collection = []
    resetRevision++
    throw Error('settings were cleared')
  })
  const management = createScenePlanManagement({
    read: () => collection,
    publish: value => { collection = value },
    persist,
    getResetRevision: () => resetRevision,
  })
  await expect(management.remove(plan.id, plan)).rejects.toThrow('scene_plan_save_failed')
  expect(collection).toEqual([])
  expect(persist).toHaveBeenCalledTimes(1)
})

test('rejects a queued creation from before settings were cleared, while accepting a new request', async () => {
  let collection: ScenePlan[] = []
  let resetRevision = 0
  let signalWriteStarted!: () => void
  const writeStarted = new Promise<void>(resolve => { signalWriteStarted = resolve })
  let rejectFirstWrite!: (error: Error) => void
  const firstWrite = new Promise<void>((_resolve, reject) => { rejectFirstWrite = reject })
  const persist = jest.fn().mockImplementationOnce(() => {
    signalWriteStarted()
    return firstWrite
  }).mockResolvedValue(undefined)
  const management = createScenePlanManagement({
    read: () => collection,
    publish: value => { collection = value },
    persist,
    getResetRevision: () => resetRevision,
  })

  const first = management.save(plan, null)
  await writeStarted
  const queued = management.save({ ...plan, id: 'queued-before-clear' }, null)
  collection = []
  resetRevision++
  rejectFirstWrite(Error('settings were cleared'))

  await expect(first).rejects.toThrow('scene_plan_save_failed')
  await expect(queued).rejects.toThrow('scene_plan_conflict')
  expect(collection).toEqual([])
  expect(persist).toHaveBeenCalledTimes(1)

  const afterClear = { ...plan, id: 'created-after-clear' }
  await expect(management.save(afterClear, null)).resolves.toEqual(afterClear)
  expect(collection).toEqual([afterClear])
  expect(persist).toHaveBeenCalledTimes(2)
})

test('legacy settings omit templates; current snapshots round-trip and export an explicit collection', async () => {
  let record: unknown = { theme: 'light' }
  const persistence = createSettingsPersistence({ read: async () => record, write: async value => { record = JSON.parse(JSON.stringify(value)) } })
  expect(await persistence.load()).not.toHaveProperty('scenePlans')
  const settings = { theme: 'dark', scenePlans: [plan] } as Settings
  await persistence.save(settings)
  expect(await persistence.load()).toEqual(settings)
  expect(sanitizeSettingsForPortableExport({ theme: 'light' } as Settings).scenePlans).toEqual([])
  record = { scenePlans: [{ ...plan, schema: 'future' }] }
  await expect(persistence.load()).rejects.toThrow('Persisted settings record is malformed')
})
