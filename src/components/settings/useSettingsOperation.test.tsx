import { act, renderHook } from '@testing-library/react-native'
import { useLayoutEffect } from 'react'
import { useSettingsOperation } from './useSettingsOperation'

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

it.each([false, true])('rejects a retained command from a retired scope (return to first: %s)', async returnToFirst => {
  const hook = await renderHook(useSettingsOperation, { initialProps: 'diagnostics' })
  const retained = hook.result.current.run
  await hook.rerender('appearance')
  if (returnToFirst) await hook.rerender('diagnostics')
  const action = jest.fn(async (_signal: AbortSignal) => undefined)

  await act(() => retained(action))
  expect(action).not.toHaveBeenCalled()
  expect(hook.result.current.busy).toBe(false)
  expect(hook.result.current.failed).toBe(false)

  await act(() => hook.result.current.run(action))
  expect(action).toHaveBeenCalledTimes(1)
  expect(action.mock.calls[0]?.[0].aborted).toBe(false)
})

it.each(['retained', 'current'] as const)('rejects a %s command before the new scope controller is established', async kind => {
  const action = jest.fn(async (_signal: AbortSignal) => undefined)
  let retained!: ReturnType<typeof useSettingsOperation>['run']
  const hook = await renderHook((scope: string) => {
    const operation = useSettingsOperation(scope)
    useLayoutEffect(() => {
      if (scope === 'appearance') void (kind === 'retained' ? retained : operation.run)(action)
    }, [scope])
    return operation
  }, { initialProps: 'diagnostics' })
  retained = hook.result.current.run

  await hook.rerender('appearance')
  expect(action).not.toHaveBeenCalled()
  expect(hook.result.current.busy).toBe(false)
  expect(hook.result.current.failed).toBe(false)

  await act(() => hook.result.current.run(action))
  expect(action).toHaveBeenCalledTimes(1)
  expect(action.mock.calls[0]?.[0].aborted).toBe(false)
})

it.each(['resolve', 'reject'] as const)('keeps the new scope command locked when an old command finishes with %s', async outcome => {
  const old = deferred()
  const current = deferred()
  const oldAction = jest.fn((_signal: AbortSignal) => old.promise)
  const currentAction = jest.fn((_signal: AbortSignal) => current.promise)
  const duplicate = jest.fn(async (_signal: AbortSignal) => undefined)
  const hook = await renderHook(useSettingsOperation, { initialProps: 'diagnostics' })
  let oldRun!: Promise<void>
  let currentRun!: Promise<void>
  await act(() => { oldRun = hook.result.current.run(oldAction) })

  try {
    await hook.rerender('appearance')
    expect(oldAction.mock.calls[0]?.[0].aborted).toBe(true)
    expect(hook.result.current.busy).toBe(false)
    expect(hook.result.current.failed).toBe(false)
    await act(() => { currentRun = hook.result.current.run(currentAction) })
    expect(hook.result.current.busy).toBe(true)

    await act(async () => {
      if (outcome === 'reject') old.reject(Error('Retired command failed'))
      else old.resolve()
      await oldRun
    })
    expect(hook.result.current.busy).toBe(true)
    expect(hook.result.current.failed).toBe(false)
    await act(() => hook.result.current.run(duplicate))
    expect(duplicate).not.toHaveBeenCalled()
  } finally {
    await act(async () => {
      old.resolve()
      current.resolve()
      await oldRun
      await currentRun
    })
  }

  expect(hook.result.current.busy).toBe(false)
  expect(hook.result.current.failed).toBe(false)
  await act(() => hook.result.current.run(duplicate))
  expect(duplicate).toHaveBeenCalledTimes(1)
})

it('keeps the current command serialized across same-scope rerenders', async () => {
  const pending = deferred()
  const action = jest.fn((_signal: AbortSignal) => pending.promise)
  const duplicate = jest.fn(async (_signal: AbortSignal) => undefined)
  const hook = await renderHook(useSettingsOperation, { initialProps: 'diagnostics' })
  let running!: Promise<void>
  await act(() => { running = hook.result.current.run(action) })

  try {
    await hook.rerender('diagnostics')
    expect(action.mock.calls[0]?.[0].aborted).toBe(false)
    expect(hook.result.current.busy).toBe(true)
    await act(() => hook.result.current.run(duplicate))
    expect(duplicate).not.toHaveBeenCalled()
  } finally {
    await act(async () => { pending.resolve(); await running })
  }

  expect(hook.result.current.busy).toBe(false)
  await act(() => hook.result.current.run(duplicate))
  expect(duplicate).toHaveBeenCalledTimes(1)
})

it('reports a current failure and clears it when the next command succeeds', async () => {
  const hook = await renderHook(useSettingsOperation, { initialProps: 'diagnostics' })
  await act(() => hook.result.current.run(async () => { throw Error('Current command failed') }))
  expect(hook.result.current.busy).toBe(false)
  expect(hook.result.current.failed).toBe(true)

  await act(() => hook.result.current.run(async () => undefined))
  expect(hook.result.current.busy).toBe(false)
  expect(hook.result.current.failed).toBe(false)
})

it('aborts a pending command on unmount and rejects its retained handler', async () => {
  const pending = deferred()
  const action = jest.fn((_signal: AbortSignal) => pending.promise)
  const duplicate = jest.fn(async (_signal: AbortSignal) => undefined)
  const hook = await renderHook(useSettingsOperation, { initialProps: 'diagnostics' })
  const retained = hook.result.current.run
  let running!: Promise<void>
  await act(() => { running = retained(action) })
  await hook.unmount()

  try {
    expect(action.mock.calls[0]?.[0].aborted).toBe(true)
    await act(() => retained(duplicate))
    expect(duplicate).not.toHaveBeenCalled()
  } finally {
    await act(async () => { pending.resolve(); await running })
  }
})
