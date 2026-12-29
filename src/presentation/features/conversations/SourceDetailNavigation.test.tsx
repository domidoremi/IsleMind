import { useEffect } from 'react'
import { Linking, Platform, Text, type PressableProps } from 'react-native'
import { act, render } from '@testing-library/react-native'
import * as Clipboard from 'expo-clipboard'
import { ExpoRoot, router, Stack, useLocalSearchParams } from 'expo-router'
import { fireEvent, getMockContext, renderRouter } from 'expo-router/testing-library'
import Markdown from 'react-native-markdown-display'
import { MessageSources } from '@/components/chat/MessageSources'
import { createConversationComposerDraftPersistence, formatConversationSourceExcerpt } from '@/modules/conversations'
import type { KnowledgeLocalSourceReader } from '@/modules/knowledge'
import type { MessageCitation } from '@/types/contextContracts'
import { redirectSystemPath } from '../../../../app/+native-intent'
import SourceDetailScreen from './SourceDetailScreen'
import { openSourceExcerptLink } from './sourceExcerptNavigation'
import { bindConversationComposerDraftPersistence, registerConversationDraftAppender, releaseConversationComposerDraftPersistence } from './conversationComposerDraftCommand'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { title?: string }) => values?.title ?? key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', isLiquidGlass: false }
} }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, View } = require('react-native')
  const Button = ({ label, onPress, ...props }: { label: string; onPress: () => void } & PressableProps) => {
    if (props.testID === 'source-excerpt-add') mockExcerptAdd.current = onPress
    return <Pressable {...props} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} />
  }
  return { ISLE_MIN_TOUCH_TARGET: 44, IslePressable: Pressable, IslePanel: View, IsleChip: Text,
    IsleButton: Button, IsleIconButton: Button, useIsleDialog: () => ({ toast: jest.fn() }) }
})
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/RenderGuard', () => ({ RenderGuard: ({ children }: { children: React.ReactNode }) => children }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => {
  const { Pressable } = require('react-native')
  return { ThemeDetailFrame: ({ children, actions, backLabel, onBack }: {
    children: React.ReactNode; actions?: React.ReactNode; backLabel: string; onBack: () => void
  }) => <>
    {actions}
    <Pressable accessibilityRole="button" accessibilityLabel={backLabel} onPress={onBack} />
    {children}
  </> }
})
jest.mock('@/store/chatStore', () => ({ useChatStore: (select: (state: unknown) => unknown) => select({
  ensureLoaded: mockLoad, conversations: mockSourceConversations ?? mockConversations,
}) }))
jest.mock('react-native-webview', () => ({ WebView: () => null }))

const mockLoad = jest.fn(async () => undefined)
const mockExcerptAdd: { current?: () => void } = {}
const selected = { id: 'citation%2F', documentId: 'document%2F', chunkId: 'original-section', type: 'knowledge', title: 'Selected source', excerpt: 'Selected excerpt' } satisfies MessageCitation
const other = { ...selected, id: 'citation/', documentId: 'document/', title: 'Other source', excerpt: 'Other excerpt' }
const conversationId = 'conversation%2F'
const messageId = 'message%2F'
const selectedMessage = { id: messageId, role: 'assistant', status: 'done', timestamp: 1_500, citations: [other, selected] }
const otherMessage = { ...selectedMessage, id: 'message/', citations: [other] }
const mockConversations = [
  { id: conversationId, messages: [selectedMessage, otherMessage] },
  { id: 'conversation/', messages: [otherMessage] },
]
let mockSourceConversations: unknown[] | undefined

const savedSectionId = 'chunk%2F'
const wrongSectionId = 'chunk/'
const savedExcerpt = formatConversationSourceExcerpt({ conversationId, messageId, citationId: selected.id,
  title: 'Open saved excerpt', scope: 'saved', documentId: selected.documentId, chunkId: savedSectionId, updatedAt: 1_000,
  availableText: selected.excerpt, selectedText: selected.excerpt,
})
type Read = KnowledgeLocalSourceReader['readLocalSource']
const readLocalSource = jest.fn<ReturnType<Read>, Parameters<Read>>(async reference => {
  if (reference.type !== 'knowledge' || reference.documentId !== selected.documentId) return undefined
  return { type: 'knowledge', document: { schema: 'islemind.knowledge-document-record.v1', id: selected.documentId,
    title: selected.title, mimeType: 'text/plain', size: 128, chunkCount: 3, status: 'ready', createdAt: 1_000, updatedAt: 1_000 },
  chunks: [selected.chunkId, savedSectionId, wrongSectionId].map((id, ordinal) => ({
    schema: 'islemind.knowledge-chunk-record.v1', id, documentId: selected.documentId, title: selected.title,
    ordinal, content: `Fixture text for ${id}`, createdAt: 1_000,
  })) }
})
const routes = {
  _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
  '+native-intent': { redirectSystemPath },
  index: () => <>
    <MessageSources conversationId={conversationId} messageId={messageId} citations={selectedMessage.citations} />
    <Markdown onLinkPress={openSourceExcerptLink}>{savedExcerpt}</Markdown>
  </>,
  source: () => <SourceDetailScreen readLocalSource={readLocalSource} />,
  'chat/[id]': () => {
    const { id, messageId } = useLocalSearchParams<{ id: string; messageId: string }>()
    return <Text testID="opened-citation-conversation">{JSON.stringify([id, messageId])}</Text>
  },
}

beforeEach(() => { jest.clearAllMocks(); jest.mocked(Clipboard.setStringAsync).mockReset(); mockSourceConversations = undefined; mockExcerptAdd.current = undefined })
afterEach(() => { jest.restoreAllMocks() })

it('opens the exact captured citation and can switch back to it from another source', async () => {
  const view = await renderRouter(routes, { initialUrl: '/' })
  await fireEvent.press(view.getByRole('button', { name: selected.title }))
  expect(view.getByText(selected.excerpt)).toBeOnTheScreen()
  expect(view.queryByText(other.excerpt)).toBeNull()
  expect(readLocalSource).toHaveBeenLastCalledWith({ type: 'knowledge', documentId: selected.documentId }, expect.anything())

  await fireEvent.press(view.getByTestId('source-citation-previous'))
  expect(view.getByText(other.excerpt)).toBeOnTheScreen()
  await fireEvent.press(view.getByTestId('source-citation-next'))
  expect(view.getByText(selected.excerpt)).toBeOnTheScreen()
  expect(view.queryByText(other.excerpt)).toBeNull()
  expect(mockLoad).not.toHaveBeenCalled()
})

it('reopens the exact saved section from its Markdown link and clears it when switching sources', async () => {
  const view = await renderRouter(routes, { initialUrl: '/' })
  await fireEvent.press(view.getByText('Open saved excerpt'))
  expect(await view.findByTestId(`source-section-${savedSectionId}`)).toBeOnTheScreen()
  expect(view.queryByTestId(`source-section-${wrongSectionId}`)).toBeNull()
  expect(view.queryByTestId(`source-section-${selected.chunkId}`)).toBeNull()
  expect(readLocalSource).toHaveBeenCalledTimes(1)
  expect(readLocalSource).toHaveBeenCalledWith({ type: 'knowledge', documentId: selected.documentId }, expect.anything())

  await fireEvent.press(view.getByTestId('source-citation-previous'))
  expect(view.getByText(other.excerpt)).toBeOnTheScreen()
  await fireEvent.press(view.getByTestId('source-citation-next'))
  expect(await view.findByTestId(`source-section-${selected.chunkId}`)).toBeOnTheScreen()
  expect(view.queryByTestId(`source-section-${savedSectionId}`)).toBeNull()
})

it('opens the exact saved section on cold start from the same copied excerpt link', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const href = /\((islemind:[^)]+)\)/.exec(savedExcerpt)![1]
  // renderRouter supplies an SSR URL, stripping the custom scheme and host.
  // Supply the raw launch URL at the installed router's native linking port.
  const getInitialUrl = jest.spyOn(require('expo-router/build/link/linking'), 'getInitialURL').mockReturnValue(href)
  const view = await render(<ExpoRoot context={getMockContext(routes)} />)
  expect(getInitialUrl).toHaveBeenCalled()
  expect(await view.findByTestId(`source-section-${savedSectionId}`)).toBeOnTheScreen()
  expect(view.queryByText(other.excerpt)).toBeNull()
  expect(view.queryByTestId(`source-section-${wrongSectionId}`)).toBeNull()
  expect(view.queryByTestId(`source-section-${selected.chunkId}`)).toBeNull()
  expect(readLocalSource).toHaveBeenCalledTimes(1)
  expect(readLocalSource).toHaveBeenCalledWith({ type: 'knowledge', documentId: selected.documentId }, expect.anything())
})

it('replaces an already visible source target when another system excerpt arrives', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const href = /\((islemind:[^)]+)\)/.exec(savedExcerpt)![1]
  const previousUrl = new URL(href)
  previousUrl.searchParams.set('citationId', other.id)
  previousUrl.searchParams.set('documentId', other.documentId)
  const subscribe = jest.spyOn(Linking, 'addEventListener')
  let finishPrevious!: (value: undefined) => void
  readLocalSource.mockReturnValueOnce(new Promise(resolve => { finishPrevious = resolve }))
  jest.spyOn(require('expo-router/build/link/linking'), 'getInitialURL').mockReturnValue('/')
  const view = await render(<ExpoRoot context={getMockContext(routes)} />)
  const listener = subscribe.mock.calls.find(([event]) => event === 'url')?.[1]
  expect(listener).toBeDefined()
  const open = (url: string) => act(async () => { await listener!({ url }) })

  await open(previousUrl.href)
  expect(view.getByText(other.excerpt)).toBeOnTheScreen()
  const previousSignal = readLocalSource.mock.calls[0][1]?.signal
  expect(previousSignal?.aborted).toBe(false)

  await open(href)
  expect(previousSignal?.aborted).toBe(true)
  expect(await view.findByTestId(`source-section-${savedSectionId}`)).toBeOnTheScreen()
  await act(async () => finishPrevious(undefined))
  expect(view.getByTestId(`source-section-${savedSectionId}`)).toBeOnTheScreen()
  expect(view.queryByText(other.excerpt)).toBeNull()
  expect(readLocalSource.mock.calls.map(([reference]) => reference)).toEqual([
    { type: 'knowledge', documentId: other.documentId }, { type: 'knowledge', documentId: selected.documentId },
  ])

  await open(href + '&citationId=other')
  expect(view.getByText('source.noSource')).toBeOnTheScreen()
  expect(view.queryByTestId(`source-section-${savedSectionId}`)).toBeNull()
  expect(readLocalSource).toHaveBeenCalledTimes(2)
})

it('returns to the exact conversation and answer with no source-route back stack', async () => {
  const query = new URLSearchParams({ conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(messageId), citationId: encodeURIComponent(selected.id) })
  const view = await renderRouter(routes, { initialUrl: `/source?${query}` })
  expect(await view.findByText(selected.excerpt)).toBeOnTheScreen()
  expect(router.canGoBack()).toBe(false)
  await fireEvent.press(view.getByRole('button', { name: 'source.backToChat' }))
  expect(await view.findByTestId('opened-citation-conversation')).toHaveTextContent(JSON.stringify([conversationId, messageId]))
})

function deferredCopy() {
  let resolve!: (value: boolean) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<boolean>((success, failure) => { resolve = success; reject = failure })
  return { promise, resolve, reject }
}

it('closes a captured excerpt sheet when another route covers the still-mounted source', async () => {
  const unmounted = jest.fn()
  function SourceRoute() {
    useEffect(() => () => { unmounted() }, [])
    return <SourceDetailScreen readLocalSource={readLocalSource} />
  }
  const query = new URLSearchParams({ conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(messageId),
    citationId: encodeURIComponent(selected.id), excerptScope: 'captured' })
  const view = await renderRouter({ ...routes, source: SourceRoute, covered: () => <Text>Covering source</Text> }, { initialUrl: `/source?${query}` })
  await view.findByText(selected.excerpt)
  await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
  await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
  expect(view.getByTestId('source-excerpt-sheet')).toBeOnTheScreen()

  await act(() => router.push('/covered'))
  expect(view.getByText('Covering source')).toBeOnTheScreen()
  expect(unmounted).not.toHaveBeenCalled()
  expect(view.queryByTestId('source-excerpt-sheet', { includeHiddenElements: true })).toBeNull()
  await act(() => router.back())
  expect(await view.findByText(selected.excerpt)).toBeOnTheScreen()
  expect(view.queryByTestId('source-excerpt-sheet')).toBeNull()
  expect(readLocalSource).not.toHaveBeenCalled()
})

it.each(['while covered', 'after return'] as const)('retires a captured excerpt add callback %s', async timing => {
  const append = jest.fn()
  const unregister = registerConversationDraftAppender(conversationId, append)
  try {
    const query = new URLSearchParams({ conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(messageId),
      citationId: encodeURIComponent(selected.id), excerptScope: 'captured' })
    const view = await renderRouter({ ...routes, covered: () => <Text>Covering source</Text> }, { initialUrl: `/source?${query}` })
    await view.findByText(selected.excerpt)
    await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
    await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
    const previousAdd = mockExcerptAdd.current!
    expect(previousAdd).toBeDefined()
    await act(() => router.push('/covered'))
    if (timing === 'after return') {
      await act(() => router.back())
      await view.findByText(selected.excerpt)
    }
    await act(() => previousAdd())
    expect(append).not.toHaveBeenCalled()
    if (timing === 'while covered') {
      await act(() => router.back())
      await view.findByText(selected.excerpt)
    }
    await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
    await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
    await fireEvent.press(view.getByTestId('source-excerpt-add'))
    expect(append).toHaveBeenCalledTimes(1)
    expect(append.mock.calls[0][0]).toContain('> Selected excerpt')
    expect(readLocalSource).not.toHaveBeenCalled()
  } finally { unregister() }
})

it.each((['success', 'false', 'rejection'] as const).flatMap(outcome =>
  (['while covered', 'after return'] as const).map(timing => ({ outcome, timing })),
))('ignores a retained source copy $outcome result $timing', async ({ outcome, timing }) => {
  const pending = deferredCopy()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true)
  const mounted = jest.fn()
  const unmounted = jest.fn()
  function SourceRoute() {
    useEffect(() => { mounted(); return () => { unmounted() } }, [])
    return <SourceDetailScreen readLocalSource={readLocalSource} />
  }
  const original = JSON.stringify(mockConversations)
  const query = new URLSearchParams({ conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(messageId), citationId: encodeURIComponent(selected.id) })
  const view = await renderRouter({ ...routes, source: SourceRoute, covered: () => <Text>Covering source</Text> }, { initialUrl: `/source?${query}` })
  const body = await view.findByText(selected.excerpt)
  expect(mounted).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(write).toHaveBeenCalledWith(`${selected.title}\n\n${selected.excerpt}`)
  expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
  await act(() => router.push('/covered'))
  expect(view.getByText('Covering source')).toBeOnTheScreen()
  expect(unmounted).not.toHaveBeenCalled()
  const settle = () => act(async () => {
    if (outcome === 'rejection') pending.reject(new Error('Synthetic clipboard failure'))
    else pending.resolve(outcome === 'success')
    await pending.promise.catch(() => undefined)
  })
  if (timing === 'while covered') await settle()
  await act(() => router.back())
  expect(await view.findByText(selected.excerpt)).toBe(body)
  expect(mounted).toHaveBeenCalledTimes(1)
  expect(unmounted).not.toHaveBeenCalled()
  if (timing === 'after return') await settle()
  expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
  expect(view.queryByText('source.clipboardUnavailable')).toBeNull()
  expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(view.getByRole('button', { name: 'common.copied' })).toBeOnTheScreen()
  expect(write).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenLastCalledWith(`${selected.title}\n\n${selected.excerpt}`)
  expect(JSON.stringify(mockConversations)).toBe(original)
  await view.unmount()
  expect(unmounted).toHaveBeenCalledTimes(1)
})

it('allows a new source copy after returning while the previous system operation is pending', async () => {
  const previous = deferredCopy()
  const current = deferredCopy()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
  const original = JSON.stringify(mockConversations)
  const query = new URLSearchParams({ conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(messageId), citationId: encodeURIComponent(selected.id) })
  const view = await renderRouter({ ...routes, covered: () => <Text>Covering source</Text> }, { initialUrl: `/source?${query}` })
  const body = await view.findByText(selected.excerpt)
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  await act(() => router.push('/covered'))
  await act(() => router.back())
  expect(await view.findByText(selected.excerpt)).toBe(body)
  expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(write).toHaveBeenCalledTimes(2)
  await act(async () => { previous.resolve(false); await previous.promise })
  expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
  expect(view.queryByText('source.clipboardUnavailable')).toBeNull()
  await act(async () => { current.resolve(true); await current.promise })
  expect(view.getByRole('button', { name: 'common.copied' })).toBeOnTheScreen()
  expect(write.mock.calls).toEqual([[`${selected.title}\n\n${selected.excerpt}`], [`${selected.title}\n\n${selected.excerpt}`]])
  expect(JSON.stringify(mockConversations)).toBe(original)
  await view.unmount()
})

it('adds a newly linked source passage while the previous source draft write is pending', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const first = { id: 'first-web-source', type: 'web' as const, title: 'First captured source', excerpt: 'First captured passage 日本語 😀' }
  const second = { id: 'second-web-source', type: 'web' as const, title: 'Second captured source', excerpt: 'Second captured passage 日本語 😀' }
  mockSourceConversations = [{ id: conversationId, messages: [{ id: messageId, role: 'assistant', status: 'done', timestamp: 1_500, citations: [first, second] }] }]
  const original = JSON.stringify(mockSourceConversations)
  const firstWrite = deferredCopy()
  const secondWrite = deferredCopy()
  let stored: unknown = null
  let writes = 0
  const persistence = createConversationComposerDraftPersistence({ now: () => 1_700_000_000_000, storage: {
    read: async () => stored,
    write: async value => {
      writes++
      if (writes === 2) await firstWrite.promise
      if (writes === 3) await secondWrite.promise
      stored = value
    },
    remove: async () => { stored = null },
  } })
  await persistence.save(conversationId, 'Original draft')
  bindConversationComposerDraftPersistence(persistence)
  const mounted = jest.fn()
  const unmounted = jest.fn()
  function SourceRoute() {
    useEffect(() => { mounted(); return () => { unmounted() } }, [])
    return <SourceDetailScreen readLocalSource={readLocalSource} />
  }
  const excerpt = (item: typeof first) => formatConversationSourceExcerpt({ conversationId, messageId, citationId: item.id,
    title: item.title, scope: 'captured', availableText: item.excerpt, selectedText: item.excerpt })
  const firstText = excerpt(first)
  const secondText = excerpt(second)
  const href = (text: string) => /\((islemind:[^)]+)\)/.exec(text)![1]
  const subscribe = jest.spyOn(Linking, 'addEventListener')
  jest.spyOn(require('expo-router/build/link/linking'), 'getInitialURL').mockReturnValue('/')
  const view = await render(<ExpoRoot context={getMockContext({ ...routes, source: SourceRoute })} />)
  try {
    const listener = subscribe.mock.calls.find(([event]) => event === 'url')?.[1]
    expect(listener).toBeDefined()
    const open = (url: string) => act(async () => { await listener!({ url }) })
    await open(href(firstText))
    await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
    await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
    await fireEvent.press(view.getByTestId('source-excerpt-add'))
    expect(writes).toBe(2)
    expect(view.getByTestId('source-excerpt-add')).toBeDisabled()
    await open(href(secondText))
    expect(mounted).toHaveBeenCalledTimes(1)
    expect(unmounted).not.toHaveBeenCalled()
    expect(view.getByText(second.excerpt)).toBeOnTheScreen()
    expect(view.queryByTestId('source-excerpt-sheet')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'source.excerpt.choose' }))
    await fireEvent.press(view.getByTestId('source-excerpt-passage-0'))
    expect(view.getByTestId('source-excerpt-selection').props.value).toBe(second.excerpt)
    await fireEvent.press(view.getByTestId('source-excerpt-add'))
    expect(view.getByTestId('source-excerpt-add')).toBeDisabled()
    await act(async () => { firstWrite.resolve(true); await firstWrite.promise })
    expect(writes).toBe(3)
    expect(view.getByTestId('source-excerpt-add')).toBeDisabled()
    expect(view.queryByText('source.excerpt.added')).toBeNull()
    await act(async () => { secondWrite.resolve(true); await secondWrite.promise })
    expect(view.queryByTestId('source-excerpt-sheet')).toBeNull()
    expect(view.getByText('source.excerpt.added')).toBeOnTheScreen()
    expect((await persistence.load(conversationId))?.content).toBe(`Original draft\n\n${firstText}\n\n${secondText}`)
    expect(JSON.stringify(mockSourceConversations)).toBe(original)
    expect(readLocalSource).not.toHaveBeenCalled()
  } finally {
    await act(async () => { firstWrite.resolve(true); secondWrite.resolve(true); await Promise.all([firstWrite.promise, secondWrite.promise]) })
    await view.unmount()
    releaseConversationComposerDraftPersistence(persistence)
  }
})
