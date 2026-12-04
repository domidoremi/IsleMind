import type { ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'
import { router, Stack, useLocalSearchParams } from 'expo-router'
import { fireEvent, renderRouter, waitFor } from 'expo-router/testing-library'
import { asAssistantRunId, asContextSnapshotId } from '@/core'
import type { AssistantRun } from '@/modules/assistant-runtime'
import type { AgentTaskPort } from './agentTaskPort'
import AgentTasksRoute from '../../../../app/agent'
import AgentRunRoute from '../../../../app/agent/run/[runId]'

const conversationId = 'saved-chat%2F'
const responseMessageId = 'saved-answer%2F'
const otherConversationId = 'saved-chat/'
const mockConversations = [
  { id: conversationId, title: 'Selected source', updatedAt: 1 },
  { id: otherConversationId, title: 'Different source', updatedAt: 1 },
]
const runId = asAssistantRunId('saved-run%2F')
const otherRunId = asAssistantRunId('saved-run/')
const parentRunId = asAssistantRunId('..')
const run: AssistantRun = {
  id: runId, parentRunId, kind: 'chat', conversationId, responseMessageId, contextSnapshotId: asContextSnapshotId('test-context'),
  providerId: 'test-provider', model: 'test-model', status: 'failed', createdAt: 1, journalSequence: 1,
}
const otherRun = { ...run, id: otherRunId, conversationId: otherConversationId }
const parentRun = { ...run, id: parentRunId, parentRunId: undefined }
const runs = [run, otherRun, parentRun]
const writeCommand = () => { throw Error('Navigation must not execute a task command') }
const mockRuntime = {
  definitions: { list: jest.fn(async () => []) },
  listRuns: jest.fn(async (id?: string) => runs.filter(item => id === undefined || item.conversationId === id)),
  get: jest.fn(async (id: string) => runs.find(item => item.id === id)),
  budget: async () => undefined, sources: async () => [], activities: async () => ({ entries: [] }),
  effects: { list: async () => ({ entries: [] }), subscribe: () => () => {} },
  subscribe: () => () => {}, backgroundEnabled: () => false,
  start: jest.fn(writeCommand), resume: jest.fn(writeCommand), approve: jest.fn(writeCommand),
  pause: jest.fn(writeCommand), cancel: jest.fn(writeCommand), steer: jest.fn(writeCommand),
  setBackground: jest.fn(writeCommand), saveDocument: jest.fn(writeCommand),
} satisfies AgentTaskPort
const mockLoadRecord = jest.fn(async (id: string) => mockConversations.find(item => item.id === id))

jest.mock('@/bootstrap/agentTaskRuntime', () => ({ agentTaskRuntime: mockRuntime }))
jest.mock('@/bootstrap/workspaceEditReview', () => ({ loadWorkspaceEditReview: jest.fn() }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {
  loadRecord: mockLoadRecord, loadSummaryPage: async () => ({ summaries: mockConversations, hasMore: false }),
} }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { title?: string }) => values?.title ?? key, i18n: { language: 'en' },
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', mode: 'light' }
} }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: (state: unknown) => unknown) => select({ settings: { hapticsEnabled: false } }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: { children: ReactNode }) => children }))

function ChatProbe() {
  const { id, messageId, returnTo } = useLocalSearchParams<{ id: string; messageId?: string; returnTo?: string }>()
  return <View>
    <Text testID="resolved-chat">{JSON.stringify([id, messageId, returnTo])}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel="Return to task" onPress={() => router.back()} />
  </View>
}

const routes = {
  _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
  'agent/index': AgentTasksRoute, 'agent/run/[runId]': AgentRunRoute, 'chat/[id]': ChatProbe,
}
beforeEach(() => jest.clearAllMocks())
afterEach(() => {
  for (const command of [mockRuntime.start, mockRuntime.resume, mockRuntime.approve, mockRuntime.pause,
    mockRuntime.cancel, mockRuntime.steer, mockRuntime.setBackground, mockRuntime.saveDocument]) expect(command).not.toHaveBeenCalled()
})

it('uses the selected saved conversation when opening the task form and returning to chat', async () => {
  const view = await renderRouter(routes, { initialUrl: '/agent' })
  await fireEvent.press(await view.findByTestId('agent-tasks-new'))
  await fireEvent.press(await view.findByTestId(`agent-task-source-${conversationId}`))
  await waitFor(() => expect(view.getByTestId('agent-task-source-title')).toHaveTextContent(/^Selected source$/))
  expect(mockLoadRecord.mock.calls.map(([id]) => id)).toEqual([conversationId])
  expect(mockRuntime.listRuns).toHaveBeenLastCalledWith(conversationId, undefined)
  expect(view.queryByTestId(`agent-task-${otherRunId}`)).toBeNull()

  await fireEvent.press(view.getByTestId('agent-tasks-open-chat'))
  expect(await view.findByTestId('resolved-chat')).toHaveTextContent(JSON.stringify([conversationId, null, 'tasks']))
})

it('reads the selected run from the list and preserves a dot-only parent run ID', async () => {
  const view = await renderRouter(routes, { initialUrl: '/agent' })
  await fireEvent.press(await view.findByTestId(`agent-task-${runId}`))
  await view.findByTestId('agent-run-status')
  expect(mockRuntime.get.mock.calls.map(([id]) => id)).toEqual([runId])
  await fireEvent.press(view.getByTestId('agent-run-metadata-toggle'))
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.parent' }))
  await waitFor(() => expect(mockRuntime.get.mock.calls.map(([id]) => id)).toEqual([runId, parentRunId]))
  expect(view.getByTestId('agent-run-status')).toBeVisible()
})

it('opens the original answer and prepares a new task with the same source without starting it', async () => {
  const view = await renderRouter(routes, { initialUrl: `/agent/run/${encodeURIComponent(encodeURIComponent(runId))}` })
  await fireEvent.press(await view.findByTestId('agent-run-open-chat'))
  expect(await view.findByTestId('resolved-chat')).toHaveTextContent(JSON.stringify([conversationId, responseMessageId, 'tasks']))
  await fireEvent.press(view.getByRole('button', { name: 'Return to task' }))
  await fireEvent.press(await view.findByRole('button', { name: 'agentTasks.newRun' }))
  await waitFor(() => expect(view.getByTestId('agent-task-source-title')).toHaveTextContent(/^Selected source$/))
  expect(mockLoadRecord.mock.calls.map(([id]) => id)).toEqual([conversationId])
})
