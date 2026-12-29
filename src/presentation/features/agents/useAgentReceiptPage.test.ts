import { act, renderHook } from '@testing-library/react-native'
import { asTaskId } from '@/core'
import type { TaskEffectPage } from '@/modules/tasks'
import { useAgentReceiptPage } from './useAgentReceiptPage'

let mockFocused = true
jest.mock('expo-router', () => ({ useFocusEffect: (callback: () => void) =>
  require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]) }))

const taskId = asTaskId('task-1')
const entry = { taskId, toolId: 'copy', startedAt: 1, state: 'uncertain',
  intent: { id: 'copy-1', kind: 'file', action: 'copy' } } as const
const initial: TaskEffectPage = { entries: [entry], before: { taskId, createdAt: 1, sequence: 3 } }
const settled: TaskEffectPage = { entries: [{ ...entry, state: 'failed', receipt: {
  id: entry.intent.id, status: 'failed', effect: 'partial', bytesCopied: 123,
} }] }

function fixture() {
  mockFocused = true
  let notify!: () => void
  const subscribe = (listener: () => void) => { notify = listener; return () => {} }
  const read = jest.fn(async () => initial)
  return { read, subscribe, notify: () => notify() }
}

function pending() {
  let resolve!: (page: TaskEffectPage) => void, reject!: (error: Error) => void
  const promise = new Promise<TaskEffectPage>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

it('keeps the old receipt visible but marks its cursor busy through a burst of late updates', async () => {
  const fx = fixture()
  const view = await renderHook(() => useAgentReceiptPage(fx.read, fx.subscribe))
  const first = pending(), latest = pending()
  fx.read.mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise)
  await act(() => { fx.notify(); fx.notify(); fx.notify() })
  expect(fx.read).toHaveBeenCalledTimes(2)
  expect(view.result.current).toMatchObject({ page: initial, loading: true, failed: false })

  await act(() => first.reject(new Error('read interrupted')))
  expect(fx.read).toHaveBeenCalledTimes(3)
  expect(view.result.current).toMatchObject({ page: initial, loading: true, failed: false })
  await act(() => latest.resolve(settled))
  expect(view.result.current).toMatchObject({ page: settled, loading: false, failed: false })
  expect(view.result.current.page?.before).toBeUndefined()
  await view.unmount()
})

it('retains a confirmed page after a failed notification read and retries without another event', async () => {
  const fx = fixture()
  const view = await renderHook(() => useAgentReceiptPage(fx.read, fx.subscribe))
  fx.read.mockRejectedValueOnce(new Error('disk read')).mockResolvedValueOnce(settled)
  await act(fx.notify)
  expect(view.result.current).toMatchObject({ page: initial, loading: false, failed: true })
  await act(() => view.result.current.retry())
  expect(view.result.current).toMatchObject({ page: settled, loading: false, failed: false })
  await view.unmount()
})

it.each(['blur', 'cursor'])('ignores a queued refresh and late receipt after a %s change', async change => {
  const fx = fixture(), late = pending()
  const view = await renderHook((read: typeof fx.read) => useAgentReceiptPage(read, fx.subscribe), { initialProps: fx.read })
  fx.read.mockReturnValueOnce(late.promise)
  await act(() => { fx.notify(); fx.notify() })
  mockFocused = change !== 'blur'
  const next = jest.fn(async (): Promise<TaskEffectPage> => ({ entries: [] }))
  await view.rerender(mockFocused ? next : fx.read)
  await act(() => late.resolve(settled))
  expect(fx.read).toHaveBeenCalledTimes(2)
  expect(view.result.current.page).toEqual(mockFocused ? { entries: [] } : initial)
  await view.unmount()
})
