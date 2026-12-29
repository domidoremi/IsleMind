import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { AccessibilityInfo, Platform, Text, type View } from 'react-native'
import { AgentTasksScreen } from './AgentTasksScreen'
import { AgentRunScreen } from './AgentRunScreen'
import { agentConfirmationExpiry } from './agentRunPresentation'
import { createAgentDefinition, type AssistantRun, type AssistantRunProjection, type RunJournalEntry, type OperationActivityPage } from '@/modules/assistant-runtime'
import { createRunBudget } from '@/modules/assistant-runtime'
import type { AgentTaskPort } from './agentTaskPort'
import type { AgentTaskSchedulePort } from './agentTaskSchedulePort'
import { AgentTaskExecutionPlanRetiredError, type AgentTaskExecutionPlan } from '@/modules/tasks'
import { formatAgentTaskScheduleLocalTime } from './agentTaskScheduleTime'
import type { BrowserLeave } from '@/presentation/app-shell/browserLeaveGuards'
import { asAssistantRunId, asTaskId, CHAT_REQUEST_SCHEMA } from '@/core'
import type { TaskEffectPage } from '@/modules/tasks'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { getColors } from '@/theme/colors'
import { writeClipboardText } from '@/presentation/app-shell/clipboardRuntime'

let mockTheme: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
let mockFocused = true
let mockLanguage: string | undefined
let mockResolvedLanguage: string | undefined
const mockConfirm = jest.fn()
const mockNotice = jest.fn()
const mockDispatch = jest.fn()
let mockRemove: (event: { data: { action: unknown } }) => void
let mockBrowserLeave: BrowserLeave
beforeEach(() => { mockTheme = 'minimal'; mockMode = 'light'; mockFocused = true; mockLanguage = undefined; mockResolvedLanguage = undefined; mockConfirm.mockReset().mockResolvedValue(false); mockNotice.mockClear(); mockDispatch.mockClear() })

jest.mock('expo-router', () => ({ useNavigation: () => ({ dispatch: mockDispatch }), useFocusEffect: (callback: () => void) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]) }))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: (_blocked: boolean, callback: typeof mockRemove) => { mockRemove = callback } }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => ({ useBrowserLeaveGuard: (_blocked: boolean, leave: BrowserLeave) => { mockBrowserLeave = leave } }))
jest.mock('@/components/ui/isle', () => ({ ...jest.requireActual('@/components/ui/isle'), useIsleDialog: () => ({ confirm: mockConfirm, notice: mockNotice }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { shown?: number; count?: number; time?: string }) =>
  key === 'taskExperience.pageCount' ? `Showing ${values?.shown} of ${values?.count} records on this page`
    : key === 'agentTasks.confirmationExpires' ? `${key}: ${values?.time}` : key,
  i18n: { language: mockLanguage, resolvedLanguage: mockResolvedLanguage },
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors(mockMode, mockTheme)
  return { colors, design: colors.design, canonicalThemeId: mockTheme, mode: mockMode, isLiquidGlass: mockTheme === 'liquid-glass' }
} }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: (state: unknown) => unknown) => select({ settings: { hapticsEnabled: false } }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/presentation/app-shell/clipboardRuntime', () => ({ writeClipboardText: jest.fn() }))
beforeEach(() => { jest.mocked(writeClipboardText).mockReset().mockResolvedValue(true) })

function fixture(patch: Partial<AssistantRun> = {}) {
  const definition = createAgentDefinition({ id: 'agent', name: 'Research', providerId: 'provider', modelId: 'model' })
  const run = { id: 'run-1', rootRunId: 'run-1', engineVersion: 'islemind.harness.v1', kind: 'chat', conversationId: 'chat',
    providerId: 'provider', model: 'model', createdAt: 1, journalSequence: 2, status: 'paused', agentDefinition: definition,
    lifecycleCheckpoint: { recovery: 'resumable', effectCertainty: 'none', waitingReason: 'process_restart' }, ...patch } as AssistantRun
  const projections = new Set<AssistantRunProjection>()
  const checks = new Set<(id: string) => void>()
  const unsubscribe = jest.fn()
  const runtime = { definitions: { list: jest.fn(async () => [definition]) }, listRuns: jest.fn(async () => [run]),
    get: jest.fn(async () => run), budget: jest.fn(async () => createRunBudget('run-1')),
    sources: jest.fn(async () => [{ type: 'citation' as const, citationId: 'source-1', title: 'Official source', url: 'https://example.com/' }]),
    activities: jest.fn(async (): Promise<OperationActivityPage> => ({ entries: [] })),
    effects: { list: jest.fn(async (): Promise<TaskEffectPage> => ({ entries: [] })), subscribe: jest.fn(() => () => {}) },
    subscribe: jest.fn((listener: AssistantRunProjection) => { projections.add(listener); return () => { projections.delete(listener); unsubscribe() } }),
    canSteerLiveRun: jest.fn(() => true),
    subscribeExecutionCheck: (listener: (id: string) => void) => { checks.add(listener); return () => { checks.delete(listener) } },
    hasUnconfirmedExecution: jest.fn((_id: string, _status: AssistantRun['status']) => false),
    backgroundEnabled: jest.fn(() => false), setBackground: jest.fn(async () => {}),
    start: jest.fn(async () => run), resume: jest.fn(async () => run), approve: jest.fn(async () => run),
    pause: jest.fn(async () => ({ ok: true, value: run })), cancel: jest.fn(async () => ({ ok: true, value: run })),
    steer: jest.fn(async () => ({ ok: true, value: run })), saveDocument: jest.fn(async () => ({ id: 'saved-document' })),
  }
  return { runtime: runtime as unknown as AgentTaskPort, mocks: runtime, run, unsubscribe,
    check: (id: string) => { for (const listener of checks) listener(id) },
    emit: async (value: AssistantRun, entry: Partial<RunJournalEntry> = { type: 'run.paused' }, routeChanged?: true) => {
      for (const projection of projections) await projection({ run: value, journalEntry: entry, ...(routeChanged ? { routeChanged } : {}) } as Parameters<AssistantRunProjection>[0])
    } }
}

function scheduleFixture() {
  const records: AgentTaskExecutionPlan[] = []
  const listeners = new Set<() => void | Promise<void>>()
  let sequence = 0
  const port = {
    newRunsEnabled: true as boolean,
    newPlanId: jest.fn(() => `synthetic-plan-${++sequence}`),
    create: jest.fn(async (input: Parameters<AgentTaskSchedulePort['create']>[0]) => {
      const saved: AgentTaskExecutionPlan = { ...input, enabled: true, revision: 1, nextDueAt: input.firstDueAt }
      records.push(saved)
      for (const listener of listeners) void listener()
      return saved
    }),
    findCreated: jest.fn(async (input: Parameters<AgentTaskSchedulePort['findCreated']>[0]) =>
      records.find(record => record.id === input.id) ?? null),
    list: jest.fn(async () => records),
    listAll: jest.fn(async () => records),
    listLatestOccurrences: jest.fn(async () => []),
    setEnabled: jest.fn(async () => { throw new Error('Unexpected plan edit') }),
    withdrawClaimedOnce: jest.fn(async () => { throw new Error('Unexpected withdrawal') }),
    remove: jest.fn(async (): Promise<void> => { throw new Error('Unexpected removal') }),
    subscribe: (listener: () => void | Promise<void>) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  } satisfies AgentTaskSchedulePort
  return { port, records }
}

it.each([true, false])('manages a source-less saved plan from the task workspace without creating or running a task (new runs enabled: %s)', async newRunsEnabled => {
  const fx = fixture(), schedules = scheduleFixture(), openSource = jest.fn()
  schedules.port.newRunsEnabled = newRunsEnabled
  schedules.records.push({ id: 'orphan-plan', agentId: 'agent', agentRevision: 1, conversationId: 'removed-source%2F',
    text: 'Future plan whose source was removed', firstDueAt: Date.UTC(2099, 0, 3), repeat: 'weekly',
    enabled: true, revision: 1, nextDueAt: Date.UTC(2099, 0, 3), timeZone: 'UTC', analysisOnly: true })
  schedules.port.remove.mockImplementationOnce(async () => { schedules.records.splice(0, 1) })
  const view = await render(<AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port}
    onOpenRun={jest.fn()} onOpenScheduleSource={openSource} onManageAgents={jest.fn()} />)
  expect(view.queryByTestId('agent-task-schedules-toggle')).not.toBeNull()
  expect(schedules.port.listAll).not.toHaveBeenCalled()
  expect(view.queryByTestId('agent-task-schedule-create')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await view.findByTestId('agent-task-schedule-orphan-plan')
  expect(schedules.port.listAll).toHaveBeenCalledWith({ afterId: undefined, limit: 21, signal: expect.any(AbortSignal) })
  expect(schedules.port.list).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('agent-task-schedule-source-orphan-plan'))
  expect(openSource).toHaveBeenCalledWith('removed-source%2F')
  const remove = () => view.getByTestId('agent-task-schedule-remove-orphan-plan')
  await fireEvent.press(remove())
  expect(schedules.port.remove).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(remove())
  await waitFor(() => expect(view.queryByTestId('agent-task-schedule-orphan-plan')).toBeNull())
  expect(schedules.port.remove.mock.calls).toEqual([['orphan-plan', 1]])
  expect(schedules.port.newPlanId).not.toHaveBeenCalled(); expect(schedules.port.create).not.toHaveBeenCalled()
  expect(schedules.port.setEnabled).not.toHaveBeenCalled(); expect(schedules.port.withdrawClaimedOnce).not.toHaveBeenCalled()
  expect(fx.mocks.start).not.toHaveBeenCalled(); expect(fx.mocks.setBackground).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['once', 'daily', 'weekly'] as const)('creates an explicit %s plan with the current saved Agent and read-only default, without starting a task', async repeat => {
  const fx = fixture(); const schedules = scheduleFixture(); const open = jest.fn()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port} conversationId="chat"
    source={{ phase: 'ready', title: 'Synthetic source' }} onOpenRun={open} onManageAgents={() => {}} />)
  await view.findByTestId('agent-task-agent')
  expect(view.queryByTestId('agent-task-schedule-time')).toBeNull()
  expect(schedules.port.list).not.toHaveBeenCalled(); expect(schedules.port.create).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  expect(view.getByText('agentSchedules.foregroundOnly')).toBeTruthy()
  const readonly = view.getByRole('switch', { name: /agentSchedules\.analysisOnly/ })
  expect(readonly.props.accessibilityState).toMatchObject({ checked: true })
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Synthetic scheduled analysis')
  const dueAt = Date.UTC(2099, 0, 3, 0, 0)
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), formatAgentTaskScheduleLocalTime(dueAt))
  await fireEvent(view.getByTestId('agent-task-schedule-repeat'), 'onChange', repeat)
  await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  await view.findByTestId('agent-task-schedule-created')
  expect(schedules.port.create).toHaveBeenCalledTimes(1)
  expect(schedules.port.create).toHaveBeenCalledWith({ id: 'synthetic-plan-1', conversationId: 'chat', agentId: 'agent',
    agentRevision: 1, agentDefinitionDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    text: 'Synthetic scheduled analysis', firstDueAt: dueAt, repeat,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, analysisOnly: true })
  expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', '')
  expect(fx.mocks.start).not.toHaveBeenCalled(); expect(fx.mocks.setBackground).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled()
  expect(schedules.port.setEnabled).not.toHaveBeenCalled()
  await view.unmount()
})

it('explains the rollback build before saving a plan and keeps a lost receipt check read-only', async () => {
  const fx = fixture(), schedules = scheduleFixture()
  const port = { ...schedules.port, newRunsEnabled: false }
  port.create.mockImplementationOnce(async input => {
    schedules.records.push({ ...input, enabled: true, revision: 1, nextDueAt: input.firstDueAt })
    throw new Error('Reply lost')
  })
  const view = await render(<AgentTasksScreen runtime={fx.runtime} scheduling={port} conversationId="chat"
    onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await view.findByTestId('agent-task-agent')
  const toggle = () => view.getByTestId('agent-task-schedules-toggle')
  expect(toggle().props.accessibilityValue.text).toBe('agentSchedules.runsSuspended')
  expect(port.list).not.toHaveBeenCalled()
  await fireEvent.press(toggle())
  await view.findByText('agentSchedules.empty')
  expect(view.getByText('agentSchedules.runsSuspendedHint')).toBeTruthy()
  expect(view.queryByText('agentSchedules.foregroundOnly')).toBeNull()
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Later analysis')
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), formatAgentTaskScheduleLocalTime(Date.UTC(2099, 0, 3)))
  await fireEvent.press(view.getByRole('button', { name: 'agentSchedules.savePlan' }))
  await view.findByText('agentSchedules.unconfirmed')
  await fireEvent.press(view.getByRole('button', { name: 'agentSchedules.retryCreate' }))
  await view.findByText('agentSchedules.savedWhileSuspended')
  await fireEvent.press(toggle())
  expect(toggle().props.accessibilityValue.text).toBe('agentSchedules.savedWhileSuspended')
  expect(port.create).toHaveBeenCalledTimes(1)
  expect(port.findCreated).toHaveBeenCalledWith(port.create.mock.calls[0][0])
  expect(port.setEnabled).not.toHaveBeenCalled()
  expect(fx.mocks.start).not.toHaveBeenCalled()
})

it('keeps schedule timing source-local and refuses invalid dates or unavailable source/catalog without writing', async () => {
  const fx = fixture(); const schedules = scheduleFixture()
  const element = (id: string, source: import('./AgentTasksScreen').AgentTaskSource = { phase: 'ready', title: id }) =>
    <AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port} conversationId={id} source={source}
      onOpenRun={jest.fn()} onManageAgents={jest.fn()} />
  const view = await render(element('first'))
  await view.findByTestId('agent-task-agent')
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'First task')
  for (const time of ['2099-02-30 09:00', '2000-01-01 00:00', 'not a date']) {
    await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), time)
    expect(view.getByTestId('agent-task-schedule-create')).toBeDisabled()
    expect(view.getByText('agentSchedules.invalidTime')).toBeTruthy()
    await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  }
  const time = formatAgentTaskScheduleLocalTime(Date.UTC(2099, 0, 3))
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), time)
  expect(view.getByTestId('agent-task-schedule-create')).toBeEnabled()
  await view.rerender(element('first', { phase: 'missing' }))
  expect(view.getByTestId('agent-task-schedule-create')).toBeDisabled()
  await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  await view.rerender(element('second'))
  await view.findByTestId('agent-task-agent')
  expect(view.getByTestId('agent-task-schedule-time')).toHaveProp('value', '')
  await view.rerender(element('first'))
  await view.findByTestId('agent-task-agent')
  expect(view.getByTestId('agent-task-schedule-time')).toHaveProp('value', time)
  expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'First task')
  expect(schedules.port.create).not.toHaveBeenCalled(); expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it('does not transfer manual background or independent-review choices to a scheduled plan', async () => {
  const fx = fixture(); const schedules = scheduleFixture()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await view.findByTestId('agent-task-agent')
  await fireEvent.press(view.getByTestId('agent-task-options-toggle'))
  await fireEvent.press(view.getByRole('switch', { name: /agentTasks\.background/ }))
  await fireEvent(view.getByTestId('agent-task-kind'), 'onChange', 'research')
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Synthetic planned task')
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), formatAgentTaskScheduleLocalTime(Date.UTC(2099, 0, 3)))
  await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  await view.findByTestId('agent-task-schedule-created')
  expect(schedules.port.create.mock.calls[0][0]).not.toHaveProperty('background')
  expect(schedules.port.create.mock.calls[0][0]).not.toHaveProperty('taskKind')
  expect(schedules.port.create.mock.calls[0][0]).toMatchObject({ analysisOnly: true })
  expect(fx.mocks.start).not.toHaveBeenCalled(); expect(fx.mocks.setBackground).not.toHaveBeenCalled()
  await view.unmount()
})

it('checking a rolled-back future plan after the Agent disappeared never creates it or loses the draft', async () => {
  const fx = fixture(); const schedules = scheduleFixture()
  schedules.port.create.mockRejectedValueOnce(new Error('Write rolled back'))
  const view = await render(<AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port} conversationId="chat"
    onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await view.findByTestId('agent-task-agent')
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep this schedule draft')
  const time = formatAgentTaskScheduleLocalTime(Date.UTC(2099, 0, 3))
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), time)
  await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  await view.findByText('agentSchedules.unconfirmed')
  fx.mocks.definitions.list.mockResolvedValueOnce([])
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
  await view.findByText('agentTasks.noAgents')
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.press(view.getByRole('button', { name: 'agentSchedules.retryCreate' }))
  expect(schedules.records).toHaveLength(0)
  expect(schedules.port.create).toHaveBeenCalledTimes(1)
  expect(schedules.port.findCreated).toHaveBeenCalledWith(schedules.port.create.mock.calls[0][0])
  expect(schedules.port.setEnabled).not.toHaveBeenCalled()
  expect(view.queryByTestId('agent-task-schedule-created')).toBeNull()
  expect(view.queryByText('agentSchedules.unconfirmed')).toBeNull()
  expect(view.getByText('agentSchedules.notSaved')).toBeTruthy()
  expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Keep this schedule draft')
  expect(view.getByTestId('agent-task-schedule-time')).toHaveProp('value', time)
  expect(view.getByTestId('agent-task-schedule-create')).toBeDisabled()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it.each((['once', 'daily', 'weekly'] as const).flatMap(repeat => [true, false].map(newRunsEnabled => ({ repeat, newRunsEnabled }))))(
  'explains a removed $repeat plan without recreating it on a check (new runs enabled: $newRunsEnabled)', async ({ repeat, newRunsEnabled }) => {
  const fx = fixture(), schedules = scheduleFixture()
  schedules.port.newRunsEnabled = newRunsEnabled
  schedules.port.create.mockRejectedValueOnce(new Error('Reply lost'))
  schedules.port.findCreated.mockRejectedValueOnce(new AgentTaskExecutionPlanRetiredError())
  const view = await render(<AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port} conversationId="chat"
    onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await view.findByTestId('agent-task-agent')
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep this removed-plan draft')
  const time = formatAgentTaskScheduleLocalTime(Date.UTC(2099, 0, 3))
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), time)
  await fireEvent(view.getByTestId('agent-task-schedule-repeat'), 'onChange', repeat)
  await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  await view.findByText('agentSchedules.unconfirmed')
  await fireEvent.press(view.getByRole('button', { name: 'agentSchedules.retryCreate' }))
  await view.findByText('agentSchedules.retired')
  expect(view.queryByText('agentSchedules.unconfirmed')).toBeNull()
  expect(view.queryByText('agentSchedules.notSaved')).toBeNull()
  expect(view.queryByText('agentTasks.failed')).toBeNull()
  expect(view.queryByRole('button', { name: 'agentSchedules.retryCreate' })).toBeNull()
  expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Keep this removed-plan draft')
  expect(view.getByTestId('agent-task-schedule-time')).toHaveProp('value', time)
  expect(within(view.getByTestId('agent-task-schedule-repeat'))
    .queryByText(`agentSchedules.repeat.${repeat}`)).not.toBeNull()
  expect(schedules.port.newPlanId).toHaveBeenCalledTimes(1); expect(schedules.port.create).toHaveBeenCalledTimes(1)
  expect(schedules.port.findCreated).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  expect(view.getByText('agentSchedules.retired')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.press(view.getByRole('button', { name: newRunsEnabled ? 'agentSchedules.create' : 'agentSchedules.savePlan' }))
  await view.findByTestId('agent-task-schedule-created')
  expect(schedules.port.newPlanId).toHaveBeenCalledTimes(2); expect(schedules.port.create).toHaveBeenCalledTimes(2)
  expect(schedules.port.create.mock.calls[1][0]).toEqual({ ...schedules.port.create.mock.calls[0][0], id: 'synthetic-plan-2' })
  expect(schedules.port.findCreated).toHaveBeenCalledTimes(1)
  expect(schedules.port.setEnabled).not.toHaveBeenCalled(); expect(schedules.port.remove).not.toHaveBeenCalled()
  expect(fx.mocks.start).not.toHaveBeenCalled(); expect(fx.mocks.setBackground).not.toHaveBeenCalled()
  await view.unmount()
})

it('requires a future time before explicitly creating another plan after removal is confirmed', async () => {
  const fx = fixture(), schedules = scheduleFixture()
  schedules.port.create.mockRejectedValueOnce(new Error('Reply lost'))
  schedules.port.findCreated.mockRejectedValueOnce(new AgentTaskExecutionPlanRetiredError())
  const element = () => <AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port} conversationId="chat"
    onOpenRun={jest.fn()} onManageAgents={jest.fn()} />
  const view = await render(element()); await view.findByTestId('agent-task-agent')
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep this draft after the deadline')
  const dueAt = Date.UTC(2099, 0, 3)
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), formatAgentTaskScheduleLocalTime(dueAt))
  await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  await view.findByText('agentSchedules.unconfirmed')
  const clock = jest.spyOn(Date, 'now').mockReturnValue(dueAt + 60_000)
  try {
    await view.rerender(element())
    await fireEvent.press(view.getByRole('button', { name: 'agentSchedules.retryCreate' }))
    await view.findByText('agentSchedules.retired')
    expect(view.getByTestId('agent-task-schedule-create')).toBeDisabled()
    await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
    expect(schedules.port.create).toHaveBeenCalledTimes(1); expect(schedules.port.newPlanId).toHaveBeenCalledTimes(1)
    await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), formatAgentTaskScheduleLocalTime(dueAt + 3_600_000))
    expect(view.getByTestId('agent-task-schedule-create')).toBeEnabled()
    expect(schedules.port.create).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
    await view.findByTestId('agent-task-schedule-created')
    expect(schedules.port.create.mock.calls[1][0]).toMatchObject({ id: 'synthetic-plan-2', firstDueAt: dueAt + 3_600_000 })
  } finally { clock.mockRestore() }
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it('allows acknowledgement of the same unconfirmed plan after its deadline instead of duplicating or re-enabling it', async () => {
  const fx = fixture(); const schedules = scheduleFixture()
  schedules.port.create.mockImplementationOnce(async input => {
    schedules.records.push({ ...input, enabled: true, revision: 2, nextDueAt: null })
    throw new Error('Reply lost')
  })
  const element = () => <AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />
  const view = await render(element()); await view.findByTestId('agent-task-agent')
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Synthetic once task')
  const dueAt = Date.UTC(2099, 0, 3)
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), formatAgentTaskScheduleLocalTime(dueAt))
  await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  await view.findByText('agentSchedules.unconfirmed')
  const clock = jest.spyOn(Date, 'now').mockReturnValue(dueAt + 60_000)
  try {
    await view.rerender(element())
    expect(view.getByTestId('agent-task-schedule-create')).toBeEnabled()
    expect(view.getByRole('button', { name: 'agentSchedules.retryCreate' })).toBeTruthy()
    await fireEvent.press(view.getByTestId('agent-task-schedule-create'))
  } finally { clock.mockRestore() }
  await view.findByTestId('agent-task-schedule-created')
  expect(schedules.port.create).toHaveBeenCalledTimes(1)
  expect(schedules.port.newPlanId).toHaveBeenCalledTimes(1)
  expect(schedules.port.findCreated).toHaveBeenCalledWith(schedules.port.create.mock.calls[0][0])
  expect(schedules.records).toMatchObject([{ nextDueAt: null }])
  expect(schedules.port.setEnabled).not.toHaveBeenCalled(); expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['document', 'analysis-only'] as const)('does not widen a %s request into an automatic plan', async scope => {
  const fx = fixture(), schedules = scheduleFixture()
  const document = { documentId: 'selected', revision: 'r1', title: 'Agenda' }
  const view = await render(<AgentTasksScreen runtime={fx.runtime} scheduling={schedules.port} conversationId="chat"
    onOpenRun={jest.fn()} onManageAgents={jest.fn()}
    DocumentPicker={({ onSelectRevision }) => <Text testID="pick" onPress={() => onSelectRevision(document)}>Select</Text>} />)
  await view.findByTestId('agent-task-agent')
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Review the selected scope')
  await fireEvent.press(view.getByTestId('agent-task-schedules-toggle'))
  await fireEvent.changeText(view.getByTestId('agent-task-schedule-time'), formatAgentTaskScheduleLocalTime(Date.UTC(2099, 0, 3)))
  const create = () => view.getByTestId('agent-task-schedule-create')
  expect(create()).toBeEnabled()
  if (scope === 'document') {
    await fireEvent.press(view.getByTestId('agent-task-pick-document'))
    await fireEvent.press(view.getByTestId('pick'))
  } else {
    await fireEvent.press(view.getByTestId('agent-task-options-toggle'))
    await fireEvent.press(view.getByRole('switch', { name: /taskScope\.analysisOnly/ }))
  }
  expect(create()).toBeDisabled()
  expect(view.getByText('taskScope.scheduleInputUnsupported')).toBeOnTheScreen()
  expect(view.getByRole('switch', { name: /agentSchedules\.analysisOnly/ }).props.accessibilityState).toMatchObject({ checked: true })
  await fireEvent.press(create())
  expect(schedules.port.newPlanId).not.toHaveBeenCalled(); expect(schedules.port.create).not.toHaveBeenCalled()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  if (scope === 'document') await fireEvent.press(view.getByTestId('agent-task-remove-document'))
  else await fireEvent.press(view.getByRole('switch', { name: /taskScope\.analysisOnly/ }))
  expect(create()).toBeEnabled()
  expect(view.queryByText('taskScope.scheduleInputUnsupported')).toBeNull()
  expect(view.getByRole('switch', { name: /agentSchedules\.analysisOnly/ }).props.accessibilityState).toMatchObject({ checked: true })
  expect(schedules.port.newPlanId).not.toHaveBeenCalled(); expect(schedules.port.create).not.toHaveBeenCalled()
  await view.unmount()
})

async function renderDocumentLaunch() {
  const fx = fixture()
  const document = { documentId: 'selected', revision: 'r1', title: 'Agenda' }
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()}
    DocumentPicker={({ onSelectRevision }) => <Text testID="pick" onPress={() => onSelectRevision(document)}>Select</Text>} />)
  await waitFor(() => expect(view.getByTestId('agent-task-scope')).toHaveTextContent('taskScope.model · taskScope.limit'))
  return { view, fx, document }
}

it('previews the narrowed scope and protects an unsent document until removed', async () => {
  const { view } = await renderDocumentLaunch()
  await fireEvent.press(view.getByTestId('agent-task-pick-document'))
  await fireEvent.press(view.getByTestId('pick'))
  expect(view.getByTestId('agent-task-scope')).toHaveTextContent('taskScope.model · taskScope.isolated')
  await act(async () => { await mockBrowserLeave(jest.fn()) })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByTestId('agent-task-remove-document'))
  expect(view.queryByTestId('agent-task-document')).toBeNull()
  expect(view.getByTestId('agent-task-scope')).toHaveTextContent('taskScope.model · taskScope.limit')
})

it('attaches only the reviewed identity to this launch and clears it on success', async () => {
  const { view, fx, document } = await renderDocumentLaunch()
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Find action items')
  await fireEvent.press(view.getByTestId('agent-task-pick-document'))
  await fireEvent.press(view.getByTestId('pick'))
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  expect(fx.mocks.start).toHaveBeenCalledWith({ conversationId: 'chat', agentId: 'agent', agentRevision: 1, text: 'Find action items',
    document, background: false, taskKind: 'chat' })
  expect(view.queryByTestId('agent-task-document')).toBeNull()
})

function workspaceEditProposal(name: string): NonNullable<AssistantRun['pendingModelOperation']> {
  const operationId = 'builtin:islemind-builtins:edit_file'
  return { schema: 'islemind.pending-model-operation.v1', runId: asAssistantRunId('run-1'), callId: `call-${name}`,
    idempotencyKey: `effect-${name}`, operationId, requestedAt: Date.now(), stepIndex: 0, maxSteps: 24,
    continuationMode: 'native', continuationOutputText: '', continuationRequest: { schema: CHAT_REQUEST_SCHEMA,
      conversationId: 'chat', providerId: 'provider', model: 'model', messages: [], generationParameterSources: {} },
    catalogRevision: 'catalog-1', argumentDigest: `args-${name}`, continuationToken: `token-${name}`,
    continuationDigest: `digest-${name}`, continuationState: { call: { operationId, arguments: {
      path: `workspace/${name}.txt`, text: 'Synthetic proposed text', expectedRevision: 'absent:v1',
    } } } }
}

it.each([
  { language: 'zh-CN', resolvedLanguage: 'zh-CN', locale: 'zh-CN' },
  { language: 'en', resolvedLanguage: 'en', locale: 'en' },
  { language: 'ja', resolvedLanguage: 'ja', locale: 'ja' },
])('formats run dates and confirmation times using the app locale ($locale)', async ({ language, resolvedLanguage, locale }) => {
  mockLanguage = language; mockResolvedLanguage = resolvedLanguage
  const pending = workspaceEditProposal('dates')
  const fx = fixture({ createdAt: Date.UTC(2026, 0, 14, 17, 42, 9), status: 'awaiting-confirmation', pendingModelOperation: pending })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  try {
    const expiry = agentConfirmationExpiry(fx.run, Date.now())!
    await view.findByText(`agentTasks.confirmationExpires: ${new Date(expiry.expiresAt).toLocaleTimeString(locale)}`)
    await fireEvent.press(view.getByTestId('agent-run-metadata-toggle'))
    expect(within(view.getByTestId('agent-run-metadata')).getByText(new Date(fx.run.createdAt).toLocaleString(locale))).toBeTruthy()
    expect(fx.mocks.start).not.toHaveBeenCalled()
    expect(fx.mocks.approve).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('updates visible run dates after a language change without reloading or changing the run', async () => {
  mockLanguage = 'en'; mockResolvedLanguage = 'en'
  const pending = workspaceEditProposal('language-switch')
  const fx = fixture({ createdAt: Date.UTC(2026, 0, 14, 17, 42, 9), status: 'awaiting-confirmation', pendingModelOperation: pending })
  const expiry = agentConfirmationExpiry(fx.run, Date.now())!
  const element = () => <AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element())
  try {
    await view.findByTestId('agent-run-status')
    await fireEvent.press(view.getByTestId('agent-run-metadata-toggle'))
    const reads = fx.mocks.get.mock.calls.length
    for (const locale of ['en', 'zh-CN', 'ja']) {
      mockLanguage = locale; mockResolvedLanguage = locale
      await view.rerender(element())
      expect(within(view.getByTestId('agent-run-metadata')).getByText(new Date(fx.run.createdAt).toLocaleString(locale))).toBeTruthy()
      expect(view.getByText(`agentTasks.confirmationExpires: ${new Date(expiry.expiresAt).toLocaleTimeString(locale)}`)).toBeTruthy()
    }
    expect(fx.mocks.get).toHaveBeenCalledTimes(reads)
    expect(fx.mocks.start).not.toHaveBeenCalled()
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.approve).not.toHaveBeenCalled()
    expect(fx.run.createdAt).toBe(Date.UTC(2026, 0, 14, 17, 42, 9))
  } finally { await view.unmount() }
})

it.each([
  { name: 'outside the date range', createdAt: Number.MAX_SAFE_INTEGER, date: '—', dateTime: '—' },
  ...[0, 8_640_000_000_000_000].map(createdAt => ({ name: `at ${createdAt}`, createdAt,
    date: new Date(createdAt).toLocaleDateString('en'), dateTime: new Date(createdAt).toLocaleString('en') })),
])('keeps saved run creation times readable $name', async ({ createdAt, date, dateTime }) => {
  mockLanguage = 'en'; mockResolvedLanguage = 'en'
  const fx = fixture({ createdAt, completedAt: createdAt, status: 'succeeded', lifecycleCheckpoint: undefined })
  const listedRun = { ...fx.run, agentName: 'Research' }
  fx.mocks.listRuns.mockResolvedValue([listedRun])
  const open = jest.fn()
  const view = await render(<>
    <AgentTasksScreen runtime={fx.runtime} onOpenRun={open} onManageAgents={() => {}} />
    <AgentRunScreen runtime={fx.runtime} runId={fx.run.id} onFreshRun={() => {}} onOpenRun={() => {}} />
  </>)
  try {
    const row = await view.findByTestId('agent-task-run-1')
    expect(row).toHaveProp('accessibilityLabel', `Research · agentTasks.status.succeeded · ${date}`)
    expect(within(row).getByText(`taskExperience.conversationRun · ${date}`)).toBeTruthy()
    await fireEvent.press(view.getByTestId('agent-run-metadata-toggle'))
    expect(within(view.getByTestId('agent-run-metadata')).getByText(dateTime)).toBeTruthy()
    expect(view.queryByText(/Invalid Date/)).toBeNull()
    await fireEvent.press(row)
    expect(open).toHaveBeenCalledWith(fx.run.id)
    expect(fx.run.createdAt).toBe(createdAt)
    expect(fx.mocks.start).not.toHaveBeenCalled()
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.approve).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['rejects', 'returns no diff'])('retries the same workspace edit preview after it %s without approving it', async outcome => {
  const pending = workspaceEditProposal('first')
  const fx = fixture({ status: 'awaiting-confirmation', pendingModelOperation: pending })
  const loadPreview = jest.fn<Promise<string | undefined>, [unknown, AbortSignal]>()
  if (outcome === 'rejects') loadPreview.mockRejectedValueOnce(new Error('Transient workspace inspection failure'))
  else loadPreview.mockResolvedValueOnce(undefined)
  let finish!: (diff: string) => void
  loadPreview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" loadWorkspaceEditReview={loadPreview}
    onFreshRun={() => {}} onOpenRun={() => {}} />)
  const approve = () => view.getByRole('button', { name: 'agentTasks.approve' })
  await view.findByText('chat.workspacePreviewUnavailable')
  expect(approve()).toBeDisabled()
  const retry = view.getByRole('button', { name: 'common.retry' })
  await fireEvent.press(retry)
  expect(loadPreview.mock.calls.map(([proposal]) => proposal)).toEqual([pending, pending])
  expect(loadPreview.mock.calls[0][1].aborted).toBe(true)
  expect(view.getByText('common.loading')).toBeTruthy()
  expect(retry).toBeDisabled()
  expect(retry).toHaveProp('accessibilityState', expect.objectContaining({ busy: true }))
  expect(approve()).toBeDisabled()
  const diff = '--- /dev/null\n+++ workspace/first.txt\n+ Synthetic proposed text'
  await act(async () => finish(diff))
  expect(view.getByText(diff)).toBeTruthy()
  expect(view.queryByText('chat.workspacePreviewUnavailable')).toBeNull()
  expect(approve()).toBeEnabled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  await view.unmount()
})

it('retires a workspace edit preview while it is pending when the confirmation changes or ends', async () => {
  const pending = workspaceEditProposal('first')
  const next = workspaceEditProposal('second')
  const fx = fixture({ status: 'awaiting-confirmation', pendingModelOperation: pending })
  const loadPreview = jest.fn<Promise<string | undefined>, [unknown, AbortSignal]>()
  let finishRetry!: (diff: string) => void
  let finishNext!: (diff: string) => void
  loadPreview.mockRejectedValueOnce(new Error('Transient workspace inspection failure'))
    .mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNext = resolve }))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" loadWorkspaceEditReview={loadPreview}
    onFreshRun={() => {}} onOpenRun={() => {}} />)
  const retry = await view.findByRole('button', { name: 'common.retry' })
  await fireEvent.press(retry)
  await act(async () => fx.emit({ ...fx.run, journalSequence: 3, pendingModelOperation: next }))
  expect(loadPreview.mock.calls.map(([proposal]) => proposal)).toEqual([pending, pending, next])
  expect(loadPreview.mock.calls[1][1].aborted).toBe(true)
  await act(async () => finishRetry('+ Retired first proposal'))
  expect(view.queryByText('+ Retired first proposal')).toBeNull()
  expect(view.getByRole('button', { name: 'agentTasks.approve' })).toBeDisabled()
  await act(async () => fx.emit({ ...fx.run, journalSequence: 4, status: 'running', pendingModelOperation: undefined }))
  expect(loadPreview.mock.calls[2][1].aborted).toBe(true)
  await act(async () => finishNext('+ Retired second proposal'))
  expect(view.queryByTestId('agent-run-confirmation')).toBeNull()
  expect(view.queryByText('+ Retired second proposal')).toBeNull()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  await view.unmount()
})

it('retains the current run while a read-only refresh is pending', async () => {
  const fx = fixture({ result: { outputText: 'Keep the current result visible' } as AssistantRun['result'] })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText('Keep the current result visible')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-run-metadata-toggle'))
  let finish!: (run: AssistantRun) => void
  fx.mocks.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
  expect(view.getByText('Keep the current result visible')).toBeTruthy()
  expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toBeDisabled()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  await act(async () => finish(fx.run))
  await waitFor(() => expect(view.getByRole('button', { name: 'agentTasks.refresh' })).not.toBeDisabled())
  await view.unmount()
})

it('hides private delegation protocol from task output', async () => {
  const fx = fixture({ checkpoint: { outputText: 'Visible answer<islemind_delegate>{"tasks":[{"agentId":"child","task":"private task"}]}</islemind_delegate>', streamEventCount: 1 } })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  expect(await view.findByText('Visible answer')).toBeTruthy()
  expect(view.queryByText(/private task/)).toBeNull()
  await view.unmount()
})

it('shows a real empty task state without starting an executor', async () => {
  const fx = fixture(), openSourcePicker = jest.fn()
  fx.mocks.listRuns.mockResolvedValue([])
  const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={() => {}} onManageAgents={() => {}} onNewTask={openSourcePicker} />)
  await waitFor(() => expect(view.getByText('agentTasks.empty')).toBeTruthy())
  expect(view.queryByTestId('agent-task-search')).toBeNull()
  expect(view.queryByTestId('agent-task-filter-attention')).toBeNull()
  expect(view.queryByLabelText('agentTasks.request')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'taskExperience.newTask' }))
  expect(openSourcePicker).toHaveBeenCalledTimes(1)
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it('settles global task history without waiting for or reading the assistant catalog', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const fx = fixture()
  let settleCatalog!: () => void
  const pendingCatalog: ReturnType<typeof fx.mocks.definitions.list> = new Promise(resolve => {
    settleCatalog = () => resolve([])
  })
  fx.mocks.definitions.list.mockReturnValue(pendingCatalog)
  try {
    const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
    const refresh = view.getByRole('button', { name: 'agentTasks.refresh' })
    await waitFor(() => expect(view.getByTestId('agent-task-run-1')).toBeTruthy())
    expect(fx.mocks.listRuns.mock.calls).toEqual([[undefined, undefined]])
    expect(fx.mocks.start).not.toHaveBeenCalled()
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.approve).not.toHaveBeenCalled()
    expect({
      catalogReads: fx.mocks.definitions.list.mock.calls.length,
      announcement: view.getByTestId('agent-task-result-announcement').props.accessibilityLabel,
      refresh: refresh.props.accessibilityState,
    }).toEqual({
      catalogReads: 0,
      announcement: 'Showing 1 of 1 records on this page',
      refresh: expect.objectContaining({ busy: false, disabled: false }),
    })
    await view.unmount()
  } finally {
    await act(async () => settleCatalog())
    platform.restore()
  }
})

it('keeps a task draft but prevents dispatch until the exact source can be read', async () => {
  const fx = fixture(), retry = jest.fn(), openConversation = jest.fn()
  const element = (source: import('./AgentTasksScreen').AgentTaskSource) => <AgentTasksScreen runtime={fx.runtime} conversationId="chat"
    source={source} onRetrySource={retry} onOpenRun={() => {}} onManageAgents={() => {}} onOpenConversation={openConversation} />
  const view = await render(element({ phase: 'failed' }))
  await waitFor(() => expect(view.getByTestId('agent-task-agent')).toBeTruthy())
  const request = view.getByLabelText('agentTasks.request')
  await fireEvent.changeText(request, 'Summarize the decisions')
  expect(view.getByText('taskExperience.sourceReadFailed')).toBeTruthy()
  expect(view.queryByTestId('agent-tasks-open-chat')).toBeNull()
  expect(view.getByRole('button', { name: 'agentTasks.start' })).toBeDisabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(retry).toHaveBeenCalledTimes(1)
  expect(fx.mocks.start).not.toHaveBeenCalled()

  await act(() => view.rerender(element({ phase: 'ready', title: 'Retro notes' })))
  expect(view.getByTestId('agent-task-source-title')).toBeTruthy()
  expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Summarize the decisions')
  expect(view.getByRole('button', { name: 'agentTasks.start' })).toBeEnabled()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  await waitFor(() => expect(fx.mocks.start).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'chat', text: 'Summarize the decisions' })))
  await view.unmount()
})

it.each(['pending', 'failed'])('starts from a valid source when reading task history is %s', async history => {
  const fx = fixture(), open = jest.fn()
  let failHistory!: (error: Error) => void
  fx.mocks.listRuns.mockImplementationOnce(() => new Promise((_resolve, reject) => { failHistory = reject }))
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" source={{ phase: 'ready', title: 'Retro notes' }}
    onOpenRun={open} onManageAgents={() => {}} />)
  await waitFor(() => expect(view.getByLabelText(/agentTasks\.selectAgent.*Research/)).toBeEnabled())
  if (history === 'failed') {
    await act(async () => failHistory(new Error('Task history read failed')))
    expect(view.getByRole('alert')).toHaveTextContent('agentTasks.historyLoadFailed')
  } else {
    expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toHaveProp('accessibilityState', expect.objectContaining({ busy: true }))
  }

  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Summarize the decisions')
  expect(fx.mocks.start).not.toHaveBeenCalled()
  const start = view.getByRole('button', { name: 'agentTasks.start' })
  expect(start).toBeEnabled()
  await fireEvent.press(start)
  expect(fx.mocks.start).toHaveBeenCalledTimes(1)
  expect(fx.mocks.start).toHaveBeenCalledWith({ conversationId: 'chat', agentId: 'agent', agentRevision: 1, text: 'Summarize the decisions', background: false, taskKind: 'chat' })
  expect(open).toHaveBeenCalledWith('run-1')
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  if (history === 'pending') await act(async () => failHistory(new Error('Task history read failed')))
  await view.unmount()
})

it.each([50, 51])('paginates %i stored runs without counting or searching the lookahead row', async total => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const fx = fixture()
    const rows = Array.from({ length: 50 }, (_, index) => ({
      ...fx.run, id: asAssistantRunId(`record-${index}`), createdAt: 100 - index,
    }))
    if (total === 51) rows.push({
      ...rows[49], id: asAssistantRunId('older-tie'), model: 'lookahead-only',
    })
    fx.mocks.listRuns.mockImplementation(async (_source?: string, before?: Parameters<AgentTaskPort['listRuns']>[1]) =>
      rows.filter(run => !before || run.createdAt < before.createdAt || run.createdAt === before.createdAt && run.id < before.id).slice(0, 51))
    const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
    try {
      await view.findByTestId('agent-task-record-0')
      const announcement = () => view.getByTestId('agent-task-result-announcement').props.accessibilityLabel
      expect(announcement()).toBe('Showing 50 of 50 records on this page')
      if (total === 50) {
        expect(view.queryByTestId('agent-tasks-older')).toBeNull()
      } else {
        const search = view.getByTestId('agent-task-search')
        await fireEvent.changeText(search, 'lookahead-only')
        expect(announcement()).toBe('taskExperience.noMatches')
        expect(view.queryByTestId('agent-task-older-tie')).toBeNull()
        await fireEvent.press(view.getByTestId('agent-tasks-older'))
        expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, { createdAt: 51, id: 'record-49' })
        await view.findByTestId('agent-task-older-tie')
        expect(announcement()).toBe('Showing 1 of 1 records on this page')
        expect(search).toHaveProp('value', 'lookahead-only')
        expect(view.queryByTestId('agent-tasks-older')).toBeNull()
      }
    } finally {
      await view.unmount()
    }
  } finally {
    platform.restore()
  }
})

it('filters status before paging and resets the cursor but retains local search when switching groups', async () => {
  const fx = fixture(); const open = jest.fn()
  const rows = Array.from({ length: 102 }, (_, index) => ({ ...fx.run, id: asAssistantRunId(`record-${index}`),
    model: `model-${index}`, createdAt: 200 - index, status: index % 2 ? 'succeeded' as const : 'paused' as const }))
  const paused = ['paused']
  fx.mocks.listRuns.mockImplementation(async (_source?: string, before?: { createdAt: number }, statuses?: readonly string[]) =>
    rows.filter(row => (!statuses || statuses.includes(row.status)) && (!before || row.createdAt < before.createdAt)).slice(0, 51))
  const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={open} onManageAgents={() => {}} />)
  await waitFor(() => expect(view.getByTestId('agent-task-record-0')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-task-filter-paused'))
  expect(view.queryByTestId('agent-task-record-1')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-record-0'))
  expect(open).toHaveBeenCalledWith('record-0')
  await fireEvent.changeText(view.getByTestId('agent-task-search'), 'model-100')
  expect(view.getByText('taskExperience.noMatches')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-tasks-older'))
  await view.findByTestId('agent-task-record-100')
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, { createdAt: 102, id: 'record-98' }, paused)
  await fireEvent.press(view.getByTestId('agent-task-filter-approval'))
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, undefined, ['awaiting-confirmation'])
  expect(view.getByTestId('agent-task-search').props.value).toBe('model-100')
  expect(view.queryByTestId('agent-tasks-older')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-filter-paused'))
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, undefined, ['paused'])
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  await view.unmount()
})

it('finds and opens agent tasks with canonically equivalent search text', async () => {
  const name = 'Cafe\u0301'
  const fx = fixture({ status: 'succeeded' })
  const savedRun = { ...fx.run, agentName: name }
  fx.mocks.listRuns.mockResolvedValue([savedRun])
  const open = jest.fn()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={open} onManageAgents={() => {}} />)
  await view.findByTestId('agent-task-run-1')
  await fireEvent.press(view.getByTestId('agent-task-filter-completed'))
  const search = view.getByTestId('agent-task-search')
  for (const query of ['Cafe\u0301', 'Caf\u00e9']) {
    await fireEvent.changeText(search, query)
    expect(search).toHaveProp('value', query)
    expect(view.queryByTestId('agent-task-run-1')).toBeOnTheScreen()
    expect(view.getByText(name)).toBeOnTheScreen()
  }
  await fireEvent.press(view.getByTestId('agent-task-run-1'))
  expect(open).toHaveBeenCalledWith('run-1')
  await view.unmount()
})

it.each(['running', 'queued'] as const)('rechecks a %s Agent after scope loss without replaying it or claiming a terminal result', async status => {
  const fx = fixture({ status, lifecycleCheckpoint: undefined })
  const run = { ...fx.run, agentName: 'Research' }
  fx.mocks.listRuns.mockResolvedValue([run])
  const operation = activityEntry('Synthetic operation')
  fx.mocks.activities.mockResolvedValue({ entries: [{ ...operation, trace: { ...operation.trace, status: 'running' } }] })
  const view = await render(<>
    <AgentTasksScreen runtime={fx.runtime} onOpenRun={() => {}} onManageAgents={() => {}} />
    <AgentRunScreen runtime={fx.runtime} runId={run.id} onFreshRun={() => {}} onOpenRun={() => {}} />
  </>)
  try {
    await fireEvent.press(await view.findByTestId('agent-task-filter-active'))
    expect(view.getByTestId('agent-task-run-1')).toBeOnTheScreen()
    expect(view.getByTestId('agent-run-status')).toHaveProp('accessibilityState', { busy: status === 'running' })
    await act(async () => fx.check('another-run'))
    expect(fx.mocks.get).toHaveBeenCalledTimes(1)
    expect(fx.mocks.listRuns).toHaveBeenCalledTimes(2)
    expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, undefined, ['queued', 'running'])

    // No journal event: the final write rolled back and the original scope ended.
    fx.mocks.hasUnconfirmedExecution.mockReturnValue(true)
    await act(async () => fx.check(run.id))
    expect(view.queryByTestId('agent-task-run-1')).toBeNull()
    await fireEvent.press(view.getByTestId('agent-task-filter-attention'))
    expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, undefined)
    const label = 'agentSchedules.state.needs-review'
    expect(view.getByTestId('agent-task-run-1').props.accessibilityLabel).toContain(label)
    const details = view.getByTestId('agent-run-status')
    expect(within(details).getByText(label)).toBeOnTheScreen()
    expect(details).toHaveProp('accessibilityState', { busy: false })
    expect(view.getByText('agentTasks.activityState.incomplete')).toBeOnTheScreen()
    expect(view.queryByRole('button', { name: 'agentTasks.pause' })).toBeNull()
    expect(view.queryByTestId('agent-run-adjust-toggle')).toBeNull()
    expect(view.getByRole('button', { name: 'agentTasks.cancel' })).toBeEnabled()
    expect(fx.mocks.hasUnconfirmedExecution).toHaveBeenCalledWith(run.id, status)

    // A lost receipt can instead leave a real terminal record, with no projection.
    const terminal = { ...run, status: 'failed' as const, journalSequence: 3 }
    fx.mocks.listRuns.mockResolvedValue([terminal]); fx.mocks.get.mockResolvedValue(terminal)
    await act(async () => fx.check(run.id))
    expect(view.queryByText(label)).toBeNull()
    expect(view.getAllByText('agentTasks.status.failed')).toHaveLength(2)
    expect(view.queryByRole('button', { name: 'agentTasks.cancel' })).toBeNull()
    expect(fx.mocks.start).not.toHaveBeenCalled(); expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.cancel).not.toHaveBeenCalled(); expect(fx.mocks.approve).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('rechecks a retained history row after a failed refresh, only while focused', async () => {
  const fx = fixture({ status: 'running', lifecycleCheckpoint: undefined })
  const row = { ...fx.run, agentName: 'Research' }
  fx.mocks.listRuns.mockResolvedValue([row])
  const screen = () => <AgentTasksScreen runtime={fx.runtime} onOpenRun={() => {}} onManageAgents={() => {}} />
  const view = await render(screen())
  try {
    await fireEvent.press(await view.findByTestId('agent-task-filter-active'))
    fx.mocks.listRuns.mockRejectedValueOnce(new Error('Synthetic history failure'))
    await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
    expect(view.getByText('agentTasks.historyLoadFailed')).toBeOnTheScreen()
    expect(view.getByTestId('agent-task-run-1')).toBeOnTheScreen()
    fx.mocks.hasUnconfirmedExecution.mockReturnValue(true)
    await act(async () => fx.check(row.id))
    expect(fx.mocks.listRuns).toHaveBeenCalledTimes(4)
    expect(view.queryByText('agentTasks.historyLoadFailed')).toBeNull()
    expect(view.queryByTestId('agent-task-run-1')).toBeNull()
    await fireEvent.press(view.getByTestId('agent-task-filter-attention'))
    expect(view.getByText('agentSchedules.state.needs-review')).toBeOnTheScreen()
    expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, undefined)
    const readsBeforeBlur = fx.mocks.listRuns.mock.calls.length
    mockFocused = false; await view.rerender(screen())
    await act(async () => fx.check(row.id))
    expect(fx.mocks.listRuns).toHaveBeenCalledTimes(readsBeforeBlur)
  } finally { await view.unmount() }
})

it('coalesces execution checks arriving before the first history snapshot returns', async () => {
  const fx = fixture({ status: 'running', lifecycleCheckpoint: undefined })
  const row = { ...fx.run, agentName: 'Research' }
  let finish!: () => void
  fx.mocks.listRuns.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([row]) }))
    .mockResolvedValue([{ ...row, status: 'failed' }])
  const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={() => {}} onManageAgents={() => {}} />)
  try {
    await act(async () => { fx.check(row.id); fx.check(row.id); finish() })
    expect(fx.mocks.listRuns).toHaveBeenCalledTimes(2)
    expect(view.getByText('agentTasks.status.failed')).toBeOnTheScreen()
    expect(view.queryByText('agentTasks.status.running')).toBeNull()
  } finally { await view.unmount() }
})

it('only flags root Agent executions, preserving waiting, cancellation, conversation and legacy labels', async () => {
  const fx = fixture({ status: 'running', lifecycleCheckpoint: undefined })
  const root = { ...fx.run, agentName: 'Research' }
  fx.mocks.hasUnconfirmedExecution.mockReturnValue(true)
  fx.mocks.listRuns.mockResolvedValue([root,
    { ...root, id: asAssistantRunId('child'), parentRunId: root.id },
    { ...fx.run, id: asAssistantRunId('chat'), agentDefinition: undefined },
    { ...root, id: asAssistantRunId('old'), engineVersion: undefined },
    { ...root, id: asAssistantRunId('paused'), status: 'paused' },
    { ...root, id: asAssistantRunId('stopping'), cancellationRequestedAt: 0 },
  ])
  const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={() => {}} onManageAgents={() => {}} />)
  try {
    await view.findByText('agentSchedules.state.needs-review')
    expect(view.getAllByText('agentTasks.status.running')).toHaveLength(2)
    expect(view.getByText('agentTasks.legacy')).toBeOnTheScreen()
    expect(view.getByText('agentTasks.status.paused')).toBeOnTheScreen()
    expect(view.getByText('agentTasks.cancelling')).toBeOnTheScreen()
  } finally { await view.unmount() }
})

it('shows the same cancellation progress in task history and run details', async () => {
  const fx = fixture({ status: 'running', createdAt: 0, lifecycleCheckpoint: undefined })
  const run = { ...fx.run, agentName: 'Research' }
  fx.mocks.listRuns.mockResolvedValue([run])
  const view = await render(<>
    <AgentTasksScreen runtime={fx.runtime} onOpenRun={() => {}} onManageAgents={() => {}} />
    <AgentRunScreen runtime={fx.runtime} runId={run.id} onFreshRun={() => {}} onOpenRun={() => {}} />
  </>)
  try {
    await view.findByTestId('agent-task-run-1')
    await view.findByTestId('agent-run-status')
    const date = new Date(run.createdAt).toLocaleDateString()
    const expectStatus = (label: string, busy: boolean) => {
      const row = view.getByRole('button', { name: `Research · ${label} · ${date}` })
      const details = view.getByTestId('agent-run-status')
      expect(within(row).getByText(label)).toBeOnTheScreen()
      expect(within(details).getByText(label)).toBeOnTheScreen()
      expect(details).toHaveProp('accessibilityState', { busy })
    }
    await fireEvent.press(view.getByTestId('agent-task-filter-active'))
    expectStatus('agentTasks.status.running', true)
    await fireEvent.press(view.getByTestId('agent-run-adjust-toggle'))
    expect(view.getByLabelText('agentTasks.steer')).toBeOnTheScreen()

    const stopping = { ...run, cancellationRequestedAt: 0, journalSequence: 3 }
    fx.mocks.listRuns.mockResolvedValue([stopping])
    await act(async () => fx.emit(stopping, { type: 'run.cancellation-requested' }))
    expectStatus('agentTasks.cancelling', false)
    expect(view.queryByLabelText('agentTasks.steer')).toBeNull()
    expect(view.queryByRole('button', { name: 'agentTasks.sendSteering' })).toBeNull()

    const stopped = { ...stopping, status: 'cancelled' as const, completedAt: 1, journalSequence: 4 }
    fx.mocks.listRuns.mockResolvedValueOnce([]).mockResolvedValue([stopped])
    await act(async () => fx.emit(stopped, { type: 'run.cancelled' }))
    expect(view.queryByTestId('agent-task-run-1')).toBeNull()
    await fireEvent.press(view.getByTestId('agent-task-filter-cancelled'))
    expectStatus('agentTasks.status.cancelled', false)
  } finally { await view.unmount() }
})

it.each(['succeeds', 'fails'])('returns to the latest tasks before an abandoned older history read %s', async outcome => {
  const fx = fixture()
  const latest = Array.from({ length: 50 }, (_, index) => ({
    ...fx.run, id: asAssistantRunId(`recent-${index}`), createdAt: 100 - index,
  }))
  const older = { ...fx.run, id: asAssistantRunId('older-record'), createdAt: 50 }
  const refreshed = { ...fx.run, id: asAssistantRunId('newest-record'), createdAt: 101 }
  let finishOlder!: () => void
  fx.mocks.listRuns.mockResolvedValueOnce([...latest, older])
    .mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishOlder = () => outcome === 'fails' ? reject(new Error('Older history unavailable')) : resolve([older])
    }))
    .mockResolvedValue([refreshed])
  const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await fireEvent.press(await view.findByTestId('agent-tasks-older'))
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, { createdAt: 51, id: 'recent-49' })
  expect(view.getByText('agentTasks.loading')).toBeTruthy()
  const back = view.getByTestId('agent-tasks-latest')
  expect(back).toBeEnabled()
  await fireEvent.press(back)
  await view.findByTestId('agent-task-newest-record')
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith(undefined, undefined)
  expect(view.queryByTestId('agent-tasks-latest')).toBeNull()

  await act(async () => finishOlder())
  expect(view.getByTestId('agent-task-newest-record')).toBeTruthy()
  expect(view.queryByTestId('agent-task-older-record')).toBeNull()
  expect(view.queryByText('agentTasks.historyLoadFailed')).toBeNull()
  expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toBeEnabled()
  await view.unmount()
})

async function openOlderHistoryPage() {
  const fx = fixture()
  const cursorRow = { ...fx.run, id: asAssistantRunId('cursor-m'), createdAt: 51 }
  const latest = Array.from({ length: 49 }, (_, index) => ({ ...fx.run, id: asAssistantRunId(`latest-${index}`), createdAt: 100 - index }))
  const olderTie = { ...cursorRow, id: asAssistantRunId('cursor-a') }
  const olderRow = { ...fx.run, id: asAssistantRunId('older-history'), createdAt: 50 }
  fx.mocks.listRuns.mockResolvedValueOnce([...latest, cursorRow, olderTie]).mockResolvedValue([olderTie, olderRow])
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await waitFor(() => expect(view.getByTestId('agent-tasks-older')).toBeEnabled())
  await fireEvent.press(view.getByTestId('agent-tasks-older'))
  await waitFor(() => expect(view.getByTestId('agent-tasks-latest')).toBeEnabled())
  const cursor = { createdAt: 51, id: 'cursor-m' }
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith('chat', cursor)
  expect(view.getByTestId('agent-task-cursor-a')).toBeTruthy()
  expect(view.queryByTestId('agent-task-cursor-m')).toBeNull()
  return { fx, view, cursor, cursorRow, olderTie, olderRow, newerRow: latest[0] }
}

it('skips journal reads for runs outside a healthy older history page while keeping timestamp ties', async () => {
  const { fx, view, cursor, cursorRow, olderTie, olderRow, newerRow } = await openOlderHistoryPage()
  const newerTie = { ...cursorRow, id: asAssistantRunId('cursor-z') }
  const chunk = { type: 'stream.event', data: { eventType: 'text-delta' } } as const
  fx.mocks.listRuns.mockClear()

  await act(async () => fx.emit(newerTie))
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', cursor]])
  await act(async () => fx.emit(olderTie, chunk, true))
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', cursor], ['chat', cursor]])

  const updated = { ...olderRow, status: 'succeeded' as const }
  fx.mocks.listRuns.mockResolvedValue([olderTie, updated])
  await act(async () => fx.emit(updated, { type: 'run.succeeded' }))
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', cursor], ['chat', cursor], ['chat', cursor]])
  expect(within(view.getByTestId('agent-task-older-history')).getByText('agentTasks.status.succeeded')).toBeTruthy()

  fx.mocks.listRuns.mockClear()
  await act(async () => {
    fx.check(newerRow.id)
    fx.check(cursorRow.id)
    await fx.emit(newerRow)
    await fx.emit(cursorRow)
    await fx.emit(newerRow, chunk, true)
  })
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  expect(fx.mocks.listRuns).not.toHaveBeenCalled()
  await view.unmount()
})

it('retries a failed older history read on the next journal notification even for a newer row', async () => {
  const { fx, view, cursor, olderTie, olderRow, newerRow } = await openOlderHistoryPage()
  fx.mocks.listRuns.mockClear()
  fx.mocks.listRuns.mockRejectedValueOnce(new Error('Older history unavailable'))
  await act(async () => fx.emit(olderRow))
  expect(view.getByRole('alert')).toHaveTextContent('agentTasks.historyLoadFailed')

  const recovered = { ...olderRow, status: 'succeeded' as const }
  fx.mocks.listRuns.mockResolvedValueOnce([olderTie, recovered])
  await act(async () => fx.emit(newerRow))
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', cursor], ['chat', cursor]])
  expect(view.queryByRole('alert')).toBeNull()
  expect(within(view.getByTestId('agent-task-older-history')).getByText('agentTasks.status.succeeded')).toBeTruthy()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['succeeds', 'fails'] as const)('handles outside notifications while an older history read is pending and %s', async outcome => {
  const { fx, view, cursor, cursorRow, olderTie, olderRow, newerRow } = await openOlderHistoryPage()
  const updated = { ...olderRow, status: 'succeeded' as const }
  let finishFirst!: () => void
  let finishRetry!: () => void
  fx.mocks.listRuns.mockClear()
  fx.mocks.listRuns.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finishFirst = () => outcome === 'fails' ? reject(new Error('Older history unavailable')) : resolve([olderTie, updated])
  }))
  if (outcome === 'fails') {
    fx.mocks.listRuns.mockImplementationOnce(() => new Promise(resolve => { finishRetry = () => resolve([olderTie, updated]) }))
  }

  await act(async () => fx.emit(olderRow))
  await act(async () => {
    await fx.emit(newerRow)
    await fx.emit(cursorRow)
    await fx.emit({ ...newerRow, journalSequence: newerRow.journalSequence + 1 })
  })
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', cursor]])
  await act(async () => finishFirst())

  if (outcome === 'fails') {
    expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', cursor], ['chat', cursor]])
    expect(view.getByRole('alert')).toHaveTextContent('agentTasks.historyLoadFailed')
    await act(async () => finishRetry())
  }
  expect(fx.mocks.listRuns).toHaveBeenCalledTimes(outcome === 'fails' ? 2 : 1)
  expect(view.queryByRole('alert')).toBeNull()
  expect(within(view.getByTestId('agent-task-older-history')).getByText('agentTasks.status.succeeded')).toBeTruthy()
  await view.unmount()
})

it.each(['paging button', 'another control'] as const)('handles Web paging with focus on %s', async focusedControl => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const fx = fixture()
    const older = { ...fx.run, id: asAssistantRunId('older') }
    const latest = [...Array.from({ length: 50 }, (_, index) => ({ ...fx.run, id: asAssistantRunId(`latest-${index}`), createdAt: 100 - index })), older]
    fx.mocks.listRuns.mockResolvedValue(latest)
    const otherControl = {}
    const ownerDocument = { activeElement: otherControl }
    const heading = { focus: () => { ownerDocument.activeElement = heading } }
    const pageHeadingRef = { current: heading as unknown as View }
    const view = await render(<AgentTasksScreen runtime={fx.runtime} pageHeadingRef={pageHeadingRef} onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
    await waitFor(() => expect(view.getByTestId('agent-tasks-older')).toBeEnabled())

    for (const [page, nextRows, nextFirstRow] of [['older', [older], 'older'], ['latest', latest, 'latest-0']] as const) {
      let settle!: (rows: AssistantRun[]) => void
      fx.mocks.listRuns.mockImplementationOnce(() => new Promise(resolve => { settle = resolve }))
      const button = { ownerDocument }
      ownerDocument.activeElement = focusedControl === 'paging button' ? button : otherControl
      const expectedFocus = focusedControl === 'paging button' ? heading : otherControl

      // Pass the Web event directly so currentTarget retains DOM identity.
      await fireEvent(view.getByTestId(`agent-tasks-${page}`), 'press', { currentTarget: button })
      expect(view.queryByTestId(`agent-tasks-${page}`)).toBeNull()
      expect(ownerDocument.activeElement).toBe(expectedFocus)
      await act(async () => settle([...nextRows]))
      expect(view.getByTestId(`agent-task-${nextFirstRow}`)).toBeTruthy()
      expect(ownerDocument.activeElement).toBe(expectedFocus)
    }
    await view.unmount()
  } finally {
    platform.restore()
  }
})

it('announces settled task results on iOS without replacing the search input or repeating the empty state', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'ios')
  const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibilityWithOptions').mockImplementation(() => undefined)
  try {
    const fx = fixture()
    const alpha = { ...fx.run, model: 'alpha' }
    const beta = { ...fx.run, id: asAssistantRunId('run-2'), model: 'beta' }
    fx.mocks.listRuns.mockResolvedValue([alpha, beta])
    const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
    await waitFor(() => expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toBeEnabled())
    const search = view.getByTestId('agent-task-search')
    expect(view.getByTestId('agent-task-run-2')).toBeTruthy()
    announce.mockClear()

    await fireEvent.changeText(search, 'alpha')
    expect(view.getByTestId('agent-task-search')).toBe(search)
    expect(view.queryByTestId('agent-task-run-2')).toBeNull()
    expect(announce.mock.calls).toEqual([['Showing 1 of 2 records on this page', { queue: true }]])

    let settle!: (runs: AssistantRun[]) => void
    fx.mocks.listRuns.mockImplementationOnce(() => new Promise(resolve => { settle = resolve }))
    await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
    expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toBeDisabled()
    announce.mockClear()
    await fireEvent.changeText(search, 'beta')
    expect(view.getByTestId('agent-task-run-2')).toBeTruthy()
    expect(announce).not.toHaveBeenCalled()

    await act(async () => settle([alpha]))
    expect(view.getByText('taskExperience.noMatches')).not.toHaveProp('accessibilityLiveRegion')
    expect(announce.mock.calls).toEqual([['taskExperience.noMatches', { queue: true }]])
    await fireEvent.changeText(search, '')
    expect(view.getByTestId('agent-task-search')).toBe(search)
    expect(announce).toHaveBeenLastCalledWith('Showing 1 of 1 records on this page', { queue: true })
    expect(fx.mocks.start).not.toHaveBeenCalled()
    await view.unmount()
  } finally {
    announce.mockRestore()
    platform.restore()
  }
})

it('keeps task drafts and semantic type through five themes and both modes', async () => {
  const fx = fixture(), open = jest.fn(), manage = jest.fn()
  const element = () => <AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={open} onManageAgents={manage} />
  const view = await render(element())
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep the reviewed scope')
  const field = view.getByLabelText('agentTasks.request')
  for (const family of CANONICAL_THEME_IDS) for (const mode of ['light', 'dark'] as const) {
    mockTheme = family; mockMode = mode
    await act(() => view.rerender(element()))
    const colors = getColors(mode, family)
    expect(within(view.getByTestId('agent-task-agent')).getByLabelText(/^agentTasks\.selectAgent(?: · Research)?$/)).toBeEnabled()
    expect(view.getByText('agentTasks.history')).toHaveStyle({ ...colors.design!.semantic.typography.title, color: colors.text })
    expect(view.getByLabelText('agentTasks.request')).toBe(field)
    expect(field.props.value).toBe('Keep the reviewed scope')
  }
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'uses semantic run type in $family/$mode while keeping the rendered output', async ({ family, mode }) => {
    mockTheme = family; mockMode = mode
    const output = 'Rendered run output'
    const fx = fixture({ result: { outputText: output } as AssistantRun['result'],
      failure: { message: 'Run failure detail', code: 'activity_failed' } })
    const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
    await waitFor(() => expect(view.getByText(output)).toBeTruthy())
    const colors = getColors(mode, family), typography = colors.design!.semantic.typography
    expect(view.getByText('Research')).toHaveStyle({ ...typography.title, color: colors.text })
    expect(view.queryByText('provider · model')).toBeNull()
    expect(view.queryByText('activity_failed')).toBeNull()
    expect(view.getByText('agentTasks.runErrorHint')).toHaveStyle({ ...typography.body, color: colors.textSecondary })
    expect(view.getByText('Run failure detail')).toHaveStyle({ ...typography.body, color: colors.textSecondary })
    expect(view.getByText('agentTasks.output')).toHaveStyle({ ...typography.label, color: colors.text })
    expect(view.getByText(output)).toHaveStyle({ ...typography.body, color: colors.text })
    await fireEvent.press(view.getByTestId('agent-run-metadata-toggle'))
    expect(view.getByText('provider · model')).toHaveStyle({ ...typography.body, color: colors.textSecondary })
    expect(view.getByText('activity_failed')).toBeTruthy()
    await view.unmount()
  },
)

it('restores task history browsing per source without reusing another conversation cursor', async () => {
  const fx = fixture(), open = jest.fn()
  const first = Array.from({ length: 50 }, (_, index) => ({ ...fx.run, id: asAssistantRunId(`first-${index}`), createdAt: 100 - index, model: 'source-match' }))
  const older = { ...fx.run, id: asAssistantRunId('first-older'), model: 'source-match', createdAt: 10 }
  const second = { ...fx.run, id: asAssistantRunId('second-latest'), status: 'succeeded' as const, model: 'second-source' }
  fx.mocks.listRuns.mockImplementation(async (source?: string, cursor?: { createdAt: number; id: string }) => source === 'second-chat' ? [second] : cursor ? [older] : [...first, older])
  const element = (source: string) => <AgentTasksScreen runtime={fx.runtime} conversationId={source} onOpenRun={open} onManageAgents={() => {}} />
  const view = await render(element('first-chat'))
  await waitFor(() => expect(view.getByTestId('agent-task-first-0')).toBeTruthy())
  await fireEvent.changeText(view.getByTestId('agent-task-search'), 'source-match')
  await fireEvent.press(view.getByTestId('agent-task-filter-attention'))
  await fireEvent.press(view.getByTestId('agent-tasks-older'))
  await waitFor(() => expect(view.getByTestId('agent-task-first-older')).toBeTruthy())
  await act(() => view.rerender(element('second-chat')))
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith('second-chat', undefined)
  await waitFor(() => expect(view.getByTestId('agent-task-second-latest')).toBeTruthy())
  expect(view.getByTestId('agent-task-search').props.value).toBe('')
  expect(view.queryByTestId('agent-tasks-latest')).toBeNull()
  await act(() => view.rerender(element('first-chat')))
  await waitFor(() => expect(view.getByTestId('agent-task-first-older')).toBeTruthy())
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith('first-chat', { createdAt: 51, id: 'first-49' })
  expect(view.getByTestId('agent-task-search').props.value).toBe('source-match')
  expect(view.getByTestId('agent-task-filter-attention').props.accessibilityState.selected).toBe(true)
  expect(open).not.toHaveBeenCalled(); expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it('hides another source records during reading and after a read failure, then retries the same source', async () => {
  const fx = fixture(); const open = jest.fn(); let reject!: (error: Error) => void
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="first-chat" onOpenRun={open} onManageAgents={() => {}} />)
  await waitFor(() => expect(view.getByTestId('agent-task-run-1')).toBeTruthy())
  fx.mocks.listRuns.mockImplementationOnce(() => new Promise((_resolve, failed) => { reject = failed }))
  await act(() => view.rerender(<AgentTasksScreen runtime={fx.runtime} conversationId="second-chat" onOpenRun={open} onManageAgents={() => {}} />))
  expect(view.queryByTestId('agent-task-run-1')).toBeNull()
  await act(async () => reject(new Error('Unavailable source history')))
  expect(view.getByText('agentTasks.historyLoadFailed')).toBeTruthy()
  expect(view.queryByTestId('agent-task-run-1')).toBeNull()
  fx.mocks.listRuns.mockResolvedValue([{ ...fx.run, id: asAssistantRunId('second-run') }])
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
  await waitFor(() => expect(view.getByTestId('agent-task-second-run')).toBeTruthy())
  expect(view.queryByText('agentTasks.historyLoadFailed')).toBeNull()
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith('second-chat', undefined)
  expect(open).not.toHaveBeenCalled()
  await view.unmount()
})

it('reads scoped task history only for non-stream journal notifications from the current conversation', async () => {
  const fx = fixture()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await waitFor(() => expect(view.getByTestId('agent-task-run-1')).toBeTruthy())
  fx.mocks.listRuns.mockClear()

  await act(async () => fx.emit(fx.run, { type: 'stream.event' }))
  expect(fx.mocks.listRuns).not.toHaveBeenCalled()

  const updated = { ...fx.run, id: asAssistantRunId('scoped-history') }
  fx.mocks.listRuns.mockResolvedValueOnce([updated])
  await act(async () => fx.emit(updated))
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', undefined]])
  expect(view.getByTestId('agent-task-scoped-history')).toBeTruthy()

  const unrelated = { ...fx.run, id: asAssistantRunId('unrelated-run'), conversationId: 'another-chat' }
  await act(async () => fx.emit(unrelated))
  expect(fx.mocks.listRuns).toHaveBeenCalledTimes(1)
  expect(view.getByTestId('agent-task-scoped-history')).toBeTruthy()
  await view.unmount()
})

it('updates task history search when a stream confirms the producing route without rereading for ordinary chunks', async () => {
  const fx = fixture({ status: 'running', providerId: 'primary-provider', model: 'primary-model' })
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await waitFor(() => expect(view.getByTestId('agent-task-run-1')).toBeTruthy())
  const search = view.getByTestId('agent-task-search')
  await fireEvent.changeText(search, 'fallback-model')
  expect(view.queryByTestId('agent-task-run-1')).toBeNull()

  const fallback = { providerId: 'fallback-provider', model: 'fallback-model' }
  const chunk = { type: 'stream.event', data: { eventType: 'text-delta' } } as const
  await act(async () => fx.emit({ ...fx.run, journalSequence: 3 }, { type: 'provider.route-selected', data: fallback }))
  expect(view.queryByTestId('agent-task-run-1')).toBeNull()
  fx.mocks.listRuns.mockClear()

  await act(async () => {
    await fx.emit({ ...fx.run, journalSequence: 4 }, chunk)
    await fx.emit({ ...fx.run, journalSequence: 5 }, chunk)
    await fx.emit({ ...fx.run, ...fallback, conversationId: 'another-chat' }, chunk, true)
  })
  expect(fx.mocks.listRuns).not.toHaveBeenCalled()

  const producing = { ...fx.run, ...fallback, journalSequence: 6 }
  fx.mocks.listRuns.mockResolvedValue([producing])
  await act(async () => fx.emit(producing, chunk, true))
  expect({ reads: fx.mocks.listRuns.mock.calls, visible: view.queryByTestId('agent-task-run-1') !== null }).toEqual({
    reads: [['chat', undefined]], visible: true,
  })

  await act(async () => {
    await fx.emit({ ...producing, journalSequence: 7 }, chunk)
    await fx.emit({ ...producing, journalSequence: 8 }, chunk)
  })
  expect(fx.mocks.listRuns).toHaveBeenCalledTimes(1)
  expect(view.getByTestId('agent-task-search')).toBe(search)
  expect(search).toHaveProp('value', 'fallback-model')
  expect(view.getByTestId('agent-task-run-1')).toBeTruthy()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  await view.unmount()
})

it('reads global task history for non-stream journal notifications from different conversations', async () => {
  const fx = fixture()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await waitFor(() => expect(view.getByTestId('agent-task-run-1')).toBeTruthy())
  fx.mocks.listRuns.mockClear()

  for (const conversationId of ['chat', 'another-chat']) {
    const updated = { ...fx.run, id: asAssistantRunId(`global-${conversationId}`), conversationId }
    fx.mocks.listRuns.mockResolvedValueOnce([updated])
    await act(async () => fx.emit(updated))
    expect(view.getByTestId(`agent-task-global-${conversationId}`)).toBeTruthy()
  }
  expect(fx.mocks.listRuns.mock.calls).toEqual([[undefined, undefined], [undefined, undefined]])
  await view.unmount()
})

it('coalesces journal notifications during a history read into one follow-up read with the latest results', async () => {
  const fx = fixture()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await waitFor(() => expect(view.getByTestId('agent-task-run-1')).toBeTruthy())
  fx.mocks.listRuns.mockClear()

  let resolveFirst!: (runs: AssistantRun[]) => void
  let resolveFollowUp!: (runs: AssistantRun[]) => void
  fx.mocks.listRuns.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { resolveFollowUp = resolve }))
  await act(async () => fx.emit({ ...fx.run, journalSequence: 3 }))
  await act(async () => {
    for (const journalSequence of [4, 5, 6]) await fx.emit({ ...fx.run, journalSequence })
  })
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', undefined]])

  const intermediate = { ...fx.run, id: asAssistantRunId('intermediate-history'), journalSequence: 3 }
  await act(async () => resolveFirst([intermediate]))
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', undefined], ['chat', undefined]])

  const latest = { ...fx.run, id: asAssistantRunId('latest-history'), journalSequence: 6 }
  await act(async () => resolveFollowUp([latest]))
  expect(fx.mocks.listRuns).toHaveBeenCalledTimes(2)
  expect(view.getByTestId('agent-task-latest-history')).toBeTruthy()
  expect(view.queryByTestId('agent-task-intermediate-history')).toBeNull()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  await view.unmount()
})

it('clears a task history read error and resumes announcing results after a journal notification', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'ios')
  const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibilityWithOptions').mockImplementation(() => undefined)
  try {
    const fx = fixture({ model: 'alpha' })
    const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
    await waitFor(() => expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toBeEnabled())
    const search = view.getByTestId('agent-task-search')
    await fireEvent.changeText(search, 'alpha')
    expect(announce).toHaveBeenLastCalledWith('Showing 1 of 1 records on this page', { queue: true })
    announce.mockClear()

    fx.mocks.listRuns.mockRejectedValueOnce(new Error('History read failed'))
    await act(async () => fx.emit({ ...fx.run, journalSequence: 3 }, { type: 'run.paused' }))
    expect(view.getByRole('alert')).toHaveTextContent('agentTasks.historyLoadFailed')
    expect(announce).not.toHaveBeenCalled()

    const updated = { ...fx.run, id: asAssistantRunId('recovered-history'), journalSequence: 4 }
    const other = { ...fx.run, id: asAssistantRunId('filtered-history'), model: 'beta' }
    fx.mocks.listRuns.mockResolvedValueOnce([updated, other])
    await act(async () => fx.emit(updated, { type: 'run.paused' }))
    expect(fx.mocks.listRuns.mock.calls).toEqual(Array.from({ length: 3 }, () => ['chat', undefined]))
    expect(view.getByTestId('agent-task-recovered-history')).toBeTruthy()
    expect(view.queryByTestId('agent-task-filtered-history')).toBeNull()
    expect(view.getByTestId('agent-task-search')).toBe(search)
    expect(search).toHaveProp('value', 'alpha')
    expect(fx.mocks.start).not.toHaveBeenCalled()
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.approve).not.toHaveBeenCalled()
    expect({ alert: view.queryByRole('alert')?.props.children, announcements: announce.mock.calls }).toEqual({
      alert: undefined, announcements: [['Showing 1 of 2 records on this page', { queue: true }]],
    })
    await view.unmount()
  } finally {
    announce.mockRestore()
    platform.restore()
  }
})

it('keeps announcing history when the assistant catalog fails and retries the catalog on Refresh', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const fx = fixture()
    fx.mocks.definitions.list.mockRejectedValueOnce(new Error('Assistant catalog read failed'))
    const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
    const refresh = () => view.getByRole('button', { name: 'agentTasks.refresh' })
    const announcement = () => view.getByTestId('agent-task-result-announcement').props.accessibilityLabel
    await waitFor(() => expect(refresh()).toBeEnabled())
    expect(view.getByRole('alert')).toHaveTextContent('agentTasks.catalogLoadFailed')
    expect(view.queryByText('agentTasks.noAgents')).toBeNull()
    expect(view.getByTestId('agent-task-run-1')).toBeTruthy()
    expect(announcement()).toBe('Showing 1 of 1 records on this page')

    const updated = { ...fx.run, id: asAssistantRunId('updated-history'), journalSequence: 3 }
    const extra = { ...fx.run, id: asAssistantRunId('extra-history') }
    fx.mocks.listRuns.mockResolvedValue([updated, extra])
    await act(async () => fx.emit(updated, { type: 'run.paused' }))
    expect(view.getByTestId('agent-task-updated-history')).toBeTruthy()
    expect(view.getByRole('alert')).toHaveTextContent('agentTasks.catalogLoadFailed')
    expect(announcement()).toBe('Showing 2 of 2 records on this page')
    expect(fx.mocks.definitions.list).toHaveBeenCalledTimes(1)

    await fireEvent.press(refresh())
    await waitFor(() => expect(view.getByLabelText(/agentTasks\.selectAgent.*Research/)).toBeEnabled())
    expect(fx.mocks.definitions.list).toHaveBeenCalledTimes(2)
    expect(fx.mocks.definitions.list).toHaveBeenLastCalledWith({ afterId: '', limit: 51 })
    expect(view.queryByRole('alert')).toBeNull()
    expect(announcement()).toBe('Showing 2 of 2 records on this page')
    expect(fx.mocks.start).not.toHaveBeenCalled()
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.approve).not.toHaveBeenCalled()
    await view.unmount()
  } finally {
    platform.restore()
  }
})

it('keeps refresh busy until task history settles after the assistant catalog fails', async () => {
  const fx = fixture()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  const refresh = () => view.getByRole('button', { name: 'agentTasks.refresh' })
  const start = () => view.getByRole('button', { name: 'agentTasks.start' })
  await waitFor(() => expect(refresh()).toBeEnabled())
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep this task draft')
  expect(start()).toBeEnabled()

  let rejectCatalog!: (error: Error) => void
  let resolveHistory!: (runs: AssistantRun[]) => void
  fx.mocks.definitions.list.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCatalog = reject }))
  fx.mocks.listRuns.mockImplementationOnce(() => new Promise(resolve => { resolveHistory = resolve }))
  await fireEvent.press(refresh())
  expect(start()).toBeDisabled()

  await act(async () => rejectCatalog(new Error('Assistant catalog read failed')))
  expect(start()).toBeDisabled()
  expect(refresh()).toHaveProp('accessibilityState', expect.objectContaining({ disabled: true, busy: true }))
  expect(refresh()).toBeDisabled()

  const updated = { ...fx.run, id: asAssistantRunId('refreshed-history') }
  await act(async () => resolveHistory([updated]))
  expect(view.getByTestId('agent-task-refreshed-history')).toBeTruthy()
  expect(refresh()).toBeEnabled()
  expect(refresh()).toHaveProp('accessibilityState', expect.objectContaining({ busy: false }))
  expect(view.getByRole('alert')).toHaveTextContent('agentTasks.catalogLoadFailed')
  expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Keep this task draft')
  expect(start()).toBeDisabled()
  await fireEvent.press(start())
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  await view.unmount()
})

it('keeps the loaded composer usable while paging task history without rereading the catalog', async () => {
  const fx = fixture()
  const latest = Array.from({ length: 50 }, (_, index) => ({ ...fx.run, id: asAssistantRunId(`record-${index}`), createdAt: 100 - index }))
  const older = { ...fx.run, id: asAssistantRunId('older-record'), createdAt: 50 }
  fx.mocks.listRuns.mockResolvedValueOnce([...latest, older])
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  await waitFor(() => expect(view.getByTestId('agent-tasks-older')).toBeEnabled())
  const request = view.getByLabelText('agentTasks.request')
  const start = () => view.getByRole('button', { name: 'agentTasks.start' })
  const selected = () => view.queryByRole('button', { name: /agentTasks\.selectAgent.*Research/ })
  await fireEvent.changeText(request, 'Keep this draft')
  expect(start()).toBeEnabled()
  expect(selected()).toBeEnabled()
  fx.mocks.definitions.list.mockClear()

  let settleHistory!: (rows: AssistantRun[]) => void
  fx.mocks.listRuns.mockImplementationOnce(() => new Promise(resolve => { settleHistory = resolve }))
  await fireEvent.press(view.getByTestId('agent-tasks-older'))
  expect(fx.mocks.listRuns).toHaveBeenLastCalledWith('chat', { createdAt: 51, id: 'record-49' })
  const pending = { catalogReads: fx.mocks.definitions.list.mock.calls.length, selected: selected()?.props.accessibilityLabel, selectedDisabled: selected()?.props.accessibilityState?.disabled }
  expect(view.getByLabelText('agentTasks.request')).toBe(request)
  expect(request).toHaveProp('editable', true)
  expect(request).toHaveProp('value', 'Keep this draft')

  await act(async () => settleHistory([older]))
  expect(view.getByTestId('agent-task-older-record')).toBeTruthy()
  expect(start()).toBeEnabled()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  expect(pending).toEqual({ catalogReads: 0, selected: expect.stringMatching(/Research/), selectedDisabled: false })
  expect(fx.mocks.definitions.list).not.toHaveBeenCalled()
  await view.unmount()
})

type AssistantPageOptions = Parameters<AgentTaskPort['definitions']['list']>[0]

function mockAssistantCatalog(fx: ReturnType<typeof fixture>, count: number, last?: ReturnType<typeof createAgentDefinition>) {
  const agents = Array.from({ length: count }, (_, index) => createAgentDefinition({
    id: `agent-${String(index).padStart(2, '0')}`, name: `Assistant ${index}`, providerId: 'provider', modelId: 'model',
  }))
  if (last) agents.push(last)
  const readPage = ({ afterId = '', limit = 20 }: AssistantPageOptions = {}) =>
    agents.filter(agent => agent.id > afterId).slice(0, limit)
  fx.mocks.definitions.list.mockImplementation(async (options?: AssistantPageOptions) => readPage(options))
  return readPage
}

it.each([50, 51])('paginates %i saved assistants only when a further choice exists', async total => {
  const fx = fixture()
  mockAssistantCatalog(fx, total)
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  const next = () => view.queryByRole('button', { name: 'agentTasks.nextPage' })
  try {
    await fireEvent.press(await view.findByRole('button', { name: /agentTasks\.selectAgent.*Assistant 0$/ }))
    expect(view.getAllByLabelText(/^Assistant \d+$/)).toHaveLength(50)
    expect(view.queryByLabelText('Assistant 50')).toBeNull()
    await fireEvent.press(view.getByLabelText('Assistant 49'))
    expect(view.getByRole('button', { name: /agentTasks\.selectAgent.*Assistant 49$/ })).toBeEnabled()

    if (total === 50) {
      expect(next()).toBeNull()
    } else {
      const nextPage = view.getByRole('button', { name: 'agentTasks.nextPage' })
      expect(nextPage).toBeEnabled()
      await fireEvent.press(nextPage)
      await fireEvent.press(await view.findByRole('button', { name: /agentTasks\.selectAgent.*Assistant 50$/ }))
      expect(view.getAllByLabelText(/^Assistant \d+$/)).toHaveLength(1)
      expect(view.getByLabelText('Assistant 50')).toBeEnabled()
      expect(next()).toBeNull()
    }
  } finally {
    await view.unmount()
  }
})

it('keeps settled task history and its announcement while paging the assistant catalog', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const fx = fixture({ model: 'match' })
    const other = { ...fx.run, id: asAssistantRunId('other-row'), model: 'different' }
    const later = createAgentDefinition({ id: 'later', name: 'Later assistant', providerId: 'provider', modelId: 'model' })
    const readPage = mockAssistantCatalog(fx, 50, later)
    fx.mocks.listRuns.mockResolvedValue([fx.run, other])
    const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
    const next = () => view.getByRole('button', { name: 'agentTasks.nextPage' })
    const announcement = () => view.getByTestId('agent-task-result-announcement').props.accessibilityLabel
    await waitFor(() => expect(next()).toBeEnabled())
    const search = view.getByTestId('agent-task-search')
    await fireEvent.changeText(search, 'match')
    const settledAnnouncement = 'Showing 1 of 2 records on this page'
    expect(announcement()).toBe(settledAnnouncement)
    fx.mocks.listRuns.mockClear()

    let settleCatalog!: () => void
    fx.mocks.definitions.list.mockImplementationOnce((options?: AssistantPageOptions) => new Promise(resolve => {
      settleCatalog = () => resolve(readPage(options))
    }))
    await fireEvent.press(next())
    expect(fx.mocks.definitions.list).toHaveBeenLastCalledWith({ afterId: 'agent-49', limit: 51 })
    const pending = { historyReads: fx.mocks.listRuns.mock.calls.length, announcement: announcement(), row: view.queryByTestId('agent-task-run-1') !== null }
    expect(view.getByTestId('agent-task-search')).toBe(search)
    expect(search).toHaveProp('value', 'match')

    await act(async () => settleCatalog())
    expect(view.getByText('Later assistant')).toBeTruthy()
    expect(view.getByTestId('agent-task-run-1')).toBeTruthy()
    expect(view.queryByTestId('agent-task-other-row')).toBeNull()
    expect(announcement()).toBe(settledAnnouncement)
    expect(fx.mocks.start).not.toHaveBeenCalled()
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.approve).not.toHaveBeenCalled()
    expect(pending).toEqual({ historyReads: 0, announcement: settledAnnouncement, row: true })
    expect(fx.mocks.listRuns).not.toHaveBeenCalled()
    await view.unmount()
  } finally {
    platform.restore()
  }
})

it('ignores a late assistant catalog page after returning to the first page in the same conversation', async () => {
  const fx = fixture()
  const retired = createAgentDefinition({ id: 'retired-page', name: 'Retired page assistant', providerId: 'provider', modelId: 'model' })
  const readPage = mockAssistantCatalog(fx, 50, retired)
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />)
  const next = () => view.getByRole('button', { name: 'agentTasks.nextPage' })
  const picker = () => view.getByRole('button', { name: /agentTasks\.selectAgent.*Assistant 1$/ })
  await waitFor(() => expect(next()).toBeEnabled())
  await fireEvent.press(view.getByRole('button', { name: /agentTasks\.selectAgent.*Assistant 0$/ }))
  await fireEvent.press(view.getByLabelText('Assistant 1'))
  expect(picker()).toBeEnabled()
  const draft = view.getByLabelText('agentTasks.request')
  await fireEvent.changeText(draft, 'Keep this draft on the first page')
  const row = view.getByTestId('agent-task-run-1')

  let settleRetired!: () => void
  fx.mocks.definitions.list.mockImplementationOnce((options?: AssistantPageOptions) => new Promise(resolve => {
    settleRetired = () => resolve(readPage(options))
  }))
  await fireEvent.press(next())
  expect(fx.mocks.definitions.list).toHaveBeenLastCalledWith({ afterId: 'agent-49', limit: 51 })
  const firstPage = view.getByRole('button', { name: 'agentTasks.firstPage' })
  expect(firstPage).toBeEnabled()
  await fireEvent.press(firstPage)
  await waitFor(() => expect(picker()).toBeEnabled())
  expect(fx.mocks.definitions.list.mock.calls).toEqual([
    [{ afterId: '', limit: 51 }], [{ afterId: 'agent-49', limit: 51 }], [{ afterId: '', limit: 51 }],
  ])

  await act(async () => settleRetired())
  expect(picker()).toBeEnabled()
  expect(view.queryByText('Retired page assistant')).toBeNull()
  expect(view.getByLabelText('agentTasks.request')).toBe(draft)
  expect(draft).toHaveProp('value', 'Keep this draft on the first page')
  expect(view.getByTestId('agent-task-run-1')).toBe(row)
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', undefined]])
  expect(fx.mocks.start).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  await view.unmount()
})

it('keeps each source assistant catalog page with its launch selection', async () => {
  const fx = fixture()
  const later = createAgentDefinition({ id: 'agent-later', name: 'Later assistant', providerId: 'provider', modelId: 'model' })
  mockAssistantCatalog(fx, 50, later)
  const element = (source: string) => <AgentTasksScreen runtime={fx.runtime} conversationId={source} onOpenRun={() => {}} onManageAgents={() => {}} />
  const view = await render(element('first-chat'))
  await waitFor(() => expect(view.getByRole('button', { name: 'agentTasks.nextPage' })).toBeTruthy())
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.nextPage' }))
  await waitFor(() => expect(view.getByText('Later assistant')).toBeTruthy())
  await act(() => view.rerender(element('second-chat')))
  expect(fx.mocks.definitions.list).toHaveBeenLastCalledWith({ afterId: '', limit: 51 })
  await waitFor(() => expect(view.getByText('Assistant 0')).toBeTruthy())
  await act(() => view.rerender(element('first-chat')))
  await waitFor(() => expect(view.getByText('Later assistant')).toBeTruthy())
  expect(fx.mocks.definitions.list).toHaveBeenLastCalledWith({ afterId: 'agent-49', limit: 51 })
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['resolve', 'reject'])('ignores a retired source refresh that later %s', async outcome => {
  const fx = fixture(); let finish!: () => void
  const element = (source: string) => <AgentTasksScreen runtime={fx.runtime} conversationId={source} onOpenRun={() => {}} onManageAgents={() => {}} />
  const view = await render(element('first-chat'))
  await waitFor(() => expect(view.getByTestId('agent-task-run-1')).toBeTruthy())
  fx.mocks.listRuns.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => outcome === 'resolve' ? resolve([fx.run]) : reject(new Error('Retired source failure'))
  }))
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
  expect(view.getByTestId('agent-task-run-1')).toBeTruthy()
  expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toBeDisabled()
  fx.mocks.listRuns.mockResolvedValue([{ ...fx.run, id: asAssistantRunId('current-source') }])
  await act(() => view.rerender(element('second-chat')))
  await waitFor(() => expect(view.getByTestId('agent-task-current-source')).toBeTruthy())
  await act(async () => finish())
  expect(view.queryByTestId('agent-task-run-1')).toBeNull()
  expect(view.getByTestId('agent-task-current-source')).toBeTruthy()
  expect(view.queryByText('agentTasks.historyLoadFailed')).toBeNull()
  expect(view.getByRole('button', { name: 'agentTasks.refresh' })).not.toBeDisabled()
  await view.unmount()
})

it.each(['exact-answer', undefined])('opens the recorded source message %s without guessing from the run ID', async messageId => {
  const fx = fixture({ responseMessageId: messageId }), openConversation = jest.fn()
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} onOpenConversation={openConversation} />)
  await waitFor(() => expect(view.getByTestId('agent-run-open-chat')).toBeTruthy())
  expect(view.queryByTestId('agent-run-metadata')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-run-open-chat'))
  expect(openConversation).toHaveBeenCalledWith('chat', messageId)
  await fireEvent.press(view.getByTestId('agent-run-metadata-toggle'))
  expect(view.getByText('run-1')).toBeTruthy()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['ordinary-answer', undefined])('routes an ordinary paused conversation with message %s back to its owner without an agent-only resume command', async messageId => {
  const fx = fixture({ agentDefinition: undefined, responseMessageId: messageId }), openConversation = jest.fn()
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} onOpenConversation={openConversation} />)
  await waitFor(() => expect(view.getByRole('button', { name: messageId ? 'taskExperience.continueInConversation' : 'taskExperience.openConversation' })).toBeTruthy())
  expect(view.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()
  await fireEvent.press(view.getByTestId('agent-run-open-chat'))
  expect(openConversation).toHaveBeenCalledWith('chat', messageId)
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  await view.unmount()
})

it('launches only after a user command, defaults to no background permission, and suppresses double start', async () => {
  const fx = fixture(); const open = jest.fn()
  let finish!: (run: AssistantRun) => void
  fx.mocks.start.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={open} onManageAgents={() => {}} />)
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  expect(view.queryByTestId('agent-task-kind')).toBeNull()
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Find sources')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  expect(fx.mocks.start).toHaveBeenCalledTimes(1)
  expect(fx.mocks.start).toHaveBeenCalledWith({ conversationId: 'chat', agentId: 'agent', agentRevision: 1, text: 'Find sources', background: false, taskKind: 'chat' })
  await act(async () => finish(fx.run))
  expect(open).toHaveBeenCalledWith('run-1')
  await view.unmount(); expect(fx.unsubscribe).toHaveBeenCalled()
})

it('retains an explicit background choice in the collapsed options and uses it only when starting', async () => {
  const fx = fixture()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={() => {}} onManageAgents={() => {}} />)
  const options = view.getByTestId('agent-task-options-toggle')
  expect(view.queryByRole('switch')).toBeNull()
  await fireEvent.press(options)
  const background = view.getByRole('switch', { name: /agentTasks\.background/ })
  expect(background.props.accessibilityState.checked).toBe(false)
  await fireEvent.press(background)
  await fireEvent.press(options)
  expect(options.props.accessibilityValue.text).toBe('taskExperience.backgroundAllowed')
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Run the selected task')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  expect(fx.mocks.start).toHaveBeenCalledWith(expect.objectContaining({ background: true }))
  await view.unmount()
})

it('shows a sanitized launch refusal without losing the draft or retrying', async () => {
  const fx = fixture(); const open = jest.fn()
  fx.mocks.start.mockRejectedValue(new Error('Agent provider is unavailable. Authorization: Bearer sk-synthetic-secret'))
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={open} onManageAgents={() => {}} />)
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep this task')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  await waitFor(() => expect(view.getByText(/Agent provider is unavailable/)).toBeTruthy())
  expect(view.queryByText(/sk-synthetic-secret/)).toBeNull()
  expect(view.getByLabelText('agentTasks.request').props.value).toBe('Keep this task')
  expect(open).not.toHaveBeenCalled()
  expect(fx.mocks.start).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
  await waitFor(() => expect(view.queryByText(/Agent provider is unavailable/)).toBeNull())
  expect(fx.mocks.start).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('allows an explicit launch retry after correcting the original draft without refreshing', async () => {
  const fx = fixture(); const open = jest.fn()
  fx.mocks.start.mockRejectedValueOnce(new Error('Synthetic launch unavailable'))
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={open} onManageAgents={() => {}} />)
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  const input = view.getByLabelText('agentTasks.request')
  await fireEvent.changeText(input, 'Initial task')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  await waitFor(() => expect(view.getByText('Synthetic launch unavailable')).toBeTruthy())
  expect(view.getByLabelText('agentTasks.request')).toBe(input)
  await fireEvent.changeText(input, 'Corrected task')
  expect(view.getByRole('button', { name: 'agentTasks.start' })).not.toBeDisabled()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  await waitFor(() => expect(open).toHaveBeenCalledWith('run-1'))
  expect(fx.mocks.start).toHaveBeenNthCalledWith(1, { conversationId: 'chat', agentId: 'agent', agentRevision: 1, text: 'Initial task', background: false, taskKind: 'chat' })
  expect(fx.mocks.start).toHaveBeenNthCalledWith(2, { conversationId: 'chat', agentId: 'agent', agentRevision: 1, text: 'Corrected task', background: false, taskKind: 'chat' })
  await view.unmount()
})

it.each(['catalog completes first', 'launch fails first'])('requires an explicit replacement assistant when %s', async order => {
  const fx = fixture(), open = jest.fn()
  const replacement = createAgentDefinition({ id: 'replacement', name: 'Replacement assistant', providerId: 'provider', modelId: 'model' })
  let rejectLaunch!: (error: Error) => void
  fx.mocks.start.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLaunch = reject }))
  const element = () => <AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={open} onManageAgents={jest.fn()} />
  const view = await render(element())
  const start = () => view.getByRole('button', { name: 'agentTasks.start' })
  await waitFor(() => expect(view.getByLabelText(/agentTasks\.selectAgent.*Research/)).toBeEnabled())
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep this task draft')
  await fireEvent.press(start())
  expect(fx.mocks.start).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'chat', agentId: 'agent', text: 'Keep this task draft' }))
  expect(start()).toBeDisabled()

  mockFocused = false
  await view.rerender(element())
  let finishCatalog!: () => void
  fx.mocks.definitions.list.mockImplementationOnce(() => new Promise(resolve => {
    finishCatalog = () => resolve([replacement])
  }))
  mockFocused = true
  await view.rerender(element())
  expect(view.getByText('agentTasks.loading')).toBeTruthy()
  expect(fx.mocks.listRuns.mock.calls).toEqual([['chat', undefined], ['chat', undefined]])

  const failLaunch = () => act(async () => rejectLaunch(new Error('Synthetic launch failed')))
  if (order === 'launch fails first') {
    await failLaunch()
    expect(view.getByText('Synthetic launch failed')).toBeTruthy()
  }
  await act(async () => finishCatalog())
  if (order === 'catalog completes first') {
    expect(view.getByLabelText(/^agentTasks\.selectAgent/)).toBeDisabled()
    await failLaunch()
  }
  expect(view.getByText('Synthetic launch failed')).toBeTruthy()
  expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Keep this task draft')
  expect(start()).toBeDisabled()
  expect(view.queryByLabelText(/agentTasks\.selectAgent.*Research/)).toBeNull()

  fx.mocks.definitions.list.mockResolvedValue([replacement])
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
  await waitFor(() => expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toBeEnabled())
  expect(view.queryByText('Synthetic launch failed')).toBeNull()
  expect(start()).toBeDisabled()

  await fireEvent.press(view.getByLabelText(/^agentTasks\.selectAgent/))
  expect(view.queryByLabelText('Research')).toBeNull()
  const replacementOption = view.getByLabelText('Replacement assistant')
  await fireEvent.press(replacementOption)
  expect(view.getByLabelText(/agentTasks\.selectAgent.*Replacement assistant/)).toBeEnabled()
  expect(start()).toBeEnabled()
  expect(fx.mocks.start).toHaveBeenCalledTimes(1)
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
  await fireEvent.press(start())
  await waitFor(() => expect(open).toHaveBeenCalledWith('run-1'))
  expect(fx.mocks.start).toHaveBeenCalledTimes(2)
  expect(fx.mocks.start).toHaveBeenLastCalledWith({ conversationId: 'chat', agentId: 'replacement', agentRevision: replacement.revision, text: 'Keep this task draft', background: false, taskKind: 'chat' })
  await view.unmount()
})

it('keeps launch drafts and pending results attached to their source conversation', async () => {
  const fx = fixture(); const open = jest.fn(); let finish!: () => void
  fx.mocks.start.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(fx.run) }))
  const element = (conversationId: string) => <AgentTasksScreen runtime={fx.runtime} conversationId={conversationId} onOpenRun={open} onManageAgents={() => {}} />
  const view = await render(element('first-chat'))
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'First source task')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  await view.rerender(element('second-chat'))
  await waitFor(() => expect(fx.mocks.listRuns).toHaveBeenLastCalledWith('second-chat', undefined))
  const second = view.getByLabelText('agentTasks.request')
  expect(second.props.value).toBe('')
  expect(second.props.editable).toBe(true)
  await fireEvent.changeText(second, 'Second source draft')
  await act(async () => finish())
  expect(second.props.value).toBe('Second source draft')
  expect(open).not.toHaveBeenCalled()
  await view.rerender(element('first-chat'))
  await waitFor(() => expect(view.getByLabelText('agentTasks.request').props.value).toBe(''))
  await fireEvent.press(view.getByRole('button', { name: 'taskExperience.openStartedTask' }))
  expect(open).toHaveBeenCalledWith('run-1')
  await view.rerender(element('second-chat'))
  expect(view.getByLabelText('agentTasks.request').props.value).toBe('Second source draft')
  expect(fx.mocks.start).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('records a launch completed while covered without navigating away from the covering route', async () => {
  const fx = fixture(); const open = jest.fn(); let finish!: () => void
  fx.mocks.start.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(fx.run) }))
  const element = () => <AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={open} onManageAgents={() => {}} />
  const view = await render(element())
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Submitted task')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  mockFocused = false; await view.rerender(element())
  await act(async () => finish())
  expect(open).not.toHaveBeenCalled()
  mockFocused = true; await view.rerender(element())
  await waitFor(() => expect(view.getByLabelText('agentTasks.request').props.value).toBe(''))
  await fireEvent.press(view.getByRole('button', { name: 'taskExperience.openStartedTask' }))
  expect(open).toHaveBeenCalledWith('run-1')
  expect(fx.mocks.start).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it.each([
  { type: 'GO_BACK' },
  { type: 'POP', target: 'app-stack', payload: { count: 2 } },
  { type: 'REPLACE', target: 'app-stack', payload: { name: 'agent/index' } },
])('protects the exact launch draft on $type and rejects stale discard consent', async action => {
  const fx = fixture()
  const view = await render(<AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={() => {}} onManageAgents={() => {}} />)
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  const input = view.getByLabelText('agentTasks.request')
  await fireEvent.changeText(input, 'Unsubmitted scope')
  await act(async () => mockRemove({ data: { action } }))
  expect(mockDispatch).not.toHaveBeenCalled(); expect(input.props.value).toBe('Unsubmitted scope')
  let approve!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise(resolve => { approve = resolve }))
  await act(async () => mockRemove({ data: { action } }))
  await fireEvent.changeText(input, 'A newer scope')
  await act(async () => approve(true))
  expect(mockDispatch).not.toHaveBeenCalled(); expect(input.props.value).toBe('A newer scope')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => mockRemove({ data: { action } }))
  expect(mockDispatch).toHaveBeenCalledWith(action); expect(input.props.value).toBe('')
  expect(fx.mocks.start).not.toHaveBeenCalled()
  await view.unmount()
})

it.each([false, true])('retires launch discard consent after being covered (refocused before settlement: %s)', async refocused => {
  const fx = fixture(), action = { type: 'GO_BACK' }
  let approve!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise(resolve => { approve = resolve }))
  const element = () => <AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />
  const view = await render(element())
  try {
    await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
    await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep the task draft while another page is open')
    await act(async () => mockRemove({ data: { action } }))
    const signal = mockConfirm.mock.calls[0][0].signal as AbortSignal
    mockFocused = false
    await view.rerender(element())
    if (refocused) { mockFocused = true; await view.rerender(element()) }
    await act(async () => approve(true))
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Keep the task draft while another page is open')
    expect(signal.aborted).toBe(true)

    if (!refocused) { mockFocused = true; await view.rerender(element()) }
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => mockRemove({ data: { action } }))
    expect(mockDispatch.mock.calls).toEqual([[action]])
    expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', '')
    expect(fx.mocks.start).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('keeps a replacement discard confirmation pending when the covered confirmation settles', async () => {
  const fx = fixture(), action = { type: 'GO_BACK' }
  let approveOld!: (accepted: boolean) => void, approveNew!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise(resolve => { approveOld = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { approveNew = resolve }))
  const element = () => <AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />
  const view = await render(element())
  try {
    await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
    await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep the replacement confirmation')
    await act(async () => mockRemove({ data: { action } }))
    mockFocused = false; await view.rerender(element())
    mockFocused = true; await view.rerender(element())
    await act(async () => mockRemove({ data: { action } }))
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    await act(async () => approveOld(true))
    await act(async () => mockRemove({ data: { action } }))
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Keep the replacement confirmation')
    await act(async () => approveNew(true))
    expect(mockDispatch.mock.calls).toEqual([[action]])
    expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', '')
  } finally { await view.unmount() }
})

it('keeps browser discard approval current until the launch screen is covered', async () => {
  const fx = fixture(), allow = jest.fn()
  let isCurrent!: () => boolean
  const stage = jest.fn((validate: () => boolean) => { isCurrent = validate })
  mockConfirm.mockResolvedValue(true)
  const element = () => <AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />
  const view = await render(element())
  try {
    await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
    await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Keep the staged browser draft')
    await act(async () => mockBrowserLeave(allow, stage))
    expect(stage).toHaveBeenCalledTimes(1)
    expect(allow).toHaveBeenCalledTimes(1)
    expect(isCurrent()).toBe(true)
    expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Keep the staged browser draft')
    const signal = mockConfirm.mock.calls[0][0].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    mockFocused = false; await view.rerender(element())
    expect(signal.aborted).toBe(true)
    expect(isCurrent()).toBe(false)
    mockFocused = true; await view.rerender(element())
    expect(isCurrent()).toBe(false)
    await act(async () => mockBrowserLeave(allow, stage))
    expect(allow).toHaveBeenCalledTimes(2)
    expect(isCurrent()).toBe(true)
    expect(mockDispatch).not.toHaveBeenCalled()
  } finally { await view.unmount() }
  expect(isCurrent()).toBe(false)
  expect((mockConfirm.mock.calls[1][0].signal as AbortSignal).aborted).toBe(true)
})

it.each([false, true])('expires a background launch approval on refocus (settled first: %s)', async settled => {
  const fx = fixture(), allow = jest.fn()
  let approve!: (accepted: boolean) => void, leaving!: Promise<void>, isCurrent!: () => boolean
  const stage = jest.fn((validate: () => boolean) => { isCurrent = validate })
  mockConfirm.mockImplementationOnce(() => new Promise(resolve => { approve = resolve }))
  mockFocused = false
  const element = () => <AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={jest.fn()} onManageAgents={jest.fn()} />
  const view = await render(element())
  try {
    await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
    await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Retain this background launch draft')
    await act(() => { leaving = mockBrowserLeave(allow, stage) })
    const signal = mockConfirm.mock.calls[0][0].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    if (settled) {
      await act(async () => { approve(true); await leaving })
      expect(isCurrent()).toBe(true)
      expect(signal.aborted).toBe(false)
    }
    mockFocused = true; await view.rerender(element())
    if (!settled) await act(async () => { approve(true); await leaving })
    expect(signal.aborted).toBe(true)
    expect(allow).toHaveBeenCalledTimes(settled ? 1 : 0)
    expect(stage).toHaveBeenCalledTimes(settled ? 1 : 0)
    if (settled) expect(isCurrent()).toBe(false)
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => mockBrowserLeave(allow, stage))
    expect(allow).toHaveBeenCalledTimes(settled ? 2 : 1)
    expect(isCurrent()).toBe(true)
    expect(view.getByLabelText('agentTasks.request')).toHaveProp('value', 'Retain this background launch draft')
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(fx.mocks.start).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['success', 'failure'])('explains a pending launch on leave and retires the notice on %s', async outcome => {
  const fx = fixture(), open = jest.fn(); let finish!: () => void
  fx.mocks.start.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => outcome === 'success' ? resolve(fx.run) : reject(new Error('Startup refused'))
  }))
  const element = (source: string) => <AgentTasksScreen runtime={fx.runtime} conversationId={source} onOpenRun={open} onManageAgents={() => {}} />
  const view = await render(element('first-chat'))
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'First launch')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  await view.rerender(element('second-chat'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Another source draft')
  await act(async () => mockRemove({ data: { action: { type: 'GO_BACK' } } }))
  expect(mockNotice).toHaveBeenCalledWith(expect.objectContaining({ title: 'taskExperience.launchPendingTitle', message: 'taskExperience.launchPendingMessage' }))
  const signal = mockNotice.mock.calls[0][0].signal as AbortSignal
  expect(signal.aborted).toBe(false)
  expect(mockDispatch).not.toHaveBeenCalled(); expect(mockConfirm).not.toHaveBeenCalled()
  await act(async () => finish())
  expect(signal.aborted).toBe(true)
  expect(view.getByLabelText('agentTasks.request').props.value).toBe('Another source draft')
  expect(mockDispatch).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled()
  await act(async () => mockRemove({ data: { action: { type: 'GO_BACK' } } }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await view.rerender(element('first-chat'))
  expect(view.getByLabelText('agentTasks.request').props.value).toBe(outcome === 'success' ? '' : 'First launch')
  expect(fx.mocks.start).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('retires the startup explanation when covered without cancelling the pending task', async () => {
  const fx = fixture(), open = jest.fn(); let finish!: () => void
  fx.mocks.start.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(fx.run) }))
  const element = () => <AgentTasksScreen runtime={fx.runtime} conversationId="chat" onOpenRun={open} onManageAgents={() => {}} />
  const view = await render(element())
  await waitFor(() => expect(view.getByLabelText('agentTasks.request')).toBeTruthy())
  await fireEvent.changeText(view.getByLabelText('agentTasks.request'), 'Still starting')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.start' }))
  await act(async () => mockRemove({ data: { action: { type: 'GO_BACK' } } }))
  const signal = mockNotice.mock.calls[0][0].signal as AbortSignal
  expect(signal.aborted).toBe(false)
  mockFocused = false; await view.rerender(element())
  expect(signal.aborted).toBe(true)
  expect(fx.mocks.cancel).not.toHaveBeenCalled()
  await act(async () => finish())
  expect(open).not.toHaveBeenCalled()
  mockFocused = true; await view.rerender(element())
  await fireEvent.press(view.getByRole('button', { name: 'taskExperience.openStartedTask' }))
  expect(open).toHaveBeenCalledWith('run-1')
  await view.unmount()
})

it('notification landing reads only; explicit resume calls the facade once', async () => {
  const fx = fixture()
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText('agentTasks.reason.process_restart')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-run-sources-toggle'))
  expect(view.getByText('[source-1] Official source\nhttps://example.com/')).toBeTruthy()
  expect(fx.mocks.resume).not.toHaveBeenCalled(); expect(fx.mocks.approve).not.toHaveBeenCalled(); expect(fx.mocks.setBackground).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.resume' }))
  expect(fx.mocks.resume.mock.calls).toEqual([['run-1', fx.run.journalSequence]])
  await view.unmount()
})

it.each(['resume', 'approve', 'cancel'] as const)('reads back a committed %s after losing its receipt without repeating the command', async action => {
  const fx = fixture(action === 'approve' ? { status: 'awaiting-confirmation', pendingModelOperation: workspaceEditProposal('review') } : {})
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}}
    loadWorkspaceEditReview={async () => 'Synthetic preview'} />)
  try {
    const button = await view.findByRole('button', { name: `agentTasks.${action}` })
    expect(button).toBeEnabled()
    const status = action === 'cancel' ? 'cancelled' : 'running'
    fx.mocks.get.mockResolvedValueOnce({ ...fx.run, status, journalSequence: 3, lifecycleCheckpoint: undefined, pendingModelOperation: undefined })
    if (action === 'cancel') fx.mocks.cancel.mockImplementationOnce(async () => {
      fx.check(fx.run.id)
      return { ok: false, error: { code: 'persistence_failed', message: 'Receipt lost' } } as never
    })
    else fx.mocks[action].mockImplementationOnce(async () => { fx.check(fx.run.id); throw new Error('Receipt lost') })
    await fireEvent.press(button)
    expect(view.getByText('Receipt lost')).toBeOnTheScreen()
    expect(fx.mocks.get.mock.calls).toEqual([['run-1'], ['run-1']])
    expect(view.getByText(`agentTasks.status.${status}`)).toBeOnTheScreen()
    expect(view.queryByRole('button', { name: `agentTasks.${action}` })).toBeNull()
    expect(fx.mocks[action]).toHaveBeenCalledTimes(1)
    expect(fx.mocks.start).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('blocks stale confirmation actions during a refocus read and a failed command recheck, but keeps stop available', async () => {
  const fx = fixture({ status: 'awaiting-confirmation', pendingModelOperation: workspaceEditProposal('review') })
  const element = () => <AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element())
  const decline = () => view.getByRole('button', { name: 'agentTasks.decline' })
  try {
    expect(decline()).toBeEnabled()
    mockFocused = false; await view.rerender(element())
    let read!: (value: AssistantRun) => void
    fx.mocks.get.mockImplementationOnce(() => new Promise(resolve => { read = resolve }))
    mockFocused = true; await view.rerender(element())
    expect(decline()).toBeDisabled()
    await act(async () => read(fx.run))
    fx.mocks.approve.mockRejectedValueOnce(new Error('Receipt unavailable'))
    fx.mocks.get.mockRejectedValueOnce(new Error('Read unavailable'))
    await fireEvent.press(decline())
    expect(view.getByText('Receipt unavailable')).toBeOnTheScreen()
    expect(decline()).toBeDisabled()
    expect(view.getByRole('button', { name: 'agentTasks.cancel' })).toBeEnabled()
    await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refresh' }))
    expect(decline()).toBeEnabled()
    expect(fx.mocks.approve).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('never lets a late command recheck replace a newer run projection or re-enable resume', async () => {
  const fx = fixture()
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  try {
    let read!: (value: AssistantRun) => void
    fx.mocks.get.mockImplementationOnce(() => new Promise(resolve => { read = resolve }))
    fx.mocks.resume.mockRejectedValueOnce(new Error('Resume receipt lost'))
    await fireEvent.press(view.getByRole('button', { name: 'agentTasks.resume' }))
    await act(async () => fx.emit(fx.run))
    expect(view.getByRole('button', { name: 'agentTasks.resume' })).toBeDisabled()
    expect(view.getByRole('button', { name: 'agentTasks.cancel' })).toBeEnabled()
    await act(async () => fx.emit({ ...fx.run, journalSequence: 5, status: 'succeeded' }))
    await act(async () => read(fx.run))
    expect(view.getByText('agentTasks.status.succeeded')).toBeOnTheScreen()
    expect(view.getByText('Resume receipt lost')).toBeOnTheScreen()
    expect(view.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()
    expect(fx.mocks.resume).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('does not apply a late command recheck to a different task', async () => {
  const fx = fixture()
  const element = (runId: string) => <AgentRunScreen runtime={fx.runtime} runId={runId} onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element('run-1'))
  try {
    let read!: (value: AssistantRun) => void
    fx.mocks.get.mockImplementationOnce(() => new Promise(resolve => { read = resolve }))
      .mockResolvedValueOnce({ ...fx.run, id: asAssistantRunId('run-2'), journalSequence: 1 })
    fx.mocks.resume.mockRejectedValueOnce(new Error('Previous command failed'))
    await fireEvent.press(view.getByRole('button', { name: 'agentTasks.resume' }))
    await view.rerender(element('run-2'))
    await act(async () => read({ ...fx.run, status: 'succeeded', journalSequence: 4 }))
    expect(view.queryByText('Previous command failed')).toBeNull()
    expect(view.getByRole('button', { name: 'agentTasks.resume' })).toBeEnabled()
    expect(fx.mocks.get.mock.calls).toEqual([['run-1'], ['run-1'], ['run-2']])
  } finally { await view.unmount() }
})

it('still accepts a newer durable result when an intermediate projection arrives during the recheck', async () => {
  const fx = fixture()
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  try {
    let read!: (value: AssistantRun) => void
    fx.mocks.get.mockImplementationOnce(() => new Promise(resolve => { read = resolve }))
    fx.mocks.cancel.mockRejectedValueOnce(new Error('Terminal receipt unavailable'))
    await fireEvent.press(view.getByRole('button', { name: 'agentTasks.cancel' }))
    await act(async () => fx.emit({ ...fx.run, cancellationRequestedAt: 0, journalSequence: 3 }, { type: 'run.cancellation-requested' }))
    await act(async () => read({ ...fx.run, status: 'cancelled', journalSequence: 4 }))
    expect(view.getByText('agentTasks.status.cancelled')).toBeOnTheScreen()
    expect(view.queryByRole('button', { name: 'agentTasks.cancel' })).toBeNull()
    expect(fx.mocks.cancel).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it.each(['paused', 'awaiting-confirmation'] as const)('keeps cancellation retry available without offering to continue a cancelling %s task', async status => {
  const fx = fixture({ status, ...(status === 'awaiting-confirmation' ? { pendingModelOperation: workspaceEditProposal('stopping') } : {}) })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  try {
    await view.findByRole('button', { name: status === 'paused' ? 'agentTasks.resume' : 'agentTasks.approve' })
    await act(async () => fx.emit({ ...fx.run, cancellationRequestedAt: 0, journalSequence: 3 }, { type: 'run.cancellation-requested' }))
    expect(view.getByText('agentTasks.cancelling')).toBeOnTheScreen()
    expect(view.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()
    expect(view.queryByRole('button', { name: 'agentTasks.approve' })).toBeNull()
    expect(view.queryByRole('button', { name: 'agentTasks.decline' })).toBeNull()
    const cancel = view.getByRole('button', { name: 'agentTasks.cancel' })
    expect(cancel).toBeEnabled()
    await fireEvent.press(cancel)
    expect(fx.mocks.cancel).toHaveBeenCalledWith('run-1')
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.approve).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('approves the exact rendered identity and refuses approval when parameters cannot be previewed', async () => {
  const pending: NonNullable<AssistantRun['pendingModelOperation']> = { schema: 'islemind.pending-model-operation.v1',
    runId: asAssistantRunId('run-1'), callId: 'call-1', idempotencyKey: 'effect-1', requestedAt: Date.now(), stepIndex: 0, maxSteps: 24,
    continuationMode: 'native', continuationOutputText: '', continuationRequest: { schema: CHAT_REQUEST_SCHEMA,
      conversationId: 'chat', providerId: 'provider', model: 'model', messages: [], generationParameterSources: {} },
    operationId: 'write', catalogRevision: 'catalog-1', argumentDigest: 'args-1',
    continuationToken: 'token-1', continuationDigest: 'digest-1', continuationState: { call: { operationId: 'write', arguments: { destination: 'draft', password: 'private-value' },
      providerMetadata: { thoughtSignature: 'private-signature' } } } }
  const fx = fixture({ status: 'awaiting-confirmation', pendingModelOperation: pending })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByRole('button', { name: 'agentTasks.approve' })).toBeTruthy())
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  expect(JSON.stringify(view.toJSON())).not.toMatch(/private-signature|private-value|token-1|digest-1/)
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.approve' }))
  expect(fx.mocks.approve).toHaveBeenCalledWith('run-1', true, { continuationToken: 'token-1', continuationDigest: 'digest-1' })
  await act(async () => fx.emit({ ...fx.run, journalSequence: 3, pendingModelOperation: { ...fx.run.pendingModelOperation!, continuationState: { call: { data: 'x'.repeat(20_000) } } } }))
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.approve' }))
  expect(fx.mocks.approve).toHaveBeenCalledTimes(1)
  expect(view.getByText('agentTasks.unavailablePreview')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.decline' }))
  expect(fx.mocks.approve).toHaveBeenLastCalledWith('run-1', false, { continuationToken: 'token-1', continuationDigest: 'digest-1' })
  await view.unmount()
})

it('streams output without per-token metadata reads and ignores an older snapshot', async () => {
  const fx = fixture({ status: 'running' })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(fx.mocks.activities).toHaveBeenCalled())
  expect(view.queryByText('agentTasks.noActivities')).toBeNull()
  expect(view.queryByTestId('agent-activities-toggle')).toBeNull()
  expect(view.queryByTestId('agent-effects-toggle')).toBeNull()
  const before = fx.mocks.budget.mock.calls.length
  const reads = fx.mocks.activities.mock.calls.length
  await act(async () => fx.emit({ ...fx.run, journalSequence: 10, checkpoint: { outputText: 'Live output', streamEventCount: 1 } },
    { type: 'stream.event', data: { eventType: 'text-delta' } }))
  expect(view.getByText('Live output')).toBeTruthy()
  expect(fx.mocks.budget).toHaveBeenCalledTimes(before)
  expect(fx.mocks.activities).toHaveBeenCalledTimes(reads)
  await act(async () => fx.emit({ ...fx.run, journalSequence: 5, checkpoint: { outputText: 'Stale output', streamEventCount: 1 } },
    { type: 'stream.event', data: { eventType: 'text-delta' } }))
  expect(view.queryByText('Stale output')).toBeNull()
  await view.unmount()
})

it('keeps a supplementary character intact when paging through task output', async () => {
  const firstPage = 'a'.repeat(5_999)
  const secondPage = '\u{1F30A}End'
  const fx = fixture({ checkpoint: { outputText: firstPage + secondPage, streamEventCount: 1 } })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  try {
    const output = within(await view.findByTestId('agent-run-output'))
    const previousPage = () => output.queryByRole('button', { name: 'agentTasks.previousPage' })
    const nextPage = () => output.queryByRole('button', { name: 'agentTasks.nextPage' })
    expect(output.queryByText(firstPage)).not.toBeNull()
    expect(previousPage()).toBeNull()

    await fireEvent.press(output.getByRole('button', { name: 'agentTasks.nextPage' }))
    expect(output.getByText(secondPage)).toBeTruthy()
    expect(nextPage()).toBeNull()

    await fireEvent.press(output.getByRole('button', { name: 'agentTasks.previousPage' }))
    expect(output.queryByText(firstPage)).not.toBeNull()
    expect(previousPage()).toBeNull()
  } finally {
    await view.unmount()
  }
})

it('keeps loading the task after usage fails and lets a confirmed task continue while usage is unavailable', async () => {
  const fx = fixture()
  let finishRunRead!: (run: AssistantRun) => void
  fx.mocks.get.mockImplementationOnce(() => new Promise(resolve => { finishRunRead = resolve }))
  fx.mocks.budget.mockRejectedValueOnce(new Error('Usage read unavailable'))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  expect(view.getByText('agentTasks.loading')).toBeTruthy()
  expect(view.queryByText('agentTasks.missing')).toBeNull()
  expect(view.queryByText('agentTasks.failed')).toBeNull()
  expect(view.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()

  await act(async () => finishRunRead(fx.run))
  expect(view.getByRole('alert')).toHaveTextContent('agentTasks.detailsLoadFailed')
  expect(view.getByRole('button', { name: 'agentTasks.resume' })).toBeEnabled()
  await fireEvent.press(view.getByTestId('agent-run-sources-toggle'))
  expect(view.getByText(/Official source/)).toBeTruthy()
  expect(view.getByRole('button', { name: 'agentTasks.refresh' })).toBeEnabled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()

  await act(async () => fx.emit({ ...fx.run, journalSequence: 3 }))
  expect(fx.mocks.budget).toHaveBeenCalledTimes(2)
  expect(view.queryByText('agentTasks.detailsLoadFailed')).toBeNull()
  expect(fx.mocks.get).toHaveBeenCalledTimes(1)
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  await view.unmount()
})

it('keeps Resume disabled when the current task record cannot be read until a live snapshot confirms it', async () => {
  const fx = fixture()
  const element = () => <AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element())
  const resume = () => view.getByRole('button', { name: 'agentTasks.resume' })
  expect(resume()).toBeEnabled()

  mockFocused = false
  await view.rerender(element())
  fx.mocks.get.mockRejectedValueOnce(new Error('Run read unavailable'))
  mockFocused = true
  await view.rerender(element())
  expect(view.getByRole('alert')).toHaveTextContent('agentTasks.failed')
  expect(resume()).toBeDisabled()
  await fireEvent.press(resume())
  expect(fx.mocks.resume).not.toHaveBeenCalled()

  await act(async () => fx.emit({ ...fx.run, journalSequence: 3 }))
  expect(view.queryByText('agentTasks.failed')).toBeNull()
  expect(resume()).toBeEnabled()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  await view.unmount()
})

it('retains an instruction draft without sending it while the task record is unavailable', async () => {
  const fx = fixture()
  const element = () => <AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element())
  await fireEvent.press(await view.findByTestId('agent-run-adjust-toggle'))
  const send = () => view.getByRole('button', { name: 'agentTasks.sendSteering' })
  await fireEvent.changeText(view.getByLabelText('agentTasks.steer'), 'Keep this draft')
  expect(send()).toBeEnabled()

  mockFocused = false
  await view.rerender(element())
  fx.mocks.get.mockRejectedValueOnce(new Error('Run read unavailable'))
  mockFocused = true
  await view.rerender(element())
  await view.findByText('agentTasks.failed')
  expect(send()).toBeDisabled()
  await fireEvent.press(send())
  expect(fx.mocks.steer).not.toHaveBeenCalled()

  await act(async () => fx.emit({ ...fx.run, journalSequence: 3 }))
  expect(send()).toBeEnabled()
  expect(view.getByLabelText('agentTasks.steer').props.value).toBe('Keep this draft')
  await fireEvent.press(send())
  expect(fx.mocks.steer.mock.calls).toEqual([['run-1', 'Keep this draft']])
  await view.unmount()
})

it('shows a live operation and queued guidance without treating an in-flight effect as a recovery incident', async () => {
  const checkpoint: Partial<NonNullable<AssistantRun['lifecycleCheckpoint']>> = { phase: 'operation', effectCertainty: 'uncertain',
    steering: [{ id: 'guide-1', text: 'Keep it brief', createdAt: 1 }] }
  const fx = fixture({ status: 'running', lifecycleCheckpoint: checkpoint as AssistantRun['lifecycleCheckpoint'] })
  fx.mocks.canSteerLiveRun.mockReturnValue(false)
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText('taskExperience.progress.operation')).toBeTruthy())
  expect(view.getByText('taskExperience.waiting')).toBeTruthy()
  expect(view.queryByTestId('agent-run-recovery')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-run-adjust-toggle'))
  expect(view.queryByLabelText('agentTasks.steer')).toBeNull()
  await view.unmount()
})

it('distinguishes a calendar handoff from a confirmed file write without expanding technical evidence', async () => {
  const fx = fixture({ status: 'succeeded', lifecycleCheckpoint: undefined })
  fx.mocks.activities.mockResolvedValue({ entries: [{ sequence: 1, firstSequence: 1,
    trace: { id: 'calendar', type: 'tool', title: 'calendar-tool', status: 'done', metadata: { toolId: 'android:calendar.open_create_event' } } }] })
  fx.mocks.effects.list.mockResolvedValue({ entries: [{ ...localEffectEntry('notes.txt'), state: 'succeeded',
    receipt: { id: 'notes.txt', status: 'succeeded', effect: 'applied', bytesCopied: 128, targetUri: 'content://p/out' } }] })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  expect(await view.findByText('agentTasks.activityState.handoff')).toBeTruthy()
  expect(view.getByText('agentTasks.activityHint.calendar')).toBeTruthy()
  expect(view.queryByText('agentTasks.activityState.done')).toBeNull()
  expect(await view.findByText('notes.txt')).toBeTruthy()
  expect(view.getByText('agentTasks.fileEffect.applied')).toBeTruthy()
  expect(view.queryByText('content://p/out')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-effects-toggle'))
  expect(view.getByText('content://p/out')).toBeTruthy()
  await view.unmount()
})

it('keeps each receipt independent of overall success and updates only the matching activity', async () => {
  const fx = fixture({ status: 'running', lifecycleCheckpoint: undefined })
  const entries: OperationActivityPage['entries'] = ['done', 'error', 'cancelled', 'pending', 'skipped', 'running'].map((status, index) => ({
    sequence: index + 1, firstSequence: index + 1,
    trace: { id: `op-${index}`, type: 'tool', title: `tool-${index}`, status: status as 'done', content: `result-${index}` },
  }))
  fx.mocks.activities.mockResolvedValue({ entries })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByTestId('agent-activities-toggle')).toBeTruthy())
  expect(view.queryByText('tool-0')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-activities-toggle'))
  expect(view.getByText('tool-5')).toBeTruthy()
  fx.mocks.activities.mockResolvedValue({ entries: entries.map((entry, index) => index !== 5 ? entry
    : { ...entry, trace: { ...entry.trace, status: 'error', content: 'Device refused write' } }) })
  await act(async () => fx.emit({ ...fx.run, status: 'succeeded', journalSequence: 20 }, { type: 'model-operation.selected' }))
  await waitFor(() => expect(view.getByText('Device refused write')).toBeTruthy())
  expect(view.getAllByText('agentTasks.activityState.done')).toHaveLength(1)
  expect(view.getAllByText('agentTasks.activityState.error')).toHaveLength(2)
  expect(view.getByText('agentTasks.activityState.notExecuted')).toBeTruthy()
  expect(view.getByText('agentTasks.activityState.cancelled')).toBeTruthy()
  expect(view.getByText('agentTasks.activityState.skipped')).toBeTruthy()
  expect(view.queryByText('result-5')).toBeNull()
  await view.unmount()
})

it('pages bounded activities and reports read failure instead of an empty success state', async () => {
  const fx = fixture()
  fx.mocks.activities.mockResolvedValueOnce({ entries: [], before: 30 }).mockRejectedValueOnce(new Error('read failed'))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByTestId('agent-activities-toggle')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-activities-toggle'))
  await waitFor(() => expect(view.getByRole('button', { name: 'agentTasks.olderActivities' })).toBeTruthy())
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.olderActivities' }))
  await waitFor(() => expect(view.getByText('agentTasks.activityLoadFailed')).toBeTruthy())
  expect(fx.mocks.activities).toHaveBeenLastCalledWith('run-1', 30)
  expect(view.queryByText('agentTasks.noActivities')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.latestActivities' }))
  await waitFor(() => expect(view.queryByTestId('agent-activities-toggle')).toBeNull())
  await view.unmount()
})

function activityEntry(title: string): OperationActivityPage['entries'][number] {
  return { sequence: 31, firstSequence: 31, trace: { id: title, type: 'tool', title, status: 'done' } }
}

function localEffectEntry(targetName: string): TaskEffectPage['entries'][number] {
  return { taskId: asTaskId('task-1'), toolId: 'fixture-tool', startedAt: 1, state: 'uncertain',
    intent: { id: targetName, kind: 'file', action: 'copy', targetName } }
}

it.each([
  ['activities', 'succeeds'], ['activities', 'fails'], ['effects', 'succeeds'], ['effects', 'fails'],
] as const)('returns to the latest %s before an abandoned older read %s', async (panel, outcome) => {
  const fx = fixture()
  const cursor = panel === 'activities' ? 30 : { createdAt: 1, taskId: 'task-1', sequence: 3 }
  const initial = 'initial-receipt.txt', abandoned = 'abandoned-receipt.txt', newest = 'newest-receipt.txt'
  let finishOlder!: () => void
  function holdOlderPage<T>(page: T) {
    return new Promise<T>((resolve, reject) => {
      finishOlder = () => outcome === 'fails' ? reject(new Error('Older receipt page unavailable')) : resolve(page)
    })
  }
  if (typeof cursor === 'number') {
    fx.mocks.activities.mockResolvedValueOnce({ entries: [activityEntry(initial)], before: cursor })
      .mockImplementationOnce(() => holdOlderPage({ entries: [activityEntry(abandoned)] }))
      .mockResolvedValue({ entries: [activityEntry(newest)] })
  } else {
    fx.mocks.effects.list.mockResolvedValueOnce({ entries: [localEffectEntry(initial)], before: cursor })
      .mockImplementationOnce(() => holdOlderPage({ entries: [localEffectEntry(abandoned)] }))
      .mockResolvedValue({ entries: [localEffectEntry(newest)] })
  }
  const read = panel === 'activities' ? fx.mocks.activities : fx.mocks.effects.list
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await fireEvent.press(await view.findByTestId(`agent-${panel}-toggle`))
  expect(view.getByText(initial)).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.olderActivities' }))
  expect(read).toHaveBeenLastCalledWith('run-1', cursor)
  expect(view.getByText('agentTasks.loading')).toBeTruthy()
  const latest = view.getByRole('button', { name: 'agentTasks.latestActivities' })
  expect(latest).toBeEnabled()
  await fireEvent.press(latest)
  await view.findByText(newest)
  expect(read).toHaveBeenLastCalledWith('run-1', undefined)

  await act(async () => finishOlder())
  expect(view.getByText(newest)).toBeTruthy()
  expect(view.queryByText(abandoned)).toBeNull()
  expect(view.queryByText(panel === 'activities' ? 'agentTasks.activityLoadFailed' : 'agentTasks.effectLoadFailed')).toBeNull()
  await view.unmount()
})

it.each(['activities', 'effects'] as const)('retains the current %s while refocusing and retrying a failed read', async panel => {
  const fx = fixture()
  const initial = 'previously-read.txt', updated = 'confirmed-on-retry.txt'
  const failed = panel === 'activities' ? 'agentTasks.activityLoadFailed' : 'agentTasks.effectLoadFailed'
  let failRefresh!: (error: Error) => void
  const pendingRefresh = () => new Promise<never>((_resolve, reject) => { failRefresh = reject })
  if (panel === 'activities') {
    fx.mocks.activities.mockResolvedValueOnce({ entries: [activityEntry(initial)] })
      .mockImplementationOnce(pendingRefresh).mockResolvedValue({ entries: [activityEntry(updated)] })
  } else {
    fx.mocks.effects.list.mockResolvedValueOnce({ entries: [localEffectEntry(initial)] })
      .mockImplementationOnce(pendingRefresh).mockResolvedValue({ entries: [localEffectEntry(updated)] })
  }
  const read = panel === 'activities' ? fx.mocks.activities : fx.mocks.effects.list
  const element = () => <AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element())
  const toggleId = `agent-${panel}-toggle`
  const toggle = await view.findByTestId(toggleId)
  await fireEvent.press(toggle)
  expect(view.getByText(initial)).toBeTruthy()

  mockFocused = false; await view.rerender(element())
  mockFocused = true; await view.rerender(element())
  expect(read).toHaveBeenCalledTimes(2)
  expect(view.getByTestId(toggleId)).toBe(toggle)
  expect(view.getByText(initial)).toBeTruthy()
  expect(view.getByText('agentTasks.loading')).toBeTruthy()
  await act(async () => failRefresh(new Error('Receipt refresh unavailable')))
  expect(view.getByText(initial)).toBeTruthy()
  expect(view.getByText(failed)).toHaveProp('accessibilityRole', 'alert')

  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.refreshActivities' }))
  await view.findByText(updated)
  expect(read).toHaveBeenCalledTimes(3)
  expect(view.getByTestId(toggleId)).toBe(toggle)
  expect(view.queryByText(initial)).toBeNull()
  expect(view.queryByText(failed)).toBeNull()
  await view.unmount()
})

it.each((['succeeded', 'failed', 'cancelled'] as const).flatMap(status =>
  ['  \n', '  <islemind_delegate>hidden task</islemind_delegate>\n'].map(outputText => ({ status, outputText }))))(
  'hides the output and save action when the $status result has no visible text ($#)', async ({ status, outputText }) => {
    const fx = fixture({ status, result: { outputText, streamEventCount: 1 } })
    const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
    await view.findByTestId('agent-run-status')
    expect(view.queryByTestId('agent-run-output')).toBeNull()
    expect(view.queryByTestId('agent-run-save-toggle')).toBeNull()
    expect(view.queryByTestId('agent-run-copy-output')).toBeNull()
    await view.unmount()
  },
)

it.each(['running', 'paused', 'failed', 'cancelled', 'succeeded'] as const)(
  'copies the entire visible %s output across pages without restarting or saving the task', async status => {
    const outputText = 'First page 🌴\n'.padEnd(6_000, '.') + 'Second page\n'.padEnd(6_000, '.') + 'Final paragraph [1]'
    const stored = '<islemind_delegate>internal task envelope</islemind_delegate>' + outputText
    const fx = fixture({ status, ...(status === 'succeeded'
      ? { result: { outputText: stored, streamEventCount: 1 } }
      : { checkpoint: { outputText: stored, streamEventCount: 1 } }) })
    const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
    await view.findByTestId('agent-run-output')
    expect(writeClipboardText).not.toHaveBeenCalled()
    if (status === 'failed' || status === 'cancelled') {
      expect(view.getByText('agentTasks.partialOutputSaveHint')).toBeTruthy()
      expect(view.getByTestId('agent-run-save-toggle')).toBeTruthy()
    } else if (status === 'succeeded') expect(view.queryByText('agentTasks.partialOutputHint')).toBeNull()
    else {
      expect(view.getByText('agentTasks.partialOutputHint')).toBeTruthy()
      expect(view.queryByTestId('agent-run-save-toggle')).toBeNull()
    }
    await fireEvent.press(view.getByRole('button', { name: 'agentTasks.nextPage' }))
    await fireEvent.press(view.getByRole('button', { name: 'agentTasks.copyOutput' }))
    await view.findByRole('button', { name: 'common.copied' })
    expect(jest.mocked(writeClipboardText).mock.calls).toEqual([[outputText]])
    expect(fx.mocks.start).not.toHaveBeenCalled()
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    expect(fx.mocks.saveDocument).not.toHaveBeenCalled()
    await view.unmount()
  },
)

it.each(['false', 'rejected'] as const)('keeps task output available after a %s clipboard write and allows retry', async failure => {
  const fx = fixture({ status: 'cancelled', checkpoint: { outputText: 'Recoverable partial output', streamEventCount: 1 } })
  if (failure === 'false') jest.mocked(writeClipboardText).mockResolvedValueOnce(false)
  else jest.mocked(writeClipboardText).mockRejectedValueOnce(new Error('Synthetic clipboard unavailable'))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await view.findByText('Recoverable partial output')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.copyOutput' }))
  expect(await view.findByText('chat.clipboardUnavailable')).toHaveProp('accessibilityRole', 'alert')
  expect(view.getByText('Recoverable partial output')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.copyOutput' }))
  await view.findByRole('button', { name: 'common.copied' })
  expect(view.queryByText('chat.clipboardUnavailable')).toBeNull()
  expect(writeClipboardText).toHaveBeenCalledTimes(2)
  await view.unmount()
})

it('coalesces repeated Copy presses without blocking task cancellation', async () => {
  const fx = fixture({ status: 'running', checkpoint: { outputText: 'Current progress', streamEventCount: 1 } })
  let finish!: (copied: boolean) => void
  jest.mocked(writeClipboardText).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await view.findByTestId('agent-run-copy-output')
  const press = view.getByRole('button', { name: 'agentTasks.copyOutput' }).props.onClick
  await act(() => { press({ nativeEvent: {} }); press({ nativeEvent: {} }) })
  expect(writeClipboardText).toHaveBeenCalledTimes(1)
  expect(view.getByRole('button', { name: 'agentTasks.copyOutput' })).toBeDisabled()
  expect(view.getByRole('button', { name: 'agentTasks.cancel' })).toBeEnabled()
  await act(async () => finish(true))
  await view.findByRole('button', { name: 'common.copied' })
  await view.unmount()
})

it('copies the latest visible snapshot but ignores presses while the task is covered', async () => {
  const fx = fixture({ status: 'running', checkpoint: { outputText: 'Earlier snapshot', streamEventCount: 1 } })
  const element = () => <AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element())
  await view.findByTestId('agent-run-copy-output')
  const copyPress = () => view.getByRole('button', { name: /^(agentTasks.copyOutput|common.copied)$/ }).props.onClick
  const oldCopy = copyPress()
  await act(() => fx.emit({ ...fx.run, journalSequence: 3,
    checkpoint: { outputText: 'Current snapshot', streamEventCount: 2 } }, { type: 'stream.event', data: { eventType: 'text_delta' } }))
  await act(() => oldCopy({ nativeEvent: {} }))
  // Native press handlers can outlive a text render; this action copies the current displayed output.
  expect(jest.mocked(writeClipboardText).mock.calls).toEqual([['Current snapshot']])
  const currentCopy = copyPress()
  mockFocused = false
  await view.rerender(element())
  await act(() => currentCopy({ nativeEvent: {} }))
  expect(writeClipboardText).toHaveBeenCalledTimes(1)
  mockFocused = true
  await view.rerender(element())
  await view.findByText('Current snapshot')
  await act(() => copyPress()({ nativeEvent: {} }))
  expect(jest.mocked(writeClipboardText).mock.calls).toEqual([['Current snapshot'], ['Current snapshot']])
  await view.unmount()
})

it('keeps the clicked output snapshot while the task streams and does not mark later text as copied', async () => {
  const fx = fixture({ status: 'running', checkpoint: { outputText: 'Earlier snapshot', streamEventCount: 1 } })
  let finish!: (copied: boolean) => void
  jest.mocked(writeClipboardText).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await view.findByTestId('agent-run-copy-output')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.copyOutput' }))
  await act(() => fx.emit({ ...fx.run, journalSequence: 3,
    checkpoint: { outputText: 'Current snapshot', streamEventCount: 2 } }, { type: 'stream.event', data: { eventType: 'text_delta' } }))
  await act(async () => finish(true))
  expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
  expect(jest.mocked(writeClipboardText).mock.calls).toEqual([['Earlier snapshot']])
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.copyOutput' }))
  expect(jest.mocked(writeClipboardText).mock.calls).toEqual([['Earlier snapshot'], ['Current snapshot']])
  await view.unmount()
})

it('does not show a late copy receipt for another task', async () => {
  const fx = fixture({ status: 'cancelled', checkpoint: { outputText: 'First task output', streamEventCount: 1 } })
  let finish!: (copied: boolean) => void
  jest.mocked(writeClipboardText).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const element = (runId: string) => <AgentRunScreen runtime={fx.runtime} runId={runId} onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element('run-1'))
  await view.findByTestId('agent-run-copy-output')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.copyOutput' }))
  fx.mocks.get.mockResolvedValueOnce({ ...fx.run, id: asAssistantRunId('run-2'),
    checkpoint: { outputText: 'Second task output', streamEventCount: 1 } })
  await view.rerender(element('run-2'))
  await view.findByText('Second task output')
  await act(async () => finish(true))
  expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
  expect(view.getByRole('button', { name: 'agentTasks.copyOutput' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.copyOutput' }))
  expect(jest.mocked(writeClipboardText).mock.calls).toEqual([['First task output'], ['Second task output']])
  await view.unmount()
})

it('shows a checkpoint without offering to save it as a completed result', async () => {
  const fx = fixture({ status: 'succeeded', checkpoint: { outputText: 'Last checkpoint', streamEventCount: 1 } })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await view.findByText('Last checkpoint')
  expect(view.queryByTestId('agent-run-save-toggle')).toBeNull()
  await view.unmount()
})

it.each(['failed', 'cancelled'] as const)('explicitly saves and opens the partial %s output without resuming the task', async status => {
  const fx = fixture({ status, checkpoint: { outputText: 'Partial output to retain [1]', streamEventCount: 3 } })
  const open = jest.fn()
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} onOpenDocument={open} />)
  try {
    await view.findByTestId('agent-run-output')
    expect(view.getByText('agentTasks.partialOutputSaveHint')).toBeTruthy()
    expect(view.getByRole('button', { name: 'agentTasks.savePartialDocument' })).toBeTruthy()
    expect(fx.mocks.saveDocument).not.toHaveBeenCalled()
    await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
    await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), 'Retained partial draft')
    await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
    expect(fx.mocks.saveDocument.mock.calls).toEqual([['run-1', 'Retained partial draft']])
    expect(open).not.toHaveBeenCalled()
    expect(view.getByRole('button', { name: 'common.save' })).toBeDisabled()
    await fireEvent.press(view.getByTestId('agent-run-open-document'))
    expect(open).toHaveBeenCalledWith('saved-document')
    expect(within(view.getByTestId('agent-run-status')).getByText(`agentTasks.status.${status}`)).toBeTruthy()
    for (const command of [fx.mocks.start, fx.mocks.resume, fx.mocks.approve, fx.mocks.pause, fx.mocks.cancel]) {
      expect(command).not.toHaveBeenCalled()
    }
  } finally {
    await view.unmount()
  }
})

it('legacy and uncertain runs never offer resume; completed output saves only after explicit action', async () => {
  const fx = fixture({ engineVersion: undefined, status: 'succeeded', result: { outputText: 'A sourced draft [1]', streamEventCount: 1 } })
  const openDocument = jest.fn()
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} onOpenDocument={openDocument} />)
  expect(view.queryByTestId('agent-run-open-document')).toBeNull()
  await waitFor(() => expect(view.getByText('agentTasks.legacy')).toBeTruthy())
  expect(view.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()
  expect(fx.mocks.saveDocument).not.toHaveBeenCalled()
  expect(view.queryByLabelText('agentTasks.documentTitle')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), 'Reviewed result')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(fx.mocks.saveDocument).toHaveBeenCalledWith('run-1', 'Reviewed result')
  await fireEvent.press(await view.findByTestId('agent-run-open-document'))
  expect(openDocument).toHaveBeenCalledWith('saved-document')
  await view.unmount()
  const uncertain = fixture({ lifecycleCheckpoint: { recovery: 'reconciliation-required', effectCertainty: 'uncertain' } as AssistantRun['lifecycleCheckpoint'] })
  const other = await render(<AgentRunScreen runtime={uncertain.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(other.getByText('agentTasks.uncertain')).toBeTruthy())
  expect(other.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()
  await other.unmount()
})

it('an expired confirmation offers only non-executing actions and surfaces the facade refusal', async () => {
  const pending = { schema: 'islemind.pending-model-operation.v1', runId: asAssistantRunId('run-1'), callId: 'call-1', idempotencyKey: 'effect-1',
    requestedAt: Date.now() - 16 * 60_000, stepIndex: 0, maxSteps: 24, continuationMode: 'native', continuationOutputText: '',
    continuationRequest: { schema: CHAT_REQUEST_SCHEMA, conversationId: 'chat', providerId: 'provider', model: 'model', messages: [], generationParameterSources: {} },
    operationId: 'write', catalogRevision: 'catalog-1', argumentDigest: 'args-1', continuationToken: 'token-1', continuationDigest: 'digest-1',
    continuationState: { call: { operationId: 'write', arguments: { destination: 'draft' } } } } as NonNullable<AssistantRun['pendingModelOperation']>
  const fx = fixture({ status: 'awaiting-confirmation', pendingModelOperation: pending })
  fx.mocks.approve.mockRejectedValueOnce(new Error('The pending model-operation confirmation is invalid.'))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText('agentTasks.confirmationExpired')).toBeTruthy())
  expect(view.getByText('agentTasks.confirmationExpiredHint')).toBeTruthy()
  expect(view.queryByRole('button', { name: 'agentTasks.approve' })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.returnExpired' }))
  // The Harness, not the view, turns this into a not-executed receipt.
  expect(fx.mocks.approve).toHaveBeenCalledWith('run-1', true, { continuationToken: 'token-1', continuationDigest: 'digest-1' })
  await waitFor(() => expect(view.getByText('agentTasks.commandRefused')).toBeTruthy())
  expect(view.getByText('The pending model-operation confirmation is invalid.')).toBeTruthy()
  await view.unmount()
})

it('moves back one visible output page after a review shortens the current draft', async () => {
  const outputText = ['first-page', 'second-page', 'third-page', 'fourth-page'].map(label => label.padEnd(6_000, '.')).join('')
  const fx = fixture({ status: 'running', taskKind: 'research', checkpoint: { outputText, streamEventCount: 4 } })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await view.findByTestId('agent-run-output')
  for (let index = 0; index < 3; index++) await fireEvent.press(view.getByRole('button', { name: 'agentTasks.nextPage' }))
  expect(within(view.getByTestId('agent-run-output')).queryByText(/^fourth-page/)).toBeTruthy()

  await act(() => fx.emit({ ...fx.run, journalSequence: 3,
    checkpoint: { outputText: outputText.slice(0, 12_000), streamEventCount: 4 } }, { type: 'run.checkpointed', data: { rework: true } }))
  expect(within(view.getByTestId('agent-run-output')).queryByText(/^second-page/)).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.previousPage' }))
  expect(within(view.getByTestId('agent-run-output')).queryByText(/^first-page/)).toBeTruthy()
  expect(view.queryByRole('button', { name: 'agentTasks.previousPage' })).toBeNull()
  await view.unmount()
})

it.each([0, 6_000])('retains the first output page when a reworked draft grows again after shrinking to %i characters', async retained => {
  const outputText = ['first-page', 'second-page', 'third-page', 'fourth-page'].map(label => label.padEnd(6_000, '.')).join('')
  const fx = fixture({ status: 'running', taskKind: 'research', checkpoint: { outputText, streamEventCount: 4 } })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await view.findByTestId('agent-run-output')
  for (let index = 0; index < 3; index++) await fireEvent.press(view.getByRole('button', { name: 'agentTasks.nextPage' }))
  await act(() => fx.emit({ ...fx.run, journalSequence: 3,
    checkpoint: { outputText: outputText.slice(0, retained), streamEventCount: 4 } }, { type: 'run.checkpointed', data: { rework: true } }))
  expect(view.queryByRole('button', { name: 'agentTasks.previousPage' })).toBeNull()
  if (retained === 0) expect(view.queryByTestId('agent-run-output')).toBeNull()
  else expect(within(view.getByTestId('agent-run-output')).queryByText(/^first-page/)).toBeTruthy()

  await act(() => fx.emit({ ...fx.run, journalSequence: 4,
    checkpoint: { outputText: outputText.slice(0, 18_000), streamEventCount: 5 } }, { type: 'stream.event', data: { eventType: 'text_delta' } }))
  expect(within(view.getByTestId('agent-run-output')).queryByText(/^first-page/)).toBeTruthy()
  expect(view.queryByRole('button', { name: 'agentTasks.previousPage' })).toBeNull()
  await view.unmount()
})

it('keeps the selected output page while the current draft grows', async () => {
  const outputText = ['first-page', 'second-page', 'third-page', 'fourth-page'].map(label => label.padEnd(6_000, '.')).join('')
  const fx = fixture({ status: 'running', checkpoint: { outputText: outputText.slice(0, 12_000), streamEventCount: 2 } })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await view.findByTestId('agent-run-output')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.nextPage' }))
  await act(() => fx.emit({ ...fx.run, journalSequence: 3,
    checkpoint: { outputText, streamEventCount: 4 } }, { type: 'stream.event', data: { eventType: 'text_delta' } }))
  expect(within(view.getByTestId('agent-run-output')).queryByText(/^second-page/)).toBeTruthy()
  expect(view.getByRole('button', { name: 'agentTasks.nextPage' })).toBeTruthy()
  await view.unmount()
})

it('keeps a failed result save with its original title and replaces the output feedback after retry', async () => {
  const fx = fixture({ status: 'succeeded', result: { outputText: 'Reviewed task output', streamEventCount: 1 } })
  fx.mocks.saveDocument.mockRejectedValueOnce(new Error('Synthetic storage unavailable'))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByTestId('agent-run-save-toggle')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
  const input = view.getByLabelText('agentTasks.documentTitle')
  await fireEvent.changeText(input, 'Reviewed title')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(within(view.getByTestId('agent-run-output')).getByText('agentTasks.failed')).toBeTruthy())
  expect(view.getByLabelText('agentTasks.documentTitle')).toBe(input)
  expect(input.props.value).toBe('Reviewed title')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(within(view.getByTestId('agent-run-output')).getByText('agentTasks.saved')).toBeTruthy())
  expect(view.queryByText('agentTasks.failed')).toBeNull()
  expect(view.queryByText('Synthetic storage unavailable')).toBeNull()
  expect(fx.mocks.saveDocument.mock.calls).toEqual([['run-1', 'Reviewed title'], ['run-1', 'Reviewed title']])
  await view.unmount()
})

it('opens the acknowledged saved document and prevents the same title from being saved twice on the page', async () => {
  const fx = fixture({ status: 'succeeded', result: { outputText: 'Reviewed task output', streamEventCount: 1 } })
  const open = jest.fn()
  fx.mocks.saveDocument.mockResolvedValueOnce({ id: 'saved/document?draft' }).mockResolvedValueOnce({ id: 'second-document' })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} onOpenDocument={open} />)
  await view.findByTestId('agent-run-save-toggle')
  expect(view.queryByRole('button', { name: 'agentTasks.openDocument' })).toBeNull()
  await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), 'Reviewed title')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  const saved = await view.findByRole('button', { name: 'agentTasks.openDocument' })
  expect(open).not.toHaveBeenCalled()
  expect(view.getByRole('button', { name: 'common.save' })).toBeDisabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(fx.mocks.saveDocument).toHaveBeenCalledTimes(1)
  await fireEvent.press(saved)
  expect(open.mock.calls).toEqual([['saved/document?draft']])
  await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
  expect(view.queryByRole('button', { name: 'common.save' })).toBeNull()
  expect(view.getByRole('button', { name: 'agentTasks.openDocument' })).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), '  Reviewed title  ')
  expect(view.getByRole('button', { name: 'common.save' })).toBeDisabled()
  await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), 'A deliberate new copy')
  expect(view.queryByRole('button', { name: 'agentTasks.openDocument' })).toBeNull()
  expect(view.getByRole('button', { name: 'common.save' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await fireEvent.press(await view.findByRole('button', { name: 'agentTasks.openDocument' }))
  expect(fx.mocks.saveDocument).toHaveBeenCalledTimes(2)
  expect(open.mock.calls).toEqual([['saved/document?draft'], ['second-document']])
  await view.unmount()
})

it('does not offer an unsaved document after failure and opens the successful retry receipt', async () => {
  const fx = fixture({ status: 'succeeded', result: { outputText: 'Reviewed task output', streamEventCount: 1 } })
  fx.mocks.saveDocument.mockRejectedValueOnce(new Error('Synthetic storage unavailable'))
  const open = jest.fn()
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} onOpenDocument={open} />)
  await view.findByTestId('agent-run-save-toggle')
  await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), 'Keep this title')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await view.findByText('Synthetic storage unavailable')
  expect(view.queryByRole('button', { name: 'agentTasks.openDocument' })).toBeNull()
  expect(view.getByRole('button', { name: 'common.save' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await fireEvent.press(await view.findByRole('button', { name: 'agentTasks.openDocument' }))
  expect(open).toHaveBeenCalledWith('saved-document')
  expect(fx.mocks.saveDocument.mock.calls).toEqual([['run-1', 'Keep this title'], ['run-1', 'Keep this title']])
  await view.unmount()
})

it('does not repeat an acknowledged document save from a delayed button event', async () => {
  const fx = fixture({ status: 'succeeded', result: { outputText: 'Reviewed task output', streamEventCount: 1 } })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await view.findByTestId('agent-run-save-toggle')
  await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), 'Reviewed title')
  const save = view.getByRole('button', { name: 'common.save' }).props.onClick
  await act(async () => save({ nativeEvent: {} }))
  await waitFor(() => expect(view.getByRole('button', { name: 'common.save' })).toBeDisabled())
  await act(async () => save({ nativeEvent: {} }))
  expect(fx.mocks.saveDocument).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('does not attach a late document save receipt to another task', async () => {
  const fx = fixture({ status: 'succeeded', result: { outputText: 'First task result', streamEventCount: 1 } })
  let finish!: (document: { id: string }) => void
  fx.mocks.saveDocument.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const open = jest.fn()
  const element = (runId: string) => <AgentRunScreen runtime={fx.runtime} runId={runId} onFreshRun={() => {}} onOpenRun={() => {}} onOpenDocument={open} />
  const view = await render(element('run-1'))
  await view.findByTestId('agent-run-save-toggle')
  await fireEvent.press(view.getByTestId('agent-run-save-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.documentTitle'), 'First saved title')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  fx.mocks.get.mockResolvedValueOnce({ ...fx.run, id: asAssistantRunId('run-2'), result: { outputText: 'Second task result', streamEventCount: 1 } })
  await view.rerender(element('run-2'))
  await view.findByText('Second task result')
  await act(async () => finish({ id: 'first-task-document' }))
  expect(view.queryByRole('button', { name: 'agentTasks.openDocument' })).toBeNull()
  expect(open).not.toHaveBeenCalled()
  await view.unmount()
})

it('retains an acknowledged instruction result while the same task is covered by another route', async () => {
  const fx = fixture()
  let finish!: () => void
  fx.mocks.steer.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, value: fx.run }) }))
  const element = () => <AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element())
  await waitFor(() => expect(view.getByTestId('agent-run-adjust-toggle')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-run-adjust-toggle'))
  const input = view.getByLabelText('agentTasks.steer')
  await fireEvent.changeText(input, 'Submitted before opening another page')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.sendSteering' }))
  mockFocused = false; await view.rerender(element())
  await act(async () => finish())
  mockFocused = true; await view.rerender(element())
  await waitFor(() => expect(view.getByText('agentTasks.steered')).toBeTruthy())
  expect(view.getByLabelText('agentTasks.steer')).toBe(input)
  expect(input.props.value).toBe('')
  expect(fx.mocks.steer).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('keeps instruction feedback at the retained editor and reveals a late failure after collapsing adjustments', async () => {
  const fx = fixture()
  let refuse!: () => void
  fx.mocks.steer.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = () => reject(new Error('Instruction was not recorded')) }))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByTestId('agent-run-adjust-toggle')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-run-adjust-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.steer'), 'Retain this instruction')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.sendSteering' }))
  await fireEvent.press(view.getByTestId('agent-run-adjust-toggle'))
  await act(async () => refuse())
  expect(view.queryByTestId('agent-run-adjust')).toBeNull()
  expect(view.getByText('Instruction was not recorded')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-run-adjust-toggle'))
  const input = view.getByLabelText('agentTasks.steer')
  expect(input.props.value).toBe('Retain this instruction')
  expect(within(view.getByTestId('agent-run-adjust')).getByText('Instruction was not recorded')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.sendSteering' }))
  await waitFor(() => expect(within(view.getByTestId('agent-run-adjust')).getByText('agentTasks.steered')).toBeTruthy())
  expect(view.getByLabelText('agentTasks.steer')).toBe(input)
  expect(input.props.value).toBe('')
  expect(view.queryByText('Instruction was not recorded')).toBeNull()
  expect(fx.mocks.steer.mock.calls).toEqual([['run-1', 'Retain this instruction'], ['run-1', 'Retain this instruction']])
  await view.unmount()
})

it.each(['success', 'failure'] as const)('a retired task instruction %s cannot clear or unlock a newer task command', async outcome => {
  const fx = fixture()
  const next = { ...fx.run, id: asAssistantRunId('run-2'), rootRunId: asAssistantRunId('run-2') }
  fx.mocks.get.mockImplementation(async () => next)
  fx.mocks.get.mockResolvedValueOnce(fx.run)
  let finishOld!: () => void; let finishNew!: () => void
  fx.mocks.steer.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finishOld = () => outcome === 'success' ? resolve({ ok: true, value: fx.run }) : reject(new Error('Old instruction failed'))
  })).mockImplementationOnce(() => new Promise(resolve => { finishNew = () => resolve({ ok: true, value: next }) }))
  const element = (runId: string) => <AgentRunScreen runtime={fx.runtime} runId={runId} onFreshRun={() => {}} onOpenRun={() => {}} />
  const view = await render(element('run-1'))
  await waitFor(() => expect(view.getByTestId('agent-run-adjust-toggle')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-run-adjust-toggle'))
  await fireEvent.changeText(view.getByLabelText('agentTasks.steer'), 'First task instruction')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.sendSteering' }))
  expect(view.getByRole('button', { name: 'agentTasks.sendSteering' })).toBeDisabled()
  await view.rerender(element('run-2'))
  await waitFor(() => expect(fx.mocks.get).toHaveBeenLastCalledWith('run-2'))
  await waitFor(() => expect(view.getByTestId('agent-run-adjust-toggle')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-run-adjust-toggle'))
  const input = view.getByLabelText('agentTasks.steer')
  expect(input.props.editable).toBe(true)
  await fireEvent.changeText(input, 'Second task instruction')
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.sendSteering' }))
  expect(fx.mocks.steer.mock.calls).toEqual([['run-1', 'First task instruction'], ['run-2', 'Second task instruction']])
  await act(async () => finishOld())
  expect(view.getByLabelText('agentTasks.steer')).toBe(input)
  expect(input.props.value).toBe('Second task instruction')
  expect(view.getByRole('button', { name: 'agentTasks.sendSteering' })).toBeDisabled()
  expect(view.queryByText('agentTasks.steered')).toBeNull()
  expect(view.queryByText('Old instruction failed')).toBeNull()
  await act(async () => finishNew())
  await waitFor(() => expect(input.props.value).toBe(''))
  expect(view.getByText('agentTasks.steered')).toBeTruthy()
  await view.unmount()
})

it('keeps a refusal readable if the pending confirmation disappears in a newer projection', async () => {
  const pending = { schema: 'islemind.pending-model-operation.v1', runId: asAssistantRunId('run-1'), callId: 'call-1', idempotencyKey: 'effect-1',
    requestedAt: Date.now(), stepIndex: 0, maxSteps: 24, continuationMode: 'native', continuationOutputText: '',
    continuationRequest: { schema: CHAT_REQUEST_SCHEMA, conversationId: 'chat', providerId: 'provider', model: 'model', messages: [], generationParameterSources: {} },
    operationId: 'write', catalogRevision: 'catalog-1', argumentDigest: 'args-1', continuationToken: 'token-1', continuationDigest: 'digest-1',
    continuationState: { call: { operationId: 'write', arguments: { destination: 'draft' } } } } as NonNullable<AssistantRun['pendingModelOperation']>
  const fx = fixture({ status: 'awaiting-confirmation', pendingModelOperation: pending })
  fx.mocks.approve.mockRejectedValueOnce(new Error('Reviewed operation refused'))
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByRole('button', { name: 'agentTasks.approve' })).toBeTruthy())
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.approve' }))
  await waitFor(() => expect(view.getByText('Reviewed operation refused')).toBeTruthy())
  await act(async () => fx.emit({ ...fx.run, journalSequence: 4, status: 'cancelled', pendingModelOperation: undefined }))
  expect(view.queryByTestId('agent-run-confirmation')).toBeNull()
  expect(view.getByText('agentTasks.commandRefused')).toBeTruthy()
  expect(view.getByText('Reviewed operation refused')).toBeTruthy()
  expect(fx.mocks.approve).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it.each(['reconciliation-required', 'resumable'] as const)('an uncertain pause (%s) cannot offer resume and still allows stopping', async recovery => {
  const fx = fixture({ lifecycleCheckpoint: { recovery, effectCertainty: 'uncertain', waitingReason: 'process_restart' } as AssistantRun['lifecycleCheckpoint'] })
  fx.mocks.cancel.mockResolvedValueOnce({ ok: false, error: { code: 'run_not_active', message: 'Already stopped elsewhere' } } as never)
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText('agentTasks.recoveryTitle')).toBeTruthy())
  expect(view.getByText('agentTasks.recoveryReconcile')).toBeTruthy()
  expect(view.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()
  expect(view.queryByText('agentTasks.reason.process_restart')).toBeNull()
  expect(view.queryByLabelText('agentTasks.steer')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.cancel' }))
  expect(fx.mocks.cancel).toHaveBeenCalledWith('run-1')
  await waitFor(() => expect(view.getByText('Already stopped elsewhere')).toBeTruthy())
  await view.unmount()
})

it.each(['succeeded', 'failed', 'cancelled'] as const)('terminal %s runs do not invite continuation after a process restart', async status => {
  const fx = fixture({ status })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText(`agentTasks.status.${status}`)).toBeTruthy())
  expect(view.queryByText('agentTasks.reason.process_restart')).toBeNull()
  expect(view.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  await view.unmount()
})

it('failed runs show the durable error; receipts show confirmed fields and demand review for partial effects', async () => {
  const fx = fixture({ status: 'failed', failure: { code: 'activity_failed', message: 'Device storage unavailable' } })
  fx.mocks.effects.list.mockResolvedValue({ entries: [
    { taskId: 'task-1', toolId: 'android.files.apply_operations', startedAt: 1, state: 'cancelled',
      intent: { id: 'saf-1', kind: 'file', action: 'copy', sourceUri: 'content://p/tree/a/document/src', targetParentUri: 'content://p/tree/a', targetName: 'copy.txt' },
      receipt: { id: 'saf-1', status: 'cancelled', effect: 'partial', bytesCopied: 65536, targetUri: 'content://p/tree/a/document/copy', completedSteps: ['created'], reason: 'cancelled' } },
    { taskId: 'task-1', toolId: 'android.files.apply_operations', startedAt: 2, state: 'uncertain',
      intent: { id: 'saf-2', kind: 'file', action: 'mkdir', targetParentUri: 'content://p/tree/a', targetName: 'folder' } },
  ] } as never)
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText('Device storage unavailable')).toBeTruthy())
  expect(view.getByText('agentTasks.runErrorHint')).toBeTruthy()
  await waitFor(() => expect(view.getByText('agentTasks.effectReview')).toBeTruthy())
  expect(view.getByText('agentTasks.fileEffect.partial')).toBeTruthy()
  expect(view.queryByText('65536')).toBeNull()
  expect(view.getByText('agentTasks.effectMissing')).toBeTruthy()
  expect(view.getByText('agentTasks.effectState.uncertain')).toBeTruthy()
  expect(view.queryByText('agentTasks.fileEffect.applied')).toBeNull()
  expect(view.queryByRole('button', { name: 'agentTasks.resume' })).toBeNull()
  await fireEvent.press(view.getByTestId('agent-effects-toggle'))
  expect(view.getByText('65536')).toBeTruthy()
  expect(view.getByText('created')).toBeTruthy()
  await view.unmount()
})

it('maps known receipt codes to not-executed wording and keeps unknown codes verbatim', async () => {
  const fx = fixture({ status: 'running', lifecycleCheckpoint: undefined })
  const trace = (id: string, status: 'error' | 'cancelled' | 'skipped', code: string) => ({ sequence: 1, firstSequence: 1,
    trace: { id, type: 'tool' as const, title: id, status, content: '', metadata: { code, errorCode: code } } })
  fx.mocks.activities.mockResolvedValue({ entries: [trace('expired', 'error', 'confirmation_expired'), trace('denied', 'error', 'authorization_denied'),
    trace('declined', 'cancelled', 'confirmation_declined'), trace('tail', 'skipped', 'batch_stopped'), trace('other', 'error', 'vendor_specific')] })
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText('agentTasks.code.confirmation_expired')).toBeTruthy())
  expect(view.queryByText('agentTasks.code.batch_stopped')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-activities-toggle'))
  for (const code of ['authorization_denied', 'confirmation_declined', 'batch_stopped']) expect(view.getByText(`agentTasks.code.${code}`)).toBeTruthy()
  expect(view.getByText('vendor_specific')).toBeTruthy()
  expect(view.queryByText('agentTasks.activityState.done')).toBeNull()
  await view.unmount()
})

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'keeps uncertain activity and failed effects themed before disclosure in $family/$mode', async ({ family, mode }) => {
    mockTheme = family; mockMode = mode
    const fx = fixture({ lifecycleCheckpoint: { effectCertainty: 'uncertain', recovery: 'reconciliation-required' } as AssistantRun['lifecycleCheckpoint'] })
    fx.mocks.activities.mockResolvedValue({ entries: [{ sequence: 2, firstSequence: 2,
      trace: { id: 'unfinished-write', type: 'tool', title: 'Unfinished write', status: 'running', content: '' } }] })
    fx.mocks.effects.list.mockResolvedValue({ entries: [{ taskId: 'task-1', toolId: 'android.files.apply_operations', startedAt: 1, state: 'failed',
      intent: { id: 'failed-write', kind: 'file', action: 'copy', targetName: 'result.txt' },
      receipt: { id: 'failed-write', status: 'failed', effect: 'none', bytesCopied: 0, reason: 'permission_denied' } }] } as never)
    const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
    await waitFor(() => expect(view.getByText('agentTasks.activityState.uncertain')).toBeTruthy())
    const colors = getColors(mode, family), typography = colors.design!.semantic.typography
    expect(view.getByText('Unfinished write')).toHaveStyle({ ...typography.label, color: colors.text })
    expect(view.getByText('agentTasks.localEffects')).toHaveStyle({ ...typography.label, color: colors.text })
    expect(view.getByText('agentTasks.fileAction.copy')).toHaveStyle({ ...typography.label, color: colors.text })
    expect(view.queryByText('task-1 · failed-write')).toBeNull()
    expect(view.getByText('agentTasks.effectState.failed')).toBeTruthy()
    expect(view.getByTestId('agent-activities-toggle').props.accessibilityState).toMatchObject({ expanded: false })
    expect(view.getByTestId('agent-effects-toggle').props.accessibilityState).toMatchObject({ expanded: false })
    await fireEvent.press(view.getByTestId('agent-effects-toggle'))
    expect(view.getByText('task-1 · failed-write')).toHaveStyle({ ...typography.code, color: colors.textTertiary })
    expect(fx.mocks.resume).not.toHaveBeenCalled()
    await view.unmount()
  },
)

it('updates local receipts after run cancellation and pages or fails reads without dispatching anything', async () => {
  const fx = fixture({ status: 'cancelled' })
  let notify!: (id: string) => void
  ;(fx.mocks.effects.subscribe as jest.Mock).mockImplementation(listener => { notify = listener; return () => {} })
  const before = { createdAt: 1, taskId: 'task-1', sequence: 3 }
  const entry = { taskId: 'task-1', toolId: 'android.files.apply_operations', startedAt: 1, state: 'uncertain',
    intent: { id: 'saf-live', kind: 'file', action: 'copy', targetName: 'retained.txt' } }
  fx.mocks.effects.list.mockResolvedValue({ entries: [entry], before } as never)
  const view = await render(<AgentRunScreen runtime={fx.runtime} runId="run-1" onFreshRun={() => {}} onOpenRun={() => {}} />)
  await waitFor(() => expect(view.getByText('agentTasks.effectState.uncertain')).toBeTruthy())
  await fireEvent.press(view.getByTestId('agent-effects-toggle'))
  fx.mocks.effects.list.mockResolvedValue({ entries: [{ ...entry, state: 'failed', receipt: {
    id: 'saf-live', status: 'failed', effect: 'partial', bytesCopied: 123, reason: 'byte_limit',
  } }], before } as never)
  await act(async () => notify('run-1'))
  await waitFor(() => expect(view.getByText('agentTasks.effectState.failed')).toBeTruthy())
  expect(view.getByText('123')).toBeTruthy()
  expect(view.queryByText('agentTasks.effectState.succeeded')).toBeNull()
  fx.mocks.effects.list.mockRejectedValueOnce(new Error('disk read'))
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.olderActivities' }))
  await waitFor(() => expect(view.getByText('agentTasks.effectLoadFailed')).toBeTruthy())
  expect(fx.mocks.effects.list).toHaveBeenLastCalledWith('run-1', before)
  expect(fx.mocks.resume).not.toHaveBeenCalled()
  expect(fx.mocks.approve).not.toHaveBeenCalled()
  await view.unmount()
})
