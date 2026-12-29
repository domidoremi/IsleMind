import { act, fireEvent, render } from '@testing-library/react-native'
import { AppState, type AppStateStatus } from 'react-native'
import { createAgentTaskPlans, type AgentTaskPlan } from '@/modules/tasks'
import { AgentTaskPlans } from './AgentTaskPlans'

jest.mock('@/modules/tasks', () => jest.requireActual('@/modules/tasks/application/agentTaskPlans'))
jest.mock('expo-router', () => ({ useFocusEffect: (effect: () => void) => require('react').useEffect(effect, [effect]) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('./agentRunPresentation', () => ({ agentRunDateLabel: String }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: {
  design: { semantic: { typography: {} } }, ui: { section: {}, tone: { warning: {} } },
} }) }))
jest.mock('@/components/ui/AppText', () => ({ Text: require('react-native').Text }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput } = require('react-native')
  return {
    IsleButton: ({ label, ...props }: { label: string }) => <Pressable {...props}><Text>{label}</Text></Pressable>,
    IsleInput: TextInput, IslePressable: Pressable, IsleSelect: () => null,
  }
})

const start = new Date(2027, 0, 1, 10).getTime()
const reminder = { id: 'one', conversationId: 'chat', text: 'Review notes', dueAt: start + 60_000, repeat: 'once' } as const
const originalState = AppState.currentState
beforeEach(() => {
  jest.useFakeTimers({ now: start })
  AppState.currentState = 'active'
})
afterEach(() => {
  AppState.currentState = originalState
  jest.restoreAllMocks()
  jest.useRealTimers()
})

function fixture(items: AgentTaskPlan[]) {
  const plans = createAgentTaskPlans({
    now: () => Date.now(), createId: () => 'new', read: async () => [...items],
    write: async rows => { items = rows }, remove: async () => { items = [] },
  })
  const onLoad = jest.fn(() => true)
  const screen = (text: string) => <AgentTaskPlans plans={plans} conversationId="chat" text={text} disabled={false} onLoad={onLoad} />
  return { plans, onLoad, screen }
}

it('refreshes the folded reminder at due time and does not load or overwrite text without an explicit press', async () => {
  const { screen, onLoad, plans } = fixture([reminder])
  const ui = await render(screen(' '))
  expect(ui.getByText('taskPlans.next')).toBeTruthy()
  await act(async () => { jest.advanceTimersByTime(60_000) })
  expect(ui.getByText('taskPlans.due')).toBeTruthy()
  await act(async () => { jest.advanceTimersByTime(60_000) })
  expect(ui.getByText('taskPlans.missed')).toBeTruthy()
  await fireEvent.press(ui.getByTestId('task-plans-toggle'))
  expect(ui.getByText('taskPlans.clearDraft')).toBeTruthy()
  await fireEvent.press(ui.getByText('taskPlans.load'))
  expect(onLoad).not.toHaveBeenCalled()
  await ui.rerender(screen(''))
  await fireEvent.press(ui.getByText('taskPlans.load'))
  expect(onLoad).toHaveBeenCalledWith(reminder.text)
  expect(await plans.list('chat')).toEqual([])
})

it('saves only future local reminders and allows cancelling before the scheduled time', async () => {
  const { screen, plans, onLoad } = fixture([])
  const ui = await render(screen('Review notes'))
  await fireEvent.press(ui.getByTestId('task-plans-toggle'))
  await fireEvent.changeText(ui.getByTestId('task-plan-time'), '2027-01-01 10:00')
  await fireEvent.press(ui.getByTestId('task-plan-save'))
  expect(ui.getByText('taskPlans.invalidTime')).toBeTruthy()
  await fireEvent.changeText(ui.getByTestId('task-plan-time'), '2027-01-01 10:01')
  await fireEvent.press(ui.getByTestId('task-plan-save'))
  expect(await plans.list('chat')).toEqual([{ ...reminder, id: 'new' }])
  expect(ui.queryByText('taskPlans.load')).toBeNull()
  await fireEvent.press(ui.getByText('taskPlans.cancel'))
  expect(await plans.list('chat')).toEqual([])
  expect(onLoad).not.toHaveBeenCalled()
})

it('stops the timer in the background and shows a missed reminder on return', async () => {
  const listeners = new Set<(state: AppStateStatus) => void>()
  jest.spyOn(AppState, 'addEventListener').mockImplementation((event, listener) => {
    if (event === 'change') listeners.add(listener)
    return { remove: () => { listeners.delete(listener) } }
  })
  function change(state: AppStateStatus) {
    AppState.currentState = state
    listeners.forEach(listener => listener(state))
  }
  const { screen, onLoad } = fixture([reminder])
  const ui = await render(screen(''))
  await act(async () => { change('background'); jest.advanceTimersByTime(120_000) })
  expect(ui.getByText('taskPlans.next')).toBeTruthy()
  await act(async () => { change('active') })
  expect(ui.getByText('taskPlans.missed')).toBeTruthy()
  expect(onLoad).not.toHaveBeenCalled()
})

it('does not consume a reminder when the editor refuses a late load', async () => {
  const { screen, plans, onLoad } = fixture([reminder])
  onLoad.mockReturnValue(false)
  jest.setSystemTime(reminder.dueAt)
  const ui = await render(screen(''))
  await fireEvent.press(ui.getByTestId('task-plans-toggle'))
  await fireEvent.press(ui.getByText('taskPlans.load'))
  expect(ui.getByText('taskPlans.changeFailed')).toBeTruthy()
  expect(await plans.list('chat')).toEqual([reminder])
})
