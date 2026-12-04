
/** Caller supplies only text already read in the current source scope. No retrieval or authority. */
export function formatConversationSourceExcerpt(input: {
  title: string; conversationId: string; messageId: string; citationId: string
  documentId?: string; chunkId?: string; updatedAt?: number; scope: 'captured' | 'saved'
  availableText: string; selectedText: string
}): string {
  if (!input.selectedText.trim() || input.selectedText.length > 4000 || !input.availableText.includes(input.selectedText)
    || !['captured', 'saved'].includes(input.scope)
    || [input.conversationId, input.messageId, input.citationId].some(value => !value || value.length > 240)
    || [input.documentId, input.chunkId].some(value => value !== undefined && (!value || value.length > 240))
    || (input.updatedAt !== undefined && (!Number.isSafeInteger(input.updatedAt) || input.updatedAt < 0))
    || !input.title.trim() || input.title.length > 4000) throw new TypeError('invalid_source_excerpt')
  const query = new URLSearchParams({ conversationId: input.conversationId, messageId: input.messageId,
    citationId: input.citationId, excerptScope: input.scope,
    ...(input.documentId ? { documentId: input.documentId } : {}), ...(input.chunkId ? { chunkId: input.chunkId } : {}),
    ...(input.updatedAt !== undefined ? { capturedAt: String(input.updatedAt) } : {}) })
  const title = input.title.replace(/[\\[\]]/g, '\\$&').replace(/\r?\n/g, ' ')
  return `[${title}](islemind://source?${query.toString()})
${input.selectedText.split('\n').map(line => `> ${line}`).join('\n')}`
}
