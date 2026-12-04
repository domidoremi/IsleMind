import { isInternalChatDiagnosticOutput } from '@/services/chatInternalOutputGuard'
import type { HistoryTextSource } from './historyTextSearch'

export const HISTORY_ASSISTANT_SLICE_SIZE = 8 * 1024
const SPACE = /\s/
const OBJECT_PREFIX = /^(?:```(?:jsonc?)? ?)?\{$/i
const MAX_FENCE_LENGTH = '```jsonc'.length
const WARNING_START = 'islemind mobile runtime.'
const WARNING_END = 'mcp stdio is disabled'
const WARNING_FALLBACK = prefixFallbacks(WARNING_START)

const CONTEXT = 1 << 0
const SETTING = 1 << 1
const SOURCE = 1 << 2
const CITATION = 1 << 3
const CONFIDENCE = 1 << 4
const TARGET = 1 << 5
const OPENED = 1 << 6
const REQUEST_SENT = 1 << 7
const EVIDENCE = SOURCE | CITATION | CONFIDENCE
const ANDROID_TRUE_KEYS = OPENED | REQUEST_SENT
const ANDROID_VALUE_KEYS = TARGET | ANDROID_TRUE_KEYS
const ANDROID_TARGETS = new Set(['alarm', 'calendar-event', 'calendar-todo'])
const TRUE_LITERAL = 'true'

const KEY_FLAGS = new Map([
  ['contextPrompt', CONTEXT], ['missingEvidence', CONTEXT], ['fallbackReasons', CONTEXT],
  ['theme', SETTING], ['themeId', SETTING], ['memoryEnabled', SETTING],
  ['knowledgeEnabled', SETTING], ['mcpEnabled', SETTING],
  ['sourceCount', SOURCE], ['citationCount', CITATION], ['confidence', CONFIDENCE],
  ['target', TARGET], ['opened', OPENED], ['requestSent', REQUEST_SENT],
])
const MAX_KEY_LENGTH = Math.max(...[...KEY_FLAGS.keys()].map(key => key.length))
// A JSON escape can use up to six source code units for one decoded unit.
const MAX_TOKEN_LENGTH = 6 * Math.max(MAX_KEY_LENGTH, ...[...ANDROID_TARGETS].map(target => target.length))

/** Check the whole field before making a History match or preview visible. */
export function* scanHistoryAssistantDiagnostic(source: HistoryTextSource): Generator<void, boolean> {
  if (source.length <= HISTORY_ASSISTANT_SLICE_SIZE) return isInternalChatDiagnosticOutput(source.slice(0, source.length))

  let rawName: string | undefined
  let rawPending = 0
  let rawSetting = false
  let warningStart = 0
  let warningEnd = -1
  const object = new DiagnosticObjectProbe()

  for (let start = 0; start < source.length;) {
    const end = Math.min(source.length, start + HISTORY_ASSISTANT_SLICE_SIZE)
    const chunk = source.slice(start, end)
    for (let index = 0; index < chunk.length; index++) {
      const character = chunk[index]
      const space = SPACE.test(character)

      // These raw markers still count in prose or malformed JSON, just as in Chat.
      if (character === '"') {
        rawPending = rawName === undefined ? 0 : (KEY_FLAGS.get(rawName) ?? 0)
        rawName = ''
      } else {
        if (rawPending && !space) {
          if (character === ':') {
            if (rawPending === CONTEXT) return true
            if (rawPending === SETTING) rawSetting = true
          }
          rawPending = 0
        }
        if (rawName !== undefined) rawName = rawName.length < MAX_KEY_LENGTH ? rawName + character : undefined
      }

      if (warningStart || warningEnd >= 0 || character === 'i' || character === 'I') {
        const lower = character.toLowerCase()
        if (warningEnd >= 0 && (warningEnd > 0 || !space)) {
          warningEnd = lower === WARNING_END[warningEnd] ? warningEnd + 1 : -1
          if (warningEnd === WARNING_END.length) return true
        }
        while (warningStart && lower !== WARNING_START[warningStart]) warningStart = WARNING_FALLBACK[warningStart - 1]
        if (lower === WARNING_START[warningStart]) {
          warningStart++
          if (warningStart === WARNING_START.length) {
            warningEnd = 0
            warningStart = WARNING_FALLBACK[warningStart - 1]
          }
        }
      }

      object.read(character, space)
    }
    if (end < source.length) yield
    start = end
  }
  return object.isDiagnostic(rawSetting)
}

/** Shape check, not a JSON parser. A long Android result needs a known target and
 * a true status, but other receipt fields are not validated here. */
class DiagnosticObjectProbe {
  private prefix: string | undefined = ''
  private active = false
  private depth = 0
  private singleRoot = true
  private tail = ''
  private token: string | null | undefined
  private escaped = false
  private pending = 0
  private valueKey = 0
  private valueMatched = false
  private trueLength = 0
  private flags = 0

  read(character: string, space: boolean): void {
    if (!this.active) {
      if (this.prefix === undefined) return
      if (character === '{') {
        this.active = OBJECT_PREFIX.test(this.prefix + character)
        this.depth = 1
        this.prefix = undefined
      } else if (space) {
        if (this.prefix && !this.prefix.endsWith(' ')) this.prefix += ' '
      } else {
        this.prefix = this.prefix.length < MAX_FENCE_LENGTH ? this.prefix + character : undefined
      }
      return
    }

    // Only retain the suffix needed to recognize `}` and `}\s*````, ignoring
    // trailing whitespace without trimming or keeping a copy of the object.
    if (character === '}') this.tail = '}'
    else if (character === '`' && this.tail && this.tail.length < 4) this.tail += character
    else if (!space || (this.tail.length !== 1 && this.tail.length !== 4)) this.tail = ''

    // After the first root, only whitespace and an optional closing fence are
    // allowed for parsed signatures. The raw settings heuristic uses `tail` alone.
    if (this.depth === 0) {
      if (character === '}' || !this.tail) this.singleRoot = false
      return
    }

    if (this.token !== undefined) {
      if (!this.escaped && character === '"') {
        const text = decodeToken(this.token)
        if (this.valueKey === TARGET) {
          this.valueMatched = text !== undefined && ANDROID_TARGETS.has(text)
          if (!this.valueMatched) this.valueKey = 0
        } else if (text !== undefined) {
          this.pending = KEY_FLAGS.get(text) ?? 0
        }
        this.token = undefined
      } else {
        this.escaped = !this.escaped && character === '\\'
        if (this.token !== null) this.token = this.token.length < MAX_TOKEN_LENGTH ? this.token + character : null
      }
      return
    }

    if (this.valueMatched) {
      if (space) return
      if (character === ',' || character === '}') this.flags |= this.valueKey
      this.valueMatched = false
      this.valueKey = 0
    } else if (this.trueLength) {
      if (character === TRUE_LITERAL[this.trueLength]) {
        this.trueLength++
        if (this.trueLength === TRUE_LITERAL.length) {
          this.trueLength = 0
          this.valueMatched = true
        }
        return
      }
      this.trueLength = 0
      this.valueKey = 0
    }
    if (space) return

    if (this.valueKey) {
      if (this.valueKey === TARGET && character === '"') {
        this.token = ''
        return
      }
      if ((this.valueKey & ANDROID_TRUE_KEYS) !== 0 && character === TRUE_LITERAL[0]) {
        this.trueLength = 1
        return
      }
      this.valueKey = 0
    }
    if (character === ':') {
      this.valueKey = this.pending & ANDROID_VALUE_KEYS
      // On duplicate receipt keys, the last top-level value wins as in JSON.parse.
      this.flags = (this.flags | this.pending) & ~this.valueKey
    }
    this.pending = 0
    if (character === '"') this.token = this.depth === 1 ? '' : null
    else if (character === '{' || character === '[') this.depth++
    else if (character === '}' || character === ']') {
      this.depth--
      if (this.depth === 0 && character !== '}') this.singleRoot = false
    }
  }

  isDiagnostic(rawSetting: boolean): boolean {
    if (this.tail !== '}' && this.tail !== '}```') return false
    if (rawSetting) return true
    if (!this.singleRoot || this.depth !== 0) return false
    return (this.flags & (CONTEXT | SETTING)) !== 0 || (this.flags & EVIDENCE) === EVIDENCE ||
      ((this.flags & TARGET) !== 0 && (this.flags & ANDROID_TRUE_KEYS) !== 0)
  }
}

function decodeToken(token: string | null): string | undefined {
  if (token === null) return undefined
  if (!token.includes('\\')) return token
  try {
    return JSON.parse(`"${token}"`) as string
  } catch {
    return undefined
  }
}

// Retain an overlapping start when a warning-like prefix fails mid-match.
function prefixFallbacks(pattern: string): number[] {
  const fallbacks = [0]
  for (let index = 1, length = 0; index < pattern.length; index++) {
    while (length && pattern[index] !== pattern[length]) length = fallbacks[length - 1]
    if (pattern[index] === pattern[length]) length++
    fallbacks.push(length)
  }
  return fallbacks
}
