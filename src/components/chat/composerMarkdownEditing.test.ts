import { applyComposerMarkdownAction } from './composerMarkdownEditing'

const MarkdownIt = require('markdown-it')

describe('applyComposerMarkdownAction', () => {
  it('adds, normalizes, then removes unordered prefixes on selected lines', () => {
    const source = 'alpha\r\n* beta\r\n🙂 gamma'
    const added = applyComposerMarkdownAction(
      source,
      { start: 0, end: source.length },
      'unordered-list',
    )
    expect(added.text).toBe('- alpha\r\n- beta\r\n- 🙂 gamma')
    expect(added.selection).toEqual({ start: 2, end: added.text.length })

    const removed = applyComposerMarkdownAction(
      added.text,
      { start: 0, end: added.text.length },
      'unordered-list',
    )
    expect(removed.text).toBe('alpha\r\nbeta\r\n🙂 gamma')
  })

  it('numbers every selected line and keeps LF', () => {
    const result = applyComposerMarkdownAction(
      'one\ntwo\nthree',
      { start: 0, end: 7 },
      'ordered-list',
    )
    expect(result.text).toBe('1. one\n2. two\nthree')
    expect(result.selection.end).toBe('1. one\n2. two'.length)
  })

  it('removes ordered prefixes when every selected line is already numbered', () => {
    const source = '1. one\n2. two'
    const result = applyComposerMarkdownAction(
      source,
      { start: 0, end: source.length },
      'ordered-list',
    )
    expect(result.text).toBe('one\ntwo')
  })

  it.each([
    ['inside the marker', 9],
    ['at the content boundary', 10],
  ])('keeps the selection before the next item when removing list prefixes ends %s', (_label, end) => {
    const result = applyComposerMarkdownAction(
      '- alpha\n- beta',
      { start: 0, end },
      'unordered-list',
    )

    expect(result.text).toBe('alpha\nbeta')
    expect(result.selection).toEqual({ start: 0, end: 6 })
    expect(result.text.slice(result.selection.start, result.selection.end)).toBe('alpha\n')
  })

  it('accumulates earlier removals when a quote selection ends inside the third marker', () => {
    const source = '  > alpha\r\n\t> beta\r\n> gamma'
    const result = applyComposerMarkdownAction(
      source,
      { start: 0, end: source.indexOf('> gamma') + 1 },
      'quote',
    )

    expect(result.text).toBe('  alpha\r\n\tbeta\r\ngamma')
    expect(result.text.slice(result.selection.start, result.selection.end)).toBe('  alpha\r\n\tbeta\r\n')
  })

  it('keeps the selected marker boundary when converting numbered items to bullets', () => {
    const result = applyComposerMarkdownAction(
      '1. alpha\n20. beta',
      { start: 0, end: 12 },
      'unordered-list',
    )

    expect(result.text).toBe('- alpha\n- beta')
    expect(result.selection).toEqual({ start: 2, end: 10 })
    expect(result.text.slice(result.selection.start, result.selection.end)).toBe('alpha\n- ')
  })

  it('accumulates added prefixes when a selection ends inside an existing quote marker', () => {
    const result = applyComposerMarkdownAction(
      'alpha\n> beta',
      { start: 0, end: 7 },
      'quote',
    )

    expect(result.text).toBe('> alpha\n> beta')
    expect(result.selection).toEqual({ start: 2, end: 10 })
    expect(result.text.slice(result.selection.start, result.selection.end)).toBe('alpha\n> ')
  })

  it('formats a long CRLF draft without changing its neighbors or selection boundaries', () => {
    const before = 'Before\r\n'
    const after = '\r\nAfter'
    const body = Array(6_000).fill('中🙂').join('\r\n')
    const formatted = Array(6_000).fill('> 中🙂').join('\r\n')
    const source = before + body + after
    const selection = { start: before.length, end: before.length + body.length }
    const result = applyComposerMarkdownAction(source, selection, 'quote')

    expect(result.text).toBe(before + formatted + after)
    expect(result.selection).toEqual({ start: before.length + 2, end: before.length + formatted.length })
    const restored = applyComposerMarkdownAction(result.text, result.selection, 'quote')
    expect(restored).toEqual({ text: source, selection })
  })

  it('toggles quote on the cursor line without touching neighbors', () => {
    const quoted = applyComposerMarkdownAction(
      'first\n中🙂文\nlast',
      { start: 9, end: 9 },
      'quote',
    )
    expect(quoted.text).toBe('first\n> 中🙂文\nlast')
    expect(quoted.selection).toEqual({ start: 11, end: 11 })

    const unquoted = applyComposerMarkdownAction(
      quoted.text,
      quoted.selection,
      'quote',
    )
    expect(unquoted.text).toBe('first\n中🙂文\nlast')
  })

  it('wraps a selection in fences and preserves its selection', () => {
    const source = '前🙂\nconst x = 1\n后'
    const start = source.indexOf('const')
    const end = start + 'const x = 1'.length
    const result = applyComposerMarkdownAction(source, { start, end }, 'code-block')
    expect(result.text).toBe('前🙂\n```\nconst x = 1\n```\n后')
    expect(result.text.slice(result.selection.start, result.selection.end)).toBe('const x = 1')
  })

  it.each([
    { name: 'a complete nested fence', newline: '\n', body: '```ts\nconst x = 1\n```\nKeep this literal' },
    { name: 'longer indented closing markers', newline: '\n', body: 'example\n  `````\nKeep this literal' },
    { name: 'nested fences with CRLF', newline: '\r\n', body: '```\r\n中🙂文\r\n```\r\nKeep this literal' },
  ])('keeps $name inside one code block without consuming neighboring text', ({ newline, body }) => {
    const before = 'Before' + newline
    const source = before + body + newline + 'After'
    const result = applyComposerMarkdownAction(
      source,
      { start: before.length, end: before.length + body.length },
      'code-block',
    )
    const tokens: { type: string; content: string }[] = new MarkdownIt().parse(result.text, {})
    const codeBlocks = tokens.filter(token => token.type === 'fence')

    expect(result.text.slice(result.selection.start, result.selection.end)).toBe(body)
    expect(codeBlocks).toHaveLength(1)
    expect(codeBlocks[0].content).toBe(body.replace(/\r\n?/g, '\n') + '\n')
    expect(tokens.filter(token => token.type === 'inline').map(token => token.content)).toEqual(['Before', 'After'])
  })

  it('wraps long drafts containing many separate backtick runs', () => {
    const body = '`x'.repeat(150_000)
    const result = applyComposerMarkdownAction(
      body,
      { start: 0, end: body.length },
      'code-block',
    )

    expect(result.text).toBe('```\n' + body + '\n```')
    expect(result.text.slice(result.selection.start, result.selection.end)).toBe(body)
  })

  it('inserts paired fences at a collapsed cursor', () => {
    const result = applyComposerMarkdownAction('before', { start: 6, end: 6 }, 'code-block')
    expect(result.text).toBe('before\n```\n\n```')
    expect(result.selection).toEqual({ start: 11, end: 11 })
  })

  it('clamps malformed selections to the transformed text', () => {
    const result = applyComposerMarkdownAction('a', { start: -5, end: 99 }, 'quote')
    expect(result.text).toBe('> a')
    expect(result.selection.start).toBeGreaterThanOrEqual(0)
    expect(result.selection.end).toBeLessThanOrEqual(result.text.length)
  })
})
