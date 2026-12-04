import { act, renderHook, waitFor } from '@testing-library/react-native'
import { useProviderConversationRecency } from './useProviderConversationRecency'

const mockRead = jest.fn<Promise<ReadonlyMap<string, number>>, [readonly string[]]>()
let mockRemoval: (() => void) | undefined

jest.mock('@/bootstrap/conversationPersistence', () => ({
  loadProviderConversationRecency: (ids: readonly string[]) => mockRead(ids),
}))
jest.mock('@/presentation/features/conversations/conversationStorePersistenceCommand', () => ({
  subscribeConversationRecordRemoval: (listener: () => void) => {
    mockRemoval = listener
    return () => { if (mockRemoval === listener) mockRemoval = undefined }
  },
}))

beforeEach(() => { mockRead.mockReset().mockResolvedValue(new Map()) })

test('reads durable recency only in Recent and reuses results when the connection order changes', async () => {
  mockRead.mockResolvedValueOnce(new Map([['b', 20], ['a', 8]]))
  const view = await renderHook(({ enabled, ids }: { enabled: boolean; ids: string[] }) => useProviderConversationRecency(enabled, ids), {
    initialProps: { enabled: false, ids: ['b', 'a', 'local-setup'] },
  })
  expect(mockRead).not.toHaveBeenCalled()
  await view.rerender({ enabled: true, ids: ['b', 'a', 'local-setup'] })
  expect(mockRead).toHaveBeenCalledWith(['a', 'b'])
  expect([...view.result.current.byProvider]).toEqual([['b', 20], ['a', 8]])
  await view.rerender({ enabled: true, ids: ['a', 'b'] })
  expect(mockRead).toHaveBeenCalledTimes(1)
})

test('provides a stable fallback after a read failure and lets the user retry the same scope', async () => {
  mockRead.mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValueOnce(new Map([['b', 20]]))
  const view = await renderHook(() => useProviderConversationRecency(true, ['a', 'b']))
  expect(view.result.current.failed).toBe(true)
  expect(view.result.current.byProvider.size).toBe(0)
  await act(() => view.result.current.retry())
  expect(mockRead.mock.calls).toEqual([[['a', 'b']], [['a', 'b']]])
  expect(view.result.current.failed).toBe(false)
  expect(view.result.current.byProvider.get('b')).toBe(20)
})

test('masks an earlier result and ignores a pending read after a committed removal', async () => {
  let complete!: (value: ReadonlyMap<string, number>) => void
  const pending = new Promise<ReadonlyMap<string, number>>(resolve => { complete = resolve })
  mockRead.mockResolvedValueOnce(new Map([['b', 20]])).mockReturnValueOnce(pending).mockResolvedValueOnce(new Map([['a', 8]]))
  const view = await renderHook(() => useProviderConversationRecency(true, ['a', 'b']))
  expect(view.result.current.byProvider.get('b')).toBe(20)
  await act(() => view.result.current.retry())
  expect(view.result.current.byProvider.get('b')).toBe(20)
  await act(() => mockRemoval?.())
  expect(view.result.current.byProvider.size).toBe(0)
  await act(() => complete(new Map([['b', 21]])))
  expect(view.result.current.byProvider.has('b')).toBe(false)
  await waitFor(() => expect(view.result.current.byProvider.get('a')).toBe(8))
  expect(mockRead).toHaveBeenCalledTimes(3)
  await view.unmount()
  expect(mockRemoval).toBeUndefined()
})
