import type { ChatActiveStatusLayerProps } from './ChatActiveStatusLayer'
import type { ChatActiveWorkspaceViewProps } from './chatActiveWorkspaceLayerPropTypes'

export function buildChatActiveStatusLayerProps({
  active,
  conversation: activeConversation,
  providerHealth,
  latestCompression,
  compactViewport,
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
  layoutState: {
    chromeAwareTopOffset,
    taskCardTopOffset,
    setTaskCardHeight,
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
    goSettings,
    markChromeActive,
    setShowOptions,
    setComposerPanel,
    activeConversationTaskCount: activeConversationTasks.length,
    chromeAwareTopOffset,
    taskCardTopOffset,
    onTaskCardHeight: setTaskCardHeight,
    primaryConversationTask,
    primaryConversationTaskMessage,
    providerHealthTopOffset,
    onProviderHealthHeight: setProviderHealthHeight,
    confirmActionFromMessage,
    repairAgentEvidenceFromMessage,
    safeStopMessage,
  }
}
