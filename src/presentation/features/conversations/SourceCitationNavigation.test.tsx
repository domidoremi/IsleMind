import { act, fireEvent, render, within } from '@testing-library/react-native'
import { Platform } from 'react-native'
import type { MessageCitation } from '@/types/contextContracts'
import { SourceCitationNavigation } from './SourceCitationNavigation'

jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { index: number }) =>
  key === 'source.citation' ? 'Captured section ' + values?.index : key }) }))
jest.mock('@/components/ui/isle', () => ({ IslePressable: require('react-native').Pressable }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
const mockFocus = { restore: jest.fn(), cancel: jest.fn() }
jest.mock('@/hooks/useAccessibilityFocus', () => ({ useAccessibilityFocus: () => mockFocus }))

const citations: MessageCitation[] = [
  { id: 'a', type: 'knowledge', title: 'First source' },
  { id: 'b', type: 'memory', title: 'Second source' },
]

it.each([false, true])('distinguishes same-titled sections when switching captured sources (wide: %s)', async wide => {
  const rows = [{ ...citations[0], chunkIndex: 8 }, { ...citations[0], id: 'earlier', chunkIndex: 0 }]
  const onSelect = jest.fn()
  const screen = await render(<SourceCitationNavigation citations={rows} selectedId="a" wide={wide} onSelect={onSelect} />)
  if (!wide) await fireEvent.press(screen.getByTestId('source-citation-picker'))
  expect(within(screen.getByTestId('source-citation-0')).getByText('source.knowledge · Captured section 9')).toBeVisible()
  const earlier = screen.getByRole('button', { name: '2. First source · Captured section 1' })
  expect(within(earlier).getByText('source.knowledge · Captured section 1')).toBeVisible()
  await fireEvent.press(earlier)
  expect(onSelect.mock.calls).toEqual([['earlier']])
})

it('marks the explicit source as selected without changing it on repeated activation', async () => {
  const onSelect = jest.fn()
  const screen = await render(<SourceCitationNavigation citations={citations} selectedId="b" wide={false} onSelect={onSelect} />)
  await fireEvent.press(screen.getByTestId('source-citation-picker'))
  expect(screen.getByTestId('source-citation-1').props.accessibilityState.selected).toBe(true)
  expect(screen.getByTestId('source-citation-0').props.accessibilityState.selected).toBe(false)
  await fireEvent.press(screen.getByTestId('source-citation-1'))
  expect(onSelect).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByTestId('source-citation-picker'))
  await fireEvent.press(screen.getByTestId('source-citation-0'))
  expect(onSelect).toHaveBeenCalledWith('a')
})

it('does not select a missing or ambiguous identity and disables duplicate source choices', async () => {
  const onSelect = jest.fn()
  const rows = [...citations, { ...citations[0], title: 'Duplicate identity' }]
  const screen = await render(<SourceCitationNavigation citations={rows} selectedId="a" wide={false} onSelect={onSelect} />)
  await fireEvent.press(screen.getByTestId('source-citation-picker'))
  expect(screen.getByTestId('source-citation-0')).toBeDisabled()
  expect(screen.getByTestId('source-citation-2')).toBeDisabled()
  expect(screen.getByTestId('source-citation-0').props.accessibilityState.selected).toBe(false)
  await fireEvent.press(screen.getByTestId('source-citation-0'))
  expect(onSelect).not.toHaveBeenCalled()
  await screen.rerender(<SourceCitationNavigation citations={rows} selectedId="missing" wide={false} onSelect={onSelect} />)
  await fireEvent.press(screen.getByTestId('source-citation-picker'))
  expect(screen.getByTestId('source-citation-1').props.accessibilityState.selected).toBe(false)
})

it('keeps the same picker list and choices when the compact controls become a persistent rail', async () => {
  const screen = await render(<SourceCitationNavigation citations={citations} selectedId="b" wide={false} onSelect={jest.fn()} />)
  const nav = screen.getByTestId('source-citation-navigation')
  const list = screen.getByTestId('source-citation-list', { includeHiddenElements: true })
  expect(list).toHaveStyle({ display: 'none' })
  await fireEvent.press(screen.getByTestId('source-citation-picker'))
  const choice = screen.getByTestId('source-citation-1')
  await screen.rerender(<SourceCitationNavigation citations={citations} selectedId="b" wide onSelect={jest.fn()} />)
  expect(screen.getByTestId('source-citation-navigation')).toBe(nav)
  expect(screen.getByTestId('source-citation-list')).toBe(list)
  expect(list).toHaveStyle({ display: 'flex' })
  expect(screen.getByTestId('source-citation-1')).toBe(choice)
  expect(choice).toHaveStyle({ width: '100%', minHeight: 56 })
  await fireEvent(choice, 'focus')
  expect(choice).toHaveStyle({ borderColor: require('@/theme/colors').getColors('light', 'minimal').ui.semantic.control.focus })
})

it('opens the picker without changing the source and advances only to a unique next identity', async () => {
  const onSelect = jest.fn()
  const rows = [citations[0], { ...citations[1], id: 'duplicate' }, { ...citations[1], id: 'duplicate' }, citations[1]]
  const screen = await render(<SourceCitationNavigation citations={rows} selectedId="a" wide={false} onSelect={onSelect} />)
  expect(screen.getByTestId('source-citation-previous')).toBeDisabled()
  await fireEvent.press(screen.getByTestId('source-citation-picker'))
  expect(onSelect).not.toHaveBeenCalled()
  expect(screen.getByTestId('source-citation-1')).toBeDisabled()
  await fireEvent.press(screen.getByTestId('source-citation-next'))
  expect(onSelect).toHaveBeenCalledTimes(1)
  expect(onSelect).toHaveBeenCalledWith('b')
  expect(screen.getByTestId('source-citation-picker').props.accessibilityState.expanded).toBe(false)
})

it.each([false, true])('restores Android accessibility focus only when a selected row is hidden (wide: %s)', async wide => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const restore = mockFocus.restore.mockClear()
  const onSelect = jest.fn()
  try {
    const screen = await render(<SourceCitationNavigation citations={citations} selectedId="a" wide={wide} onSelect={onSelect} />)
    if (!wide) await fireEvent.press(screen.getByTestId('source-citation-picker'))
    await fireEvent.press(screen.getByTestId('source-citation-1'))
    expect(onSelect.mock.calls).toEqual([['b']])
    expect(screen.getByTestId('source-citation-picker')).toHaveProp('accessibilityState', expect.objectContaining({ expanded: wide }))
    expect(restore).toHaveBeenCalledTimes(wide ? 0 : 1)
    if (!wide) expect(restore.mock.calls[0][0]).toHaveProperty('props.testID', 'source-citation-picker')
  } finally {
    platform.restore()
  }
})

it.each([false, true])('does not take Web focus from another control (focus moved: %s)', async moved => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const restore = mockFocus.restore.mockClear()
  const body = {}
  const host = { body, activeElement: body }
  const origin = { ownerDocument: host, contains: (element: unknown) => element === origin }
  host.activeElement = origin
  const onSelect = jest.fn(() => { host.activeElement = moved ? {} : body })
  try {
    const screen = await render(<SourceCitationNavigation citations={citations} selectedId="a" wide={false} onSelect={onSelect} />)
    await fireEvent.press(screen.getByTestId('source-citation-picker'))
    await fireEvent.press(screen.getByTestId('source-citation-1'), { currentTarget: origin })
    expect(onSelect.mock.calls).toEqual([['b']])
    expect(screen.queryByTestId('source-citation-1')).toBeNull()
    expect(restore).toHaveBeenCalledTimes(moved ? 0 : 1)
    if (!moved) expect(restore.mock.calls[0][0]).toHaveProperty('props.testID', 'source-citation-picker')
  } finally {
    platform.restore()
  }
})

it('cancels a pending selection-reveal frame when the navigation is removed', async () => {
  const cancel = jest.spyOn(globalThis, 'cancelAnimationFrame')
  const screen = await render(<SourceCitationNavigation citations={citations} selectedId="b" wide onSelect={jest.fn()} />)
  await act(() => screen.unmount())
  expect(cancel).toHaveBeenCalled()
  cancel.mockRestore()
})
