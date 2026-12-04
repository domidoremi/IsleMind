import { act, render, renderHook } from '@testing-library/react-native'
import { Dimensions, Text, type ScaledSize } from 'react-native'
import { WorkspaceViewport, useWorkspaceViewport } from './WorkspaceViewport'

afterEach(() => jest.restoreAllMocks())

it('keeps a provided canvas as the only resize source for its consumers', async () => {
  let physicalWindow: ScaledSize = { width: 1200, height: 800, scale: 2, fontScale: 1 }
  const listeners = new Set<() => void>()
  jest.spyOn(Dimensions, 'get').mockImplementation(() => physicalWindow)
  const subscribe = jest.spyOn(Dimensions, 'addEventListener').mockImplementation((_event, listener) => {
    const notify = () => listener({ window: physicalWindow, screen: physicalWindow })
    listeners.add(notify)
    return { remove: () => { listeners.delete(notify) } } as ReturnType<typeof Dimensions.addEventListener>
  })
  const renders: ScaledSize[] = []
  const Probe = () => {
    const viewport = useWorkspaceViewport()
    renders.push(viewport)
    return <Text>{`${viewport.width}×${viewport.height}@${viewport.fontScale}`}</Text>
  }
  const child = <Probe />
  const initial = { ...physicalWindow, width: 960 }
  const view = await render(<WorkspaceViewport value={initial}>{child}</WorkspaceViewport>)
  expect(view.getByText('960×800@1')).toBeTruthy()
  const renderCount = renders.length
  await act(() => {
    physicalWindow = { width: 800, height: 1200, scale: 2, fontScale: 1.6 }
    listeners.forEach(notify => notify())
  })
  expect(renders).toHaveLength(renderCount)
  expect(subscribe).not.toHaveBeenCalled()
  const rotated = { ...physicalWindow, width: 720 }
  await view.rerender(<WorkspaceViewport value={rotated}>{child}</WorkspaceViewport>)
  expect(view.getByText('720×1200@1.6')).toBeTruthy()
  expect(renders.at(-1)).toBe(rotated)
  await view.unmount()
  expect(listeners.size).toBe(0)
})

it('tracks physical dimensions outside a canvas and removes its listener on unmount', async () => {
  let window: ScaledSize = { width: 393, height: 873, scale: 2.75, fontScale: 1 }
  const listeners = new Set<() => void>()
  jest.spyOn(Dimensions, 'get').mockImplementation(() => window)
  jest.spyOn(Dimensions, 'addEventListener').mockImplementation((_event, listener) => {
    const notify = () => listener({ window, screen: window })
    listeners.add(notify)
    return { remove: () => { listeners.delete(notify) } } as ReturnType<typeof Dimensions.addEventListener>
  })
  const hook = await renderHook(() => useWorkspaceViewport())
  expect(hook.result.current).toEqual(window)
  await act(() => {
    window = { width: 873, height: 393, scale: 2.75, fontScale: 1.6 }
    listeners.forEach(notify => notify())
  })
  expect(hook.result.current).toEqual(window)
  expect(listeners.size).toBe(1)
  await hook.unmount()
  expect(listeners.size).toBe(0)
})
