import { fireEvent, render } from '@testing-library/react-native'
import { ChatPersistentHeader } from './ChatPersistentHeader'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS } from '@/types/settingsContracts'
import { WorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ useNavigationTrigger: (trigger: unknown) => ({ trigger, active: false, running: false }) }))
jest.mock('@/components/navigation/AnimatedNavigationIcon', () => ({ AnimatedNavigationIcon: () => null }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('./theme-surfaces/ChatThemeSurfaces', () => ({ ChatChromeThemeSurface: require('react-native').View }))
jest.mock('@/components/ui/isle', () => ({ ISLE_MIN_TOUCH_TARGET: 44, IsleOverlayPressable: require('react-native').Pressable }))

it.each(CANONICAL_THEME_IDS)('names an empty model control in %s without implying that a model is available', async family => {
  const open = jest.fn()
  const view = await render(<ChatPersistentHeader themeId={family} colors={getColors('light', family)}
    title="" subtitle="New conversation" modelAccessibilityLabel="Model: "
    leadingGlyph="conversation" leadingLabel="History" onLeadingPress={jest.fn()} onModelPress={open}
    onNewConversation={jest.fn()} onSettings={jest.fn()} />)
  expect(view.getByTestId('chat-model-title')).toHaveTextContent('chat.selectModel')
  expect(view.queryByLabelText('chat.findInChat.open')).toBeNull()
  const button = view.getByTestId('chat-model-control')
  expect(button.props.accessibilityLabel).toBe('chat.model: chat.selectModel')
  await fireEvent.press(button)
  expect(open).toHaveBeenCalledTimes(1)
})

it('keeps a real model name and its reviewed accessibility description', async () => {
  const view = await render(<ChatPersistentHeader themeId="minimal" colors={getColors('light', 'minimal')}
    title="Selected model" modelAccessibilityLabel="Selected model from a local provider"
    leadingGlyph="conversation" leadingLabel="History" onLeadingPress={jest.fn()} onModelPress={jest.fn()}
    onNewConversation={jest.fn()} onSettings={jest.fn()} />)
  expect(view.getByTestId('chat-model-title')).toHaveTextContent('Selected model')
  expect(view.getByTestId('chat-model-control').props.accessibilityLabel).toBe('Selected model from a local provider')
})

it.each(CANONICAL_THEME_IDS)('retains model and action nodes when %s reflows for width and system text size', async family => {
  const model = jest.fn(), history = jest.fn(), create = jest.fn(), settings = jest.fn(), capacity = jest.fn(), search = jest.fn()
  const title = 'Native Route · 长名称的模型连接'
  const header = (width: number, fontScale: number) => <WorkspaceViewport value={{ width, height: 800, scale: 1, fontScale }}>
    <ChatPersistentHeader themeId={family} colors={getColors('dark', family)} title={title} subtitle="Retained conversation"
      modelAccessibilityLabel={`${title}, available`} leadingGlyph="conversation" leadingLabel="History"
      onLeadingPress={history} onModelPress={model} onNewConversation={create} onSettings={settings} onContextCapacity={capacity} onSearch={search} />
  </WorkspaceViewport>
  const view = await render(header(900, 1))
  const identity = view.getByTestId('chat-model-control')
  const actions = ['History', 'chat.findInChat.open', 'chat.contextCapacity.openLabel', 'chat.newConversation', 'settings.title']
  const nodes = actions.map(label => view.getByLabelText(label))
  for (const [width, fontScale] of [[320, 1], [393, 1.6], [900, 1]]) {
    await view.rerender(header(width, fontScale))
    expect(view.getByTestId('chat-model-control')).toBe(identity)
    expect(identity.props.accessibilityLabel).toBe(`${title}, available`)
    expect(view.getByTestId('chat-model-title')).toHaveTextContent(title)
    await fireEvent.press(identity)
    for (const [index, label] of actions.entries()) {
      expect(view.getAllByLabelText(label)).toHaveLength(1)
      expect(view.getByLabelText(label)).toBe(nodes[index])
      await fireEvent.press(nodes[index])
    }
  }
  for (const callback of [model, history, create, settings, capacity, search]) expect(callback).toHaveBeenCalledTimes(3)
})
