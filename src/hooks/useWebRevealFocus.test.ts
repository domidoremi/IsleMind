import { act, renderHook } from '@testing-library/react-native'
import { Platform, type GestureResponderEvent } from 'react-native'
import { useWebRevealFocus } from './useWebRevealFocus'

beforeEach(() => { jest.replaceProperty(Platform, 'OS', 'web') })
afterEach(() => { jest.restoreAllMocks() })

async function open() {
  const body = {}, outside = {}
  const listeners = new Set<(event: { target: object }) => void>()
  const ownerDocument = { body, activeElement: body,
    addEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.add(listener),
    removeEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.delete(listener),
  }
  const trigger = { ownerDocument }
  const target = { ownerDocument, isConnected: true, focus: jest.fn(() => {
    expect(listeners.size).toBe(0)
    ownerDocument.activeElement = target
  }) }
  ownerDocument.activeElement = trigger
  const event = { currentTarget: ownerDocument, target: trigger } as unknown as GestureResponderEvent
  const view = await renderHook(() => useWebRevealFocus<typeof target>())
  await act(() => view.result.current.targetRef(target))
  return { view, ownerDocument, trigger, target, body, outside, listeners, event }
}

it('keeps a successful reveal queued when its async caller finishes in finally', async () => {
  const { view, target, listeners, event } = await open()
  const finish = view.result.current.prepareFocusAfterReveal(event)!
  expect(listeners.size).toBe(1)
  await act(() => { finish('review'); finish(undefined); finish('duplicate') })
  expect(view.result.current.targetId).toBe('review')
  expect(target.focus).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(0)
})

it('remembers focus moving away even after the user returns to the button before layout', async () => {
  const { view, ownerDocument, trigger, outside, target, listeners, event } = await open()
  const finish = view.result.current.prepareFocusAfterReveal(event)!
  await act(() => {
    finish('review')
    ownerDocument.activeElement = outside
    for (const listener of listeners) listener({ target: outside })
    ownerDocument.activeElement = trigger
    for (const listener of listeners) listener({ target: trigger })
  })
  expect(ownerDocument.activeElement).toBe(trigger)
  expect(target.focus).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})

it.each(['body', 'unchanged', 'elsewhere', 'removed'] as const)('restores only a connected trigger blurred by disabling it: %s', async state => {
  const { view, ownerDocument, trigger, body, outside, target, listeners, event } = await open()
  const focus = jest.fn(() => { ownerDocument.activeElement = trigger })
  Object.assign(trigger, { isConnected: state !== 'removed', focus })
  const finish = view.result.current.prepareFocusAfterReveal(event, 'trigger')!
  if (state === 'elsewhere') for (const listener of listeners) listener({ target: outside })
  if (state !== 'unchanged') ownerDocument.activeElement = body
  await act(() => finish('refresh'))
  expect(focus).toHaveBeenCalledTimes(state === 'body' ? 1 : 0)
  expect(target.focus).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})

it('releases an unused reveal and ignores its late successful completion', async () => {
  const { view, target, listeners, event } = await open()
  const finish = view.result.current.prepareFocusAfterReveal(event)!
  finish(undefined)
  expect(listeners.size).toBe(0)
  await act(() => finish('late'))
  expect(view.result.current.targetId).toBeUndefined()
  expect(target.focus).not.toHaveBeenCalled()
})

it.each([false, true])('preserves a newer request when an older request was queued: %s', async queued => {
  const { view, target, listeners, event } = await open()
  const oldFinish = view.result.current.prepareFocusAfterReveal(event)!
  let finish!: NonNullable<ReturnType<typeof view.result.current.prepareFocusAfterReveal>>
  await act(() => {
    if (queued) oldFinish('old-review')
    finish = view.result.current.prepareFocusAfterReveal(event)!
    oldFinish(undefined)
    oldFinish('late-review')
  })
  expect(target.focus).not.toHaveBeenCalled()
  expect(listeners.size).toBe(1)
  await act(() => finish('new-review'))
  expect(view.result.current.targetId).toBe('new-review')
  expect(target.focus).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(0)
})

it('retires an older request when the next press does not own browser focus', async () => {
  const { view, ownerDocument, outside, target, listeners, event } = await open()
  const finish = view.result.current.prepareFocusAfterReveal(event)!
  ownerDocument.activeElement = outside
  expect(view.result.current.prepareFocusAfterReveal(event)).toBeUndefined()
  expect(listeners.size).toBe(0)
  await act(() => finish('late-review'))
  expect(view.result.current.targetId).toBeUndefined()
  expect(target.focus).not.toHaveBeenCalled()
})

it('releases a pending request on unmount and ignores its late completion', async () => {
  const { view, target, listeners, event } = await open()
  const finish = view.result.current.prepareFocusAfterReveal(event)!
  await view.unmount()
  expect(listeners.size).toBe(0)
  await act(() => finish('late-review'))
  expect(view.result.current.targetId).toBeUndefined()
  expect(target.focus).not.toHaveBeenCalled()
})

it('does not observe browser focus on native platforms', async () => {
  const { view, target, listeners, event } = await open()
  jest.replaceProperty(Platform, 'OS', 'android')
  await act(() => view.result.current.focusAfterReveal(event, 'review'))
  expect(view.result.current.targetId).toBeUndefined()
  expect(listeners.size).toBe(0)
  expect(target.focus).not.toHaveBeenCalled()
})
