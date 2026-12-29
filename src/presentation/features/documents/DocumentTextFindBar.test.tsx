import { Platform } from 'react-native'
import { act, fireEvent, render } from '@testing-library/react-native'
import { DocumentTextFindBar } from './DocumentTextFindBar'

jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { current: number; count: number }) => key === 'documents.findCount' ? `${values?.current} / ${values?.count}` : key,
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/AppText', () => ({ Text: require('react-native').Text, TextInput: require('react-native').TextInput }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text } = require('react-native')
  return { IsleButton: ({ label, ...props }: { label: string }) => <Pressable {...props}><Text>{label}</Text></Pressable> }
})

afterEach(() => jest.restoreAllMocks())

type Screen = Awaited<ReturnType<typeof render>>
function pressHandler(screen: Screen, id: string): () => void {
  let fiber = screen.getByTestId(id).unstable_fiber
  while (fiber !== null) {
    const props: unknown = fiber.memoizedProps
    if (props && typeof props === 'object' && 'onPress' in props && typeof props.onPress === 'function') {
      const handler = props.onPress
      return () => { handler() }
    }
    if (fiber.return === null || typeof fiber.return.type === 'string') break
    fiber = fiber.return
  }
  throw new Error('Find button handler unavailable')
}
const enter = () => ({ key: 'Enter', nativeEvent: { isComposing: false }, target: { tagName: 'INPUT' }, preventDefault: jest.fn(), stopPropagation: jest.fn() })

describe('live find navigation', () => {
  it('submits the first native query before its input render commits', async () => {
    jest.replaceProperty(Platform, 'OS', 'android')
    const onSelect = jest.fn(() => true)
    const screen = await render(<DocumentTextFindBar body="First target here" disabled={false} onSelect={onSelect} onClose={jest.fn()} />)
    try {
      const input = screen.getByTestId('document-find-query')
      await act(async () => { input.props.onChangeText('target'); input.props.onSubmitEditing() })
      expect(onSelect).toHaveBeenCalledWith({ start: 6, end: 12 })
      expect(screen.getByTestId('document-find-count')).toHaveTextContent('1 / 1')
    } finally { await screen.unmount() }
  })

  it('uses a changed Web query for Enter in the same batch instead of selecting the old text', async () => {
    jest.replaceProperty(Platform, 'OS', 'web')
    const onSelect = jest.fn(() => true)
    const screen = await render(<DocumentTextFindBar body="old old new new" disabled={false} onSelect={onSelect} onClose={jest.fn()} />)
    try {
      await fireEvent.changeText(screen.getByTestId('document-find-query'), 'old')
      await fireEvent.press(screen.getByTestId('document-find-next'))
      onSelect.mockClear()
      const keyDown = screen.getByTestId('document-find-bar').props.onKeyDownCapture
      const event = enter()
      await act(async () => { screen.getByTestId('document-find-query').props.onChangeText('new'); keyDown(event) })
      expect(onSelect.mock.calls).toEqual([[{ start: 8, end: 11 }]])
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('document-find-count')).toHaveTextContent('1 / 2')
    } finally { await screen.unmount() }
  })

  it.each(['next', 'previous'] as const)('advances each rapid %s request before rendering', async direction => {
    const onSelect = jest.fn(() => true)
    const screen = await render(<DocumentTextFindBar body="a a a" disabled={false} onSelect={onSelect} onClose={jest.fn()} />)
    try {
      await fireEvent.changeText(screen.getByTestId('document-find-query'), 'a')
      const press = pressHandler(screen, `document-find-${direction}`)
      await act(async () => { press(); press() })
      const start = direction === 'next' ? 0 : 4
      expect(onSelect.mock.calls).toEqual([[{ start, end: start + 1 }], [{ start: 2, end: 3 }]])
      expect(screen.getByTestId('document-find-count')).toHaveTextContent('2 / 3')
    } finally { await screen.unmount() }
  })

  it.each(['', 'absent'])('does not reuse a retained Next request after the query changes to %j', async query => {
    const onSelect = jest.fn(() => true)
    const screen = await render(<DocumentTextFindBar body="old match" disabled={false} onSelect={onSelect} onClose={jest.fn()} />)
    try {
      await fireEvent.changeText(screen.getByTestId('document-find-query'), 'old')
      const press = pressHandler(screen, 'document-find-next')
      await act(async () => { screen.getByTestId('document-find-query').props.onChangeText(query); press() })
      expect(onSelect).not.toHaveBeenCalled()
      expect(screen.getByTestId('document-find-next')).toBeDisabled()
    } finally { await screen.unmount() }
  })

  it('does not use old body offsets or old save availability from retained controls', async () => {
    const onSelect = jest.fn(() => true)
    const element = (body: string, disabled = false) => <DocumentTextFindBar body={body} disabled={disabled} onSelect={onSelect} onClose={jest.fn()} />
    const screen = await render(element('old target'))
    try {
      await fireEvent.changeText(screen.getByTestId('document-find-query'), 'target')
      const press = pressHandler(screen, 'document-find-next')
      await screen.rerender(element('much later target'))
      await act(async () => { press() })
      expect(onSelect).toHaveBeenLastCalledWith({ start: 11, end: 17 })
      onSelect.mockClear()
      await screen.rerender(element('much later target', true))
      await act(async () => { press() })
      expect(onSelect).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('does not advance a rejected selection, including during repeated input events', async () => {
    const onSelect = jest.fn(() => true).mockReturnValueOnce(false)
    const screen = await render(<DocumentTextFindBar body="a a" disabled={false} onSelect={onSelect} onClose={jest.fn()} />)
    try {
      await fireEvent.changeText(screen.getByTestId('document-find-query'), 'a')
      const press = pressHandler(screen, 'document-find-next')
      await act(async () => { press(); press(); press() })
      expect(onSelect.mock.calls).toEqual([[{ start: 0, end: 1 }], [{ start: 0, end: 1 }], [{ start: 2, end: 3 }]])
      expect(screen.getByTestId('document-find-count')).toHaveTextContent('2 / 2')
    } finally { await screen.unmount() }
  })
})
