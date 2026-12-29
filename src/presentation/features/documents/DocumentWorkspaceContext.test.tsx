import { useImperativeHandle, useReducer, type Ref } from 'react'
import { Platform, type PressableProps, type View, type ViewProps } from 'react-native'
import { fireEvent, render } from '@testing-library/react-native'
import type { DocumentDraft, DocumentRevisionPort } from '@/modules/documents'
import { DocumentWorkspaceContext } from './DocumentWorkspaceContext'
import { documentEditorViewReducer, INITIAL_DOCUMENT_EDITOR_VIEW } from './documentEditorViewState'

const mockOwnerDocument = { body: {}, activeElement: {} }
const mockControls = new Map<string, { focus: jest.Mock; ownerDocument: typeof mockOwnerDocument }>()

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('./DocumentSourceContext', () => ({ DocumentSourceContext: () => null }))
jest.mock('./DocumentRevisionPanel', () => ({ DocumentRevisionPanel: () => null }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable } = require('react-native')
  const { useImperativeHandle } = require('react') as typeof import('react')
  return {
    IsleButton: () => null,
    IslePressable: ({ ref, testID, ...props }: PressableProps & { ref?: Ref<View> }) => {
      let host = mockControls.get(testID!)
      if (!host) {
        host = { ownerDocument: mockOwnerDocument, focus: jest.fn(() => { mockOwnerDocument.activeElement = host! }) }
        mockControls.set(testID!, host)
      }
      useImperativeHandle(ref, () => host as unknown as View)
      return <Pressable testID={testID} {...props} />
    },
  }
})

const draft: DocumentDraft = {
  title: 'Report', body: 'Retained writing',
  origin: { conversationId: 'chat', conversationTitle: 'Source chat', messageId: 'answer', messageStatus: 'done', messageTimestamp: 1, originalText: 'Original answer', citations: [] },
  reviewContext: { acceptedAt: 2, title: 'Report', body: 'Retained writing', sources: [] },
}
const revision = { listTargets: jest.fn(), readSource: jest.fn(), propose: jest.fn() } as DocumentRevisionPort
const onAccept = jest.fn(), onDelete = jest.fn(), onRemoveReview = jest.fn()

function Workspace({ initialView = INITIAL_DOCUMENT_EDITOR_VIEW } = {}) {
  const [view, dispatch] = useReducer(documentEditorViewReducer, initialView)
  return <DocumentWorkspaceContext draft={draft} saved={null} busy={false} view={view} dispatch={dispatch}
    revision={revision} routeKey="saved" wide canRequestRevision={() => true} onAccept={onAccept} onDelete={onDelete} onRemoveReview={onRemoveReview} />
}

beforeEach(() => {
  jest.clearAllMocks()
  mockControls.clear()
  mockOwnerDocument.activeElement = mockOwnerDocument.body
})
afterEach(() => jest.restoreAllMocks())

it.each(['web', 'android'] as const)('reveals details only on explicit Web expansion, without moving focus (%s)', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  const scrollIntoView = jest.fn()
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function ContextHost({ ref, ...props }: ViewProps & { ref?: Ref<View> }) {
    useImperativeHandle(ref, () => ({ scrollIntoView }) as unknown as View)
    return <OriginalView {...props} />
  }
  jest.spyOn(native, 'View', 'get').mockReturnValue(function Host(props: ViewProps) {
    return props.testID === 'document-context-workspace' ? <ContextHost {...props} /> : <OriginalView {...props} />
  } as unknown as typeof OriginalView)
  const view = await render(<Workspace initialView={{ ...INITIAL_DOCUMENT_EDITOR_VIEW, panel: 'details' }} />)
  const toggle = view.getByTestId('document-storage-toggle')
  await fireEvent.press(toggle)
  expect(scrollIntoView).not.toHaveBeenCalled()

  const opener = mockControls.get('document-storage-toggle')!
  mockOwnerDocument.activeElement = opener
  await fireEvent.press(toggle)
  expect(mockOwnerDocument.activeElement).toBe(opener)
  if (platform === 'web') expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
  await view.rerender(<Workspace />)
  await fireEvent.press(view.getByTestId('document-context-close'))
  expect(scrollIntoView).toHaveBeenCalledTimes(platform === 'web' ? 1 : 0)
})

it.each([
  { name: 'origin', trigger: 'document-origin-toggle', platform: 'web', focused: true },
  { name: 'retained review', trigger: 'document-review-toggle', platform: 'web', focused: true },
  { name: 'revision', trigger: 'document-revision-toggle', platform: 'web', focused: true },
  { name: 'details', trigger: 'document-storage-toggle', platform: 'web', focused: true },
  { name: 'another focused control', trigger: 'document-origin-toggle', platform: 'web', focused: false },
  { name: 'native close', trigger: 'document-origin-toggle', platform: 'android', focused: true },
] as const)('returns panel close focus appropriately for $name', async ({ trigger, platform, focused }) => {
  jest.replaceProperty(Platform, 'OS', platform)
  const view = await render(<Workspace />)
  await fireEvent.press(view.getByTestId(trigger))
  expect(view.getByTestId(trigger).props.accessibilityState.expanded).toBe(true)
  const close = mockControls.get('document-context-close')!, opener = mockControls.get(trigger)!, other = {}
  mockOwnerDocument.activeElement = focused ? close : other
  await fireEvent(view.getByTestId('document-context-close'), 'press', { currentTarget: close })
  const transfer = platform === 'web' && focused
  expect(opener.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
  expect(mockOwnerDocument.activeElement).toBe(transfer ? opener : focused ? close : other)
  expect(view.getByTestId(trigger).props.accessibilityState.expanded).toBe(false)
  expect(view.getByTestId('document-context-panel', { includeHiddenElements: true })).toHaveStyle({ display: 'none' })
})
