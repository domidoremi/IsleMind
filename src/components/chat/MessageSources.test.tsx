import { Platform, StyleSheet } from 'react-native'
import { fireEvent, render, within } from '@testing-library/react-native'
import { createInstance, type TFunction } from 'i18next'
import en from '@/i18n/resources/en.json'
import ja from '@/i18n/resources/ja.json'
import zhCN from '@/i18n/resources/zh-CN.json'
import type { MessageCitation } from '@/types/contextContracts'
import { MessageSources } from './MessageSources'

type FocusDocument = { body: object; activeElement: object }
type FocusNode = { ownerDocument: FocusDocument; isConnected: boolean; focus: jest.Mock }
type MockPressableProps = Parameters<typeof import('@/components/ui/PressableScale').PressableScale>[0]
type MockView = import('react-native').View
const mockPush = jest.fn()
let mockCreateFocusNode: ((label: string) => FocusNode) | undefined
let mockT: TFunction
const i18n = createInstance()
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (...args: Parameters<TFunction>) => mockT(...args) }) }))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: jest.requireActual('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }),
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/PressableScale', () => {
  const actual = jest.requireActual<typeof import('@/components/ui/PressableScale')>('@/components/ui/PressableScale')
  const React = require('react') as typeof import('react')
  const { Pressable } = require('react-native') as typeof import('react-native')
  function FocusPressable({ ref, haptic, interactionProfile, ...props }: MockPressableProps) {
    const label = props.accessibilityLabel ?? (React.isValidElement<{ children: string }>(props.children) ? props.children.props.children : '')
    const [host] = React.useState(() => mockCreateFocusNode!(label))
    React.useImperativeHandle(ref, () => host as unknown as MockView, [host])
    React.useLayoutEffect(() => {
      host.isConnected = true
      return () => {
        host.isConnected = false
        if (host.ownerDocument.activeElement === host) host.ownerDocument.activeElement = host.ownerDocument.body
      }
    }, [host])
    return <Pressable {...props} />
  }
  return { ...actual, PressableScale: (props: MockPressableProps) => mockCreateFocusNode ? <FocusPressable {...props} /> : <actual.PressableScale {...props} /> }
})

const citations: MessageCitation[] = Array.from({ length: 7 }, (_, index) => ({
  id: `source-${index}`, type: 'knowledge', title: `Source ${index + 1}`, documentId: `document-${index}`,
  excerpt: 'Captured text is not automatically displayed or read.', url: 'https://example.test/ignored',
}))
const props = { conversationId: 'conversation-a', messageId: 'answer-a', citations }
const sourceLabel = (title: string) => mockT('messageBubble.openCapturedSource', { title, type: mockT('source.knowledge') })

beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en }, ja: { translation: ja }, 'zh-CN': { translation: zhCN } } })
})
beforeEach(() => { mockPush.mockClear(); mockT = i18n.getFixedT('en') })
afterEach(() => { jest.restoreAllMocks(); mockCreateFocusNode = undefined })

it('offers direct non-first source selection without opening a default or passing a URL override', async () => {
  const before = JSON.stringify(citations)
  const view = await render(<MessageSources {...props} />)
  expect(mockPush).not.toHaveBeenCalled()
  expect(view.getByText(en.messageBubble.capturedSourcesNotice)).toBeTruthy()
  expect(view.queryByText(citations[0].excerpt!)).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: sourceLabel('Source 2') }))
  expect(mockPush).toHaveBeenCalledTimes(1)
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/source', params: {
    conversationId: 'conversation-a', messageId: 'answer-a', citationId: 'source-1',
  } })
  expect(JSON.stringify(citations)).toBe(before)
})

it.each(['en', 'ja', 'zh-CN'])('distinguishes same-title sections across pages without exposing source text (%s)', async locale => {
  mockT = i18n.getFixedT(locale)
  const first = { ...citations[0], title: 'Handbook', chunkIndex: 8 }
  const last = { ...first, id: 'section/one', title: ' Handbook ', chunkIndex: 0 }
  const rows = [first, citations[1], citations[2], last]
  const view = await render(<MessageSources {...props} citations={rows} />)
  const firstSection = mockT('source.citation', { index: 9 })
  const lastSection = mockT('source.citation', { index: 1 })
  const kind = mockT('source.knowledge')
  const firstLabel = sourceLabel('Handbook · ' + firstSection)
  const firstChoice = view.getByRole('button', { name: firstLabel })
  expect(within(firstChoice).getByText(kind + ' · ' + firstSection)).toBeVisible()
  expect(view.queryByText(kind + ' · ' + lastSection)).toBeNull()
  await fireEvent.press(view.getByText(mockT('messageBubble.showMoreSources', { count: 1 })))
  expect(view.getByRole('button', { name: firstLabel })).toBeVisible()
  const choice = view.getByRole('button', { name: sourceLabel('Handbook · ' + lastSection) })
  expect(within(choice).getByText(kind + ' · ' + lastSection)).toBeVisible()
  expect(view.queryByText(first.excerpt!)).toBeNull()
  expect(view.queryByText(first.url!)).toBeNull()
  expect(mockPush).not.toHaveBeenCalled()
  await fireEvent.press(choice)
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/source', params: {
    conversationId: 'conversation-a', messageId: 'answer-a', citationId: 'section%2Fone',
  } })
})

it('uses list positions for indistinguishable sections and removes them when a title becomes unique', async () => {
  const rows = [0, 0, -1].map((chunkIndex, index) => ({ ...citations[index], title: 'Notes', chunkIndex }))
  const view = await render(<MessageSources {...props} citations={rows} />)
  for (let index = 1; index <= rows.length; index++) {
    const position = 'Source ' + index + ' of 3'
    const choice = view.getByRole('button', { name: sourceLabel('Notes · ' + position) })
    expect(within(choice).getByText(en.source.knowledge + ' · ' + position)).toBeVisible()
  }
  expect(view.queryByText(/Captured section/)).toBeNull()
  await view.rerender(<MessageSources {...props} citations={[rows[0], citations[1], citations[2]]} />)
  expect(view.getByRole('button', { name: sourceLabel('Notes') })).toBeVisible()
  expect(view.queryByText(/of 3/)).toBeNull()
  expect(mockPush).not.toHaveBeenCalled()
})

it('does not invent sections for memory or make duplicate identities selectable', async () => {
  const memory = { ...citations[0], type: 'memory' as const, title: 'Café', chunkIndex: 1 }
  const rows = [memory, { ...memory, title: 'Cafe\u0301', chunkIndex: 2 }, { ...citations[2], title: 'Café', chunkIndex: 0 }]
  const view = await render(<MessageSources {...props} citations={rows} />)
  for (const position of ['Source 1 of 3', 'Source 2 of 3']) {
    const choice = view.getByRole('button', { name: new RegExp(position) })
    expect(choice).toBeDisabled()
    await fireEvent.press(choice)
  }
  expect(mockPush).not.toHaveBeenCalled()
  expect(view.queryByText(/Captured section/)).toBeNull()
  expect(view.getByRole('button', { name: sourceLabel('Café') })).toBeVisible()
})

it('reveals only three additional sources per action and collapses without navigation', async () => {
  const view = await render(<MessageSources {...props} />)
  expect(view.queryByText('Source 4')).toBeNull()
  await fireEvent.press(view.getByText('Show more sources (3)'))
  expect(view.getByText('Source 6')).toBeTruthy()
  expect(view.queryByText('Source 7')).toBeNull()
  await fireEvent.press(view.getByText('Show more sources (1)'))
  expect(view.getByText('Source 7')).toBeTruthy()
  await fireEvent.press(view.getByText('Show fewer sources'))
  expect(view.queryByText('Source 4')).toBeNull()
  expect(mockPush).not.toHaveBeenCalled()
})

it.each(['source', 'fewer', 'outside'] as const)('keeps Web focus through the final reveal and collapse (%s)', async destination => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, outside = {}
  const ownerDocument: FocusDocument = { body, activeElement: body }
  const controls = new Map<string, FocusNode>()
  const list = destination === 'fewer' ? [...citations.slice(0, 6), { ...citations[6], id: '' }] : citations
  mockCreateFocusNode = label => {
    const node: FocusNode = { ownerDocument, isConnected: false, focus: jest.fn(() => { ownerDocument.activeElement = node }) }
    controls.set(label, node)
    return node
  }
  const view = await render(<MessageSources {...props} citations={list} />)
  const press = (label: string, trigger: FocusNode) => fireEvent(view.getByText(label), 'press', { key: ' ', target: trigger, currentTarget: ownerDocument })
  const more = controls.get('Show more sources (3)')!
  expect(more.isConnected).toBe(true)
  ownerDocument.activeElement = more
  await press('Show more sources (3)', more)
  expect(ownerDocument.activeElement).toBe(more)

  if (destination === 'outside') ownerDocument.activeElement = outside
  await press('Show more sources (1)', more)
  expect(view.queryByText('Show more sources (1)')).toBeNull()
  expect(more.isConnected).toBe(false)
  const fewer = controls.get('Show fewer sources')!
  const destinationControl = destination === 'source' ? controls.get(sourceLabel('Source 7'))! : fewer
  expect(destinationControl.isConnected).toBe(true)
  expect(ownerDocument.activeElement).toBe(destination === 'outside' ? outside : destinationControl)

  ownerDocument.activeElement = fewer
  await press('Show fewer sources', fewer)
  expect(view.queryByText('Source 7')).toBeNull()
  expect(ownerDocument.activeElement).toBe(controls.get('Show more sources (3)'))
  expect(mockPush).not.toHaveBeenCalled()
})

it('keeps every rendered source and pagination action at least 44dp high', async () => {
  const view = await render(<MessageSources {...props} />)
  const expectPhysicalTargets = () => {
    for (const button of view.getAllByRole('button')) {
      expect(StyleSheet.flatten(button.props.style).minHeight).toBeGreaterThanOrEqual(44)
    }
  }
  expectPhysicalTargets()
  await fireEvent.press(view.getByText('Show more sources (3)'))
  expectPhysicalTargets()
  await fireEvent.press(view.getByText('Show fewer sources'))
  expectPhysicalTargets()
})

it('refuses ambiguous and blank identities instead of guessing from a title or position', async () => {
  const ambiguous = [citations[0], { ...citations[1], id: citations[0].id }, { ...citations[2], id: '' }]
  const view = await render(<MessageSources {...props} citations={ambiguous} />)
  for (const citation of ambiguous) {
    const button = view.getByRole('button', { name: sourceLabel(citation.title) })
    expect(button.props.accessibilityState.disabled).toBe(true)
    await fireEvent.press(button)
  }
  expect(view.getAllByText(en.messageBubble.capturedSourceUnavailable)).toHaveLength(3)
  expect(mockPush).not.toHaveBeenCalled()
})

it('uses updated source and conversation identity after a same-count rerender', async () => {
  const view = await render(<MessageSources {...props} citations={[citations[0]]} />)
  const replacement = { ...citations[0], id: 'new-source', title: '[S1](https://example.test) 日本語 <not markup>' }
  await view.rerender(<MessageSources {...props} conversationId="conversation-b" messageId="answer-b" citations={[replacement]} />)
  expect(view.queryByText('Source 1')).toBeNull()
  expect(view.getByText(replacement.title)).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: sourceLabel(replacement.title) }))
  expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/source', params: {
    conversationId: 'conversation-b', messageId: 'answer-b', citationId: 'new-source',
  } })
})

it.each(['en', 'ja', 'zh-CN'])('renders localized provenance and actions without treating list indices as citation labels (%s)', async (locale) => {
  mockT = i18n.getFixedT(locale)
  const view = await render(<MessageSources {...props} citations={[citations[0]]} />)
  expect(view.getByText(mockT('messageBubble.capturedSourcesNotice'))).toBeTruthy()
  expect(view.getByRole('button', { name: sourceLabel('Source 1') })).toBeTruthy()
  expect(view.queryByText('[1]')).toBeNull()
})

it('does not show source controls for an empty captured list', async () => {
  const view = await render(<MessageSources {...props} citations={[]} />)
  expect(view.toJSON()).toBeNull()
  expect(mockPush).not.toHaveBeenCalled()
})
