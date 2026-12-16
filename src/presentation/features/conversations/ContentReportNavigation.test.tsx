import { useMemo, useState } from 'react'
import { BackHandler, Platform, Text, TextInput, View } from 'react-native'
import { router, Stack } from 'expo-router'
import { act, fireEvent, renderRouter, waitFor } from 'expo-router/testing-library'
import { useContentReportLeave } from './useContentReportLeave'

const mockConfirm = jest.fn<Promise<boolean>, [{ signal?: AbortSignal }]>()
const mockClose = jest.fn()
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => ({ confirm: mockConfirm }) }))

function ReportProbe() {
  const [note, setNote] = useState('')
  const snapshot = useMemo(() => ({ note }), [note])
  useContentReportLeave(!!note, snapshot, () => setNote(''), mockClose)
  return <TextInput accessibilityLabel="Report note" value={note} onChangeText={setNote} />
}

const routes = {
  _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
  index: () => <Text>Home</Text>,
  report: ReportProbe,
  'chat/[id]': () => <View><Text>Source answer</Text></View>,
}

beforeEach(() => {
  jest.clearAllMocks(); mockConfirm.mockReset().mockResolvedValue(false)
  mockClose.mockReset().mockImplementation(() => router.replace({ pathname: '/chat/[id]', params: { id: 'source' } }))
})
afterEach(() => jest.restoreAllMocks())

it('protects an Android direct-link report draft and closes through its source after confirmation', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, handler) => {
    listeners.add(handler)
    return { remove: () => { listeners.delete(handler) } }
  })
  const back = () => [...listeners].reverse().some(handler => handler({ type: 'hardwareBackPress', timeStamp: 1 }))
  const view = await renderRouter(routes, { initialUrl: '/report' })
  expect(router.canGoBack()).toBe(false)
  expect(back()).toBe(false)
  await fireEvent.changeText(view.getByLabelText('Report note'), 'Keep this report note')
  await act(async () => { expect(back()).toBe(true) })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockClose).not.toHaveBeenCalled()
  expect(view.getByLabelText('Report note')).toHaveProp('value', 'Keep this report note')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { expect(back()).toBe(true) })
  await waitFor(() => expect(view.getByText('Source answer')).toBeVisible())
  expect(mockClose).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(view.queryByLabelText('Report note')).toBeNull()
  await view.unmount()
  expect(listeners.size).toBe(0)
})

it('keeps stacked report drafts under the ordinary navigation guard', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const view = await renderRouter(routes, { initialUrl: '/' })
  await act(async () => router.push('/report'))
  await fireEvent.changeText(view.getByLabelText('Report note'), 'Keep this stacked note')
  await act(async () => router.back())
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(view.getByLabelText('Report note')).toHaveProp('value', 'Keep this stacked note')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => router.back())
  await waitFor(() => expect(view.getByText('Home')).toBeVisible())
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockClose).not.toHaveBeenCalled()
})
