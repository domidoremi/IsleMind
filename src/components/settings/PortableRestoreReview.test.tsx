import { fireEvent, render, within } from '@testing-library/react-native'
import { useImperativeHandle, type Ref } from 'react'
import { Platform, View, type ViewProps } from 'react-native'
import type { PortableDataRestorePreview } from '@/modules/data-management'
import { PortableRestoreReview } from './PortableRestoreReview'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values = {}) => {
  const words = require('@/i18n/resources/zh-CN.json')
  const message = key.split('.').reduce((value, name) => value[name], words)
  return Object.entries(values).reduce((value, [name, replacement]) => value.replaceAll('{{' + name + '}}', String(replacement)), message)
} }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/isle', () => {
  const React = require('react'), { Pressable, Text } = require('react-native')
  return { IsleButton: ({ label, onPress }: any) => React.createElement(Pressable, { accessibilityRole: 'button', onPress }, React.createElement(Text, null, label)) }
})

const preview: PortableDataRestorePreview = {
  schema: 'islemind.portable-backup.v2', selection: { mode: 'selective', categories: ['documents', 'conversations'] },
  selectedCategories: ['documents', 'conversations'], conflictMode: 'merge',
  counts: { settings: 0, providers: 4, models: 0, conversations: 2, workspaces: 0, knowledge: 0, skills: 0, mcp: 0, usage: 0, documents: 1 },
  actions: [{ category: 'documents', action: 'replace', id: 'existing-document' }, { category: 'conversations', action: 'create', id: 'new-chat' }],
  conflicts: [{ category: 'documents', id: 'existing-document' }],
  missingDependencies: ['conversations→providers (provider metadata is not selected)'],
  safeRollbackRequired: true, secretsIncluded: false, preserveSecureState: true,
}

it('projects only selected categories and the exact planned actions', async () => {
  const screen = await render(<PortableRestoreReview preview={preview} />)
  expect(screen.getByTestId('restore-category-documents')).toBeTruthy()
  expect(screen.getByTestId('restore-category-conversations')).toBeTruthy()
  expect(screen.queryByTestId('restore-category-providers')).toBeNull()
  expect(screen.getByText('替换')).toBeTruthy()
  expect(screen.getByText('新增')).toBeTruthy()
  expect(screen.queryByText('跳过')).toBeNull()
  expect(screen.getByText(/此备份包含对话，但没有连接配置/)).toBeTruthy()
  expect(screen.queryByText(/existing-document/)).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: '查看同标识记录' }))
  expect(screen.getByText(/existing-document/)).toBeTruthy()
})

it('keeps full restore replacement and credential consequences visible', async () => {
  const screen = await render(<PortableRestoreReview preview={{ ...preview, selection: { mode: 'full', categories: preview.selectedCategories }, preserveSecureState: false }} />)
  expect(screen.getByText(/现有记录可能被移除/)).toBeTruthy()
  const words = require('@/i18n/resources/zh-CN.json')
  expect(screen.getByText(words.settings.restorePreviewCredentialsReconnect)).toBeTruthy()
})

it('shows which connection and model settings will stay local before confirmation', async () => {
  const categories = ['providers', 'models', 'settings'] as const
  const screen = await render(<PortableRestoreReview preview={{ ...preview,
    selection: { mode: 'selective', categories }, selectedCategories: [...categories],
    actions: [{ category: 'providers', id: 'kept', action: 'skip' }, { category: 'providers', id: 'new', action: 'create' }],
  }} />)
  expect(screen.getByText('跳过 · 新增')).toBeTruthy()
  expect(screen.getByText('保留现有连接。新增连接默认停用。')).toBeTruthy()
  expect(screen.getByText('保留当前模型目录。恢复手动模型、别名、选择状态及参数。')).toBeTruthy()
  expect(screen.getByText('保留当前代理、自定义搜索及诊断外发地址。')).toBeTruthy()
})

it('explains workspace links in the workspaces row even with zero workspace records', async () => {
  const workspacePreview: PortableDataRestorePreview = { ...preview,
    selection: { mode: 'selective', categories: ['workspaces'] }, selectedCategories: ['workspaces'],
    actions: [], conflicts: [], missingDependencies: [], hasWorkspaceLinkCandidates: true,
  }
  const screen = await render(<PortableRestoreReview preview={workspacePreview} />)
  const row = within(screen.getByTestId('restore-category-workspaces'))
  expect(row.getByText('工作区 · 0 条')).toBeTruthy()
  expect(row.getByText('恢复后，匹配的对话可能会改用其他工作区。')).toBeTruthy()
  await screen.rerender(<PortableRestoreReview preview={{ ...workspacePreview, hasWorkspaceLinkCandidates: undefined }} />)
  expect(screen.queryByText('恢复后，匹配的对话可能会改用其他工作区。')).toBeNull()
})

it('reveals large conflict lists in bounded batches without hiding dependency warnings', async () => {
  const screen = await render(<PortableRestoreReview preview={{ ...preview, conflicts: Array.from({ length: 45 }, (_, index) => ({ category: 'documents', id: `collision-${index}` })) }} />)
  await fireEvent.press(screen.getByRole('button', { name: '查看同标识记录' }))
  expect(screen.getAllByText(/collision-/)).toHaveLength(20)
  expect(screen.getByTestId('restore-dependencies')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: '查看同标识记录' }))
  expect(screen.getAllByText(/collision-/)).toHaveLength(40)
  await fireEvent.press(screen.getByRole('button', { name: '查看同标识记录' }))
  expect(screen.getAllByText(/collision-/)).toHaveLength(45)
})

it('moves Web focus to the first matching record in each new batch', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}
  const ownerDocument = Object.assign(new EventTarget(), { body, activeElement: body })
  const trigger = { ownerDocument }
  const focused: string[] = []
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function FocusHost({ ref, ...props }: ViewProps & { ref?: Ref<View> }) {
    useImperativeHandle(ref, () => ({
      ownerDocument, isConnected: true, focus: () => { focused.push(props.accessibilityLabel!) },
    }) as unknown as View)
    return <OriginalView {...props} />
  }
  const viewMock = jest.spyOn(native, 'View', 'get').mockReturnValue(FocusHost as unknown as typeof View)
  try {
    const screen = await render(<PortableRestoreReview preview={{ ...preview,
      conflicts: Array.from({ length: 45 }, (_, index) => ({ category: 'documents', id: `collision-${index}` })),
    }} />)
    const more = { name: '查看同标识记录' }
    for (const index of [0, 20, 40]) {
      ownerDocument.activeElement = trigger
      await fireEvent(screen.getByRole('button', more), 'press', { target: trigger, currentTarget: ownerDocument })
      expect(focused.at(-1)).toMatch(new RegExp(`collision-${index}$`))
    }
    expect(focused).toHaveLength(3)
    expect(screen.queryByRole('button', more)).toBeNull()
    await screen.unmount()
  } finally {
    viewMock.mockRestore()
    platform.restore()
  }
})
