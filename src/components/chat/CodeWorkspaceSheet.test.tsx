import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { CodeWorkspaceSheet } from './CodeWorkspaceSheet'

let mockMotion: 'full' | 'reduced' | 'none' = 'none'
let mockAnimationType: string
const mockQueryFiles = jest.fn()
jest.mock('react-native/Libraries/Modal/Modal', () => ({ __esModule: true, default: ({ animationType, children }: { animationType: string; children: React.ReactNode }) => {
  mockAnimationType = animationType
  return children
} }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => mockMotion }))
jest.mock('@/bootstrap/builtInWorkspaceFileRuntime', () => ({ builtInWritableWorkspaceFilePort: { queryFiles: (...args: unknown[]) => mockQueryFiles(...args) } }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text } = require('react-native')
  return { IsleButton: ({ label, ...props }: { label: string }) => <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable> }
})

beforeEach(() => {
  jest.clearAllMocks()
  mockQueryFiles.mockReset().mockResolvedValue({ files: [{ relativePath: 'workspace/qa.txt' }] })
})

it.each(['full', 'reduced', 'none'] as const)('respects %s motion while selecting only a local path', async motion => {
  mockMotion = motion
  const onInsertPath = jest.fn()
  const view = await render(<CodeWorkspaceSheet onClose={jest.fn()} onInsertPath={onInsertPath} />)
  expect(mockAnimationType).toBe(motion === 'full' ? 'fade' : 'none')
  const path = await view.findByRole('button', { name: 'workspace/qa.txt' })
  expect(mockQueryFiles).toHaveBeenCalledWith({ directory: 'workspace', limit: 20, afterPath: undefined }, { signal: expect.any(AbortSignal) })
  await fireEvent.press(path)
  expect(onInsertPath).toHaveBeenCalledWith('workspace/qa.txt')
  expect(mockQueryFiles).toHaveBeenCalledTimes(1)
})

it('keeps a failed listing visible and recovers through explicit refresh', async () => {
  mockQueryFiles.mockRejectedValueOnce(new Error('Local fixture read failure'))
  const view = await render(<CodeWorkspaceSheet onClose={jest.fn()} onInsertPath={jest.fn()} />)
  await waitFor(() => expect(view.getByRole('alert')).toBeTruthy())
  await fireEvent.press(view.getByRole('button', { name: 'common.refresh' }))
  expect(await view.findByRole('button', { name: 'workspace/qa.txt' })).toBeTruthy()
  expect(view.queryByRole('alert')).toBeNull()
  expect(mockQueryFiles).toHaveBeenCalledTimes(2)
})

function listWorkspace() {
  const files = Array.from({ length: 41 }, (_, i) => ({ relativePath: 'workspace/file-' + String(i + 1).padStart(2, '0') + '.ts' }))
  mockQueryFiles.mockImplementation(async ({ afterPath, limit }) => {
    const start = files.findIndex(file => file.relativePath === afterPath) + 1
    return { files: files.slice(start, start + limit), nextAfterPath: start + limit < files.length ? files[start + limit - 1].relativePath : undefined }
  })
}

it('browses 3 → 2 → 1 by the original path cursors and resets navigation only on a successful refresh', async () => {
  listWorkspace()
  const onInsertPath = jest.fn()
  const view = await render(<CodeWorkspaceSheet onClose={jest.fn()} onInsertPath={onInsertPath} />)
  const previous = { name: 'agentTasks.previousPage' }
  const next = { name: 'agentTasks.nextPage' }
  const refresh = { name: 'common.refresh' }
  expect(view.queryByRole('button', previous)).toBeNull()
  await fireEvent.press(view.getByRole('button', next))
  await fireEvent.press(view.getByRole('button', next))
  expect(view.getByRole('button', { name: 'workspace/file-41.ts' })).toBeVisible()
  expect(view.queryByRole('button', next)).toBeNull()
  await fireEvent.press(view.getByRole('button', previous))
  expect(view.getByRole('button', { name: 'workspace/file-21.ts' })).toBeVisible()
  await fireEvent.press(view.getByRole('button', previous))
  expect(view.getByRole('button', { name: 'workspace/file-01.ts' })).toBeVisible()
  expect(view.queryByRole('button', previous)).toBeNull()
  expect(mockQueryFiles.mock.calls.map(([query]) => query.afterPath)).toEqual([
    undefined, 'workspace/file-20.ts', 'workspace/file-40.ts', 'workspace/file-20.ts', undefined,
  ])
  await fireEvent.press(view.getByRole('button', next))
  mockQueryFiles.mockRejectedValueOnce(new Error('Refresh failed'))
  await fireEvent.press(view.getByRole('button', refresh))
  expect(view.getByRole('alert')).toBeVisible()
  expect(view.getByRole('button', previous)).toBeEnabled()
  expect(view.getByRole('button', { name: 'workspace/file-21.ts' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', refresh))
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.queryByRole('button', previous)).toBeNull()
  expect(view.getByRole('button', { name: 'workspace/file-01.ts' })).toBeVisible()
  expect(onInsertPath).not.toHaveBeenCalled()
})

it('keeps paths selectable after a failed next page and retries the same cursor without skipping a page', async () => {
  listWorkspace()
  const onInsertPath = jest.fn()
  const view = await render(<CodeWorkspaceSheet onClose={jest.fn()} onInsertPath={onInsertPath} />)
  const next = { name: 'agentTasks.nextPage' }
  await fireEvent.press(view.getByRole('button', next))
  mockQueryFiles.mockRejectedValueOnce(new Error('Next page failed'))
  await fireEvent.press(view.getByRole('button', next))
  expect(view.getByRole('alert')).toBeVisible()
  await fireEvent.press(view.getByRole('button', { name: 'workspace/file-22.ts' }))
  expect(onInsertPath).toHaveBeenCalledWith('workspace/file-22.ts')
  await fireEvent.press(view.getByRole('button', next))
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.getByRole('button', { name: 'workspace/file-41.ts' })).toBeVisible()
  expect(mockQueryFiles.mock.calls[3][0]).toEqual(mockQueryFiles.mock.calls[2][0])
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.previousPage' }))
  expect(view.getByRole('button', { name: 'workspace/file-21.ts' })).toBeVisible()
  expect(onInsertPath).toHaveBeenCalledTimes(1)
})

it('blocks overlapping navigation and aborts an outstanding listing on close', async () => {
  listWorkspace()
  const onInsertPath = jest.fn()
  const view = await render(<CodeWorkspaceSheet onClose={jest.fn()} onInsertPath={onInsertPath} />)
  const next = { name: 'agentTasks.nextPage' }
  await fireEvent.press(view.getByRole('button', next))
  const pending = Promise.withResolvers<{ files: [] }>()
  mockQueryFiles.mockReturnValueOnce(pending.promise)
  await fireEvent.press(view.getByRole('button', next))
  expect(view.getByText('common.loading')).toBeVisible()
  expect(view.getByRole('button', { name: 'agentTasks.previousPage' })).toBeDisabled()
  expect(view.getByRole('button', { name: 'common.refresh' })).toBeDisabled()
  expect(view.getByRole('button', next)).toBeDisabled()
  await fireEvent.press(view.getByRole('button', next))
  expect(mockQueryFiles).toHaveBeenCalledTimes(3)
  const { signal } = mockQueryFiles.mock.calls[2][1]
  await view.unmount()
  expect(signal.aborted).toBe(true)
  await act(async () => pending.resolve({ files: [] }))
  expect(onInsertPath).not.toHaveBeenCalled()
})

it('stays on the last listed paths when the next page has disappeared', async () => {
  listWorkspace()
  const view = await render(<CodeWorkspaceSheet onClose={jest.fn()} onInsertPath={jest.fn()} />)
  mockQueryFiles.mockResolvedValueOnce({ files: [] })
  await fireEvent.press(view.getByRole('button', { name: 'agentTasks.nextPage' }))
  expect(view.queryByText('chat.workspaceEmpty')).toBeNull()
  expect(view.queryByRole('button', { name: 'agentTasks.nextPage' })).toBeNull()
  expect(view.queryByRole('button', { name: 'agentTasks.previousPage' })).toBeNull()
  expect(view.getByRole('button', { name: 'workspace/file-20.ts' })).toBeEnabled()
  expect(mockQueryFiles).toHaveBeenCalledTimes(2)
})
