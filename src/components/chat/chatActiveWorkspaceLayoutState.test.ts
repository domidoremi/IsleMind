import { act, renderHook } from '@testing-library/react-native'
import { useChatActiveWorkspaceLayoutState } from './chatActiveWorkspaceLayoutState'
import type { ConversationHealth } from './conversationHealth'

jest.mock('./FloatingChrome', () => ({ FLOATING_CHROME_SAFE_AREA_GAP: 0 }))

const input = { activeWindowWidth: 320, activeWindowHeight: 844, activeFontScale: 1, chromeHeight: 64, composerPanel: null, providerHealth: null as ConversationHealth | null,
  chromeCollapsed: false,
  setChromeCollapsed: jest.fn(), setChromeHeight: jest.fn(), setComposerPanel: jest.fn(), setShowOptions: jest.fn(),
  showOptions: false, topChromeInset: 0, visualTopInset: 0 }

it('keeps the first history message below the measured connection warning at narrow and wide widths', async () => {
  const health = { code: 'provider_missing' } as ConversationHealth
  const { result, rerender } = await renderHook((props: Parameters<typeof useChatActiveWorkspaceLayoutState>[0]) => useChatActiveWorkspaceLayoutState(props), { initialProps: { ...input, providerHealth: health } })
  await act(() => result.current.setProviderHealthHeight(84))
  expect(result.current.providerHealthClearance).toBe(result.current.providerHealthTopOffset + 84 + 8)
  expect(result.current.conversationHeaderTopPadding).toBeGreaterThanOrEqual(result.current.providerHealthTopOffset + 84 + 8)
  expect(result.current.messageListTopInset).toBe(result.current.conversationHeaderTopPadding)
  await rerender({ ...input, providerHealth: health, activeWindowWidth: 960, chromeHeight: 100 })
  await act(() => result.current.setProviderHealthHeight(60))
  expect(result.current.providerHealthClearance).toBe(result.current.providerHealthTopOffset + 60 + 8)
  expect(result.current.conversationHeaderTopPadding).toBeGreaterThanOrEqual(result.current.providerHealthTopOffset + 60 + 8)
})

it('reserves the measured workflow card for the first message, empty state and navigation targets', async () => {
  const { result, rerender } = await renderHook((props: Parameters<typeof useChatActiveWorkspaceLayoutState>[0]) => useChatActiveWorkspaceLayoutState(props), { initialProps: input })
  const original = result.current.messageListLayout
  await act(() => result.current.setTaskCardHeight(57))
  expect(result.current.taskCardTopOffset).toBe(72)
  expect(result.current.messageListClipTop).toBe(137)
  expect(result.current.messageListTopInset).toBe(137)
  expect(result.current.conversationHeaderTopPadding).toBe(137)
  expect(result.current.emptyConversationTopPadding).toBe(137)

  await act(() => result.current.setTaskCardHeight(106))
  expect(result.current.messageListClipTop).toBe(186)
  await rerender({ ...input, activeWindowWidth: 960, chromeHeight: 100 })
  expect(result.current.messageListTopInset).toBe(222)
  await act(() => result.current.setTaskCardHeight(0))
  await rerender(input)
  expect(result.current.messageListLayout).toEqual(original)
  expect(result.current.messageListClipTop).toBe(64)
})

it('moves the same task and reading boundary together as a warning appears and clears', async () => {
  const props = { ...input, visualTopInset: 24, topChromeInset: 10 }
  const { result, rerender } = await renderHook((value: Parameters<typeof useChatActiveWorkspaceLayoutState>[0]) => useChatActiveWorkspaceLayoutState(value), { initialProps: props })
  await act(() => result.current.setTaskCardHeight(62))
  expect(result.current.taskCardTopOffset).toBe(86)
  expect(result.current.messageListTopInset).toBe(156)
  await rerender({ ...props, providerHealth: { code: 'provider_missing' } as ConversationHealth })
  await act(() => result.current.setProviderHealthHeight(84))
  expect(result.current.providerHealthTopOffset).toBe(86)
  expect(result.current.taskCardTopOffset).toBe(178)
  expect(result.current.messageListTopInset).toBe(248)
  expect(result.current.messageListClipTop).toBe(248)
  await rerender(props)
  expect(result.current.messageListClipTop).toBe(156)
})

it('reserves a single measured error or compression notice below the full header including safe insets', async () => {
  const props = { ...input, visualTopInset: 24, topChromeInset: 10, chromeHeight: 98 }
  const { result, rerender } = await renderHook((value: typeof props) => useChatActiveWorkspaceLayoutState(value), { initialProps: props })
  const original = result.current.messageListLayout
  expect(result.current.chromeAwareTopOffset).toBe(106)
  expect(result.current.providerHealthTopOffset).toBe(106)
  expect(result.current.taskCardTopOffset).toBe(106)
  await act(() => result.current.setNoticeHeight(73))
  expect(result.current.messageListClipTop).toBe(187)
  expect(result.current.messageListTopInset).toBe(187)
  expect(result.current.conversationHeaderTopPadding).toBe(187)
  expect(result.current.emptyConversationTopPadding).toBe(187)
  await rerender({ ...props, activeWindowWidth: 960, chromeHeight: 118, chromeCollapsed: true })
  expect(result.current.messageListClipTop).toBe(207)
  await act(() => result.current.setNoticeHeight(48))
  expect(result.current.messageListTopInset).toBe(182)
  await act(() => result.current.setNoticeHeight(0))
  await rerender(props)
  expect(result.current.messageListLayout).toEqual(original)
  expect(result.current.messageListClipTop).toBe(98)
})

it('clips content below visible chrome and keeps the status-bar boundary when chrome collapses', async () => {
  const props = { ...input, chromeHeight: 118, visualTopInset: 24, topChromeInset: 10 }
  const { result, rerender } = await renderHook((value: Parameters<typeof useChatActiveWorkspaceLayoutState>[0]) => useChatActiveWorkspaceLayoutState(value), { initialProps: props })
  const originalTopSpacing = result.current.conversationHeaderTopPadding
  expect(result.current.messageListClipTop).toBe(118)
  await rerender({ ...props, chromeCollapsed: true })
  expect(result.current.messageListClipTop).toBe(34)
  expect(result.current.conversationHeaderTopPadding).toBe(originalTopSpacing)
  await rerender({ ...props, chromeHeight: 0 })
  expect(result.current.messageListClipTop).toBe(34)
})

it('keeps a measured connection warning outside the clipped reading region', async () => {
  const { result } = await renderHook(() => useChatActiveWorkspaceLayoutState({ ...input,
    chromeCollapsed: true, providerHealth: { code: 'provider_missing' } as ConversationHealth }))
  await act(() => result.current.setProviderHealthHeight(84))
  expect(result.current.messageListClipTop).toBe(result.current.providerHealthTopOffset + 84 + 8)
})

it('restores the original spacing when a connection warning is removed', async () => {
  const { result, rerender } = await renderHook((props: Parameters<typeof useChatActiveWorkspaceLayoutState>[0]) => useChatActiveWorkspaceLayoutState(props), { initialProps: input })
  const initial = result.current.conversationHeaderTopPadding
  await rerender({ ...input, providerHealth: { code: 'provider_missing' } as ConversationHealth })
  await act(() => result.current.setProviderHealthHeight(84))
  expect(result.current.conversationHeaderTopPadding).toBeGreaterThan(initial)
  await rerender(input)
  expect(result.current.providerHealthClearance).toBe(0)
  expect(result.current.conversationHeaderTopPadding).toBe(initial)
})

it.each([
  [844, 390, 1, 64],
  [1024, 768, 1, 64],
  [1440, 390, 1, 64],
  [1440, 900, 1.8, 64],
  [1440, 900, 1, 0],
])('reserves compact navigation at %sx%s with font scale %s', async (width, height, fontScale, clearance) => {
  const { result } = await renderHook(() => useChatActiveWorkspaceLayoutState({ ...input,
    activeWindowWidth: width, activeWindowHeight: height, activeFontScale: fontScale }))
  expect(result.current.messageListLayout.conversationNavigationDockClearance).toBe(clearance)
})
