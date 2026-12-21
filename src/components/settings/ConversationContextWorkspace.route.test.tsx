import type { Ref } from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react-native'
import { Platform, Text, type View } from 'react-native'
import { Stack } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import type { ContextCapacityLoadResult } from '@/bootstrap/contextCapacityRuntime'
import { createSqliteUsageRecordRepository, createUsageStatisticsService, type UsageDetailReference, type UsageExecutionDetail, type UsageRecord } from '@/modules/diagnostics'
import { conversationStorePersistence } from '@/bootstrap/conversationStorePersistence'
import { createSqliteConversationRepository } from '@/modules/conversations'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { bindConversationStorePersistence, releaseConversationStorePersistence } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'
import type { Conversation } from '@/types/chatContracts'
import ConversationRoute from '../../../app/chat/[id]'
import RequestRoute from '../../../app/request/[id]'
import ContextRoute from '../../../app/settings/context'
import UsageRoute from '../../../app/settings/usage'

const mockSettings = { remoteCompactThreshold: 0.9, remoteCompactMode: 'local' }
const mockSettingsState = { settings: mockSettings, providers: [] }
let mockRepository: ReturnType<typeof createSqliteConversationRepository>
const mockLoadCapacity = jest.fn<Promise<ContextCapacityLoadResult>, [string, AbortSignal?]>()
const mockReadAttempt = jest.fn<Promise<UsageExecutionDetail | undefined>, [UsageDetailReference, AbortSignal?]>()
const mockConfirmDiscard = jest.fn<Promise<boolean>, [unknown]>()
let mockUsageTitle: View | undefined

jest.mock('@/bootstrap/conversationPersistence', () => ({ get conversationPersistence() { return mockRepository } }))
jest.mock('@/bootstrap/applicationDataRecords', () => ({ writeApplicationDataRecord: jest.fn(async () => undefined) }))
jest.mock('@/bootstrap/portableImportRecovery', () => ({}))
jest.mock('@/bootstrap/contextCapacityRuntime', () => ({ loadContextCapacity: (id: string, signal?: AbortSignal) => mockLoadCapacity(id, signal) }))
jest.mock('@/bootstrap/contextCapacityDraftRuntime', () => ({}))
jest.mock('@/bootstrap/usageStatisticsRuntime', () => ({
  loadUsageStatistics: async () => ({
    summary: require('@/modules/diagnostics/application/usageSummary').summarizeUsageRecords([]),
    trends: [], providers: [], models: [], conversations: [],
    records: { records: [], hasMore: false, total: 0 }, requests: { requests: [], hasMore: false, total: 0 },
  }),
  listUsagePricingEntries: async () => [],
  loadUsageConversationTitles: async () => new Map(),
  loadUsageExecutionDetail: (reference: UsageDetailReference, signal?: AbortSignal) => mockReadAttempt(reference, signal),
}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: Object.assign(
  (select: (state: typeof mockSettingsState) => unknown) => select(mockSettingsState),
  { getState: () => mockSettingsState },
) }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { ratio?: number; threshold?: string; used?: string; reached?: string; time?: string }) => {
    if (key === 'usage.contextRecordedAt') return key + ': ' + values?.time
    if (key === 'usage.contextEffectivePolicy') return `${key}: ${values?.ratio}%`
    if (key === 'usage.contextTriggerPreview') return `${key}: ${values?.threshold}/${values?.used} ${values?.reached}`
    return key
  },
  i18n: { language: 'en' },
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal', mode: 'light',
}) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({ ProviderBrandIcon: () => null }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/presentation/features/settings/ModelEnvironmentNavigation', () => ({ ModelEnvironmentNavigation: () => null }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children, onBack, titleRef }: {
  children: React.ReactNode; onBack?: () => void; titleRef?: Ref<View>
}) => {
  const { Pressable } = require('react-native')
  const { useImperativeHandle } = require('react') as typeof import('react')
  useImperativeHandle(mockUsageTitle ? titleRef : undefined, () => mockUsageTitle!)
  return <>{onBack ? <Pressable accessibilityRole="button" accessibilityLabel="common.back" onPress={onBack} /> : null}{children}</>
} }))
jest.mock('@/components/settings/SettingsPageShell', () => ({ SettingsPageShell: ({ children }: { children: React.ReactNode }) => {
  const { SettingsEditBoundary } = jest.requireActual('@/components/settings/SettingsEditBoundary')
  return <SettingsEditBoundary>{children}</SettingsEditBoundary>
} }))
jest.mock('@/components/ui/isle', () => ({ ...jest.requireActual('@/components/ui/isle'), useIsleDialog: () => ({
  confirm: (options: unknown) => mockConfirmDiscard(options),
}) }))
jest.mock('@/components/chat/ChatWorkspace', () => ({ ChatWorkspace: ({ conversation, onHistory }: { conversation: Conversation; onHistory: () => void }) => {
  const { Pressable, Text } = require('react-native')
  return <Pressable accessibilityRole="button" accessibilityLabel="common.back" onPress={onHistory}>
    <Text testID="opened-context-conversation">{conversation.title}</Text>
  </Pressable>
} }))
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))

beforeAll(async () => {
  // Load the real lazy screen modules before timing the routed interactions.
  await Promise.all([
    import('@/components/settings/ConversationContextWorkspace'),
    import('@/components/settings/UsageStatisticsScreen'),
    import('@/components/settings/UsageExecutionDetailScreen'),
  ])
})

function openSqlite() {
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')
  const native = new DatabaseSync(':memory:')
  const parameters = (values: readonly SqliteValue[]) => values.map(value => typeof value === 'boolean' ? Number(value) : value)
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const result = native.prepare(sql).run(...parameters(values))
      return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return (native.prepare(sql).get(...parameters(values)) ?? null) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.prepare(sql).all(...parameters(values)) as Row[]
    },
  }
  const database: SqliteDatabase = { ...executor, async transaction(work) {
    native.exec('BEGIN IMMEDIATE')
    try { const result = await work(executor); native.exec('COMMIT'); return result }
    catch (error) { native.exec('ROLLBACK'); throw error }
  } }
  return { provider: { get: async () => database }, close: () => native.close() }
}

function conversation(id: string, title: string, threshold: number): Conversation {
  return {
    id, title, providerId: 'fixture', model: 'fixture', systemPrompt: '', temperature: 0.3, maxTokens: 512,
    createdAt: 1, updatedAt: 1, messages: [{ id: `${id}:message`, role: 'user', content: title, timestamp: 1, status: 'done' }],
    contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: threshold },
  }
}

it('reads, previews, saves, opens and returns from the exact imported conversation in scoped usage', async () => {
  const storage = openSqlite()
  const previous = useChatStore.getState()
  const target = conversation('chat%2Fpart', 'Literal escape conversation', 0.55)
  const other = conversation('chat/part', 'Slash conversation', 0.85)
  const reportedAttempt = 'attempt%2Fpart'
  const capturedAt = 8_640_000_000_000_001
  const usage = createSqliteUsageRecordRepository(storage.provider)
  const makeAttempt = (id: string, owner: string, upstreamModel: string, inputTokens: number): UsageRecord => ({
    schema: 'islemind.usage-record.v1', id, attemptIdentity: id, conversationId: owner, runId: 'fixture-run',
    occurredAt: capturedAt, completedAt: capturedAt + 1, providerId: 'fixture', providerName: 'Captured connection', requestedModel: 'fixture', upstreamModel,
    operationSource: 'chat', dataSource: 'live-provider', measurementSource: 'provider', status: 'success', durationMs: 1, attempt: 0,
    attemptReason: 'initial', tokens: { inputTokens, outputTokens: 8 }, costProvenance: 'unavailable',
    execution: { schema: 'islemind.request-execution.v1', logicalRequestId: 'shared-request', requestStartedAt: capturedAt },
  })
  mockReadAttempt.mockImplementation(createUsageStatisticsService(usage).detail)
  mockRepository = createSqliteConversationRepository(storage.provider)
  bindConversationStorePersistence(conversationStorePersistence)
  const firstReceipt = { kind: 'ready' as const, reportedInput: { attemptId: reportedAttempt, tokens: 40, recordedAt: capturedAt + 1 }, view: {
    schema: 'islemind.context-capacity-view.v1', status: 'measured', measurement: 'estimated',
    runId: 'fixture-run', capturedAt, providerId: 'fixture', model: 'fixture',
    contextWindowTokens: 2000, inputBudgetTokens: 1400, requestBudgetTokens: 1000, estimatedMessageTokens: 800,
    reservedTokens: 600, usedTokens: 1200, remainingTokens: 200, usedRatio: 1200 / 1400,
    tokensUntilCompaction: 100, activeContextTokens: 1200,
    compression: { triggered: false, strategy: 'none', savedTokens: 0, keptMessageCount: 1, sourceMessageCount: 1 },
    segments: [], notices: [], failureCodes: [],
  } } satisfies ContextCapacityLoadResult
  mockLoadCapacity.mockResolvedValue(firstReceipt)
  let view: Awaited<ReturnType<typeof renderRouter>> | undefined
  try {
    await mockRepository.save(target)
    await mockRepository.save(other)
    await usage.append(makeAttempt(reportedAttempt, target.id, 'fixture', 40))
    await usage.append(makeAttempt('attempt/part', other.id, 'other-model', 80))
    const beforeTarget = await mockRepository.loadRecord(target.id)
    const beforeOther = await mockRepository.loadRecord(other.id)
    const readTranscript = jest.spyOn(mockRepository, 'loadRecord')
    const readSummary = jest.spyOn(mockRepository, 'loadContextSummary')
    // Only the colliding ID is loaded; the settings screen must read the addressed record from SQLite.
    useChatStore.setState({ conversations: [other], draftConversationIds: new Set(), currentId: other.id })
    const query = new URLSearchParams({ conversationId: encodeURIComponent(target.id), view: 'requests' })
    view = await renderRouter({
      _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
      'settings/usage': UsageRoute,
      'settings/context': ContextRoute,
      'request/[id]': RequestRoute,
      'chat/[id]': ConversationRoute,
      conversations: () => <Text>Conversation history</Text>,
    }, { initialUrl: `/settings/usage?${query}` })

    await fireEvent.press(await view.findByRole('button', { name: 'usage.contextSettings' }))
    expect(await view.findByText(target.title)).toBeVisible()
    expect(mockLoadCapacity).toHaveBeenCalledWith(target.id, expect.objectContaining({ aborted: false }))
    expect(view.getByText('usage.contextRecordedAt: —')).toBeVisible()
    expect(view.getByTestId('context-effective-policy')).toHaveTextContent('usage.contextEffectivePolicy: 55%')
    expect(view.getByTestId('context-threshold-input')).toHaveProp('value', '55')
    await fireEvent.press(view.getByRole('button', { name: 'usage.contextPreview' }))
    expect(view.getByTestId('context-policy-preview')).toHaveTextContent(/550\/800/)
    expect(view.getByTestId('context-policy-apply')).toBeDisabled()
    expect(readSummary).toHaveBeenCalledWith(target.id, expect.objectContaining({ aborted: false }))
    expect(readTranscript).not.toHaveBeenCalled()
    readSummary.mockRestore()
    readTranscript.mockRestore()
    expect(await mockRepository.loadRecord(target.id)).toEqual(beforeTarget)
    await fireEvent.changeText(view.getByTestId('context-threshold-input'), '75')
    expect(view.getByTestId('context-policy-apply')).toBeDisabled()
    await fireEvent.press(view.getByRole('button', { name: 'usage.contextPreview' }))
    expect(view.getByTestId('context-policy-preview')).toHaveTextContent(/750\/800 usage\.contextPointReached/)
    expect(view.getByTestId('context-effective-policy')).toHaveTextContent('usage.contextEffectivePolicy: 55%')
    expect(await mockRepository.loadRecord(target.id)).toEqual(beforeTarget)

    expect(mockReadAttempt).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'chat.contextCapacity.openReportedRequest' }))
    expect(await view.findByTestId(`usage-attempt-record-${reportedAttempt}`)).toBeVisible()
    expect(mockReadAttempt.mock.calls).toEqual([[{ kind: 'attempt', id: reportedAttempt }, expect.objectContaining({ aborted: false })]])
    expect(view.queryByTestId('usage-attempt-record-attempt/part')).toBeNull()
    await fireEvent.press(view.getByTestId('usage-attempt-1'))
    expect(view.getByTestId('usage-detail-value-total')).toHaveTextContent('48')
    await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
    expect(view.getByTestId('context-threshold-input')).toHaveProp('value', '75')
    expect(view.getByTestId('context-policy-preview')).toHaveTextContent(/750\/800/)
    expect(await mockRepository.loadRecord(target.id)).toEqual(beforeTarget)

    await fireEvent.press(view.getByTestId('context-policy-apply'))
    expect(await view.findByTestId('context-policy-feedback')).toHaveTextContent('usage.contextSaved')
    expect(view.getByTestId('context-effective-policy')).toHaveTextContent('usage.contextEffectivePolicy: 75%')
    const saved = await mockRepository.loadRecord(target.id)
    expect(saved).toEqual({ ...beforeTarget, updatedAt: expect.any(Number),
      contextPolicyOverride: { ...target.contextPolicyOverride, remoteCompactThreshold: 0.75 } })
    expect(await mockRepository.loadRecord(other.id)).toEqual(beforeOther)
    expect(mockSettings).toEqual({ remoteCompactThreshold: 0.9, remoteCompactMode: 'local' })

    await fireEvent.changeText(view.getByTestId('context-threshold-input'), '80')
    await fireEvent.press(view.getByRole('button', { name: 'usage.contextPreview' }))
    mockConfirmDiscard.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await fireEvent.press(view.getByRole('button', { name: 'usage.openConversation' }))
    expect(mockConfirmDiscard).toHaveBeenCalledWith(expect.objectContaining({
      cancelLabel: 'settingsWorkspace.keepEditing', confirmLabel: 'settingsWorkspace.discard',
    }))
    expect(view.getByTestId('context-threshold-input')).toHaveProp('value', '80')
    expect(view.getByTestId('context-policy-preview')).toHaveTextContent(/800\/800/)
    expect(view.queryByTestId('opened-context-conversation')).toBeNull()
    expect(await mockRepository.loadRecord(target.id)).toEqual(saved)

    await fireEvent.press(view.getByRole('button', { name: 'usage.openConversation' }))
    expect(await view.findByTestId('opened-context-conversation')).toHaveTextContent(target.title)
    await waitFor(() => expect(useChatStore.getState().currentId).toBe(target.id))
    mockLoadCapacity.mockResolvedValue({ kind: 'ready', view: {
      ...firstReceipt.view, runId: 'new-run', capturedAt: 1_700_000_000_000, estimatedMessageTokens: 500,
    } })
    await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
    expect(await view.findByTestId('context-threshold-input')).toHaveProp('value', '75')
    expect(view.queryByTestId('context-policy-preview')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'usage.contextPreview' }))
    expect(view.getByText('usage.contextTriggerPreview: 750/500 usage.contextPointNotReached')).toBeVisible()
    expect(view.queryByText('usage.contextRecordedAt: —')).toBeNull()
    expect(view.queryByRole('button', { name: 'chat.contextCapacity.openReportedRequest' })).toBeNull()
    expect(view.queryByText('Conversation history')).toBeNull()
    expect(mockConfirmDiscard).toHaveBeenCalledTimes(2)
    expect(await mockRepository.loadRecord(target.id)).toEqual(saved)
    expect(await mockRepository.loadRecord(other.id)).toEqual(beforeOther)
  } finally {
    await view?.unmount()
    useChatStore.setState(previous, true)
    releaseConversationStorePersistence(conversationStorePersistence)
    storage.close()
  }
})

it('edits an unsent conversation from memory without reading or creating SQLite history', async () => {
  const storage = openSqlite()
  const previous = useChatStore.getState()
  const target = { ...conversation('draft-context', 'Unsent conversation', 0.6), messages: [] }
  const database = jest.spyOn(storage.provider, 'get')
  mockRepository = createSqliteConversationRepository(storage.provider)
  mockLoadCapacity.mockResolvedValueOnce({ kind: 'empty' })
  bindConversationStorePersistence(conversationStorePersistence)
  let view: Awaited<ReturnType<typeof renderRouter>> | undefined
  try {
    useChatStore.setState({ conversations: [target], draftConversationIds: new Set([target.id]), currentId: target.id })
    view = await renderRouter({ 'settings/context': ContextRoute }, { initialUrl: `/settings/context?conversationId=${target.id}` })
    expect(await view.findByText(target.title)).toBeVisible()
    await fireEvent.changeText(view.getByTestId('context-threshold-input'), '70')
    await fireEvent.press(view.getByRole('button', { name: 'usage.contextPreview' }))
    await fireEvent.press(view.getByTestId('context-policy-apply'))
    expect(await view.findByTestId('context-policy-feedback')).toHaveTextContent('usage.contextDraftSaved')
    expect(useChatStore.getState().conversations[0].contextPolicyOverride?.remoteCompactThreshold).toBe(0.7)
    expect(useChatStore.getState().draftConversationIds.has(target.id)).toBe(true)
    expect(database).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    useChatStore.setState(previous, true)
    releaseConversationStorePersistence(conversationStorePersistence)
    storage.close()
  }
})

it('keeps conversation policy editable while the optional receipt is waiting or fails', async () => {
  const storage = openSqlite()
  const previous = useChatStore.getState()
  const target = conversation('saved-context', 'Saved conversation', 0.6)
  let rejectReceipt!: (error: Error) => void
  let resolveRetry!: (result: ContextCapacityLoadResult) => void
  mockLoadCapacity.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectReceipt = reject }))
    .mockImplementationOnce(() => new Promise(resolve => { resolveRetry = resolve }))
  mockRepository = createSqliteConversationRepository(storage.provider)
  bindConversationStorePersistence(conversationStorePersistence)
  let view: Awaited<ReturnType<typeof renderRouter>> | undefined
  try {
    await mockRepository.save(target)
    const before = await mockRepository.loadRecord(target.id)
    useChatStore.setState({ conversations: [], draftConversationIds: new Set(), currentId: null })
    view = await renderRouter({ 'settings/context': ContextRoute }, { initialUrl: `/settings/context?conversationId=${target.id}` })
    expect(await view.findByTestId('context-effective-policy')).toHaveTextContent('usage.contextEffectivePolicy: 60%')
    expect(view.getByText('chat.contextCapacity.loading')).toBeVisible()

    await fireEvent.changeText(view.getByTestId('context-threshold-input'), '80')
    await fireEvent.press(view.getByRole('button', { name: 'usage.contextPreview' }))
    await act(() => rejectReceipt(Error('Receipt read failed')))
    expect(view.getByText('chat.contextCapacity.unreadableTitle')).toBeVisible()
    expect(view.getByTestId('context-threshold-input')).toHaveProp('value', '80')
    expect(view.getByText('usage.contextPreviewUnmeasured')).toBeVisible()
    expect(await mockRepository.loadRecord(target.id)).toEqual(before)

    const first = mockLoadCapacity.mock.calls.at(-1)?.[1]
    await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
    expect(first?.aborted).toBe(true)
    expect(view.getByText('chat.contextCapacity.loading')).toBeVisible()
    expect(view.getByTestId('context-threshold-input')).toHaveProp('value', '80')
    expect(view.queryByRole('button', { name: 'common.retry' })).toBeNull()
    await act(() => resolveRetry({ kind: 'empty' }))
    expect(view.getByText('chat.contextCapacity.emptyTitle')).toBeVisible()
    expect(view.getByTestId('context-threshold-input')).toHaveProp('value', '80')
    expect(await mockRepository.loadRecord(target.id)).toEqual(before)

    await fireEvent.press(view.getByTestId('context-policy-apply'))
    expect(await view.findByTestId('context-policy-feedback')).toHaveTextContent('usage.contextSaved')
    expect(await mockRepository.loadRecord(target.id)).toEqual({ ...before, updatedAt: expect.any(Number),
      contextPolicyOverride: { ...target.contextPolicyOverride, remoteCompactThreshold: 0.8 } })
  } finally {
    await view?.unmount()
    useChatStore.setState(previous, true)
    releaseConversationStorePersistence(conversationStorePersistence)
    storage.close()
  }
})

it.each([
  ['', 'request'],
  ['?kind=attempt', 'attempt'],
  ['?kind=response', 'response'],
  ['?kind=attempt&kind=response', undefined],
] as const)('opens only an unambiguous receipt from a cold link with query %j', async (query, kind) => {
  const id = 'shared-receipt-id'
  const { summarizeUsageRecords } = require('@/modules/diagnostics/application/usageSummary')
  mockReadAttempt.mockReset().mockImplementation(async reference => ({
    reference, requests: [], attempts: [], summary: summarizeUsageRecords([]), truncated: false,
  }))
  const routed = renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'request/[id]': RequestRoute,
    'settings/usage': UsageRoute,
  }, { initialUrl: `/request/${id}${query}` })
  const view = await routed
  if (kind) {
    expect(await view.findByTestId('usage-execution-detail')).toBeVisible()
    expect(mockReadAttempt.mock.calls).toEqual([[{ kind, id }, expect.objectContaining({ aborted: false })]])
  } else {
    expect(await view.findByText('usage.detailUnavailable')).toBeVisible()
    expect(mockReadAttempt).not.toHaveBeenCalled()
    await fireEvent.press(view.getAllByRole('button', { name: 'common.back' })[0]!)
    await waitFor(() => expect(routed.getPathname()).toBe('/settings/usage'))
  }
})

it.each(['retry', 'another control', 'no event target'] as const)('recovers a failed receipt with Web focus on %s', async focus => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const id = 'failed-receipt'
  type Detail = Awaited<ReturnType<typeof mockReadAttempt>>
  let finishRead!: (detail: Detail) => void
  mockReadAttempt.mockReset().mockRejectedValueOnce(new Error('Receipt read failed'))
    .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
  const otherControl = {}
  const ownerDocument = { activeElement: otherControl }
  const retry = { ownerDocument }
  const title = { focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  mockUsageTitle = title as unknown as View
  try {
    const view = await renderRouter({ 'request/[id]': RequestRoute }, { initialUrl: `/request/${id}?kind=attempt` })
    expect(await view.findByText('usage.loadFailed')).toBeVisible()
    ownerDocument.activeElement = focus === 'retry' ? retry : otherControl
    await fireEvent(view.getByRole('button', { name: 'common.retry' }), 'press', focus === 'no event target' ? {} : { currentTarget: retry })
    expect(view.getByText('common.loading')).toBeVisible()
    expect(view.queryByRole('button', { name: 'common.retry' })).toBeNull()
    expect(ownerDocument.activeElement).toBe(focus === 'retry' ? title : otherControl)
    expect(title.focus.mock.calls).toEqual(focus === 'retry' ? [[{ preventScroll: true }]] : [])
    const { summarizeUsageRecords } = require('@/modules/diagnostics/application/usageSummary')
    const reference = { kind: 'attempt', id } as const
    await act(() => finishRead({ reference, requests: [], attempts: [], summary: summarizeUsageRecords([]), truncated: false }))
    expect(await view.findByTestId('usage-execution-detail')).toBeVisible()
    expect(mockReadAttempt.mock.calls).toEqual([
      [reference, expect.objectContaining({ aborted: true })],
      [reference, expect.objectContaining({ aborted: false })],
    ])
    expect(ownerDocument.activeElement).toBe(focus === 'retry' ? title : otherControl)
  } finally {
    mockUsageTitle = undefined
    platform.restore()
  }
})
