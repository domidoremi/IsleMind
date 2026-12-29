import { fireEvent, render } from '@testing-library/react-native'
import { createContext, type ComponentProps } from 'react'
import { Text } from 'react-native'
import { MemoryReviewSection } from './MemoryReviewSection'
import { KnowledgeImportSection } from './KnowledgeImportSection'
import { ContextDiagnosticsSection } from './ContextDiagnosticsSection'
import { buildMemoryReviewSummary } from '@/utils/memoryReview'
import type { MemoryItem } from '@/types/contextContracts'
let mockMotion = 'full'
const mockTimeLanguageContext = createContext('en')
const mockTranslate = (key: string, values?: { time?: string }) => values?.time ? `${key}: ${values.time}` : key
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => mockMotion }))

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate, i18n: { language: require('react').useContext(mockTimeLanguageContext) } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('moti', () => {
  const { View } = require('react-native')
  return { MotiView: (props: any) => <View testID="context-motion" {...props} /> }
})
jest.mock('@/components/ui/isle', () => {
  const { View, Text, TextInput, Pressable } = require('react-native')
  return { ISLE_MIN_TOUCH_TARGET: 44, ThemeExpressionRegion: View, IsleChip: Text, IslePressable: Pressable,
    IsleField: ({ label, inputProps }: any) => <TextInput accessibilityLabel={label} {...inputProps} /> }
})

it.each(['reduced', 'none'])('respects %s motion in memory, knowledge and diagnostics disclosures', async motion => {
  mockMotion = motion
  const screen = await render(<>
    <MemoryReviewSection {...props} />
    <KnowledgeImportSection importing={false} plainTitle="" plainText="" onPlainTitleChange={jest.fn()} onPlainTextChange={jest.fn()} onImportFile={jest.fn()} onImportPlainText={jest.fn()} />
    <ContextDiagnosticsSection selfTesting={false} selfTestResult={{ ranAt: 1, steps: [] }} ragEvaluating={false} ragEvaluation={null} ragLogs={[]} indexingJobs={[]} onRunSelfTest={jest.fn()} onRunRagEvaluation={jest.fn()} primaryActionStyle={{}} assetCardSurface={() => ({})} />
  </>)
  await fireEvent.press(screen.getByLabelText(/contextPanel.pasteTextKnowledge/))
  await fireEvent.press(screen.getByLabelText(/contextPanel.lastSelfTest/))
  const animations = screen.getAllByTestId('context-motion')
  expect(animations.length).toBeGreaterThan(4)
  for (const animation of animations) {
    expect(animation.props.transition.duration).toBe(0)
    expect(animation.props.from).toBeUndefined()
  }
  expect(screen.getByLabelText('contextPanel.body')).toBeTruthy()
  expect(screen.getByTestId('memory-review-summary')).toBeTruthy()
  mockMotion = 'full'
})

const memory = { id: 'qa', content: 'Local test memory', status: 'pending', sourceKind: 'imported' } as MemoryItem

it('blocks evaluation during asset ownership and explicitly resets native busy', async () => {
  const onRunRagEvaluation = jest.fn()
  const diagnostics = { selfTesting: false, selfTestResult: null, ragEvaluation: null, ragLogs: [], indexingJobs: [],
    onRunSelfTest: jest.fn(), onRunRagEvaluation, primaryActionStyle: {}, assetCardSurface: () => ({}) }
  const screen = await render(<ContextDiagnosticsSection {...diagnostics} ragEvaluating ragEvaluationBlocked />)
  expect(screen.getByLabelText('contextPanel.ragDebug.runEvaluation').props.accessibilityState.busy).toBe(true)
  await screen.rerender(<ContextDiagnosticsSection {...diagnostics} ragEvaluating={false} ragEvaluationBlocked />)
  expect(screen.getByLabelText('contextPanel.ragDebug.runEvaluation').props.accessibilityState.busy).toBe(false)
  await fireEvent.press(screen.getByLabelText('contextPanel.ragDebug.runEvaluation'))
  expect(onRunRagEvaluation).not.toHaveBeenCalled()
  await screen.rerender(<ContextDiagnosticsSection {...diagnostics} ragEvaluating={false} ragEvaluationBlocked={false} />)
  await fireEvent.press(screen.getByLabelText('contextPanel.ragDebug.runEvaluation'))
  expect(onRunRagEvaluation).toHaveBeenCalledTimes(1)
})

it('disables self-test admission while another asset operation owns the panel and clears native busy explicitly', async () => {
  const onRunSelfTest = jest.fn()
  const diagnostics = { selfTestResult: null, ragEvaluating: false, ragEvaluation: null, ragLogs: [], indexingJobs: [],
    onRunSelfTest, onRunRagEvaluation: jest.fn(), primaryActionStyle: {}, assetCardSurface: () => ({}) }
  const screen = await render(<ContextDiagnosticsSection {...diagnostics} selfTesting selfTestBlocked />)
  expect(screen.getByLabelText('contextPanel.runSelfTest').props.accessibilityState.busy).toBe(true)
  await screen.rerender(<ContextDiagnosticsSection {...diagnostics} selfTesting={false} selfTestBlocked />)
  expect(screen.getByLabelText('contextPanel.runSelfTest').props.accessibilityState.busy).toBe(false)
  expect(screen.getByLabelText('contextPanel.runSelfTest')).toBeDisabled()
  await fireEvent.press(screen.getByLabelText('contextPanel.runSelfTest'))
  expect(onRunSelfTest).not.toHaveBeenCalled()
  await screen.rerender(<ContextDiagnosticsSection {...diagnostics} selfTesting={false} selfTestBlocked={false} />)
  await fireEvent.press(screen.getByLabelText('contextPanel.runSelfTest'))
  expect(onRunSelfTest).toHaveBeenCalledTimes(1)
})

it.each(['visible time', 'accessible name'])('uses the app language for self-test %s while retaining the open results', async target => {
  const diagnostics: ComponentProps<typeof ContextDiagnosticsSection> = {
    selfTesting: false,
    selfTestResult: { ranAt: new Date(2026, 4, 17, 13, 42, 18).getTime(), steps: [
      { name: 'Synthetic check', status: 'warn', detail: 'Retained synthetic result' },
    ] },
    ragEvaluating: false, ragEvaluation: null, ragLogs: [], indexingJobs: [],
    onRunSelfTest: jest.fn(), onRunRagEvaluation: jest.fn(), primaryActionStyle: {}, assetCardSurface: () => ({}),
  }
  const resultBefore = JSON.stringify(diagnostics.selfTestResult)
  const page = (language: string) => <mockTimeLanguageContext.Provider value={language}><ContextDiagnosticsSection {...diagnostics} /></mockTimeLanguageContext.Provider>
  const screen = await render(page('zh-CN'))
  const disclosure = screen.getByRole('button', { name: /contextPanel.lastSelfTest/ })
  await fireEvent.press(disclosure)
  const detail = screen.getByText('Retained synthetic result')
  for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
    await screen.rerender(page(language))
    const title = `contextPanel.lastSelfTest: ${new Date(diagnostics.selfTestResult!.ranAt).toLocaleTimeString(language)}`
    if (target === 'visible time') expect(screen.getByText(title)).toBeVisible()
    else expect(screen.getByRole('button', { name: `${title}. contextPanel.selfTestSummary` })).toBe(disclosure)
    expect(disclosure.props.accessibilityState.expanded).toBe(true)
    expect(screen.getByText('Retained synthetic result')).toBe(detail)
    expect(detail).toBeVisible()
  }
  expect(diagnostics.onRunSelfTest).not.toHaveBeenCalled()
  expect(diagnostics.onRunRagEvaluation).not.toHaveBeenCalled()
  expect(JSON.stringify(diagnostics.selfTestResult)).toBe(resultBefore)
})

const props: ComponentProps<typeof MemoryReviewSection> = {
  memories: [memory], pendingMemories: [memory], filteredMemories: [memory], filteredPendingMemories: [memory], visibleMemories: [memory],
  memoryStatusCounts: { pending: 1, active: 0, disabled: 0 }, memoryReviewSummary: buildMemoryReviewSummary([memory]),
  memoryStatusFocus: 'pending', memoryReviewFocus: 'imported', memorySortMode: 'updated', memoryFilter: 'Local',
  hasMemoryFilters: true, canConfirmFilteredMemories: true, canRejectFilteredMemories: true, confirmingMemories: false,
  memoryPreviewLimit: 6, showAllMemories: false, contextChipPressableStyle: {}, itemRowActionStyle: {}, fullWidthActionStyle: {},
  rowActionSurface: () => ({}), primaryActionSurface: () => ({}), secondaryActionSurface: () => ({}), memoryEmptyMessage: '',
  onSetMemoryStatusFocus: jest.fn(), onSetMemoryReviewFocus: jest.fn(), onSetMemorySortMode: jest.fn(), onSetMemoryFilter: jest.fn(),
  onResetMemoryFilters: jest.fn(), onSetShowAllMemories: jest.fn(), onConfirmPendingMemories: jest.fn(), onRejectPendingMemories: jest.fn(),
  onToggleMemory: jest.fn(), onDeleteMemory: jest.fn(), renderDebugStat: () => null, renderItemRow: () => null,
}

it.each([
  ['createdAt', 'memoryCreatedAt'],
  ['lastHitAt', 'memoryLastUsedAt'],
  ['updatedAt', 'memoryUpdatedAt'],
] as const)('uses the app language for memory %s without changing review state or the record', async (field, label) => {
  const datedMemory: MemoryItem = { ...memory, createdAt: new Date(2026, 4, 17, 11, 30).getTime(),
    lastHitAt: new Date(2026, 4, 18, 12, 35).getTime(), updatedAt: new Date(2026, 4, 19, 13, 42, 18).getTime() }
  const before = JSON.stringify(datedMemory)
  const onToggleMemory = jest.fn(), onDeleteMemory = jest.fn(), onConfirmPendingMemories = jest.fn(), onRejectPendingMemories = jest.fn()
  const onSetMemoryFilter = jest.fn(), onResetMemoryFilters = jest.fn()
  const datedProps: ComponentProps<typeof MemoryReviewSection> = {
    ...props, memories: [datedMemory], pendingMemories: [datedMemory], filteredMemories: [datedMemory],
    filteredPendingMemories: [datedMemory], visibleMemories: [datedMemory], memoryReviewSummary: buildMemoryReviewSummary([datedMemory]),
    onToggleMemory, onDeleteMemory, onConfirmPendingMemories, onRejectPendingMemories, onSetMemoryFilter, onResetMemoryFilters,
    renderItemRow: ({ key, description, meta }) => <Text key={key} testID="dated-memory">{description}. {meta}</Text>,
  }
  const page = (language: string) => <mockTimeLanguageContext.Provider value={language}><MemoryReviewSection {...datedProps} /></mockTimeLanguageContext.Provider>
  const screen = await render(page('zh-CN'))
  const input = screen.getByTestId('memory-search')
  const summary = screen.getByTestId('memory-review-summary')
  const row = screen.getByTestId('dated-memory')
  await fireEvent.press(screen.getByTestId('memory-filter-disclosure'))
  for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
    await screen.rerender(page(language))
    expect(screen.getByTestId('dated-memory')).toBe(row)
    expect(row).toHaveTextContent(`contextPanel.${label}: ${new Date(datedMemory[field]!).toLocaleString(language)}`, { exact: false })
    expect(screen.getByTestId('memory-search')).toBe(input)
    expect(input.props.value).toBe('Local')
    expect(screen.getByTestId('memory-review-summary')).toBe(summary)
    expect(screen.getByTestId('memory-review-disclosure').props.accessibilityState.expanded).toBe(true)
    expect(screen.getByTestId('memory-filter-disclosure').props.accessibilityState.expanded).toBe(false)
    expect(screen.queryByTestId('memory-status-focus')).toBeNull()
  }
  for (const operation of [onToggleMemory, onDeleteMemory, onConfirmPendingMemories, onRejectPendingMemories, onSetMemoryFilter, onResetMemoryFilters]) {
    expect(operation).not.toHaveBeenCalled()
  }
  expect(JSON.stringify(datedMemory)).toBe(before)
})

it.each([
  { name: 'zero', time: 0, used: true, expected: new Date(0).toLocaleString('en') },
  { name: 'maximum date', time: 8_640_000_000_000_000, used: true, expected: new Date(8_640_000_000_000_000).toLocaleString('en') },
  { name: 'stored invalid date', time: 8_640_000_000_000_001, used: true, expected: '-' },
  { name: 'never used', time: 1, used: false, expected: new Date(1).toLocaleString('en') },
])('renders $name memory metadata without changing the record or review state', async ({ time, used, expected }) => {
  const saved: MemoryItem = { ...memory, createdAt: time, updatedAt: time, ...(used ? { lastHitAt: time } : {}) }
  const before = JSON.stringify(saved)
  const onToggleMemory = jest.fn(), onDeleteMemory = jest.fn(), onConfirmPendingMemories = jest.fn(), onRejectPendingMemories = jest.fn()
  const screen = await render(<MemoryReviewSection {...props}
    memories={[saved]} pendingMemories={[saved]} filteredMemories={[saved]} filteredPendingMemories={[saved]} visibleMemories={[saved]}
    memoryReviewSummary={buildMemoryReviewSummary([saved])}
    onToggleMemory={onToggleMemory} onDeleteMemory={onDeleteMemory}
    onConfirmPendingMemories={onConfirmPendingMemories} onRejectPendingMemories={onRejectPendingMemories}
    renderItemRow={({ key, description, meta }) => <Text key={key} testID="boundary-memory">{description}. {meta}</Text>} />)
  const row = screen.getByTestId('boundary-memory')
  expect(row).toHaveTextContent(`contextPanel.memoryCreatedAt: ${expected}`, { exact: false })
  expect(row).toHaveTextContent(used ? `contextPanel.memoryLastUsedAt: ${expected}` : 'contextPanel.memoryNeverUsed', { exact: false })
  if (used) expect(row).not.toHaveTextContent('contextPanel.memoryNeverUsed', { exact: false })
  expect(row).not.toHaveTextContent('Invalid Date', { exact: false })
  expect(screen.getByTestId('memory-search').props.value).toBe('Local')
  expect(screen.getByTestId('memory-review-disclosure').props.accessibilityState.expanded).toBe(true)
  for (const operation of [onToggleMemory, onDeleteMemory, onConfirmPendingMemories, onRejectPendingMemories]) expect(operation).not.toHaveBeenCalled()
  expect(JSON.stringify(saved)).toBe(before)
})

it('keeps search available while filters are closed and limits approval to the displayed pending set', async () => {
  const confirm = jest.fn()
  const screen = await render(<MemoryReviewSection {...props} onConfirmPendingMemories={confirm} />)
  await fireEvent.press(screen.getByTestId('memory-filter-disclosure'))
  expect(screen.getByTestId('memory-search').props.value).toBe('Local')
  expect(screen.queryByLabelText('contextPanel.confirmPendingMemoriesTitle')).toBeNull()
  await fireEvent.press(screen.getByLabelText('contextPanel.confirmFilteredPendingMemoriesTitle'))
  expect(confirm).toHaveBeenCalledWith(props.filteredPendingMemories, true)
  await fireEvent.press(screen.getByTestId('memory-review-disclosure'))
  await fireEvent.changeText(screen.getByTestId('memory-search'), 'another phrase')
  expect(props.onSetMemoryFilter).toHaveBeenCalledWith('another phrase')
  expect(screen.queryByTestId('memory-review-summary')).toBeNull()
})

it('requires all pending targets in the preview without blocking on hidden non-targets', async () => {
  const active: MemoryItem = { ...memory, id: 'active', content: 'Local active', status: 'active' }
  const hidden = { ...memory, id: 'later', content: 'Local pending' }
  const confirm = jest.fn(), reject = jest.fn(), expand = jest.fn()
  const page = (ordered: MemoryItem[], expanded = false, busy = false) => <MemoryReviewSection {...props}
    memories={ordered} filteredMemories={ordered} pendingMemories={[memory, hidden]} filteredPendingMemories={[memory, hidden]}
    memoryReviewSummary={buildMemoryReviewSummary(ordered)} memoryStatusCounts={{ active: 1, pending: 2, disabled: 0 }}
    memoryStatusFocus="all" memoryReviewFocus="all" memoryPreviewLimit={2} showAllMemories={expanded}
    visibleMemories={expanded ? ordered : ordered.slice(0, 2)} confirmingMemories={busy}
    onSetShowAllMemories={expand} onConfirmPendingMemories={confirm} onRejectPendingMemories={reject}
    renderItemRow={({ key, description }) => <Text key={key}>{description}</Text>} />
  const mixed = [memory, active, hidden]
  const screen = await render(page(mixed))
  const approve = 'contextPanel.confirmFilteredPendingMemoriesTitle'
  const discard = 'contextPanel.rejectFilteredPendingMemoriesTitle'
  expect(screen.queryByText(hidden.content)).toBeNull()
  expect(screen.queryByLabelText(approve)).toBeNull()
  expect(screen.queryByLabelText(discard)).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: /contextPanel.pendingMemory.*contextPanel.showAllMemories/ }))
  expect(expand).toHaveBeenCalledWith(true)
  expect(confirm).not.toHaveBeenCalled()
  expect(reject).not.toHaveBeenCalled()
  await screen.rerender(page(mixed, true, true))
  expect(screen.getByText(hidden.content)).toBeVisible()
  expect(screen.getByLabelText(approve)).toBeDisabled()
  expect(screen.getByLabelText(discard)).toBeDisabled()
  await screen.rerender(page(mixed, true))
  await fireEvent.press(screen.getByLabelText(approve))
  expect(confirm).toHaveBeenCalledWith([memory, hidden], true)
  await screen.rerender(page(mixed))
  expect(screen.queryByLabelText(discard)).toBeNull()
  await screen.rerender(page([memory, hidden, active]))
  expect(screen.queryByText(active.content)).toBeNull()
  await fireEvent.press(screen.getByLabelText(discard))
  expect(reject).toHaveBeenCalledWith([memory, hidden])
})

it('explicitly clears native busy state when a memory review is cancelled or finishes', async () => {
  const screen = await render(<MemoryReviewSection {...props} confirmingMemories />)
  const labels = [
    'contextPanel.confirmFilteredPendingMemoriesTitle',
    'contextPanel.rejectFilteredPendingMemoriesTitle',
  ]
  for (const label of labels) {
    expect(screen.getByLabelText(label).props.accessibilityState.busy).toBe(true)
    expect(screen.getByLabelText(label)).toBeDisabled()
  }
  await screen.rerender(<MemoryReviewSection {...props} confirmingMemories={false} />)
  for (const label of labels) {
    // Omitting busy does not reliably clear Android's previously announced state.
    expect(screen.getByLabelText(label).props.accessibilityState?.busy).toBe(false)
    expect(screen.getByLabelText(label)).not.toBeDisabled()
  }
})

it('keeps import cancellation outside the folded draft and explicitly resets native import busy state', async () => {
  const onCancel = jest.fn()
  const importProps = { plainTitle: '', plainText: 'Retained text', onPlainTitleChange: jest.fn(),
    onPlainTextChange: jest.fn(), onImportFile: jest.fn(), onImportPlainText: jest.fn(), onCancel }
  const screen = await render(<KnowledgeImportSection {...importProps} importing />)
  expect(screen.queryByLabelText('contextPanel.body')).toBeNull()
  expect(screen.getByLabelText('contextPanel.importKnowledgeFile').props.accessibilityState.busy).toBe(true)
  await fireEvent.press(screen.getByLabelText('contextPanel.cancelKnowledgeImport'))
  expect(onCancel).toHaveBeenCalledTimes(1)
  await screen.rerender(<KnowledgeImportSection {...importProps} importing cancelling />)
  expect(screen.getByLabelText('contextPanel.cancellingKnowledgeImport')).toBeDisabled()
  await fireEvent.press(screen.getByLabelText('contextPanel.cancellingKnowledgeImport'))
  expect(onCancel).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByLabelText(/contextPanel.pasteTextKnowledge/))
  expect(screen.getByLabelText('contextPanel.importPastedText').props.accessibilityState.busy).toBe(true)
  await screen.rerender(<KnowledgeImportSection {...importProps} importing={false} blocked cancelled />)
  for (const label of ['contextPanel.importKnowledgeFile', 'contextPanel.importPastedText']) {
    expect(screen.getByLabelText(label).props.accessibilityState.busy).toBe(false)
    expect(screen.getByLabelText(label)).toBeDisabled()
  }
  expect(screen.getByText('contextPanel.knowledgeImportCancelled').props.accessibilityLiveRegion).toBe('polite')
  expect(screen.queryByLabelText('contextPanel.cancelKnowledgeImport')).toBeNull()
  await screen.rerender(<KnowledgeImportSection {...importProps} importing={false} />)
  for (const label of ['contextPanel.importKnowledgeFile', 'contextPanel.importPastedText']) {
    expect(screen.getByLabelText(label).props.accessibilityState.busy).toBe(false)
    expect(screen.getByLabelText(label)).not.toBeDisabled()
  }
  await screen.unmount()
})

it('keeps cancellation reachable when import is collapsed and reopens an empty collection', async () => {
  const onCancel = jest.fn()
  const draft = { plainTitle: 'Next document', plainText: 'Retained text', onPlainTitleChange: jest.fn(),
    onPlainTextChange: jest.fn(), onImportFile: jest.fn(), onImportPlainText: jest.fn(), onCancel }
  const screen = await render(<KnowledgeImportSection {...draft} importing collapsible />)
  expect(screen.queryByLabelText('contextPanel.importKnowledgeFile')).toBeNull()
  await fireEvent.press(screen.getByLabelText('contextPanel.cancelKnowledgeImport'))
  expect(onCancel).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByLabelText('contextExperience.addKnowledge'))
  await fireEvent.press(screen.getByLabelText(/contextPanel.pasteTextKnowledge/))
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('Retained text')
  await fireEvent.press(screen.getByLabelText('contextExperience.addKnowledge'))
  await screen.rerender(<KnowledgeImportSection {...draft} importing={false} collapsible={false} />)
  expect(screen.getByLabelText('contextPanel.importKnowledgeFile')).not.toBeDisabled()
  expect(screen.getByLabelText('contextPanel.body').props.value).toBe('Retained text')
})

it.each([
  ['memory-review-disclosure', 'memory-review-summary'],
  ['memory-filter-disclosure', 'memory-status-focus'],
])('honors an explicit close of %s even with active review/search filters', async (toggle, contents) => {
  const screen = await render(<MemoryReviewSection {...props} />)
  expect(screen.getByTestId(toggle).props.accessibilityState.expanded).toBe(true)
  expect(screen.getByTestId(contents)).toBeTruthy()
  await fireEvent.press(screen.getByTestId(toggle))
  expect(screen.queryByTestId(contents)).toBeNull()
  await screen.rerender(<MemoryReviewSection {...props} memoryFilter="Updated query" />)
  expect(screen.getByTestId(toggle).props.accessibilityState.expanded).toBe(false)
  await fireEvent.press(screen.getByTestId(toggle))
  expect(screen.getByTestId(contents)).toBeTruthy()
  expect(props.onResetMemoryFilters).not.toHaveBeenCalled()
})
