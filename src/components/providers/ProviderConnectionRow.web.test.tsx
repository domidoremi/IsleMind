/** @jest-environment jsdom */
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useAppTheme } from '@/hooks/useAppTheme'
import { getColors } from '@/theme/colors'
import { ProviderConnectionRow } from './ProviderConnectionRow'

jest.mock('react-native', () => require('react-native-web'))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: () => false }))
jest.mock('@/components/ui/AppText', () => ({ Text: require('react-native').Text }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({
  IslePressable: require('@/components/ui/isle/Pressable').IslePressable,
}))
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { createAnimatedComponent: (component: unknown) => component },
  Easing: require('react-native').Easing,
  useSharedValue: (value: number) => require('react').useRef({ value }).current,
  useAnimatedStyle: (worklet: () => unknown) => worklet(),
  cancelAnimation: jest.fn(),
}))

it.each(['minimal', 'animal-island-ui'] as const)('supports batch selection with the actual %s Web checkbox', async family => {
  jest.mocked(useAppTheme).mockReturnValue({
    colors: getColors('light', family), canonicalThemeId: family, mode: 'light',
  } as ReturnType<typeof useAppTheme>)
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const onToggle = jest.fn()
  const onOpen = jest.fn()
  const onEdit = jest.fn()
  function Row({ batchMode = true }: { batchMode?: boolean }) {
    const [selected, setSelected] = useState(false)
    return <ProviderConnectionRow
      id="connection" name="Connection" endpoint="https://connection.invalid/v1"
      stateLabel="Disabled" modelsLabel="2 models" selectLabel="Select connection" editLabel="Edit connection"
      enabled={false} featured={false} selected={selected} batchMode={batchMode} expanded={false}
      onToggleSelected={() => { onToggle(); setSelected(current => !current) }} onOpen={onOpen} onEdit={onEdit}
    />
  }
  const checkbox = () => {
    const element = container.querySelector<HTMLElement>('[role="checkbox"][aria-label="Select connection"]')
    if (!element) throw new Error('Missing connection checkbox')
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
    await act(async () => { root.render(<Row />) })
    expect(checkbox().getAttribute('aria-checked')).toBe('false')
    expect((await key(' ')).defaultPrevented).toBe(true)
    expect(checkbox().getAttribute('aria-checked')).toBe('true')
    expect(onToggle).toHaveBeenCalledTimes(1)
    await key(' ', true)
    await key(' ', false, true)
    expect(onToggle).toHaveBeenCalledTimes(1)
    await key('Spacebar')
    expect(checkbox().getAttribute('aria-checked')).toBe('false')
    await key('Enter')
    expect(checkbox().getAttribute('aria-checked')).toBe('true')
    await act(async () => { checkbox().click() })
    expect(checkbox().getAttribute('aria-checked')).toBe('false')
    expect(onToggle).toHaveBeenCalledTimes(4)
    expect(onOpen).not.toHaveBeenCalled()
    expect(onEdit).not.toHaveBeenCalled()
    await act(async () => { root.render(<Row batchMode={false} />) })
    expect(container.querySelector('[role="checkbox"]')).toBeNull()
    const edit = container.querySelector<HTMLElement>('[aria-label="Edit connection"]')
    if (!edit) throw new Error('Missing edit action')
    await act(async () => { edit.click() })
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledTimes(4)
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})
