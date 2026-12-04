import type { Conversation, Message } from '@/types/chatContracts'
import { sanitizeInternalChatOutputText } from '@/services/chatInternalOutputGuard'

const PREVIEW_LIMIT = 180
const PREVIEW_SCAN_LIMIT = 1200
const PREVIEW_SEPARATOR = ' ... '

export interface ConversationRowData {
  id: string
  title: string
  updatedAt: number
  preview: string
  status?: Message['status']
}

export function toConversationRowData(conversation: Conversation, matchPreview?: string): ConversationRowData {
  const lastMessage = conversation.messages.at(-1)
  return {
    id: conversation.id,
    title: conversation.title,
    updatedAt: conversation.updatedAt || lastMessage?.timestamp || conversation.createdAt,
    preview: matchPreview ?? previewMessage(lastMessage),
    status: lastMessage?.status,
  }
}

function previewMessage(message: Message | undefined): string {
  const text = message?.responseText ?? message?.content ?? ''
  // Filter before truncation so a stream's unfinished tag still hides its body.
  const content = message?.role === 'assistant' ? sanitizeInternalChatOutputText(text) : text
  const source = content.length > PREVIEW_SCAN_LIMIT
    ? `${content.slice(0, Math.floor(PREVIEW_SCAN_LIMIT * 0.62))}${PREVIEW_SEPARATOR}${content.slice(content.length - Math.floor(PREVIEW_SCAN_LIMIT * 0.38))}`
    : content
  const compact = source.replace(/\s+/g, ' ').trim()
  if (compact.length <= PREVIEW_LIMIT) return compact
  const headLength = Math.floor((PREVIEW_LIMIT - PREVIEW_SEPARATOR.length) * 0.62)
  const tailLength = PREVIEW_LIMIT - PREVIEW_SEPARATOR.length - headLength
  return `${compact.slice(0, headLength).trimEnd()}${PREVIEW_SEPARATOR}${compact.slice(compact.length - tailLength).trimStart()}`
}
