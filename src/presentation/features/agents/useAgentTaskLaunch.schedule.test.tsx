import { useEffect } from 'react'
import { TextInput } from 'react-native'
import { act, render } from '@testing-library/react-native'
import type { AgentTaskPort } from './agentTaskPort'
import type { AgentTaskSchedulePort, AgentTaskScheduleTiming } from './agentTaskSchedulePort'
import { agentDefinitionDigest, createAgentDefinition } from '@/modules/assistant-runtime'
import { AgentTaskExecutionPlanConflictError, AgentTaskExecutionPlanRetiredError, type AgentTaskExecutionPlan } from '@/modules/tasks'
import type { BrowserLeave } from '@/presentation/app-shell/browserLeaveGuards'
import { asAssistantRunId, asContextSnapshotId } from '@/core'
import { useAgentTaskLaunch } from './useAgentTaskLaunch'

let mockFocused = true
let mockActions: ReturnType<typeof useAgentTaskLaunch> | undefined
let mockLeave: BrowserLeave
const mockOpen = jest.fn()
const mockConfirm = jest.fn()
const mockNotice = jest.fn()
const mockBlocker = jest.fn()
const mockNavigation = { dispatch: jest.fn() }
jest.mock('expo-router', () => ({ useNavigation: () => mockNavigation,
  useFocusEffect: (callback: () => void) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => ({ useBrowserLeaveGuard: (_blocked: boolean, leave: BrowserLeave) => { mockLeave = leave } }))
jest.mock('@/hooks/useAppUpdateBlocker', () => ({ useAppUpdateBlocker: (...args: unknown[]) => mockBlocker(...args) }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => ({ confirm: mockConfirm, notice: mockNotice }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

function actions() {
  if (!mockActions) throw new Error('Launch fixture is not mounted')
  return mockActions
}
function fixture() {
  const run = { id: asAssistantRunId('synthetic-run'), kind: 'chat' as const, conversationId: 'chat',
    contextSnapshotId: asContextSnapshotId('synthetic-context'),
    providerId: 'synthetic-provider', model: 'synthetic-model', status: 'running' as const, createdAt: 1, journalSequence: 1 }
  const unexpected = async () => { throw new Error('Unexpected task command') }
  const runtime = {
    definitions: { list: async () => [] }, listRuns: async () => [], get: async () => undefined,
    budget: async () => undefined, sources: async () => [], activities: async () => ({ entries: [] }),
    effects: { list: async () => ({ entries: [] }), subscribe: () => () => {} },
    subscribe: () => () => {}, backgroundEnabled: () => false, setBackground: unexpected,
    subscribeExecutionCheck: () => () => {}, hasUnconfirmedExecution: () => false, canSteerLiveRun: () => false,
    start: jest.fn(async () => run), resume: unexpected, approve: unexpected,
    pause: unexpected, cancel: unexpected, steer: unexpected, saveDocument: unexpected,
  } satisfies AgentTaskPort
  let sequence = 0
  const port = {
    newRunsEnabled: true,
    newPlanId: jest.fn(() => `synthetic-plan-${++sequence}`),
    create: jest.fn(async (input: Parameters<AgentTaskSchedulePort['create']>[0]): Promise<AgentTaskExecutionPlan> =>
      ({ ...input, enabled: true, revision: 1, nextDueAt: input.firstDueAt })),
    findCreated: jest.fn(async (_input: Parameters<AgentTaskSchedulePort['findCreated']>[0]): Promise<AgentTaskExecutionPlan | null> => null),
    list: async () => [], listAll: async () => [], setEnabled: unexpected, withdrawClaimedOnce: unexpected, remove: unexpected,
    listLatestOccurrences: async () => [], subscribe: () => () => {},
  } satisfies AgentTaskSchedulePort
  return { run, runtime, port }
}
const timing: AgentTaskScheduleTiming = { firstDueAt: Date.UTC(2099, 0, 2), repeat: 'daily', timeZone: 'UTC', analysisOnly: true }
const agent = { ...createAgentDefinition({ id: 'agent', name: 'Research', providerId: 'provider', modelId: 'model' }),
  revision: 7, instructions: 'Selected synthetic instructions' }
function Launch({ runtime, source = 'chat' }: { runtime: AgentTaskPort; source?: string }) {
  const launch = useAgentTaskLaunch(runtime, source, mockOpen)
  useEffect(() => launch.acceptAgents(['agent']), [launch.acceptAgents])
  mockActions = launch
  return <TextInput testID="request" value={launch.draft.text} onChangeText={text => launch.change({ text })} />
}
async function fill(text = 'Synthetic read-only task') {
  await act(() => actions().change({ text, scheduleTime: '2099-01-02 00:00', scheduleRepeat: 'daily' }))
}
beforeEach(() => {
  mockFocused = true; mockActions = undefined
  jest.clearAllMocks(); mockConfirm.mockReset().mockResolvedValue(false)
})

it('shares the pending command with manual start and saves a pinned plan without opening or starting a run', async () => {
  const fx = fixture(); let finish: ((plan: AgentTaskExecutionPlan) => void) | undefined
  fx.port.create.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = await render(<Launch runtime={fx.runtime} />)
  await fill()
  let pending: Promise<AgentTaskExecutionPlan | undefined> | undefined
  await act(() => { pending = actions().schedule(fx.port, agent, timing) })
  await act(async () => { await actions().schedule(fx.port, agent, timing); await actions().start(agent) })
  expect(fx.port.create).toHaveBeenCalledTimes(1)
  expect(fx.port.create).toHaveBeenCalledWith({ id: 'synthetic-plan-1', conversationId: 'chat', agentId: 'agent',
    agentRevision: 7, agentDefinitionDigest: agentDefinitionDigest(agent), text: 'Synthetic read-only task', ...timing })
  expect(actions()).toMatchObject({ busy: true, schedulingBusy: true, startingBusy: false })
  expect(mockBlocker).toHaveBeenLastCalledWith(true, 'agent-task-launch')
  const leave = jest.fn()
  await act(async () => { await mockLeave(leave) })
  expect(leave).not.toHaveBeenCalled(); expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockNotice).toHaveBeenCalledWith(expect.objectContaining({ title: 'taskExperience.launchPendingTitle' }))
  const noticeSignal = mockNotice.mock.calls[0][0].signal as AbortSignal
  const input = fx.port.create.mock.calls[0][0]
  await act(async () => { finish?.({ ...input, enabled: true, revision: 1, nextDueAt: input.firstDueAt }); await pending })
  expect(actions()).toMatchObject({ busy: false, scheduledPlanId: 'synthetic-plan-1', scheduleRetryable: false,
    draft: { text: '', background: false, scheduleRepeat: 'daily' } })
  expect(noticeSignal.aborted).toBe(true)
  expect(mockBlocker).toHaveBeenLastCalledWith(false, 'agent-task-launch')
  expect(fx.runtime.start).not.toHaveBeenCalled(); expect(mockOpen).not.toHaveBeenCalled()
  await view.unmount()
})

it('does not generate or save a plan while a manual start owns the same source command', async () => {
  const fx = fixture(); let finish: ((value: typeof fx.run) => void) | undefined
  fx.runtime.start.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  let pending: Promise<void> | undefined
  await act(() => { pending = actions().start(agent) })
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  expect(actions()).toMatchObject({ startingBusy: true, schedulingBusy: false })
  expect(fx.port.newPlanId).not.toHaveBeenCalled(); expect(fx.port.create).not.toHaveBeenCalled()
  expect(fx.runtime.start).toHaveBeenCalledWith({ conversationId: 'chat', agentId: 'agent', agentRevision: 7,
    text: 'Synthetic read-only task', taskKind: 'chat', background: false })
  await act(async () => { finish?.(fx.run); await pending })
  expect(mockOpen).toHaveBeenCalledWith(fx.run.id)
  await view.unmount()
})

it.each([
  { name: 'document', patch: { document: { documentId: 'selected', revision: 'r1', title: 'Agenda' } } },
  { name: 'analysis-only', patch: { analysisOnly: true } },
])('keeps a $name draft out of automatic plans, including an earlier create callback', async ({ patch }) => {
  const fx = fixture()
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  const earlierCreate = actions().schedule
  await act(() => actions().change(patch))
  await act(async () => {
    await earlierCreate(fx.port, agent, timing)
    await actions().schedule(fx.port, agent, timing)
  })
  expect(fx.port.newPlanId).not.toHaveBeenCalled(); expect(fx.port.create).not.toHaveBeenCalled()
  expect(fx.port.findCreated).not.toHaveBeenCalled(); expect(fx.runtime.start).not.toHaveBeenCalled()
  expect(actions().draft).toMatchObject(patch)
  await view.unmount()
})

it('acknowledges the exact same captured plan after a lost reply, deadline and catalog change without resetting a consumed once', async () => {
  const fx = fixture(); const once = { ...timing, repeat: 'once' as const }
  fx.port.create.mockRejectedValueOnce(new Error('Reply lost'))
  fx.port.findCreated.mockImplementationOnce(async input => ({ ...input, enabled: true, revision: 2, nextDueAt: null }))
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  await act(() => actions().change({ scheduleRepeat: 'once' }))
  await act(async () => { await actions().schedule(fx.port, agent, once) })
  expect(actions()).toMatchObject({ busy: false, error: 'Reply lost', scheduleRetryable: true, scheduleUnconfirmed: true })
  await act(() => actions().acceptAgents(['new-agent']))
  expect(actions().draft.agentId).toBe('agent')
  const clock = jest.spyOn(Date, 'now').mockReturnValue(once.firstDueAt + 60_000)
  try { await act(async () => { await actions().retrySchedule(fx.port) }) } finally { clock.mockRestore() }
  expect(fx.port.newPlanId).toHaveBeenCalledTimes(1)
  expect(fx.port.create).toHaveBeenCalledTimes(1)
  expect(fx.port.findCreated).toHaveBeenCalledWith(fx.port.create.mock.calls[0][0])
  expect(actions()).toMatchObject({ scheduledPlanId: 'synthetic-plan-1', scheduleRetryable: false, draft: { text: '' } })
  expect(fx.runtime.start).not.toHaveBeenCalled(); expect(mockOpen).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['once', 'daily', 'weekly'] as const)('only a new explicit create may submit a missing %s plan after checking', async repeat => {
  const fx = fixture(); fx.port.create.mockRejectedValueOnce(new Error('Unconfirmed'))
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  await act(() => actions().change({ scheduleRepeat: repeat }))
  const create = () => actions().schedule(fx.port, agent, { ...timing, repeat })
  const previousCreate = actions().schedule
  await act(async () => { await create() })
  await act(async () => { await previousCreate(fx.port, agent, { ...timing, repeat }); await create() })
  const check = actions().retrySchedule
  await act(async () => { await check(fx.port); await check(fx.port) })
  expect(fx.port.create).toHaveBeenCalledTimes(1)
  expect(fx.port.findCreated).toHaveBeenCalledTimes(1)
  expect(actions()).toMatchObject({ scheduleUnconfirmed: false, scheduleRetryable: false, scheduleNotSaved: true,
    draft: { text: 'Synthetic read-only task', scheduleRepeat: repeat } })
  await act(async () => { await create() })
  expect(fx.port.create).toHaveBeenCalledTimes(2)
  expect(fx.port.create.mock.calls[1][0]).toEqual(fx.port.create.mock.calls[0][0])
  expect(actions()).toMatchObject({ scheduledPlanId: 'synthetic-plan-1', scheduleNotSaved: false, draft: { text: '' } })
  expect(fx.runtime.start).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['once', 'daily', 'weekly'] as const)('requires a fresh explicit create after a removed %s plan is confirmed', async repeat => {
  const fx = fixture(); fx.port.create.mockRejectedValueOnce(new Error('Reply lost'))
  fx.port.findCreated.mockRejectedValue(new AgentTaskExecutionPlanRetiredError())
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  await act(() => actions().change({ scheduleRepeat: repeat }))
  const capturedBeforeCreate = actions().schedule
  await act(async () => { await capturedBeforeCreate(fx.port, agent, { ...timing, repeat }) })
  const capturedUnconfirmedCreate = actions().schedule, capturedCheck = actions().retrySchedule
  await act(async () => { await capturedCheck(fx.port); await capturedCheck(fx.port) })
  expect(actions()).toMatchObject({ busy: false, scheduleRetired: true, scheduleUnconfirmed: false,
    scheduleRetryable: false, scheduleNotSaved: false, draft: { text: 'Synthetic read-only task', scheduleRepeat: repeat } })
  expect(actions().error).toBeUndefined()
  await act(async () => {
    await capturedBeforeCreate(fx.port, agent, { ...timing, repeat })
    await capturedUnconfirmedCreate(fx.port, agent, { ...timing, repeat })
    await actions().retrySchedule(fx.port)
  })
  expect(fx.port.create).toHaveBeenCalledTimes(1)
  expect(fx.port.findCreated).toHaveBeenCalledTimes(1)
  expect(fx.port.newPlanId).toHaveBeenCalledTimes(1)
  await act(() => actions().change({ background: true, taskKind: 'research' }))
  expect(actions().scheduleRetired).toBe(true)
  const createAgain = actions().schedule
  await act(async () => {
    await Promise.all([createAgain(fx.port, agent, { ...timing, repeat }), createAgain(fx.port, agent, { ...timing, repeat })])
  })
  expect(fx.port.newPlanId).toHaveBeenCalledTimes(2)
  expect(fx.port.create).toHaveBeenCalledTimes(2)
  expect(fx.port.create.mock.calls[1][0]).toEqual({ ...fx.port.create.mock.calls[0][0], id: 'synthetic-plan-2' })
  expect(actions()).toMatchObject({ scheduleRetired: false, scheduleUnconfirmed: false, scheduleRetryable: false,
    scheduledPlanId: 'synthetic-plan-2', draft: { text: '' } })
  expect(fx.runtime.start).not.toHaveBeenCalled(); expect(mockOpen).not.toHaveBeenCalled()
  await view.unmount()
})

it.each([new AgentTaskExecutionPlanConflictError(), new Error('Storage unavailable'),
  Object.assign(new Error('Not a retired receipt'), { name: 'AgentTaskExecutionPlanRetiredError' })])(
  'does not infer removal from an ambiguous check error (%s)', async error => {
  const fx = fixture(); fx.port.create.mockRejectedValueOnce(new Error('Reply lost'))
  fx.port.findCreated.mockRejectedValueOnce(error)
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  await act(async () => { await actions().retrySchedule(fx.port) })
  expect(actions()).toMatchObject({ scheduleRetired: false, scheduleUnconfirmed: true, scheduleRetryable: true,
    scheduleNotSaved: false, error: error.message, draft: { text: 'Synthetic read-only task' } })
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  expect(fx.port.newPlanId).toHaveBeenCalledTimes(1); expect(fx.port.create).toHaveBeenCalledTimes(1)
  expect(fx.runtime.start).not.toHaveBeenCalled()
  await view.unmount()
})

it('also keeps the draft when creation itself confirms a retired identity', async () => {
  const fx = fixture(); fx.port.create.mockRejectedValueOnce(new AgentTaskExecutionPlanRetiredError())
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  expect(actions()).toMatchObject({ scheduleRetired: true, scheduleUnconfirmed: false, scheduleRetryable: false,
    draft: { text: 'Synthetic read-only task' } })
  expect(fx.port.create).toHaveBeenCalledTimes(1); expect(fx.port.newPlanId).toHaveBeenCalledTimes(1)
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  expect(fx.port.create).toHaveBeenCalledTimes(2); expect(fx.port.newPlanId).toHaveBeenCalledTimes(2)
  expect(fx.port.create.mock.calls[1][0].id).toBe('synthetic-plan-2')
  await view.unmount()
})

it('checks the original binding after a lost reply and captures replacement instructions only on a new explicit creation', async () => {
  const fx = fixture(); fx.port.create.mockRejectedValueOnce(new Error('Unconfirmed'))
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  await act(async () => { await actions().schedule(fx.port, { ...agent, id: 'other' }, timing) })
  expect(fx.port.newPlanId).not.toHaveBeenCalled()
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  const replacement = { ...agent, instructions: 'Replacement instructions' }
  await act(async () => { await actions().schedule(fx.port, replacement, timing) })
  await act(async () => { await actions().retrySchedule(fx.port) })
  expect(fx.port.create).toHaveBeenCalledTimes(1)
  expect(fx.port.findCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'synthetic-plan-1',
    agentDefinitionDigest: agentDefinitionDigest(agent) }))
  expect(actions().scheduleNotSaved).toBe(true)
  await act(async () => { await actions().schedule(fx.port, replacement, timing) })
  expect(fx.port.create.mock.calls[1][0]).toEqual({ ...fx.port.create.mock.calls[0][0], id: 'synthetic-plan-2',
    agentDefinitionDigest: agentDefinitionDigest(replacement) })
  await view.unmount()
})

it('requires a new intent for an edited request but ignores manual background and review choices in plan retries', async () => {
  const fx = fixture(); fx.port.create.mockRejectedValueOnce(new Error('Unconfirmed'))
  fx.port.findCreated.mockRejectedValueOnce(new Error('Unconfirmed again'))
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  await act(() => actions().change({ background: true, taskKind: 'research' }))
  expect(actions().scheduleRetryable).toBe(true)
  await act(async () => { await actions().retrySchedule(fx.port) })
  expect(fx.port.findCreated).toHaveBeenCalledWith(fx.port.create.mock.calls[0][0])
  expect(actions()).toMatchObject({ scheduleRetryable: true, scheduleUnconfirmed: true, error: 'Unconfirmed again' })
  await act(() => actions().change({ text: 'Changed explicit task' }))
  expect(actions()).toMatchObject({ scheduleRetryable: false, scheduleUnconfirmed: true })
  await act(async () => { await actions().retrySchedule(fx.port) })
  expect(fx.port.create).toHaveBeenCalledTimes(1)
  expect(fx.port.findCreated).toHaveBeenCalledTimes(1)
  await act(async () => { await actions().schedule(fx.port, { ...agent, revision: 8 }, timing) })
  expect(fx.port.newPlanId).toHaveBeenCalledTimes(2)
  expect(fx.port.create.mock.calls[1][0]).toMatchObject({ id: 'synthetic-plan-2', agentRevision: 8, text: 'Changed explicit task' })
  expect(fx.port.create.mock.calls[1][0]).not.toHaveProperty('background')
  expect(fx.port.create.mock.calls[1][0]).not.toHaveProperty('taskKind')
  await view.unmount()
})

it('keeps source-specific schedule drafts and acknowledgements when an earlier save finishes on another source', async () => {
  const fx = fixture(); let finish: ((plan: AgentTaskExecutionPlan) => void) | undefined
  fx.port.create.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = await render(<Launch runtime={fx.runtime} source="first" />); await fill('First task')
  let pending: Promise<AgentTaskExecutionPlan | undefined> | undefined
  await act(() => { pending = actions().schedule(fx.port, agent, timing) })
  await view.rerender(<Launch runtime={fx.runtime} source="second" />)
  await fill('Second task')
  const input = fx.port.create.mock.calls[0][0]
  await act(async () => { finish?.({ ...input, enabled: true, revision: 1, nextDueAt: input.firstDueAt }); await pending })
  expect(actions().draft.text).toBe('Second task')
  expect(actions().scheduledPlanId).toBeUndefined(); expect(mockOpen).not.toHaveBeenCalled()
  await view.rerender(<Launch runtime={fx.runtime} source="first" />)
  expect(actions()).toMatchObject({ scheduledPlanId: 'synthetic-plan-1', draft: { text: '', scheduleTime: '2099-01-02 00:00', scheduleRepeat: 'daily' } })
  await view.unmount()
})

it('keeps a late removal acknowledgement on its original source without altering another draft', async () => {
  const fx = fixture(); let rejectCheck: ((reason: Error) => void) | undefined
  fx.port.create.mockRejectedValueOnce(new Error('Reply lost'))
  fx.port.findCreated.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCheck = reject }))
  const view = await render(<Launch runtime={fx.runtime} source="first" />); await fill('First draft')
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  let pending: Promise<AgentTaskExecutionPlan | undefined> | undefined
  await act(() => { pending = actions().retrySchedule(fx.port) })
  await view.rerender(<Launch runtime={fx.runtime} source="second" />); await fill('Second draft')
  await act(async () => { rejectCheck?.(new AgentTaskExecutionPlanRetiredError()); await pending })
  expect(actions()).toMatchObject({ scheduleRetired: false, scheduleUnconfirmed: false,
    draft: { text: 'Second draft' } })
  await view.rerender(<Launch runtime={fx.runtime} source="first" />)
  expect(actions()).toMatchObject({ scheduleRetired: true, scheduleUnconfirmed: false, scheduleRetryable: false,
    draft: { text: 'First draft' } })
  expect(fx.port.create).toHaveBeenCalledTimes(1); expect(fx.port.newPlanId).toHaveBeenCalledTimes(1)
  expect(fx.runtime.start).not.toHaveBeenCalled(); expect(mockOpen).not.toHaveBeenCalled()
  await view.unmount()
})

it('does not admit a plan from a blurred or obsolete source callback', async () => {
  const fx = fixture(); const view = await render(<Launch runtime={fx.runtime} source="first" />); await fill()
  const old = actions().schedule
  await view.rerender(<Launch runtime={fx.runtime} source="second" />)
  await act(async () => { await old(fx.port, agent, timing) })
  mockFocused = false
  await view.rerender(<Launch runtime={fx.runtime} source="second" />)
  await fill()
  await act(async () => { await actions().schedule(fx.port, agent, timing); await actions().retrySchedule(fx.port) })
  expect(fx.port.newPlanId).not.toHaveBeenCalled(); expect(fx.port.create).not.toHaveBeenCalled()
  expect(fx.runtime.start).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['covered', 'another source'] as const)('does not start a task from a button callback after the page is %s', async state => {
  const fx = fixture(); const view = await render(<Launch runtime={fx.runtime} source="first" />); await fill()
  const start = actions().start
  if (state === 'covered') mockFocused = false
  await view.rerender(<Launch runtime={fx.runtime} source={state === 'covered' ? 'first' : 'second'} />)
  if (state === 'another source') await fill('Second task')
  await act(async () => { await start(agent) })
  expect(fx.runtime.start).not.toHaveBeenCalled()
  expect(mockOpen).not.toHaveBeenCalled()
  expect(actions()).toMatchObject({ busy: false, draft: { text: state === 'covered' ? 'Synthetic read-only task' : 'Second task' } })

  mockFocused = true
  await view.rerender(<Launch runtime={fx.runtime} source="first" />)
  expect(actions().draft.text).toBe('Synthetic read-only task')
  await act(async () => { await actions().start(agent) })
  expect(fx.runtime.start).toHaveBeenCalledTimes(1)
  expect(fx.runtime.start).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'first', text: 'Synthetic read-only task' }))
  await view.unmount()
})

it.each([
  { text: 'New task text' },
  { agentId: 'replacement-agent' },
  { taskKind: 'research' as const, background: true },
])('does not let a delayed Start button consume a changed task draft: %j', async patch => {
  const fx = fixture(); const view = await render(<Launch runtime={fx.runtime} />); await fill()
  const start = actions().start
  await act(() => actions().change(patch))
  await act(async () => { await start(agent) })
  expect(fx.runtime.start).not.toHaveBeenCalled()
  expect(mockOpen).not.toHaveBeenCalled()
  expect(actions()).toMatchObject({ busy: false, draft: { text: 'Synthetic read-only task', ...patch } })
  await act(async () => { await actions().start({ ...agent, id: actions().draft.agentId }) })
  expect(fx.runtime.start).toHaveBeenCalledTimes(1)
  expect(fx.runtime.start).toHaveBeenCalledWith({ conversationId: 'chat', agentId: 'agent', agentRevision: 7, text: 'Synthetic read-only task',
    taskKind: 'chat', background: false, ...patch })
  await view.unmount()
})

it('does not reuse a settled Start button for the next task draft', async () => {
  const fx = fixture(); const view = await render(<Launch runtime={fx.runtime} />); await fill()
  const start = actions().start
  await act(async () => { await start(agent) })
  expect(fx.runtime.start).toHaveBeenCalledTimes(1)
  await fill('Next task awaiting an explicit Start')
  await act(async () => { await start(agent) })
  expect(fx.runtime.start).toHaveBeenCalledTimes(1)
  expect(actions().draft.text).toBe('Next task awaiting an explicit Start')
  await act(async () => { await actions().start(agent) })
  expect(fx.runtime.start).toHaveBeenCalledTimes(2)
  expect(fx.runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Next task awaiting an explicit Start' }))
  await view.unmount()
})

it('fences a late save acknowledgement after unmount without opening or running a task', async () => {
  const fx = fixture(); let finish: ((plan: AgentTaskExecutionPlan) => void) | undefined
  fx.port.create.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  let pending: Promise<AgentTaskExecutionPlan | undefined> | undefined
  await act(() => { pending = actions().schedule(fx.port, agent, timing) })
  const input = fx.port.create.mock.calls[0][0]
  await view.unmount()
  await act(async () => { finish?.({ ...input, enabled: true, revision: 1, nextDueAt: input.firstDueAt }); expect(await pending).toBeUndefined() })
  expect(fx.runtime.start).not.toHaveBeenCalled(); expect(mockOpen).not.toHaveBeenCalled()
})

it('reports ID generation failures through the existing command feedback and preserves the draft', async () => {
  const fx = fixture(); fx.port.newPlanId.mockImplementation(() => { throw new Error('ID unavailable') })
  const view = await render(<Launch runtime={fx.runtime} />); await fill()
  await act(async () => { await actions().schedule(fx.port, agent, timing) })
  expect(actions()).toMatchObject({ error: 'ID unavailable', busy: false, draft: { text: 'Synthetic read-only task' } })
  expect(fx.port.create).not.toHaveBeenCalled(); expect(fx.runtime.start).not.toHaveBeenCalled()
  await view.unmount()
})
