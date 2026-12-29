import type { ReactNode } from 'react'
import { Text } from 'react-native'
import { Stack, useLocalSearchParams } from 'expo-router'
import { fireEvent, renderRouter } from 'expo-router/testing-library'
import { asAssistantRunId, asContextSnapshotId } from '@/core'
import type { AssistantRun } from '@/modules/assistant-runtime'
import type { AgentTaskPort } from './agentTaskPort'
import AgentRunRoute from '../../../../app/agent/run/[runId]'
import './AgentRunScreen'

const run: AssistantRun = {
  id: asAssistantRunId('document-run'), kind: 'chat', conversationId: 'document-chat',
  contextSnapshotId: asContextSnapshotId('document-context'), providerId: 'test-provider', model: 'test-model',
  status: 'succeeded', createdAt: 1, journalSequence: 1,
  result: { outputText: 'Reviewed task output', streamEventCount: 1 },
}
const writeCommand = () => { throw Error('Opening a saved document must not execute a task command') }
const mockRuntime = {
  definitions: { list: jest.fn(async () => []) }, listRuns: jest.fn(async () => [run]),
  get: jest.fn(async (id: string) => id === run.id ? run : undefined),
  budget: async () => undefined, sources: async () => [], activities: async () => ({ entries: [] }),
  effects: { list: async () => ({ entries: [] }), subscribe: () => () => {} },
  subscribe: () => () => {}, backgroundEnabled: () => false,
  subscribeExecutionCheck: () => () => {}, hasUnconfirmedExecution: () => false, canSteerLiveRun: () => false,
  start: jest.fn(writeCommand), resume: jest.fn(writeCommand), approve: jest.fn(writeCommand),
  pause: jest.fn(writeCommand), cancel: jest.fn(writeCommand), steer: jest.fn(writeCommand),
  setBackground: jest.fn(writeCommand), saveDocument: jest.fn<Promise<{ id: string }>, [string, string]>(),
} satisfies AgentTaskPort

jest.mock('@/bootstrap/agentTaskRuntime', () => ({ agentTaskRuntime: mockRuntime }))
jest.mock('@/bootstrap/workspaceEditReview', () => ({ loadWorkspaceEditReview: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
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

function DocumentProbe() {
  const { id } = useLocalSearchParams<{ id?: string }>()
  return <Text testID="resolved-document">{id}</Text>
}

beforeEach(() => { jest.clearAllMocks(); mockRuntime.saveDocument.mockReset() })
afterEach(() => {
  for (const command of [mockRuntime.start, mockRuntime.resume, mockRuntime.approve, mockRuntime.pause,
    mockRuntime.cancel, mockRuntime.steer, mockRuntime.setBackground]) expect(command).not.toHaveBeenCalled()
})

it.each(['saved/document?draft', 'saved-document%2F'])('opens the acknowledged document ID %s only after an explicit action', async id => {
  mockRuntime.saveDocument.mockResolvedValueOnce({ id })
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'agent/run/[runId]': AgentRunRoute, 'documents/edit': DocumentProbe,
  }, { initialUrl: `/agent/run/${run.id}` })
  await fireEvent.press(await view.findByTestId('agent-run-save-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), 'Reviewed title')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  const open = await view.findByRole('button', { name: 'agentTasks.openDocument' })
  expect(view.queryByTestId('resolved-document')).toBeNull()
  await fireEvent.press(open)
  expect(await view.findByTestId('resolved-document')).toHaveProp('children', id)
  expect(mockRuntime.saveDocument.mock.calls).toEqual([[run.id, 'Reviewed title']])
  await view.unmount()
})
