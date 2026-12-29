import { Suspense, type ComponentType, type ReactNode } from 'react'
import { render, waitFor } from '@testing-library/react-native'
import type { AssistantRun } from '@/modules/assistant-runtime'
import { AgentTasksScreen } from '@/presentation/features/agents/AgentTasksScreen'
import AgentTasksRoute from '../../app/agent'

const mockPublicStart = jest.fn()
const mockReadRun = jest.fn(async () => undefined)
const mockStartTask = jest.fn(async () => ({ id: 'synthetic-admitted-task' } as AssistantRun))
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ conversationId: 'synthetic-conversation' }),
  useFocusEffect: jest.fn(), router: { push: jest.fn(), canGoBack: () => false, replace: jest.fn() },
}))
jest.mock('@/utils/lazyLoad', () => ({
  createLazyComponent: <Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>) => require('react').lazy(load),
}))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({
  ThemeDetailFrame: ({ children }: { children: ReactNode }) => children,
}))
jest.mock('@/presentation/features/agents/AgentTasksScreen', () => ({ AgentTasksScreen: jest.fn(() => null) }))
jest.mock('@/presentation/features/agents/AgentTaskSourcePicker', () => ({ AgentTaskSourcePicker: () => null }))
jest.mock('./agentTaskRuntime', () => ({ agentTaskRuntime: { start: mockPublicStart, get: mockReadRun } }))
jest.mock('./agentTaskScheduling', () => ({ agentTaskScheduling: { startTask: mockStartTask } }))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: { loadRecord: jest.fn() } }))

beforeEach(() => jest.clearAllMocks())

async function taskCommands() {
  await render(<Suspense fallback={null}><AgentTasksRoute /></Suspense>)
  await waitFor(() => expect(AgentTasksScreen).toHaveBeenCalled())
  return jest.mocked(AgentTasksScreen).mock.calls.at(-1)![0].runtime
}

it('routes manual starts through the application reset barrier instead of the bare public launcher', async () => {
  const commands = await taskCommands()
  const input = { conversationId: 'synthetic-conversation', agentId: 'synthetic-agent', agentRevision: 1, text: 'Synthetic task', background: true }
  expect(await commands.start(input)).toEqual({ id: 'synthetic-admitted-task' })
  expect(mockStartTask).toHaveBeenCalledTimes(1)
  expect(mockStartTask).toHaveBeenCalledWith(input)
  expect(mockPublicStart).not.toHaveBeenCalled()
})

it('retains the existing task inspection commands', async () => {
  const commands = await taskCommands()
  await commands.get('synthetic-run')
  expect(mockReadRun).toHaveBeenCalledWith('synthetic-run')
  expect(mockStartTask).not.toHaveBeenCalled()
  expect(mockPublicStart).not.toHaveBeenCalled()
})
