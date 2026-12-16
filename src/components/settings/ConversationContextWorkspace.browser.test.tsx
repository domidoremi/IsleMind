import { act, cleanup, render } from '@testing-library/react-native'
import { Platform } from 'react-native'
import type { Conversation } from '@/types/chatContracts'
import type { ContextCapacityLoadResult } from '@/bootstrap/contextCapacityRuntime'
import type { saveConversationContextPolicy } from '@/bootstrap/conversationContextPolicyRuntime'
import { SettingsEditBoundary } from './SettingsEditBoundary'
import { ConversationContextWorkspace } from './ConversationContextWorkspace'

const mockConfirm = jest.fn()
const mockNavigate = jest.fn()
const mockDialog = { confirm: mockConfirm }
const mockNavigation = { dispatch: jest.fn() }
const mockTranslate = (key: string) => key
const mockSettingsState = { settings: { remoteCompactThreshold: 0.9, remoteCompactMode: 'local' } }
const mockChatState = { conversations: [] as Conversation[] }
const mockLoadTarget = jest.fn<Promise<Conversation | undefined>, [string]>()
const mockLoadCapacity = jest.fn<Promise<ContextCapacityLoadResult>, [string]>()
const mockSavePolicy = jest.fn<ReturnType<typeof saveConversationContextPolicy>, Parameters<typeof saveConversationContextPolicy>>()
jest.mock('@/components/ui/isle', () => ({
  useIsleDialog: () => mockDialog,
  IsleButton: ({ label, onPress, disabled, testID }: { label: string; onPress?: () => void; disabled?: boolean; testID?: string }) => {
    const { View, Text } = require('react-native')
    return <View accessible accessibilityRole="button" accessibilityLabel={label} testID={testID}
      accessibilityState={{ disabled }} onPress={disabled ? undefined : onPress}><Text>{label}</Text></View>
  },
}))
jest.mock('@/components/ui/AppLoadingIndicator', () => ({ AppLoadingIndicator: () => null }))
jest.mock('@/components/chat/ContextCapacitySheet', () => ({ ContextCapacityContent: () => null }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate, i18n: { language: 'en' } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('expo-router', () => ({
  router: { push: (route: unknown) => mockNavigate(route) },
  useNavigation: () => mockNavigation,
  useRoute: () => ({ key: 'conversation-context-editor' }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () =>
  jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: (select: (state: typeof mockSettingsState) => unknown) => select(mockSettingsState),
}))
jest.mock('@/store/chatStore', () => ({
  useChatStore: (select: (state: typeof mockChatState) => unknown) => select(mockChatState),
}))
jest.mock('@/bootstrap/contextCapacityRuntime', () => ({ loadContextCapacity: jest.fn() }))
jest.mock('@/bootstrap/conversationContextPolicyRuntime', () => ({
  loadConversationContextTarget: jest.fn(), saveConversationContextPolicy: jest.fn(),
}))

async function setup(inherit = false) {
  const target: Conversation = {
    id: 'context-fixture', title: 'Context fixture', providerId: 'fixture', model: 'fixture',
    systemPrompt: '', temperature: 0.3, maxTokens: 512, createdAt: 1, updatedAt: 1, messages: [],
    ...(inherit ? {} : { contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1' as const, remoteCompactThreshold: 0.55 } }),
  }
  mockLoadTarget.mockResolvedValue(target)
  const screen = await render(<SettingsEditBoundary><ConversationContextWorkspace conversationId={target.id}
    onOpenGlobal={jest.fn()} loadTarget={mockLoadTarget} loadCapacity={mockLoadCapacity} savePolicy={mockSavePolicy} /></SettingsEditBoundary>)
  expect(await screen.findByTestId('context-threshold-input')).toHaveProp('value', inherit ? '90' : '55')
  return screen
}

let browser: EventTarget
let originalWindow: PropertyDescriptor | undefined
let originalPlatform: typeof Platform.OS
beforeEach(() => {
  jest.clearAllMocks()
  mockConfirm.mockReset().mockResolvedValue(false)
  mockLoadCapacity.mockResolvedValue({ kind: 'empty' })
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  originalPlatform = Platform.OS
  browser = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  Platform.OS = 'web'
})
afterEach(async () => {
  await cleanup()
  Platform.OS = originalPlatform
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

it('protects the first threshold input from browser unload before React renders it', async () => {
  const screen = await setup()
  const clean = new Event('beforeunload', { cancelable: true })
  browser.dispatchEvent(clean)
  expect(clean.defaultPrevented).toBe(false)

  const unload = new Event('beforeunload', { cancelable: true })
  await act(() => {
    screen.getByTestId('context-threshold-input').props.onChangeText('75')
    expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '55')
    browser.dispatchEvent(unload)
  })

  expect(unload.defaultPrevented).toBe(true)
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '75')
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockSavePolicy).not.toHaveBeenCalled()
})

it.each([false, true])('reviews the first threshold input before same-batch leave (approved: %s)', async approved => {
  mockConfirm.mockResolvedValueOnce(approved)
  const screen = await setup()
  await act(async () => {
    screen.getByTestId('context-threshold-input').props.onChangeText('75')
    screen.getByRole('button', { name: 'usage.openConversation' }).props.onPress()
  })

  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockNavigate).toHaveBeenCalledTimes(approved ? 1 : 0)
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', approved ? '55' : '75')
  expect(mockSavePolicy).not.toHaveBeenCalled()
})

it.each([false, true])('immediately permits unload and leave when returning to the baseline (inherited: %s)', async inherit => {
  const screen = await setup(inherit)
  await act(() => screen.getByTestId('context-threshold-input').props.onChangeText('75'))
  const dirty = new Event('beforeunload', { cancelable: true })
  browser.dispatchEvent(dirty)
  expect(dirty.defaultPrevented).toBe(true)

  const unload = new Event('beforeunload', { cancelable: true })
  await act(async () => {
    if (inherit) screen.getByRole('button', { name: 'usage.contextRestore' }).props.onPress()
    else screen.getByTestId('context-threshold-input').props.onChangeText('55')
    browser.dispatchEvent(unload)
    screen.getByRole('button', { name: 'usage.openConversation' }).props.onPress()
  })

  expect(unload.defaultPrevented).toBe(false)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', inherit ? '90' : '55')
  expect(mockSavePolicy).not.toHaveBeenCalled()
})

it.each([false, true])('rejects old discard consent after same-batch threshold edits (restored to reviewed value: %s)', async restoreReviewed => {
  let resolveConfirmation!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveConfirmation = resolve }))
  const screen = await setup()
  await act(() => screen.getByTestId('context-threshold-input').props.onChangeText('75'))
  await act(() => screen.getByRole('button', { name: 'usage.openConversation' }).props.onPress())
  expect(mockConfirm).toHaveBeenCalledTimes(1)

  await act(async () => {
    const change = screen.getByTestId('context-threshold-input').props.onChangeText
    change('80')
    if (restoreReviewed) change('75')
    resolveConfirmation(true)
  })

  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', restoreReviewed ? '75' : '80')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { screen.getByRole('button', { name: 'usage.openConversation' }).props.onPress() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '55')
  expect(mockSavePolicy).not.toHaveBeenCalled()
})
