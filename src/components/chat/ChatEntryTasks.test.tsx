import { fireEvent, render } from '@testing-library/react-native'
import { ChatEntryTasks } from './ChatEntryTasks'
import { CHAT_PRESENTATION_CATALOG } from '@/presentation/features/chat/chatPresentationCatalog'
import type { CanonicalThemeId } from '@/types/settingsContracts'

let mockFamily: CanonicalThemeId = 'minimal'
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors('light', mockFamily), canonicalThemeId: mockFamily,
}) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({
  ISLE_MIN_TOUCH_TARGET: 44,
  IslePressable: require('react-native').Pressable,
  IsleButton: ({ label, ...props }: any) => {
    const { Pressable: MockPressable, Text } = require('react-native')
    return <MockPressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></MockPressable>
  },
}))

function props() {
  return {
    title: 'Start with an idea',
    ready: false, hasProvider: false, draftPresence: 'empty' as const,
    onStarter: jest.fn(), onConfigure: jest.fn(),
  }
}
beforeEach(() => { mockFamily = 'minimal' })

it('fills only the selected starter in one tap once a model is ready', async () => {
  const input = props()
  const screen = await render(<ChatEntryTasks {...input} ready />)
  expect(screen.getAllByRole('button')).toHaveLength(3)
  for (const button of screen.getAllByRole('button')) expect(button).toHaveStyle({ minHeight: 44 })
  expect(input.onStarter).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByTestId('chat-entry-task-draft'))
  expect(input.onStarter).toHaveBeenCalledTimes(1)
  expect(input.onStarter).toHaveBeenCalledWith(CHAT_PRESENTATION_CATALOG.starters.find(starter => starter.id === 'draft'))
  expect(input.onConfigure).not.toHaveBeenCalled()
})

it('keeps starter actions out of reach while restoring or writing a draft across themes', async () => {
  const input = props()
  const screen = await render(<ChatEntryTasks {...input} ready draftPresence="loading" />)
  expect(screen.queryByTestId('chat-entry-task-choices')).toBeNull()
  for (const family of ['monet', 'material', 'liquid-glass', 'animal-island-ui'] as const) {
    mockFamily = family
    await screen.rerender(<ChatEntryTasks {...input} ready draftPresence="draft" />)
    expect(screen.queryByTestId('chat-entry-workspace')).toBeNull()
    await screen.rerender(<ChatEntryTasks {...input} ready composing />)
    expect(screen.queryByTestId('chat-entry-workspace')).toBeNull()
  }
  await screen.rerender(<ChatEntryTasks {...input} ready />)
  expect(screen.getByTestId('chat-entry-task-choices')).toBeVisible()
  expect(input.onStarter).not.toHaveBeenCalled()
})

it('offers the appropriate recovery action only when there is no ready model', async () => {
  const input = props()
  const screen = await render(<ChatEntryTasks {...input} ready />)
  expect(screen.queryByTestId('chat-entry-connection')).toBeNull()
  expect(screen.queryByText('chat.syncModelsBeforeChat')).toBeNull()
  expect(screen.queryByText('settingsUx.startHint')).toBeNull()
  await screen.rerender(<ChatEntryTasks {...input} />)
  expect(screen.getByText('settingsUx.startHint')).toBeVisible()
  expect(screen.getByTestId('chat-entry-connection')).toHaveTextContent('settingsUx.addConnection')
  expect(screen.getByTestId('chat-entry-connection')).toHaveStyle({ alignSelf: 'center' })
  expect(screen.queryByTestId('chat-entry-task-choices')).toBeNull()
  await screen.rerender(<ChatEntryTasks {...input} hasProvider />)
  expect(screen.getByText('chat.syncModelsBeforeChat')).toBeVisible()
  expect(screen.queryByText('settingsUx.startHint')).toBeNull()
  expect(screen.getByTestId('chat-entry-connection')).toHaveTextContent('settings.providerManagement')
  await fireEvent.press(screen.getByTestId('chat-entry-connection'))
  expect(input.onConfigure).toHaveBeenCalledTimes(1)
  expect(input.onStarter).not.toHaveBeenCalled()
})

it('keeps the connection action without the first-use instructions when composing or restoring a draft', async () => {
  const input = props()
  const screen = await render(<ChatEntryTasks {...input} composing />)
  expect(screen.queryByText('settingsUx.startHint')).toBeNull()
  expect(screen.getByTestId('chat-entry-connection')).toBeVisible()
  await screen.rerender(<ChatEntryTasks {...input} showIntroDescription={false} />)
  expect(screen.queryByText('settingsUx.startHint')).toBeNull()
  expect(screen.getByTestId('chat-entry-connection')).toBeVisible()
  for (const draftPresence of ['loading', 'draft'] as const) {
    await screen.rerender(<ChatEntryTasks {...input} hasProvider draftPresence={draftPresence} />)
    expect(screen.queryByText('chat.syncModelsBeforeChat')).toBeNull()
    expect(screen.getByTestId('chat-entry-connection')).toBeVisible()
  }
})
