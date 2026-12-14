import type { ChatActiveStatusLayerProps } from './ChatActiveStatusLayer'
import type { ChatActiveWorkspaceViewProps } from './chatActiveWorkspaceLayerPropTypes'

export function buildChatActiveStatusLayerProps({
  active,
  conversation: activeConversation,
  providerHealth,
  latestCompression,
  compactViewport,
  visualTopInset,
  topChromeInset,
  goSettings,
  setShowOptions,
  setComposerPanel,
  markChromeActive,
  activeActions: {
    confirmActionFromMessage,
    repairAgentEvidenceFromMessage,
    safeStopMessage,
  },
  activeConversationTasks,
  chromeHeight,
  layoutState: {
    providerHealthTopOffset,
    setProviderHealthHeight,
  },
  primaryConversationTask,
  primaryConversationTaskMessage,
}: ChatActiveWorkspaceViewProps): ChatActiveStatusLayerProps {
  return {
    active,
    conversation: activeConversation,
    providerHealth,
    latestCompression,
    compactViewport,
    visualTopInset,
    topChromeInset,
    goSettings,
    markChromeActive,
    setShowOptions,
    setComposerPanel,
    activeConversationTaskCount: activeConversationTasks.length,
    chromeHeight,
    primaryConversationTask,
    primaryConversationTaskMessage,
    providerHealthTopOffset,
    onProviderHealthHeight: setProviderHealthHeight,
    confirmActionFromMessage,
    repairAgentEvidenceFromMessage,
    safeStopMessage,
  }
}
