import { useRef, useState } from 'react'
import { BackHandler, Platform, Text, TextInput } from 'react-native'
import { router, Stack, useNavigation } from 'expo-router'
import { act, fireEvent, renderRouter, waitFor } from 'expo-router/testing-library'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { useDesktopDraftLeave } from './useDesktopDraftLeave'

const mockConfirm = jest.fn<Promise<boolean>, [{ signal?: AbortSignal }]>()
const mockClose = jest.fn()
const mockDiscard = jest.fn()
let nativeBack!: () => void
let closeSession!: () => void
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => ({ confirm: mockConfirm }) }))

function SessionProbe() {
  const navigation = useNavigation()
  nativeBack = () => navigation.goBack()
  const [text, setText] = useState('')
  const live = useRef({ blocked: false, snapshot: { text: '' } })
  function change(text: string) {
    if (text !== live.current.snapshot.text) live.current = { blocked: Boolean(text), snapshot: { text } }
    setText(text)
  }
  const leave = useDesktopDraftLeave(() => live.current, () => { mockDiscard(); change('') }, mockClose)
  closeSession = () => { void leave(mockClose) }
  return <TextInput testID="session-input" value={text} onChangeText={change} />
}

const routes = {
  _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
  index: () => <Text>Session list</Text>,
  desktop: SessionProbe,
  other: () => <Text>Other page</Text>,
}

beforeEach(() => {
  jest.clearAllMocks(); mockConfirm.mockReset().mockResolvedValue(false)
  mockClose.mockReset().mockImplementation(() => router.replace('/'))
})
afterEach(() => jest.restoreAllMocks())

it('guards the first input and an Android navigation return in the same batch', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const view = await renderRouter(routes, { initialUrl: '/' })
  try {
    await act(async () => router.push('/desktop'))
    await act(async () => {
      view.getByTestId('session-input').props.onChangeText('Unsaved session input')
      nativeBack()
    })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(view.getByTestId('session-input')).toHaveProp('value', 'Unsaved session input')
    expect(mockDiscard).not.toHaveBeenCalled()
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => router.back())
    await waitFor(() => expect(view.getByText('Session list')).toBeVisible())
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(mockDiscard).toHaveBeenCalledTimes(1)
    expect(mockClose).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('guards a direct-link Android Back without a route-removal event and removes its listener', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, handler) => {
    listeners.add(handler)
    return { remove: () => { listeners.delete(handler) } }
  })
  const hardwareBack = () => [...listeners].reverse().some(handler => handler({ type: 'hardwareBackPress', timeStamp: 1 }))
  const view = await renderRouter(routes, { initialUrl: '/desktop' })
  try {
    expect(router.canGoBack()).toBe(false)
    expect(hardwareBack()).toBe(false)
    await act(async () => {
      view.getByTestId('session-input').props.onChangeText('Keep a direct-link edit')
      expect(hardwareBack()).toBe(true)
    })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockClose).not.toHaveBeenCalled()
    expect(view.getByTestId('session-input')).toHaveProp('value', 'Keep a direct-link edit')
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { expect(hardwareBack()).toBe(true) })
    await waitFor(() => expect(view.getByText('Session list')).toBeVisible())
    expect(mockClose).toHaveBeenCalledTimes(1)
    expect(mockDiscard).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
  expect(listeners.size).toBe(0)
})

it.each(['blur', 'unmount'] as const)('retires pending confirmation on %s and rejects retained leave events', async departure => {
  jest.replaceProperty(Platform, 'OS', 'android')
  let resolve!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done }))
  const view = await renderRouter(routes, { initialUrl: '/desktop' })
  try {
    await fireEvent.changeText(view.getByTestId('session-input'), 'Keep after leaving')
    const staleClose = closeSession
    await act(async () => { closeSession() })
    const signal = mockConfirm.mock.calls[0][0].signal
    if (departure === 'blur') await act(async () => router.push('/other'))
    else await view.unmount()
    expect(signal?.aborted).toBe(true)
    await act(async () => { resolve(true); staleClose() })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockClose).not.toHaveBeenCalled()
    expect(mockDiscard).not.toHaveBeenCalled()
    if (departure === 'blur') {
      await act(async () => router.back())
      expect(view.getByTestId('session-input')).toHaveProp('value', 'Keep after leaving')
    }
  } finally { await view.unmount() }
})

it('blocks idle app updates only while an unsaved edit is held and releases on unmount', async () => {
  const view = await renderRouter(routes, { initialUrl: '/desktop' })
  try {
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    await fireEvent.changeText(view.getByTestId('session-input'), 'Pending local message')
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    await fireEvent.changeText(view.getByTestId('session-input'), '')
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    await fireEvent.changeText(view.getByTestId('session-input'), 'Retained until unmount')
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
  } finally { await view.unmount() }
  expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
})
