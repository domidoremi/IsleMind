/** @jest-environment jsdom */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ConversationRenameDrafts } from './ConversationRenameDrafts'
import { ConversationRow } from './ConversationRow'

jest.mock('react-native', () => require('react-native-web'))
jest.mock('react-native-reanimated', () => ({ Easing: require('react-native').Easing }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('expo-router', () => ({ router: {} }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ useNavigationTrigger: () => ({ active: false }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/isle', () => ({ IslePressable: require('react-native').Pressable, useIsleDialog: () => ({}) }))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }),
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'reduced' }))
jest.mock('@/store/chatStore', () => ({ useChatStore: jest.fn() }))

it('focuses a new rename but leaves focus on search when its draft returns after a refresh', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const conversation = { id: 'notes', title: 'Notes', updatedAt: 1, preview: '' }
  const actions = 'messageBubble.actions: Notes'
  const render = (visible: boolean) => act(async () => {
    root.render(<ConversationRenameDrafts>
      <input type="search" />
      {visible && <ConversationRow conversation={conversation} index={0} themeId="minimal" now={1} />}
    </ConversationRenameDrafts>)
  })
  const button = (label: string) => {
    const element = container.querySelector<HTMLElement>(`[role="button"][aria-label="${label}"]`)
    if (!element) throw new Error(`Missing button: ${label}`)
    return element
  }
  const click = (label: string) => act(async () => {
    const element = button(label)
    element.focus()
    element.click()
  })
  const editor = () => container.querySelector<HTMLInputElement>('input[aria-label="conversation.renameAccessibilityLabel"]')
  try {
    await render(true)
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await click(actions)
    await click('conversation.rename')
    const input = editor()!
    expect(document.activeElement).toBe(input)
    await act(async () => {
      input.setRangeText('Revised notes', 0, input.value.length)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      search.focus()
    })
    expect(document.activeElement).toBe(search)
    await render(false)
    expect(editor()).toBeNull()
    await render(true)
    expect(editor()?.value).toBe('Revised notes')
    expect(document.activeElement).toBe(search)
    await click('common.cancel')
    expect(editor()).toBeNull()
    expect(document.activeElement).toBe(button(actions))
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})
