import { act, renderHook } from '@testing-library/react-native'
import { StrictMode, useLayoutEffect } from 'react'
import { AccessibilityInfo } from 'react-native'
import { useActionFeedback } from './useActionFeedback'

beforeEach(() => { jest.useFakeTimers() })
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks() })

it.each(['success', 'false', 'reject', 'throw'] as const)('reports only a verified %s result', async result => {
  const hook = await renderHook(() => useActionFeedback('source'))
  await act(async () => {
    const success = await hook.result.current.run(() => {
      if (result === 'throw') throw new Error('clipboard')
      return result === 'reject' ? Promise.reject(new Error('clipboard')) : Promise.resolve(result !== 'false')
    })
    expect(success).toBe(result === 'success')
  })
  expect(hook.result.current.phase).toBe(result === 'success' ? 'success' : 'error')
})

it('ignores an old result after content identity changes and allows the new action', async () => {
  let finish: (value: boolean) => void = () => undefined
  const first = new Promise<boolean>(resolve => { finish = resolve })
  const hook = await renderHook<ReturnType<typeof useActionFeedback>, { id: string }>(({ id }) => useActionFeedback(id), { initialProps: { id: 'first' } })
  let action: Promise<boolean> = Promise.resolve(false)
  await act(() => { action = hook.result.current.run(() => first) })
  expect(hook.result.current.phase).toBe('pending')
  await hook.rerender({ id: 'second' })
  await act(() => hook.result.current.run(async () => true))
  await act(async () => { finish(false); await action })
  expect(hook.result.current.phase).toBe('success')
})

it('locks duplicate presses but preserves an in-flight action on ordinary rerenders', async () => {
  let finish: (value: boolean) => void = () => undefined
  const promise = new Promise<boolean>(resolve => { finish = resolve })
  const operation = jest.fn(() => promise)
  const hook = await renderHook(() => useActionFeedback('same-source'))
  let action: Promise<boolean> = Promise.resolve(false)
  await act(() => { action = hook.result.current.run(operation) })
  await hook.rerender(undefined)
  await act(() => hook.result.current.run(operation))
  expect(operation).toHaveBeenCalledTimes(1)
  await act(async () => { finish(true); await action })
  expect(hook.result.current.phase).toBe('success')
})

it('honors the accessible timeout and does not time out errors', async () => {
  jest.spyOn(AccessibilityInfo, 'getRecommendedTimeoutMillis').mockResolvedValue(6000)
  const hook = await renderHook(() => useActionFeedback('source', 2600))
  await act(() => hook.result.current.run(async () => true))
  await act(() => jest.advanceTimersByTime(3000))
  expect(hook.result.current.phase).toBe('success')
  await act(() => jest.advanceTimersByTime(3000))
  expect(hook.result.current.phase).toBe('idle')
  await act(() => hook.result.current.run(async () => false))
  await act(() => jest.advanceTimersByTime(12000))
  expect(hook.result.current.phase).toBe('error')
})

it.each(['success', 'false', 'reject'] as const)('keeps a reset operation locked until its %s result settles without restoring feedback', async outcome => {
  let finish!: (value: boolean) => void
  let fail!: (reason: unknown) => void
  const pending = new Promise<boolean>((resolve, reject) => { finish = resolve; fail = reject })
  const hook = await renderHook(() => useActionFeedback('source', 0))
  const duplicate = jest.fn(async () => true)
  let running: Promise<boolean> = Promise.resolve(false)
  try {
    await act(() => { running = hook.result.current.run(() => pending) })
    await act(() => hook.result.current.reset({ preservePendingOperation: true }))
    expect(hook.result.current.phase).toBe('pending')
    await act(() => hook.result.current.run(duplicate))
    expect(duplicate).not.toHaveBeenCalled()
    let result: boolean | undefined
    await act(async () => {
      if (outcome === 'reject') fail(new Error('Synthetic copy failure'))
      else finish(outcome === 'success')
      result = await running
    })
    expect(result).toBe(outcome === 'success')
    expect(hook.result.current.phase).toBe('idle')
    await act(() => hook.result.current.run(duplicate))
    expect(duplicate).toHaveBeenCalledTimes(1)
    expect(hook.result.current.phase).toBe('success')
  } finally {
    await act(async () => { finish(true); await running })
    await hook.unmount()
  }
})

it('keeps default reset permissive without letting the old result unlock a newer operation', async () => {
  let finishFirst!: (value: boolean) => void
  let finishSecond!: (value: boolean) => void
  const first = new Promise<boolean>(resolve => { finishFirst = resolve })
  const second = new Promise<boolean>(resolve => { finishSecond = resolve })
  const hook = await renderHook(() => useActionFeedback('source', 0))
  const duplicate = jest.fn(async () => true)
  let firstRun: Promise<boolean> = Promise.resolve(false)
  let secondRun: Promise<boolean> = Promise.resolve(false)
  try {
    await act(() => { firstRun = hook.result.current.run(() => first) })
    await act(() => hook.result.current.reset())
    expect(hook.result.current.phase).toBe('idle')
    await act(() => { secondRun = hook.result.current.run(() => second) })
    await act(async () => { finishFirst(true); await firstRun })
    expect(hook.result.current.phase).toBe('pending')
    await act(() => hook.result.current.run(duplicate))
    expect(duplicate).not.toHaveBeenCalled()
    await act(async () => { finishSecond(true); await secondRun })
    expect(hook.result.current.phase).toBe('success')
  } finally {
    await act(async () => { finishFirst(true); finishSecond(true); await Promise.all([firstRun, secondRun]) })
    await hook.unmount()
  }
})

it('releases a preserved operation when content identity changes without restoring its old receipt', async () => {
  let finish!: (value: boolean) => void
  const pending = new Promise<boolean>(resolve => { finish = resolve })
  const hook = await renderHook((id: string) => useActionFeedback(id, 0), { initialProps: 'first' })
  let running: Promise<boolean> = Promise.resolve(false)
  try {
    await act(() => { running = hook.result.current.run(() => pending) })
    await act(() => hook.result.current.reset({ preservePendingOperation: true }))
    await hook.rerender('second')
    await act(() => hook.result.current.run(async () => true))
    await act(async () => { finish(false); await running })
    expect(hook.result.current.phase).toBe('success')
  } finally {
    await act(async () => { finish(true); await running })
    await hook.unmount()
  }
})

it('clears a completed receipt with preserved reset without locking another operation', async () => {
  const hook = await renderHook(() => useActionFeedback('source', 0))
  await act(() => hook.result.current.run(async () => true))
  await act(() => hook.result.current.reset({ preservePendingOperation: true }))
  expect(hook.result.current.phase).toBe('idle')
  const operation = jest.fn(async () => true)
  await act(() => hook.result.current.run(operation))
  expect(operation).toHaveBeenCalledTimes(1)
  expect(hook.result.current.phase).toBe('success')
})

it('does not let a previous asynchronous timeout clear a newer receipt', async () => {
  let timeout: (value: number) => void = () => undefined
  jest.spyOn(AccessibilityInfo, 'getRecommendedTimeoutMillis')
    .mockImplementationOnce(() => new Promise(resolve => { timeout = resolve }))
    .mockResolvedValue(2600)
  const hook = await renderHook(() => useActionFeedback('source'))
  await act(() => hook.result.current.run(async () => true))
  await act(() => hook.result.current.run(async () => false))
  await act(() => { timeout(1) })
  await act(() => jest.runOnlyPendingTimers())
  expect(hook.result.current.phase).toBe('error')
  await hook.unmount()
})

it.each([false, true])('rejects a retained action after content changes (return to first: %s)', async returnToFirst => {
  const hook = await renderHook((id: string) => useActionFeedback(id, 0), { initialProps: 'first' })
  const retained = hook.result.current.run
  await hook.rerender('second')
  if (returnToFirst) await hook.rerender('first')
  const operation = jest.fn(async () => true)
  let accepted: boolean | undefined

  await act(async () => { accepted = await retained(operation) })
  expect(operation).not.toHaveBeenCalled()
  expect(accepted).toBe(false)
  expect(hook.result.current.phase).toBe('idle')

  await act(() => hook.result.current.run(operation))
  expect(operation).toHaveBeenCalledTimes(1)
  expect(hook.result.current.phase).toBe('success')
})

it.each([
  { outcome: 'pending', returnToFirst: false },
  { outcome: 'error', returnToFirst: false },
  { outcome: 'success', returnToFirst: false },
  { outcome: 'success', returnToFirst: true },
] as const)('ignores a retained $outcome receipt after content changes (return to first: $returnToFirst)', async ({ outcome, returnToFirst }) => {
  const hook = await renderHook((id: string) => useActionFeedback(id, 0), { initialProps: 'first' })
  const retained = hook.result.current.report
  await hook.rerender('second')
  if (returnToFirst) await hook.rerender('first')

  await act(() => retained(outcome))
  expect(hook.result.current.phase).toBe('idle')
  await act(() => hook.result.current.report('success'))
  expect(hook.result.current.phase).toBe('success')
})

it.each([false, true])('ignores a retained reset after content changes (return to first: %s)', async returnToFirst => {
  const hook = await renderHook((id: string) => useActionFeedback(id, 0), { initialProps: 'first' })
  const retained = hook.result.current.reset
  await hook.rerender('second')
  if (returnToFirst) await hook.rerender('first')
  await act(() => hook.result.current.report('success'))

  await act(() => retained())
  expect(hook.result.current.phase).toBe('success')
  await act(() => hook.result.current.reset())
  expect(hook.result.current.phase).toBe('idle')
})

it.each(['pending', 'success', 'error', 'reset'] as const)('keeps the new action locked after an old %s callback', async outcome => {
  const hook = await renderHook((id: string) => useActionFeedback(id, 0), { initialProps: 'first' })
  const retained = hook.result.current
  await hook.rerender('second')
  let finish!: (value: boolean) => void
  const pending = new Promise<boolean>(resolve => { finish = resolve })
  let running!: Promise<boolean>
  const duplicate = jest.fn(async () => true)
  await act(() => { running = hook.result.current.run(() => pending) })

  try {
    await act(() => {
      if (outcome === 'reset') retained.reset()
      else retained.report(outcome)
    })
    expect(hook.result.current.phase).toBe('pending')
    await act(() => hook.result.current.run(duplicate))
    expect(duplicate).not.toHaveBeenCalled()
  } finally {
    await act(async () => { finish(true); await running })
  }

  expect(hook.result.current.phase).toBe('success')
  await act(() => hook.result.current.run(duplicate))
  expect(duplicate).toHaveBeenCalledTimes(1)
})

it.each([false, true])('keeps a current layout receipt after identity changes (StrictMode: %s)', async strict => {
  const hook = await renderHook((id: string) => {
    const feedback = useActionFeedback(id, 0)
    useLayoutEffect(() => {
      if (id === 'second') feedback.report('success')
    }, [id])
    return feedback
  }, { initialProps: 'first', wrapper: strict ? StrictMode : undefined })

  await hook.rerender('second')
  expect(hook.result.current.phase).toBe('success')
  await act(() => hook.result.current.reset())
  expect(hook.result.current.phase).toBe('idle')
  await act(() => hook.result.current.run(async () => true))
  expect(hook.result.current.phase).toBe('success')
})
