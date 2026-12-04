import { act, renderHook } from '@testing-library/react-native'
import { Platform, type GestureResponderEvent, type View } from 'react-native'
import { useSourceActionFocus } from './useSourceActionFocus'

const mockFocus = { restore: jest.fn(), cancel: jest.fn() }
let mockFocused = true
jest.mock('@/hooks/useAccessibilityFocus', () => ({ useAccessibilityFocus: () => mockFocus }))
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(() => mockFocused ? effect() : undefined, [effect, mockFocused]),
}))
const control = { contains: () => true } as unknown as GestureResponderEvent['currentTarget']
const replacement = {} as View
let originalDocument: PropertyDescriptor | undefined
let listeners: Map<string, () => void>
beforeEach(() => {
  jest.clearAllMocks()
  mockFocused = true
  jest.replaceProperty(Platform, 'OS', 'web')
  originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  listeners = new Map()
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    activeElement: control,
    addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
    removeEventListener: (event: string) => listeners.delete(event),
  } })
})
afterEach(() => {
  jest.restoreAllMocks()
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
  else Reflect.deleteProperty(globalThis, 'document')
})
const open = () => renderHook(({ identity, loading }: { identity: string; loading: boolean }) => useSourceActionFocus(identity, loading),
  { initialProps: { identity: 'source-a', loading: false } })

it('focuses the replacement section control after list projection changes and waits for a refresh to settle', async () => {
  const view = await open()
  await act(() => { view.result.current.sections.current = replacement; view.result.current.request('sections', control) })
  await view.rerender({ identity: 'source-a', loading: false })
  expect(mockFocus.restore).toHaveBeenLastCalledWith(replacement)
  const refreshed = {} as View
  await act(() => { view.result.current.refresh.current = refreshed; view.result.current.request('refresh', control) })
  await view.rerender({ identity: 'source-a', loading: true })
  expect(mockFocus.restore).toHaveBeenCalledTimes(1)
  await view.rerender({ identity: 'source-a', loading: false })
  expect(mockFocus.restore).toHaveBeenLastCalledWith(refreshed)
  expect(listeners.size).toBe(0)
})

it.each(['pointerdown', 'keydown', 'focusin', 'wheel'])('does not reclaim focus after a later %s', async event => {
  const view = await open()
  await act(() => { view.result.current.refresh.current = replacement; view.result.current.request('refresh', control) })
  await view.rerender({ identity: 'source-a', loading: true })
  await act(() => listeners.get(event)!())
  await view.rerender({ identity: 'source-a', loading: false })
  expect(mockFocus.restore).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})

it.each(['identity', 'covered', 'unmount', 'drag'])('cancels focus from an obsolete source action: %s', async reason => {
  const view = await open()
  await act(() => { view.result.current.refresh.current = replacement; view.result.current.request('refresh', control) })
  await view.rerender({ identity: 'source-a', loading: true })
  if (reason === 'unmount') await view.unmount()
  else {
    if (reason === 'covered') { mockFocused = false; await view.rerender({ identity: 'source-a', loading: true }) }
    if (reason === 'drag') await act(() => view.result.current.cancel())
    await view.rerender({ identity: reason === 'identity' ? 'source-b' : 'source-a', loading: false })
  }
  expect(mockFocus.restore).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})

it('lets a newer action replace the pending target and ignores controls without browser focus', async () => {
  const view = await open()
  await act(() => {
    view.result.current.sections.current = replacement
    view.result.current.refresh.current = {} as View
    view.result.current.request('refresh', control)
    view.result.current.request('sections', control)
  })
  await view.rerender({ identity: 'source-a', loading: false })
  expect(mockFocus.restore).toHaveBeenCalledTimes(1)
  expect(mockFocus.restore).toHaveBeenCalledWith(replacement)
  await act(() => view.result.current.request('refresh', { contains: () => false } as unknown as typeof control))
  await view.rerender({ identity: 'source-a', loading: false })
  expect(mockFocus.restore).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(0)
})

it('uses the existing native focus adapter without consulting browser objects', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  Reflect.deleteProperty(globalThis, 'document')
  const view = await open()
  await act(() => { view.result.current.sections.current = replacement; view.result.current.request('sections', control) })
  await view.rerender({ identity: 'source-a', loading: false })
  expect(mockFocus.restore).toHaveBeenCalledWith(replacement)
})
