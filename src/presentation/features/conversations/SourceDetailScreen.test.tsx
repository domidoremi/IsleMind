import type { ReactNode } from 'react'
import { BackHandler, Dimensions, Linking, Platform, Text } from 'react-native'
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import * as Clipboard from 'expo-clipboard'
import { createConversationComposerDraftPersistence } from '@/modules/conversations'
import type { KnowledgeLocalSource, KnowledgeLocalSourceReader } from '@/modules/knowledge'
import type { MessageCitation } from '@/types/contextContracts'
import { createProviderCitationSupportBinder, type ProcessTrace } from '@/core'
import { WORK_ARTIFACT_WORKFLOW_CONTRACT } from '@/modules/integrations'
import { st } from '@/i18n/service'
import { writeClipboardText } from '@/presentation/app-shell/clipboardRuntime'
import { CanonicalSourceReader, type CanonicalSourceReaderProps } from './CanonicalSourceReader'
import SourceDetailScreen from './SourceDetailScreen'
import { bindConversationComposerDraftPersistence, registerConversationDraftAppender, releaseConversationComposerDraftPersistence } from './conversationComposerDraftCommand'

let mockSourceFocused = true
const mockSourceExcerptPress: { current?: () => void } = {}
const mockNextExcerptPage: { current?: () => void } = {}
const mockSourceCopyPress: { current?: () => void } = {}
const mockOriginalPress: { header?: () => void; inline?: () => void } = {}
const mockShowSavedSource: { current?: () => void } = {}
let mockSourceTitle: { focus(): void } | undefined
let mockRetryFocus: { ownerDocument: { body: object; activeElement: object }; trigger: object } | undefined

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }))
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(() => mockSourceFocused ? effect() : undefined, [effect, mockSourceFocused]),
  useIsFocused: () => mockSourceFocused,
  useLocalSearchParams: jest.fn(),
  router: { setParams: jest.fn(), canGoBack: () => false, replace: jest.fn() },
}))
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { date?: string }) => key === 'source.savedUpdatedAt' ? `${key}:${values?.date}` : key,
    i18n: { language: 'en' } }),
}))
jest.mock('@/hooks/useAppTheme', () => {
  const colors = jest.requireActual('@/theme/colors').getColors('light', 'minimal')
  return { useAppTheme: () => ({ colors, design: colors.design, canonicalThemeId: 'minimal', isLiquidGlass: false }) }
})
jest.mock('@/components/ui/isle', () => {
  const native = jest.requireActual<typeof import('react-native')>('react-native')
  const { Pressable, Text, View } = native
  // Resolve the reader and sheet's lazy native modules during suite setup, once for all interactions.
  void native.AccessibilityInfo
  void native.ScrollView
  void native.Modal
  void native.KeyboardAvoidingView
  void native.TextInput
  const Button = ({ label, onPress, ...props }: { label: string; onPress: () => void; testID?: string }) => {
    if (props.testID === 'source-excerpt-add') mockSourceExcerptPress.current = onPress
    if (label === 'agentTasks.nextPage') mockNextExcerptPage.current = onPress
    if (label === 'common.copy' || label === 'common.copied') mockSourceCopyPress.current = onPress
    if (label === 'source.openOriginal') mockOriginalPress.header = onPress
    if (label === 'source.openInBrowser') mockOriginalPress.inline = onPress
    if (label === 'source.currentSavedSource') mockShowSavedSource.current = onPress
    require('react').useLayoutEffect(() => () => {
      const focus = mockRetryFocus
      if (label === 'common.retry' && focus && focus.ownerDocument.activeElement === focus.trigger) focus.ownerDocument.activeElement = focus.ownerDocument.body
    }, [])
    return <Pressable {...props} accessibilityRole="button" accessibilityLabel={label} onPress={onPress}><Text>{label}</Text></Pressable>
  }
  return {
    IsleButton: Button, IsleIconButton: Button, IslePanel: View, IsleChip: Text, IslePressable: Pressable,
    IsleSection: ({ title, children }: { title: string; children: ReactNode }) => <View><Text>{title}</Text>{children}</View>,
    useIsleDialog: jest.fn(() => ({ toast: jest.fn() })),
  }
})
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/RenderGuard', () => ({ RenderGuard: ({ children }: { children: ReactNode }) => children }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({
  ThemeDetailFrame: jest.fn(({ children, actions, titleRef }: { children: ReactNode; actions: ReactNode; titleRef?: React.Ref<import('react-native').View> }) => {
    require('react').useImperativeHandle(titleRef, () => mockSourceTitle ?? null)
    return <>{actions}{children}</>
  }),
}))
jest.mock('@/store/chatStore', () => ({ useChatStore: jest.fn() }))
jest.mock('react-native-webview', () => ({ WebView: jest.fn(() => null) }))

const { useLocalSearchParams, router } = jest.requireMock('expo-router')
const { useChatStore } = jest.requireMock('@/store/chatStore')
const { WebView } = jest.requireMock('react-native-webview')
const { ThemeDetailFrame } = jest.requireMock('@/presentation/app-shell/ThemeDetailFrame')
const { useIsleDialog } = jest.requireMock('@/components/ui/isle')
type Read = KnowledgeLocalSourceReader['readLocalSource']

const citation: MessageCitation = {
  id: 'citation-a', type: 'knowledge', title: 'Cited document', excerpt: 'Captured excerpt',
  documentId: 'document-a', chunkId: 'chunk-1', chunkIndex: 0,
}
function documentSource(): Extract<KnowledgeLocalSource, { type: 'knowledge' }> {
  return {
    type: 'knowledge',
    document: { schema: 'islemind.knowledge-document-record.v1', id: 'document-a', title: 'Saved document',
      mimeType: 'text/plain', size: 128, chunkCount: 2, status: 'ready', createdAt: 1_000, updatedAt: 2_000 },
    chunks: [0, 1].map((ordinal) => ({
      schema: 'islemind.knowledge-chunk-record.v1', id: `chunk-${ordinal}`, documentId: 'document-a',
      title: 'Saved document', ordinal, content: `Full saved section ${ordinal}: beyond the captured excerpt. 日本語 😀`, createdAt: 1_000,
    })),
  }
}
function readerProps(readLocalSource: Read): CanonicalSourceReaderProps {
  return { conversationId: 'conversation-a', messageId: 'message-a', messageTimestamp: 1_500, citation,
    readLocalSource, header: <Text>{citation.excerpt}</Text> }
}
async function refocusReader(view: Awaited<ReturnType<typeof render>>, props: CanonicalSourceReaderProps) {
  mockSourceFocused = false
  try {
    await view.rerender(<CanonicalSourceReader {...props} />)
  } finally {
    mockSourceFocused = true
  }
  await view.rerender(<CanonicalSourceReader {...props} />)
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}
async function openSourcePicker(view: Awaited<ReturnType<typeof render>>) {
  const picker = view.getByTestId('source-citation-picker')
  if (!picker.props.accessibilityState.expanded) await fireEvent.press(picker)
}

describe('CanonicalSourceReader', () => {
  it('does not split emoji at a passage boundary and admits a rapid double press only once', async () => {
    const source = documentSource()
    source.chunks[1].content = 'a'.repeat(999) + '😀z'
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(source)
    const append = jest.fn()
    const unregister = registerConversationDraftAppender('conversation-a', append)
    try {
      const view = await render(<CanonicalSourceReader {...readerProps(read)} />)
      await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
      await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
      expect(view.getByTestId('source-excerpt-selection').props.value).toBe('a'.repeat(999) + '😀')
      await act(() => {
        const press = mockSourceExcerptPress.current!
        press(); press()
      })
      expect(append).toHaveBeenCalledTimes(1)
    } finally { unregister() }
  })
  it('appends only the explicit shortened passage with exact section identity, without another source read', async () => {
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(documentSource())
    const append = jest.fn()
    const unregister = registerConversationDraftAppender('conversation-a', append)
    try {
      const view = await render(<CanonicalSourceReader {...readerProps(read)} />)
      await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
      expect(view.getByTestId('source-excerpt-add')).toBeDisabled()
      await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
      await fireEvent.changeText(view.getByTestId('source-excerpt-selection'), 'beyond the captured excerpt.')
      await fireEvent.press(view.getByTestId('source-excerpt-add'))
      expect(append).toHaveBeenCalledTimes(1)
      expect(append.mock.calls[0][0]).toContain('chunkId=chunk-1')
      expect(append.mock.calls[0][0]).toContain('> beyond the captured excerpt.')
      expect(append.mock.calls[0][0]).not.toContain('日本語')
      expect(read).toHaveBeenCalledTimes(1)
      expect(view.getByText('source.excerpt.added')).toBeTruthy()
    } finally { unregister() }
  })

  it('only appends the previewed passage, never a hidden choice while paging through alternatives', async () => {
    const source = documentSource()
    source.chunks[1].content = Array.from({ length: 9 }, (_, i) => 'Paragraph ' + (i + 1)).join('\n\n')
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(source)
    const append = jest.fn()
    const unregister = registerConversationDraftAppender('conversation-a', append)
    try {
      const view = await render(<CanonicalSourceReader {...readerProps(read)} />)
      await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
      await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
      const previous = mockSourceExcerptPress.current!
      await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.chooseAnother' }))
      await act(() => {
        const next = mockNextExcerptPage.current!
        next(); next()
      })
      expect(view.getByRole('button', { name: 'agentTasks.nextPage' })).toBeDisabled()
      expect(view.queryByTestId('source-excerpt-selection')).toBeNull()
      expect(view.getByTestId('source-excerpt-add')).toBeDisabled()
      await act(() => previous())
      expect(append).not.toHaveBeenCalled()
      const ninth = view.getByTestId('source-excerpt-passage-0')
      expect(ninth.props.accessibilityLabel).toContain('Paragraph 9')
      await fireEvent.press(ninth)
      expect(view.getByTestId('source-excerpt-selection').props.value).toBe('Paragraph 9')
      await fireEvent.press(view.getByTestId('source-excerpt-add'))
      expect(append).toHaveBeenCalledTimes(1)
      expect(append.mock.calls[0][0]).toMatch(/> Paragraph 9$/)
      expect(append.mock.calls[0][0]).not.toContain('Paragraph 1')
      expect(read).toHaveBeenCalledTimes(1)
    } finally { unregister() }
  })

  it('retires old add actions on shortening, closing, reopening and successful insertion', async () => {
    const source = documentSource()
    source.chunks[1].content = 'Keep only this paragraph'
    const append = jest.fn()
    const unregister = registerConversationDraftAppender('conversation-a', append)
    try {
      const view = await render(<CanonicalSourceReader {...readerProps(async () => source)} />)
      const select = async () => {
        await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
        await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
      }
      await select()
      const original = mockSourceExcerptPress.current!
      await fireEvent.changeText(view.getByTestId('source-excerpt-selection'), 'only this')
      await act(() => original())
      expect(append).not.toHaveBeenCalled()
      const shortened = mockSourceExcerptPress.current!
      await fireEvent.press(view.getByRole('button', { name: 'common.close' }))
      await act(() => shortened())
      expect(append).not.toHaveBeenCalled()
      await select()
      await act(() => original())
      expect(append).not.toHaveBeenCalled()
      const current = mockSourceExcerptPress.current!
      await act(async () => {
        current()
        await Promise.resolve()
        current()
      })
      await act(() => current())
      expect(append).toHaveBeenCalledTimes(1)
      expect(append.mock.calls[0][0]).toMatch(/> Keep only this paragraph$/)
    } finally { unregister() }
  })

  it('marks only the chosen occurrence of a repeated passage even after shortening it', async () => {
    const source = documentSource()
    source.chunks[1].content = 'Repeated text\n\nRepeated text'
    const view = await render(<CanonicalSourceReader {...readerProps(async () => source)} />)
    await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
    for (const shortened of [false, true]) {
      await fireEvent.press(view.getByTestId('source-excerpt-passage-1'))
      if (shortened) await fireEvent.changeText(view.getByTestId('source-excerpt-selection'), 'text')
      await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.chooseAnother' }))
      expect(view.getByTestId('source-excerpt-passage-0').props.accessibilityState.selected).toBe(false)
      expect(view.getByTestId('source-excerpt-passage-1').props.accessibilityState.selected).toBe(true)
    }
  })

  it('keeps the selected passage visible when draft admission fails', async () => {
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(documentSource())
    const unregister = registerConversationDraftAppender('conversation-a', () => { throw Error('draft too long') })
    try {
      const view = await render(<CanonicalSourceReader {...readerProps(read)} />)
      await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
      await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
      await fireEvent.press(view.getByTestId('source-excerpt-add'))
      expect(view.getByText('source.excerpt.failed')).toBeTruthy()
      expect(view.getByTestId('source-excerpt-selection').props.value).toBe(documentSource().chunks[1].content)
      expect(read).toHaveBeenCalledTimes(1)
    } finally { unregister() }
  })
  it('shows the full exact cited section, not the ordinal match, and can show all retained sections', async () => {
    const source = documentSource()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(source)
    const view = await render(<CanonicalSourceReader {...readerProps(read)} />)
    expect(read.mock.calls[0][0]).toEqual({ type: 'knowledge', documentId: 'document-a' })
    expect(view.getByText(source.chunks[1].content).props.selectable).toBe(true)
    expect(view.queryByText(source.chunks[0].content)).toBeNull()
    expect(view.getByText('Captured excerpt')).toBeTruthy()
    expect(view.getByText('source.currentSavedSourceSummary')).toBeTruthy()
    expect(view.queryByText('source.currentSavedSourceNotice')).toBeNull()
    await fireEvent.press(view.getByTestId('source-reader-details'))
    expect(view.getByText('source.currentSavedSourceNotice')).toBeTruthy()
    expect(view.getByText('source.updatedAfterResponse')).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: 'source.showAllSavedSections' }))
    expect(view.getByText(source.chunks[0].content)).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: 'source.showCitedSection' }))
    expect(view.queryByText(source.chunks[0].content)).toBeNull()
  })

  it('refreshes replacement and deletion honestly while retaining the captured evidence', async () => {
    const source = documentSource()
    const replacement = { ...source, chunks: [{ ...source.chunks[0], id: 'replacement', content: 'New revision' }] }
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
      .mockResolvedValueOnce(source).mockResolvedValueOnce(replacement).mockResolvedValueOnce(undefined)
    const view = await render(<CanonicalSourceReader {...readerProps(read)} />)
    await fireEvent.press(view.getByRole('button', { name: 'source.refreshSavedSource' }))
    expect(view.getByText('New revision')).toBeTruthy()
    expect(view.getByText('source.citedSectionMissing')).toBeTruthy()
    expect(view.queryByText('source.savedCitedSection')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'source.refreshSavedSource' }))
    expect(view.getByText('source.savedSourceMissing')).toBeTruthy()
    expect(view.queryByText('New revision')).toBeNull()
    expect(view.getByText('Captured excerpt')).toBeTruthy()
  })

  it('does not misreport a read failure as deletion and supports retry', async () => {
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
      .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(documentSource())
    const view = await render(<CanonicalSourceReader {...readerProps(read)} />)
    expect(view.getByText('source.savedSourceReadFailed')).toBeTruthy()
    expect(view.queryByText('source.savedSourceMissing')).toBeNull()
    expect(view.getByText('Captured excerpt')).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: 'source.refreshSavedSource' }))
    expect(view.getByText(documentSource().chunks[1].content)).toBeTruthy()
  })

  it.each(['knowledge', 'memory'] as const)('retires an open %s excerpt while rechecking the retained source on return', async kind => {
    const saved: KnowledgeLocalSource = kind === 'knowledge' ? documentSource() : { type: 'memory', memory: {
      schema: 'islemind.knowledge-memory-record.v1', id: 'memory-a', content: 'Old memory', status: 'disabled',
      scope: { kind: 'conversation', id: 'conversation-a' }, sensitivity: 'normal', sourceMessageIds: [],
      sourceKind: 'manual', createdAt: 1_000, updatedAt: 2_000,
    } }
    const original = saved.type === 'knowledge' ? saved.chunks[1].content : saved.memory.content
    const pending = deferred<KnowledgeLocalSource | undefined>()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValueOnce(saved).mockReturnValueOnce(pending.promise)
    const props = readerProps(read)
    if (kind === 'memory') props.citation = { ...citation, id: 'memory-a', type: 'memory' }
    const append = jest.fn()
    const unregister = registerConversationDraftAppender(props.conversationId, append)
    try {
      const view = await render(<CanonicalSourceReader {...props} />)
      const list = view.getByTestId('canonical-source-reader')
      const choose = () => view.getByRole('button', { name: 'source.excerpt.choose' })
      await fireEvent.press(choose())
      await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
      const previousAdd = mockSourceExcerptPress.current!
      mockSourceFocused = false
      await view.rerender(<CanonicalSourceReader {...props} />)
      expect(view.getByTestId('canonical-source-reader')).toBe(list)
      expect(view.getByText(original)).toBeTruthy()
      expect(view.queryByTestId('source-excerpt-sheet')).toBeNull()
      await act(() => previousAdd())
      expect(append).not.toHaveBeenCalled()
      expect(read).toHaveBeenCalledTimes(1)
      mockSourceFocused = true
      await view.rerender(<CanonicalSourceReader {...props} />)
      expect(view.getByTestId('canonical-source-reader')).toBe(list)
      expect(view.getByText(original)).toBeTruthy()
      expect(view.queryByTestId('source-excerpt-sheet')).toBeNull()
      expect(choose()).toBeDisabled()
      expect(view.getByText('source.loadingSavedSource')).toBeTruthy()
      await act(() => previousAdd())
      expect(append).not.toHaveBeenCalled()

      const updated = documentSource()
      updated.chunks[1].content = 'Revised section'
      await act(() => pending.resolve(kind === 'knowledge' ? updated : undefined))
      expect(view.queryByText(original)).toBeNull()
      expect(view.queryByText('source.loadingSavedSource')).toBeNull()
      expect(view.getByText('Captured excerpt')).toBeTruthy()
      if (kind === 'knowledge') {
        await fireEvent.press(choose())
        await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
        await fireEvent.press(view.getByTestId('source-excerpt-add'))
        expect(append).toHaveBeenCalledTimes(1)
        expect(append.mock.calls[0][0]).toContain('> Revised section')
      } else {
        expect(view.getByText('source.savedSourceMissing')).toBeTruthy()
        expect(view.queryByRole('button', { name: 'source.excerpt.choose' })).toBeNull()
      }
      expect(read).toHaveBeenCalledTimes(2)
    } finally { mockSourceFocused = true; unregister() }
  })

  it.each(['retry succeeds', 'source is unavailable'] as const)('retains the saved section without its excerpt action after a focus refresh fails until %s', async (recovery) => {
    const saved = documentSource()
    const refreshed = documentSource()
    refreshed.chunks[1].content = 'Refreshed saved section'
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
      .mockResolvedValueOnce(saved).mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockResolvedValueOnce(recovery === 'retry succeeds' ? refreshed : undefined)
    const props = readerProps(read)
    const view = await render(<CanonicalSourceReader {...props} />)
    const list = view.getByTestId('canonical-source-reader')
    const section = () => within(view.getByTestId('source-section-chunk-1'))
    const excerptAction = { name: 'source.excerpt.choose' }
    expect(section().getByRole('button', excerptAction)).toBeTruthy()

    await refocusReader(view, props)
    expect(read).toHaveBeenCalledTimes(2)
    expect(view.queryByText(saved.chunks[1].content)).not.toBeNull()
    expect(view.getByTestId('canonical-source-reader')).toBe(list)
    expect(view.getByText('contextExperience.documentRefreshFailed')).toBeTruthy()
    expect(section().queryByRole('button', excerptAction)).toBeNull()

    if (recovery === 'retry succeeds') {
      await fireEvent.press(view.getByRole('button', { name: 'source.refreshSavedSource' }))
      expect(section().getByText(refreshed.chunks[1].content)).toBeTruthy()
      expect(section().getByRole('button', excerptAction)).toBeTruthy()
    } else {
      await refocusReader(view, props)
      expect(view.getByText('source.savedSourceMissing')).toBeTruthy()
    }
    expect(read).toHaveBeenCalledTimes(3)
    expect(view.queryByText(saved.chunks[1].content)).toBeNull()
    expect(view.queryByText('contextExperience.documentRefreshFailed')).toBeNull()
  })

  it('does not resolve an unlinked citation by title, excerpt, URL, or ordinal', async () => {
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<CanonicalSourceReader {...readerProps(read)} citation={{ ...citation, documentId: undefined }} />)
    expect(read).not.toHaveBeenCalled()
    expect(view.getByText('source.savedSourceUnlinked')).toBeTruthy()
    expect(view.getByText('Captured excerpt')).toBeTruthy()
  })

  it('cancels old reads and never displays a stale source after navigation or refresh', async () => {
    const first = deferred<KnowledgeLocalSource | undefined>()
    const second = deferred<KnowledgeLocalSource | undefined>()
    const refresh = deferred<KnowledgeLocalSource | undefined>()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(refresh.promise)
    const props = readerProps(read)
    const view = await render(<CanonicalSourceReader {...props} />)
    const next = { ...props, citation: { ...citation, id: 'citation-b', documentId: 'document-b' } }
    await view.rerender(<CanonicalSourceReader {...next} />)
    expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
    await act(async () => { first.resolve(documentSource()) })
    expect(view.queryByText(documentSource().chunks[1].content)).toBeNull()
    expect(view.getByLabelText('source.loadingSavedSource')).toBeTruthy()
    const source = documentSource()
    const current: KnowledgeLocalSource = { ...source, document: { ...source.document, id: 'document-b' },
      chunks: [{ ...source.chunks[1], documentId: 'document-b', content: 'Only the current source' }] }
    await act(async () => { second.resolve(current) })
    expect(view.getByText('Only the current source')).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: 'source.refreshSavedSource' }))
    expect(view.queryByText('Only the current source')).toBeNull()
    await view.unmount()
    expect(read.mock.calls[2][1]?.signal?.aborted).toBe(true)
    await act(async () => { refresh.resolve(current) })
  })

  it('passes conversation scope for memory and displays its full content and disabled status', async () => {
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue({ type: 'memory', memory: {
      schema: 'islemind.knowledge-memory-record.v1', id: 'memory-a', content: 'Complete retained memory', status: 'disabled',
      scope: { kind: 'conversation', id: 'conversation-a' }, sensitivity: 'normal', sourceMessageIds: [],
      sourceKind: 'manual', createdAt: 1_000, updatedAt: 2_000,
    } })
    const view = await render(<CanonicalSourceReader {...readerProps(read)} citation={{ ...citation, id: 'memory-a', type: 'memory' }} />)
    expect(read.mock.calls[0][0]).toEqual({ type: 'memory', memoryId: 'memory-a', conversationId: 'conversation-a' })
    expect(view.getByText('Complete retained memory').props.selectable).toBe(true)
    expect(view.getByText('source.memoryStatus_disabled')).toBeTruthy()
  })
})

describe('SourceDetailScreen identity and URL boundaries', () => {
  const load = jest.fn(async (_id: string, _signal?: AbortSignal): Promise<void> => undefined)
  const toast = jest.fn()
  let citations: MessageCitation[]
  let content: string
  let responseText: string | undefined
  let toolCalls: ProcessTrace[] | undefined
  beforeEach(() => {
    mockSourceFocused = true
    mockSourceTitle = undefined
    mockRetryFocus = undefined
    mockSourceCopyPress.current = undefined
    mockOriginalPress.header = mockOriginalPress.inline = undefined
    mockShowSavedSource.current = undefined
    citations = [citation]
    content = 'Current answer 日本語 😀'
    responseText = undefined
    toolCalls = undefined
    jest.clearAllMocks()
    useIsleDialog.mockReturnValue({ toast })
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: citation.id })
    useChatStore.mockImplementation((select: (state: unknown) => unknown) => select({ ensureLoaded: load,
      conversations: [{ id: 'conversation-a', messages: [{ id: 'message-a', role: 'assistant', timestamp: 1_500, status: 'done', content, responseText, citations, toolCalls }] }],
    }))
  })
  afterEach(() => jest.restoreAllMocks())

  it.each((['knowledge', 'memory'] as const).flatMap(kind =>
    [0, 8_640_000_000_000_000, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER].map(updatedAt => ({ kind, updatedAt })),
  ))('shows retained source metadata date for $kind time $updatedAt', async ({ kind, updatedAt }) => {
    const source: KnowledgeLocalSource = kind === 'knowledge' ? documentSource() : { type: 'memory', memory: {
      schema: 'islemind.knowledge-memory-record.v1', id: 'memory-a', content: 'Complete retained memory 日本語 😀', status: 'disabled',
      scope: { kind: 'conversation', id: 'conversation-a' }, sensitivity: 'normal', sourceMessageIds: [],
      sourceKind: 'manual', createdAt: 0, updatedAt,
    } }
    if (source.type === 'knowledge') source.document.updatedAt = updatedAt
    const selectedCitation: MessageCitation = kind === 'knowledge' ? citation : { ...citation, id: 'memory-a', type: 'memory' }
    citations = [selectedCitation]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: selectedCitation.id })
    const original = JSON.stringify(source)
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(source)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    const text = source.type === 'knowledge' ? source.chunks[1].content : source.memory.content
    const originalBody = view.getByText(text)
    expect(originalBody.props.selectable).toBe(true)
    expect(view.getByText(selectedCitation.excerpt!)).toBeTruthy()
    expect(view.queryByTestId('source-reader-metadata')).toBeNull()
    await fireEvent.press(view.getByTestId('source-reader-details'))
    const date = updatedAt <= 8_640_000_000_000_000 ? new Date(updatedAt).toLocaleString('en') : '-'
    expect(within(view.getByTestId('source-reader-metadata')).queryByText(`source.savedUpdatedAt:${date}`)).not.toBeNull()
    expect(view.queryByText(/Invalid Date/)).toBeNull()
    expect(view.getByText(text)).toBe(originalBody)
    await fireEvent.press(view.getByTestId('source-reader-details'))
    expect(view.queryByTestId('source-reader-metadata')).toBeNull()
    expect(view.getByText(text)).toBe(originalBody)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toEqual(kind === 'knowledge' ? { type: 'knowledge', documentId: 'document-a' }
      : { type: 'memory', memoryId: 'memory-a', conversationId: 'conversation-a' })
    expect(load).not.toHaveBeenCalled()
    expect(JSON.stringify(source)).toBe(original)
    await view.unmount()
  })

  const excerptAddress = { conversationId: 'conversation-a', messageId: 'message-a', citationId: citation.id, excerptScope: 'captured' }

  it.each(['memory', 'knowledge'] as const)('opens a captured excerpt link without reading the current %s until requested', async type => {
    const excerpt = '当時の引用 😀 '.repeat(80) + '末尾'
    const selected: MessageCitation = type === 'knowledge' ? { ...citation, excerpt } : { id: citation.id, title: 'Memory', type, excerpt }
    citations = [selected]
    const params = { ...excerptAddress, kind: 'process', url: 'https://example.test/unused', documentId: 'different', chunkId: 'chunk-0', capturedAt: '42' }
    useLocalSearchParams.mockReturnValue(params)
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(type === 'knowledge' ? documentSource() : undefined)
    const write = jest.mocked(Clipboard.setStringAsync).mockReset().mockResolvedValue(true)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(read).not.toHaveBeenCalled()
    expect(view.getByText('source.capturedCitation')).toBeTruthy()
    expect(view.getByRole('header', { name: selected.title })).toBeTruthy()
    expect(view.getByText(excerpt).props.selectable).toBe(true)
    expect(view.getByText(excerpt).props.numberOfLines).toBeUndefined()
    expect(view.queryByRole('button', { name: 'source.refreshSavedSource' })).toBeNull()
    expect(view.queryByRole('button', { name: 'source.openOriginal' })).toBeNull()
    expect(view.queryByText('source.previewUnavailable')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write.mock.calls).toEqual([[selected.title + '\n\n' + excerpt]])
    await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
    await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
    expect(view.getByTestId('source-excerpt-selection').props.value).toBe(excerpt)
    await fireEvent.press(view.getByRole('button', { name: 'common.close' }))
    expect(router.setParams).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'source.currentSavedSource' }))
    expect(router.setParams).toHaveBeenCalledTimes(1)
    useLocalSearchParams.mockReturnValue({ ...params, ...router.setParams.mock.lastCall[0] })
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toEqual(type === 'knowledge' ? { type, documentId: citation.documentId }
      : { type, memoryId: citation.id, conversationId: 'conversation-a' })
    expect(view.getByText(type === 'knowledge' ? documentSource().chunks[1].content : 'source.savedSourceMissing')).toBeTruthy()
    expect(view.getByText(excerpt)).toBeTruthy()
    expect(view.queryByText('source.excerpt.sourceChanged')).toBeNull()
  })

  it.each(['android', 'ios', 'web'] as const)('shows the captured web excerpt link on %s without previewing or following a URL override', async platform => {
    jest.replaceProperty(Platform, 'OS', platform)
    const providerSupport = createProviderCitationSupportBinder(content)([{ text: '日本語 😀', partIndex: 0, startByte: 8, endByte: 22 }])!
    const url = 'https://example.test/article'
    citations = [{ id: citation.id, type: 'web', title: 'Captured web source', providerSupport, url }]
    useLocalSearchParams.mockReturnValue({ ...excerptAddress, url: 'https://example.test/other' })
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const canOpen = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true)
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(WebView).not.toHaveBeenCalled()
    expect(view.getByText('taskWorkspace.source.noExcerpt')).toBeTruthy()
    expect(view.getByText(url)).toBeTruthy()
    expect(view.queryByText('source.previewUnavailable')).toBeNull()
    expect(view.queryByText('source.loadingPreview')).toBeNull()
    expect(view.queryByRole('button', { name: 'common.refresh' })).toBeNull()
    expect(view.queryByRole('button', { name: 'source.currentSavedSource' })).toBeNull()
    expect(view.queryByRole('button', { name: 'source.excerpt.choose' })).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'source.showProviderPassages' }))
    expect(view.getByText('日本語 😀')).toBeTruthy()
    expect(canOpen).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'source.openOriginal' }))
    await waitFor(() => expect(open.mock.calls).toEqual([[url]]))
    useLocalSearchParams.mockReturnValue({ ...excerptAddress, excerptScope: 'saved' })
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(WebView).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(canOpen).toHaveBeenCalledTimes(1)
  })

  it('retires reads, copy, open and saved-source actions across excerpt link visits to the same citation', async () => {
    citations = [{ ...citation, url: 'https://example.test/original' }]
    const pending = deferred<KnowledgeLocalSource>()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockReturnValueOnce(pending.promise)
    const write = jest.mocked(Clipboard.setStringAsync).mockReset().mockResolvedValue(true)
    const capability = deferred<boolean>()
    jest.spyOn(Linking, 'canOpenURL').mockReturnValueOnce(capability.promise)
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    const oldCopy = mockSourceCopyPress.current!
    await fireEvent.press(view.getByRole('button', { name: 'source.openOriginal' }))
    useLocalSearchParams.mockReturnValue(excerptAddress)
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
    await act(async () => { oldCopy(); capability.resolve(true); pending.resolve(documentSource()) })
    expect(view.queryByText(documentSource().chunks[1].content)).toBeNull()
    expect(open).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    const showSaved = mockShowSavedSource.current!
    mockSourceFocused = false
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    mockSourceFocused = true
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    await act(() => showSaved())
    expect(router.setParams).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([{ citationId: undefined }, { citationId: [citation.id, 'second'] }, { messageId: ['message-a'] },
    { conversationId: ['conversation-a'] }, { excerptScope: ['captured', 'saved'] }, { excerptScope: 'unknown' },
  ])('does not guess the source of an invalid excerpt link: %j', async overrides => {
    useLocalSearchParams.mockReturnValue({ ...excerptAddress, ...overrides, url: 'https://example.test/other' })
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.noSource')).toBeTruthy()
    expect(view.queryByText(citation.excerpt!)).toBeNull()
    expect(view.queryByRole('button', { name: 'source.openOriginal' })).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(WebView).not.toHaveBeenCalled()
  })

  it('compares a saved memory excerpt link to the selected version independently of answer time and refreshes it', async () => {
    citations = [{ id: citation.id, type: 'memory', title: 'Memory', excerpt: 'Original' }]
    const params = { ...excerptAddress, excerptScope: 'saved' }
    useLocalSearchParams.mockReturnValue({ ...params, capturedAt: '1000' })
    const memory: Extract<KnowledgeLocalSource, { type: 'memory' }>['memory'] = { schema: 'islemind.knowledge-memory-record.v1', id: citation.id, content: 'Changed memory', status: 'disabled',
      scope: { kind: 'conversation', id: 'conversation-a' }, sensitivity: 'normal', sourceMessageIds: [],
      sourceKind: 'manual', createdAt: 0, updatedAt: 1200 }
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
      .mockResolvedValueOnce({ type: 'memory', memory })
      .mockResolvedValueOnce({ type: 'memory', memory: { ...memory, updatedAt: 1000 } })
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.excerpt.sourceChanged')).toBeTruthy()
    expect(view.queryByText('source.updatedAfterResponse')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'source.refreshSavedSource' }))
    expect(view.getByText('Changed memory')).toBeTruthy()
    expect(view.queryByText('source.excerpt.sourceChanged')).toBeNull()
    for (const capturedAt of ['0', '1100', undefined, ' ', '1.5', 'invalid', '9007199254740992']) {
      useLocalSearchParams.mockReturnValue({ ...params, capturedAt })
      await view.rerender(<SourceDetailScreen readLocalSource={read} />)
      expect(!!view.queryByText('source.excerpt.sourceChanged')).toBe(capturedAt === '0' || capturedAt === '1100')
    }
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('reopens an excerpt in its exact saved section and discloses changed or removed source text', async () => {
    const source = documentSource()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(source)
    const params = { conversationId: 'conversation-a', messageId: 'message-a', citationId: citation.id,
      excerptScope: 'saved', documentId: 'document-a', chunkId: 'chunk-0', capturedAt: '1000' }
    useLocalSearchParams.mockReturnValue(params)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText(source.chunks[0].content)).toBeTruthy()
    expect(view.queryByText(source.chunks[1].content)).toBeNull()
    expect(view.getByText('source.excerpt.sourceChanged')).toBeTruthy()
    expect(view.getByText('Captured excerpt')).toBeTruthy()
    useLocalSearchParams.mockReturnValue({ ...params, chunkId: 'removed-section' })
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.excerpt.sectionMissing')).toBeTruthy()
    expect(view.getByText(source.chunks[1].content)).toBeTruthy()
    expect(read).toHaveBeenCalledTimes(1)
    await act(() => ThemeDetailFrame.mock.lastCall[0].onBack())
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'conversation-a', messageId: 'message-a' } })
  })

  it.each(['source change', 'focus change'] as const)('keeps a reopened excerpt selection when a write from before a %s finishes', async change => {
    const first = { id: 'citation-a', type: 'web', title: 'First web source', excerpt: 'First captured passage' } satisfies MessageCitation
    const next = { ...first, id: 'citation-b', title: 'Second web source', excerpt: 'Second captured passage' }
    citations = [first, next]
    const params = { conversationId: 'conversation-a', messageId: 'message-a', citationId: first.id }
    useLocalSearchParams.mockReturnValue(params)
    const readLocalSource = async () => undefined
    const pending = deferred<void>()
    const write = jest.fn(() => pending.promise)
    const persistence = createConversationComposerDraftPersistence({ storage: { read: async () => null, write, remove: async () => {} } })
    bindConversationComposerDraftPersistence(persistence)
    try {
      const view = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)
      const choosePassage = async () => {
        await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
        await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
      }
      await choosePassage()
      await fireEvent.press(view.getByTestId('source-excerpt-add'))
      expect(write).toHaveBeenCalledTimes(1)

      if (change === 'focus change') mockSourceFocused = false
      else useLocalSearchParams.mockReturnValue({ ...params, citationId: next.id })
      await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)
      expect(view.queryByTestId('source-excerpt-sheet')).toBeNull()
      mockSourceFocused = true
      useLocalSearchParams.mockReturnValue(params)
      await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)
      await choosePassage()
      await fireEvent.changeText(view.getByTestId('source-excerpt-selection'), 'captured passage')

      await act(async () => pending.resolve())
      expect(view.getByTestId('source-excerpt-selection').props.value).toBe('captured passage')
      expect(view.getByTestId('source-excerpt-add')).toBeEnabled()
      expect(view.queryByText('source.excerpt.added')).toBeNull()
    } finally {
      mockSourceFocused = true
      await act(async () => pending.resolve())
      releaseConversationComposerDraftPersistence(persistence)
    }
  })

  it('never uses excerpt URL parameters to read a document outside the captured citation', async () => {
    const source = documentSource()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(source)
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: citation.id,
      excerptScope: 'saved', documentId: 'different-document', chunkId: 'chunk-0' })
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText(source.chunks[1].content)).toBeTruthy()
    expect(view.queryByText(source.chunks[0].content)).toBeNull()
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toEqual({ type: 'knowledge', documentId: 'document-a' })
  })

  it('returns a cold source link to its exact message, including an interrupted or older version', async () => {
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(documentSource())
    await render(<SourceDetailScreen readLocalSource={read} />)
    await act(() => ThemeDetailFrame.mock.lastCall[0].onBack())
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'conversation-a', messageId: 'message-a' } })
  })

  it('loads a cold conversation by its ID, exposes failure and retry, and cancels a stale lookup', async () => {
    const pending = deferred<void>()
    load.mockRejectedValueOnce(new Error('Synthetic read failure')).mockReturnValueOnce(pending.promise)
    useChatStore.mockImplementation((select: (state: unknown) => unknown) => select({ ensureLoaded: load, conversations: [] }))
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(load).toHaveBeenCalledWith('conversation-a', expect.any(AbortSignal))
    expect(view.getByText('conversation.loadFailed')).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
    const oldSignal = load.mock.lastCall?.[1] as AbortSignal
    expect(view.getByText('common.loading')).toBeTruthy()
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-b', messageId: 'message-b', citationId: citation.id })
    await view.rerender(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(oldSignal.aborted).toBe(true)
    expect(load).toHaveBeenLastCalledWith('conversation-b', expect.any(AbortSignal))
    await act(() => pending.resolve())
    expect(view.queryByText('conversation.loadFailed')).toBeNull()
  })

  it.each([
    { name: 'source success', kind: 'source', platform: 'web', focused: true, outcome: 'success', moveLater: false },
    { name: 'source read failure', kind: 'source', platform: 'web', focused: true, outcome: 'failure', moveLater: true },
    { name: 'missing conversation', kind: 'source', platform: 'web', focused: true, outcome: 'missing', moveLater: false },
    { name: 'process success', kind: 'process', platform: 'web', focused: true, outcome: 'success', moveLater: false },
    { name: 'process read failure', kind: 'process', platform: 'web', focused: true, outcome: 'failure', moveLater: true },
    { name: 'another focused control', kind: 'source', platform: 'web', focused: false, outcome: 'success', moveLater: false },
    { name: 'focus moved while reading', kind: 'source', platform: 'web', focused: true, outcome: 'success', moveLater: true },
    { name: 'native source', kind: 'source', platform: 'android', focused: true, outcome: 'success', moveLater: false },
  ] as const)('keeps conversation retry focus through $name', async ({ kind, platform, focused, outcome, moveLater }) => {
    jest.replaceProperty(Platform, 'OS', platform)
    const body = {}, other = {}
    const ownerDocument = { body, activeElement: body }
    const trigger = { ownerDocument }
    const title = { focus: jest.fn(() => { ownerDocument.activeElement = title }) }
    mockSourceTitle = title
    mockRetryFocus = { ownerDocument, trigger }
    const pending = deferred<void>()
    let loaded = false
    const retryLoad = jest.fn(async (_id: string, _signal?: AbortSignal) => {
      await pending.promise
      if (outcome === 'failure') throw new Error('Synthetic retry failure')
      loaded = outcome === 'success'
    }).mockRejectedValueOnce(new Error('Synthetic first read failure'))
    const conversation = { id: 'conversation-a', messages: [{ id: 'message-a', role: 'assistant', timestamp: 1_500, status: 'done', content, citations }] }
    const originalConversation = JSON.stringify(conversation)
    useLocalSearchParams.mockReturnValue({ conversationId: conversation.id, messageId: 'message-a', citationId: citation.id, kind })
    useChatStore.mockImplementation((select: (state: unknown) => unknown) => select({ ensureLoaded: retryLoad, conversations: loaded ? [conversation] : [] }))
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(documentSource())
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<SourceDetailScreen readLocalSource={read} />)
      expect(view.getByText('conversation.loadFailed')).toBeTruthy()
      ownerDocument.activeElement = focused ? trigger : other
      await fireEvent(view.getByRole('button', { name: 'common.retry' }), 'press', { currentTarget: trigger })
      const transfer = platform === 'web' && focused
      expect(ownerDocument.activeElement).toBe(transfer ? title : focused ? body : other)
      expect(view.getByText('common.loading')).toBeTruthy()
      expect(view.queryByRole('button', { name: 'common.retry' })).toBeNull()
      expect(read).not.toHaveBeenCalled()
      if (moveLater) ownerDocument.activeElement = other
      await act(() => pending.resolve())
      expect(title.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
      expect(ownerDocument.activeElement).toBe(moveLater ? other : transfer ? title : focused ? body : other)
      expect(retryLoad).toHaveBeenCalledTimes(2)
      expect(retryLoad.mock.calls.every(([id]) => id === 'conversation-a')).toBe(true)
      if (outcome === 'failure') expect(view.getByRole('button', { name: 'common.retry' })).toBeTruthy()
      else expect(view.queryByText('conversation.loadFailed')).toBeNull()
      if (outcome === 'success' && kind === 'source') {
        expect(view.getByText(citation.excerpt!)).toBeTruthy()
        expect(read).toHaveBeenCalledWith({ type: 'knowledge', documentId: citation.documentId }, expect.anything())
      } else expect(read).not.toHaveBeenCalled()
      expect(JSON.stringify(conversation)).toBe(originalConversation)
    } finally {
      await view?.unmount()
      await act(() => pending.resolve())
    }
  })

  it('releases Android back ownership while a different page covers the reader', async () => {
    jest.replaceProperty(Platform, 'OS', 'android')
    const remove = jest.fn()
    const add = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove })
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(documentSource())
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(add).toHaveBeenCalledWith('hardwareBackPress', expect.any(Function))
    mockSourceFocused = false
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(remove).toHaveBeenCalledTimes(1)
    mockSourceFocused = true
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(add).toHaveBeenCalledTimes(2)
  })

  it('retains the loading status and wrapping across layouts, then retires the status when the source is ready', async () => {
    const dimensions = jest.spyOn(require('react-native').Dimensions, 'get')
    const windowDimensions = jest.spyOn(require('react-native'), 'useWindowDimensions')
    const pending = deferred<KnowledgeLocalSource | undefined>()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockReturnValue(pending.promise)
    let size = { width: 1280, height: 900, fontScale: 1, scale: 1 }
    dimensions.mockReturnValue(size); windowDimensions.mockReturnValue(size)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    const label = view.getByTestId('source-reader-label')
    expect(label).toHaveTextContent('source.currentSavedSource')
    expect(label).toHaveStyle({ flexBasis: 'auto' })
    for (size of [
      { width: 780, height: 900, fontScale: 1, scale: 1 },
      { width: 1280, height: 900, fontScale: 1.6, scale: 1 },
      { width: 1280, height: 900, fontScale: 1, scale: 1 },
    ]) {
      dimensions.mockReturnValue(size); windowDimensions.mockReturnValue(size)
      await view.rerender(<SourceDetailScreen readLocalSource={read} />)
      expect(view.getByTestId('source-reader-label')).toBe(label)
      expect(label).toHaveStyle({ flexBasis: size.width === 1280 && size.fontScale === 1 ? 'auto' : '100%' })
      expect(view.getByTestId('source-reader-commands')).toHaveStyle({ minWidth: 0, flexDirection: 'row', flexWrap: 'wrap' })
    }
    await act(async () => pending.resolve(documentSource()))
    expect(view.queryByTestId('source-reader-label')).toBeNull()
    expect(view.getByTestId('source-reader-actions')).toBeTruthy()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('keeps the selected reader and expanded sections across wide, compact and large-text layouts without rereading', async () => {
    const dimensions = jest.spyOn(Dimensions, 'get')
    dimensions.mockReturnValue({ width: 1280, height: 900, fontScale: 1, scale: 1 })
    citations = [citation, { id: 'web-b', type: 'web', title: 'Web source', url: 'https://example.test/other' }]
    const source = documentSource()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(source)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    const column = view.getByTestId('source-reading-column')
    expect(view.getByTestId('source-workspace')).toHaveStyle({ flexDirection: 'row' })
    await fireEvent.press(view.getByRole('button', { name: 'source.showAllSavedSections' }))
    expect(view.queryByTestId('source-reader-label')).toBeNull()
    const commands = view.getByTestId('source-reader-commands')
    const actions = view.getByTestId('source-reader-actions')
    expect(within(actions).queryByText('source.currentSavedSource')).toBeNull()
    const section = view.getByText(source.chunks[0].content)
    for (const size of [
      { width: 1280, height: 900, fontScale: 1.6, scale: 1 },
      { width: 780, height: 900, fontScale: 1, scale: 1 },
      { width: 1280, height: 900, fontScale: 1, scale: 1 },
    ]) {
      dimensions.mockReturnValue(size)
      await view.rerender(<SourceDetailScreen readLocalSource={read} />)
      expect(view.getByTestId('source-workspace')).toHaveStyle({ flexDirection: size.width === 1280 && size.fontScale === 1 ? 'row' : 'column' })
      expect(view.getByTestId('source-reading-column')).toBe(column)
      expect(view.queryByTestId('source-reader-label')).toBeNull()
      expect(view.getByTestId('source-reader-commands')).toBe(commands)
      expect(commands).toHaveStyle({ minWidth: 0, flexDirection: 'row', flexWrap: 'wrap' })
      expect(view.getByTestId('source-reader-actions')).toBe(actions)
      expect(view.getByText(source.chunks[0].content)).toBe(section)
      expect(view.getByTestId('source-citation-0', { includeHiddenElements: true }).props.accessibilityState.selected).toBe(true)
    }
    expect(read).toHaveBeenCalledTimes(1)
    expect(router.setParams).not.toHaveBeenCalled()
    expect(WebView).not.toHaveBeenCalled()
  })

  it.each(['success', 'false', 'rejection'] as const)('reports the actual source clipboard outcome: %s', async (outcome) => {
    const write = jest.mocked(Clipboard.setStringAsync)
    if (outcome === 'rejection') write.mockRejectedValueOnce(new Error('Clipboard unavailable'))
    else write.mockResolvedValueOnce(outcome === 'success')
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(documentSource())
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    if (outcome === 'success') {
      await waitFor(() => expect(view.getByRole('button', { name: 'common.copied' })).toBeTruthy())
      expect(view.queryByTestId('source-copy-feedback')).toBeNull()
    } else await waitFor(() => expect(view.getByTestId('source-copy-feedback')).toHaveTextContent('source.clipboardUnavailable'))
    expect(write).toHaveBeenCalledWith('Cited document\n\nCaptured excerpt')
    expect(toast).not.toHaveBeenCalled()
  })

  it.each(['missing source', 'hidden process', 'blank source'] as const)('does not offer to copy empty content: %s', async (target) => {
    const address = { conversationId: 'conversation-a', messageId: 'message-a' }
    if (target === 'hidden process') {
      toolCalls = [{ id: 'signature', type: 'reasoning', title: 'Private marker', status: 'done', metadata: { hiddenSignature: true } }]
      useLocalSearchParams.mockReturnValue({ ...address, kind: 'process', url: 'https://example.test/article' })
    } else {
      if (target === 'blank source') citations = [{ ...citation, title: ' ', excerpt: '\t' }]
      useLocalSearchParams.mockReturnValue({ ...address, citationId: target === 'missing source' ? 'missing' : citation.id })
    }
    const write = jest.mocked(Clipboard.setStringAsync)
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    const copy = view.queryByRole('button', { name: 'common.copy' })
    if (copy) await fireEvent.press(copy)
    expect(write).not.toHaveBeenCalled()
    expect(copy).toBeNull()
  })

  it('keeps copy feedback scoped to the source text actually submitted to the clipboard', async () => {
    const firstWrite = deferred<boolean>()
    const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(firstWrite.promise).mockResolvedValueOnce(true)
    const readLocalSource = async () => undefined
    const view = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write).toHaveBeenCalledWith('Cited document\n\nCaptured excerpt')

    citations = [{ ...citation, excerpt: 'A replacement excerpt' }]
    await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)
    await act(async () => firstWrite.resolve(true))
    expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
    expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(await view.findByRole('button', { name: 'common.copied' })).toBeTruthy()
    expect(write).toHaveBeenLastCalledWith('Cited document\n\nA replacement excerpt')
  })

  it('ignores a retained copy callback after selecting another citation', async () => {
    const write = jest.mocked(Clipboard.setStringAsync).mockReset().mockResolvedValue(true)
    const readLocalSource = async () => undefined
    const nextCitation: MessageCitation = { ...citation, id: 'citation-b', title: 'Other document', excerpt: 'Other captured excerpt', documentId: 'document-b' }
    citations = [citation, nextCitation]
    const view = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)
    try {
      const oldCopy = mockSourceCopyPress.current!
      useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: nextCitation.id })
      await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)

      await act(() => oldCopy())
      expect(write).not.toHaveBeenCalled()
      expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()

      await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
      expect(write.mock.calls).toEqual([['Other document\n\nOther captured excerpt']])
      expect(await view.findByRole('button', { name: 'common.copied' })).toBeTruthy()
    } finally { await view.unmount() }
  })

  it('retires copy callbacks across focus changes and unmount', async () => {
    const write = jest.mocked(Clipboard.setStringAsync).mockReset().mockResolvedValue(true)
    const readLocalSource = async () => undefined
    const view = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)
    try {
      const oldCopy = mockSourceCopyPress.current!
      mockSourceFocused = false
      await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)
      const unfocusedCopy = mockSourceCopyPress.current!
      await act(() => { oldCopy(); unfocusedCopy() })
      expect(write).not.toHaveBeenCalled()

      mockSourceFocused = true
      await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)
      await act(() => { oldCopy(); unfocusedCopy() })
      expect(write).not.toHaveBeenCalled()
      expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()

      const currentCopy = mockSourceCopyPress.current!
      await act(() => currentCopy())
      expect(write.mock.calls).toEqual([['Cited document\n\nCaptured excerpt']])
      expect(await view.findByRole('button', { name: 'common.copied' })).toBeTruthy()

      await view.unmount()
      await act(() => currentCopy())
      expect(write).toHaveBeenCalledTimes(1)
    } finally { await view.unmount() }
  })

  it.each(['body update', 'source navigation'] as const)('keeps Web clipboard writes locked across a %s until the original write settles', async change => {
    jest.replaceProperty(Platform, 'OS', 'web')
    const firstWrite = deferred<boolean>()
    const write = jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(firstWrite.promise).mockResolvedValueOnce(true)
    const readLocalSource = async () => undefined
    const nextCitation: MessageCitation = { ...citation, id: 'citation-b', title: 'Other document', excerpt: 'Other captured excerpt', documentId: 'document-b' }
    if (change === 'source navigation') citations = [citation, nextCitation]
    const view = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)
    try {
      await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
      expect(write).toHaveBeenCalledTimes(1)
      if (change === 'body update') citations = [{ ...citation, excerpt: 'A replacement excerpt' }]
      else useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: nextCitation.id })
      await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)

      // A queued callback must also respect the lock when the rendered control is disabled.
      await act(() => mockSourceCopyPress.current!())
      expect(write).toHaveBeenCalledTimes(1)
      expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
      expect(view.getByTestId('source-copy-feedback')).toHaveTextContent(/^$/)

      await act(async () => firstWrite.resolve(true))
      expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
      expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
      expect(write).toHaveBeenCalledTimes(1)
      await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
      expect(await view.findByRole('button', { name: 'common.copied' })).toBeTruthy()
      expect(write).toHaveBeenCalledTimes(2)
      expect(write).toHaveBeenLastCalledWith(change === 'body update'
        ? 'Cited document\n\nA replacement excerpt' : 'Other document\n\nOther captured excerpt')
    } finally {
      await act(async () => firstWrite.resolve(true))
    }
  })

  it.each(['success', 'false', 'rejection'] as const)('retains the Web clipboard lock across unmount and a new instance until the previous %s settles', async outcome => {
    jest.replaceProperty(Platform, 'OS', 'web')
    const firstWrite = deferred<boolean>()
    const original = firstWrite.promise.then(value => {
      if (outcome === 'rejection') throw new Error('Clipboard write failed late')
      return value
    })
    const write = jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(original).mockResolvedValueOnce(true)
    const readLocalSource = async () => undefined
    const previous = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)
    try {
      await fireEvent.press(previous.getByRole('button', { name: 'common.copy' }))
      await previous.unmount()
      citations = [{ ...citation, excerpt: 'Newly opened source' }]
      const current = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)
      await act(() => mockSourceCopyPress.current!())
      expect(write).toHaveBeenCalledTimes(1)
      expect(current.getByRole('button', { name: 'common.copy' })).toBeDisabled()

      await act(async () => firstWrite.resolve(outcome === 'success'))
      expect(current.queryByRole('button', { name: 'common.copied' })).toBeNull()
      expect(current.getByTestId('source-copy-feedback')).toHaveTextContent(/^$/)
      expect(current.getByRole('button', { name: 'common.copy' })).toBeEnabled()
      expect(write).toHaveBeenCalledTimes(1)
      await fireEvent.press(current.getByRole('button', { name: 'common.copy' }))
      expect(await current.findByRole('button', { name: 'common.copied' })).toBeTruthy()
      expect(write).toHaveBeenCalledTimes(2)
      expect(write).toHaveBeenLastCalledWith('Cited document\n\nNewly opened source')
    } finally {
      await act(async () => firstWrite.resolve(outcome === 'success'))
    }
  })

  it('disables source copying while another entry owns the Web clipboard write', async () => {
    jest.replaceProperty(Platform, 'OS', 'web')
    const externalWrite = deferred<boolean>()
    const write = jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(externalWrite.promise).mockResolvedValueOnce(true)
    const pending = writeClipboardText('Text copied from another entry')
    try {
      const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
      await act(() => mockSourceCopyPress.current!())
      expect(write).toHaveBeenCalledTimes(1)
      expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
      expect(view.getByTestId('source-copy-feedback')).toHaveTextContent(/^$/)

      await act(async () => { externalWrite.resolve(true); await pending })
      expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
      expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
      expect(write).toHaveBeenCalledTimes(1)
      await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
      expect(await view.findByRole('button', { name: 'common.copied' })).toBeTruthy()
      expect(write).toHaveBeenCalledTimes(2)
      expect(write).toHaveBeenLastCalledWith('Cited document\n\nCaptured excerpt')
    } finally {
      await act(async () => { externalWrite.resolve(true); await pending })
    }
  })

  it('keeps copying a safe standalone Web link when no captured citation is available', async () => {
    jest.replaceProperty(Platform, 'OS', 'web')
    const url = 'https://example.test/article'
    useLocalSearchParams.mockReturnValue({ url })
    const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write).toHaveBeenCalledWith(url)
  })

  it('displays and copies the work-artifact audit without the tool input or suggested draft', async () => {
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', kind: 'process' })
    toolCalls = [{ id: 'artifact-audit', type: 'tool', title: 'UNVERIFIED_TITLE', status: 'done', content: 'UNVERIFIED_OUTPUT', metadata: {
      source: 'work-artifact', contract: WORK_ARTIFACT_WORKFLOW_CONTRACT, qualityAuditOk: true, evidenceCount: 2,
      primaryNextStep: 'UNVERIFIED_STEP', followUpPrompt: 'UNVERIFIED_DRAFT', inputSummary: 'UNVERIFIED_INPUT',
    } }]
    const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    const evidence = st('trace.meta.evidence', { count: 2 })

    expect(view.getByText('Agent work_artifact.summarize')).toBeTruthy()
    expect(view.getByText(evidence, { exact: false })).toBeTruthy()
    expect(view.queryByText('UNVERIFIED_', { exact: false })).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    const copied = write.mock.calls[0]?.[0]
    expect(copied).toContain('Agent work_artifact.summarize')
    expect(copied).toContain(evidence)
    expect(copied).not.toContain('UNVERIFIED_')
    expect(read).not.toHaveBeenCalled()
  })

  it('does not direct a bare Web source route to a nonexistent picker', async () => {
    jest.replaceProperty(Platform, 'OS', 'web')
    useLocalSearchParams.mockReturnValue({})
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.noSource')).toBeTruthy()
    expect(view.queryByText('source.noSourceMessage')).toBeNull()
    expect(view.queryByTestId('source-navigation-column')).toBeNull()
    expect(ThemeDetailFrame.mock.calls.at(-1)?.[0]).toMatchObject({ subtitle: undefined, backLabel: 'common.back' })
    expect(view.queryByRole('button', { name: 'common.copy' })).toBeNull()
    expect(view.queryByRole('button', { name: 'source.openOriginal' })).toBeNull()
    expect(WebView).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('never substitutes the first citation when the requested identity is missing', async () => {
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'missing', url: 'https://example.test' })
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.noSource')).toBeTruthy()
    expect(view.queryByText('source.noSourceMessage')).toBeNull()
    expect(view.queryByText(citation.excerpt!)).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(WebView).not.toHaveBeenCalled()
  })

  it.each([true, false])('does not resolve an ambiguous citation ID to the first record (explicit=%s)', async (explicit) => {
    citations = [citation, { ...citation, title: 'Different source with the same ID', documentId: 'document-b' }]
    useLocalSearchParams.mockReturnValue({
      conversationId: 'conversation-a', messageId: 'message-a',
      ...(explicit ? { citationId: citation.id } : {}), url: 'https://example.test/override',
    })
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(undefined)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.noSource')).toBeTruthy()
    expect(view.queryByText('source.noSourceMessage')).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(WebView).not.toHaveBeenCalled()
    expect(view.queryByText(citation.excerpt!)).toBeNull()
  })

  it('points above only when a selectable citation is above the empty reader', async () => {
    const dimensions = jest.spyOn(Dimensions, 'get')
    dimensions.mockReturnValue({ width: 1280, height: 900, fontScale: 1, scale: 1 })
    citations = [citation, { ...citation, id: 'citation-b', title: 'Another source' }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'missing' })
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.noSource')).toBeTruthy()
    expect(view.queryByText('source.noSourceMessage')).toBeNull()
    expect(view.getByRole('button', { name: '2. Another source' })).toBeEnabled()

    dimensions.mockReturnValue({ width: 360, height: 720, fontScale: 1, scale: 1 })
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.noSourceMessage')).toBeTruthy()
    expect(read).not.toHaveBeenCalled()
    expect(router.setParams).not.toHaveBeenCalled()
    await openSourcePicker(view)
    await fireEvent.press(view.getByRole('button', { name: '2. Another source' }))
    expect(router.setParams).toHaveBeenCalledWith(expect.objectContaining({ citationId: 'citation-b' }))
  })

  it.each(['android', 'web'] as const)('uses the same captured web address for preview, copy and handoff on %s despite a stale route URL', async platform => {
    jest.replaceProperty(Platform, 'OS', platform)
    const url = 'https://example.test/current'
    const staleUrl = 'https://example.test/previous'
    citations = [
      { id: 'first', type: 'web', title: 'Report', url: staleUrl },
      { id: 'second', type: 'web', title: 'Report', url, excerpt: 'Second edition' },
    ]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'second', url: staleUrl })
    const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
    const canOpen = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true)
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    if (platform === 'android') expect(WebView.mock.calls.at(-1)?.[0].source).toEqual({ uri: url })
    else {
      expect(view.getByText(url)).toBeTruthy()
      expect(view.queryByText(staleUrl)).toBeNull()
    }
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write).toHaveBeenCalledWith(['Report', url, 'Second edition'].join('\n\n'))
    expect(canOpen).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'source.openOriginal' }))
    expect(canOpen.mock.calls).toEqual([[url]])
    expect(open.mock.calls).toEqual([[url]])
    expect(read).not.toHaveBeenCalled()
  })

  it.each(['android', 'web'] as const)('shows a web citation with only a source URI as a manual link, never an automatic preview on %s', async platform => {
    jest.replaceProperty(Platform, 'OS', platform)
    const sourceUri = 'https://example.test/original'
    citations = [{ id: 'web', type: 'web', title: 'Captured page', sourceUri, excerpt: 'Saved text' }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web', url: 'https://example.test/stale' })
    const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
    const check = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true)
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(view.getByText(sourceUri)).toBeTruthy()
    expect(view.queryByText('taskWorkspace.source.originalUnavailable')).toBeNull()
    expect(view.queryByText('source.previewUnavailableMessage')).toBeNull()
    if (platform === 'android') expect(view.queryByText('source.previewUnsupportedWebMessage')).toBeNull()
    expect(WebView).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write).toHaveBeenCalledWith(['Captured page', sourceUri, 'Saved text'].join('\n\n'))
    expect(check).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'source.openInBrowser' }))
    expect(open.mock.calls).toEqual([[sourceUri]])
  })

  it.each([
    ['https://example.test/article', 'https://example.test/article\n\nSaved text'],
    ['https://example.test/article?token=synthetic', 'Saved text'],
  ])('uses a provider URL only once and only when allowed in the snapshot and copy: %s', async (url, expected) => {
    jest.replaceProperty(Platform, 'OS', 'web')
    citations = [{ id: 'web', type: 'web', title: url, url, sourceUri: url, excerpt: 'Saved text' }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web' })
    const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    const snapshot = within(view.getByTestId('web-source-snapshot'))
    expect(snapshot.queryAllByText(url)).toHaveLength(expected.includes(url) ? 1 : 0)
    expect(snapshot.getByRole('header', { name: expected.includes(url) ? 'example.test' : 'source.source' })).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write).toHaveBeenCalledWith(expected)
  })

  it.each(['missing URL', 'no citations', 'missing message'] as const)('does not fill an answer link from a route URL with %s', async reason => {
    jest.replaceProperty(Platform, 'OS', 'android')
    citations = reason === 'no citations' ? [] : [{ id: 'web', type: 'web', title: 'Report', excerpt: 'Saved text' }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a',
      messageId: reason === 'missing message' ? 'gone' : 'message-a', url: 'https://example.test/previous' })
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(WebView).not.toHaveBeenCalled()
    expect(view.queryByRole('button', { name: 'source.openOriginal' })).toBeNull()
    if (reason === 'missing URL') expect(view.getByText('Saved text')).toBeTruthy()
    else expect(view.getByText('source.noSource')).toBeTruthy()
  })

  it('reads local retained text without opening its origin URL, even with a legacy URL parameter', async () => {
    citations = [{ ...citation, url: 'https://example.test/source' }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: citation.id, url: citations[0].url })
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true)
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(documentSource())
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText(documentSource().chunks[1].content)).toBeTruthy()
    expect(WebView).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'source.openOriginal' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://example.test/source'))
  })

  it('does not offer unsafe original URLs to external apps or copy them with the excerpt', async () => {
    citations = [{ ...citation, url: 'https://example.test?token=sensitive', sourceUri: 'file:///private/source.txt' }]
    const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(view.queryByRole('button', { name: 'source.openOriginal' })).toBeNull()
    expect(WebView).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write).toHaveBeenCalledWith('Cited document\n\nCaptured excerpt')
  })

  it.each(['ios', 'android'] as const)('preserves a web citation preview and default selection on %s', async (platform) => {
    jest.replaceProperty(Platform, 'OS', platform)
    citations = [{ id: 'web-citation', type: 'web', title: 'Web source', url: 'https://example.test/article' }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a' })
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(WebView.mock.calls.at(-1)?.[0].source).toEqual({ uri: 'https://example.test/article' })
    expect(read).not.toHaveBeenCalled()
    expect(view.getByText('source.loadingPreview')).toBeTruthy()
    expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('active')
    expect(view.queryByText('source.previewUnsupportedWebMessage')).toBeNull()
    const props = WebView.mock.calls.at(-1)?.[0]
    expect(props.originWhitelist).toEqual(['https://example.test'])
    expect(props.onShouldStartLoadWithRequest({ url: 'https://example.test/next' })).toBe(true)
    expect(props.onShouldStartLoadWithRequest({ url: 'http://example.test/next' })).toBe(false)
    expect(props.onShouldStartLoadWithRequest({ url: 'https://another.test/article' })).toBe(false)
    expect(props.setSupportMultipleWindows).toBe(false)
    await act(async () => { props.onLoadEnd() })
    expect(view.queryByText('source.loadingPreview')).toBeNull()
    expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('idle')
    await fireEvent.press(view.getByRole('button', { name: 'common.refresh' }))
    expect(view.getByText('source.loadingPreview')).toBeTruthy()
    expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('active')
  })

  it.each(['onError', 'onHttpError'])('preserves native preview failure and retry after %s', async (event) => {
    jest.replaceProperty(Platform, 'OS', 'android')
    citations = [{ ...citation, type: 'web', url: 'https://example.test/article' }]
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    await act(async () => { WebView.mock.calls.at(-1)?.[0][event]() })
    expect(view.getByText('source.previewUnavailableMessage')).toBeTruthy()
    expect(view.queryByText('source.previewUnsupportedWebMessage')).toBeNull()
    expect(view.queryByText('source.loadingPreview')).toBeNull()
    expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('error')
    expect(view.getByRole('button', { name: 'source.openInBrowser' })).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: 'common.refresh' }))
    expect(view.queryByText('source.previewUnavailableMessage')).toBeNull()
    expect(view.getByText('source.loadingPreview')).toBeTruthy()
    expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('active')
  })

  describe.each(['ios', 'android'] as const)('%s native preview attempt isolation', (platform) => {
    const firstUrl = 'https://first.example.test/article'
    const secondUrl = 'https://second.example.test/article'
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const params = { conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web-a' }

    beforeEach(() => {
      jest.replaceProperty(Platform, 'OS', platform)
      citations = [
        { id: 'web-a', type: 'web', title: 'First source', url: firstUrl },
        { id: 'web-b', type: 'web', title: 'Second source', url: secondUrl },
      ]
      useLocalSearchParams.mockReturnValue(params)
    })

    async function selectSource(view: Awaited<ReturnType<typeof render>>, second: boolean) {
      await openSourcePicker(view)
      await fireEvent.press(view.getByRole('button', { name: second ? '2. Second source' : '1. First source' }))
      const citationId = second ? 'web-b' : 'web-a'
      expect(router.setParams).toHaveBeenLastCalledWith({ citationId, url: undefined })
      useLocalSearchParams.mockReturnValue({ ...params, citationId })
      await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    }

    function expectLoading(view: Awaited<ReturnType<typeof render>>, url: string) {
      expect(WebView.mock.calls.at(-1)?.[0].source).toEqual({ uri: url })
      expect(view.getByText('source.loadingPreview')).toBeTruthy()
      expect(view.queryByText('source.previewUnavailableMessage')).toBeNull()
      expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('active')
    }

    it.each(['onLoadEnd', 'onError', 'onHttpError'])('starts a fresh preview after the previous source reports %s', async (event) => {
      const view = await render(<SourceDetailScreen readLocalSource={read} />)
      await act(async () => { WebView.mock.calls.at(-1)?.[0][event]() })
      await selectSource(view, true)
      expectLoading(view, secondUrl)
      const current = WebView.mock.calls.at(-1)?.[0]
      expect(current.originWhitelist).toEqual(['https://second.example.test'])
      expect(current.onShouldStartLoadWithRequest({ url: firstUrl })).toBe(false)
      expect(current.onShouldStartLoadWithRequest({ url: 'http://second.example.test/article' })).toBe(false)
      expect(current.onShouldStartLoadWithRequest({ url: 'https://second.example.test/next' })).toBe(true)
      await act(async () => { current.onLoadEnd() })
      expect(view.queryByText('source.loadingPreview')).toBeNull()
      expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('idle')
      expect(read).not.toHaveBeenCalled()
    })

    it.each(['onLoadEnd', 'onError', 'onHttpError'])('ignores obsolete %s callbacks, even after returning to the same URL', async (event) => {
      const view = await render(<SourceDetailScreen readLocalSource={read} />)
      const obsolete = WebView.mock.calls.at(-1)?.[0]
      await selectSource(view, true)
      const current = WebView.mock.calls.at(-1)?.[0]
      await act(async () => { obsolete[event]() })
      expectLoading(view, secondUrl)
      await act(async () => { current.onLoadEnd() })
      await act(async () => { obsolete[event]() })
      expect(view.queryByText('source.previewUnavailableMessage')).toBeNull()
      expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('idle')
      await selectSource(view, false)
      await act(async () => { obsolete[event]() })
      expectLoading(view, firstUrl)
    })

    it.each(['citation', 'message', 'conversation', 'url'])('does not reuse failure state when only %s identity changes', async (identity) => {
      citations = citations.map((item) => ({ ...item, url: firstUrl }))
      const view = await render(<SourceDetailScreen readLocalSource={read} />)
      await act(async () => { WebView.mock.calls.at(-1)?.[0].onError() })
      const nextParams = { ...params }
      if (identity === 'citation') nextParams.citationId = 'web-b'
      if (identity === 'message') nextParams.messageId = 'message-b'
      if (identity === 'conversation') nextParams.conversationId = 'conversation-b'
      if (identity === 'url') citations = citations.map((item) => ({ ...item, url: secondUrl }))
      useChatStore.mockImplementation((select: (state: unknown) => unknown) => select({ ensureLoaded: load,
        conversations: [{ id: nextParams.conversationId, messages: [{
          id: nextParams.messageId, timestamp: 1_500, status: 'done', content, citations,
        }] }],
      }))
      useLocalSearchParams.mockReturnValue(nextParams)
      await view.rerender(<SourceDetailScreen readLocalSource={read} />)
      expectLoading(view, identity === 'url' ? secondUrl : firstUrl)
    })

    it('keeps Refresh attempt-scoped and ignores the previous attempt callbacks', async () => {
      const view = await render(<SourceDetailScreen readLocalSource={read} />)
      const obsolete = WebView.mock.calls.at(-1)?.[0]
      await act(async () => { obsolete.onError() })
      await fireEvent.press(view.getByRole('button', { name: 'common.refresh' }))
      await act(async () => { obsolete.onLoadEnd(); obsolete.onHttpError() })
      expectLoading(view, firstUrl)
    })

    it('does not restart an unchanged preview for answer, title, excerpt or metadata updates', async () => {
      const view = await render(<SourceDetailScreen readLocalSource={read} />)
      await act(async () => { WebView.mock.calls.at(-1)?.[0].onLoadEnd() })
      content = 'Updated answer'
      const providerSupport = createProviderCitationSupportBinder(content)([{ text: content, partIndex: 0, startByte: 0, endByte: 14 }])
      citations = citations.map((item) => ({ ...item, title: 'Updated source title', excerpt: 'New captured excerpt', providerSupport }))
      await view.rerender(<SourceDetailScreen readLocalSource={read} />)
      expect(view.getByText('New captured excerpt')).toBeTruthy()
      expect(view.queryByText('source.loadingPreview')).toBeNull()
      expect(ThemeDetailFrame.mock.calls.at(-1)?.[0].backgroundState).toBe('idle')
    })

    it('isolates legacy URL-only previews when their target changes', async () => {
      useLocalSearchParams.mockReturnValue({ url: firstUrl })
      const view = await render(<SourceDetailScreen readLocalSource={read} />)
      await act(async () => { WebView.mock.calls.at(-1)?.[0].onError() })
      useLocalSearchParams.mockReturnValue({ url: secondUrl })
      await view.rerender(<SourceDetailScreen readLocalSource={read} />)
      expectLoading(view, secondUrl)
    })
  })

  it('does not leave unsupported Web previews loading or open the source without an explicit action', async () => {
    jest.replaceProperty(Platform, 'OS', 'web')
    citations = [{ ...citation, type: 'web', url: 'https://example.test/article' }]
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const canOpen = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true)
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.previewUnsupportedWebMessage')).toBeTruthy()
    expect(view.getByText('Captured excerpt')).toBeTruthy()
    expect(view.queryByText('source.previewUnavailableMessage')).toBeNull()
    expect(view.queryByText('source.loadingPreview')).toBeNull()
    expect(view.queryByRole('button', { name: 'common.refresh' })).toBeNull()
    expect(ThemeDetailFrame.mock.calls.every(([props]: [{ backgroundState: string }]) => props.backgroundState === 'idle')).toBe(true)
    expect(WebView).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(canOpen).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'source.openInBrowser' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://example.test/article'))
    await fireEvent.press(view.getByRole('button', { name: 'source.openOriginal' }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    expect(toast).not.toHaveBeenCalled()
  })

  it.each([
    'javascript:alert(1)', 'file:///private/source.txt',
    'https://user:password@example.test/article', 'https://example.test/article?access_token=synthetic',
  ])('does not offer a Web fallback for an unsafe URL: %s', async (url) => {
    jest.replaceProperty(Platform, 'OS', 'web')
    citations = [{ ...citation, type: 'web', url, sourceUri: url }]
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(view.queryByRole('button', { name: 'source.openOriginal' })).toBeNull()
    expect(view.queryByRole('button', { name: 'source.openInBrowser' })).toBeNull()
    expect(view.queryByText('source.loadingPreview')).toBeNull()
    expect(WebView).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it.each(['unsupported', 'capability-rejected', 'open-rejected'])('reports external-open failure without an unhandled rejection: %s', async (failure) => {
    jest.replaceProperty(Platform, 'OS', 'web')
    citations = [{ ...citation, type: 'web', url: 'https://example.test/article' }]
    const canOpen = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(failure !== 'unsupported')
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    if (failure === 'capability-rejected') canOpen.mockRejectedValue(new Error('Synthetic capability failure'))
    if (failure === 'open-rejected') open.mockRejectedValue(new Error('Synthetic launch failure'))
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    await fireEvent.press(view.getByRole('button', { name: 'source.openInBrowser' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: 'source.cannotOpen', message: 'source.cannotOpenMessage', tone: 'danger',
    }))
    expect(open).toHaveBeenCalledTimes(failure === 'open-rejected' ? 1 : 0)
    expect(view.getByText('source.previewUnsupportedWebMessage')).toBeTruthy()
  })

  it.each(['success', 'failed'] as const)('shares a pending original handoff across header and snapshot until it settles: %s', async outcome => {
    jest.replaceProperty(Platform, 'OS', 'web')
    citations = [{ ...citation, type: 'web', url: 'https://example.test/current' }]
    const capability = deferred<boolean>()
    const handoff = deferred<void>()
    const canOpen = jest.spyOn(Linking, 'canOpenURL').mockReturnValueOnce(capability.promise).mockResolvedValue(true)
    const open = jest.spyOn(Linking, 'openURL').mockReturnValueOnce(handoff.promise.then(() => {
      if (outcome === 'failed') throw Error('Synthetic failure')
    })).mockResolvedValue(undefined)
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    const header = () => view.getByRole('button', { name: 'source.openOriginal' })
    const inline = () => view.getByRole('button', { name: 'source.openInBrowser' })
    await act(() => { mockOriginalPress.header!(); mockOriginalPress.inline!() })
    expect(canOpen).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
    expect(header()).toBeDisabled()
    expect(inline()).toBeDisabled()
    await act(async () => capability.resolve(true))
    await fireEvent.press(inline())
    expect(header()).toBeDisabled()
    expect(open).toHaveBeenCalledTimes(1)
    await act(async () => handoff.resolve())
    expect(toast).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0)
    expect(header()).toBeEnabled()
    expect(inline()).toBeEnabled()
    await fireEvent.press(inline())
    expect(open).toHaveBeenCalledTimes(2)
  })

  it.each(['source changed', 'same source revisited', 'route blurred', 'unmounted'] as const)('does not launch an original after the capability check outlives its source: %s', async (departure) => {
    jest.replaceProperty(Platform, 'OS', 'web')
    const first = { ...citation, type: 'web', url: 'https://example.test/first' } as const
    const second = { ...first, id: 'second', url: 'https://example.test/second' }
    citations = [first, second]
    const address = { conversationId: 'conversation-a', messageId: 'message-a' }
    useLocalSearchParams.mockReturnValue({ ...address, citationId: first.id })
    const capability = deferred<boolean>()
    const canOpen = jest.spyOn(Linking, 'canOpenURL').mockReturnValueOnce(capability.promise).mockResolvedValue(true)
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const screen = <SourceDetailScreen readLocalSource={async () => undefined} />
    const view = await render(screen)
    await fireEvent.press(view.getByRole('button', { name: 'source.openOriginal' }))
    expect(canOpen).toHaveBeenCalledWith(first.url)
    expect(open).not.toHaveBeenCalled()

    if (departure === 'unmounted') await view.unmount()
    else if (departure === 'route blurred') {
      mockSourceFocused = false
      await view.rerender(<SourceDetailScreen readLocalSource={async () => undefined} />)
    } else {
      useLocalSearchParams.mockReturnValue({ ...address, citationId: second.id })
      await view.rerender(<SourceDetailScreen readLocalSource={async () => undefined} />)
      if (departure === 'same source revisited') {
        useLocalSearchParams.mockReturnValue({ ...address, citationId: first.id })
        await view.rerender(<SourceDetailScreen readLocalSource={async () => undefined} />)
      }
    }
    await act(async () => capability.resolve(true))
    expect(open).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()

    if (departure === 'source changed') {
      await fireEvent.press(view.getByRole('button', { name: 'source.openInBrowser' }))
      expect(open).toHaveBeenCalledTimes(1)
      expect(open).toHaveBeenCalledWith(second.url)
    }
  })

  it('does not show an old launch failure or unlock a new handoff after switching sources', async () => {
    jest.replaceProperty(Platform, 'OS', 'web')
    const firstUrl = 'https://example.test/first'
    const secondUrl = 'https://example.test/second'
    useLocalSearchParams.mockReturnValue({ url: firstUrl })
    const result = deferred<void>()
    const next = deferred<void>()
    const readLocalSource = async () => undefined
    jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true)
    const open = jest.spyOn(Linking, 'openURL').mockReturnValueOnce(result.promise.then(() => { throw new Error('Synthetic launch failure') }))
      .mockReturnValueOnce(next.promise)
    const view = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)
    await fireEvent.press(view.getByRole('button', { name: 'source.openInBrowser' }))
    expect(open).toHaveBeenCalledWith(firstUrl)

    useLocalSearchParams.mockReturnValue({ url: secondUrl })
    await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)
    await fireEvent.press(view.getByRole('button', { name: 'source.openOriginal' }))
    expect(open).toHaveBeenLastCalledWith(secondUrl)
    await act(async () => result.resolve())
    expect(toast).not.toHaveBeenCalled()
    expect(view.getByRole('button', { name: 'source.openInBrowser' })).toBeDisabled()
    await act(async () => next.resolve())
    expect(view.getByRole('button', { name: 'source.openOriginal' })).toBeEnabled()
  })

  it('keeps the Web fallback scoped to the selected source and preserves the local reader', async () => {
    jest.replaceProperty(Platform, 'OS', 'web')
    citations = [
      { ...citation, type: 'web', url: 'https://example.test/first' },
      { ...citation, id: 'web-b', type: 'web', title: 'Second source', url: 'https://example.test/second' },
      { ...citation, id: 'local-c', title: 'Local source', url: 'https://example.test/origin' },
    ]
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(documentSource())
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    await openSourcePicker(view)
    await fireEvent.press(view.getByRole('button', { name: '2. Second source' }))
    expect(router.setParams).toHaveBeenCalledWith({ citationId: 'web-b', url: undefined })
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web-b' })
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    await fireEvent.press(view.getByRole('button', { name: 'source.openInBrowser' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://example.test/second'))
    expect(open).toHaveBeenCalledTimes(1)
    expect(read).not.toHaveBeenCalled()
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'local-c' })
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText(documentSource().chunks[1].content)).toBeTruthy()
    expect(view.queryByText('source.previewUnsupportedWebMessage')).toBeNull()
    expect(view.queryByRole('button', { name: 'source.openInBrowser' })).toBeNull()
    expect(WebView).not.toHaveBeenCalled()
  })

  it('selects another citation by its explicit identity and clears an old URL override', async () => {
    citations = [citation, { ...citation, id: 'citation-b', title: 'Another source', documentId: 'document-b', excerpt: 'Another captured excerpt' }]
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(undefined)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    await openSourcePicker(view)
    await fireEvent.press(view.getByRole('button', { name: '2. Another source' }))
    expect(router.setParams).toHaveBeenCalledWith({ citationId: 'citation-b', url: undefined })
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'citation-b' })
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(read.mock.calls.at(-1)?.[0]).toEqual({ type: 'knowledge', documentId: 'document-b' })
    expect(view.getByText('Another captured excerpt')).toBeTruthy()
    expect(view.queryByText('Captured excerpt')).toBeNull()
  })

  it('scrolls local source commands with the reading list and browses metadata without extra reads', async () => {
    citations = [citation, { ...citation, id: 'another', documentId: 'document-b', title: 'Another document' }]
    const source = documentSource()
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>().mockResolvedValue(source)
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    const reader = within(view.getByTestId('canonical-source-reader'))
    expect(reader.getByRole('button', { name: 'source.refreshSavedSource' })).toBeTruthy()
    expect(view.getByTestId('source-reader-commands')).toBeTruthy()
    await openSourcePicker(view)
    expect(read).toHaveBeenCalledTimes(1)
    expect(router.setParams).not.toHaveBeenCalled()
    await fireEvent.press(view.getByTestId('source-captured-details'))
    expect(view.getByText('doc document')).toBeTruthy()
    expect(read).toHaveBeenCalledTimes(1)
    expect(view.getByText(source.chunks[1].content)).toBeTruthy()
  })

  it.each(['ios', 'web'] as const)('shows plain selectable provider passages on %s, not numbered bindings or source-read authority', async (platform) => {
    jest.replaceProperty(Platform, 'OS', platform)
    const text = '日本語 😀'
    responseText = content
    const providerSupport = createProviderCitationSupportBinder(responseText)([{ text, partIndex: 2, startByte: 8, endByte: 22 }])!
    content = 'A different legacy content field'
    citations = [{ id: 'web', type: 'web', title: 'Web source', url: 'https://example.test/article', providerSupport }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web' })
    const read = jest.fn<ReturnType<Read>, Parameters<Read>>()
    const view = await render(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.providerPassagesNotice')).toBeTruthy()
    expect(view.queryByText('source.providerPassagesHistorical')).toBeNull()
    expect(view.queryByText(text)).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'source.showProviderPassages' }))
    expect(view.getByText(text).props.selectable).toBe(true)
    expect(view.getByText('source.providerPassagesRangeNotice')).toBeTruthy()
    expect(read).not.toHaveBeenCalled()
    responseText += ' '
    await view.rerender(<SourceDetailScreen readLocalSource={read} />)
    expect(view.getByText('source.providerPassagesHistorical')).toBeTruthy()
    expect(view.getByText(text)).toBeTruthy()
  })

  it.each([undefined, { schema: 'unknown' }])('does not infer associations from source order, excerpts or malformed metadata: %j', async (providerSupport) => {
    citations = [{ id: 'web', type: 'web', title: 'Source [1]', excerpt: content, providerSupport } as MessageCitation]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web' })
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(view.getByText('source.providerPassagesUnknown')).toBeTruthy()
    expect(view.queryByRole('button', { name: 'source.showProviderPassages' })).toBeNull()
    expect(view.queryByText('source.providerPassagesNotice')).toBeNull()
  })

  it('shows only literal provider passages that are still visible in the chat answer', async () => {
    const hidden = 'Synthetic private draft'
    const publicText = 'The visible answer'
    const span = (text: string, partIndex: number) => ({ text, partIndex, startByte: 0, endByte: text.length })
    responseText = `<think>${hidden}</think>${publicText}`
    const providerSupport = createProviderCitationSupportBinder(responseText)([span(hidden, 0), span(publicText, 1)])!
    citations = [{ id: 'web', type: 'web', title: 'Web source', providerSupport }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web' })
    const readLocalSource = async () => undefined
    const view = await render(<SourceDetailScreen readLocalSource={readLocalSource} />)

    await fireEvent.press(view.getByRole('button', { name: 'source.showProviderPassages' }))
    expect(view.getByText(publicText).props.selectable).toBe(true)
    expect(view.queryByText(hidden)).toBeNull()
    expect(view.queryByText('source.providerPassagesHistorical')).toBeNull()

    responseText = `${publicText} with a later edit`
    await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)
    expect(view.getByText('source.providerPassagesHistorical')).toBeTruthy()
    expect(view.getByText(publicText)).toBeTruthy()
    expect(view.queryByText(hidden)).toBeNull()

    responseText = 'A replacement answer without either passage'
    await view.rerender(<SourceDetailScreen readLocalSource={readLocalSource} />)
    expect(view.queryByRole('button', { name: 'source.showProviderPassages' })).toBeNull()
    expect(view.queryByRole('button', { name: 'source.hideProviderPassages' })).toBeNull()
    expect(view.queryByText(publicText)).toBeNull()
    expect(view.queryByText(hidden)).toBeNull()
  })

  it('does not display support from an ambiguous ID or carry the old panel to another source', async () => {
    const providerSupport = createProviderCitationSupportBinder(content)([{ text: '日本語 😀', partIndex: 0, startByte: 0, endByte: 14 }])!
    const web: MessageCitation = { id: 'web', type: 'web', title: 'Web source', providerSupport }
    citations = [web, { ...web, title: 'Different source' }]
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web' })
    const view = await render(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(view.queryByText('source.providerPassagesNotice')).toBeNull()
    citations = [web, { ...web, id: 'web-b', providerSupport: undefined }]
    await view.rerender(<SourceDetailScreen readLocalSource={async () => undefined} />)
    await fireEvent.press(view.getByRole('button', { name: 'source.showProviderPassages' }))
    expect(view.getByText('日本語 😀')).toBeTruthy()
    useLocalSearchParams.mockReturnValue({ conversationId: 'conversation-a', messageId: 'message-a', citationId: 'web-b' })
    await view.rerender(<SourceDetailScreen readLocalSource={async () => undefined} />)
    expect(view.queryByText('日本語 😀')).toBeNull()
    expect(view.getByText('source.providerPassagesUnknown')).toBeTruthy()
  })
})
