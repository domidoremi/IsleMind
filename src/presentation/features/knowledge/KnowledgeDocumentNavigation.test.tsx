import type { ReactNode, Ref } from 'react'
import { Platform, type View } from 'react-native'
import { Slot, Stack } from 'expo-router'
import { act, fireEvent, renderRouter } from 'expo-router/testing-library'
import type { KnowledgeLocalSource, KnowledgeLocalSourceReader } from '@/modules/knowledge'
import KnowledgeSettingsScreen from '../../../../app/settings/knowledge'
import KnowledgeDocumentRoute from '../../../../app/settings/knowledge/[documentId]'

type Read = KnowledgeLocalSourceReader['readLocalSource']
const mockRead = jest.fn<ReturnType<Read>, Parameters<Read>>()
const mockRecords = [
  { id: 'legacy-knowledge%2F', title: 'Percent note', body: 'Text from the percent note' },
  { id: 'legacy-knowledge/', title: 'Slash note', body: 'Text from the slash note' },
  { id: '..', title: 'Dot note', body: 'Text from the dot note' },
]
let mockFocusHost: { title: View; onRefreshUnmount: () => void } | undefined

jest.mock('@/bootstrap/knowledgeRepository', () => ({ knowledgeRepository: { readLocalSource: mockRead } }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: (state: { providers: [] }) => unknown) => select({ providers: [] }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('@/components/settings/SettingsPageShell', () => ({ SettingsPageShell: ({ children }: { children: ReactNode }) => children }))
jest.mock('@/components/settings/ContextPanel', () => {
  const { Pressable, Text, View } = require('react-native')
  return { ContextPanel: ({ onOpenKnowledge }: { onOpenKnowledge: (id: string) => void }) => (
    <View>{mockRecords.map(record => <Pressable key={record.id} accessibilityRole="button" onPress={() => onOpenKnowledge(record.id)}>
      <Text>{record.title}</Text>
    </Pressable>)}</View>
  ) }
})
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => {
  const { Pressable, Text, View } = require('react-native')
  const { useImperativeHandle } = require('react') as typeof import('react')
  return { ThemeDetailFrame: ({ children, onBack, titleRef, actions }: { children: ReactNode; onBack: () => void; titleRef?: Ref<View>; actions?: ReactNode }) => {
    useImperativeHandle(mockFocusHost ? titleRef : undefined, () => mockFocusHost!.title)
    return <View><Pressable accessibilityRole="button" onPress={onBack}><Text>Back</Text></Pressable>{actions}{children}</View>
  } }
})
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput } = require('react-native')
  const { useLayoutEffect } = require('react') as typeof import('react')
  return { IsleChip: Text, IslePressable: Pressable, IsleSearchField: TextInput,
    IsleIconButton: ({ label, onPress }: { label: string; onPress: () => void }) => <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} />,
    IsleButton: ({ label, onPress, disabled }: { label: string; onPress: () => void; disabled: boolean }) => {
    useLayoutEffect(() => mockFocusHost?.onRefreshUnmount, [])
    return <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={disabled} />
  } }
})

beforeEach(() => {
  mockRead.mockReset().mockImplementation(async (reference): Promise<KnowledgeLocalSource | undefined> => {
    if (reference.type !== 'knowledge') throw Error('Expected a local knowledge lookup')
    const record = mockRecords.find(({ id }) => id === reference.documentId)
    if (!record) return undefined
    const { id, title, body } = record
    return { type: 'knowledge', document: { schema: 'islemind.knowledge-document-record.v1', id, title,
      status: 'ready', mimeType: 'text/plain', size: body.length, chunkCount: 1, createdAt: 1, updatedAt: 2 },
      chunks: [{ schema: 'islemind.knowledge-chunk-record.v1', id: `chunk-${id}`, documentId: id, title, ordinal: 0, createdAt: 1, content: body }] }
  })
})

it.each(mockRecords)('opens and reads the selected knowledge document $title', async ({ id, title, body }) => {
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'settings/knowledge': KnowledgeSettingsScreen,
    'settings/knowledge/[documentId]': KnowledgeDocumentRoute,
  }, { initialUrl: '/settings/knowledge' })

  await fireEvent.press(await view.findByRole('button', { name: title }))
  expect(await view.findByText(body)).toBeVisible()
  expect(mockRead.mock.calls.map(([reference]) => reference)).toEqual([{ type: 'knowledge', documentId: id }])
  for (const other of mockRecords) if (other.id !== id) expect(view.queryByText(other.body)).toBeNull()

  await fireEvent.press(view.getByRole('button', { name: 'Back' }))
  expect(await view.findByRole('button', { name: title })).toBeVisible()
})

it('leaves local filtering before navigating back from a direct link', async () => {
  const { id, body, title } = mockRecords[0]!
  const view = await renderRouter({
    _layout: () => <Slot />,
    'settings/knowledge': KnowledgeSettingsScreen,
    'settings/knowledge/[documentId]': KnowledgeDocumentRoute,
  }, { initialUrl: '/settings/knowledge/' + encodeURIComponent(encodeURIComponent(id)) })
  await fireEvent.press(await view.findByRole('button', { name: 'common.search' }))
  const field = view.getByTestId('knowledge-section-search')
  await fireEvent.changeText(field, 'percent')
  await fireEvent.changeText(field, 'not present')
  expect(await view.findByText('capabilityExperience.noResults')).toBeVisible()
  const back = () => view.getByRole('button', { name: 'Back' })
  await fireEvent.press(back())
  expect(view.getByText(body)).toBeVisible()
  expect(view.queryByTestId('knowledge-section-search')).toBeNull()
  expect(mockRead).toHaveBeenCalledTimes(1)
  await fireEvent.press(back())
  expect(await view.findByRole('button', { name: title })).toBeVisible()
})

it.each(['refresh', 'another control', 'no event target'] as const)('recovers a direct document link with Web focus on %s', async focus => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const { id, title, body: documentBody } = mockRecords[0]!
  const available = mockRead.getMockImplementation()!
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  mockRead.mockResolvedValueOnce(undefined).mockImplementationOnce(async (...args) => { await pending; return available(...args) })
  const body = {}, otherControl = {}
  const ownerDocument = { activeElement: body, body }
  const refresh = { ownerDocument }
  const titleElement = { focus: jest.fn(() => { ownerDocument.activeElement = titleElement }) }
  mockFocusHost = { title: titleElement as unknown as View, onRefreshUnmount: () => {
    if (ownerDocument.activeElement === refresh) ownerDocument.activeElement = body
  } }
  try {
    const view = await renderRouter({
      _layout: () => <Slot />,
      'settings/knowledge': KnowledgeSettingsScreen,
      'settings/knowledge/[documentId]': KnowledgeDocumentRoute,
    }, { initialUrl: `/settings/knowledge/${encodeURIComponent(encodeURIComponent(id))}` })

    expect(await view.findByText('contextExperience.documentMissing')).toBeVisible()
    expect(view.queryByText(documentBody)).toBeNull()
    ownerDocument.activeElement = focus === 'refresh' ? refresh : otherControl
    await fireEvent(view.getByRole('button', { name: 'source.refreshSavedSource' }), 'press', focus === 'no event target' ? {} : { currentTarget: refresh })
    expect(ownerDocument.activeElement).toBe(focus === 'refresh' ? titleElement : otherControl)
    expect(titleElement.focus).toHaveBeenCalledTimes(focus === 'refresh' ? 1 : 0)
    if (focus === 'refresh') expect(titleElement.focus).toHaveBeenCalledWith({ preventScroll: true })
    await act(() => release())
    expect(await view.findByText(documentBody)).toBeVisible()
    expect(ownerDocument.activeElement).toBe(focus === 'refresh' ? titleElement : otherControl)
    expect(view.queryByText(mockRecords[1]!.body)).toBeNull()
    expect(mockRead.mock.calls.map(([reference]) => reference)).toEqual([
      { type: 'knowledge', documentId: id }, { type: 'knowledge', documentId: id },
    ])
    await fireEvent.press(view.getByRole('button', { name: 'Back' }))
    expect(await view.findByRole('button', { name: title })).toBeVisible()
  } finally {
    release()
    mockFocusHost = undefined
    platform.restore()
  }
})
