import type { ScenePlan } from '@/core'
import type { ScenePlanCatalog } from './scenePlanWorkspacePort'
import { scenePlanFromForm, scenePlanToForm } from './scenePlanForm'

const plan: ScenePlan = { schema: 'islemind.scene-plan.v1', id: 'scene', name: 'Research', revision: 1, configuration: {} }
const catalog: ScenePlanCatalog = { tools: [], knowledge: [], skills: [], skillVariables: { s: [
  { name: 'count', type: 'number' }, { name: 'enabled', type: 'boolean' }, { name: 'topic', type: 'text' },
] } }

test('selected resources require a selection while none persists an explicit empty list', () => {
  const form = scenePlanToForm(plan, 0.8)
  form.resourceModes.enabledTools = 'selected'
  expect(scenePlanFromForm(form, catalog)).toBeUndefined()
  form.resourceModes.enabledTools = 'none'
  expect(scenePlanFromForm(form, catalog)?.configuration.enabledTools).toEqual([])
  form.resourceModes.enabledTools = 'keep'
  expect(scenePlanFromForm(form, catalog)?.configuration.enabledTools).toBeUndefined()
})

test.each(['10', '10.12345', '29', '55', '57.5', '199.9999', '200'])('round-trips a %s percent threshold without extra digits', text => {
  const ratio = Number(text) / 100
  const form = scenePlanToForm({ ...plan, configuration: { contextPolicy: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: ratio } } }, 0.8)
  expect(form.thresholdText).toBe(text)
  expect(scenePlanToForm(plan, ratio).thresholdText).toBe(text)
  expect(scenePlanFromForm(form, catalog)?.configuration.contextPolicy?.remoteCompactThreshold).toBe(ratio)
})

test('retains the full saved threshold when editing a different field and accepts an explicit replacement', () => {
  const ratio = 1 / 3
  const form = scenePlanToForm({ ...plan, configuration: { contextPolicy: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: ratio } } }, 0.8)
  form.plan.name = 'Reading'
  expect(form.thresholdText).toBe('33.33333')
  expect(scenePlanFromForm(form, catalog)?.configuration.contextPolicy?.remoteCompactThreshold).toBe(ratio)
  form.thresholdText = '29'
  expect(scenePlanFromForm(form, catalog)?.configuration.contextPolicy?.remoteCompactThreshold).toBe(0.29)
})

test.each(['', '.', '0', '9', '201', '65x'])('retains but rejects invalid threshold draft %s', text => {
  const form = scenePlanToForm({ ...plan, configuration: { contextPolicy: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.8 } } }, 0.8)
  form.thresholdText = text
  expect(scenePlanFromForm(form, catalog)).toBeUndefined()
  expect(form.thresholdText).toBe(text)
})

test('converts typed variable input only on save and rejects invalid numeric or boolean text', () => {
  const form = scenePlanToForm({ ...plan, configuration: { skillIds: ['s'] } }, 0.8)
  form.variableDrafts = { count: '2', enabled: 'false', topic: 'draft topic' }
  expect(scenePlanFromForm(form, catalog)?.configuration.skillVariables).toEqual({ count: 2, enabled: false, topic: 'draft topic' })
  form.variableDrafts.count = '2x'
  expect(scenePlanFromForm(form, catalog)).toBeUndefined()
  expect(form.variableDrafts.count).toBe('2x')
})

test('rejects a removed choice without rewriting the draft and accepts a replacement', () => {
  const form = scenePlanToForm({ ...plan, configuration: { skillIds: ['s'] } }, 0.8)
  const choices: ScenePlanCatalog = { ...catalog, skillVariables: { s: [{ name: 'tone', type: 'choice', options: ['plain', 'short'] }] } }
  form.variableDrafts = { tone: 'old' }
  expect(scenePlanFromForm(form, choices)).toBeUndefined()
  expect(form.variableDrafts.tone).toBe('old')
  form.variableDrafts.tone = 'short'
  expect(scenePlanFromForm(form, choices)?.configuration.skillVariables).toEqual({ tone: 'short' })
})

test('saves only variables still declared after a skill is removed without clearing its unsaved draft', () => {
  const skills: ScenePlanCatalog = { ...catalog, skillVariables: { ...catalog.skillVariables, removed: [
    { name: 'topic', type: 'text' }, { name: 'audience', type: 'text' },
  ] } }
  const form = scenePlanToForm({ ...plan, configuration: { skillIds: ['s', 'removed'],
    skillVariables: { count: 2, topic: 'shared topic', audience: 'previous audience' } } }, 0.8)
  form.variableDrafts.audience = 'unsaved audience'
  form.plan.configuration.skillIds = ['s']
  expect(scenePlanFromForm(form, skills)?.configuration.skillVariables).toEqual({ count: 2, topic: 'shared topic' })
  form.plan.configuration.skillIds = ['s', 'removed']
  expect(scenePlanFromForm(form, skills)?.configuration.skillVariables).toEqual({ count: 2, topic: 'shared topic', audience: 'unsaved audience' })
})

test.each([['unavailable', undefined], ['missing a selected skill', catalog]] as const)(
  'preserves saved values when the catalog is %s', (_reason, skills) => {
    const form = scenePlanToForm({ ...plan, configuration: { skillIds: ['s', 'missing'],
      skillVariables: { count: 2, enabled: false, audience: 'previous audience' } } }, 0.8)
    form.plan.name = 'Updated name'
    expect(scenePlanFromForm(form, skills)).toMatchObject({ name: 'Updated name', configuration: {
      skillIds: ['s', 'missing'], skillVariables: { count: 2, enabled: false, audience: 'previous audience' },
    } })
  },
)

test('opening a form detaches template references and preserves threshold text across other edits', () => {
  const original: ScenePlan = { ...plan, configuration: { knowledgeSources: ['A'] } }
  const form = scenePlanToForm(original, 0.8)
  original.configuration.knowledgeSources!.push('B')
  expect(form.plan.configuration.knowledgeSources).toEqual(['A'])
  expect({ ...form, plan: { ...form.plan, name: 'Writing' } }.thresholdText).toBe('80')
})
