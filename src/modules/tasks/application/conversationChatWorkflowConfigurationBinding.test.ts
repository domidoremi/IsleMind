import { createConversationChatWorkflowRuntimePolicy } from './conversationChatWorkflowRuntimePolicy'
import type { ConversationChatWorkflowRuntimePolicyDependencies, ConversationChatWorkflowRuntimeInput } from './conversationChatWorkflowRuntimePolicy'
import { ANDROID_NOTIFICATION_SETTINGS_WORKFLOW_ID, createAndroidWorkflowCatalog } from './androidWorkflowCatalog'
import { createWorkflowDefinitionPolicy } from './workflowDefinitionPolicy'
import { createWorkflowSkillPolicy } from './workflowSkillPolicy'
import type { SkillDefinition } from '@/types/skillContracts'
import type { RagQueryPlan } from '@/types/contextContracts'
import type { Settings } from '@/types/settingsContracts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}

function fixture() {
  const barrier = deferred<never[]>()
  const retrievalBarrier = deferred<void>()
  const controller = new AbortController()
  const settings = { theme: 'light', language: 'en', defaultProvider: null, fontSize: 16, hapticsEnabled: false,
    memoryEnabled: true, knowledgeEnabled: true, ragMode: 'hybrid', ragProfile: 'deep',
    knowledgeTopK: 3 } as Settings
  const retrieveContext = jest.fn(async (_conversation: unknown, _message: unknown, _signal?: AbortSignal, _configuration?: unknown) => {
    await retrievalBarrier.promise
    return { sources: [], prompt: '' }
  })
  const createRagQueryPlan = jest.fn(input => ({
    id: 'plan', query: input.query, profile: 'deep', profileSource: 'settings', language: 'en',
    intent: 'fact', complexity: 'simple', risk: 'low', rewrittenQueries: [], subQueries: [],
    enabledTechniques: [], retrievalBudget: 3, contextItemBudget: 3,
    tokenBudget: input.settings.knowledgeTopK * 128, createdAt: 1,
  } as RagQueryPlan))
  const dependencies: ConversationChatWorkflowRuntimePolicyDependencies = {
    clock: { now: () => 1 },
    chatEntry: {
      decideConversationChatWorkflowEntry: () => ({
        shouldHandle: true, reason: 'explicit-tool-request', classification: { suggestedToolRequest: undefined }, traces: [],
      } as unknown as ReturnType<ConversationChatWorkflowRuntimePolicyDependencies['chatEntry']['decideConversationChatWorkflowEntry']>),
      resolveConversationChatWorkflowAssistantMessage: async input => {
        await input.ragRuntime!.buildContextPack({ query: 'original query', conversationTitle: 'Original', systemPrompt: '' },
          { signal: controller.signal })
        return { handled: true, reply: { handled: true, content: 'resolved', status: 'done', traces: [] } }
      },
      buildConversationChatWorkflowAssistantMessagePatch: jest.fn(),
    },
    workflows: { definitionPolicy: { validate: jest.fn() },
      skillPolicy: { extractWorkflowDefinitionsFromSkillSnapshot: () => [],
        hasWorkflowDefinitionCandidatesInSkillSnapshot: () => false,
        listBlockedWorkflowStatesForSkillSnapshot: jest.fn(), listEnabledWorkflowIdsForSkillSnapshot: jest.fn() },
      androidCatalog: {} as ConversationChatWorkflowRuntimePolicyDependencies['workflows']['androidCatalog'] },
    search: { filterLocalSearchToolManifests: value => value, isBuiltinSearchToolRequest: () => false,
      shouldExposeLocalSearchTool: () => false },
    tools: { listConversationToolManifests: () => barrier.promise, listStaticConversationToolManifests: () => [] },
    rag: { createConversationRagRuntime: jest.fn(), createRagQueryPlan },
    trace: { projectTrace: value => value, redactSensitiveText: value => value, clampWorkflowOutput: value => value },
  }
  const policy = createConversationChatWorkflowRuntimePolicy(dependencies)
  const input = { conversation: { id: 'conversation', title: 'Original', systemPrompt: '',
    knowledgeSources: ['original-scope'], messages: [] }, content: 'original request',
    settings, retrieveContext, signal: controller.signal } as unknown as ConversationChatWorkflowRuntimeInput
  return { barrier, retrievalBarrier, controller, settings, retrieveContext, createRagQueryPlan, dependencies, policy, input }
}

function selectedWorkflow(installTemplate = false) {
  const f = fixture()
  const definitionPolicy = createWorkflowDefinitionPolicy({
    clock: f.dependencies.clock, generateIdSuffix: () => 'same', redactSensitiveText: value => value,
    resolveUniqueManifest: (request, manifests) => manifests.find(item => item.id === request.toolId),
  })
  const androidCatalog = createAndroidWorkflowCatalog({ definitionPolicy, sanitizeApkUri: () => undefined })
  const workflow = installTemplate
    ? androidCatalog.list().find(item => item.id === ANDROID_NOTIFICATION_SETTINGS_WORKFLOW_ID)!
    : definitionPolicy.create({ name: 'Check sources', steps: [{ id: 'review', title: 'Read source A' }] })
  const saved: SkillDefinition = {
    schema: 'islemind.skill.v1', id: 'selected', layer: 'advanced', name: workflow.name,
    tags: ['agent-workflow', 'workflow:' + workflow.id, 'workflow-status:enabled', 'approval:user-visible'],
    systemPrompt: 'Workflow definition:\n' + definitionPolicy.serialize(workflow),
    priority: 1, createdAt: 1, updatedAt: 1,
  }
  const listSkills = jest.fn(async () => [saved])
  const skillPolicy = createWorkflowSkillPolicy({
    workflowDefinitionPolicy: definitionPolicy, persistence: { listSkills, upsertSkill: jest.fn() },
    now: () => 2, redactSensitiveText: value => value, clampWorkflowOutput: value => value,
    formatToolRequestIdentity: () => '', resolveUniqueManifest: () => undefined,
  })
  const plan = jest.fn(f.dependencies.chatEntry.decideConversationChatWorkflowEntry)
  const run = jest.fn(f.dependencies.chatEntry.resolveConversationChatWorkflowAssistantMessage)
  f.retrievalBarrier.resolve()
  const policy = createConversationChatWorkflowRuntimePolicy({
    ...f.dependencies,
    chatEntry: { ...f.dependencies.chatEntry, decideConversationChatWorkflowEntry: plan, resolveConversationChatWorkflowAssistantMessage: run },
    workflows: { definitionPolicy, skillPolicy, androidCatalog },
  })
  const input: ConversationChatWorkflowRuntimeInput = {
    ...f.input, requestedOutput: 'work-artifact',
    manifests: installTemplate ? [{
      id: 'android:notifications.open_settings', source: 'android', name: 'android.notifications.open_settings',
      description: 'Notification settings', enabled: true, permission: 'read-write',
    }] : [],
    conversation: { ...f.input.conversation, skillSnapshot: {
      skillIds: [saved.id], names: [saved.name], systemPrompt: saved.systemPrompt, variables: {},
    } },
    enabledWorkflowIds: [workflow.id], blockedWorkflowStates: [],
  }
  return { ...f, policy, input, plan, run, listSkills, workflow, saved }
}

it.each([
  ['en', /reapply/i], ['zh-CN', /重新应用/], ['ja', /再適用/],
] as const)('stops before planning and tells the user to reapply a changed workflow (%s)', async (language, nextStep) => {
  const f = selectedWorkflow()
  f.settings.language = language
  f.listSkills.mockResolvedValue([{ ...f.saved, systemPrompt: f.saved.systemPrompt.replace('Read source A', 'Read source B') }])
  const result = await f.policy.resolveConversationChatWorkflowAssistantMessage(f.input)
  expect(result).toMatchObject({ handled: true, reason: 'workflow-invalid', reply: { status: 'skipped' } })
  expect(result.reply.content).toMatch(nextStep)
  expect(result.reply.traces[0].metadata).toMatchObject({
    workflowId: f.workflow.id, reason: 'workflow-invalid', workflowSnapshotChanged: true,
  })
  expect(f.listSkills).toHaveBeenCalledTimes(1)
  expect(f.plan).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
  expect(f.retrieveContext).not.toHaveBeenCalled()
})

it('runs only the newly applied steps, without relaxing a block captured before queueing', async () => {
  const f = selectedWorkflow()
  const systemPrompt = f.saved.systemPrompt.replace('Read source A', 'Read source B')
  f.input.conversation.skillSnapshot!.systemPrompt = systemPrompt
  f.listSkills.mockResolvedValue([{ ...f.saved, systemPrompt }])
  await expect(f.policy.resolveConversationChatWorkflowAssistantMessage({
    ...f.input, blockedWorkflowStates: [{ workflowId: f.workflow.id, reason: 'workflow-review-required' }],
  })).resolves.toMatchObject({ handled: true, reason: 'workflow-review-required' })
  await expect(f.policy.resolveConversationChatWorkflowAssistantMessage(f.input)).resolves.toMatchObject({ reply: { status: 'done' } })
  expect(f.plan).toHaveBeenCalledTimes(1)
  expect(f.run).toHaveBeenCalledTimes(1)
  expect(f.run.mock.calls[0][0].workflowDefinition?.steps.map(step => step.title)).toEqual(['Read source B'])
})

it('never substitutes another plan when the chat contains conflicting copies of one workflow', async () => {
  const f = selectedWorkflow()
  f.input.conversation.skillSnapshot!.systemPrompt += '\n' + f.saved.systemPrompt.replace('Read source A', 'Read source B')
  await expect(f.policy.resolveConversationChatWorkflowAssistantMessage(f.input)).resolves.toMatchObject({
    handled: true, reason: 'workflow-invalid', reply: { status: 'skipped' },
  })
  expect(f.plan).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
})

it('does not replace a removed installed template with the Android catalog entry of the same id', async () => {
  const f = selectedWorkflow(true)
  f.listSkills.mockResolvedValue([])
  for (const workflowId of [undefined, f.workflow.id]) {
    await expect(f.policy.resolveConversationChatWorkflowAssistantMessage({ ...f.input, workflowId })).resolves.toMatchObject({
      handled: true, reason: 'workflow-disabled', reply: { status: 'skipped' },
    })
  }
  expect(f.plan).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
  await f.policy.resolveConversationChatWorkflowAssistantMessage({
    ...f.input, workflowId: f.workflow.id, conversation: { ...f.input.conversation, skillSnapshot: undefined },
    enabledWorkflowIds: [],
  })
  expect(f.run).toHaveBeenCalledTimes(1)
  expect(f.run.mock.calls[0][0].workflowDefinition?.id).toBe(f.workflow.id)
})

it('does not dispatch after a failed approval read or consult skills for a separate explicit tool', async () => {
  const f = selectedWorkflow()
  f.listSkills.mockRejectedValue(new Error('Skill storage unavailable'))
  await expect(f.policy.resolveConversationChatWorkflowAssistantMessage(f.input)).rejects.toThrow('Skill storage unavailable')
  expect(f.plan).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
  const explicitToolRequest = { name: 'read_note', source: 'builtin' } as const
  await f.policy.resolveConversationChatWorkflowAssistantMessage({ ...f.input, explicitToolRequest })
  expect(f.listSkills).toHaveBeenCalledTimes(1)
  expect(f.run.mock.calls[0][0]).toMatchObject({ explicitToolRequest, workflowDefinition: undefined })
})

it.each(['before', 'during'] as const)('honors cancellation %s the approval check without planning or reading further', async phase => {
  const f = selectedWorkflow()
  const read = deferred<SkillDefinition[]>()
  f.listSkills.mockReturnValueOnce(read.promise)
  f.run.mockImplementationOnce(async input => {
    expect(input.forceConversationChatWorkflowCancellation).toBe(true)
    expect(input.signal?.aborted).toBe(true)
    expect(input.workflowDefinition).toBeUndefined()
    return { handled: true, reply: { handled: true, content: 'cancelled', status: 'cancelled', traces: [] } }
  })
  if (phase === 'before') f.controller.abort()
  const pending = f.policy.resolveConversationChatWorkflowAssistantMessage({ ...f.input, enabledWorkflowIds: undefined })
  if (phase === 'during') f.controller.abort()
  read.resolve([f.saved])
  await expect(pending).resolves.toMatchObject({ handled: true, reply: { status: 'cancelled' } })
  expect(f.listSkills).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1)
  expect(f.plan).not.toHaveBeenCalled()
  expect(f.retrieveContext).not.toHaveBeenCalled()
})

it('never auto-selects the other skill when a stacked workflow changes, but respects an explicit unaffected choice', async () => {
  const f = selectedWorkflow()
  const second = {
    ...f.saved, id: 'second', tags: f.saved.tags.map(tag => tag.replace(f.workflow.id, 'other')),
    systemPrompt: f.saved.systemPrompt.replace(f.workflow.id, 'other').replace('Read source A', 'Read source C'),
  }
  f.input.conversation.skillSnapshot!.skillIds.push(second.id)
  f.input.conversation.skillSnapshot!.systemPrompt += '\n' + second.systemPrompt
  f.input.enabledWorkflowIds!.push('other')
  f.listSkills.mockResolvedValue([{ ...f.saved, systemPrompt: f.saved.systemPrompt.replace('Read source A', 'Read source B') }, second])
  await expect(f.policy.resolveConversationChatWorkflowAssistantMessage(f.input)).resolves.toMatchObject({
    handled: true, reason: 'workflow-invalid', reply: { status: 'skipped' },
  })
  expect(f.plan).not.toHaveBeenCalled()
  await f.policy.resolveConversationChatWorkflowAssistantMessage({ ...f.input, workflowId: 'other' })
  expect(f.run).toHaveBeenCalledTimes(1)
  expect(f.run.mock.calls[0][0].workflowDefinition?.id).toBe('other')
})

it('passes captured workflow settings and provider:null to the local retrieval port after catalog admission', async () => {
  const { barrier, retrievalBarrier, controller, settings, retrieveContext, createRagQueryPlan, policy, input } = fixture()
  const pending = policy.resolveConversationChatWorkflowAssistantMessage(input)
  settings.knowledgeEnabled = false
  settings.knowledgeTopK = 99
  input.conversation.knowledgeSources!.push('later-scope')
  barrier.resolve([])
  for (let index = 0; index < 8; index++) await Promise.resolve()
  expect(retrieveContext).toHaveBeenCalledWith(
    expect.objectContaining({ knowledgeSources: ['original-scope'] }),
    expect.objectContaining({ content: 'original query' }), controller.signal,
    { settings: { theme: 'light', language: 'en', defaultProvider: null, fontSize: 16, hapticsEnabled: false,
      memoryEnabled: true, knowledgeEnabled: true, ragMode: 'hybrid', ragProfile: 'deep', knowledgeTopK: 3 }, provider: null },
  )
  retrievalBarrier.resolve()
  await expect(pending).resolves.toMatchObject({ handled: true })
  expect(createRagQueryPlan).toHaveBeenCalledWith(expect.objectContaining({ settings: expect.objectContaining({ knowledgeTopK: 3 }) }))
})

it.each(['completed', 'cancelled'] as const)('keeps the context-pack request and original signal across a %s retrieval await', async mode => {
  const f = fixture()
  const observeContextPack = jest.fn()
  f.dependencies.chatEntry.resolveConversationChatWorkflowAssistantMessage = async input => {
    const request = { query: 'original query', conversationTitle: 'Original',
      systemPrompt: 'original prompt', maxContextItems: 1 }
    const options = { signal: f.controller.signal }
    const pendingPack = input.ragRuntime!.buildContextPack(request, options)
    request.query = 'later query'
    request.conversationTitle = 'Later'
    request.systemPrompt = 'later prompt'
    request.maxContextItems = 99
    options.signal = new AbortController().signal
    observeContextPack(await pendingPack)
    return { handled: true, reply: { handled: true, content: 'resolved', status: 'done', traces: [] } }
  }
  const policy = createConversationChatWorkflowRuntimePolicy(f.dependencies)
  let settled = false
  const pending = policy.resolveConversationChatWorkflowAssistantMessage(f.input)
    .finally(() => { settled = true })
  f.barrier.resolve([])
  for (let index = 0; index < 8; index++) await Promise.resolve()
  expect(f.retrieveContext).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'Original', systemPrompt: 'original prompt' }),
    expect.objectContaining({ content: 'original query' }), f.controller.signal,
    expect.objectContaining({ provider: null }),
  )
  if (mode === 'cancelled') f.controller.abort()
  await Promise.resolve()
  expect(settled).toBe(false)
  f.retrievalBarrier.resolve()
  if (mode === 'cancelled') {
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(observeContextPack).not.toHaveBeenCalled()
    expect(f.createRagQueryPlan).not.toHaveBeenCalled()
  } else {
    await expect(pending).resolves.toMatchObject({ handled: true })
    expect(f.createRagQueryPlan).toHaveBeenCalledWith(expect.objectContaining({
      query: 'original query', conversationTitle: 'Original', systemPrompt: 'original prompt', maxContextItems: 1,
    }))
  }
})
