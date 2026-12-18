import { act, fireEvent, render } from '@testing-library/react-native'
import type { ErrorBoundaryProps } from 'expo-router'
import { Try } from 'expo-router/build/views/Try'
import { StrictMode, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { createLazyComponent, resetFailedLazyComponents } from './lazyLoad'

jest.mock('expo-router/build/views/Splash', () => ({ hideAsync: jest.fn() }))
jest.mock('@/components/ui/AppText', () => ({ Text: require('react-native').Text }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('@/components/ui/isle/Pressable', () => ({ IslePressable: require('react-native').Pressable }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: jest.fn() }))

function Recovery({ error, retry }: ErrorBoundaryProps) {
  return <View>
    <Text>{error.message}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel="Retry" onPress={() => {
      resetFailedLazyComponents()
      void retry()
    }} />
  </View>
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

afterEach(() => resetFailedLazyComponents())

it('reloads a failed import when the route error boundary retries', async () => {
  const Content = () => <Text>Recovered page</Text>
  const pending = deferred<{ default: typeof Content }>()
  const importComponent = jest.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ default: Content })
  const Page = createLazyComponent(importComponent, { renderFallback: () => <Text>Loading page</Text> })
  const screen = await render(<Try catch={Recovery}><Page /></Try>)
  expect(screen.getByText('Loading page')).toBeTruthy()
  await act(async () => pending.reject(new Error('Import failed')))
  expect(screen.getByText('Import failed')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(1)

  await fireEvent.press(screen.getByRole('button', { name: 'Retry' }))

  expect(importComponent).toHaveBeenCalledTimes(2)
  expect(await screen.findByText('Recovered page')).toBeTruthy()
})

it('keeps each failure cached through StrictMode and parent renders until an explicit retry', async () => {
  const importComponent = jest.fn().mockRejectedValue(new Error('Still unavailable'))
  const Page = createLazyComponent(importComponent, { renderFallback: () => <Text>Loading page</Text> })
  const tree = (label: string) => <StrictMode><View><Text>{label}</Text><Try catch={Recovery}><Page /></Try></View></StrictMode>
  const screen = await render(tree('First render'))
  expect(await screen.findByText('Still unavailable')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(1)
  await screen.rerender(tree('Parent update'))
  expect(screen.getByText('Still unavailable')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(1)

  await fireEvent.press(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Still unavailable')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(2)
  await screen.rerender(tree('Another parent update'))
  expect(importComponent).toHaveBeenCalledTimes(2)
  await fireEvent.press(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Still unavailable')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(3)
})

it('does not start another import merely by resetting a failed component', async () => {
  const importComponent = jest.fn().mockRejectedValue(new Error('Import unavailable'))
  const Page = createLazyComponent(importComponent, { renderFallback: () => <Text>Loading page</Text> })
  const screen = await render(<Try catch={Recovery}><Page /></Try>)
  expect(await screen.findByText('Import unavailable')).toBeTruthy()

  await act(() => resetFailedLazyComponents())
  await act(() => resetFailedLazyComponents())

  expect(screen.getByText('Import unavailable')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Import unavailable')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(2)
})

it('preserves pending imports and loaded component state when failures are reset', async () => {
  function Content({ label }: { label: string }) {
    const [count, setCount] = useState(0)
    return <Pressable accessibilityRole="button" accessibilityLabel="Increment" onPress={() => setCount(value => value + 1)}>
      <Text>{label}: {count}</Text>
    </Pressable>
  }
  const importLoaded = jest.fn().mockResolvedValue({ default: Content })
  const Loaded = createLazyComponent(importLoaded, { renderFallback: () => <Text>Loading counter</Text> })
  const pending = deferred<{ default: () => React.JSX.Element }>()
  const importPending = jest.fn(() => pending.promise)
  const Pending = createLazyComponent(importPending, { renderFallback: () => <Text>Loading pending</Text> })
  const tree = (label: string) => <View><Loaded label={label} /><Pending /></View>
  const screen = await render(tree('First'))
  await screen.findByText('First: 0')
  await fireEvent.press(screen.getByRole('button', { name: 'Increment' }))
  expect(screen.getByText('First: 1')).toBeTruthy()

  await act(() => resetFailedLazyComponents())
  await screen.rerender(tree('Updated'))

  expect(screen.getByText('Updated: 1')).toBeTruthy()
  expect(screen.getByText('Loading pending')).toBeTruthy()
  expect(importLoaded).toHaveBeenCalledTimes(1)
  expect(importPending).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve({ default: () => <Text>Pending resolved</Text> }))
  expect(screen.getByText('Pending resolved')).toBeTruthy()
  expect(importPending).toHaveBeenCalledTimes(1)
})

it('shares one pending import between instances from the same factory', async () => {
  const Content = ({ label }: { label: string }) => <Text>{label}</Text>
  const pending = deferred<{ default: typeof Content }>()
  const importComponent = jest.fn(() => pending.promise)
  const Page = createLazyComponent(importComponent, { renderFallback: () => <Text>Loading page</Text> })
  const screen = await render(<View><Page label="First page" /><Page label="Second page" /></View>)
  expect(importComponent).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve({ default: Content }))
  expect(screen.getByText('First page')).toBeTruthy()
  expect(screen.getByText('Second page')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(1)
})

it('retries a loaded component render without importing it again', async () => {
  let shouldFail = true
  function Content() {
    if (shouldFail) throw new Error('Render failed')
    return <Text>Render recovered</Text>
  }
  const importComponent = jest.fn().mockResolvedValue({ default: Content })
  const Page = createLazyComponent(importComponent, { renderFallback: () => <Text>Loading page</Text> })
  const screen = await render(<Try catch={Recovery}><Page /></Try>)
  expect(await screen.findByText('Render failed')).toBeTruthy()
  shouldFail = false
  await fireEvent.press(screen.getByRole('button', { name: 'Retry' }))
  expect(screen.getByText('Render recovered')).toBeTruthy()
  expect(importComponent).toHaveBeenCalledTimes(1)
})
