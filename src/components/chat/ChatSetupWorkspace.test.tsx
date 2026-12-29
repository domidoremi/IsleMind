import type { ComponentProps } from 'react'
import { fireEvent, render } from '@testing-library/react-native'
import { Keyboard, Platform } from 'react-native'
import { ChatSetupWorkspace } from './ChatSetupWorkspace'
import { WorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import type { ModelRoutingPlan } from '@/core/modelRoutingPlan'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal', isDark: false,
}) }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({
  ProviderBrandIcon: () => null, resolveProviderBrand: () => 'generic',
}))
jest.mock('./ChatPersistentHeader', () => ({
  ChatPersistentHeader: (props: any) => {
    const { View } = require('react-native')
    return <View testID="setup-header-delegate" {...props} />
  },
}))
jest.mock('./ChatStatusBanners', () => ({ CompressionBanner: () => null }))
jest.mock('./chatScreenFrame', () => ({
  ChatScreenFrame: ({ children }: any) => <>{children}</>,
}))
jest.mock('./theme-experiences/ChatSetupThemeExperience', () => ({
  ChatSetupThemeExperience: ({ chrome, status, content, composer }: any) => <>{chrome}{status}{content}{composer}</>,
}))
jest.mock('./ChatEntryTasks', () => ({
  ChatEntryTasks: (props: any) => {
    const { View } = require('react-native')
    return <View testID="entry-task-delegate" {...props} />
  },
}))
jest.mock('./FloatingComposer', () => ({
  FloatingComposer: (props: any) => {
    const { View } = require('react-native')
    return <View testID="setup-composer-delegate" {...props} />
  },
}))
jest.mock('./ChatAiConfigurationSheet', () => ({
  ChatAiConfigurationSheet: (props: any) => {
    const { View } = require('react-native')
    return <View testID="setup-connection-delegate" {...props} />
  },
}))

type Props = ComponentProps<typeof ChatSetupWorkspace>

function props(): Props {
  return {
    backgroundState: 'idle', collapseQuickTools: jest.fn(), compactViewport: true,
    composerBottomInset: 160, composerCommands: [], composerOutputMode: 'auto', composerPanel: null,
    composerReferences: [], effectiveInitialDraft: 'Keep this unsent draft.', effectiveInitialDraftKey: 'fixture',
    embedded: false, goHistory: jest.fn(), goKnowledge: jest.fn(), goSettings: jest.fn(),
    insets: { top: 0, bottom: 0, left: 0, right: 0 }, keyboardLift: 0,
    keyboardMotion: { durationMs: 1, easing: 'linear', phase: 'hide' }, keyboardVisible: false,
    latestCompression: null, markChromeActive: jest.fn(), modelAccessSettings: {},
    chatComposerPlaceholder: 'Write here', chatEmptyTitle: 'Start a task', motion: 'none',
    onNewConversation: jest.fn(), onStarter: jest.fn(), onToggleComposerOutputMode: jest.fn(),
    setChromeCollapsed: jest.fn(), setComposerFocused: jest.fn(), setComposerHeight: jest.fn(),
    setComposerPanel: jest.fn(), setShowOptions: jest.fn(), settingsTransitionActive: false,
    showOptions: false, showSetupEmptyState: true, topChromeInset: 0, visualTopInset: 0,
    setupState: {
      emptyHeaderTitle: 'Start a task', hasAvailableModel: false, hasEnabledProvider: false,
      modelAccessHasRules: false, openSetupAiConfiguration: jest.fn(), quickModelProviders: [],
      setupConversation: {
        id: 'setup', title: '', providerId: null, model: null, systemPrompt: '',
        temperature: 0.7, maxTokens: 1024, messages: [], createdAt: 0, updatedAt: 0,
      },
      setupMultimodalPolicy: {} as Props['setupState']['setupMultimodalPolicy'],
      applySetupSkill: jest.fn(() => true),
      setupReasoningEffort: undefined, setupSystemPrompt: '', setSetupReasoningEffort: jest.fn(),
      setSetupSystemPrompt: jest.fn(), submitSetup: jest.fn(), supportsSetupReasoningQuick: false,
      switchSetupModel: jest.fn(), switchSetupProviderModel: jest.fn(),
    },
  }
}

afterEach(() => jest.restoreAllMocks())

it('passes the Home send receipt through to the composer', async () => {
  const input = props()
  const screen = await render(<ChatSetupWorkspace {...input} />)
  const onCommitted = jest.fn()
  await fireEvent(screen.getByTestId('setup-composer-delegate'), 'send', 'Read the sign', [], 'composer-first', onCommitted)
  expect(input.setupState.submitSetup).toHaveBeenCalledWith('Read the sign', [], 'composer-first', onCommitted)
  expect(onCommitted).not.toHaveBeenCalled()
})

it.each(['Distinct first label', 'Distinct second label'])('shows the selected model display name in the setup header: %s', async displayName => {
  const input = props()
  input.setupState.hasAvailableModel = true
  input.setupState.hasEnabledProvider = true
  input.setupState.homeProvider = { id: 'connection', name: 'Connection', type: 'openai', apiKey: '', enabled: true, models: ['catalog-model'] }
  input.setupState.setupConversation = { ...input.setupState.setupConversation, providerId: 'connection', model: 'catalog-model' }
  input.setupState.emptyHeaderSubtitle = displayName
  const screen = await render(<ChatSetupWorkspace {...input} />)
  const header = screen.getByTestId('setup-header-delegate')
  expect(header.props.title).toBe(displayName)
  expect(header.props.modelAccessibilityLabel).toBe(`chat.model: ${displayName}`)
  await fireEvent(header, 'modelPress')
  expect(input.setupState.openSetupAiConfiguration).toHaveBeenCalledTimes(1)
  expect(input.setupState.submitSetup).not.toHaveBeenCalled()
})

it('keeps the routing plan name above the selected model display name in the setup header', async () => {
  const input = props()
  input.setupState.hasAvailableModel = true
  input.setupState.emptyHeaderSubtitle = 'Custom model label'
  input.setupState.setupConversation.routingPlan = {
    schema: 'islemind.model-routing-plan.v1', id: 'fixed-plan', name: 'Named routing plan', mode: 'fixed',
    primary: { providerId: 'connection', model: 'catalog-model' }, crossProvider: 'ask',
  }
  const screen = await render(<ChatSetupWorkspace {...input} />)
  const header = screen.getByTestId('setup-header-delegate')
  expect(header.props.title).toBe('Named routing plan')
  expect(header.props.modelAccessibilityLabel).toBe('chat.model: Named routing plan')
})

it('retains the catalog model name when the setup state has no resolved display name', async () => {
  const input = props()
  input.setupState.hasAvailableModel = true
  input.setupState.setupConversation.model = 'catalog-model'
  const screen = await render(<ChatSetupWorkspace {...input} />)
  const header = screen.getByTestId('setup-header-delegate')
  expect(header.props.title).toBe('Catalog Model')
  expect(header.props.modelAccessibilityLabel).toBe('chat.model: Catalog Model')
})

it('conceals an unusably short entry viewport while keeping the original workspace and draft mounted', async () => {
  const input = props()
  const tree = (keyboard = false) => <WorkspaceViewport value={{ width: 320, height: 568, scale: 3, fontScale: 1 }}>
    <ChatSetupWorkspace {...input} keyboardVisible={keyboard} keyboardLift={keyboard ? 285 : 0} />
  </WorkspaceViewport>
  const screen = await render(tree())
  const entry = screen.getByTestId('entry-task-delegate')
  const composer = screen.getByTestId('setup-composer-delegate')
  expect(composer.props.setup).toBe(true)
  await screen.rerender(tree(true))
  const hidden = screen.getByTestId('chat-entry-scroll', { includeHiddenElements: true })
  expect(hidden.props.importantForAccessibility).toBe('no-hide-descendants')
  expect(hidden.props.pointerEvents).toBe('none')
  expect(screen.getByTestId('setup-composer-delegate')).toBe(composer)
  expect(composer.props.initialDraft).toBe(input.effectiveInitialDraft)
  await screen.rerender(tree())
  expect(screen.getByTestId('entry-task-delegate')).toBe(entry)
  expect(screen.getByTestId('chat-entry-scroll').props.pointerEvents).toBe('auto')
})

it('removes a visually hidden entry from Web focus while retaining the composer', async () => {
  const os = Platform.OS
  Platform.OS = 'web'
  try {
    const input = props()
    const tree = (keyboard = false) => <WorkspaceViewport value={{ width: 320, height: 568, scale: 3, fontScale: 1 }}>
      <ChatSetupWorkspace {...input} keyboardVisible={keyboard} keyboardLift={keyboard ? 285 : 0} />
    </WorkspaceViewport>
    const screen = await render(tree())
    const composer = screen.getByTestId('setup-composer-delegate')
    await screen.rerender(tree(true))
    expect(screen.queryByTestId('entry-task-delegate')).toBeNull()
    expect(screen.getByTestId('chat-entry-scroll', { includeHiddenElements: true })).toHaveStyle({ display: 'none' })
    expect(screen.getByTestId('setup-composer-delegate')).toBe(composer)
    await screen.rerender(tree())
    expect(screen.getByTestId('entry-task-delegate')).toBeVisible()
  } finally { Platform.OS = os }
})

it('clears stale keyboard focus on a setup-content touch without changing the draft or submitting', async () => {
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined)
  jest.spyOn(Keyboard, 'isVisible').mockReturnValue(false)
  const input = props()
  const screen = await render(<ChatSetupWorkspace {...input} />)
  await fireEvent(screen.getByTestId('chat-entry-scroll'), 'touchStart')
  expect(dismiss).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('setup-composer-delegate').props.initialDraft).toBe(input.effectiveInitialDraft)
  expect(input.onStarter).not.toHaveBeenCalled()
  expect(input.setupState.submitSetup).not.toHaveBeenCalled()
})

it('does not dismiss an open keyboard merely because a visible entry action is touched', async () => {
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined)
  jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true)
  const input = props()
  input.keyboardLift = 268
  input.keyboardVisible = true
  const screen = await render(<ChatSetupWorkspace {...input} />)
  await fireEvent(screen.getByTestId('chat-entry-scroll'), 'touchStart')
  expect(dismiss).not.toHaveBeenCalled()
  expect(screen.getByTestId('setup-composer-delegate').props.initialDraft).toBe(input.effectiveInitialDraft)
  expect(input.setupState.submitSetup).not.toHaveBeenCalled()
})

it.each([
  [true, true, 'configuration', false],
  [false, true, 'providers', false],
  [false, false, 'providers', true],
] as const)('opens the useful connection view when model-ready=%s and provider-connected=%s', async (ready, connected, view, add) => {
  const input = props()
  input.setupState.hasAvailableModel = ready
  input.setupState.hasEnabledProvider = connected
  const screen = await render(<ChatSetupWorkspace {...input} />)
  await fireEvent(screen.getByTestId('entry-task-delegate'), 'configure')
  expect(input.collapseQuickTools).toHaveBeenCalledTimes(1)
  expect(input.setupState.openSetupAiConfiguration).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('setup-connection-delegate').props.initialView).toBe(view)
  expect(screen.getByTestId('setup-connection-delegate').props.autoOpenProviderAdd).toBe(add)
  expect(input.setupState.submitSetup).not.toHaveBeenCalled()
})

it('passes group edits through to setup without closing the options sheet', async () => {
  const input = props()
  const available = { id: 'group-b', name: 'Connection B', enabled: true, type: 'openai' as const,
    apiKey: '', baseUrl: 'https://unused.invalid/v1', models: ['shared-model'] }
  const primary = { providerId: 'group-a', model: 'shared-model' }
  const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'home-group', name: 'Home group',
    mode: 'group', primary, crossProvider: 'ask', group: { model: 'shared-model', strategy: 'health-first',
      members: [primary, { providerId: available.id, model: 'shared-model' }] } }
  const switchModel = jest.mocked(input.setupState.switchSetupProviderModel)
  switchModel.mockReturnValue(true)
  const screen = await render(<ChatSetupWorkspace {...input} showOptions />)
  const sheet = screen.getByTestId('setup-connection-delegate')

  await fireEvent(sheet, 'switchModel', available, 'shared-model', plan, 'routing-preference')
  expect(switchModel.mock.calls).toEqual([[available, 'shared-model', plan, 'routing-preference']])
  expect(input.setShowOptions).not.toHaveBeenCalled()

  await fireEvent(sheet, 'switchModel', available, 'shared-model', plan)
  expect(switchModel).toHaveBeenLastCalledWith(available, 'shared-model', plan, undefined)
  expect(input.setShowOptions).toHaveBeenCalledWith(false)
})

it('keeps entry actions blocked during hydration and forwards only composer draft presence', async () => {
  const input = props()
  const screen = await render(<ChatSetupWorkspace {...input} />)
  expect(screen.getByTestId('entry-task-delegate').props.draftPresence).toBe('loading')
  await fireEvent(screen.getByTestId('setup-composer-delegate'), 'draftPresenceChange', 'draft')
  expect(screen.getByTestId('entry-task-delegate').props.draftPresence).toBe('draft')
  expect(screen.getByTestId('entry-task-delegate').props).not.toHaveProperty('initialDraft')
  expect(input.setupState.submitSetup).not.toHaveBeenCalled()
})

it('reserves a real scroll viewport above the keyboard and measured composer instead of content padding', async () => {
  const input = props()
  input.keyboardLift = 268
  input.keyboardVisible = true
  const screen = await render(<ChatSetupWorkspace {...input} />)
  expect(screen.getByTestId('chat-entry-scroll')).toHaveStyle({ marginBottom: 428 })
  expect(screen.getByTestId('chat-entry-scroll').props.contentContainerStyle.paddingBottom).toBeLessThan(100)
  expect(screen.getByTestId('entry-task-delegate').props.composing).toBe(true)
  expect(screen.getByTestId('setup-composer-delegate').props.initialDraft).toBe(input.effectiveInitialDraft)
  expect(input.setupState.submitSetup).not.toHaveBeenCalled()
})

it('reserves space for the connection action before offering setup instructions', async () => {
  const input = props()
  const tree = (width: number, height: number) => (
    <WorkspaceViewport value={{ width, height, scale: 1, fontScale: 1 }}>
      <ChatSetupWorkspace {...input} />
    </WorkspaceViewport>
  )
  const screen = await render(tree(568, 320))
  expect(screen.getByTestId('entry-task-delegate').props.showIntroDescription).toBe(false)
  await screen.rerender(tree(390, 400))
  expect(screen.getByTestId('entry-task-delegate').props.showIntroDescription).toBe(false)
  await screen.rerender(tree(320, 568))
  expect(screen.getByTestId('entry-task-delegate').props.showIntroDescription).toBe(true)
})

it('keeps the home title below measured theme chrome when text or material grows', async () => {
  const input = props()
  const screen = await render(<ChatSetupWorkspace {...input} />)
  await fireEvent(screen.getByTestId('chat-entry-header'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 116 } } })
  expect(screen.getByTestId('chat-entry-scroll').props.contentContainerStyle.paddingTop).toBeGreaterThanOrEqual(128)
  expect(screen.getByTestId('setup-composer-delegate').props.initialDraft).toBe(input.effectiveInitialDraft)
  await fireEvent(screen.getByTestId('chat-entry-header'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 62 } } })
  expect(screen.getByTestId('chat-entry-scroll').props.contentContainerStyle.paddingTop).toBe(74)
})
