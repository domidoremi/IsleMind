import { createWorkflowSkillPolicy, type WorkflowSkillPolicyDependencies } from './workflowSkillPolicy'
import { createWorkflowDefinitionPolicy, type WorkflowDefinitionRecord } from './workflowDefinitionPolicy'
import type { SkillDefinition } from '@/types/skillContracts'

const original: SkillDefinition = {
  schema: 'islemind.skill.v1', id: 'workflow-skill', name: 'Reviewed workflow',
  layer: 'base', systemPrompt: 'Saved workflow', priority: 0,
  tags: ['agent-workflow', 'workflow:local', 'workflow-status:enabled', 'approval:user-visible'],
  createdAt: 1, updatedAt: 2,
}

function fixture() {
  const listSkills = jest.fn().mockResolvedValue([original])
  const upsertSkill = jest.fn().mockImplementation(async skill => skill)
  const policy = createWorkflowSkillPolicy({
    workflowDefinitionPolicy: {} as WorkflowSkillPolicyDependencies['workflowDefinitionPolicy'],
    persistence: { listSkills, upsertSkill }, now: () => 3,
    redactSensitiveText: value => value, clampWorkflowOutput: (value, limit) => value.slice(0, limit),
    formatToolRequestIdentity: request => request?.toolId ?? '', resolveUniqueManifest: () => undefined,
  })
  return { policy, listSkills, upsertSkill }
}

it('binds a confirmed workflow state change to the shown skill rather than silently adopting a competing edit', async () => {
  const f = fixture()
  f.listSkills.mockResolvedValue([{ ...original, systemPrompt: 'Concurrent workflow' }])
  f.upsertSkill.mockRejectedValue(Object.assign(new Error('changed'), { name: 'ConversationSkillConflictError' }))
  await expect(f.policy.saveApprovedWorkflowSkillState({
    skill: original, state: 'disabled', approval: { approved: true },
  })).rejects.toMatchObject({ name: 'ConversationSkillConflictError' })
  expect(f.upsertSkill).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ expectedSkill: original }))
})

it('does not enable or disable a workflow after its pending local read is cancelled', async () => {
  const f = fixture()
  let resolve!: (skills: SkillDefinition[]) => void
  f.listSkills.mockImplementationOnce(() => new Promise<SkillDefinition[]>(settle => { resolve = settle }))
  const controller = new AbortController()
  const pending = f.policy.saveApprovedWorkflowSkillState({
    skill: original, state: 'disabled', approval: { approved: true }, signal: controller.signal,
  })
  controller.abort()
  resolve([original])
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(f.upsertSkill).not.toHaveBeenCalled()
})

function suggestionFixture() {
  let skills: SkillDefinition[] = []
  const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value))
  const listSkills = jest.fn(async () => copy(skills))
  const upsertSkill = jest.fn(async (skill: SkillDefinition) => {
    skills = [copy(skill)]
    return copy(skill)
  })
  const workflowDefinitionPolicy = createWorkflowDefinitionPolicy({
    clock: { now: () => 10 }, generateIdSuffix: () => 'test', redactSensitiveText: value => value,
  })
  const policy = createWorkflowSkillPolicy({
    workflowDefinitionPolicy, persistence: { listSkills, upsertSkill }, now: () => 20,
    redactSensitiveText: value => value, clampWorkflowOutput: (value, limit) => value.slice(0, limit),
    formatToolRequestIdentity: request => request?.toolId ?? '', resolveUniqueManifest: () => undefined,
  })
  function suggest(patch: Partial<WorkflowDefinitionRecord> = {}) {
    return policy.createWorkflowSkillSuggestion({
      workflow: workflowDefinitionPolicy.create({
        id: 'agent-workflow-reviewed', name: 'Review sources', description: 'Keep the approved source order.',
        steps: [{ id: 'review', title: 'Read source A', acceptance: ['Source A checked'] }],
        permissionCeiling: 'read-only', expectedOutput: 'reply', now: 10, ...patch,
      }),
      manifests: [], now: 15,
    })
  }
  const approval = { approved: true, approvedBy: 'chat-message', approvedAt: 20, visibleSummary: 'Reviewed source A' }
  const save = (suggestion = suggest()) => policy.saveApprovedWorkflowSkillSuggestion({ suggestion, approval })
  return { policy, listSkills, upsertSkill, suggest, save, get: () => copy(skills), replace: (value: SkillDefinition[]) => { skills = copy(value) } }
}

it.each<[string, Partial<WorkflowDefinitionRecord>]>([
  ['steps', { steps: [{ id: 'review', title: 'Read source B', acceptance: ['Source B checked'] }] }],
  ['acceptance', { acceptanceChecks: ['Verify both sources before answering'] }],
  ['permission', { permissionCeiling: 'read-write' }],
  ['output', { expectedOutput: 'handoff' }],
  ['description', { description: 'Use a different source order.' }],
])('rejects changed %s under the same workflow id and name without changing the saved skill', async (_name, patch) => {
  const f = suggestionFixture()
  await expect(f.save()).resolves.toMatchObject({ ok: true, status: 'saved' })
  const saved = f.get()
  f.upsertSkill.mockClear()
  const replacement = f.suggest(patch)
  expect(replacement.ok).toBe(true)
  await expect(f.save(replacement)).resolves.toMatchObject({ ok: false, status: 'blocked', reason: 'skill_id_conflict' })
  expect(f.upsertSkill).not.toHaveBeenCalled()
  expect(f.get()).toEqual(saved)
})

it('does not claim an edited or unapproved local skill is the reviewed saved suggestion', async () => {
  const f = suggestionFixture()
  await f.save()
  const saved = f.get()[0]
  for (const local of [
    { ...saved, systemPrompt: `${saved.systemPrompt}\nKeep my local edit.` },
    { ...saved, model: 'my-local-model' },
    { ...saved, description: 'Keep my local description.' },
    { ...saved, tags: saved.tags.map(tag => tag === 'workflow-status:enabled' ? 'workflow-status:disabled' : tag) },
    { ...saved, tags: saved.tags.filter(tag => tag !== 'approval:user-visible') },
    { ...saved, tags: [...saved.tags, 'workflow-import:review-required'] },
  ]) {
    f.replace([local])
    f.upsertSkill.mockClear()
    await expect(f.save()).resolves.toMatchObject({ ok: false, reason: 'skill_id_conflict' })
    expect(f.upsertSkill).not.toHaveBeenCalled()
    expect(f.get()).toEqual([local])
  }
})

it('keeps an equivalent approved save idempotent when only approval metadata or storage time changes', async () => {
  const f = suggestionFixture()
  await f.save()
  const local = { ...f.get()[0], updatedAt: 999, description: 'Keep the approved source order.\nApproval: Later local approval' }
  local.tags = [...local.tags.filter(tag => !tag.startsWith('approved-at:')), 'approved-at:999'].reverse()
  f.replace([local])
  f.upsertSkill.mockClear()
  await expect(f.save()).resolves.toMatchObject({ ok: true, status: 'already_saved', skill: local })
  expect(f.upsertSkill).not.toHaveBeenCalled()
  expect(f.get()).toEqual([local])
})

it('does not report a failed insert-only save as saved or retry it over a concurrent skill', async () => {
  const f = suggestionFixture()
  f.upsertSkill.mockRejectedValueOnce(Object.assign(new Error('Changed during save'), { name: 'ConversationSkillConflictError' }))
  await expect(f.save()).rejects.toMatchObject({ name: 'ConversationSkillConflictError' })
  expect(f.upsertSkill).toHaveBeenCalledTimes(1)
  expect(f.upsertSkill).toHaveBeenCalledWith(expect.anything(), { expectedSkill: null, signal: undefined })
  expect(f.get()).toEqual([])
})

it('does not return already saved after cancellation during the saved-skill lookup', async () => {
  const f = suggestionFixture()
  await f.save()
  let resolve!: (skills: SkillDefinition[]) => void
  f.listSkills.mockImplementationOnce(() => new Promise<SkillDefinition[]>(settle => { resolve = settle }))
  f.upsertSkill.mockClear()
  const controller = new AbortController()
  const pending = f.policy.saveApprovedWorkflowSkillSuggestion({
    suggestion: f.suggest(), approval: { approved: true }, signal: controller.signal,
  })
  controller.abort()
  resolve(f.get())
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(f.upsertSkill).not.toHaveBeenCalled()
})
