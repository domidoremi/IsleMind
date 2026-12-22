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
  const providerHealthTopOffset = Math.max(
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
    ? providerHealthTopOffset + providerHealthHeight + FLOATING_NOTICE_TOP_GAP : 0
  const chromeAwareTopOffset = visualTopInset + topChromeInset + chromeHeight + FLOATING_NOTICE_TOP_GAP
  const taskCardTopOffset = Math.max(providerHealthTopOffset, chromeAwareTopOffset, healthClearance)
  const statusClearance = taskCardHeight > 0
    ? taskCardTopOffset + taskCardHeight + FLOATING_NOTICE_TOP_GAP : healthClearance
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
    providerHealthTopOffset,
    providerHealthClearance: healthClearance,
    setProviderHealthHeight,
  }
}
