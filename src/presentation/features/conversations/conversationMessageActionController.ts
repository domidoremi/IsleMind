import { readVisibleChatMessageText, type ChatMessageTextSource } from '@/services/chatInternalOutputGuard'

export interface ConversationMessageActionControllerDependencies {
  writeText(text: string): Promise<unknown>
}

export interface ConversationMessageActionController {
  copyFinalText(message: ChatMessageTextSource): Promise<boolean>
}

/**
 * Presentation-owned final-message actions. Clipboard access stays injected so
 * selecting the visible final text remains deterministic and platform-free.
 */
export function createConversationMessageActionController(
  dependencies: ConversationMessageActionControllerDependencies,
): ConversationMessageActionController {
  return {
    async copyFinalText(message) {
      const finalText = readVisibleChatMessageText(message)
      if (!finalText.trim()) return false

      const copied = await dependencies.writeText(finalText)
      if (copied === false) throw new Error('Clipboard write failed')
      return true
    },
  }
}
