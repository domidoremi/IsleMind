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
