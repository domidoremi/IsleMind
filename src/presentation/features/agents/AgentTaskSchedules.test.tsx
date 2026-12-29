import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import type { AgentTaskExecutionPlan, AgentTaskScheduleLatestOccurrence, AgentTaskScheduleOccurrenceSnapshot } from '@/modules/tasks'
import type { AgentTaskSchedulePort } from './agentTaskSchedulePort'
import { AgentTaskSchedules } from './AgentTaskSchedules'

let mockFocused = true
let mockLanguage = 'en'
const mockConfirm = jest.fn<Promise<boolean>, [{ signal: AbortSignal }]>()
jest.mock('expo-router', () => ({ useFocusEffect: (callback: () => void) =>
  require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { time?: string; zone?: string }) => values?.time ? `${key}: ${values.time}`
    : values?.zone ? `${key}: ${values.zone}` : key,
  i18n: { language: mockLanguage, resolvedLanguage: mockLanguage },
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: {
  text: '#111111', textSecondary: '#555555',
  design: { semantic: { typography: { label: {}, caption: {} } } },
  ui: { section: { divider: '#dddddd' }, tone: { danger: { foreground: '#aa0000' } } },
} }) }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => ({ confirm: mockConfirm }), IsleButton: (props: {
  label: string; testID: string; disabled?: boolean; busy?: boolean; accessibilityState?: object; onPress(): void
}) => {
  const React = require('react')
  const { View, Text } = require('react-native')
  // Expose the application handler for captured-handler/double-press tests.
  return React.createElement(View, { testID: props.testID, onPress: props.onPress,
    disabled: props.disabled || props.busy, accessibilityRole: 'button',
    accessibilityState: { ...props.accessibilityState, disabled: props.disabled || props.busy, busy: props.busy } },
  React.createElement(Text, null, props.label))
} }))

beforeEach(() => { mockFocused = true; mockLanguage = 'en'; mockConfirm.mockReset().mockResolvedValue(false) })

const DUE = Date.UTC(2027, 0, 8, 15, 30)
function plan(patch: Partial<AgentTaskExecutionPlan> = {}): AgentTaskExecutionPlan {
  return { id: 'plan-a', agentId: 'agent-a', agentRevision: 2, conversationId: 'chat-a', text: 'Saved research request',
    firstDueAt: DUE, repeat: 'daily', timeZone: 'America/New_York', analysisOnly: true,
    enabled: true, revision: 1, nextDueAt: DUE, ...patch }
}
function snapshot(value = plan(), patch: { state?: AgentTaskScheduleOccurrenceSnapshot['claim']['state'];
  reason?: AgentTaskScheduleOccurrenceSnapshot['reason']; dueAt?: number } = {}): AgentTaskScheduleOccurrenceSnapshot {
  return { claim: { id: `claim-${value.id}`, planId: value.id, occurrenceId: `occurrence-${value.id}`,
    runId: `run-${value.id}`, revision: 1, state: patch.state ?? 'accepted' },
  occurrence: { planId: value.id, planRevision: value.revision, occurrenceId: `occurrence-${value.id}`, dueAt: patch.dueAt ?? DUE },
  reason: patch.reason ?? null }
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture(initial: readonly AgentTaskExecutionPlan[] = [plan()], observations: readonly AgentTaskScheduleLatestOccurrence[] = [snapshot()]) {
  let plans = initial, latest = observations
  const listeners = new Set<() => void | Promise<void>>()
  const unsubscribe = jest.fn()
  const mocks = {
    newRunsEnabled: true,
    newPlanId: jest.fn(() => 'must-not-create'),
    findCreated: jest.fn(async () => null),
    observationRecovery: { needed: jest.fn(() => false), retry: jest.fn(async () => {}) },
    create: jest.fn(async (): Promise<AgentTaskExecutionPlan> => { throw new Error('Not a creation surface') }),
    withdrawClaimedOnce: jest.fn(async (claim: AgentTaskScheduleOccurrenceSnapshot['claim']): Promise<AgentTaskScheduleOccurrenceSnapshot> => {
      const visible = latest.find(row => row.claim === claim)
      if (!visible) throw new Error('Claim changed')
      const receipt = { occurrence: visible.occurrence, claim: { ...claim, revision: claim.revision + 1,
        state: 'cancelled' as const }, reason: 'plan-unavailable' as const }
      latest = latest.map(row => row === visible ? receipt : row)
      return receipt
    }),
    list: jest.fn(async (options: Parameters<AgentTaskSchedulePort['list']>[0]): Promise<readonly AgentTaskExecutionPlan[]> => plans
      .filter(row => row.conversationId === options.conversationId && (!options.afterId || row.id > options.afterId))
      .slice().sort((a, b) => a.id.localeCompare(b.id)).slice(0, options.limit)),
    listAll: jest.fn(async (options: Parameters<AgentTaskSchedulePort['listAll']>[0]): Promise<readonly AgentTaskExecutionPlan[]> => plans
      .filter(row => !options.afterId || row.id > options.afterId)
      .slice().sort((a, b) => a.id.localeCompare(b.id)).slice(0, options.limit)),
    setEnabled: jest.fn(async (id: string, revision: number, enabled: boolean): Promise<AgentTaskExecutionPlan> => {
      const existing = plans.find(row => row.id === id)
      if (!existing || existing.revision !== revision) throw new Error('Plan revision changed')
      const receipt = { ...existing, enabled, revision: revision + 1 }
      plans = plans.map(row => row.id === id ? receipt : row)
      return receipt
    }),
    remove: jest.fn(async (id: string, revision: number) => {
      const existing = plans.find(row => row.id === id)
      if (!existing || existing.revision !== revision) throw new Error('Plan revision changed')
      plans = plans.filter(row => row.id !== id)
      latest = latest.filter(row => row.occurrence.planId !== id)
    }),
    listLatestOccurrences: jest.fn(async ({ planIds }: Parameters<AgentTaskSchedulePort['listLatestOccurrences']>[0]): Promise<readonly AgentTaskScheduleLatestOccurrence[]> =>
      latest.filter(row => planIds.includes(row.occurrence.planId))),
    subscribe: jest.fn((listener: () => void | Promise<void>, _onRecoveryStart?: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener); unsubscribe() }
    }),
  }
  return { port: mocks as AgentTaskSchedulePort, mocks, unsubscribe,
    replace: (rows: readonly AgentTaskExecutionPlan[], values = latest) => { plans = rows; latest = values },
    emit: () => { for (const listener of listeners) void listener() },
  }
}
const localTime = (timestamp = DUE, language = mockLanguage) =>
  new Date(timestamp).toLocaleString(language, { timeZone: 'America/New_York' })

describe('saved schedule request review', () => {
  const fullRequest = ['Review the saved document.', 'Keep the original scope.', 'Preserve the source references.',
    'This fourth line must be reviewable before the future run.', '', 'Do not publish or contact anyone.'].join('\n')

  it('expands the complete selectable saved request and collapses it without changing or executing the plan', async () => {
    const fx = fixture([plan({ text: fullRequest })], [])
    const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
    await view.findByText(fullRequest)
    expect(view.getByText(fullRequest).props.numberOfLines).toBe(3)
    await fireEvent.press(view.getByTestId('agent-task-schedule-review-plan-a'))
    expect(view.getByText(fullRequest).props.numberOfLines).toBeUndefined()
    expect(view.getByText(fullRequest).props.selectable).toBe(true)
    expect(view.getByTestId('agent-task-schedule-review-plan-a').props.accessibilityState.expanded).toBe(true)
    expect(view.getByText('agentSchedules.collapseRequest')).toBeTruthy()
    await fireEvent.press(view.getByTestId('agent-task-schedule-review-plan-a'))
    expect(view.getByText(fullRequest).props.numberOfLines).toBe(3)
    expect(view.getByTestId('agent-task-schedule-review-plan-a').props.accessibilityState.expanded).toBe(false)
    expect(fx.mocks.newPlanId).not.toHaveBeenCalled()
    expect(fx.mocks.create).not.toHaveBeenCalled()
    expect(fx.mocks.setEnabled).not.toHaveBeenCalled()
    expect(fx.mocks.withdrawClaimedOnce).not.toHaveBeenCalled()
  })

  it('expands only the selected plan while preserving the full original text', async () => {
    const second = plan({ id: 'plan-b', text: fullRequest + '\nSecond request' })
    const fx = fixture([plan({ text: fullRequest }), second], [])
    const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
    await view.findByText(fullRequest)
    await fireEvent.press(view.getByTestId('agent-task-schedule-review-plan-a'))
    await fireEvent.press(view.getByTestId('agent-task-schedule-review-plan-b'))
    expect(view.getByText(fullRequest).props.numberOfLines).toBe(3)
    expect(view.getByText(second.text).props.numberOfLines).toBeUndefined()
    expect(view.getByText(second.text).props.selectable).toBe(true)
  })

  it.each(['conversation', 'port'] as const)('does not transfer a request expansion across a %s change', async change => {
    const fx = fixture([plan({ text: fullRequest }), plan({ id: 'plan-b', conversationId: 'chat-b', text: 'Other request' })], [])
    const other = fixture([plan({ text: 'Replaced source request' })], [])
    const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
    await view.findByText(fullRequest)
    await fireEvent.press(view.getByTestId('agent-task-schedule-review-plan-a'))
    await view.rerender(<AgentTaskSchedules port={change === 'port' ? other.port : fx.port}
      conversationId={change === 'conversation' ? 'chat-b' : 'chat-a'} onOpenRun={jest.fn()} />)
    const current = change === 'conversation' ? 'Other request' : 'Replaced source request'
    await view.findByText(current)
    expect(view.getByText(current).props.numberOfLines).toBe(3)
    expect(view.queryByText(fullRequest)).toBeNull()
  })

  it.each(['blur', 'disabled'] as const)('ignores a retained review event after %s', async change => {
    const fx = fixture([plan({ text: fullRequest })], [])
    const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
    await view.findByText(fullRequest)
    const review = view.getByTestId('agent-task-schedule-review-plan-a').props.onPress
    if (change === 'blur') mockFocused = false
    await view.rerender(<AgentTaskSchedules port={fx.port} conversationId="chat-a" disabled={change === 'disabled'} onOpenRun={jest.fn()} />)
    await act(() => review())
    expect(view.getByText(fullRequest).props.numberOfLines).toBe(3)
  })

  it('shows the current full request after refresh and retains the reviewed snapshot when a read fails', async () => {
    const fx = fixture([plan({ text: fullRequest })], [])
    const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
    await view.findByText(fullRequest)
    await fireEvent.press(view.getByTestId('agent-task-schedule-review-plan-a'))
    fx.mocks.list.mockRejectedValueOnce(new Error('Read unavailable'))
    await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
    await view.findByText('agentSchedules.loadFailed')
    expect(view.getByText(fullRequest).props.numberOfLines).toBeUndefined()
    const nextText = fullRequest + '\nUpdated future instructions'
    fx.replace([plan({ text: nextText, revision: 2 })])
    await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
    await view.findByText(nextText)
    expect(view.getByText(nextText).props.numberOfLines).toBeUndefined()
    expect(view.queryByText(fullRequest)).toBeNull()
  })
})

it('reads a bounded page and its latest persisted observation without creating or executing anything', async () => {
  const fx = fixture(), open = jest.fn()
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  await view.findByText('Saved research request')
  expect(fx.mocks.list).toHaveBeenCalledWith({ conversationId: 'chat-a', afterId: undefined, limit: 21, signal: expect.any(AbortSignal) })
  expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledWith({ planIds: ['plan-a'], order: 'plan-revision', signal: expect.any(AbortSignal) })
  expect(view.getByText(`agentSchedules.nextDue: ${localTime()}`)).toBeTruthy()
  expect(view.getByText(`agentSchedules.occurrenceAt: ${localTime()}`)).toBeTruthy()
  expect(view.getByText('agentSchedules.state.accepted')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-a'))
  expect(open).toHaveBeenCalledWith('run-plan-a')
  expect(fx.mocks.newPlanId).not.toHaveBeenCalled()
  expect(fx.mocks.create).not.toHaveBeenCalled()
  expect(fx.mocks.setEnabled).not.toHaveBeenCalled()
  const signal = fx.mocks.list.mock.calls[0][0].signal!
  await view.unmount()
  expect(signal.aborted).toBe(true)
  expect(fx.unsubscribe).toHaveBeenCalledTimes(1)
})

it('pages across sources and keeps global pause and source navigation separate from execution', async () => {
  const plans = Array.from({ length: 22 }, (_, i) => plan({ id: `plan-${String(i).padStart(2, '0')}`,
    conversationId: i % 2 ? 'removed-source%2F' : 'chat-a' }))
  const fx = fixture(plans, []), openSource = jest.fn()
  const view = await render(<AgentTaskSchedules port={fx.port} onOpenRun={jest.fn()} onOpenSource={openSource} />)
  await view.findByTestId('agent-task-schedule-plan-00')
  expect(view.queryByTestId('agent-task-schedule-plan-20')).toBeNull()
  expect(fx.mocks.list).not.toHaveBeenCalled()
  expect(fx.mocks.listAll).toHaveBeenCalledWith({ afterId: undefined, limit: 21, signal: expect.any(AbortSignal) })
  await fireEvent.press(view.getByTestId('agent-task-schedules-next'))
  await view.findByTestId('agent-task-schedule-plan-21')
  expect(fx.mocks.listAll).toHaveBeenLastCalledWith({ afterId: 'plan-19', limit: 21, signal: expect.any(AbortSignal) })
  expect(fx.mocks.listLatestOccurrences).toHaveBeenLastCalledWith({ planIds: ['plan-20', 'plan-21'], order: 'plan-revision', signal: expect.any(AbortSignal) })
  await fireEvent.press(view.getByTestId('agent-task-schedule-source-plan-21'))
  expect(openSource).toHaveBeenCalledWith('removed-source%2F')
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-21'))
  await waitFor(() => expect(within(view.getByTestId('agent-task-schedule-plan-21')).getByText('agentSchedules.disabled')).toBeTruthy())
  expect(fx.mocks.setEnabled.mock.calls).toEqual([['plan-21', 1, false]])
  await fireEvent.press(view.getByTestId('agent-task-schedules-first'))
  await view.findByTestId('agent-task-schedule-plan-00')
  expect(fx.mocks.newPlanId).not.toHaveBeenCalled(); expect(fx.mocks.create).not.toHaveBeenCalled()
})

it('does not turn a failed global read into an empty scoped result and recovers only on refresh', async () => {
  const fx = fixture([], [])
  fx.mocks.listAll.mockRejectedValueOnce(new Error('Synthetic global read failure'))
  const view = await render(<AgentTaskSchedules port={fx.port} onOpenRun={jest.fn()} />)
  await view.findByText('agentSchedules.loadFailed')
  expect(view.queryByText('agentSchedules.emptyAll')).toBeNull()
  expect(fx.mocks.list).not.toHaveBeenCalled()
  expect(fx.mocks.listLatestOccurrences).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await view.findByText('agentSchedules.emptyAll')
  expect(view.queryByText('agentSchedules.loadFailed')).toBeNull()
  expect(fx.mocks.listAll).toHaveBeenCalledTimes(2)
})

it.each(['global-to-source', 'source-to-global'] as const)('fences a late plan read when switching %s', async direction => {
  const fx = fixture([plan(), plan({ id: 'plan-b', conversationId: 'chat-b', text: 'Other source request' })], [])
  const held = deferred<readonly AgentTaskExecutionPlan[]>()
  const global = direction === 'global-to-source'
  const oldReader = global ? fx.mocks.listAll : fx.mocks.list
  oldReader.mockReturnValueOnce(held.promise)
  const open = jest.fn()
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId={global ? undefined : 'chat-a'} onOpenRun={open} />)
  const signal = oldReader.mock.calls[0][0].signal!
  await view.rerender(<AgentTaskSchedules port={fx.port} conversationId={global ? 'chat-a' : undefined} onOpenRun={open} />)
  await view.findByTestId('agent-task-schedule-plan-a')
  expect(signal.aborted).toBe(true)
  await act(async () => held.resolve([plan({ id: 'late-plan', text: 'Late old page' })]))
  expect(view.queryByText('Late old page')).toBeNull()
  expect(!!view.queryByText('Other source request')).toBe(!global)
})

it.each([
  { planRevision: 2, observedRevision: 1 },
  { planRevision: 1, observedRevision: 2 },
])('hides an unrelated execution before the first claim ($planRevision / $observedRevision)', async ({ planRevision, observedRevision }) => {
  const firstDueAt = DUE + 60_000
  const changed = plan({ text: 'New request', revision: planRevision, firstDueAt, nextDueAt: firstDueAt })
  const other = snapshot(plan({ revision: observedRevision }), { state: 'succeeded' })
  const fx = fixture([changed], [other])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  await view.findByText('New request')
  expect(view.queryByText('agentTasks.status.succeeded')).toBeNull()
  expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  expect(view.getByText('agentSchedules.noOccurrence')).toBeTruthy()
})

it('only relabels undispatched claims in a rollback build and still allows inspection and stopping plans', async () => {
  const once = plan({ repeat: 'once', nextDueAt: null })
  const daily = plan({ id: 'plan-b', nextDueAt: DUE + 86_400_000 })
  const weekly = plan({ id: 'plan-c', repeat: 'weekly', nextDueAt: DUE + 7 * 86_400_000 })
  const fx = fixture([once, daily, weekly], [snapshot(once, { state: 'claimed' }),
    snapshot(daily, { state: 'succeeded' }), snapshot(weekly, { state: 'needs-review', reason: 'missing-run' })])
  const open = jest.fn()
  const view = await render(<AgentTaskSchedules port={{ ...fx.port, newRunsEnabled: false }} conversationId="chat-a" onOpenRun={open} />)
  await view.findByText('agentSchedules.onceConsumed')
  expect(view.getByText('agentSchedules.state.dispatchSuspended')).toBeTruthy()
  expect(view.queryByText('agentSchedules.state.claimed')).toBeNull()
  expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  expect(view.getByText('agentTasks.status.succeeded')).toBeTruthy()
  expect(view.getByText('agentSchedules.state.needs-review')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-b'))
  expect(open).toHaveBeenCalledWith('run-plan-b')
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-c'))
  expect(fx.mocks.setEnabled).toHaveBeenCalledWith('plan-c', 1, false)
})

it('keeps the admitted run accessible after pausing and re-enabling an advanced schedule', async () => {
  const running = plan({ nextDueAt: DUE + 86_400_000 })
  const fx = fixture([running], [snapshot(running, { state: 'running' })]), open = jest.fn()
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  await view.findByText('agentTasks.status.running')
  for (const state of ['disabled', 'enabled']) {
    await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
    await view.findByText('agentSchedules.' + state)
    await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-a'))
  }
  expect(open.mock.calls).toEqual([['run-plan-a'], ['run-plan-a']])
})

it('does not query observations for an empty page or disguise a failed first read as empty', async () => {
  const fx = fixture([], [])
  fx.mocks.list.mockRejectedValueOnce(new Error('Read unavailable'))
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('agentSchedules.loadFailed')
  expect(view.queryByText('agentSchedules.empty')).toBeNull()
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await view.findByText('agentSchedules.empty')
  expect(fx.mocks.listLatestOccurrences).not.toHaveBeenCalled()
})

it.each([
  ['preparation-failed', 'agentTasks.activityState.notExecuted'],
  ['agent-unavailable', 'agentSchedules.reason.agent-unavailable'],
  ['conversation-unavailable', 'agentSchedules.reason.conversation-unavailable'],
  ['conversation-scope-changed', 'agentSchedules.reason.conversation-scope-changed'],
] as const)('shows %s without offering a nonexistent run', async (reason, message) => {
  const value = plan(), latest = snapshot(value, { state: 'failed', reason })
  const fx = fixture([value], [latest]), open = jest.fn()
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  const observation = await view.findByTestId('agent-task-schedule-latest-plan-a')
  expect(within(observation).getByText('agentTasks.status.failed')).toBeTruthy()
  expect(within(observation).getByText(message)).toBeTruthy()
  expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  expect(fx.mocks.setEnabled).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

it.each(['daily', 'weekly'] as const)('keeps the preceding unstarted failure visible during a new %s run only', async repeat => {
  const value = plan({ repeat }), dueAt = DUE + (repeat === 'daily' ? 1 : 7) * 86_400_000
  const previousResult = snapshot(value, { state: 'failed', reason: 'preparation-failed' })
  const current = snapshot(value, { state: 'accepted', dueAt })
  const active = { ...current, claim: { ...current.claim, id: 'next', runId: 'next-run' }, previousResult }
  const fx = fixture([value], [active]), open = jest.fn()
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  await view.findByText('agentSchedules.state.accepted')
  expect(view.getByText('agentSchedules.occurrenceAt: ' + localTime(dueAt))).toBeTruthy()
  const history = ['agentTasks.history', localTime(), 'agentTasks.status.failed', 'agentTasks.activityState.notExecuted'].join(' · ')
  expect(view.getByText(history)).toBeTruthy()
  expect(view.queryByTestId('agent-task-schedule-open-previous-plan-a')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-a'))
  expect(open).toHaveBeenCalledWith('next-run')
  fx.replace([value], [{ ...current, claim: { ...active.claim, state: 'succeeded' } }])
  await act(async () => fx.emit())
  await view.findByText('agentTasks.status.succeeded')
  expect(view.queryByText(history)).toBeNull()
})

it('opens a previous result by its own run ID and removes both records on reset', async () => {
  const value = plan(), previousResult = snapshot(value, { state: 'succeeded', dueAt: DUE - 86_400_000 })
  const current = snapshot(value, { state: 'claimed' })
  const active = { ...current, claim: { ...current.claim, id: 'next', runId: 'reserved' }, previousResult }
  const fx = fixture([value], [active]), open = jest.fn()
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  await view.findByText('agentSchedules.state.claimed')
  expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-schedule-open-previous-plan-a'))
  expect(open).toHaveBeenCalledWith('run-plan-a')
  fx.replace([], [])
  await act(async () => fx.emit())
  await view.findByText('agentSchedules.empty')
  expect(view.queryByText('agentSchedules.state.claimed')).toBeNull()
  expect(view.queryByTestId('agent-task-schedule-open-previous-plan-a')).toBeNull()
})

it.each([true, false])('shows consumed once intent separately from the actual outcome without a rerun toggle (enabled=%s)', async enabled => {
  const value = plan({ repeat: 'once', nextDueAt: null, enabled })
  const fx = fixture([value], [snapshot(value, { state: 'failed' })])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('agentSchedules.onceConsumed')
  expect(view.getByText('agentTasks.status.failed')).toBeTruthy()
  expect(view.queryByText('agentTasks.status.succeeded')).toBeNull()
  expect(view.queryByTestId('agent-task-schedule-toggle-plan-a')).toBeNull()
  expect(view.queryByText(`agentSchedules.nextDue: ${localTime()}`)).toBeNull()
  expect(view.getByTestId('agent-task-schedule-open-plan-a')).toBeTruthy()
  expect(fx.mocks.setEnabled).not.toHaveBeenCalled()
})

it.each(['once', 'daily', 'weekly'] as const)('removes an unclaimed %s plan only after confirmation without starting or toggling it', async repeat => {
  const value = plan({ repeat }), fx = fixture([value], [])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  const button = await view.findByTestId('agent-task-schedule-remove-plan-a')
  await fireEvent.press(button)
  expect(fx.mocks.remove).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(button)
  await view.findByText('agentSchedules.empty')
  expect(mockConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'agentSchedules.removeTitle',
    message: 'agentSchedules.removeMessage', confirmLabel: 'agentSchedules.remove', tone: 'danger' }))
  expect(fx.mocks.remove.mock.calls).toEqual([[value.id, value.revision]])
  expect(fx.mocks.setEnabled).not.toHaveBeenCalled()
  expect(fx.mocks.withdrawClaimedOnce).not.toHaveBeenCalled()
  expect(fx.mocks.create).not.toHaveBeenCalled()
})

it.each(['succeeded', 'failed', 'cancelled'] as const)('removes a %s once plan while keeping neighboring plans and their run links', async state => {
  const value = plan({ repeat: 'once', nextDueAt: null }), other = plan({ id: 'plan-b', text: 'Keep this plan' })
  const fx = fixture([value, other], [snapshot(value, { state }), snapshot(other)]), open = jest.fn()
  mockConfirm.mockResolvedValueOnce(true)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  await fireEvent.press(await view.findByTestId('agent-task-schedule-remove-plan-a'))
  await waitFor(() => expect(view.queryByTestId('agent-task-schedule-plan-a')).toBeNull())
  expect(view.getByText('Keep this plan')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-b'))
  expect(open.mock.calls).toEqual([['run-plan-b']])
  expect(fx.mocks.remove.mock.calls).toEqual([[value.id, value.revision]])
})

it.each(['claimed', 'dispatching', 'accepted', 'running', 'paused', 'awaiting-confirmation', 'needs-review'] as const)(
  'never offers removal while an older plan revision is %s', async state => {
    const value = plan({ revision: 2, nextDueAt: DUE + 86_400_000 })
    const fx = fixture([value], [snapshot({ ...value, revision: 1 }, { state })])
    const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
    await view.findByText(value.text)
    expect(view.queryByTestId('agent-task-schedule-remove-plan-a')).toBeNull()
    expect(fx.mocks.remove).not.toHaveBeenCalled()
  },
)

it.each(['remove', 'toggle'] as const)('requires a fresh read after an unconfirmed %s, including an already-captured handler', async action => {
  const fx = fixture([plan()], []), failure = new Error('Synthetic lost command receipt')
  if (action === 'remove') fx.mocks.remove.mockRejectedValue(failure)
  else fx.mocks.setEnabled.mockRejectedValue(failure)
  mockConfirm.mockResolvedValue(true)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  const press = (await view.findByTestId(`agent-task-schedule-${action}-plan-a`)).props.onPress
  await act(async () => press())
  await view.findByText('agentSchedules.changeFailed')
  await act(async () => press())
  const command = action === 'remove' ? fx.mocks.remove : fx.mocks.setEnabled
  expect(command).toHaveBeenCalledTimes(1)
  expect(view.getByTestId(`agent-task-schedule-${action}-plan-a`)).toBeDisabled()
  if (action === 'remove') fx.replace([], [])
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  if (action === 'remove') await view.findByText('agentSchedules.empty')
  else await waitFor(() => expect(view.queryByText('agentSchedules.changeFailed')).toBeNull())
  expect(command).toHaveBeenCalledTimes(1)
})

it.each(['conversation', 'disabled'] as const)('a %s change aborts removal confirmation and fences its late reply', async change => {
  const fx = fixture([plan()], []), confirm = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirm.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  const press = (await view.findByTestId('agent-task-schedule-remove-plan-a')).props.onPress
  await act(async () => { press(); press() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await view.rerender(<AgentTaskSchedules port={fx.port} conversationId={change === 'conversation' ? 'chat-b' : 'chat-a'}
    disabled={change === 'disabled'} onOpenRun={jest.fn()} />)
  expect(mockConfirm.mock.calls[0][0].signal.aborted).toBe(true)
  await act(async () => confirm.resolve(true))
  expect(fx.mocks.remove).not.toHaveBeenCalled()
})

it('rejects a stale removal revision after confirmation and retains the changed plan until refreshed', async () => {
  const value = plan(), fx = fixture([value], []), confirm = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirm.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  await fireEvent.press(await view.findByTestId('agent-task-schedule-remove-plan-a'))
  fx.replace([{ ...value, revision: 2, text: 'Changed while confirming' }], [])
  await act(async () => fx.emit())
  await view.findByText('Changed while confirming')
  await act(async () => confirm.resolve(true))
  await view.findByText('agentSchedules.changeFailed')
  expect(fx.mocks.remove.mock.calls).toEqual([[value.id, value.revision]])
  expect(view.getByText('Changed while confirming')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await waitFor(() => expect(view.queryByText('agentSchedules.changeFailed')).toBeNull())
})

it.each([true, false])('confirms withdrawal of the exact once claim even while leased (new runs: %s)', async enabled => {
  const value = plan({ repeat: 'once', nextDueAt: null })
  const latest = { ...snapshot(value, { state: 'claimed' }), observationPending: true as const }
  const fx = fixture([value], [latest]), confirm = deferred<boolean>()
  fx.mocks.newRunsEnabled = enabled
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  const button = await view.findByTestId('agent-task-schedule-withdraw-plan-a')
  expect(view.queryByTestId('agent-task-schedule-toggle-plan-a')).toBeNull()
  await fireEvent.press(button)
  expect(fx.mocks.withdrawClaimedOnce).not.toHaveBeenCalled()
  mockConfirm.mockClear().mockReturnValueOnce(confirm.promise)
  const press = button.props.onPress
  await act(async () => { press(); press() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'agentSchedules.withdrawTitle',
    message: 'agentSchedules.withdrawMessage: ' + localTime(), confirmLabel: 'agentSchedules.withdraw', cancelLabel: 'common.cancel', tone: 'danger' }))
  expect(view.getByTestId('agent-task-schedules-refresh')).toBeDisabled()
  await act(async () => confirm.resolve(true))
  await view.findByText('agentSchedules.withdrawn')
  expect(view.queryByTestId('agent-task-schedule-withdraw-plan-a')).toBeNull()
  expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
  expect(fx.mocks.withdrawClaimedOnce.mock.calls).toEqual([[latest.claim]])
  expect(fx.mocks.setEnabled).not.toHaveBeenCalled()
})

it('dismisses withdrawal on a conversation change even if the dialog resolves late', async () => {
  const value = plan({ repeat: 'once', nextDueAt: null })
  const fx = fixture([value], [snapshot(value, { state: 'claimed' })]), confirm = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirm.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  await fireEvent.press(await view.findByTestId('agent-task-schedule-withdraw-plan-a'))
  await view.rerender(<AgentTaskSchedules port={fx.port} conversationId="chat-b" onOpenRun={jest.fn()} />)
  expect(mockConfirm.mock.calls[0][0].signal.aborted).toBe(true)
  await act(async () => confirm.resolve(true))
  expect(fx.mocks.withdrawClaimedOnce).not.toHaveBeenCalled()
  await view.findByText('agentSchedules.empty')
})

it('requires a fresh read after an unconfirmed withdrawal and never targets an admitted run', async () => {
  const value = plan({ repeat: 'once', nextDueAt: null })
  const fx = fixture([value], [snapshot(value, { state: 'claimed' })])
  mockConfirm.mockResolvedValueOnce(true)
  fx.mocks.withdrawClaimedOnce.mockRejectedValueOnce(new Error('Unconfirmed withdrawal'))
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  await fireEvent.press(await view.findByTestId('agent-task-schedule-withdraw-plan-a'))
  await view.findByText('agentSchedules.changeFailed')
  expect(view.getByTestId('agent-task-schedule-withdraw-plan-a')).toBeDisabled()
  fx.replace([value], [snapshot(value, { state: 'accepted' })])
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await view.findByTestId('agent-task-schedule-open-plan-a')
  expect(view.queryByTestId('agent-task-schedule-withdraw-plan-a')).toBeNull()
  expect(fx.mocks.withdrawClaimedOnce).toHaveBeenCalledTimes(1)
})

it('does not offer withdrawal for repeating, replaced, unconsumed, or dispatching occurrences', async () => {
  const once = plan({ repeat: 'once', nextDueAt: null })
  const plans = [plan({ id: 'daily', nextDueAt: DUE + 86_400_000 }), { ...once, id: 'replaced', revision: 2 },
    { ...once, id: 'pending', nextDueAt: DUE }, { ...once, id: 'dispatching' }]
  const fx = fixture(plans, plans.map(row => snapshot({ ...row, revision: 1 }, { state: row.id === 'dispatching' ? 'dispatching' : 'claimed' })))
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  await view.findByText('agentSchedules.state.dispatching')
  expect(view.queryByText('agentSchedules.withdraw')).toBeNull()
})

it('can explicitly re-enable a paused once plan only while its original occurrence is still pending', async () => {
  const value = plan({ repeat: 'once', enabled: false })
  const fx = fixture([value], [])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('agentSchedules.noOccurrence')
  expect(view.queryByText('agentSchedules.onceConsumed')).toBeNull()
  expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  expect(fx.mocks.setEnabled).toHaveBeenCalledWith('plan-a', 1, true)
  await view.findByText('agentSchedules.enabled')
  expect(view.getByText(`agentSchedules.nextDue: ${localTime()}`)).toBeTruthy()
})

it.each([
  { state: 'claimed' as const, reason: null },
  { state: 'dispatching' as const, reason: null },
  { state: 'needs-review' as const, reason: 'launch-unconfirmed' as const },
  { state: 'accepted' as const, reason: 'missing-run' as const },
  { state: 'running' as const, reason: 'run-id-mismatch' as const },
  { state: 'cancelled' as const, reason: 'plan-unavailable' as const },
])('does not turn $state / $reason into evidence that a matching run exists', async ({ state, reason }) => {
  const fx = fixture([plan()], [snapshot(plan(), { state, reason })])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Saved research request')
  expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  if (reason) expect(view.getByText(`agentSchedules.reason.${reason}`)).toBeTruthy()
})

it.each(['daily', 'weekly'] as const)('marks the next %s date on hold across toggles until the missing run settles', async repeat => {
  const nextDueAt = DUE + (repeat === 'daily' ? 1 : 7) * 86_400_000
  const value = plan({ repeat, nextDueAt }), open = jest.fn()
  const fx = fixture([value], [snapshot(value, { state: 'needs-review', reason: 'missing-run' })])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  const deadline = 'agentSchedules.nextDue: ' + localTime(nextDueAt)
  await view.findByText('agentSchedules.reason.missing-run')
  for (const [index, state] of ['enabled', 'disabled', 'enabled'].entries()) {
    if (index) await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
    await view.findByText('agentSchedules.' + state)
    expect(view.getByText(deadline + ' · agentTasks.status.paused')).toBeTruthy()
    expect(view.getByText('agentSchedules.state.needs-review')).toBeTruthy()
    expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  }
  fx.replace([{ ...value, revision: 3 }], [snapshot(value, { state: 'succeeded' })])
  await act(async () => fx.emit())
  await view.findByText('agentTasks.status.succeeded')
  expect(view.getByText(deadline)).toBeTruthy()
  expect(view.queryByText('agentSchedules.state.needs-review')).toBeNull()
  expect(open).not.toHaveBeenCalled()
})

it.each([
  { repeat: 'daily', state: 'paused', settled: 'cancelled' },
  { repeat: 'daily', state: 'awaiting-confirmation', settled: 'succeeded' },
  { repeat: 'weekly', state: 'paused', settled: 'succeeded' },
  { repeat: 'weekly', state: 'awaiting-confirmation', settled: 'failed' },
] as const)('keeps the next $repeat date on hold while the original run is $state', async ({ repeat, state, settled }) => {
  const nextDueAt = DUE + (repeat === 'daily' ? 1 : 7) * 86_400_000
  const value = plan({ repeat, nextDueAt }), open = jest.fn()
  const fx = fixture([value], [snapshot(value, { state })])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  const deadline = 'agentSchedules.nextDue: ' + localTime(nextDueAt)
  await view.findByText('agentTasks.status.' + state)
  expect(view.getByText(deadline + ' · agentTasks.status.paused')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(fx.mocks.observationRecovery.retry).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-a'))
  expect(open).toHaveBeenCalledWith('run-plan-a')
  fx.replace([value], [snapshot(value, { state: settled })])
  await act(async () => fx.emit())
  await view.findByText('agentTasks.status.' + settled)
  expect(view.getByText(deadline)).toBeTruthy()
})

it.each((['daily', 'weekly'] as const).flatMap(repeat =>
  (['paused', 'awaiting-confirmation'] as const).map(state => ({ repeat, state })),
))('keeps a pending $repeat $state stop visible across plan toggles, holding the next date and linking the original run', async ({ repeat, state }) => {
  const nextDueAt = DUE + (repeat === 'daily' ? 1 : 7) * 86_400_000, value = plan({ repeat, nextDueAt }), open = jest.fn()
  const waiting = snapshot(value, { state })
  const fx = fixture([value], [waiting])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  const deadline = 'agentSchedules.nextDue: ' + localTime(nextDueAt)
  await view.findByText('agentTasks.status.' + state)
  fx.replace([value], [{ ...waiting, cancellationPending: true }])
  await act(async () => fx.emit())
  expect(view.getByText('agentTasks.cancelling')).toBeTruthy()
  if (state === 'awaiting-confirmation') expect(view.queryByText('agentTasks.status.awaiting-confirmation')).toBeNull()
  expect(view.getByText(deadline + ' · agentTasks.status.paused')).toBeTruthy()
  for (const [index, status] of ['disabled', 'enabled'].entries()) {
    await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
    await view.findByText('agentSchedules.' + status)
    expect(fx.mocks.setEnabled).toHaveBeenNthCalledWith(index + 1, value.id, value.revision + index, index === 1)
    expect(view.getByText('agentTasks.cancelling')).toBeTruthy()
    expect(view.getByText(deadline + ' · agentTasks.status.paused')).toBeTruthy()
    await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-a'))
    expect(open).toHaveBeenLastCalledWith(waiting.claim.runId)
  }
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(fx.mocks.observationRecovery.retry).not.toHaveBeenCalled()
  fx.replace([{ ...value, revision: 3 }], [snapshot(value, { state: 'cancelled' })])
  await act(async () => fx.emit())
  await view.findByText('agentTasks.status.cancelled')
  expect(view.queryByText('agentTasks.cancelling')).toBeNull()
  expect(view.getByText(deadline)).toBeTruthy()
})

it('asks the owner to review only visible uncertain runs on an explicit refresh, never on reads or events', async () => {
  const plans = [plan(), plan({ id: 'confirmed' }), plan({ id: 'pending' }), plan({ id: 'edited', revision: 2 })]
  const uncertain = snapshot(plans[0], { state: 'needs-review', reason: 'missing-run' })
  const fx = fixture(plans, [uncertain, snapshot(plans[1]), { ...snapshot(plans[2], { state: 'needs-review' }), observationPending: true },
    snapshot({ ...plans[3], revision: 1 }, { state: 'needs-review' })])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('agentSchedules.reason.missing-run')
  const recovery = fx.mocks.observationRecovery
  await act(async () => fx.emit())
  expect(recovery.retry).not.toHaveBeenCalled()
  recovery.retry.mockImplementationOnce(async () => {
    fx.replace(plans, [snapshot(plans[0], { state: 'succeeded' })])
    fx.emit()
  })
  const press = view.getByTestId('agent-task-schedules-refresh').props.onPress
  await act(async () => { press(); press() })
  expect(recovery.retry).toHaveBeenCalledTimes(1)
  expect(recovery.retry).toHaveBeenCalledWith([uncertain.claim], fx.mocks.list.mock.calls[0][0].signal)
  await view.findByText('agentTasks.status.succeeded')
  expect(view.queryByText('agentSchedules.reason.missing-run')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(recovery.retry).toHaveBeenCalledTimes(1)
})

it.each([
  ['running', 'agentTasks.status.running'],
  ['accepted', 'agentSchedules.state.accepted'],
] as const)('shows an unconfirmed execution instead of %s, without losing its history link', async (state, status) => {
  const row = snapshot(plan(), { state }), open = jest.fn()
  const fx = fixture([plan()], [row])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  await view.findByText(status)
  fx.replace([plan()], [{ ...row, executionUnconfirmed: true }])
  await act(async () => fx.emit())
  expect(view.getByText('agentSchedules.state.needs-review')).toBeTruthy()
  expect(view.getByText('agentSchedules.nextDue: ' + localTime() + ' · agentTasks.status.paused')).toBeTruthy()
  expect(view.queryByText(status)).toBeNull()
  expect(view.queryByText('agentTasks.status.failed')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(fx.mocks.observationRecovery.retry).toHaveBeenCalledWith([row.claim], fx.mocks.list.mock.calls[0][0].signal)
  await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-a'))
  expect(open).toHaveBeenCalledWith(row.claim.runId)
  fx.replace([plan()], [snapshot(plan(), { state: 'paused' })])
  await act(async () => fx.emit())
  await view.findByText('agentTasks.status.paused')
  expect(view.queryByText('agentSchedules.state.needs-review')).toBeNull()
})

it('marks only unsettled cached observations stale on foreground return without waiting on or queuing a storage read', async () => {
  const values = [plan(), plan({ id: 'settled' })]
  const settled = snapshot(values[1], { state: 'succeeded' })
  const fx = fixture(values, [snapshot(values[0], { state: 'running' }), settled])
  const view = await render(<AgentTaskSchedules port={fx.port} onOpenRun={() => {}} />)
  await view.findByText('agentTasks.status.running')
  const returning = fx.mocks.subscribe.mock.calls[0][1]
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
  const late = deferred<readonly AgentTaskScheduleLatestOccurrence[]>()
  fx.mocks.listLatestOccurrences.mockImplementationOnce(() => late.promise)
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await waitFor(() => expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(2))
  await act(async () => returning?.())
  const open = () => within(view.getByTestId('agent-task-schedule-latest-plan-a'))
  expect(open().getByText('agentSchedules.stale')).toBeTruthy()
  expect(within(view.getByTestId('agent-task-schedule-latest-settled')).queryByText('agentSchedules.stale')).toBeNull()
  await act(async () => late.resolve([snapshot(values[0], { state: 'paused' }), settled]))
  expect(open().getByText('agentSchedules.stale')).toBeTruthy()
  expect(open().getByText('agentTasks.status.running')).toBeTruthy()
  expect(fx.mocks.listAll).toHaveBeenCalledTimes(2)
  expect(fx.mocks.observationRecovery.retry).not.toHaveBeenCalled()
  fx.replace(values, [snapshot(values[0], { state: 'failed' }), settled])
  await act(async () => fx.emit())
  await view.findByText('agentTasks.status.failed')
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
  expect(fx.mocks.listAll).toHaveBeenCalledTimes(3)
  await view.unmount()
  await act(async () => returning?.())
  expect(fx.mocks.listAll).toHaveBeenCalledTimes(3)
})

it('distinguishes readable stale results from a failed list read while startup recovery belongs to the root', async () => {
  const fx = fixture([plan()], [snapshot(plan(), { state: 'running' })])
  const recovery = fx.mocks.observationRecovery
  recovery.needed.mockReturnValue(true)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('agentSchedules.stale')
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(2)
  expect(view.getByText('agentTasks.status.running')).toBeTruthy()
  expect(view.getByText('agentSchedules.stale')).toBeTruthy()
  expect(view.queryByText('agentSchedules.loadFailed')).toBeNull()
  fx.replace([plan()], [{ ...snapshot(plan(), { state: 'running' }), observationPending: true }])
  recovery.needed.mockReturnValue(false)
  await act(async () => fx.emit())
  expect(view.getByText('agentSchedules.stale')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(recovery.retry).toHaveBeenCalledTimes(1)
  fx.replace([plan()], [snapshot(plan(), { state: 'succeeded' })])
  await act(async () => fx.emit())
  await view.findByText('agentTasks.status.succeeded')
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
})

it('keeps failed observations stale across reads until explicit refresh reconciles the same run', async () => {
  const fx = fixture(), open = jest.fn(), applying = deferred<void>()
  const recovery = fx.mocks.observationRecovery
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={open} />)
  await view.findByText('agentSchedules.state.accepted')
  recovery.needed.mockReturnValue(true)
  await act(async () => fx.emit())
  await view.findByText('agentSchedules.stale')
  expect(view.getByTestId('agent-task-schedule-toggle-plan-a')).toBeEnabled()
  expect(recovery.retry).not.toHaveBeenCalled()

  recovery.retry.mockImplementationOnce(async () => {
    await applying.promise
    fx.replace([plan()], [snapshot(plan(), { state: 'failed' })])
    recovery.needed.mockReturnValue(false)
    fx.emit()
  })
  const press = view.getByTestId('agent-task-schedules-refresh').props.onPress
  await act(async () => { press(); press() })
  expect(recovery.retry).toHaveBeenCalledTimes(1)
  expect(fx.mocks.list).toHaveBeenCalledTimes(2)
  expect(view.getByText('agentSchedules.state.accepted')).toBeTruthy()
  await act(async () => applying.resolve())
  await view.findByText('agentTasks.status.failed')
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
  expect(fx.mocks.list).toHaveBeenCalledTimes(3)
  await fireEvent.press(view.getByTestId('agent-task-schedule-open-plan-a'))
  expect(open).toHaveBeenCalledWith('run-plan-a')
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(recovery.retry).toHaveBeenCalledTimes(1)
})

it('publishes committed results while explicit recovery is still preparing the next plan', async () => {
  const plans = [plan(), plan({ id: 'plan-b', text: 'Slower plan' })]
  const fx = fixture(plans, []), next = deferred<void>()
  const recovery = fx.mocks.observationRecovery
  recovery.needed.mockReturnValue(true)
  recovery.retry.mockImplementationOnce(async () => {
    const failed = snapshot(plans[0], { state: 'failed', reason: 'preparation-failed' })
    fx.replace(plans, [failed, snapshot(plans[1], { state: 'claimed' })])
    fx.emit()
    await next.promise
    fx.replace(plans, [failed, snapshot(plans[1], { state: 'succeeded' })])
    recovery.needed.mockReturnValue(false)
  })
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={jest.fn()} />)
  await view.findByText('agentSchedules.stale')
  const refresh = view.getByTestId('agent-task-schedules-refresh').props.onPress
  await act(async () => refresh())
  expect(view.queryByText('agentTasks.status.failed')).toBeTruthy()
  expect(view.getByText('agentTasks.activityState.notExecuted')).toBeTruthy()
  expect(view.queryByTestId('agent-task-schedule-open-plan-a')).toBeNull()
  expect(view.getByText('agentSchedules.state.claimed')).toBeTruthy()
  expect(view.getByTestId('agent-task-schedules-refresh')).toBeDisabled()
  await act(async () => refresh())
  expect(recovery.retry).toHaveBeenCalledTimes(1)
  await act(async () => next.resolve())
  await view.findByText('agentTasks.status.succeeded')
  expect(view.getByTestId('agent-task-schedules-refresh')).toBeEnabled()
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
})

it('does not loop on another observation failure or publish a late retry into a different conversation', async () => {
  const fx = fixture(), recovery = fx.mocks.observationRecovery
  const late = deferred<void>()
  recovery.needed.mockReturnValue(true)
  recovery.retry.mockImplementationOnce(async () => { fx.emit(); throw new Error('Still unavailable') })
    .mockImplementationOnce(() => late.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('agentSchedules.stale')
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(view.getByText('agentSchedules.stale')).toBeTruthy()
  expect(view.getByText('agentSchedules.state.accepted')).toBeTruthy()
  expect(recovery.retry).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  expect(recovery.retry).toHaveBeenCalledTimes(2)
  const current = fixture([plan({ id: 'other', conversationId: 'chat-b', text: 'Other plan' })], [])
  await view.rerender(<AgentTaskSchedules port={current.port} conversationId="chat-b" onOpenRun={() => {}} />)
  await view.findByText('Other plan')
  await act(async () => late.resolve())
  expect(fx.mocks.list).toHaveBeenCalledTimes(2)
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
  expect(view.queryByText('agentSchedules.state.accepted')).toBeNull()
})

it.each(['list', 'latest'] as const)('retains the whole last page after a failed %s refresh, then recovers explicitly', async stage => {
  const fx = fixture()
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Saved research request')
  const changed = plan({ text: 'Changed request', revision: 2 })
  fx.replace([changed], [snapshot(changed, { state: 'succeeded' })])
  if (stage === 'list') fx.mocks.list.mockRejectedValueOnce(new Error('List unavailable'))
  else fx.mocks.listLatestOccurrences.mockRejectedValueOnce(new Error('Observations unavailable'))
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await view.findByText('agentSchedules.stale')
  expect(view.getByText('Saved research request')).toBeTruthy()
  expect(view.getByText('agentSchedules.state.accepted')).toBeTruthy()
  expect(view.queryByText('Changed request')).toBeNull()
  expect(view.queryByText('agentTasks.status.succeeded')).toBeNull()
  expect(view.getByTestId('agent-task-schedule-toggle-plan-a')).toBeDisabled()
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await view.findByText('Changed request')
  expect(view.getByText('agentTasks.status.succeeded')).toBeTruthy()
  expect(view.queryByText('agentSchedules.stale')).toBeNull()
})

it.each(['list', 'latest'] as const)('aborts and fences a late %s result after the conversation changes', async stage => {
  const oldPlan = plan(), newPlan = plan({ id: 'plan-b', conversationId: 'chat-b', text: 'Other conversation' })
  const fx = fixture([oldPlan, newPlan], [snapshot(oldPlan), snapshot(newPlan)])
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Saved research request')
  const latePlans = deferred<readonly AgentTaskExecutionPlan[]>(), lateLatest = deferred<readonly AgentTaskScheduleOccurrenceSnapshot[]>()
  if (stage === 'list') fx.mocks.list.mockImplementationOnce(() => latePlans.promise)
  else fx.mocks.listLatestOccurrences.mockImplementationOnce(() => lateLatest.promise)
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  if (stage === 'latest') await waitFor(() => expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(2))
  const signal = fx.mocks.list.mock.calls[1][0].signal!
  await view.rerender(<AgentTaskSchedules port={fx.port} conversationId="chat-b" onOpenRun={() => {}} />)
  expect(view.queryByText('Saved research request')).toBeNull()
  await view.findByText('Other conversation')
  expect(signal.aborted).toBe(true)
  await act(async () => { latePlans.resolve([oldPlan]); lateLatest.resolve([snapshot(oldPlan, { state: 'failed' })]) })
  expect(view.queryByText('Saved research request')).toBeNull()
  expect(view.queryByText('agentTasks.status.failed')).toBeNull()
  expect(fx.unsubscribe).toHaveBeenCalledTimes(1)
})

it('fences a replaced port before an abort-ignoring first read can publish records', async () => {
  const old = fixture(), current = fixture([plan({ text: 'New owner' })])
  const late = deferred<readonly AgentTaskExecutionPlan[]>()
  old.mocks.list.mockImplementationOnce(() => late.promise)
  const view = await render(<AgentTaskSchedules port={old.port} conversationId="chat-a" onOpenRun={() => {}} />)
  const signal = old.mocks.list.mock.calls[0][0].signal!
  await view.rerender(<AgentTaskSchedules port={current.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('New owner')
  await act(async () => late.resolve([plan()]))
  expect(signal.aborted).toBe(true)
  expect(view.queryByText('Saved research request')).toBeNull()
  expect(old.mocks.listLatestOccurrences).not.toHaveBeenCalled()
})

it.each(['blur', 'disabled'] as const)('pauses reads on %s and ignores late observations while preserving same-source records', async pause => {
  const fx = fixture()
  let disabled = false
  const element = () => <AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} disabled={disabled} />
  const view = await render(element())
  await view.findByText('Saved research request')
  const late = deferred<readonly AgentTaskScheduleOccurrenceSnapshot[]>()
  fx.mocks.listLatestOccurrences.mockImplementationOnce(() => late.promise)
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await waitFor(() => expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(2))
  const signal = fx.mocks.listLatestOccurrences.mock.calls[1][0].signal!
  const oldListener = fx.mocks.subscribe.mock.calls[0][0]
  if (pause === 'blur') mockFocused = false
  else disabled = true
  await view.rerender(element())
  expect(signal.aborted).toBe(true)
  expect(view.getByText('Saved research request')).toBeTruthy()
  await act(async () => { void oldListener(); late.resolve([snapshot(plan(), { state: 'failed' })]) })
  expect(view.queryByText('agentTasks.status.failed')).toBeNull()
  expect(fx.mocks.list).toHaveBeenCalledTimes(2)
  const button = view.getByTestId('agent-task-schedule-toggle-plan-a')
  await act(async () => button.props.onPress())
  expect(fx.mocks.setEnabled).not.toHaveBeenCalled()
  fx.replace([plan({ text: 'Fresh after focus' })], [snapshot(plan(), { state: 'running' })])
  mockFocused = true; disabled = false
  await view.rerender(element())
  await view.findByText('Fresh after focus')
  expect(view.getByText('agentTasks.status.running')).toBeTruthy()
  expect(fx.mocks.list).toHaveBeenCalledTimes(3)
})

it('coalesces subscription bursts and serializes an in-flight refresh into one trailing read', async () => {
  const fx = fixture(), initial = deferred<readonly AgentTaskExecutionPlan[]>()
  fx.mocks.list.mockImplementationOnce(() => initial.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await act(async () => { for (let index = 0; index < 10; index++) fx.emit() })
  expect(fx.mocks.list).toHaveBeenCalledTimes(1)
  await act(async () => initial.resolve([plan({ text: 'Discarded pre-refresh read' })]))
  await view.findByText('Saved research request')
  expect(view.queryByText('Discarded pre-refresh read')).toBeNull()
  expect(fx.mocks.list).toHaveBeenCalledTimes(2)
  expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(1)
  await act(async () => { for (let index = 0; index < 10; index++) fx.emit() })
  await waitFor(() => expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(2))
  expect(fx.mocks.list).toHaveBeenCalledTimes(3)
})

it('submits the rendered CAS revision once, blocks other commands, and uses the acknowledged revision next', async () => {
  const second = plan({ id: 'plan-b', text: 'Second plan' })
  const fx = fixture([plan(), second]), change = deferred<AgentTaskExecutionPlan>()
  fx.mocks.setEnabled.mockImplementationOnce(() => change.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Saved research request')
  const press = view.getByTestId('agent-task-schedule-toggle-plan-a').props.onPress
  const pressOther = view.getByTestId('agent-task-schedule-toggle-plan-b').props.onPress
  await act(async () => { press(); press(); pressOther() })
  expect(fx.mocks.setEnabled).toHaveBeenCalledTimes(1)
  expect(fx.mocks.setEnabled).toHaveBeenLastCalledWith('plan-a', 1, false)
  expect(view.getByTestId('agent-task-schedule-toggle-plan-b')).toBeDisabled()
  const receipt = plan({ enabled: false, revision: 2 })
  fx.replace([receipt, second])
  await act(async () => change.resolve(receipt))
  await waitFor(() => expect(view.getByTestId('agent-task-schedule-toggle-plan-a')).toBeEnabled())
  expect(within(view.getByTestId('agent-task-schedule-plan-a')).getByText('agentSchedules.disabled')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  expect(fx.mocks.setEnabled).toHaveBeenLastCalledWith('plan-a', 2, true)
})

it('does not let a read begun before a command receipt restore the old revision or occurrence', async () => {
  const fx = fixture(), change = deferred<AgentTaskExecutionPlan>(), late = deferred<readonly AgentTaskScheduleOccurrenceSnapshot[]>()
  fx.mocks.setEnabled.mockImplementationOnce(() => change.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Saved research request')
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  fx.mocks.listLatestOccurrences.mockImplementationOnce(() => late.promise)
  await act(async () => fx.emit())
  await waitFor(() => expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(2))
  const receipt = plan({ enabled: false, revision: 2 })
  fx.replace([receipt], [snapshot(receipt, { state: 'running' })])
  await act(async () => change.resolve(receipt))
  expect(view.getByText('agentSchedules.disabled')).toBeTruthy()
  await act(async () => late.resolve([snapshot(plan(), { state: 'failed' })]))
  await view.findByText('agentTasks.status.running')
  expect(view.queryByText('agentTasks.status.failed')).toBeNull()
  await waitFor(() => expect(view.getByTestId('agent-task-schedule-toggle-plan-a')).toBeEnabled())
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  expect(fx.mocks.setEnabled).toHaveBeenLastCalledWith('plan-a', 2, true)
})

it('keeps a newer persisted revision if an older command receipt arrives afterwards', async () => {
  const fx = fixture(), change = deferred<AgentTaskExecutionPlan>()
  fx.mocks.setEnabled.mockImplementationOnce(() => change.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Saved research request')
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  const newer = plan({ revision: 3, enabled: true, text: 'Newer revision' })
  fx.replace([newer])
  await act(async () => fx.emit())
  await view.findByText('Newer revision')
  await act(async () => change.resolve(plan({ revision: 2, enabled: false })))
  await waitFor(() => expect(view.getByTestId('agent-task-schedule-toggle-plan-a')).toBeEnabled())
  expect(view.getByText('Newer revision')).toBeTruthy()
  expect(view.getByText('agentSchedules.enabled')).toBeTruthy()
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  expect(fx.mocks.setEnabled).toHaveBeenLastCalledWith('plan-a', 3, false)
})

it('an old owner command cannot alter a new source or release its separate pending command', async () => {
  const old = fixture(), currentPlan = plan({ id: 'plan-b', conversationId: 'chat-b', text: 'Current owner' })
  const current = fixture([currentPlan], [snapshot(currentPlan)])
  const oldChange = deferred<AgentTaskExecutionPlan>(), newChange = deferred<AgentTaskExecutionPlan>()
  old.mocks.setEnabled.mockImplementationOnce(() => oldChange.promise)
  current.mocks.setEnabled.mockImplementationOnce(() => newChange.promise)
  const view = await render(<AgentTaskSchedules port={old.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Saved research request')
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  await view.rerender(<AgentTaskSchedules port={current.port} conversationId="chat-b" onOpenRun={() => {}} />)
  await view.findByText('Current owner')
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-b'))
  await act(async () => oldChange.resolve(plan({ revision: 2, enabled: false })))
  expect(view.getByTestId('agent-task-schedule-toggle-plan-b')).toBeDisabled()
  expect(view.queryByText('Saved research request')).toBeNull()
  expect(view.queryByText('agentSchedules.disabled')).toBeNull()
  expect(current.mocks.setEnabled).toHaveBeenCalledTimes(1)
  const receipt = { ...currentPlan, revision: 2, enabled: false }
  current.replace([receipt])
  await act(async () => newChange.resolve(receipt))
  await waitFor(() => expect(view.getByTestId('agent-task-schedule-toggle-plan-b')).toBeEnabled())
  expect(view.getByText('agentSchedules.disabled')).toBeTruthy()
})

it('keeps an unconfirmed change visible until a fresh read confirms the state, without silently retrying', async () => {
  const fx = fixture(), change = deferred<AgentTaskExecutionPlan>(), oldRead = deferred<readonly AgentTaskScheduleOccurrenceSnapshot[]>()
  fx.mocks.setEnabled.mockImplementationOnce(() => change.promise)
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Saved research request')
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  fx.mocks.listLatestOccurrences.mockImplementationOnce(() => oldRead.promise)
  await act(async () => fx.emit())
  await waitFor(() => expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(2))
  await act(async () => change.reject(new Error('Acknowledgement unavailable')))
  await view.findByText('agentSchedules.changeFailed')
  await act(async () => oldRead.resolve([snapshot()]))
  expect(view.getByText('agentSchedules.changeFailed')).toBeTruthy()
  expect(view.getByText('Saved research request')).toBeTruthy()
  expect(view.getByTestId('agent-task-schedule-toggle-plan-a')).toBeDisabled()
  expect(fx.mocks.setEnabled).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  await waitFor(() => expect(view.queryByText('agentSchedules.changeFailed')).toBeNull())
  await fireEvent.press(view.getByTestId('agent-task-schedule-toggle-plan-a'))
  expect(fx.mocks.setEnabled).toHaveBeenCalledTimes(2)
})

it('uses an exclusive last-visible cursor and fetches observations only for the displayed page', async () => {
  const plans = Array.from({ length: 21 }, (_, index) => plan({ id: `plan-${String(index + 1).padStart(2, '0')}`, text: `Request ${index + 1}` }))
  const fx = fixture(plans, plans.map(value => snapshot(value)))
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />)
  await view.findByText('Request 20')
  expect(view.queryByText('Request 21')).toBeNull()
  expect(fx.mocks.listLatestOccurrences.mock.calls[0][0].planIds).toEqual(plans.slice(0, 20).map(row => row.id))
  await fireEvent.press(view.getByTestId('agent-task-schedules-next'))
  await view.findByText('Request 21')
  expect(view.queryByText('Request 20')).toBeNull()
  expect(fx.mocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ afterId: 'plan-20', limit: 21 }))
  expect(fx.mocks.listLatestOccurrences).toHaveBeenLastCalledWith(expect.objectContaining({ planIds: ['plan-21'] }))
  expect(view.queryByTestId('agent-task-schedules-next')).toBeNull()
  await fireEvent.press(view.getByTestId('agent-task-schedules-first'))
  await view.findByText('Request 1')
  expect(fx.mocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ afterId: undefined }))
})

it.each([
  { scope: 'source', change: 'remove' },
  { scope: 'global', change: 'remove' },
  { scope: 'source', change: 'refresh' },
  { scope: 'global', change: 'refresh' },
] as const)('keeps the first-page return path when the $scope tail page becomes empty after $change', async ({ scope, change }) => {
  const plans = Array.from({ length: 21 }, (_, index) => plan({ id: `plan-${String(index + 1).padStart(2, '0')}`,
    text: `Request ${index + 1}`, conversationId: scope === 'global' && index % 2 ? 'chat-b' : 'chat-a' }))
  const fx = fixture(plans, []), open = jest.fn()
  const view = await render(<AgentTaskSchedules port={fx.port} conversationId={scope === 'source' ? 'chat-a' : undefined} onOpenRun={open} />)
  await view.findByText('Request 20')
  await fireEvent.press(view.getByTestId('agent-task-schedules-next'))
  await view.findByText('Request 21')
  if (change === 'remove') {
    mockConfirm.mockResolvedValueOnce(true)
    await fireEvent.press(view.getByTestId('agent-task-schedule-remove-plan-21'))
  } else {
    fx.replace(plans.slice(0, 20), [])
    await fireEvent.press(view.getByTestId('agent-task-schedules-refresh'))
  }
  await view.findByText('agentSchedules.emptyPage')
  expect(view.queryByText('agentSchedules.empty')).toBeNull()
  expect(view.queryByText('agentSchedules.emptyAll')).toBeNull()
  expect(view.queryByText('Request 21')).toBeNull()
  await waitFor(() => expect(view.getByTestId('agent-task-schedules-first')).toBeEnabled())
  await fireEvent.press(view.getByTestId('agent-task-schedules-first'))
  await view.findByText('Request 20')
  for (const value of plans.slice(0, 20)) expect(view.getByText(value.text)).toBeTruthy()
  expect(view.queryByText('agentSchedules.emptyPage')).toBeNull()
  const reader = scope === 'global' ? fx.mocks.listAll : fx.mocks.list
  expect(reader).toHaveBeenLastCalledWith(expect.objectContaining({ afterId: undefined, limit: 21 }))
  expect(fx.mocks.remove.mock.calls).toEqual(change === 'remove' ? [['plan-21', 1]] : [])
  expect(fx.mocks.newPlanId).not.toHaveBeenCalled(); expect(fx.mocks.create).not.toHaveBeenCalled()
  expect(fx.mocks.setEnabled).not.toHaveBeenCalled(); expect(fx.mocks.withdrawClaimedOnce).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

it('updates saved-zone date labels after a language change without reloading plans', async () => {
  const fx = fixture()
  const element = () => <AgentTaskSchedules port={fx.port} conversationId="chat-a" onOpenRun={() => {}} />
  const view = await render(element())
  await view.findByText('Saved research request')
  for (const language of ['en', 'zh-CN', 'ja']) {
    mockLanguage = language
    await view.rerender(element())
    expect(view.getByText(`agentSchedules.nextDue: ${localTime(DUE, language)}`)).toBeTruthy()
    expect(view.getByText(`agentSchedules.occurrenceAt: ${localTime(DUE, language)}`)).toBeTruthy()
  }
  expect(fx.mocks.list).toHaveBeenCalledTimes(1)
  expect(fx.mocks.listLatestOccurrences).toHaveBeenCalledTimes(1)
  expect(fx.mocks.setEnabled).not.toHaveBeenCalled()
})
