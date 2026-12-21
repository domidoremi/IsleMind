import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { router } from 'expo-router'
import i18next from 'i18next'
import { useImperativeHandle, useState, type Ref } from 'react'
import { Platform, type PressableProps, type Text, type TextProps, type View } from 'react-native'

import { projectContextCapacity } from '@/modules/assistant-runtime'
import { ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA } from '@/modules/assistant-runtime'

import { ContextCapacityContent, ContextCapacitySheet } from './ContextCapacitySheet'
import { ChatContextDraftProvider, usePublishChatContextDraft } from './chatContextDraft'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { getModelConfig } from '@/types/modelCatalog'
import type { AIProvider } from '@/types/providerContracts'
import type { Attachment, Conversation } from '@/types/chatContracts'
import type { AssistantContextPlanReceiptSource } from '@/modules/assistant-runtime'
const mockReadSourceBody = jest.fn()
const mockGetDocument = jest.fn()
let mockTranslation: typeof i18next.t | undefined
jest.mock('@/bootstrap/documentLibrary', () => ({ documentLibrary: { get: (...args: unknown[]) => mockGetDocument(...args) } }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('@/bootstrap/knowledgeRepository', () => ({ knowledgeRepository: { readLocalSource: (...args: unknown[]) => mockReadSourceBody(...args) } }))
jest.mock('@/components/ui/AppModal', () => ({
  Modal: ({ visible, children, onRequestClose }: { visible: boolean; children: unknown; onRequestClose: () => void }) => visible
    ? require('react').createElement(require('react-native').View, { testID: 'context-modal', onRequestClose }, children)
    : null,
}))

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => mockTranslation ? mockTranslation(key, options)
      : key.startsWith('toolDeclarations.') && options ? `${key}:${JSON.stringify(options)}`
      : options?.count === undefined ? key : `${key}:${options.count}`,
    i18n: { language: 'en' },
  }),
}))

jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({
    colors: jest.requireActual('@/theme/colors').getColors('light', 'minimal'),
    canonicalThemeId: 'minimal',
    isDark: false,
    isLiquidGlass: false,
  }),
}))

jest.mock('@/hooks/useMotionPreference', () => ({
  useMotionPreference: () => 'none',
}))

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 24, right: 0, bottom: 16, left: 0 }),
}))

jest.mock('@/components/ui/AppIcon', () => ({
  AppIcon: () => null,
  appIconStroke: { regular: 1.5, strong: 2, bold: 2 },
}))

jest.mock('@/components/ui/isle', () => {
  const { Pressable } = jest.requireActual('react-native')
  return {
    ISLE_MIN_TOUCH_TARGET: 44,
    IslePressable: Pressable,
    IsleOverlayPressable: Pressable,
  }
})

jest.mock('@/bootstrap/contextCapacityRuntime', () => ({
  loadContextCapacity: jest.fn(),
}))

const { loadContextCapacity } = jest.requireMock('@/bootstrap/contextCapacityRuntime') as {
  loadContextCapacity: jest.Mock
}

function view(overrides: { capturedAt?: number; modelContextWindow?: number; sourceManifest?: AssistantContextPlanReceiptSource[] } = {}) {
  return projectContextCapacity({
    runId: 'run-1',
    capturedAt: overrides.capturedAt ?? 1_700_000_000_000,
    receipt: {
      schema: ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA,
      providerId: 'fixture-provider',
      model: 'fixture-model',
      budget: {
        modelContextWindow: overrides.modelContextWindow ?? 128_000,
        requestBudgetTokens: 80_000,
        contextPromptTokens: 1_200,
        estimatedInputTokens: 4_000,
        fixedTokens: 2_000,
        messageTokens: 4_000,
        includedFragmentTokens: 5_400,
        originalFragmentTokens: 5_400,
        totalTokenCap: 90_000,
        activeContextTokens: 5_400,
        tokensUntilCompaction: 74_000,
      },
      compression: {
        triggered: false,
        strategy: 'none',
        triggerReason: 'disabled_or_unneeded',
        sourceMessageCount: 0,
        keptMessageCount: 0,
        sourceTokens: 0,
        compressedTokens: 0,
        estimatedSavedTokens: 0,
        compressionRatio: 0,
        summaryTokens: 0,
        summarySectionCount: 0,
      },
      sourceManifest: overrides.sourceManifest ?? [
        {
          fragmentId: 'system',
          type: 'system',
          priority: 'critical',
          sourceId: 'system_prompt',
          decision: 'included',
          tokenCap: 2_000,
          estimatedTokens: 1_400,
          originalEstimatedTokens: 1_400,
        },
        {
          fragmentId: 'recent-messages',
          type: 'recent_messages',
          priority: 'critical',
          sourceId: 'conversation-messages',
          decision: 'included',
          tokenCap: 80_000,
          estimatedTokens: 4_000,
          originalEstimatedTokens: 4_000,
        },
        {
          fragmentId: 'tool-outputs',
          type: 'tool_outputs',
          priority: 'normal',
          sourceId: 'tool-outputs',
          decision: 'included',
          tokenCap: 17_640,
          estimatedTokens: 0,
          originalEstimatedTokens: 0,
          sourceCount: 3,
        },
      ],
      failureCodes: [],
    },
  })
}

describe('ContextCapacitySheet', () => {
  beforeEach(() => {
    loadContextCapacity.mockReset()
    mockReadSourceBody.mockReset()
  })

  afterEach(() => {
    mockTranslation = undefined
  })

  it('renders nothing while it is closed and does not read storage', async () => {
    const screen = await render(
      <ContextCapacitySheet visible={false} conversationId="conversation-1" onClose={jest.fn()} />,
    )

    expect(screen.toJSON()).toBeNull()
    expect(loadContextCapacity).not.toHaveBeenCalled()
  })

  it.each([0, 8_640_000_000_000_000, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER])(
    'keeps the recorded run visible at timestamp %s even when its date cannot be displayed', async capturedAt => {
      const i18n = i18next.createInstance()
      await i18n.init({ lng: 'en', resources: { en: { translation: require('@/i18n/resources/en.json') } }, interpolation: { escapeValue: false } })
      mockTranslation = i18n.t
      const recorded = view({ capturedAt })
      const screen = await render(<ContextCapacityContent state={{ kind: 'ready', view: recorded }} />)
      const time = capturedAt > 8_640_000_000_000_000 ? '—' : new Date(capturedAt).toLocaleString('en')
      expect(screen.getByTestId('chat-context-recorded-identity')).toHaveTextContent(
        i18n.t('chat.contextCapacity.recordedIdentity', { time, id: 'run-1' }),
      )
      expect(recorded.capturedAt).toBe(capturedAt)
    },
  )

  it('renders one row per fragment type and marks counted sources as unmeasured', async () => {
    loadContextCapacity.mockResolvedValue({ kind: 'ready', view: view() })
    const screen = await render(
      <ContextCapacitySheet visible conversationId="conversation-1" onClose={jest.fn()} />,
    )

    await waitFor(() => screen.getByTestId('chat-context-capacity-segment-system'))
    expect(screen.getByTestId('chat-context-capacity-segment-recent_messages')).toBeTruthy()
    expect(screen.getByTestId('chat-context-capacity-segment-tool_outputs')).toBeTruthy()
    expect(screen.getByText('chat.contextCapacity.noticeUnmeasured')).toBeTruthy()
    expect(loadContextCapacity).toHaveBeenCalledWith('conversation-1', expect.objectContaining({ aborted: false }))
  })

  it.each([
    ['en', 'application-model-summary', 'Model summary', 6, '6 messages kept', require('@/i18n/resources/en.json')],
    ['ja', 'application-model-summary', 'モデル要約', 6, '6 件を保持', require('@/i18n/resources/ja.json')],
    ['zh-CN', 'application-model-summary', '模型摘要', 6, '保留 6 条消息', require('@/i18n/resources/zh-CN.json')],
    ['zh-CN', 'structured-v2', '本地压缩', 6, '保留 6 条消息', require('@/i18n/resources/zh-CN.json')],
    ['en', 'single-message-truncation', 'Message shortened', 1, '1 message kept', require('@/i18n/resources/en.json')],
    ['en', 'legacy-strategy', 'History compression', 1, '1 message kept', require('@/i18n/resources/en.json')],
  ] as const)('renders the applied compression and its retained count (%s, %s)', async (language, strategy, title, count, kept, resource) => {
    const i18n = i18next.createInstance()
    await i18n.init({ lng: language, resources: { [language]: { translation: resource } }, interpolation: { escapeValue: false } })
    mockTranslation = i18n.t
    const baseline = view()
    const recorded = { ...baseline, compression: { triggered: true, strategy,
      sourceMessageCount: 3, keptMessageCount: count, savedTokens: 452 } }
    const screen = await render(<ContextCapacityContent state={{ kind: 'ready', view: recorded }} />)

    expect(screen.getByText(title)).toBeTruthy()
    expect(screen.getByText(new RegExp(kept))).toBeTruthy()
    expect(screen.queryByText(new RegExp(`${strategy}|${count}/3`))).toBeNull()
  })

  it('shows captured declaration characters separately from token estimates and withholds them in draft previews', async () => {
    const recorded = { ...view(), toolDeclarations: {
      schema: 'islemind.tool-declaration-receipt.v1' as const, mode: 'discovery' as const,
      catalogRevision: 'islemind.model.operation.catalog.v1:abc123', totalCount: 24, declaredCount: 0, deferredCount: 24,
      declarationChars: 12_500, fullDeclarationChars: 40_000, summaryChars: 9_000, budgetChars: 12_000,
    } }
    const screen = await render(<ContextCapacityContent state={{ kind: 'ready', view: recorded }} />)
    expect(screen.getByTestId('chat-context-tool-declarations')).toBeTruthy()
    expect(screen.getByText('toolDeclarations.declared:{"declared":"0","total":"24","deferred":"24"}')).toBeTruthy()
    expect(screen.getByText(/toolDeclarations.characters:.*12,500.*40,000/)).toBeTruthy()
    expect(screen.getByText('toolDeclarations.overBudget:{"chars":"12,000"}')).toBeTruthy()
    expect(recorded.usedTokens).toBe(5_400)
    expect(screen.getByText('chat.contextCapacity.tokens:5400')).toBeTruthy()
    await screen.rerender(<ContextCapacityContent state={{ kind: 'ready', view: recorded }} preview />)
    expect(screen.queryByTestId('chat-context-tool-declarations')).toBeNull()
  })

  it('replaces the gauge with a notice when the plan reported no model window', async () => {
    loadContextCapacity.mockResolvedValue({ kind: 'ready', view: view({ modelContextWindow: 0 }) })
    const screen = await render(
      <ContextCapacitySheet visible conversationId="conversation-1" onClose={jest.fn()} />,
    )

    await waitFor(() => screen.getByText('chat.contextCapacity.unmeasuredTitle'))
    expect(screen.queryByText('chat.contextCapacity.budgetHint')).toBeNull()
    expect(screen.queryByText('chat.contextCapacity.tokens:74000')).toBeNull()
    expect(screen.queryByTestId('chat-context-capacity-track-system')).toBeNull()
  })

  it('keeps an overrun accessible within the progress range while displaying the full estimate', async () => {
    const recorded = view({ sourceManifest: [{
      fragmentId: 'overrun', type: 'recent_messages', priority: 'high', sourceId: 'messages',
      decision: 'included', tokenCap: 100000, estimatedTokens: 90000, originalEstimatedTokens: 90000,
    }] })
    const screen = await render(<ContextCapacityContent state={{ kind: 'ready', view: recorded }} />)
    const gauge = screen.getByRole('progressbar')
    expect(gauge.props.accessibilityValue.now).toBeLessThanOrEqual(gauge.props.accessibilityValue.max)
    expect(gauge.props.accessibilityLabel).toContain('90000 / 82000')
    expect(screen.getByText('chat.contextCapacity.noticeOverrun')).toBeTruthy()
  })

  it('explains an empty conversation instead of rendering a zeroed gauge', async () => {
    loadContextCapacity.mockResolvedValue({ kind: 'empty' })
    const screen = await render(
      <ContextCapacitySheet visible conversationId="conversation-1" onClose={jest.fn()} />,
    )

    await waitFor(() => screen.getByText('chat.contextCapacity.emptyTitle'))
    expect(screen.queryByText('chat.contextCapacity.budgetHint')).toBeNull()
  })

  it('surfaces an unreadable receipt as a failure state', async () => {
    loadContextCapacity.mockResolvedValue({ kind: 'unreadable' })
    const screen = await render(
      <ContextCapacitySheet visible conversationId="conversation-1" onClose={jest.fn()} />,
    )

    await waitFor(() => screen.getByText('chat.contextCapacity.unreadableTitle'))
  })

  it('opens captured source identities and returns without reloading or reading source bodies', async () => {
    const recorded = view({ sourceManifest: [{
      fragmentId: 'rag-fragment', type: 'retrieved_context', priority: 'high', sourceId: 'captured-source',
      decision: 'capped', tokenCap: 100, estimatedTokens: 80, originalEstimatedTokens: 200,
      includedSourceIds: ['kept-exact-id'], excludedSourceIds: ['excluded-exact-id'], authority: 'user-private',
      reason: 'token_cap_exceeded',
    }] })
    loadContextCapacity.mockResolvedValue({ kind: 'ready', view: recorded })
    const onClose = jest.fn()
    const screen = await render(<ContextCapacitySheet visible conversationId="conversation-1" onClose={onClose} />)
    await waitFor(() => screen.getByTestId('chat-context-capacity-segment-retrieved_context'))
    await fireEvent.press(screen.getByTestId('chat-context-capacity-segment-retrieved_context'))
    expect(screen.getByText('captured-source')).toBeTruthy()
    expect(screen.getByText('kept-exact-id')).toBeTruthy()
    expect(screen.getByText('excluded-exact-id')).toBeTruthy()
    expect(screen.getByText('chat.contextCapacity.decision.capped')).toBeTruthy()
    expect(mockReadSourceBody).not.toHaveBeenCalled()
    expect(loadContextCapacity).toHaveBeenCalledTimes(1)
    await fireEvent(screen.getByTestId('context-modal'), 'requestClose')
    expect(screen.queryByTestId('chat-context-source-detail')).toBeNull()
    expect(screen.getByTestId('chat-context-recorded-report')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows missing detailed identities for older projections without inventing current sources', async () => {
    const { sources: _sources, ...legacy } = view()
    const screen = await render(<ContextCapacityContent state={{ kind: 'ready', view: legacy }} />)
    await fireEvent.press(screen.getByTestId('chat-context-capacity-segment-system'))
    expect(screen.getByText('chat.contextCapacity.sourceMetadataMissing')).toBeTruthy()
    expect(screen.queryByTestId('chat-context-source-0')).toBeNull()
  })

  it('fences late conversation reads and can retry a rejected load', async () => {
    let finishFirst!: (result: { kind: 'ready'; view: ReturnType<typeof view> }) => void
    loadContextCapacity.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve }))
      .mockRejectedValueOnce(new Error('unreadable storage'))
      .mockResolvedValueOnce({ kind: 'ready', view: { ...view(), runId: 'new-run' } })
    const screen = await render(<ContextCapacitySheet visible conversationId="old" onClose={jest.fn()} />)
    await screen.rerender(<ContextCapacitySheet visible conversationId="new" onClose={jest.fn()} />)
    expect(loadContextCapacity.mock.calls[0][1]).toMatchObject({ aborted: true })
    await waitFor(() => screen.getByText('chat.contextCapacity.unreadableTitle'))
    await act(() => finishFirst({ kind: 'ready', view: view() }))
    expect(screen.queryByTestId('chat-context-recorded-report')).toBeNull()
    await fireEvent.press(screen.getByLabelText('chat.contextCapacity.refreshRecorded'))
    await waitFor(() => screen.getByTestId('chat-context-recorded-report'))
    expect(loadContextCapacity.mock.calls.map(([id]: [string]) => id)).toEqual(['old', 'new', 'new'])
  })

  it('cancels a hidden report and only shows the result from the next opening', async () => {
    const oldRead = Promise.withResolvers<{ kind: 'ready'; view: ReturnType<typeof view> }>()
    loadContextCapacity.mockReturnValueOnce(oldRead.promise).mockResolvedValueOnce({ kind: 'empty' })
    const sheet = (visible: boolean) => <ContextCapacitySheet visible={visible} conversationId="same" onClose={jest.fn()} />
    const screen = await render(sheet(true))
    await screen.rerender(sheet(false))
    expect(loadContextCapacity.mock.calls[0][1]).toMatchObject({ aborted: true })
    await screen.rerender(sheet(true))
    await screen.findByText('chat.contextCapacity.emptyTitle')
    await act(() => oldRead.resolve({ kind: 'ready', view: view() }))
    expect(screen.queryByTestId('chat-context-recorded-report')).toBeNull()
    expect(loadContextCapacity).toHaveBeenCalledTimes(2)
  })

  it('keeps Web keyboard focus on the detail back button and the exact source row on return', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const body = {}
    const ownerDocument = Object.assign(new EventTarget(), { body, activeElement: body })
    const trigger = { ownerDocument }
    const focused: (string | undefined)[] = []
    const isle = require('@/components/ui/isle') as typeof import('@/components/ui/isle')
    const Pressable = isle.IslePressable
    function FocusButton({ ref, ...props }: PressableProps & { ref?: Ref<View> }) {
      useImperativeHandle(ref, () => ({
        ownerDocument, isConnected: true, focus: () => focused.push(props.testID ?? props.accessibilityLabel),
      }) as unknown as View)
      return <Pressable {...props} />
    }
    isle.IslePressable = FocusButton
    try {
      const screen = await render(<ContextCapacityContent state={{ kind: 'ready', view: view() }} />)
      const segment = 'chat-context-capacity-segment-tool_outputs'
      const back = 'chat.contextCapacity.backToComposition'
      const key = { currentTarget: ownerDocument, target: trigger, type: 'keyup' }
      ownerDocument.activeElement = trigger
      await fireEvent(screen.getByTestId(segment), 'press', key)
      expect(focused).toEqual([back])
      await fireEvent(screen.getByLabelText(back), 'press', key)
      expect(focused).toEqual([back, segment])
      const other = 'chat-context-capacity-segment-system'
      await fireEvent(screen.getByTestId(other), 'press', { currentTarget: trigger, nativeEvent: { type: 'click', detail: 1 } })
      expect(focused).toHaveLength(2)
      const stopPropagation = jest.fn()
      const escape = { ...key, key: 'Escape', nativeEvent: { type: 'keyup' }, stopPropagation }
      await fireEvent(screen.getByLabelText(back), 'keyUp', { ...escape, defaultPrevented: true })
      expect(stopPropagation).not.toHaveBeenCalled()
      await fireEvent(screen.getByLabelText(back), 'keyUp', escape)
      expect(stopPropagation).toHaveBeenCalledTimes(1)
      expect(focused).toEqual([back, segment, other])
      expect(screen.getByTestId(other)).toBeTruthy()
      await screen.unmount()
    } finally {
      isle.IslePressable = Pressable
      platform.restore()
    }
  })

  it('moves Web keyboard focus to the first new source or identity without moving it for pointer presses', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const body = {}
    const ownerDocument = Object.assign(new EventTarget(), { body, activeElement: body })
    const trigger = { ownerDocument }
    const focused: string[] = []
    const native = require('react-native') as typeof import('react-native')
    const OriginalText = native.Text
    function FocusText({ ref, ...props }: TextProps & { ref?: Ref<Text> }) {
      useImperativeHandle(ref, () => ({
        ownerDocument, isConnected: true, focus: () => focused.push(String(props.children)),
      }) as unknown as Text)
      return <OriginalText {...props} />
    }
    const host = jest.spyOn(native, 'Text', 'get').mockReturnValue(FocusText as unknown as typeof Text)
    try {
      const ids = (name: string, length: number) => Array.from({ length }, (_, index) => name + '-' + index)
      const recorded = view({ sourceManifest: ids('source', 17).map((sourceId, index) => ({
        fragmentId: sourceId + '-part', type: 'recent_messages', priority: 'high', sourceId,
        decision: 'included', tokenCap: 100, estimatedTokens: 80, originalEstimatedTokens: 80,
        ...(index === 0 ? { includedSourceIds: ids('kept', 17), excludedSourceIds: ids('skipped', 10) } : {}),
      })) })
      const screen = await render(<ContextCapacityContent state={{ kind: 'ready', view: { ...recorded, sourceMessageIds: ids('planned', 11) } }} />)
      const open = () => fireEvent.press(screen.getByTestId('chat-context-capacity-segment-recent_messages'))
      const keyup = { currentTarget: ownerDocument, target: trigger, type: 'keyup' }
      const pressMore = (label: string, event: object) => fireEvent(screen.getByLabelText('chat.contextCapacity.' + label), 'press', event)
      await open()
      ownerDocument.activeElement = trigger
      await pressMore('moreIdentities:9', keyup)
      expect(screen.getByText('kept-8')).toHaveProp('tabIndex', -1)
      expect(screen.queryByText('skipped-8')).toBeNull()
      await pressMore('moreSources:9', { currentTarget: trigger, nativeEvent: { type: 'click', detail: 0 } })
      await pressMore('moreSources:1', keyup)
      await pressMore('moreIdentities:2', { currentTarget: trigger, nativeEvent: { type: 'click', detail: 1, pointerType: 'mouse' } })
      expect(screen.getByText('skipped-8')).toBeTruthy()
      expect(focused).toEqual(['kept-8', 'source-8', 'source-16'])
      ownerDocument.activeElement = body
      await pressMore('moreIdentities:1', keyup)
      expect(screen.getByText('kept-16')).toBeTruthy()
      expect(focused).toHaveLength(3)
      ownerDocument.activeElement = trigger
      await pressMore('moreIdentities:3', keyup)
      expect(focused.at(-1)).toBe('planned-8')
      await fireEvent.press(screen.getByLabelText('chat.contextCapacity.backToComposition'))
      await open()
      expect(screen.queryByText('source-8')).toBeNull()
      expect(screen.queryByText('kept-8')).toBeNull()
      await screen.unmount()
    } finally {
      host.mockRestore()
      platform.restore()
    }
  })

  it('paginates captured identities locally instead of truncating or fetching the omitted entries', async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `retained-${index}`)
    const screen = await render(<ContextCapacityContent state={{ kind: 'ready', view: view({ sourceManifest: [{
      fragmentId: 'rag', type: 'retrieved_context', priority: 'high', sourceId: 'local-fragment',
      decision: 'included', tokenCap: 1000, estimatedTokens: 100, originalEstimatedTokens: 100, includedSourceIds: ids,
    }] }) }} />)
    await fireEvent.press(screen.getByTestId('chat-context-capacity-segment-retrieved_context'))
    expect(screen.queryByText('retained-19')).toBeNull()
    await fireEvent.press(screen.getByLabelText('chat.contextCapacity.moreIdentities:12'))
    await fireEvent.press(screen.getByLabelText('chat.contextCapacity.moreIdentities:4'))
    expect(screen.getByText('retained-19')).toBeTruthy()
    expect(mockReadSourceBody).not.toHaveBeenCalled()
    expect(loadContextCapacity).not.toHaveBeenCalled()
  })
})

function DraftPublisher({ text }: { text: string }) {
  usePublishChatContextDraft({ ready: true, text, attachmentCount: 0 })
  return null
}

it('updates a requested draft preview for model and draft changes while retaining the exact historical view', async () => {
  loadContextCapacity.mockReset()
  const initialChat = useChatStore.getState()
  const initialSettings = useSettingsStore.getState()
  const provider: AIProvider = {
    id: 'current-provider', name: 'Current', type: 'openai-compatible', presetId: 'custom-endpoint',
    wireProtocol: 'openai-compatible', apiKey: '', enabled: true, models: ['small', 'large'],
    modelConfigs: ['small', 'large'].map(id => ({ ...getModelConfig(id, 'openai-compatible'), id, source: 'remote', contextWindow: id === 'small' ? 4096 : 32768, maxOutputTokens: 1024 })),
  }
  const conversation: Conversation = {
    id: 'preview-chat', title: 'Preview', providerId: provider.id, model: 'small', messages: [],
    systemPrompt: '', temperature: 1, maxTokens: 512, createdAt: 1, updatedAt: 1,
  }
  useChatStore.setState({ conversations: [conversation] })
  useSettingsStore.setState({ providers: [provider] })
  const recorded = view()
  loadContextCapacity.mockResolvedValue({ kind: 'ready', view: recorded, reportedInput: { attemptId: 'attempt', tokens: 4200, recordedAt: 2 } })
  const renderSheet = (text: string) => <ChatContextDraftProvider>
    <DraftPublisher text={text} />
    <ContextCapacitySheet visible conversationId={conversation.id} onClose={jest.fn()} />
  </ChatContextDraftProvider>
  try {
    const screen = await render(renderSheet('Short draft.'))
    await waitFor(() => screen.getByTestId('chat-context-recorded-report'))
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await waitFor(() => screen.getByTestId('chat-context-draft-report'))
    const firstDraftBudget = screen.getByRole('progressbar').props.accessibilityValue
    expect(screen.queryByTestId('chat-context-reported-input')).toBeNull()
    expect(screen.queryByRole('button', { name: 'chat.contextCapacity.openReportedRequest' })).toBeNull()
    await act(() => useChatStore.setState({ conversations: [{ ...conversation, model: 'large' }] }))
    await screen.rerender(renderSheet('Longer draft. '.repeat(100)))
    await fireEvent.press(screen.getByLabelText('chat.contextCapacity.refreshDraft'))
    expect(screen.getByRole('progressbar').props.accessibilityValue.max).toBeGreaterThan(firstDraftBudget.max)
    expect(screen.getByRole('progressbar').props.accessibilityValue.now).toBeGreaterThan(firstDraftBudget.now)
    await fireEvent.press(screen.getByTestId('chat-context-tab-recorded'))
    expect(screen.getByText(/fixture-provider · fixture-model/)).toBeTruthy()
    expect(screen.getByText('chat.contextCapacity.reportedInput:chat.contextCapacity.tokens:4200')).toBeTruthy()
    expect(recorded.usedTokens).toBe(5400)
    expect(loadContextCapacity).toHaveBeenCalledTimes(1)
  } finally {
    useChatStore.setState(initialChat, true)
    useSettingsStore.setState(initialSettings, true)
  }
})

it('opens only the exact recorded attempt and closes the chat sheet first', async () => {
  const push = jest.mocked(router.push)
  push.mockClear()
  const onClose = jest.fn()
  const recorded = view()
  loadContextCapacity.mockReset().mockResolvedValueOnce({ kind: 'ready', view: recorded }).mockResolvedValueOnce({
    kind: 'ready', view: recorded, reportedInput: { attemptId: 'attempt%2F', tokens: 0, recordedAt: 2 },
  })
  const screen = await render(<ContextCapacitySheet visible conversationId="chat%2F" onClose={onClose} />)
  await screen.findByTestId('chat-context-recorded-report')
  expect(screen.queryByRole('button', { name: 'chat.contextCapacity.openReportedRequest' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'chat.contextCapacity.refreshRecorded' }))
  expect(push).not.toHaveBeenCalled()
  await fireEvent.press(await screen.findByRole('button', { name: 'chat.contextCapacity.openReportedRequest' }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(push).toHaveBeenCalledTimes(1)
  expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(push.mock.invocationCallOrder[0])
  expect(push).toHaveBeenCalledWith({ pathname: '/request/[id]', params: { id: 'attempt%252F', kind: 'attempt', conversationId: 'chat%252F' } })
})

describe('explicit saved-document context review', () => {
  const selected: Attachment = { id: 'attachment', type: 'text', uri: '', name: 'Old title', size: 0, mimeType: 'text/plain', savedDocumentId: 'doc' }
  const saved = { schema: 'islemind.saved-document.v2', id: 'doc', revision: 'r1', title: 'Committed title',
    body: 'Private committed body'.repeat(80), createdAt: 1, updatedAt: 2 }
  const originalChat = useChatStore.getState()
  const originalSettings = useSettingsStore.getState()
  function Harness({ conversationId = 'review-chat', initialAttachments = [selected], locked, allowRemove }: {
    conversationId?: string; initialAttachments?: Attachment[]; locked?: boolean; allowRemove?: () => boolean
  }) {
    const [attachments, setAttachments] = useState(initialAttachments)
    usePublishChatContextDraft({ ready: true, text: 'Keep this question', attachmentCount: attachments.length, textAttachments: attachments,
      removeTextAttachment: locked ? undefined : target => {
        if (allowRemove && !allowRemove()) return false
        setAttachments(items => items.filter(item => item !== target))
        return true
      } })
    return <ContextCapacitySheet visible conversationId={conversationId} onClose={jest.fn()} />
  }
  beforeEach(() => {
    mockTranslation = undefined
    mockGetDocument.mockReset().mockResolvedValue(saved)
    mockReadSourceBody.mockClear()
    loadContextCapacity.mockReset().mockResolvedValue({ kind: 'ready', view: view() })
    useChatStore.setState({ conversations: [{ id: 'review-chat', title: 'Chat', providerId: 'provider', model: 'small', messages: [],
      systemPrompt: '', temperature: 1, maxTokens: 100, createdAt: 1, updatedAt: 1 }] })
    useSettingsStore.setState({ providers: [{ id: 'provider', name: 'Local', type: 'openai-compatible', presetId: 'custom-endpoint',
      wireProtocol: 'openai-compatible', apiKey: '', enabled: true, models: ['small'],
      modelConfigs: [{ ...getModelConfig('small', 'openai-compatible'), id: 'small', source: 'remote', contextWindow: 32768 }] }] })
  })
  afterEach(() => { useChatStore.setState(originalChat, true); useSettingsStore.setState(originalSettings, true) })

  it('reads only after choosing draft preview, shows saved size and removes only the selected draft attachment', async () => {
    const screen = await render(<ChatContextDraftProvider><Harness /></ChatContextDraftProvider>)
    expect(mockGetDocument).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await waitFor(() => screen.getByTestId('chat-context-draft-report'))
    expect(screen.getByText('Committed title')).toBeTruthy()
    expect(screen.getByText('chat.contextCapacity.draftDocumentEstimate:' + saved.body.length)).toBeTruthy()
    expect(screen.queryByText(saved.body)).toBeNull()
    const withDocument = screen.getByRole('progressbar').props.accessibilityValue.now
    expect(mockGetDocument).toHaveBeenCalledTimes(1)
    expect(mockReadSourceBody).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByLabelText('chat.removeAttachment'))
    await waitFor(() => expect(screen.queryByTestId('chat-context-draft-documents')).toBeNull())
    await waitFor(() => expect(screen.getByRole('progressbar').props.accessibilityValue.now).toBeLessThan(withDocument))
    expect(mockGetDocument).toHaveBeenCalledTimes(1)
    expect(screen.getByText('chat.contextCapacity.draftIdentity:18')).toBeTruthy()
    await fireEvent.press(screen.getByTestId('chat-context-tab-recorded'))
    expect(screen.getByTestId('chat-context-recorded-report')).toBeTruthy()
    expect(loadContextCapacity).toHaveBeenCalledTimes(1)
  })

  it('disables removal while the composer is locked and retries a refused edit without rereading the document', async () => {
    const remove = jest.fn(() => false)
    const sheet = (locked: boolean) => <ChatContextDraftProvider><Harness locked={locked} allowRemove={remove} /></ChatContextDraftProvider>
    const screen = await render(sheet(true))
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await screen.findByTestId('chat-context-draft-report')
    const cost = screen.getByRole('progressbar').props.accessibilityValue.now
    const action = () => screen.getByLabelText('chat.removeAttachment')
    const hint = 'chat.contextCapacity.draftRemovalUnavailable'
    expect(action()).toBeDisabled()
    expect(screen.getByText(hint)).toBeTruthy()
    await screen.rerender(sheet(false))
    expect(action()).toBeEnabled()
    expect(screen.queryByText(hint)).toBeNull()
    await fireEvent.press(action())
    expect(remove).toHaveBeenCalledTimes(1)
    expect(screen.getByText(hint)).toBeTruthy()
    expect(screen.getByRole('progressbar').props.accessibilityValue.now).toBe(cost)
    expect(mockGetDocument).toHaveBeenCalledTimes(1)
    remove.mockReturnValue(true)
    await fireEvent.press(action())
    expect(screen.queryByTestId('chat-context-draft-documents')).toBeNull()
    expect(screen.queryByText(hint)).toBeNull()
    expect(screen.getByRole('progressbar').props.accessibilityValue.now).toBeLessThan(cost)
    expect(mockGetDocument).toHaveBeenCalledTimes(1)
  })

  it('refreshes a reselected document with the same ID without rereading on typing or removing its replacement', async () => {
    const replacement = { ...selected }
    const remove = jest.fn((_item: Attachment) => true)
    mockGetDocument.mockResolvedValueOnce(saved).mockResolvedValueOnce({ ...saved, revision: 'r2', title: 'Replacement' })
    function Selection({ item, text }: { item: Attachment; text: string }) {
      usePublishChatContextDraft({ ready: true, text, attachmentCount: 1, textAttachments: [item], removeTextAttachment: remove })
      return null
    }
    const sheet = (item: Attachment, text: string) => <ChatContextDraftProvider>
      <Selection item={item} text={text} /><ContextCapacitySheet visible conversationId="review-chat" onClose={jest.fn()} />
    </ChatContextDraftProvider>
    const screen = await render(sheet(selected, 'Question'))
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await screen.findByText(saved.title)
    const stalePress = screen.getByLabelText('chat.removeAttachment').props.onClick
    await screen.rerender(sheet(selected, 'Edited question'))
    expect(mockGetDocument).toHaveBeenCalledTimes(1)
    await screen.rerender(sheet(replacement, 'Edited question'))
    await screen.findByText('Replacement')
    await act(() => stalePress({ nativeEvent: {} }))
    expect(remove).not.toHaveBeenCalled()
    expect(mockGetDocument.mock.calls.map(([id]) => id)).toEqual(['doc', 'doc'])
    await fireEvent.press(screen.getByLabelText('chat.removeAttachment'))
    expect(remove.mock.calls[0][0]).toBe(replacement)
  })

  it('retires a pending preview if the composer finishes sending its selected document', async () => {
    const pending = Promise.withResolvers<typeof saved>()
    mockGetDocument.mockReturnValueOnce(pending.promise)
    function Selection({ sent }: { sent: boolean }) {
      usePublishChatContextDraft({ ready: true, text: sent ? '' : 'Question', attachmentCount: sent ? 0 : 1,
        textAttachments: sent ? [] : [selected] })
      return null
    }
    const sheet = (sent: boolean) => <ChatContextDraftProvider>
      <Selection sent={sent} /><ContextCapacitySheet visible conversationId="review-chat" onClose={jest.fn()} />
    </ChatContextDraftProvider>
    const screen = await render(sheet(false))
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    expect(mockGetDocument).toHaveBeenCalledTimes(1)
    const signal = mockGetDocument.mock.calls[0][1].signal
    await screen.rerender(sheet(true))
    expect(signal.aborted).toBe(true)
    await act(() => pending.resolve(saved))
    expect(screen.queryByText(saved.title)).toBeNull()
    expect(screen.queryByTestId('chat-context-draft-documents')).toBeNull()
    expect(mockGetDocument).toHaveBeenCalledTimes(1)
  })

  it('explains the combined character limit and refreshes the estimate after removing one document', async () => {
    const other = { ...selected, id: 'other-attachment', savedDocumentId: 'other-doc' }
    mockGetDocument.mockImplementation(async (id: string) => ({ ...saved, id, body: 'a'.repeat(24_001) }))
    const screen = await render(<ChatContextDraftProvider><Harness initialAttachments={[selected, other]} /></ChatContextDraftProvider>)
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await screen.findByText('chat.savedDocuments.totalTooLarge:48000')
    expect(screen.queryByText('chat.contextCapacity.draftDocumentsFailed')).toBeNull()
    expect(screen.queryByTestId('chat-context-draft-report')).toBeNull()
    await fireEvent.press(screen.getAllByLabelText('chat.removeAttachment')[1])
    await screen.findByTestId('chat-context-draft-report')
    expect(screen.queryByText('chat.savedDocuments.totalTooLarge:48000')).toBeNull()
    expect(screen.getByText('chat.contextCapacity.draftIdentity:18')).toBeTruthy()
    expect(mockGetDocument.mock.calls.map(([id]) => id)).toEqual(['doc', 'other-doc', 'doc'])
  })

  it('withholds a misleading estimate on a missing document and lets the user remove it without clearing the draft', async () => {
    mockGetDocument.mockResolvedValue(undefined)
    const screen = await render(<ChatContextDraftProvider><Harness /></ChatContextDraftProvider>)
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await waitFor(() => screen.getByText('chat.contextCapacity.draftDocumentsFailed'))
    expect(screen.queryByTestId('chat-context-draft-report')).toBeNull()
    await fireEvent.press(screen.getByLabelText('chat.removeAttachment'))
    await waitFor(() => screen.getByTestId('chat-context-draft-report'))
    expect(screen.getByText('chat.contextCapacity.draftIdentity:18')).toBeTruthy()
  })

  it.each([
    ['committed', 'Committed title'],
    ['cached', 'Old title'],
  ] as const)('distinguishes duplicate %s titles when removing a document', async (source, title) => {
    const missing = source !== 'committed'
    const other: Attachment = { ...selected, id: 'other-attachment', savedDocumentId: 'other-doc', name: missing ? selected.name : 'Other old title' }
    mockGetDocument.mockImplementation(async (id: string) => id === saved.id ? saved
      : missing ? undefined : { ...saved, id, body: 'A different committed body' })
    const i18n = i18next.createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: require('@/i18n/resources/en.json') } }, interpolation: { escapeValue: false } })
    mockTranslation = i18n.t
    const screen = await render(<ChatContextDraftProvider><Harness initialAttachments={[selected, other]} /></ChatContextDraftProvider>)
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await waitFor(() => missing ? screen.getByText(i18n.t('chat.contextCapacity.draftDocumentsFailed')) : screen.getByTestId('chat-context-draft-report'))

    expect(screen.getByRole('button', { name: `Remove attachment ${title} · doc` })).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: `Remove attachment ${title} · other-doc` }))

    await waitFor(() => screen.getByTestId('chat-context-draft-report'))
    expect(screen.queryByTestId('chat-context-draft-document-other-attachment')).toBeNull()
    expect(screen.getByTestId('chat-context-draft-document-attachment')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remove attachment Committed title' })).toBeTruthy()
    expect(screen.getByText(i18n.t('chat.contextCapacity.draftIdentity', { model: 'small', count: 18 }))).toBeTruthy()
    expect(mockGetDocument.mock.calls.map(([id]) => id)).toEqual(['doc', 'other-doc', 'doc'])
  })

  it('drops the previous draft and cancels its documents when switching conversations', async () => {
    const pending = Promise.withResolvers<typeof saved>()
    mockGetDocument.mockReturnValueOnce(pending.promise)
    const sheet = (id: string) => <ChatContextDraftProvider scopeKey={id}>
      <Harness conversationId={id} initialAttachments={[{ ...selected, savedDocumentId: id }]} />
    </ChatContextDraftProvider>
    const screen = await render(sheet('review-chat'))
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await waitFor(() => expect(mockGetDocument).toHaveBeenCalledTimes(1))
    const signal = mockGetDocument.mock.calls[0][1].signal
    await screen.rerender(sheet('next'))
    await screen.findByTestId('chat-context-recorded-report')
    expect(signal.aborted).toBe(true)
    await act(() => pending.resolve({ ...saved, id: 'review-chat' }))
    expect(screen.queryByTestId('chat-context-draft-documents')).toBeNull()
    expect(screen.queryByText('Committed title')).toBeNull()
    expect(mockGetDocument).toHaveBeenCalledTimes(1)
  })

  it('cancels a pending read when returning to the recorded request and ignores its late document', async () => {
    let settle!: (value: typeof saved) => void
    mockGetDocument.mockImplementation(() => new Promise(resolve => { settle = resolve }))
    const screen = await render(<ChatContextDraftProvider><Harness /></ChatContextDraftProvider>)
    await fireEvent.press(screen.getByTestId('chat-context-tab-draft'))
    await waitFor(() => expect(mockGetDocument).toHaveBeenCalledTimes(1))
    const signal = mockGetDocument.mock.calls[0][1].signal
    await fireEvent.press(screen.getByTestId('chat-context-tab-recorded'))
    expect(signal.aborted).toBe(true)
    await act(() => settle(saved))
    expect(screen.getByTestId('chat-context-recorded-report')).toBeTruthy()
    expect(screen.queryByTestId('chat-context-draft-documents')).toBeNull()
    expect(screen.queryByText('Committed title')).toBeNull()
  })
})
