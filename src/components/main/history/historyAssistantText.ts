import type { Message } from '@/types/chatContracts'
import { relocalizeUserFacingError, scanVisibleProtocolText, type UserFacingErrorTranslate } from '@/core'
import { classifyChatDiagnosticOutput, internalOutputHiddenMessage, INTERNAL_STATUS_LABEL, type ChatDiagnosticOutput } from '@/services/chatInternalOutputGuard'
import { HISTORY_ASSISTANT_SLICE_SIZE as SLICE_SIZE, scanHistoryAssistantDiagnostic } from './historyAssistantDiagnostics'
import type { HistoryTextSource } from './historyTextSearch'

const NON_SPACE = /\S/
const STATUS_LABEL = new RegExp(`^${INTERNAL_STATUS_LABEL}`, 'i')

export function* scanHistoryMessageText(message: Message, translate: UserFacingErrorTranslate): Generator<void, HistoryTextSource | undefined> {
  const { responseText } = message
  if (message.role !== 'assistant') return responseText ?? message.content
  const { content } = message
  const selected = responseText ?? content

  // Stored messages are not Chat's display copy. Check both raw fields before
  // matching so a diagnostic at the end (or in the other field) cannot leak.
  const response = yield* scanDiagnostic(responseText)
  // Comparing long strings for equality would itself be an uninterruptible scan.
  const sameShortText = content.length <= SLICE_SIZE && responseText === content
  const diagnostic = response?.kind === 'receipt' || sameShortText
    ? response
    : (yield* scanDiagnostic(content)) ?? response
  if (diagnostic) return yield* displayDiagnostic(diagnostic)

  const visible = yield* projectHistoryAssistantText(selected)
  if (visible.length && visible.length !== selected.length) {
    // Removing a tag or status preamble can uncover a standalone diagnostic object.
    const visibleDiagnostic = yield* scanDiagnostic(visible)
    if (visibleDiagnostic) return yield* displayDiagnostic(visibleDiagnostic)
  }

  // Normal error copy is short. Keep oversized legacy text on the sliced path,
  // and strip private blocks before picking a trailing error detail from it.
  if (message.status !== 'error' || message.errorHasPartialResponse || selected.length > SLICE_SIZE) return visible
  const stored = visible.slice(0, visible.length)
  const localized = relocalizeUserFacingError(stored, message.errorCode, translate)
  if (localized === stored) return visible
  const projected = yield* projectHistoryAssistantText(localized)
  const localizedDiagnostic = yield* scanDiagnostic(projected)
  return localizedDiagnostic ? yield* displayDiagnostic(localizedDiagnostic) : projected
}

function* scanDiagnostic(text: HistoryTextSource | undefined): Generator<void, ChatDiagnosticOutput | undefined> {
  if (!text?.length) return undefined
  if (text.length <= SLICE_SIZE) return classifyChatDiagnosticOutput(text.slice(0, text.length))
  return (yield* scanHistoryAssistantDiagnostic(text)) ? { kind: 'hidden' } : undefined
}

function* displayDiagnostic(diagnostic: ChatDiagnosticOutput): Generator<void, HistoryTextSource> {
  if (diagnostic.kind === 'hidden') return internalOutputHiddenMessage()
  // A localized receipt can interpolate a label or title from the original JSON.
  const visible = yield* projectHistoryAssistantText(diagnostic.text)
  return (yield* scanHistoryAssistantDiagnostic(visible)) ? internalOutputHiddenMessage() : visible
}

/** Project only visible ranges; never copy the bodies of private blocks into a search string. */
function* projectHistoryAssistantText(text: string): Generator<void, HistoryTextSource> {
  const visible = yield* scanVisibleProtocolText(text, SLICE_SIZE)
  return yield* withoutStatusPreamble(visible)
}

function* withoutStatusPreamble(source: HistoryTextSource): Generator<void, HistoryTextSource> {
  const leading = yield* scanSpace(source, 0)
  const label = STATUS_LABEL.exec(source.slice(leading.end, Math.min(source.length, leading.end + 'retrieving'.length)))?.[0]
  if (!label) return source
  const separator = (yield* scanSpace(source, leading.end + label.length)).end
  if (!/[\u00b7:\uff1a-]/.test(source.slice(separator, separator + 1))) return source
  const dots = (yield* scanSpace(source, separator + 1)).end
  const ellipsis = /^\.{1,6}/.exec(source.slice(dots, dots + 6))?.[0]
  if (!ellipsis) return source
  const offset = (yield* scanSpace(source, dots + ellipsis.length)).lastLineBreak
  return offset ? {
    length: source.length - offset,
    slice: (start, end) => source.slice(start + offset, end + offset),
    charCodeAt: index => index < 0 ? NaN : source.charCodeAt(index + offset),
  } : source
}

function* scanSpace(source: HistoryTextSource, start: number): Generator<void, { end: number; lastLineBreak: number }> {
  let lastLineBreak = 0
  while (start < source.length) {
    const end = Math.min(source.length, start + SLICE_SIZE)
    const chunk = source.slice(start, end)
    const next = chunk.search(NON_SPACE)
    const lineBreak = next === 0 ? -1 : chunk.lastIndexOf('\n', next < 0 ? chunk.length : next - 1)
    if (lineBreak >= 0) lastLineBreak = start + lineBreak + 1
    if (next >= 0) return { end: start + next, lastLineBreak }
    start = end
    if (start < source.length) yield
  }
  return { end: start, lastLineBreak }
}
