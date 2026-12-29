import { createAgentDefinition, freezeAgentDefinition, type AgentDefinition, type StartAssistantRunInput } from '@/modules/assistant-runtime'
import type { ContextSnapshotRecord } from '@/modules/knowledge'
import { agentTaskRuntime } from './agentTaskRuntime'
import { applicationAssistantRuntime, assistantRunPersistence } from './applicationAssistantRuntime'
import { documentLibrary } from './documentLibrary'
import { agentDefinitionManagement } from './agentDefinitionManagement'
import { assistantExecutionHost } from './assistantExecutionHostRuntime'
import { createConversationModelOperationSession } from './conversationModelOperationRuntime'

const mockStart = jest.fn(async ({ runId }: StartAssistantRunInput) => ({ ok: true, value: { id: runId } }))
const mockResume = jest.fn(async () => ({ ok: true, value: { id: 'resumed' } }))
const mockSnapshots = new Map<string, ContextSnapshotRecord>()

jest.mock('./applicationAssistantRuntime', () => ({
  applicationAssistantRuntime: { getRun: jest.fn() },
  bindAssistantRuntimeGateway: () => ({ start: mockStart, resume: mockResume }),
  assistantRunPersistence: { listCitations: jest.fn(async () => [
    { citationId: '1', title: 'Source', url: 'https://example.org/source' },
  ]) },
}))
jest.mock('./documentLibrary', () => ({ documentLibrary: { create: jest.fn(), get: jest.fn() } }))
jest.mock('./assistantExecutionHostRuntime', () => ({ assistantExecutionHost: { enableBackground: jest.fn(), prepareUserResume: jest.fn() } }))
jest.mock('./assistantRunGovernance', () => ({}))
jest.mock('./conversationModelOperationRuntime', () => ({ createConversationModelOperationSession: jest.fn(async () => ({ scope: 'normal' })) }))
jest.mock('./providerRuntime', () => ({ createProviderRuntimeAdapter: () => ({}) }))
jest.mock('./agentModelBinding', () => ({ assertAgentModelBinding: jest.fn() }))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: {
  loadRecord: async () => ({ id: 'chat', messages: [{ role: 'user', content: 'old conversation' }] }),
} }))
jest.mock('./applicationDataRecords', () => ({ readApplicationDataRecord: async () => [
  { id: 'notes', name: 'Notes', systemPrompt: 'Outline only', allowedToolIds: ['extra'] },
] }))
jest.mock('./agentDefinitionManagement', () => ({ agentDefinitionManagement: { get: jest.fn() } }))
jest.mock('./taskRuntime', () => ({}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {},
  hydrateProviderKey: async () => ({ id: 'provider', type: 'openai-compatible', enabled: true }),
}) } }))
jest.mock('expo-crypto', () => ({ randomUUID: () => 'example' }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('@/modules/providers', () => ({ ...jest.requireActual('@/modules/providers'), createProviderGateway: () => ({}) }))
jest.mock('@/modules/knowledge', () => ({
  ...jest.requireActual('@/modules/knowledge'),
  createSqliteContextSnapshotRepository: () => ({
    save: async (record: ContextSnapshotRecord) => { mockSnapshots.set(record.snapshot.id, record) },
    get: async (id: string) => mockSnapshots.get(id),
  }),
}))

describe('task admission and recovery', () => {
  const input = { conversationId: 'chat', agentId: 'agent', agentRevision: 1, text: '  Summarize  ' }
  const document = { documentId: 'd'.repeat(512), title: 'Notes', revision: 'r'.repeat(512) }
  const saved = { schema: 'islemind.saved-document.v2' as const, id: document.documentId, title: document.title,
    body: 'saved text', revision: document.revision, createdAt: 1, updatedAt: 2 }
  let agent: AgentDefinition
  beforeEach(() => {
    jest.clearAllMocks(); mockSnapshots.clear()
    agent = createAgentDefinition({ id: 'agent', name: 'Editor', providerId: 'provider', modelId: 'model' })
    agent.modelBinding.actionCapability = 'native_tool_calling'
    agent.delegateAgentIds = ['helper']; agent.allowedToolIds = ['write']; agent.knowledgeIds = ['source']; agent.skillIds = ['notes']
    jest.mocked(agentDefinitionManagement.get).mockResolvedValue(agent)
    jest.mocked(documentLibrary.get).mockResolvedValue(saved)
  })

  it('captures the reviewed text once and restores its narrowed authority without reopening the document or the agent', async () => {
    const run = await agentTaskRuntime.start({ ...input, document })
    const binding = mockStart.mock.calls[0][0]
    expect(binding.agentDefinition).toMatchObject({ modelBinding: { actionCapability: 'text_only' },
      allowedToolIds: [], delegateAgentIds: [], knowledgeIds: [], children: { maxConcurrent: 0, maxTotal: 0, maxDepth: 0 } })
    expect(binding.agentResolver).toBeUndefined()
    expect(binding.modelOperationSession).toBeUndefined()
    expect(agent.allowedToolIds).toEqual(['write'])
    expect(binding.request.systemPrompt).toContain('Outline only')
    expect(binding.request.messages).toHaveLength(1)
    const text = binding.request.messages[0].text
    expect(text).toMatch(/^Summarize/)
    expect(text.match(/saved text/g)).toHaveLength(1)
    expect(text).not.toContain('old conversation')
    expect(binding.context.conversationMessageIds).toEqual([])
    expect(binding.context.attachmentIds).toEqual([expect.stringMatching(/^task-document:v1:[a-f0-9]{64}$/)])
    expect(JSON.stringify(mockSnapshots.get(binding.context.id))).not.toContain('saved text')
    jest.mocked(documentLibrary.get).mockResolvedValue(undefined)
    expect(await agentTaskRuntime.inputDocumentTitle(binding.context.id, 'chat')).toBe('Notes')
    expect(await agentTaskRuntime.inputDocumentTitle(binding.context.id, 'other')).toBeUndefined()
    jest.mocked(applicationAssistantRuntime.getRun).mockResolvedValueOnce({ ...run, conversationId: 'chat', status: 'paused', journalSequence: 4,
      engineVersion: 'islemind.harness.v1', agentDefinition: freezeAgentDefinition(binding.agentDefinition!) })
    await agentTaskRuntime.resume(run.id, 4)
    expect(mockResume).toHaveBeenCalledWith({ runId: run.id, expectedJournalSequence: 4, modelOperationSession: undefined, agentResolver: undefined })
    expect(createConversationModelOperationSession).not.toHaveBeenCalled()
    expect(documentLibrary.get).toHaveBeenCalledTimes(1)
    expect(agentDefinitionManagement.get).toHaveBeenCalledTimes(1)
  })

  it('does not transfer a resume command to a newer pause of the same run', async () => {
    const run = await agentTaskRuntime.start(input)
    jest.mocked(applicationAssistantRuntime.getRun).mockResolvedValueOnce({ ...run, conversationId: 'chat', status: 'paused', journalSequence: 8,
      engineVersion: 'islemind.harness.v1', agentDefinition: freezeAgentDefinition(agent) })
    await expect(agentTaskRuntime.resume(run.id, 3)).rejects.toThrow('taskScope.pauseChanged')
    expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    expect(mockResume).not.toHaveBeenCalled()
  })

  it('narrows a text-only request by choice, without changing the next normal task', async () => {
    await agentTaskRuntime.start({ ...input, analysisOnly: true })
    expect(mockStart.mock.calls[0][0]).toMatchObject({ modelOperationSession: undefined, agentResolver: undefined,
      agentDefinition: { allowedToolIds: [], delegateAgentIds: [] } })
    await agentTaskRuntime.start(input)
    expect(mockStart.mock.calls[1][0]).toMatchObject({ modelOperationSession: { scope: 'normal' },
      agentResolver: { resolve: expect.any(Function) }, agentDefinition: agent, request: { messages: [{ text: 'Summarize' }] } })
    expect(createConversationModelOperationSession).toHaveBeenCalledTimes(1)
  })

  it('checks the agent revision and independent review before reading the input', async () => {
    await expect(agentTaskRuntime.start({ ...input, document, agentRevision: 2 })).rejects.toThrow('taskScope.agentChanged')
    agent.reviewerPolicy = { mode: 'read_only', agentId: 'review', maxReviews: 1 }
    await expect(agentTaskRuntime.start({ ...input, document })).rejects.toThrow('taskScope.requiresReview')
    await expect(agentTaskRuntime.start({ ...input, analysisOnly: true })).rejects.toThrow('taskScope.requiresReview')
    expect(documentLibrary.get).not.toHaveBeenCalled()
    expect(mockStart).not.toHaveBeenCalled()
  })

  it.each([undefined, { ...saved, revision: 'new' }, { ...saved, title: 'Other' }, { ...saved, body: 'x'.repeat(48_001) }])(
    'rejects a missing, replaced or invalid input before background admission (%#)', async (replacement) => {
      jest.mocked(documentLibrary.get).mockResolvedValueOnce(replacement)
      await expect(agentTaskRuntime.start({ ...input, document, background: true })).rejects.toThrow('taskScope.reselect')
      expect(mockSnapshots.size).toBe(0)
      expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
      expect(mockStart).not.toHaveBeenCalled()
    })
})

function completedResult(outputText: string) {
  jest.clearAllMocks()
  jest.mocked(applicationAssistantRuntime.getRun).mockResolvedValueOnce({
    status: 'succeeded', result: { outputText, streamEventCount: 1 },
  } as Awaited<ReturnType<typeof applicationAssistantRuntime.getRun>>)
}

it('saves the visible task output with its formatting and references', async () => {
  completedResult('  Draft <think>hidden notes</think>answer [1]\n')
  await agentTaskRuntime.saveDocument('example', ' Reviewed ')
  expect(documentLibrary.create).toHaveBeenCalledWith({
    title: 'Reviewed', body: '  Draft answer [1]\n\n\n---\n[1] Source\nhttps://example.org/source',
  })
})

it('rejects a task with only private output before attaching references', async () => {
  completedResult('  <islemind_delegate>hidden task</islemind_delegate>\n')
  await expect(agentTaskRuntime.saveDocument('example', 'Empty')).rejects.toThrow('Only visible output from a finished task can be saved')
  expect(assistantRunPersistence.listCitations).not.toHaveBeenCalled()
  expect(documentLibrary.create).not.toHaveBeenCalled()
})

it.each(['failed', 'cancelled'] as const)('saves the visible partial %s output and references without changing the task', async status => {
  jest.clearAllMocks()
  const output = '  Retained draft [1]\r\n\nLast paragraph  \n'
  jest.mocked(applicationAssistantRuntime.getRun).mockResolvedValueOnce({
    status, checkpoint: { outputText: '<think>Private notes</think>' + output, streamEventCount: 4 },
  } as Awaited<ReturnType<typeof applicationAssistantRuntime.getRun>>)
  const saved = { id: 'partial-document' }
  jest.mocked(documentLibrary.create).mockResolvedValueOnce(saved as Awaited<ReturnType<typeof documentLibrary.create>>)

  await expect(agentTaskRuntime.saveDocument('example', ' Partial draft ')).resolves.toBe(saved)
  expect(documentLibrary.create).toHaveBeenCalledTimes(1)
  expect(documentLibrary.create).toHaveBeenCalledWith({
    title: 'Partial draft', body: output + '\n\n---\n[1] Source\nhttps://example.org/source',
  })
  expect(applicationAssistantRuntime.getRun).toHaveBeenCalledTimes(1)
})

it.each(['failed', 'cancelled'] as const)('uses the displayed result rather than an older checkpoint for a %s task', async status => {
  jest.clearAllMocks()
  jest.mocked(applicationAssistantRuntime.getRun).mockResolvedValueOnce({
    status, result: { outputText: 'Visible final snapshot', streamEventCount: 4 },
    checkpoint: { outputText: 'Older checkpoint', streamEventCount: 3 },
  } as Awaited<ReturnType<typeof applicationAssistantRuntime.getRun>>)
  await agentTaskRuntime.saveDocument('example', 'Visible snapshot')
  expect(documentLibrary.create).toHaveBeenCalledWith(expect.objectContaining({
    body: 'Visible final snapshot\n\n---\n[1] Source\nhttps://example.org/source',
  }))
})

it.each(['failed', 'cancelled'] as const)('rejects a %s task whose displayed result is private instead of saving an older checkpoint', async status => {
  jest.clearAllMocks()
  jest.mocked(applicationAssistantRuntime.getRun).mockResolvedValueOnce({
    status, result: { outputText: '<think>Private notes</think>', streamEventCount: 4 },
    checkpoint: { outputText: 'Older checkpoint', streamEventCount: 3 },
  } as Awaited<ReturnType<typeof applicationAssistantRuntime.getRun>>)
  await expect(agentTaskRuntime.saveDocument('example', 'Not displayed')).rejects.toThrow()
  expect(assistantRunPersistence.listCitations).not.toHaveBeenCalled()
  expect(documentLibrary.create).not.toHaveBeenCalled()
})

it.each(['queued', 'running', 'paused', 'awaiting-confirmation', 'succeeded', 'failed', 'cancelled'] as const)(
  'rejects a %s task without an eligible visible snapshot before reading sources', async status => {
    jest.clearAllMocks()
    jest.mocked(applicationAssistantRuntime.getRun).mockResolvedValueOnce({
      status, checkpoint: { outputText: status === 'failed' || status === 'cancelled'
        ? '  <islemind_delegate>Private envelope</islemind_delegate>\n' : 'Unfinished checkpoint', streamEventCount: 1 },
      ...(!['succeeded', 'failed', 'cancelled'].includes(status)
        && { result: { outputText: 'Not a finished result', streamEventCount: 1 } }),
    } as Awaited<ReturnType<typeof applicationAssistantRuntime.getRun>>)
    await expect(agentTaskRuntime.saveDocument('example', 'Not saved')).rejects.toThrow()
    expect(assistantRunPersistence.listCitations).not.toHaveBeenCalled()
    expect(documentLibrary.create).not.toHaveBeenCalled()
  },
)
