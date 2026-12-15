const THINKING_TAGS = new Set(['think', 'thinking', 'thought', 'reasoning'])
const TOOL_TAGS = new Set(['tool_call', 'islemind_mcp_call', 'islemind_tool_call', 'islemind_delegate'])
const HIDDEN_TAGS = new Set([...THINKING_TAGS, ...TOOL_TAGS])
const WORD_CHAR = /[a-z0-9_]/i
const MAX_NAME_LENGTH = 'islemind_tool_call'.length
const SPACE = /\s/

export function stripPrivateProtocolText(text: string): string {
  const visible = projectVisibleProtocolText(text)
  return typeof visible === 'string' ? visible : visible.slice(0, visible.length)
}

export function projectVisibleProtocolText(text: string): string | VisibleProtocolText {
  if (!text.includes('<')) return text
  const scan = scanVisibleProtocolText(text)
  let result = scan.next()
  while (!result.done) result = scan.next()
  return result.value
}

interface VisibleProtocolText {
  readonly length: number
  slice(start: number, end: number): string
  charCodeAt(index: number): number
  rawIndexAt(index: number): number
}

type Range = { start: number; end: number } // Raw start and exclusive logical end.

/** Project visible ranges without copying private bodies; yield between chunks when requested. */
export function* scanVisibleProtocolText(text: string, chunkSize = text.length || 1): Generator<void, string | VisibleProtocolText> {
  const ranges: Range[] = []
  const hidden: string[] = []
  let length = 0
  let visibleStart = 0
  let tag: TagProbe | undefined

  function keep(end: number) {
    if (end > visibleStart) {
      length += end - visibleStart
      ranges.push({ start: visibleStart, end: length })
    }
  }

  for (let start = 0; start < text.length;) {
    const end = Math.min(text.length, start + chunkSize)
    const chunk = text.slice(start, end)
    for (let index = 0; index < chunk.length; index++) {
      if (!tag) {
        index = chunk.indexOf('<', index)
        if (index < 0) break
        tag = new TagProbe(start + index)
        continue
      }
      const character = chunk[index]
      const result = tag.read(character)
      if (result === 'pending') continue
      // No supported transcript parser can separate public text from a channel envelope.
      if (result === 'channel') return ''
      if (result === 'tag') {
        if (!hidden.length) keep(tag.start)
        if (!tag.closing) hidden.push(tag.name)
        else if (hidden.at(-1) === tag.name) hidden.pop()
        if (!hidden.length) visibleStart = start + index + 1
      }
      tag = result === 'invalid' && character === '<' ? new TagProbe(start + index) : undefined
    }
    if (end < text.length) yield
    start = end
  }

  if (!hidden.length) keep(tag?.unfinishedOpening ? tag.start : text.length)
  return length === text.length ? text : length ? new VisibleText(text, ranges, length) : ''
}

class TagProbe {
  name = ''
  closing = false
  private tail = false
  private spaceBeforeName = false
  private quote: '"' | "'" | undefined

  constructor(readonly start: number) {}

  get unfinishedOpening() {
    return !this.closing && HIDDEN_TAGS.has(this.name)
  }

  read(character: string): 'pending' | 'tag' | 'channel' | 'invalid' {
    if (this.tail) {
      return this.readTail(character)
    }
    if (!this.name) {
      if (SPACE.test(character)) {
        this.spaceBeforeName = true
        return 'pending'
      }
      if (!this.closing && character === '/') {
        if (this.spaceBeforeName) return 'invalid'
        this.closing = true
        return 'pending'
      }
    }
    if (WORD_CHAR.test(character) || (character === '|' && (!this.name || this.name.startsWith('|')))) {
      if (this.name.length === MAX_NAME_LENGTH) return 'invalid'
      this.name += character.toLowerCase()
      return 'pending'
    }
    if (!this.closing && this.name === '|channel|' && character === '>') return 'channel'
    if (!HIDDEN_TAGS.has(this.name)) return 'invalid'
    // Thinking closes must start immediately after `</`; only tools permit a gap.
    if (this.closing && this.spaceBeforeName && !TOOL_TAGS.has(this.name)) return 'invalid'
    // The Chat guard accepts punctuation after a known opening name (a word boundary).
    this.tail = true
    return this.readTail(character)
  }

  private readTail(character: string): 'pending' | 'tag' | 'invalid' {
    if (this.closing) return character === '>' ? 'tag' : SPACE.test(character) ? 'pending' : 'invalid'
    if (this.quote) {
      if (character === this.quote) this.quote = undefined
      return 'pending'
    }
    if (character === '>') return 'tag'
    if (character === '"' || character === "'") this.quote = character
    return 'pending'
  }
}

class VisibleText implements VisibleProtocolText {
  constructor(private readonly text: string, private readonly ranges: readonly Range[], readonly length: number) {}

  slice(start: number, end: number): string {
    const parts: string[] = []
    for (let index = this.rangeIndex(start); start < end && index < this.ranges.length; index++) {
      const { start: rawStart, end: logicalEnd } = this.ranges[index]
      const from = rawStart + start - (this.ranges[index - 1]?.end ?? 0)
      const next = Math.min(end, logicalEnd)
      parts.push(this.text.slice(from, from + next - start))
      start = next
    }
    return parts.join('')
  }

  charCodeAt(index: number): number {
    if (index < 0 || index >= this.length) return NaN
    return this.text.charCodeAt(this.rawIndexAt(index))
  }

  rawIndexAt(index: number): number {
    const range = this.rangeIndex(index)
    return this.ranges[range].start + index - (this.ranges[range - 1]?.end ?? 0)
  }

  private rangeIndex(offset: number): number {
    let low = 0
    let high = this.ranges.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (this.ranges[mid].end <= offset) low = mid + 1
      else high = mid
    }
    return low
  }
}
