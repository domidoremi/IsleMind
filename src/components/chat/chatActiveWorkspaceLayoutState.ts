import { useState, type Dispatch, type SetStateAction } from 'react'

import { resolveProductMobileMessageListLayout } from '@/presentation/layout/productMobileLayout'

import { FLOATING_CHROME_SAFE_AREA_GAP } from './FloatingChrome'
import type { ComposerPanel } from './FloatingComposer'
import { FLOATING_NOTICE_TOP_GAP, resolveFloatingNoticeTopOffset } from './chatNoticeLayout'
import type { ConversationHealth } from './conversationHealth'

interface ChatActiveWorkspaceLayoutStateOptions {
  activeWindowWidth: number
  activeWindowHeight: number
  activeFontScale: number
  chromeHeight: number
  chromeCollapsed: boolean
  composerPanel: ComposerPanel
  providerHealth: ConversationHealth | null
  setChromeCollapsed: Dispatch<SetStateAction<boolean>>
  setChromeHeight: Dispatch<SetStateAction<number>>
  setComposerPanel: Dispatch<SetStateAction<ComposerPanel>>
  setShowOptions: Dispatch<SetStateAction<boolean>>
  showOptions: boolean
  topChromeInset: number
  visualTopInset: number
}

export function useChatActiveWorkspaceLayoutState({
  activeWindowWidth,
  activeWindowHeight,
  activeFontScale,
  chromeHeight,
  chromeCollapsed,
  composerPanel,
  providerHealth,
  setChromeCollapsed,
  setChromeHeight,
  setComposerPanel,
  setShowOptions,
  showOptions,
  topChromeInset,
  visualTopInset,
}: ChatActiveWorkspaceLayoutStateOptions) {
  const [providerHealthHeight, setProviderHealthHeight] = useState(0)
  const [taskCardHeight, setTaskCardHeight] = useState(0)
  const [noticeHeight, setNoticeHeight] = useState(0)
  // FloatingChrome reports its full height, including both top insets.
  const chromeAwareTopOffset = Math.max(
    resolveFloatingNoticeTopOffset({
      visualTopInset,
      topChromeInset,
      chromeSafeAreaGap: FLOATING_CHROME_SAFE_AREA_GAP,
      hasLocalChrome: true,
    }),
    chromeHeight + FLOATING_NOTICE_TOP_GAP,
  )
  const chromeCollapseLocked = showOptions || !!providerHealth?.code
  const baseMessageListLayout = resolveProductMobileMessageListLayout(activeWindowWidth, {
    viewportHeight: activeWindowHeight,
    fontScale: activeFontScale,
    topChromeInset: Math.max(topChromeInset, visualTopInset),
    chromeHeight,
  })
  const healthClearance = providerHealth?.code && providerHealthHeight > 0
    ? chromeAwareTopOffset + providerHealthHeight + FLOATING_NOTICE_TOP_GAP : 0
  const taskCardTopOffset = Math.max(chromeAwareTopOffset, healthClearance)
  const taskClearance = taskCardHeight > 0
    ? taskCardTopOffset + taskCardHeight + FLOATING_NOTICE_TOP_GAP : healthClearance
  // A program error or compression summary replaces the entire warning/task stack.
  const statusClearance = noticeHeight > 0
    ? chromeAwareTopOffset + noticeHeight + FLOATING_NOTICE_TOP_GAP : taskClearance
  const messageListLayout = {
    ...baseMessageListLayout,
    topInset: Math.max(baseMessageListLayout.topInset, statusClearance),
    conversationHeaderTopPadding: Math.max(baseMessageListLayout.conversationHeaderTopPadding, statusClearance),
    emptyConversationTopPadding: Math.max(baseMessageListLayout.emptyConversationTopPadding, statusClearance),
  }
  function collapseChrome() {
    if (chromeCollapseLocked || providerHealth?.code) return
    setShowOptions(false)
    setChromeCollapsed(true)
  }

  function closeOptionsFromBackground() {
    if (showOptions) setShowOptions(false)
    setComposerPanel((current) => current ? null : current)
  }

  return {
    collapseChrome,
    closeOptionsFromBackground,
    conversationHeaderTopPadding: messageListLayout.conversationHeaderTopPadding,
    emptyConversationTopPadding: messageListLayout.emptyConversationTopPadding,
    messageListLayout,
    messageListTopInset: messageListLayout.topInset,
    messageListClipTop: Math.max(0, visualTopInset + topChromeInset, chromeCollapsed ? 0 : chromeHeight, statusClearance),
    chromeAwareTopOffset,
    taskCardTopOffset,
    setTaskCardHeight,
    providerHealthTopOffset: chromeAwareTopOffset,
    providerHealthClearance: healthClearance,
    setProviderHealthHeight,
    setNoticeHeight,
  }
}
