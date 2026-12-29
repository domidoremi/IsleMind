import type { KnowledgeMemoryRecord } from '../contracts'

export const KNOWLEDGE_MEMORY_TEXT_MAX_LENGTH = 4_000

export function memoryCorrectionText(memory: KnowledgeMemoryRecord): string {
  return memory.value ?? memory.content
}

function factPrefix(memory: KnowledgeMemoryRecord): string {
  return memory.subject && memory.key ? `${memory.subject} · ${memory.key}: ` : ''
}

export function memoryCorrectionLimit(memory: KnowledgeMemoryRecord): number {
  return KNOWLEDGE_MEMORY_TEXT_MAX_LENGTH - factPrefix(memory).length
}

/** Structured corrections keep their identity and regenerate text from the new value. */
export function memoryCorrectionPreview(memory: KnowledgeMemoryRecord, text: string): string {
  return `${factPrefix(memory)}${text.trim()}`.replace(/\s+/g, ' ').trim()
}
