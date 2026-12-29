import { act, fireEvent, render } from '@testing-library/react-native'
import { Platform } from 'react-native'
import type { ComponentProps } from 'react'
import type { ModelRoutingPlan, ReasoningEffort } from '@/core'
import type { AIProvider } from '@/types/providerContracts'

import { FloatingComposer } from './FloatingComposer'
import type { ModelMenuItem } from './FloatingComposerSurfaces'
import { ChatComposerRetentionContext } from './useChatWorkspaceRetention'

const mockMeasureInWindow = jest.fn()
const mockSelectorButton = {}
let mockReasoningOptions: ReasoningEffort[] = []
jest.mock('react-native', () => {
  const runtime = jest.requireActual('react-native')
  const React = require('react')
  const MockView = React.forwardRef((props: unknown, ref: unknown) => {
    React.useImperativeHandle(ref, () => ({
      measureInWindow: mockMeasureInWindow,
      contains: (target: unknown) => target === mockSelectorButton,
    }))
    return React.createElement(runtime.View, props)
  })
  return new Proxy(runtime, {
    get: (target, property) => property === 'View' ? MockView : Reflect.get(target, property),
  })
})

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({
    colors: require('@/theme/colors').getColors('light', 'minimal'),
    canonicalThemeId: 'minimal', isDark: false, isLiquidGlass: false,
  }),
}))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector({
    settings: { modelDisplayAliases: {}, modelRoutingPlans: [], hapticsEnabled: false },
  }),
}))
jest.mock('@/store/chatStore', () => ({
  useChatStore: (selector: (state: unknown) => unknown) => selector({
    draftConversationIds: new Set(['transient-chat', 'branch', 'scene']),
    setupDraftId: 'transient-chat',
  }),
}))
jest.mock('@/components/ui/AppIcon', () => ({
  AppIcon: () => null, appIconStroke: { strong: 2 },
}))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({
  ProviderBrandIcon: () => null, resolveProviderBrand: () => 'generic',
}))
jest.mock('@/components/ui/isle', () => ({
  ISLE_MIN_TOUCH_TARGET: 44, IslePressable: require('react-native').Pressable,
}))
jest.mock('./chatIdentityPresentation', () => ({
  ...jest.requireActual('./chatIdentityPresentation'), resolveChatModelDisplayName: () => 'Model',
}))
jest.mock('./useComposerReasoningControl', () => ({
  useComposerReasoningControl: ({ value }: { value?: ReasoningEffort }) => ({ options: mockReasoningOptions, value }),
}))
jest.mock('./ComposerReasoningBar', () => ({
  ComposerReasoningBar: ({ value }: { value?: ReasoningEffort }) => require('react').createElement(require('react-native').View, {
    testID: 'reasoning-control', accessibilityValue: { text: value },
  }),
}))
jest.mock('./FloatingComposerControls', () => ({ ComposerToolButton: () => null }))
jest.mock('./RuntimeRepairIntentCard', () => ({ RuntimeRepairIntentCard: () => null }))
jest.mock('./Composer', () => ({
  Composer: ({ leadingAccessory, middleAccessory, draftPersistenceKey }: {
    leadingAccessory: unknown; middleAccessory: unknown; draftPersistenceKey?: string
  }) => require('react').createElement(require('react-native').View, { testID: 'composer', draftPersistenceKey }, leadingAccessory, middleAccessory),
}))
jest.mock('./FloatingComposerSurfaces', () => ({
  ComposerOverlay: ({ children }: { children: unknown }) =>
    require('react').createElement(require('react-native').View, null, children),
  ModelSelector: ({ testID, onPress, accessibilityLabel }: {
    testID: string
    onPress: () => void
    accessibilityLabel: string
  }) => require('react').createElement(require('react-native').Pressable, {
    testID, onPress, accessibilityRole: 'button', accessibilityLabel,
  }),
  ModelMenu: ({ visible, anchor, items, selectedId, onSelect }: {
    visible: boolean; anchor: unknown; items: ModelMenuItem[]; selectedId?: string; onSelect: (item: ModelMenuItem) => boolean
  }) => visible
    ? require('react').createElement(require('react-native').View, {
      testID: 'focus-test-model-menu', accessibilityValue: { text: JSON.stringify(anchor) },
    }, items.map(item => require('react').createElement(require('react-native').Pressable, {
      key: item.id, accessibilityRole: 'radio', accessibilityLabel: item.modelLabel,
      accessibilityValue: { text: item.providerLabel },
      accessibilityState: { checked: item.id === selectedId }, onPress: () => onSelect(item),
    })))
    : null,
}))

function props(): ComponentProps<typeof FloatingComposer> {
  return {
    insets: { top: 0, right: 0, bottom: 0, left: 0 },
    streaming: false, commands: [], references: [],
    multimodalPolicy: {} as ComponentProps<typeof FloatingComposer>['multimodalPolicy'],
    reasoningEffort: undefined, provider: undefined,
    conversation: { id: 'focus-test-conversation', title: 'Focus test', messages: [] } as never,
    requestedOutput: 'auto', showReasoning: false, showReasoningControl: false,
    systemPrompt: '', keyboardLift: 0,
    keyboardMotion: { durationMs: 0, easing: 'keyboard', phase: 'hide' },
    onReasoningChange: jest.fn(), onSystemPromptChange: jest.fn(), onOpenModelPicker: jest.fn(),
    onOpenKnowledge: jest.fn(), onToggleRequestedOutput: jest.fn(), onClearPending: jest.fn(),
    disabled: false, onStop: jest.fn(), onReferenceSelected: jest.fn(),
    onSend: jest.fn(), onSendWhileStreaming: jest.fn(),
    panel: null, onPanelChange: jest.fn(), onCollapseTools: jest.fn(),
    onLayoutHeight: jest.fn(), motion: 'none',
  }
}

async function mount(platform: string, overrides: Partial<ComponentProps<typeof FloatingComposer>> = {}) {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: platform })
  const input = { ...props(), ...overrides }
  let measured: ((x: number, y: number, width: number, height: number) => void) | undefined
  const measureInWindow = mockMeasureInWindow.mockReset().mockImplementation(callback => { measured = callback })
  const screen = await render(<FloatingComposer {...input} />)
  const finishMeasurement = async () => {
    expect(measured).toBeDefined()
    await act(() => measured!(26, 357, 44, 44))
  }
  return { input, screen, measureInWindow, finishMeasurement }
}

const originalPlatform = Object.getOwnPropertyDescriptor(Platform, 'OS')!
afterEach(() => {
  Object.defineProperty(Platform, 'OS', originalPlatform)
  mockReasoningOptions = []
})

it('keeps the first-turn draft during setup handoff but never gives it to an imported namesake', async () => {
  const { input, screen } = await mount('android', { conversation: { ...props().conversation, id: '__setup__' }, setup: true })
  const setup = screen.getByTestId('composer')
  expect(setup.props.draftPersistenceKey).toBe('__setup__')
  await screen.rerender(<FloatingComposer {...input} setup={false} />)
  const imported = screen.getByTestId('composer')
  expect(imported).not.toBe(setup)
  expect(imported.props.draftPersistenceKey).toBeTruthy()
  expect(imported.props.draftPersistenceKey).not.toBe('__setup__')
  await screen.rerender(<FloatingComposer {...input} setup={false} conversation={{ ...input.conversation, id: 'transient-chat' }} />)
  expect(screen.getByTestId('composer').props.draftPersistenceKey).toBe('__setup__')
})

it('isolates a branch even after clearing its history and keeps a new scene separate from both editors', async () => {
  const { input, screen } = await mount('android', { setup: true })
  const setup = screen.getByTestId('composer')
  const branch = { ...input.conversation, id: 'branch', messages: [
    { id: 'copied', role: 'user' as const, status: 'done' as const, timestamp: 1, content: 'Original question' },
  ] }
  await screen.rerender(<FloatingComposer {...input} setup={false} conversation={branch} />)
  const editor = screen.getByTestId('composer')
  expect(editor).not.toBe(setup)
  expect(editor.props.draftPersistenceKey).toBe('branch')
  await screen.rerender(<FloatingComposer {...input} setup={false} conversation={{ ...branch, messages: [] }} />)
  expect(screen.getByTestId('composer')).toBe(editor)
  await screen.rerender(<FloatingComposer {...input} setup={false} conversation={{ ...input.conversation, id: 'scene' }} />)
  expect(screen.getByTestId('composer').props.draftPersistenceKey).toBe('scene')
  await screen.rerender(<FloatingComposer {...input} />)
  expect(screen.getByTestId('composer').props.draftPersistenceKey).toBe('__setup__')
})

it('keeps the native prompt input while typing and replaces it when switching conversations', async () => {
  const { input, screen } = await mount('android', { panel: 'prompt' })
  const first = screen.getByLabelText('chat.systemPrompt')
  await screen.rerender(<FloatingComposer {...input} systemPrompt="Typing" />)
  expect(screen.getByLabelText('chat.systemPrompt')).toBe(first)

  await screen.rerender(<FloatingComposer {...input} conversation={{ ...input.conversation, id: 'second' }} systemPrompt="New prompt" />)
  const second = screen.getByLabelText('chat.systemPrompt')
  expect(second).not.toBe(first)
  expect(second.props.value).toBe('New prompt')
})

it('shows reasoning in the composer only when the selected model has choices', async () => {
  const input = { ...props(), showReasoningControl: true }
  const screen = await render(<FloatingComposer {...input} />)
  expect(screen.queryByTestId('reasoning-control')).toBeNull()

  mockReasoningOptions = ['low', 'high']
  await screen.rerender(<FloatingComposer {...input} showReasoning reasoningEffort="high" />)
  expect(screen.getByTestId('reasoning-control').props.accessibilityValue.text).toBe('high')

  mockReasoningOptions = []
  await screen.rerender(<FloatingComposer {...input} showReasoning />)
  expect(screen.queryByTestId('reasoning-control')).toBeNull()
})

it('keeps Web focus on mouse down and opens only after the click measures the selector', async () => {
  const { input, screen, measureInWindow, finishMeasurement } = await mount('web')
  const preventDefault = jest.fn()
  await fireEvent(screen.getByTestId('chat-model-selector'), 'mouseDown', { button: 0, preventDefault })
  expect(preventDefault).toHaveBeenCalledTimes(1)
  expect(input.onPanelChange).not.toHaveBeenCalled()
  expect(input.onCollapseTools).not.toHaveBeenCalled()
  expect(measureInWindow).not.toHaveBeenCalled()
  expect(screen.queryByTestId('focus-test-model-menu')).toBeNull()

  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  expect(input.onPanelChange).toHaveBeenCalledWith(null)
  expect(input.onCollapseTools).toHaveBeenCalledTimes(1)
  expect(measureInWindow).toHaveBeenCalledTimes(1)
  expect(screen.queryByTestId('focus-test-model-menu')).toBeNull()
  await finishMeasurement()
  expect(screen.getByTestId('focus-test-model-menu').props.accessibilityValue.text)
    .toBe(JSON.stringify({ x: 26, y: 357, width: 44, height: 44 }))
  expect(input.onOpenModelPicker).not.toHaveBeenCalled()
})

it('keeps the Web selector through Shift+Tab and the menu focus trap without carrying it into another chat', async () => {
  const { input, screen, finishMeasurement } = await mount('web')
  const selector = screen.getByTestId('chat-model-selector')
  await fireEvent(screen.getByTestId('composer'), 'blur', { relatedTarget: mockSelectorButton })
  await screen.rerender(<FloatingComposer {...input} showModelSelector={false} />)
  expect(screen.getByTestId('chat-model-selector')).toBe(selector)
  expect(input.onCollapseTools).not.toHaveBeenCalled()
  await fireEvent.press(selector)
  await finishMeasurement()
  // Native fireEvent stops at Pressable; send the bubbled Web focus event to its container.
  await fireEvent(screen.getByTestId('composer'), 'blur', { target: mockSelectorButton, relatedTarget: {} })
  expect(screen.getByTestId('focus-test-model-menu')).toBeTruthy()
  expect(screen.getByTestId('chat-model-selector')).toBe(selector)
  await screen.rerender(<FloatingComposer {...input} showModelSelector={false} conversation={{ ...input.conversation, id: 'other' }} />)
  expect(screen.queryByTestId('chat-model-selector')).toBeNull()
})

it.each(['web', 'android'])('only retains focus for a Web transfer to the selector and releases it on exit (%s)', async platform => {
  const { input, screen } = await mount(platform)
  await fireEvent(screen.getByTestId('composer'), 'blur', { relatedTarget: mockSelectorButton })
  await screen.rerender(<FloatingComposer {...input} showModelSelector={false} />)
  if (platform === 'web') {
    expect(screen.getByTestId('chat-model-selector')).toBeTruthy()
    await fireEvent(screen.getByTestId('composer'), 'blur', { target: mockSelectorButton, relatedTarget: null })
  }
  expect(screen.queryByTestId('chat-model-selector')).toBeNull()
  await screen.rerender(<FloatingComposer {...input} />)
  await fireEvent(screen.getByTestId('composer'), 'blur', { relatedTarget: {} })
  await screen.rerender(<FloatingComposer {...input} showModelSelector={false} />)
  expect(screen.queryByTestId('chat-model-selector')).toBeNull()
})

it.each(['switch chats', 'open tools'])('ignores a late selector measurement after %s', async action => {
  const { input, screen, finishMeasurement } = await mount('android')
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  if (action === 'switch chats') {
    await screen.rerender(<FloatingComposer {...input} conversation={{ ...input.conversation, id: 'other' }} />)
  } else {
    await screen.rerender(<FloatingComposer {...input} panel="more" />)
  }
  await screen.rerender(<FloatingComposer {...input} />)
  await finishMeasurement()
  expect(screen.queryByTestId('focus-test-model-menu')).toBeNull()
})

it('closes an open model menu when a different conversation takes over', async () => {
  const { input, screen, finishMeasurement } = await mount('web')
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await finishMeasurement()
  expect(screen.getByTestId('focus-test-model-menu')).toBeTruthy()
  await screen.rerender(<FloatingComposer {...input} conversation={{ ...input.conversation, id: 'other' }} />)
  expect(screen.queryByTestId('focus-test-model-menu')).toBeNull()
})

it('discards a pending menu when the editor is handed to a different route for the same chat', async () => {
  const input = props()
  const workspace = (retain: boolean) => <ChatComposerRetentionContext.Provider value={retain}>
    <FloatingComposer {...input} />
  </ChatComposerRetentionContext.Provider>
  const measure = mockMeasureInWindow.mockReset()
  const screen = await render(workspace(true))
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await screen.rerender(workspace(false))
  expect(screen.queryByTestId('chat-model-selector')).toBeNull()
  await act(() => measure.mock.calls[0][0](26, 357, 44, 44))
  expect(screen.queryByTestId('focus-test-model-menu')).toBeNull()
  await screen.rerender(workspace(true))
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await act(() => measure.mock.calls[1][0](26, 357, 44, 44))
  expect(screen.getByTestId('focus-test-model-menu')).toBeTruthy()
})

it('keeps the latest selector position when measurements finish out of order', async () => {
  const { screen, measureInWindow, finishMeasurement } = await mount('android')
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  const firstMeasurement = measureInWindow.mock.calls[0][0]
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await finishMeasurement()
  await act(() => firstMeasurement(32, 580, 44, 44))
  expect(screen.getByTestId('focus-test-model-menu').props.accessibilityValue.text)
    .toBe(JSON.stringify({ x: 26, y: 357, width: 44, height: 44 }))
})

it('offers the expanded matching group from the quick menu without altering the active group', async () => {
  const model = 'gpt-4o-mini'
  const providers: AIProvider[] = ['a', 'b', 'c'].map(id => ({ id, name: id, type: 'openai', apiKey: '', enabled: true,
    models: [model], manualModels: [model] }))
  const members = providers.slice(0, 2).map(provider => ({ providerId: provider.id, model }))
  const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'saved', name: 'Saved group', mode: 'group',
    primary: members[0], crossProvider: 'allow', group: { model, members, strategy: 'priority' } }
  const onSwitchModel = jest.fn(() => true)
  const conversation = { ...props().conversation, providerId: 'a', model, routingPlan: plan }
  const { input, screen, finishMeasurement } = await mount('web', { conversation, provider: providers[0],
    switchableProviders: providers.slice(0, 2), onSwitchModel })

  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await finishMeasurement()
  expect(screen.getByRole('radio', { name: 'Saved group' }).props.accessibilityState.checked).toBe(true)
  expect(screen.queryByRole('radio', { name: 'routing.allMatchingGroup' })).toBeNull()

  await screen.rerender(<FloatingComposer {...input} switchableProviders={providers} />)
  expect(screen.getByRole('radio', { name: 'Saved group' }).props.accessibilityState.checked).toBe(true)
  expect(onSwitchModel).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('radio', { name: 'routing.allMatchingGroup' }))
  expect(onSwitchModel).toHaveBeenCalledTimes(1)
  expect(onSwitchModel).toHaveBeenCalledWith(providers[0], model, expect.objectContaining({ crossProvider: 'ask',
    group: { model, strategy: 'round-robin', members: [...members, { providerId: 'c', model }] },
  }))
})

it('identifies same-name connections and route targets without exposing private paths or internal IDs', async () => {
  const model = 'gpt-4o-mini'
  const providers: AIProvider[] = ['second', 'first', 'third'].map(id => ({
    id, name: 'Team', type: 'openai', apiKey: '', enabled: true, models: [model], manualModels: [model],
    baseUrl: 'https://' + (id === 'third' ? 'other.test' : 'team.test') + '/' + id + '/v1',
  }))
  const primary = { providerId: providers[0].id, model }
  const backup = { providerId: providers[1].id, model }
  const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'saved', name: 'Work', mode: 'fallback',
    primary, backup, crossProvider: 'ask' }
  const onSwitchModel = jest.fn(() => true)
  const conversation = { ...props().conversation, ...primary, routingPlan: plan }
  const { input, screen, finishMeasurement } = await mount('web', { conversation, provider: providers[0],
    switchableProviders: providers, onSwitchModel })
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await finishMeasurement()
  const options = screen.getAllByRole('radio', { name: 'Model' })
  expect(options.map(item => item.props.accessibilityValue.text)).toEqual([
    'Team · team.test · 2', 'Team · team.test · 1', 'Team · other.test',
  ])
  const route = () => screen.getByRole('radio', { name: 'Work' }).props.accessibilityValue.text
  expect(route()).toBe('routing.fallback · Team · team.test · 2 · gpt-4o-mini → Team · team.test · 1 · gpt-4o-mini')
  await fireEvent.press(options[1])
  expect(onSwitchModel).toHaveBeenCalledWith(providers[1], model, undefined)
  await screen.rerender(<FloatingComposer {...input} switchableProviders={[{ ...providers[0], name: '', baseUrl: undefined }]} />)
  expect(route()).toBe('routing.fallback · providerSettings.customProvider · gpt-4o-mini → routing.memberUnavailable · gpt-4o-mini')
  expect(screen.getByRole('radio', { name: 'Model' }).props.accessibilityValue.text).toBe('providerSettings.customProvider')
})

it.each(['b:c', 'd:c'])('matches only the current provider/model identity for %s', async model => {
  const providers: AIProvider[] = [
    { id: 'a:b', name: 'Connection A', type: 'openai', apiKey: '', enabled: true, models: ['c'], manualModels: ['c'] },
    { id: 'a', name: 'Connection B', type: 'openai', apiKey: '', enabled: true, models: [model], manualModels: [model] },
  ]
  const onSwitchModel = jest.fn(() => true)
  const conversation = { ...props().conversation, providerId: providers[1].id, model }
  const { input, screen, finishMeasurement } = await mount('web', {
    conversation, provider: providers[1], switchableProviders: providers, onSwitchModel,
  })

  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await finishMeasurement()
  const choices = screen.getAllByRole('radio')
  expect(choices).toHaveLength(2)
  expect(choices.map(choice => choice.props.accessibilityState.checked)).toEqual([false, true])
  await fireEvent.press(choices[0])
  await fireEvent.press(choices[1])
  expect(onSwitchModel.mock.calls).toEqual([
    [providers[0], 'c', undefined],
    [providers[1], model, undefined],
  ])

  await screen.rerender(<FloatingComposer {...input} provider={providers[0]} conversation={{ ...conversation, providerId: providers[0].id, model: 'c' }} />)
  expect(screen.getAllByRole('radio').map(choice => choice.props.accessibilityState.checked)).toEqual([true, false])

  await screen.rerender(<FloatingComposer {...input} conversation={{ ...conversation, model: null }} />)
  expect(screen.getAllByRole('radio').map(choice => choice.props.accessibilityState.checked)).toEqual([false, false])
})

it.each(['web', 'android'])('retains the current model beyond the quick sample on %s and follows later choices', async platform => {
  const provider: AIProvider = { id: 'gateway', name: 'Gateway', type: 'openai-compatible', apiKey: '', enabled: true,
    models: Array.from({ length: 213 }, (_, index) => `supplier/model-${index}`), lastModelSyncStatus: 'ok' }
  const conversation = { ...props().conversation, providerId: provider.id, model: provider.models[200] }
  const onSwitchModel = jest.fn(() => true)
  const { input, screen, finishMeasurement } = await mount(platform, {
    conversation, provider, switchableProviders: [provider], onSwitchModel,
  })

  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await finishMeasurement()
  const checkedChoices = () => screen.getAllByRole('radio').filter(choice => choice.props.accessibilityState.checked)
  expect(screen.getAllByRole('radio')).toHaveLength(24)
  expect(checkedChoices()).toHaveLength(1)
  expect(checkedChoices()[0]).toBe(screen.getAllByRole('radio')[0])
  expect(onSwitchModel).not.toHaveBeenCalled()
  await fireEvent.press(checkedChoices()[0])
  expect(onSwitchModel).toHaveBeenLastCalledWith(provider, provider.models[200], undefined)

  for (const model of [provider.models[1], provider.models[201]]) {
    await screen.rerender(<FloatingComposer {...input} conversation={{ ...conversation, model }} />)
    expect(screen.getAllByRole('radio')).toHaveLength(24)
    expect(checkedChoices()).toHaveLength(1)
    await fireEvent.press(checkedChoices()[0])
    expect(onSwitchModel).toHaveBeenLastCalledWith(provider, model, undefined)
  }
})

it.each(['policy', 'deselected', 'removed', 'disabled'] as const)('removes a retained quick model when it becomes %s without changing the preference', async reason => {
  const provider: AIProvider = { id: 'gateway', name: 'Gateway', type: 'openai-compatible', apiKey: '', enabled: true,
    models: Array.from({ length: 25 }, (_, index) => `supplier/model-${index}`), lastModelSyncStatus: 'ok' }
  const model = provider.models[24]
  const conversation = { ...props().conversation, providerId: provider.id, model }
  const onSwitchModel = jest.fn(() => true)
  const { input, screen, finishMeasurement } = await mount('web', {
    conversation, provider, switchableProviders: [provider], onSwitchModel,
  })
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await finishMeasurement()
  expect(screen.getAllByRole('radio').filter(choice => choice.props.accessibilityState.checked)).toHaveLength(1)

  const changed = reason === 'deselected' ? { ...provider, enabledModels: provider.models.slice(0, 24) }
    : reason === 'removed' ? { ...provider, models: provider.models.slice(0, 24) }
    : reason === 'disabled' ? { ...provider, enabled: false } : provider
  await screen.rerender(<FloatingComposer {...input} provider={changed} switchableProviders={[changed]}
    modelAccessSettings={reason === 'policy' ? { modelBlocklist: [model] } : undefined} />)
  expect(screen.queryAllByRole('radio')).toHaveLength(reason === 'disabled' ? 0 : 24)
  expect(screen.queryAllByRole('radio').some(choice => choice.props.accessibilityState.checked)).toBe(false)
  expect(onSwitchModel).not.toHaveBeenCalled()
  expect(conversation.model).toBe(model)
})

it('keeps an active route distinct from its primary model outside the quick sample', async () => {
  const provider: AIProvider = { id: 'gateway', name: 'Gateway', type: 'openai-compatible', apiKey: '', enabled: true,
    models: Array.from({ length: 25 }, (_, index) => 'model-' + index), lastModelSyncStatus: 'ok' }
  const primary = { providerId: provider.id, model: provider.models[24] }
  const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'saved', name: 'Work',
    mode: 'fixed', primary, crossProvider: 'ask' }
  const conversation = { ...props().conversation, ...primary, routingPlan: plan }
  const onSwitchModel = jest.fn(() => true)
  const { input, screen, finishMeasurement } = await mount('web', {
    conversation, provider, switchableProviders: [provider], onSwitchModel,
  })
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  await finishMeasurement()
  expect(screen.getByRole('radio', { name: 'Work' })).toBeChecked()
  const direct = screen.getAllByRole('radio', { name: 'Model' })
  expect(direct).toHaveLength(24)
  expect(direct.some(choice => choice.props.accessibilityState.checked)).toBe(false)
  await fireEvent.press(direct[0])
  expect(onSwitchModel).toHaveBeenCalledWith(provider, provider.models[0], undefined)

  await screen.rerender(<FloatingComposer {...input} conversation={{ ...conversation, routingPlan: undefined }} />)
  expect(screen.getAllByRole('radio')[0]).toBeChecked()
  await fireEvent.press(screen.getAllByRole('radio')[0])
  expect(onSwitchModel).toHaveBeenLastCalledWith(provider, primary.model, undefined)
})

it('preserves the Web middle and right mouse button defaults without opening a menu', async () => {
  const { input, screen, measureInWindow } = await mount('web')
  const preventDefault = jest.fn()
  for (const button of [1, 2])
    await fireEvent(screen.getByTestId('chat-model-selector'), 'mouseDown', { button, preventDefault })
  expect(preventDefault).not.toHaveBeenCalled()
  expect(measureInWindow).not.toHaveBeenCalled()
  expect(input.onCollapseTools).not.toHaveBeenCalled()
  expect(screen.queryByTestId('focus-test-model-menu')).toBeNull()
})

it.each(['android', 'ios'])('keeps the native %s press and measured anchor flow', async platform => {
  const { input, screen, measureInWindow, finishMeasurement } = await mount(platform)
  const preventDefault = jest.fn()
  await fireEvent(screen.getByTestId('chat-model-selector'), 'mouseDown', { button: 0, preventDefault })
  expect(preventDefault).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByTestId('chat-model-selector'))
  expect(input.onPanelChange).toHaveBeenCalledWith(null)
  expect(input.onCollapseTools).toHaveBeenCalledTimes(1)
  expect(measureInWindow).toHaveBeenCalledTimes(1)
  await finishMeasurement()
  expect(screen.getByTestId('focus-test-model-menu').props.accessibilityValue.text)
    .toBe(JSON.stringify({ x: 26, y: 357, width: 44, height: 44 }))
})
