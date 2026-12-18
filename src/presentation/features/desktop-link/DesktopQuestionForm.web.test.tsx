/** @jest-environment jsdom */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { useAppTheme } from '@/hooks/useAppTheme'
import { getColors } from '@/theme/colors'
import { IsleThemeProvider } from '@/components/ui/isle/IsleThemeProvider'
import type { QuestionRequestedEvent } from '@/modules/desktop-link'
import { DesktopQuestionForm } from './DesktopQuestionForm'

jest.mock('react-native', () => require('react-native-web'))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: () => false }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn() }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
jest.mock('@/components/ui/AppText', () => ({
  Text: require('react-native').Text,
  TextInput: require('react-native').TextInput,
  AppFontContext: require('react').createContext(undefined),
  AppTextThemeContext: require('react').createContext(undefined),
}))
jest.mock('@/components/ui/isle', () => ({
  IsleButton: require('@/components/ui/isle/Controls').IsleButton,
  IsleInput: () => null,
  IsleSelect: () => null,
}))
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { createAnimatedComponent: (component: unknown) => component },
  Easing: require('react-native').Easing,
  useSharedValue: (value: number) => require('react').useRef({ value }).current,
  useAnimatedStyle: (worklet: () => unknown) => worklet(),
  cancelAnimation: jest.fn(),
}))

const question: QuestionRequestedEvent = {
  questionId: 'question-1', schemaRevision: '1', prompt: 'Choose extras',
  fields: [{ fieldId: 'extras', label: 'Extras', required: true, input: { multiSelect: {
    options: [{ optionId: 'first', label: 'First' }, { optionId: 'second', label: 'Second' }],
    maxSelections: 1,
  } } }],
}

it.each(['minimal', 'animal-island-ui'] as const)('supports checkbox keyboard selection in the actual %s Web controls', async family => {
  const colors = getColors('light', family)
  jest.mocked(useAppTheme).mockReturnValue({
    colors, canonicalThemeId: family, mode: 'light', isDark: false,
  } as ReturnType<typeof useAppTheme>)
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const onAnswer = jest.fn()
  const tree = (disabled = false) => <IsleThemeProvider>
    <DesktopQuestionForm question={question} disabled={disabled} onAnswer={onAnswer} />
  </IsleThemeProvider>
  const choice = (label: string) => {
    const element = container.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${label}"]`)
    if (!element) throw new Error(`Missing ${label} checkbox`)
    return element
  }
  const key = async (element: HTMLElement, value: string, repeat = false) => {
    const event = new KeyboardEvent('keydown', { key: value, repeat, bubbles: true, cancelable: true })
    await act(async () => {
      element.focus()
      element.dispatchEvent(event)
      element.dispatchEvent(new KeyboardEvent('keyup', { key: value, bubbles: true }))
    })
    return event
  }
  try {
    await act(async () => { root.render(tree()) })
    expect(choice('First').getAttribute('aria-checked')).toBe('false')
    expect((await key(choice('First'), ' ')).defaultPrevented).toBe(true)
    expect(choice('First').getAttribute('aria-checked')).toBe('true')
    expect(choice('Second').getAttribute('aria-disabled')).toBe('true')
    await key(choice('First'), ' ', true)
    expect(choice('First').getAttribute('aria-checked')).toBe('true')
    await key(choice('Second'), ' ')
    expect(choice('Second').getAttribute('aria-checked')).toBe('false')
    await key(choice('First'), 'Spacebar')
    expect(choice('First').getAttribute('aria-checked')).toBe('false')
    await key(choice('Second'), 'Enter')
    expect(choice('Second').getAttribute('aria-checked')).toBe('true')
    const submit = container.querySelector<HTMLElement>('[aria-label="desktopAgent.answer"]')
    if (!submit) throw new Error('Missing answer action')
    await act(async () => { submit.click() })
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith([{ fieldId: 'extras', value: { value: { optionIds: { values: ['second'] } } } }])
    await act(async () => { root.render(tree(true)) })
    await key(choice('Second'), ' ')
    expect(choice('Second').getAttribute('aria-checked')).toBe('true')
    expect(onAnswer).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})
