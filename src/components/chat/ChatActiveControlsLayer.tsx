import { MESSAGE_MULTI_SELECT_GAP, MessageMultiSelectBar } from './MessageMultiSelectBar'
import type { ChatActiveWorkspaceProps } from './chatActiveWorkspaceTypes'
import type { useChatMessageSelectionController } from './chatMessageSelectionState'

type MessageSelectionController = ReturnType<typeof useChatMessageSelectionController>

export interface ChatActiveControlsLayerProps extends Pick<
  ChatActiveWorkspaceProps,
  | 'composerBottomInset'
  | 'keyboardLift'
> {
  messageSelectionController: MessageSelectionController
  onMultiSelectBarHeight?: (height: number) => void
}

export function ChatActiveControlsLayer({
  composerBottomInset,
  keyboardLift,
  messageSelectionController,
  onMultiSelectBarHeight,
}: ChatActiveControlsLayerProps) {
  return (
    <>
      {messageSelectionController.multiSelectActive ? (
        <MessageMultiSelectBar
          count={messageSelectionController.selectedMessages.length}
          exportPending={messageSelectionController.exportPending}
          saveDocumentPending={messageSelectionController.saveDocumentPending}
          bottomOffset={composerBottomInset + keyboardLift + MESSAGE_MULTI_SELECT_GAP}
          onLayoutHeight={onMultiSelectBarHeight}
          onCancel={messageSelectionController.clearMessageSelection}
          onCopy={() => void messageSelectionController.copySelectedMessages()}
          onExport={() => void messageSelectionController.exportSelectedMessages()}
          onSaveDocument={() => void messageSelectionController.saveSelectedMessagesDocument()}
          onDelete={() => void messageSelectionController.deleteSelectedMessages()}
        />
      ) : null}
    </>
  )
}
