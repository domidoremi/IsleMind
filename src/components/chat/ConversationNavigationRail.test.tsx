import { render } from '@testing-library/react-native'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@/i18n/resources/en.json'
import type { Message } from '@/types/chatContracts'
import { ConversationNavigationRail } from './ConversationNavigationRail'
import { buildAssistantNavigationItems } from './messageListNavigation'

jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/isle', () => ({ ISLE_MIN_TOUCH_TARGET: 44, IslePressable: require('react-native').Pressable }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'reduced' }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { canonicalThemeId: 'minimal', colors, design: colors.design }
} }))

let mockViewportWidth = 1280
jest.mock('@/presentation/layout/WorkspaceViewport', () => ({ useWorkspaceViewport: () => ({ width: mockViewportWidth, height: 900, fontScale: 1 }) }))

it('reports one visible paragraph on the wide rail and the compact accessibility control', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const reply: Message = { id: 'reply', role: 'assistant', content: 'Visible paragraph.', status: 'done', timestamp: 1 }
  const withTool = { ...reply, responseText: '<islemind_tool_call>Private one.\n\nPrivate two.</islemind_tool_call>\n\nVisible paragraph.' }
  const items = buildAssistantNavigationItems([withTool, { ...reply, id: 'next' }])
  const label = i18n.t('chat.conversationNavigationPositionAccessibilityLabel', { current: 1, total: 2, paragraphs: 1 })
  const view = () => <I18nextProvider i18n={i18n}>
    <ConversationNavigationRail items={items} activeIndex={0} topOffset={0} bottomOffset={0}
      onSelect={jest.fn()} onInteractionStart={jest.fn()} onInteractionEnd={jest.fn()} />
  </I18nextProvider>
  const screen = await render(view())
  expect(screen.getByRole('adjustable', { name: label })).toBeTruthy()
  expect(screen.getByText(i18n.t('chat.paragraphCountShort', { count: 1 }))).toBeTruthy()

  mockViewportWidth = 360
  await screen.rerender(view())
  expect(screen.getByRole('button', { name: label })).toBeTruthy()
})
