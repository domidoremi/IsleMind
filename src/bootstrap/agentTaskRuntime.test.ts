import { agentTaskRuntime } from './agentTaskRuntime'
import { applicationAssistantRuntime, assistantRunPersistence } from './applicationAssistantRuntime'
import { documentLibrary } from './documentLibrary'

jest.mock('./applicationAssistantRuntime', () => ({
  applicationAssistantRuntime: { getRun: jest.fn() },
  assistantRunPersistence: { listCitations: jest.fn(async () => [
    { citationId: '1', title: 'Source', url: 'https://example.org/source' },
  ]) },
}))
jest.mock('./documentLibrary', () => ({ documentLibrary: { create: jest.fn() } }))
jest.mock('./assistantExecutionHostRuntime', () => ({ assistantExecutionHost: {} }))
jest.mock('./assistantRunGovernance', () => ({}))
jest.mock('./conversationModelOperationRuntime', () => ({}))
jest.mock('./providerRuntime', () => ({}))
jest.mock('./conversationPersistence', () => ({}))
jest.mock('./applicationDataRecords', () => ({}))
jest.mock('./agentDefinitionManagement', () => ({}))
jest.mock('./taskRuntime', () => ({}))
jest.mock('@/store/settingsStore', () => ({}))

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
  await expect(agentTaskRuntime.saveDocument('example', 'Empty')).rejects.toThrow('Only a completed result can be saved')
  expect(assistantRunPersistence.listCitations).not.toHaveBeenCalled()
  expect(documentLibrary.create).not.toHaveBeenCalled()
})
