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
