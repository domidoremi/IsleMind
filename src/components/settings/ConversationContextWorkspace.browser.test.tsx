import { act, cleanup, render } from '@testing-library/react-native'
import { Platform } from 'react-native'
import type { Conversation } from '@/types/chatContracts'
import type { ContextCapacityLoadResult } from '@/bootstrap/contextCapacityRuntime'
import type { saveConversationContextPolicy } from '@/bootstrap/conversationContextPolicyRuntime'
import { conversationContextPolicyRevision } from '@/modules/conversations'
import { SettingsEditBoundary } from './SettingsEditBoundary'
import { ConversationContextWorkspace } from './ConversationContextWorkspace'

const mockConfirm = jest.fn()
const mockNavigate = jest.fn()
const mockDialog = { confirm: mockConfirm }
const mockNavigation = { dispatch: jest.fn() }
const mockTranslate = (key: string) => key
const mockSettingsState = { settings: { remoteCompactThreshold: 0.9, remoteCompactMode: 'local' } }
const mockChatState = { conversations: [] as Conversation[] }
const mockLoadTarget = jest.fn<Promise<Conversation | undefined>, [string, AbortSignal?]>()
const mockLoadCapacity = jest.fn<Promise<ContextCapacityLoadResult>, [string, AbortSignal?]>()
let mockFocused = true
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
  useIsFocused: () => mockFocused,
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
  loadConversationContextSummary: jest.fn(), saveConversationContextPolicy: jest.fn(),
}))

function conversationFixture(inherit = false): Conversation {
  return {
    id: 'context-fixture', title: 'Context fixture', providerId: 'fixture', model: 'fixture',
    systemPrompt: '', temperature: 0.3, maxTokens: 512, createdAt: 1, updatedAt: 1, messages: [],
    ...(inherit ? {} : { contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1' as const, remoteCompactThreshold: 0.55 } }),
  }
}

async function setup(inherit = false) {
  const target = conversationFixture(inherit)
  mockLoadTarget.mockResolvedValue(target)
  const screen = await render(workspace(target.id))
  expect(await screen.findByTestId('context-threshold-input')).toHaveProp('value', inherit ? '90' : '55')
  return screen
}

function workspace(conversationId: string) {
  return <SettingsEditBoundary><ConversationContextWorkspace conversationId={conversationId}
    onOpenGlobal={jest.fn()} loadTarget={mockLoadTarget} loadCapacity={mockLoadCapacity} savePolicy={mockSavePolicy} /></SettingsEditBoundary>
}

function otherConversationFixture(): Conversation {
  return {
    ...conversationFixture(), id: 'context-b', title: 'Context B',
    contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.65 },
  }
}

async function switchTarget(screen: Awaited<ReturnType<typeof setup>>, target: Conversation) {
  mockLoadTarget.mockResolvedValue(target)
  await screen.rerender(workspace(target.id))
  expect(await screen.findByText(target.title)).toBeOnTheScreen()
}

let browser: EventTarget
let originalWindow: PropertyDescriptor | undefined
let originalPlatform: typeof Platform.OS
beforeEach(() => {
  jest.clearAllMocks()
  mockFocused = true
  mockConfirm.mockReset().mockResolvedValue(false)
  mockSavePolicy.mockReset()
  mockLoadCapacity.mockResolvedValue({ kind: 'empty' })
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  originalPlatform = Platform.OS
  browser = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  Platform.OS = 'web'
})

async function prepareApply() {
  const screen = await setup()
  await act(() => screen.getByTestId('context-threshold-input').props.onChangeText('75'))
  await act(() => screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress())
  expect(screen.getByTestId('context-policy-apply')).not.toBeDisabled()
  return screen
}

it.each(['success', 'failure'] as const)('blocks same-batch conversation navigation until policy save %s settles', async outcome => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof saveConversationContextPolicy>>>()
  mockSavePolicy.mockReturnValueOnce(pending.promise)
  mockConfirm.mockResolvedValue(true)
  const screen = await prepareApply()
  const apply = screen.getByTestId('context-policy-apply').props.onPress
  const openConversation = screen.getByRole('button', { name: 'usage.openConversation' }).props.onPress
  const committed: Conversation = {
    ...conversationFixture(), updatedAt: 2,
    contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.75 },
  }
  const saved = { conversation: committed, persisted: true }
  try {
    await act(async () => { apply(); openConversation() })
    expect(mockSavePolicy).toHaveBeenCalledTimes(1)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '75')
    expect(screen.getByTestId('context-policy-apply')).toBeDisabled()
    const pendingUnload = new Event('beforeunload', { cancelable: true })
    browser.dispatchEvent(pendingUnload)
    expect(pendingUnload.defaultPrevented).toBe(true)

    await act(async () => {
      if (outcome === 'success') pending.resolve(saved)
      else pending.reject(new Error('Synthetic local persistence failure'))
      await pending.promise.catch(() => undefined)
    })
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '75')
    const settledUnload = new Event('beforeunload', { cancelable: true })
    browser.dispatchEvent(settledUnload)
    expect(settledUnload.defaultPrevented).toBe(outcome === 'failure')

    if (outcome === 'failure') {
      expect(screen.getByTestId('context-policy-feedback')).toHaveTextContent('usage.contextSaveFailed')
      expect(screen.getByTestId('context-policy-apply')).not.toBeDisabled()
      mockConfirm.mockResolvedValueOnce(false)
      await act(async () => { screen.getByRole('button', { name: 'usage.openConversation' }).props.onPress() })
      expect(mockConfirm).toHaveBeenCalledTimes(1)
      expect(mockNavigate).not.toHaveBeenCalled()
      expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '75')
      mockSavePolicy.mockResolvedValueOnce(saved)
      await act(async () => { screen.getByTestId('context-policy-apply').props.onPress() })
      expect(mockSavePolicy).toHaveBeenCalledTimes(2)
    }

    expect(screen.getByTestId('context-policy-feedback')).toHaveTextContent('usage.contextSaved')
    expect(mockNavigate).not.toHaveBeenCalled()
    await act(async () => { screen.getByRole('button', { name: 'usage.openConversation' }).props.onPress() })
    expect(mockNavigate).toHaveBeenCalledTimes(1)
    expect(mockConfirm).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0)
    expect(mockSavePolicy).toHaveBeenCalledTimes(outcome === 'failure' ? 2 : 1)
  } finally {
    await act(async () => { pending.resolve(saved); await pending.promise.catch(() => undefined) })
  }
})

it('does not block a new conversation on an earlier pending policy save', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof saveConversationContextPolicy>>>()
  mockSavePolicy.mockReturnValueOnce(pending.promise)
  const screen = await prepareApply()
  await act(() => screen.getByTestId('context-policy-apply').props.onPress())
  const next = otherConversationFixture()
  const settled = { conversation: {
    ...conversationFixture(), updatedAt: 2,
    contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1' as const, remoteCompactThreshold: 0.75 },
  }, persisted: true }
  try {
    await switchTarget(screen, next)
    await act(async () => { screen.getByRole('button', { name: 'usage.openConversation' }).props.onPress() })
    expect(mockSavePolicy).toHaveBeenCalledTimes(1)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockNavigate).toHaveBeenCalledTimes(1)
    expect(mockNavigate).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: next.id, returnTo: 'settings' } })
    expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '65')
    expect(screen.queryByTestId('context-policy-feedback')).toBeNull()
  } finally {
    await act(async () => { pending.resolve(settled); await pending.promise })
  }
  expect(mockSavePolicy).toHaveBeenCalledTimes(1)
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '65')
  expect(screen.queryByTestId('context-policy-feedback')).toBeNull()
})

it('refreshes just the receipt on return and ignores an earlier pending read', async () => {
  const pending = Promise.withResolvers<ContextCapacityLoadResult>()
  mockLoadCapacity.mockReturnValueOnce(pending.promise)
  const screen = await prepareApply()
  const id = conversationFixture().id
  const first = mockLoadCapacity.mock.calls[0][1]
  expect(first?.aborted).toBe(false)
  mockFocused = false
  await screen.rerender(workspace(id))
  expect(first?.aborted).toBe(true)
  expect(mockLoadCapacity).toHaveBeenCalledTimes(1)
  mockFocused = true
  await screen.rerender(workspace(id))
  expect(mockLoadCapacity).toHaveBeenCalledTimes(2)
  expect(mockLoadCapacity).toHaveBeenLastCalledWith(id, expect.objectContaining({ aborted: false }))
  await act(() => pending.resolve({ kind: 'unreadable' }))
  expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull()
  expect(mockLoadTarget).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '75')
  expect(screen.getByTestId('context-policy-apply')).not.toBeDisabled()
})

it('cancels pending settings reads on switch and unmount, ignoring a late result', async () => {
  const pending = Promise.withResolvers<Conversation>()
  mockLoadTarget.mockReturnValueOnce(pending.promise)
  const screen = await render(workspace(conversationFixture().id))
  const firstSignal = mockLoadTarget.mock.calls[0][1]
  expect(firstSignal?.aborted).toBe(false)
  const next = otherConversationFixture()
  await switchTarget(screen, next)
  expect(firstSignal?.aborted).toBe(true)
  const nextSignal = mockLoadTarget.mock.calls[1][1]
  expect(nextSignal?.aborted).toBe(false)
  await act(() => pending.resolve(conversationFixture()))
  expect(screen.getByText(next.title)).toBeOnTheScreen()
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '65')
  await screen.unmount()
  expect(nextSignal?.aborted).toBe(true)
})

it('previews the current threshold input before the same batch renders', async () => {
  const screen = await setup()
  await act(() => {
    screen.getByTestId('context-threshold-input').props.onChangeText('75')
    screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress()
  })

  expect(screen.getByTestId('context-policy-preview')).toBeOnTheScreen()
  expect(screen.getByTestId('context-policy-apply')).not.toBeDisabled()
  expect(mockSavePolicy).not.toHaveBeenCalled()
})

it('reports invalid current threshold input rather than previewing the old same-batch value', async () => {
  const screen = await setup()
  await act(() => {
    screen.getByTestId('context-threshold-input').props.onChangeText('invalid threshold')
    screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress()
  })

  expect(screen.queryByTestId('context-policy-preview')).toBeNull()
  expect(screen.getByTestId('context-policy-feedback')).toHaveTextContent('usage.contextInvalid')
  expect(mockSavePolicy).not.toHaveBeenCalled()
})

it.each([false, true])('does not apply old preview consent after same-batch editing (restored: %s)', async restored => {
  const screen = await prepareApply()
  const apply = screen.getByTestId('context-policy-apply').props.onPress
  mockSavePolicy.mockImplementation(async (_id, override) => ({
    conversation: { ...conversationFixture(), contextPolicyOverride: override, updatedAt: 2 }, persisted: true,
  }))
  await act(async () => {
    const change = screen.getByTestId('context-threshold-input').props.onChangeText
    change('80')
    if (restored) change('75')
    apply()
  })

  expect(mockSavePolicy).not.toHaveBeenCalled()
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', restored ? '75' : '80')
  expect(screen.queryByTestId('context-policy-preview')).toBeNull()
})

it('applies the newly previewed live threshold from an earlier enabled callback in the same batch', async () => {
  const screen = await prepareApply()
  const apply = screen.getByTestId('context-policy-apply').props.onPress
  mockSavePolicy.mockImplementation(async (_id, override) => ({
    conversation: { ...conversationFixture(), contextPolicyOverride: override, updatedAt: 2 }, persisted: true,
  }))
  await act(async () => {
    screen.getByTestId('context-threshold-input').props.onChangeText('80')
    screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress()
    apply()
  })

  expect(mockSavePolicy).toHaveBeenCalledTimes(1)
  expect(mockSavePolicy).toHaveBeenCalledWith('context-fixture', {
    schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.8,
  }, expect.any(String))
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '80')
})

it('preserves input arriving during a pending policy save and retries from the committed revision', async () => {
  const screen = await prepareApply()
  const change = screen.getByTestId('context-threshold-input').props.onChangeText
  let complete: (result: Awaited<ReturnType<typeof saveConversationContextPolicy>>) => void = () => { throw new Error('Save has not started') }
  const pending = new Promise<Awaited<ReturnType<typeof saveConversationContextPolicy>>>(resolve => { complete = resolve })
  mockSavePolicy.mockReturnValueOnce(pending)
  await act(() => screen.getByTestId('context-policy-apply').props.onPress())
  expect(mockSavePolicy).toHaveBeenCalledTimes(1)
  await act(() => change('80'))
  const committed: Conversation = {
    ...conversationFixture(), updatedAt: 2,
    contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.75 },
  }
  await act(async () => { complete({ conversation: committed, persisted: true }); await pending })

  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '80')
  expect(screen.queryByTestId('context-policy-preview')).toBeNull()
  expect(screen.queryByTestId('context-policy-feedback')).toBeNull()
  expect(screen.queryByRole('button', { name: 'settingsWorkspace.reload' })).toBeNull()
  mockSavePolicy.mockResolvedValueOnce({ conversation: {
    ...committed, updatedAt: 3, contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.8 },
  }, persisted: true })
  await act(() => screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress())
  await act(async () => { screen.getByTestId('context-policy-apply').props.onPress() })
  expect(mockSavePolicy).toHaveBeenNthCalledWith(2, 'context-fixture', {
    schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.8,
  }, conversationContextPolicyRevision(committed))
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '80')
})

it('does not attach an earlier failed save to input entered while that save was pending', async () => {
  const screen = await prepareApply()
  const change = screen.getByTestId('context-threshold-input').props.onChangeText
  let fail: (error: Error) => void = () => { throw new Error('Save has not started') }
  const pending = new Promise<Awaited<ReturnType<typeof saveConversationContextPolicy>>>((_resolve, reject) => { fail = reject })
  mockSavePolicy.mockReturnValueOnce(pending)
  await act(() => screen.getByTestId('context-policy-apply').props.onPress())
  expect(mockSavePolicy).toHaveBeenCalledTimes(1)
  await act(() => change('80'))
  await act(async () => { fail(new Error('Synthetic local persistence failure')); await pending.catch(() => undefined) })

  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '80')
  expect(screen.queryByTestId('context-policy-feedback')).toBeNull()
  expect(screen.getByTestId('context-policy-apply')).toBeDisabled()
})

it('keeps the new conversation title, input and baseline when the old conversation save completes', async () => {
  const screen = await prepareApply()
  const next = otherConversationFixture()
  let complete: (result: Awaited<ReturnType<typeof saveConversationContextPolicy>>) => void = () => { throw new Error('Save has not started') }
  const pending = new Promise<Awaited<ReturnType<typeof saveConversationContextPolicy>>>(resolve => { complete = resolve })
  mockSavePolicy.mockImplementation(async (id, override) => ({
    conversation: { ...(id === next.id ? next : conversationFixture()), contextPolicyOverride: override, updatedAt: 3 }, persisted: true,
  })).mockReturnValueOnce(pending)
  await act(() => screen.getByTestId('context-policy-apply').props.onPress())
  expect(mockSavePolicy).toHaveBeenCalledTimes(1)
  await switchTarget(screen, next)
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '65')
  await act(async () => {
    complete({ conversation: {
      ...conversationFixture(), updatedAt: 2,
      contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.75 },
    }, persisted: true })
    await pending
  })

  expect(screen.getByText(next.title)).toBeOnTheScreen()
  expect(screen.queryByText('Context fixture')).toBeNull()
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '65')
  expect(screen.queryByTestId('context-policy-feedback')).toBeNull()
  await act(() => screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress())
  expect(screen.getByTestId('context-policy-apply')).toBeDisabled()
  await act(() => screen.getByTestId('context-threshold-input').props.onChangeText('70'))
  await act(() => screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress())
  await act(async () => { screen.getByTestId('context-policy-apply').props.onPress() })
  expect(mockSavePolicy).toHaveBeenNthCalledWith(2, next.id, {
    schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.7,
  }, conversationContextPolicyRevision(next))
})

it('does not start a policy save from an Apply callback captured before unmount', async () => {
  const screen = await prepareApply()
  const apply = screen.getByTestId('context-policy-apply').props.onPress
  mockSavePolicy.mockResolvedValue({ conversation: {
    ...conversationFixture(), contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.75 },
  }, persisted: true })
  await screen.unmount()
  await act(async () => { apply() })
  expect(mockSavePolicy).not.toHaveBeenCalled()
})

it('keeps the new conversation save busy when the old conversation save settles', async () => {
  const screen = await prepareApply()
  const next = otherConversationFixture()
  let completeOld: (result: Awaited<ReturnType<typeof saveConversationContextPolicy>>) => void = () => { throw new Error('Old save has not started') }
  let completeNew: (result: Awaited<ReturnType<typeof saveConversationContextPolicy>>) => void = () => { throw new Error('New save has not started') }
  const oldSave = new Promise<Awaited<ReturnType<typeof saveConversationContextPolicy>>>(resolve => { completeOld = resolve })
  const newSave = new Promise<Awaited<ReturnType<typeof saveConversationContextPolicy>>>(resolve => { completeNew = resolve })
  mockSavePolicy.mockReturnValueOnce(oldSave).mockReturnValueOnce(newSave)
  await act(() => screen.getByTestId('context-policy-apply').props.onPress())
  await switchTarget(screen, next)
  await act(() => screen.getByTestId('context-threshold-input').props.onChangeText('70'))
  await act(() => screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress())
  expect(screen.getByTestId('context-policy-apply')).not.toBeDisabled()
  const newApply = screen.getByTestId('context-policy-apply').props.onPress
  await act(() => newApply())
  expect(mockSavePolicy).toHaveBeenCalledTimes(2)
  await act(async () => { completeOld({ conversation: {
    ...conversationFixture(), updatedAt: 2,
    contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.75 },
  }, persisted: true }); await oldSave })

  try {
    expect(screen.getByText(next.title)).toBeOnTheScreen()
    expect(screen.getByTestId('context-policy-apply')).toBeDisabled()
    expect(screen.getByTestId('context-threshold-input')).toHaveProp('editable', false)
    await act(() => newApply())
    expect(mockSavePolicy).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { completeNew({ conversation: {
      ...next, updatedAt: 3,
      contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.7 },
    }, persisted: true }); await newSave })
  }
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '70')
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('editable', true)
  expect(screen.getByTestId('context-policy-feedback')).toHaveTextContent('usage.contextSaved')
})

it.each(['apply', 'preview'] as const)('retires the old %s callback when a conversation leaves and returns with the same ID', async action => {
  const screen = await prepareApply()
  const oldAction = action === 'apply' ? screen.getByTestId('context-policy-apply').props.onPress
    : screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress
  mockSavePolicy.mockImplementation(async (_id, override) => ({
    conversation: { ...conversationFixture(), contextPolicyOverride: override, updatedAt: 2 }, persisted: true,
  }))
  await switchTarget(screen, otherConversationFixture())
  await switchTarget(screen, conversationFixture())
  await act(() => screen.getByTestId('context-threshold-input').props.onChangeText('80'))
  if (action === 'apply') await act(() => screen.getByRole('button', { name: 'usage.contextPreview' }).props.onPress())
  await act(async () => { oldAction() })

  expect(mockSavePolicy).not.toHaveBeenCalled()
  expect(screen.getByTestId('context-threshold-input')).toHaveProp('value', '80')
  if (action === 'preview') {
    expect(screen.queryByTestId('context-policy-preview')).toBeNull()
    expect(screen.getByTestId('context-policy-apply')).toBeDisabled()
  }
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
