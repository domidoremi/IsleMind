import type { ReactNode } from 'react'
import { BackHandler, Platform, Pressable, Text, TextInput, View } from 'react-native'
import { router, Stack, useLocalSearchParams, useNavigation } from 'expo-router'
import { act, fireEvent, renderRouter, waitFor } from 'expo-router/testing-library'
import { asAssistantRunId, asContextSnapshotId } from '@/core'
import type { AssistantRun } from '@/modules/assistant-runtime'
import type { AgentTaskPort } from './agentTaskPort'
import type { AgentTaskSchedulePort } from './agentTaskSchedulePort'
import type { AgentTaskExecutionPlan } from '@/modules/tasks'
import { useAgentTaskLaunch } from './useAgentTaskLaunch'
import AgentTasksRoute from '../../../../app/agent'
import AgentRunRoute from '../../../../app/agent/run/[runId]'
// Initialize the lazy screens before measuring navigation interactions.
import './AgentTasksScreen'
import './AgentTaskSourcePicker'
import './AgentRunScreen'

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
  subscribe: () => () => {}, canSteerLiveRun: () => false, backgroundEnabled: () => false,
  subscribeExecutionCheck: () => () => {}, hasUnconfirmedExecution: () => false,
  start: jest.fn(writeCommand), resume: jest.fn(writeCommand), approve: jest.fn(writeCommand),
  pause: jest.fn(writeCommand), cancel: jest.fn(writeCommand), steer: jest.fn(writeCommand),
  setBackground: jest.fn(writeCommand), saveDocument: jest.fn(writeCommand),
} satisfies AgentTaskPort
const mockPlans: AgentTaskExecutionPlan[] = []
const mockScheduling = {
  newRunsEnabled: true,
  newPlanId: jest.fn(writeCommand), create: jest.fn(writeCommand), setEnabled: jest.fn(writeCommand),
  withdrawClaimedOnce: jest.fn(writeCommand),
  remove: jest.fn(writeCommand),
  findCreated: jest.fn(async () => null),
  list: jest.fn(async () => []), listAll: jest.fn(async () => mockPlans),
  listLatestOccurrences: jest.fn(async () => []), subscribe: () => () => {},
} satisfies AgentTaskSchedulePort
const mockLoadRecord = jest.fn(async (id: string) => mockConversations.find(item => item.id === id))
const mockConfirm = jest.fn<Promise<boolean>, [{ title: string; signal?: AbortSignal }]>()
const mockNotice = jest.fn()
jest.mock('@/components/ui/isle', () => ({
  ...jest.requireActual('@/components/ui/isle'), useIsleDialog: () => ({ confirm: mockConfirm, notice: mockNotice }),
}))

jest.mock('@/bootstrap/agentTaskRuntime', () => ({ agentTaskRuntime: mockRuntime }))
jest.mock('@/bootstrap/agentTaskScheduling', () => ({ agentTaskScheduling: { ...mockScheduling, startTask: mockRuntime.start } }))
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
beforeEach(() => { jest.clearAllMocks(); mockPlans.length = 0; mockConfirm.mockReset().mockResolvedValue(false) })
afterEach(() => {
  jest.restoreAllMocks()
  for (const command of [mockRuntime.start, mockRuntime.resume, mockRuntime.approve, mockRuntime.pause,
    mockRuntime.cancel, mockRuntime.steer, mockRuntime.setBackground, mockRuntime.saveDocument,
    mockScheduling.newPlanId, mockScheduling.create, mockScheduling.setEnabled]) expect(command).not.toHaveBeenCalled()
})

it.each(['leaf', 'stack'] as const)('protects an Android task draft on immediate Back from a %s route', async entry => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, handler) => {
    listeners.add(handler)
    return { remove: () => { listeners.delete(handler) } }
  })
  const back = () => [...listeners].reverse().some(handler => handler({ type: 'hardwareBackPress', timeStamp: 1 }))
  let resolveDiscard!: (confirmed: boolean) => void
  mockConfirm.mockReturnValue(new Promise<boolean>(resolve => { resolveDiscard = resolve }))
  const taskUrl = `/agent?conversationId=${encodeURIComponent(encodeURIComponent(conversationId))}`
  let nativeBack!: () => void
  const view = await renderRouter({ ...routes, 'agent/index': () => {
    const { conversationId } = useLocalSearchParams<{ conversationId?: string }>()
    const navigation = useNavigation()
    nativeBack = () => navigation.goBack()
    const launch = useAgentTaskLaunch(mockRuntime, conversationId, () => {})
    return conversationId ? <TextInput accessibilityLabel="agentTasks.request" value={launch.draft.text}
      onChangeText={text => launch.change({ text })} /> : <Text testID="agent-tasks-new">New task</Text>
  } }, { initialUrl: entry === 'leaf' ? taskUrl : '/agent' })
  if (entry === 'stack') await act(async () => router.push(taskUrl))
  const input = await view.findByLabelText('agentTasks.request')
  expect(router.canGoBack()).toBe(entry === 'stack')
  if (entry === 'leaf') expect(back()).toBe(false)
  expect(mockConfirm).not.toHaveBeenCalled()
  await act(async () => {
    input.props.onChangeText('Keep this unsent task')
    if (entry === 'leaf') expect(back()).toBe(true)
    else nativeBack()
  })
  expect(mockConfirm.mock.calls.map(([options]) => options.title)).toEqual(['taskExperience.discardLaunchTitle'])
  await act(async () => resolveDiscard(false))
  expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Keep this unsent task')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => {
    if (entry === 'leaf') expect(back()).toBe(true)
    else nativeBack()
  })
  await waitFor(() => expect(view.getByTestId('agent-tasks-new')).toBeVisible())
  expect(view.queryByLabelText('agentTasks.request')).toBeNull()
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(back()).toBe(false)
})

it('keeps an Android direct-link launch pending on Back and retires its notice after startup', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, handler) => {
    listeners.add(handler)
    return { remove: () => { listeners.delete(handler) } }
  })
  const back = () => [...listeners].reverse().some(handler => handler({ type: 'hardwareBackPress', timeStamp: 1 }))
  let finish!: (value: AssistantRun) => void
  const start = jest.fn(() => new Promise<AssistantRun>(resolve => { finish = resolve }))
  const runtime = { ...mockRuntime, start }
  const open = jest.fn()
  const view = await renderRouter({ ...routes, 'agent/index': () => {
    const launch = useAgentTaskLaunch(runtime, conversationId, open)
    return <Pressable testID="launch-task" onPress={() => {
      launch.change({ agentId: 'test-agent', text: 'Start this task' })
      void launch.start({ id: 'test-agent', revision: 1 })
    }} />
  } }, { initialUrl: '/agent' })
  await fireEvent.press(view.getByTestId('launch-task'))
  await act(async () => { expect(back()).toBe(true) })
  expect(mockNotice).toHaveBeenCalledWith(expect.objectContaining({ title: 'taskExperience.launchPendingTitle' }))
  const signal = mockNotice.mock.calls[0][0].signal as AbortSignal
  expect(signal.aborted).toBe(false)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(start).toHaveBeenCalledTimes(1)
  expect(open).not.toHaveBeenCalled()
  await act(async () => finish(run))
  expect(signal.aborted).toBe(true)
  expect(open).toHaveBeenCalledWith(run.id)
  expect(back()).toBe(false)
  await view.unmount()
  expect(listeners.size).toBe(0)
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

it.each([conversationId, 'missing-chat%2F'])('opens a saved plan source %s exactly without restoring or executing it', async sourceId => {
  mockPlans.push({ id: 'global-plan', agentId: 'agent-a', agentRevision: 1, conversationId: sourceId,
    text: 'Synthetic saved plan', firstDueAt: Date.UTC(2099, 0, 1), repeat: 'weekly', timeZone: 'UTC',
    analysisOnly: true, enabled: true, revision: 1, nextDueAt: Date.UTC(2099, 0, 1) })
  const view = await renderRouter(routes, { initialUrl: '/agent' })
  expect(mockLoadRecord).not.toHaveBeenCalled()
  await fireEvent.press(await view.findByTestId('agent-task-schedules-toggle'))
  await fireEvent.press(await view.findByTestId('agent-task-schedule-source-global-plan'))
  await waitFor(() => expect(mockLoadRecord.mock.calls.map(([id]) => id)).toEqual([sourceId]))
  expect(mockRuntime.listRuns).toHaveBeenLastCalledWith(sourceId, undefined)
  if (sourceId === conversationId) expect(await view.findByTestId('agent-task-source-title')).toHaveTextContent(/^Selected source$/)
  else {
    await view.findByText('taskExperience.sourceMissing')
    expect(view.queryByTestId('agent-tasks-open-chat')).toBeNull()
    expect(view.queryByTestId('agent-task-source-title')).toBeNull()
  }
  expect(mockScheduling.list).not.toHaveBeenCalled() // The source-specific section remains collapsed.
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
