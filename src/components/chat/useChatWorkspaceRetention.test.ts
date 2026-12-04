import { renderHook } from '@testing-library/react-native'
import { useChatWorkspaceRetention } from './useChatWorkspaceRetention'

const home = { active: true, conversationId: 'first', selectedConversationId: 'first', workspaceRouteKey: 'home', foregroundConversationKey: 'home' as string | undefined }

it('retains the original composer behind history, sources and settings', async () => {
  const { result, rerender } = await renderHook(useChatWorkspaceRetention, { initialProps: home })
  for (const foregroundConversationKey of ['home', undefined]) {
    await rerender({ ...home, active: false, foregroundConversationKey })
    expect(result.current).toBe(true)
  }
})

it('does not create a hidden Home editor when history selects another conversation, even if the selection returns', async () => {
  const { result, rerender } = await renderHook(useChatWorkspaceRetention, { initialProps: home })
  // Home observes the newly selected conversation in the same render as the store.
  await rerender({ ...home, active: false, conversationId: 'second', selectedConversationId: 'second' })
  expect(result.current).toBe(false)
  await rerender({ ...home, active: false })
  expect(result.current).toBe(false)
  await rerender(home)
  expect(result.current).toBe(true)
})

it.each(['home', 'chat-detail'])('releases the %s editor when another route opens the same chat', async workspaceRouteKey => {
  const props = { ...home, workspaceRouteKey, foregroundConversationKey: workspaceRouteKey }
  const { result, rerender } = await renderHook(useChatWorkspaceRetention, { initialProps: props })
  await rerender({ ...props, active: false, foregroundConversationKey: undefined })
  expect(result.current).toBe(true)
  await rerender({ ...props, active: false, foregroundConversationKey: 'new-chat-detail' })
  expect(result.current).toBe(false)
  await rerender({ ...props, active: false, foregroundConversationKey: undefined })
  expect(result.current).toBe(false)
})

it('releases a detail editor when Home resumes and does not mount an editor before its first activation', async () => {
  const props = { ...home, workspaceRouteKey: 'chat-detail', foregroundConversationKey: 'chat-detail', active: false }
  const { result, rerender } = await renderHook(useChatWorkspaceRetention, { initialProps: props })
  expect(result.current).toBe(false)
  await rerender({ ...props, active: true })
  expect(result.current).toBe(true)
  await rerender({ ...props, foregroundConversationKey: 'home' })
  expect(result.current).toBe(false)
})

it('does not release its own editor if route focus and stack state arrive in separate renders', async () => {
  const props = { ...home, workspaceRouteKey: 'detail', foregroundConversationKey: 'detail' }
  const { result, rerender } = await renderHook(useChatWorkspaceRetention, { initialProps: props })
  await rerender({ ...props, active: false, foregroundConversationKey: undefined })
  await rerender({ ...props, active: false })
  expect(result.current).toBe(true)
  await rerender(props)
  expect(result.current).toBe(true)
})
