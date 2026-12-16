import type { ReactNode } from 'react'
import { BackHandler, Platform, Text, View } from 'react-native'
import { router, Stack, useNavigation } from 'expo-router'
import { act, fireEvent, renderRouter, waitFor } from 'expo-router/testing-library'
import type { ContentReporting } from '@/modules/conversations'
import { ContentReportScreen } from './ContentReportScreen'

const mockConfirm = jest.fn<Promise<boolean>, [{ signal?: AbortSignal }]>()
const mockClose = jest.fn()
let nativeBack!: () => void
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', mode: 'light' }
} }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: { children: ReactNode }) => children }))
jest.mock('@/modules/conversations', () => jest.requireActual('@/modules/conversations/application/contentReport'))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, TextInput } = require('react-native')
  return {
    useIsleDialog: () => ({ confirm: mockConfirm }), IslePressable: Pressable, IsleInput: TextInput,
    IsleButton: ({ label, ...props }: { label: string }) => <Pressable accessibilityRole="button" accessibilityLabel={label} {...props} />,
  }
})
const reporting: ContentReporting = {
  configuration: { endpoint: 'https://reports.example.com/v1/reports', operator: 'Synthetic operator', privacyPolicyUrl: 'https://reports.example.com/privacy' },
  prepare: () => { throw new Error('Unexpected report preparation') },
  submit: async () => { throw new Error('Unexpected report submission') },
}

function ReportProbe() {
  const navigation = useNavigation()
  nativeBack = () => navigation.goBack()
  return <ContentReportScreen source="Synthetic answer" reporting={reporting} onClose={mockClose} />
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
  await act(async () => {
    view.getByLabelText('contentReport.note').props.onChangeText('Keep this report note')
    expect(back()).toBe(true)
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockClose).not.toHaveBeenCalled()
  expect(view.getByLabelText('contentReport.note')).toHaveProp('value', 'Keep this report note')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { expect(back()).toBe(true) })
  await waitFor(() => expect(view.getByText('Source answer')).toBeVisible())
  expect(mockClose).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(view.queryByLabelText('contentReport.note')).toBeNull()
  await view.unmount()
  expect(listeners.size).toBe(0)
})

it('keeps stacked report drafts under the ordinary navigation guard', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const view = await renderRouter(routes, { initialUrl: '/' })
  await act(async () => router.push('/report'))
  await act(async () => {
    view.getByLabelText('contentReport.note').props.onChangeText('Keep this stacked note')
    nativeBack()
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(view.getByLabelText('contentReport.note')).toHaveProp('value', 'Keep this stacked note')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => router.back())
  await waitFor(() => expect(view.getByText('Home')).toBeVisible())
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockClose).not.toHaveBeenCalled()
})
