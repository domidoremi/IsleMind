/** @jest-environment jsdom */
import { act, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { useAppTheme } from '@/hooks/useAppTheme'
import { getColors } from '@/theme/colors'
import type { Message } from '@/types/chatContracts'
import { MessageBubble } from './MessageBubble'

jest.mock('react-native', () => require('react-native-web'))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string) => key, i18n: { language: 'en' },
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: (select: (state: { settings: { hapticsEnabled: boolean } }) => unknown) => select({ settings: { hapticsEnabled: false } }),
}))
jest.mock('@/store/chatStreamingStore', () => ({
  useChatStreamingStore: require('zustand').create(() => ({ streamingText: new Map(), streamingTraces: new Map() })),
  mergeMessageWithStreamingTraceSnapshot: (message: Message) => message,
}))
jest.mock('react-native-gesture-handler', () => {
  const gesture = () => {
    const chain: Record<string, () => unknown> = {}
    for (const key of ['runOnJS', 'enabled', 'maxDuration', 'minDuration', 'maxDistance', 'onEnd']) chain[key] = () => chain
    return chain
  }
  return { Gesture: { Tap: gesture, LongPress: gesture, Exclusive: jest.fn() }, GestureDetector: ({ children }: { children: ReactNode }) => children }
})
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { createAnimatedComponent: (component: unknown) => component },
  Easing: require('react-native').Easing,
  useSharedValue: (value: number) => require('react').useRef({ value }).current,
  useAnimatedStyle: (worklet: () => unknown) => worklet(),
  cancelAnimation: jest.fn(),
}))
jest.mock('@/components/ui/AppText', () => ({ Text: require('react-native').Text, AppFontContext: require('react').createContext(undefined) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({ ProviderBrandIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({
  IslePressable: require('@/components/ui/isle/Pressable').IslePressable, ISLE_MIN_TOUCH_TARGET: 44,
}))
jest.mock('./MessageContent', () => ({ MessageContent: () => null }))
jest.mock('./MessageSources', () => ({ MessageSources: () => null }))
jest.mock('./MessageActivityTimeline', () => ({ MessageActivityTimeline: () => null }))
jest.mock('./theme-surfaces/ChatThemeSurfaces', () => ({ MessageBubbleThemeSurface: ({ children }: { children: ReactNode }) => children }))
jest.mock('@/modules/conversations', () => ({
  ...jest.requireActual('@/modules/conversations/application/responseLifecycle'),
  ...jest.requireActual('@/modules/conversations/application/messageUsageExecution'),
  safeResponseLifecycleTraceSummary: () => undefined,
}))

it.each(['minimal', 'animal-island-ui'] as const)('supports message selection with the actual %s Web checkbox', async family => {
  jest.mocked(useAppTheme).mockReturnValue({
    colors: getColors('light', family), canonicalThemeId: family, mode: 'light',
  } as ReturnType<typeof useAppTheme>)
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const message: Message = { id: 'selected-message', role: 'user', status: 'done', content: 'Synthetic message', timestamp: 1 }
  const onToggle = jest.fn()
  const onAncestorKeyDown = jest.fn()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  function Bubble({ currentMessage = message, multiSelectActive = true }: { currentMessage?: Message; multiSelectActive?: boolean }) {
    const [selected, setSelected] = useState(false)
    return <div onKeyDown={onAncestorKeyDown}>
      <MessageBubble
        conversationId="chat" message={currentMessage} index={0} motion="none" viewportHeight={800}
        multiSelectActive={multiSelectActive} selected={selected}
        onToggleSelected={value => { onToggle(value); setSelected(current => !current) }}
      />
    </div>
  }
  const checkbox = () => {
    const element = container.querySelector<HTMLElement>('[role="checkbox"][aria-label="messageBubble.toggleMessageSelection"]')
    if (!element) throw new Error('Missing message checkbox')
    return element
  }
  const key = async (value: string, repeat = false, prevented = false) => {
    const element = checkbox()
    const event = new KeyboardEvent('keydown', { key: value, repeat, bubbles: true, cancelable: true })
    if (prevented) event.preventDefault()
    await act(async () => {
      element.focus()
      element.dispatchEvent(event)
      element.dispatchEvent(new KeyboardEvent('keyup', { key: value, bubbles: true }))
    })
    return event
  }
  try {
    await act(async () => { root.render(<Bubble />) })
    expect(checkbox().getAttribute('aria-checked')).toBe('false')
    for (const value of [' ', 'Spacebar']) {
      const selectEvent = await key(value)
      expect(checkbox().getAttribute('aria-checked')).toBe('true')
      expect(selectEvent.defaultPrevented).toBe(true)
      const deselectEvent = await key(value)
      expect(checkbox().getAttribute('aria-checked')).toBe('false')
      expect(deselectEvent.defaultPrevented).toBe(true)
    }
    expect(onToggle).toHaveBeenCalledTimes(4)
    expect(onToggle.mock.calls.every(([value]) => value === message)).toBe(true)
    expect(onAncestorKeyDown).not.toHaveBeenCalled()
    for (const value of [' ', 'Spacebar']) expect((await key(value, true)).defaultPrevented).toBe(true)
    expect(onAncestorKeyDown).not.toHaveBeenCalled()
    for (const value of [' ', 'Spacebar']) await key(value, false, true)
    expect((await key('x')).defaultPrevented).toBe(false)
    expect(onAncestorKeyDown).toHaveBeenCalledTimes(3)
    expect(onToggle).toHaveBeenCalledTimes(4)
    expect(checkbox().getAttribute('aria-checked')).toBe('false')
    await key('Enter')
    expect(checkbox().getAttribute('aria-checked')).toBe('true')
    expect(onToggle).toHaveBeenCalledTimes(5)
    await act(async () => { checkbox().click() })
    expect(checkbox().getAttribute('aria-checked')).toBe('false')
    expect(onToggle).toHaveBeenCalledTimes(6)
    const updatedMessage: Message = { ...message, content: 'Updated message' }
    await act(async () => { root.render(<Bubble currentMessage={updatedMessage} />) })
    await key(' ')
    expect(onToggle).toHaveBeenCalledTimes(7)
    expect(onToggle.mock.calls[6][0]).toBe(updatedMessage)
    await act(async () => { checkbox().click() })
    expect(checkbox().getAttribute('aria-checked')).toBe('false')
    expect(onToggle).toHaveBeenCalledTimes(8)
    expect(onToggle.mock.calls[7][0]).toBe(updatedMessage)
    await act(async () => { root.render(<Bubble multiSelectActive={false} />) })
    expect(container.querySelector('[role="checkbox"]')).toBeNull()
    expect(onToggle).toHaveBeenCalledTimes(8)
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})
