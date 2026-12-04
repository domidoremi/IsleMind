import { useState, type Ref } from 'react'
import { fireEvent, render } from '@testing-library/react-native'
import { Platform, type PressableProps, type View } from 'react-native'
import { getColors } from '@/theme/colors'
import { ProviderModelSourceFilter } from '../ProviderModelSourceFilter'

const sources = [
  { id: 'supplier-a', name: 'Supplier A', models: ['model-a'] },
  { id: 'supplier-b', name: 'Supplier B', models: ['model-b'] },
]
const triggerId = 'provider-model-source-filter'
const colors = getColors('light', 'minimal')

function mockWebFocus() {
  const body = {}, outside = {}
  const ownerDocument = { body, activeElement: body }
  const option = { ownerDocument }
  const trigger = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = trigger }) }
  return { body, option, outside, ownerDocument, trigger }
}

let mockFocus: ReturnType<typeof mockWebFocus>
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({
  ISLE_MIN_TOUCH_TARGET: 44,
  IslePressable: ({ ref, ...props }: PressableProps & { ref?: Ref<View> }) => {
    const { useImperativeHandle, useLayoutEffect } = require('react') as typeof import('react')
    const { Pressable } = require('react-native') as typeof import('react-native')
    const { ownerDocument, body, option, trigger } = mockFocus
    useImperativeHandle(ref, () => trigger as unknown as View, [trigger])
    useLayoutEffect(() => () => {
      if (props.accessibilityLabel === 'Supplier A' && ownerDocument.activeElement === option) ownerDocument.activeElement = body
    }, [props.accessibilityLabel, body, option, ownerDocument])
    return <Pressable {...props} />
  },
}))

function Filter({ onSelect }: { onSelect: () => void }) {
  const [sourceId, setSourceId] = useState<string | null>(null)
  return <ProviderModelSourceFilter sources={sources} selectedSourceId={sourceId} onSelect={id => { setSourceId(id); onSelect() }} colors={colors} />
}

afterEach(() => jest.restoreAllMocks())

it.each([
  { name: 'keyboard selection', initialFocus: 'option', nextFocus: 'trigger' },
  { name: 'selection that hands off focus', initialFocus: 'option', nextFocus: 'outside' },
  { name: 'pointer selection without focus', initialFocus: 'body', nextFocus: 'body' },
] as const)('closes after $name without losing or stealing Web focus', async ({ initialFocus, nextFocus }) => {
  jest.replaceProperty(Platform, 'OS', 'web')
  mockFocus = mockWebFocus()
  const { ownerDocument, trigger, option, outside } = mockFocus
  const screen = await render(<Filter onSelect={() => { if (nextFocus === 'outside') ownerDocument.activeElement = outside }} />)
  await fireEvent.press(screen.getByTestId(triggerId))
  ownerDocument.activeElement = mockFocus[initialFocus]
  await fireEvent(screen.getByRole('button', { name: 'Supplier A' }), 'press', initialFocus === 'option'
    ? { target: option, currentTarget: ownerDocument, key: 'Enter' }
    : { target: option, currentTarget: option, nativeEvent: { type: 'click', detail: 1 } })
  expect(screen.queryByTestId('provider-model-source-options')).toBeNull()
  expect(screen.getByTestId(triggerId)).toHaveAccessibleName('providerSettings.modelSource: Supplier A')
  expect(ownerDocument.activeElement).toBe(mockFocus[nextFocus])
  expect(trigger.focus).toHaveBeenCalledTimes(nextFocus === 'trigger' ? 1 : 0)
})
