import type { TFunction } from 'i18next'
import { MarkdownIt } from 'react-native-markdown-display'

import { containsSensitiveText, redactSensitiveText } from '@/core'
import { DOCUMENT_BODY_LIMIT } from '@/modules/documents'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'
import type { Message } from '@/types/chatContracts'
import { safeHttpUrl } from '@/utils/sourceUrlSafety'

const MESSAGE_QUOTE_DRAFT_LIMIT = 6000
const exportMarkdownParser = new MarkdownIt()

interface ExportMarkdownBlock {
  type: string
  level: number
  markup: string
  map: [number, number] | null
}

export function isMessageSelectable(message: Message): boolean {
  return message.status !== 'sending' && message.status !== 'streaming'
}

export function toggleSelectedMessageIds(current: ReadonlySet<string>, messageId: string): Set<string> {
  const next = new Set(current)
  if (next.has(messageId)) next.delete(messageId)
  else next.add(messageId)
  return next
}

export function buildSelectedMessagesExportFileName(conversationTitle: string | undefined, conversationId: string): string {
  const filenamePart = (value: string) => value.replace(/[^\p{L}\p{N}\p{M}_.-]+/gu, '-').replace(/^-+|-+$/g, '')
  const safeTitle = (filenamePart(conversationTitle ?? '') || filenamePart(conversationId) || 'conversation').slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')
  return `${safeTitle}-messages.md`
}

function messageRoleLabel(message: Message, t: TFunction): string {
  return message.role === 'user'
    ? t('messageBubble.roleUser')
    : t('messageBubble.roleAssistant')
}

function limitMessageTextForDraft(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}\n\n…`
}

export function buildQuotedMessageDraft(message: Message, t: TFunction): string {
  const role = messageRoleLabel(message, t)
  const text = limitMessageTextForDraft(readVisibleChatMessageText(message, t).trim() || t('messageBubble.emptyResponse'), MESSAGE_QUOTE_DRAFT_LIMIT)
  const quoted = text.split(/\r\n|\r|\n/).map((line) => `> ${line}`).join('\n')
  return `${t('messageBubble.quoteDraftHeader', { role })}\n${quoted}\n\n`
}

function formatExportTitle(title: string): string {
  const text = redactSensitiveText(title)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .trim()
  if (!text) return ''
  // Code spans keep even linkified URLs and raw HTML in a title inert. A longer
  // delimiter plus padding also preserves titles containing their own backticks.
  const longestBackticks = (text.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0)
  const delimiter = '`'.repeat(longestBackticks + 1)
  return `${delimiter} ${text} ${delimiter}`
}

function formatMessageAttachmentNames(message: Message, t: TFunction): string {
  const names = message.attachments?.flatMap(attachment => {
    // An unresolved editor selection is not a sent document. Never read file bytes or a live document.
    if (attachment.savedDocumentId !== undefined && !attachment.textSnapshot) return []
    const name = formatExportTitle(attachment.name)
    return name ? [`- ${name}`] : []
  })
  return names?.length
    ? `### ${t('messageBubble.exportAttachmentsTitle')}\n\n${t('messageBubble.exportAttachmentsNotice')}\n\n${names.join('\n')}`
    : ''
}

function formatMessageSources(message: Message, t: TFunction): string {
  if (!message.citations?.length) return ''
  // Match the source reader's retained order, without global Markdown reference
  // definitions that could rebind another message's [1]. Never read source bodies.
  const sources = message.citations.map((citation, index) => {
    const title = formatExportTitle(citation.title) || t('source.capturedCitation')
    const url = safeHttpUrl(citation.url)
    const link = url && !containsSensitiveText(url)
      ? `<${new URL(url).href}>`
      : t('messageBubble.exportSourceNoLink')
    return `- \\[${index + 1}\\] ${title} — ${t(`source.${citation.type}`)}\n  ${link}`
  })
  return `\n\n### ${t('messageBubble.exportSourcesTitle')}\n\n${t('messageBubble.exportSourcesNotice')}\n\n${sources.join('\n')}`
}

function closeMessageCodeFence(body: string): string {
  if (!/`{3}|~{3}/.test(body)) return body
  const blocks: ExportMarkdownBlock[] = exportMarkdownParser.parse(body, {})
  const last = blocks[blocks.length - 1]
  if (last?.type !== 'fence' || last.level !== 0 || !last.map) return body
  // Inspect normalized line numbers without changing the exported body. A fence
  // ending at EOF may already have a closing line, including a longer delimiter.
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const [start, end] = last.map
  if (end !== lines.length) return body
  const closing = new RegExp(`^ {0,3}${last.markup[0]}{${last.markup.length},}[ \t]*$`)
  if (end > start + 1 && closing.test(lines[end - 1])) return body
  return `${body}\n${last.markup}`
}

interface SelectionFormatOptions {
  includeSources?: boolean
  language?: string
}

function* selectedMessageMarkdown(
  messages: Message[],
  t: TFunction,
  { includeSources = false, language }: SelectionFormatOptions,
): Generator<string> {
  for (let index = 0; index < messages.length; index++) {
    if (index) yield '\n\n---\n\n'
    const message = messages[index]
    const role = messageRoleLabel(message, t)
    const date = new Date(message.timestamp)
    const timestamp = Number.isFinite(date.getTime()) ? date.toLocaleString(language) : '—'
    yield `## ${index + 1}. ${role} · ${timestamp}\n\n`
    const attachments = formatMessageAttachmentNames(message, t)
    const body = readVisibleChatMessageText(message, t).trim() || (attachments ? '' : t('messageBubble.emptyResponse'))
    const sources = includeSources ? formatMessageSources(message, t) : ''
    const boundedBody = attachments || sources || index < messages.length - 1 ? closeMessageCodeFence(body) : body
    const sections = [boundedBody, attachments, sources.trimStart()].filter(Boolean)
    yield sections.join('\n\n')
  }
}

export function formatSelectedMessagesForExport(messages: Message[], t: TFunction, options: SelectionFormatOptions = {}): string {
  return [...selectedMessageMarkdown(messages, t, options)].join('')
}

export function formatSelectedMessagesForDocument(messages: Message[], t: TFunction, language?: string): string | undefined {
  const parts: string[] = []
  let remaining = DOCUMENT_BODY_LIMIT
  for (const part of selectedMessageMarkdown(messages, t, { language })) {
    if (part.length > remaining) return undefined
    parts.push(part)
    remaining -= part.length
  }
  return parts.join('')
}
