import type { Message } from '@/types/chatContracts'
import { st } from '@/i18n/service'
import { projectVisibleProtocolText, stripPrivateProtocolText } from '@/core/privateProtocolText'
import { relocalizeUserFacingError, type UserFacingErrorTranslate } from '@/core/userFacingError'

export const INTERNAL_STATUS_LABEL = '(?:生成|思考|推理|检索|搜索|工具|generating|thinking|reasoning|retrieving|searching)'
const STATUS_PREAMBLE = new RegExp(`^\\s*${INTERNAL_STATUS_LABEL}\\s*[·:：-]\\s*\\.{1,6}\\s*(?:\\r?\\n)+`, 'i')
const HIDDEN_DIAGNOSTIC = { kind: 'hidden' } as const
export type ChatDiagnosticOutput = typeof HIDDEN_DIAGNOSTIC | { kind: 'receipt'; text: string }

export function internalOutputHiddenMessage(): string {
  return st(
    'chatRunner.error.internalOutputHidden',
    undefined,
    '这条回复包含内部工具输出，已隐藏。请重新发送问题。'
  )
}

export function providerToolSynthesisFailureMessage(): string {
  return st(
    'chatRunner.error.providerToolSynthesisFailed',
    undefined,
    '工具调用已经完成，但最终回复生成失败。请重试本次回复，无需重新发送问题。'
  )
}

export function isInternalChatDiagnosticOutput(value: string | undefined): boolean {
  return classifyChatDiagnosticOutput(value) !== undefined
}

export function classifyChatDiagnosticOutput(value: string | undefined): ChatDiagnosticOutput | undefined {
  const text = normalizeDiagnosticText(value)
  if (!text) return undefined
  const isObject = text.startsWith('{') && text.endsWith('}')
  const parsed = isObject ? parseDiagnosticObject(text) : undefined
  const receipt = parsed && formatAndroidIntentDiagnosticOutput(parsed)
  if (receipt) return { kind: 'receipt', text: receipt }
  if (/IsleMind mobile runtime\.\s*MCP stdio is disabled/i.test(text)) return HIDDEN_DIAGNOSTIC
  if (/"contextPrompt"\s*:|"missingEvidence"\s*:|"fallbackReasons"\s*:/.test(text)) return HIDDEN_DIAGNOSTIC
  if (isObject && /"theme(Id)?"\s*:|"memoryEnabled"\s*:|"knowledgeEnabled"\s*:|"mcpEnabled"\s*:/.test(text)) return HIDDEN_DIAGNOSTIC
  if (parsed && (
    'contextPrompt' in parsed || 'missingEvidence' in parsed || 'fallbackReasons' in parsed ||
    ('sourceCount' in parsed && 'citationCount' in parsed && 'confidence' in parsed)
  )) return HIDDEN_DIAGNOSTIC
  return undefined
}

export function sanitizeInternalChatOutputText(value: string | undefined): string {
  const raw = value ?? ''
  const projection = projectVisibleProtocolText(raw)
  const visible = typeof projection === 'string' ? projection : projection.slice(0, projection.length)
  const text = stripInternalStatusPreamble(visible)
  // A legacy receipt can follow a private block and have tag-like text inside
  // its JSON label. Decode that object intact; the formatter filters its fields.
  if (typeof projection !== 'string' && normalizeDiagnosticText(text).startsWith('{')) {
    const receipt = readAndroidIntentReceiptAt(raw, projection.rawIndexAt(visible.indexOf('{')))
    if (receipt) return receipt
  }
  const diagnostic = classifyChatDiagnosticOutput(text)
  if (diagnostic) return diagnostic.kind === 'receipt' ? diagnostic.text : internalOutputHiddenMessage()
  return text === raw ? text : text.trimStart()
}

export type ChatMessageTextSource = Pick<Message, 'role' | 'status' | 'content' | 'responseText' | 'errorCode' | 'errorHasPartialResponse'>

export function readVisibleChatMessageText(message: ChatMessageTextSource, translate: UserFacingErrorTranslate = st, liveText?: string): string {
  const persisted = message.responseText ?? message.content
  if (message.role !== 'assistant') return persisted
  // A stored error sentence may be from an earlier app language.
  const text = liveText ?? (message.status === 'error' && !message.errorHasPartialResponse
    ? relocalizeUserFacingError(persisted, message.errorCode, translate)
    : persisted)
  return sanitizeInternalChatOutputText(text)
}

export function extractTaggedThinkingOutputText(value: string | undefined): string {
  return splitTaggedThinkingOutputText(value).thinkingText
}

export function splitTaggedThinkingOutputText(value: string | undefined): { visibleText: string; thinkingText: string } {
  const text = value ?? ''
  if (!/<\/?(?:think|thinking|thought|reasoning)\b/i.test(text)) {
    return { visibleText: text, thinkingText: '' }
  }
  const thinkingParts: string[] = []
  let visibleText = ''
  let cursor = 0
  const tagPattern = /<(think|thinking|thought|reasoning)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/gi
  let match: RegExpExecArray | null
  while ((match = tagPattern.exec(text))) {
    visibleText += text.slice(cursor, match.index)
    const thinking = (match[2] ?? '').trim()
    if (thinking) thinkingParts.push(thinking)
    cursor = tagPattern.lastIndex
  }
  visibleText += text.slice(cursor)
  visibleText = visibleText
    .replace(/<\/(?:think|thinking|thought|reasoning)\s*>/gi, '')
    .replace(/^\s+/, '')
    .replace(/\n{3,}/g, '\n\n')
  return {
    visibleText,
    thinkingText: thinkingParts.join('\n\n').trim(),
  }
}

export function sanitizeMessageInternalOutput(message: Message): Message {
  if (message.role !== 'assistant') return message
  const content = classifyChatDiagnosticOutput(message.content)
  const response = message.responseText === message.content ? content : classifyChatDiagnosticOutput(message.responseText)
  if (!content && !response) return message
  const fallback = internalOutputHiddenMessage()
  return {
    ...message,
    content: content?.kind === 'receipt' ? content.text : content ? fallback : message.content,
    responseText: response?.kind === 'receipt' ? response.text : content?.kind === 'receipt' ? content.text : fallback,
  }
}

function normalizeDiagnosticText(value: string | undefined): string {
  const text = (value ?? '').trim().replace(/^```(?:jsonc?)?\s*/i, '')
  // Check the literal suffix before trimming; a regex can retry at every interior space.
  return (text.endsWith('```') ? text.slice(0, -3) : text).trim()
}

function stripInternalStatusPreamble(text: string): string {
  return text.replace(STATUS_PREAMBLE, '')
}

function readAndroidIntentReceiptAt(text: string, start: number): string | undefined {
  let depth = 0
  let quoted = false
  // Find the boundary of the first object; JSON.parse still validates the object.
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (char === '\\') index++
      else if (char === '"') quoted = false
    } else if (char === '"') {
      quoted = true
    } else if (char === '{') {
      depth++
    } else if (char === '}') {
      if (--depth !== 0) continue
      const record = parseDiagnosticObject(text.slice(start, index + 1))
      const receipt = record && formatAndroidIntentDiagnosticOutput(record)
      if (!receipt) return undefined
      const suffix = stripPrivateProtocolText(text.slice(index + 1)).trim()
      return !suffix || suffix === '```' ? receipt : undefined
    }
  }
  return undefined
}

function formatAndroidIntentDiagnosticOutput(record: Record<string, unknown>): string | undefined {
  if ((record.opened !== true && record.requestSent !== true) || typeof record.target !== 'string') return undefined
  switch (record.target) {
    case 'alarm': {
      const hour = readInteger(record.hour, 0, 23)
      const minutes = readInteger(record.minutes, 0, 59)
      if (hour === undefined || minutes === undefined) return undefined
      const message = readVisibleReceiptText(record.message)
      const messageSuffix = message
        ? st('androidTool.alarmMessageSuffix', { message }, ' with label "{{message}}"')
        : ''
      if (record.requestSent === true && record.requiresExternalConfirmation !== true) {
        return st(
          'androidTool.alarmCreationRequested',
          { time: formatClockTime(hour, minutes), messageSuffix },
          'Android Clock alarm creation was requested for {{time}}{{messageSuffix}}. If the Clock app still shows an editor, confirm it there.'
        )
      }
      return st(
        'androidTool.alarmIntentOpened',
        { time: formatClockTime(hour, minutes), messageSuffix },
        'Android Clock is open for {{time}}{{messageSuffix}}. Confirm it in the system Clock app to create the alarm.'
      )
    }
    case 'calendar-event': {
      if (!readOptionalText(record.title)) return undefined
      const title = readVisibleReceiptText(record.title)
      if (!title) return internalOutputHiddenMessage()
      return st(
        'androidTool.calendarEventIntentOpened',
        { title, time: formatDiagnosticDateTime(record.beginTimeMs, record.beginTimeIso) },
        'Android Calendar is open for "{{title}}" at {{time}}. Confirm it in the system Calendar app to create the event.'
      )
    }
    case 'calendar-todo': {
      if (!readOptionalText(record.title)) return undefined
      const title = readVisibleReceiptText(record.title)
      if (!title) return internalOutputHiddenMessage()
      return st(
        'androidTool.reminderIntentOpened',
        { title, time: formatDiagnosticDateTime(record.dueTimeMs, record.dueTimeIso) },
        'Android Calendar is open for the reminder "{{title}}" due {{time}}. Confirm it in the system app to create it.'
      )
    }
    default:
      return undefined
  }
}

function parseDiagnosticObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function readInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return undefined
  return value
}

function readOptionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readVisibleReceiptText(value: unknown): string | undefined {
  return typeof value === 'string' ? stripPrivateProtocolText(value).trim() || undefined : undefined
}

function formatClockTime(hour: number, minutes: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

function formatDiagnosticDateTime(timestampMs: unknown, iso: unknown): string {
  const visibleIso = readVisibleReceiptText(iso)
  if (visibleIso) return visibleIso
  if (typeof timestampMs === 'number' && Number.isFinite(timestampMs)) {
    const date = new Date(timestampMs)
    if (Number.isFinite(date.getTime())) return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
  }
  return st('androidTool.unspecifiedTime', undefined, 'the requested time')
}
