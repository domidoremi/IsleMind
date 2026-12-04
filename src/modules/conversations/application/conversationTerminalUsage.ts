import type { Message, MessageUsage } from '@/types/chatContracts'

/** Error guidance is presentation text, not provider output. */
export function getMessageResponseText(message?: Message): string {
  if (!message || (message.status === 'error' && !message.errorHasPartialResponse)) return ''
  return message.responseText ?? message.content ?? ''
}

export function buildConversationTerminalUsage(input: {
  outputText: string
  providerUsage?: MessageUsage
  estimateUsage(): MessageUsage
  estimateTextTokens(text: string): number
}): Pick<Message, 'usage' | 'estimatedTokens' | 'tokenCount' | 'usageAccounting'> {
  const hasOutput = input.outputText.trim().length > 0
  const usage = input.providerUsage?.source === 'provider'
    ? input.providerUsage
    : hasOutput ? input.estimateUsage() : undefined
  return {
    usageAccounting: 'provider-attempts',
    usage,
    estimatedTokens: usage ? usage.source === 'estimated' : undefined,
    tokenCount: usage?.outputTokens ?? (hasOutput ? input.estimateTextTokens(input.outputText) : undefined),
  }
}
