import { act, renderHook } from '@testing-library/react-native'
import { Platform } from 'react-native'
import type { TextInput } from '@/components/ui/AppText'
import { useModelFavoriteFocus, type ModelFavoriteControl } from './useModelFavoriteFocus'

const mockFocus = { restore: jest.fn(), cancel: jest.fn() }
jest.mock('@/hooks/useAccessibilityFocus', () => ({ useAccessibilityFocus: () => mockFocus }))

let restorePlatform: () => void
let originalDocument: PropertyDescriptor | undefined
let listeners: Map<string, () => void>
const control = { contains: () => true } as unknown as ModelFavoriteControl
const search = { current: {} as TextInput }

beforeEach(() => {
  jest.clearAllMocks()
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  restorePlatform = () => platform.restore()
  originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  listeners = new Map()
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    activeElement: control,
    addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
  } })
})
afterEach(() => {
  restorePlatform()
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
  else Reflect.deleteProperty(globalThis, 'document')
})

it('returns a surviving button after saving, but a removed favorite to search immediately', async () => {
  const view = await renderHook(({ keys, busy }: { keys: string[]; busy: boolean }) => useModelFavoriteFocus('same search', keys, busy, search),
    { initialProps: { keys: ['target'], busy: true } })
  await act(() => view.result.current.request('target', control))
  await view.rerender({ keys: ['target'], busy: true })
  expect(mockFocus.restore).not.toHaveBeenCalled()
  await view.rerender({ keys: ['target'], busy: false })
  expect(mockFocus.restore).toHaveBeenLastCalledWith(control)
  await act(() => view.result.current.request('target', control))
  await view.rerender({ keys: [], busy: true })
  expect(mockFocus.restore).toHaveBeenLastCalledWith(search.current)
  expect(listeners.size).toBe(0)
})

it('does not steal focus after a later key/pointer action, changed search or unmount', async () => {
  const view = await renderHook(({ key, busy }: { key: string; busy: boolean }) => useModelFavoriteFocus(key, ['target'], busy, search),
    { initialProps: { key: 'first', busy: true } })
  for (const event of ['keydown', 'pointerdown']) {
    await act(() => view.result.current.request('target', control))
    await act(() => listeners.get(event)!())
    await view.rerender({ key: 'first', busy: false })
    await view.rerender({ key: 'first', busy: true })
  }
  await act(() => view.result.current.request('target', control))
  await view.rerender({ key: 'different search', busy: false })
  expect(mockFocus.restore).not.toHaveBeenCalled()
  await act(() => view.result.current.request('target', control))
  await view.unmount()
  expect(listeners.size).toBe(0)
  expect(mockFocus.restore).not.toHaveBeenCalled()
})

it.each(['focusin', 'wheel'])('leaves the user in place if %s occurs while a favorite is saving', async event => {
  const view = await renderHook(({ busy }: { busy: boolean }) => useModelFavoriteFocus('models', ['target'], busy, search),
    { initialProps: { busy: true } })
  await act(() => view.result.current.request('target', control))

  await act(() => listeners.get(event)?.())
  await view.rerender({ busy: false })

  expect(mockFocus.restore).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})
