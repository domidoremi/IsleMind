import { createInstance, type TFunction } from 'i18next'

import en from '@/i18n/resources/en.json'
import ja from '@/i18n/resources/ja.json'
import zhCN from '@/i18n/resources/zh-CN.json'
import { DOCUMENT_BODY_LIMIT } from '@/modules/documents'
import type { Message } from '@/types/chatContracts'

import {
  buildQuotedMessageDraft, buildSelectedMessagesExportFileName, formatSelectedMessagesForDocument, formatSelectedMessagesForExport,
} from './messageSelectionFormatting'

const MarkdownIt = require('markdown-it')
const i18n = createInstance()
let t: TFunction

interface ExportBlock {
  type: string
  tag: string
  content: string
}

const message: Message = {
  id: 'answer', role: 'assistant', timestamp: 1788854500366, status: 'done',
  content: 'Legacy content', responseText: '  Answer [1].  ',
  citations: [
    { id: 'policy-1', type: 'knowledge', title: 'Atlas pilot policy', excerpt: 'private excerpt', documentId: 'private-document', sourceUri: 'file:///private/policy.md' },
    { id: 'policy-2', type: 'knowledge', title: 'Atlas pilot policy', chunkId: 'private-chunk', headingPath: ['private heading'] },
  ],
}

beforeAll(async () => {
  t = await i18n.init({ lng: 'en', resources: { en: { translation: en }, ja: { translation: ja }, 'zh-CN': { translation: zhCN } } })
})

it.each((['user', 'assistant'] as const).flatMap(role => [
  { role, name: 'pair crosses the cut', prefixLength: 5999, tail: '\u{1F30A}tail', includeEmoji: false, truncated: true },
  { role, name: 'pair fits before the cut', prefixLength: 5998, tail: '\u{1F30A}tail', includeEmoji: true, truncated: true },
  { role, name: 'pair follows the cut', prefixLength: 6000, tail: '\u{1F30A}tail', includeEmoji: false, truncated: true },
  { role, name: 'pair ends the exact limit', prefixLength: 5998, tail: '\u{1F30A}', includeEmoji: true, truncated: false },
]))('quotes intact Unicode within the existing draft limit for $role when $name', ({ role, prefixLength, tail, includeEmoji, truncated }) => {
  const prefix = '中'.repeat(prefixLength)
  const body = prefix + tail
  const original: Message = { ...message, role, content: body, responseText: role === 'assistant' ? body : undefined, citations: undefined }
  const before = JSON.stringify(original)
  const roleLabel = t(role === 'user' ? 'messageBubble.roleUser' : 'messageBubble.roleAssistant')
  const quoted = `> ${prefix}${includeEmoji ? '\u{1F30A}' : ''}${truncated ? '\n> \n> …' : ''}`
  const expected = `${t('messageBubble.quoteDraftHeader', { role: roleLabel })}\n${quoted}\n\n`
  const actual = buildQuotedMessageDraft(original, t)
  expect({ matches: actual === expected, length: actual.length, tail: actual.slice(-18) })
    .toEqual({ matches: true, length: expected.length, tail: expected.slice(-18) })
  expect(JSON.stringify(original)).toBe(before)
})

it('keeps the export filename within its directory when a restored conversation ID is used', () => {
  expect(buildSelectedMessagesExportFileName(' / ', 'imported/2026')).toBe('imported-2026-messages.md')
  expect(buildSelectedMessagesExportFileName(undefined, '::::::::')).toBe('conversation-messages.md')
})

it.each(['会话笔记', '会話のメモ', 'Cafe\u0301', '\u{10400}notes'])('keeps the readable %s title in the export filename', title => {
  expect(buildSelectedMessagesExportFileName(title, 'chat')).toBe(`${title}-messages.md`)
})

it('preserves readable title parts while replacing filename and URI separators', () => {
  expect(buildSelectedMessagesExportFileName('会话/笔记?一#二%三', 'chat')).toBe('会话-笔记-一-二-三-messages.md')
  expect(buildSelectedMessagesExportFileName(undefined, '会话/2026')).toBe('会话-2026-messages.md')
})

it.each(['title', 'id'] as const)('keeps a long restored conversation %s within the filename component limit', field => {
  const longPart = 'Archived-notes-'.repeat(30)
  const name = buildSelectedMessagesExportFileName(field === 'title' ? longPart : undefined, field === 'id' ? longPart : 'chat')
  expect(name.length).toBeLessThanOrEqual(255)
  expect(name).toMatch(/^Archived-notes-.*-messages\.md$/)
})

it.each([
  { title: '中'.repeat(100), expected: '中'.repeat(80) },
  { title: `${'中'.repeat(79)}\u{20000}余下`, expected: '中'.repeat(79) },
  { title: `${'中'.repeat(78)}\u{20000}余下`, expected: `${'中'.repeat(78)}\u{20000}` },
])('bounds a long Unicode filename without splitting its final character', ({ title, expected }) => {
  const name = buildSelectedMessagesExportFileName(title, 'chat')
  expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255)
  expect(name.endsWith('-messages.md')).toBe(true)
  expect(name).toBe(`${expected}-messages.md`)
})

it('keeps ordinary Copy formatting, response precedence and empty-response behavior unchanged', () => {
  const expected = `## 1. Assistant · ${new Date(message.timestamp).toLocaleString()}\n\nAnswer [1].`
  expect(formatSelectedMessagesForExport([message], t)).toBe(expected)
  expect(formatSelectedMessagesForExport([{ ...message, citations: [] }], t, { includeSources: true })).toBe(expected)
  expect(formatSelectedMessagesForExport([{ ...message, responseText: '' }], t)).toContain(t('messageBubble.emptyResponse'))
  expect(formatSelectedMessagesForExport([], t, { includeSources: true })).toBe('')
  expect(formatSelectedMessagesForDocument([], t)).toBe('')
})

describe('attachment names in selected-message transcripts', () => {
  const question: Message = {
    ...message, id: 'question', role: 'user', content: '', responseText: undefined, citations: undefined,
    attachments: [
      { id: 'pdf', type: 'pdf', name: '年度资料.pdf', mimeType: 'application/pdf', size: 18, uri: 'file:///local-only/report.pdf', base64: 'private-file-bytes' },
      { id: 'snapshot', type: 'text', name: 'Meeting `notes`', mimeType: 'text/plain', size: 20, uri: '', textSnapshot: {
        schema: 'islemind.document-attachment.v1', documentId: 'private-document-id', revision: 'private-revision',
        title: 'Meeting `notes`', text: 'Private snapshot body', updatedAt: 1,
      } },
      { id: 'second-pdf', type: 'pdf', name: '年度资料.pdf', mimeType: 'application/pdf', size: 25, uri: 'https://example.com/private-file' },
    ],
  }

  it('saves the same visible Markdown as Copy without captured sources or attachment contents', () => {
    const translate = i18n.getFixedT('ja')
    const messages = [question, { ...message, responseText: '<think>Private thought</think>Public answer [1].' }]
    const before = JSON.stringify(messages)
    const text = formatSelectedMessagesForDocument(messages, translate, 'ja')
    expect(text).toBe(formatSelectedMessagesForExport(messages, translate, { language: 'ja' }))
    expect(text).toContain('年度资料.pdf')
    expect(text).toContain('Meeting `notes`')
    expect(text).toContain('Public answer [1].')
    expect(text).not.toMatch(/private|local-only|Atlas pilot policy|Legacy content/i)
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('counts headings, separators and attachment labels in the document limit without truncating Copy', () => {
    const last: Message = { ...message, role: 'user', content: 'x', responseText: undefined }
    const extra = DOCUMENT_BODY_LIMIT - formatSelectedMessagesForExport([question, last], t).length
    last.content += '文'.repeat(extra - 2) + '🌊'
    const messages = [question, last]
    const exact = formatSelectedMessagesForDocument(messages, t)
    expect(exact).toHaveLength(DOCUMENT_BODY_LIMIT)
    expect(exact).toBe(formatSelectedMessagesForExport(messages, t))

    last.content += '!'
    expect(formatSelectedMessagesForDocument(messages, t)).toBeUndefined()
    expect(formatSelectedMessagesForExport(messages, t)).toHaveLength(DOCUMENT_BODY_LIMIT + 1)
  })

  it('stops reading subsequent messages as soon as the document is too long', () => {
    const messages: Message[] = [{ ...question, content: 'x'.repeat(DOCUMENT_BODY_LIMIT) }]
    Object.defineProperty(messages, 1, { get() { throw new Error('Unexpected later message read') } })
    expect(formatSelectedMessagesForDocument(messages, t)).toBeUndefined()
  })

  it.each([false, true])('retains names in order without file contents or handles (sources=%s)', includeSources => {
    const before = JSON.stringify(question)
    const text = formatSelectedMessagesForExport([question], t, { includeSources })
    expect(text).toContain('### Attachments')
    expect(text).toContain(t('messageBubble.exportAttachmentsNotice'))
    expect(text).toContain('- ` 年度资料.pdf `\n- `` Meeting `notes` ``\n- ` 年度资料.pdf `')
    expect(text).not.toContain(t('messageBubble.emptyResponse'))
    expect(text).not.toMatch(/private-file|local-only|Private snapshot|private-document|private-revision/)
    expect(JSON.stringify(question)).toBe(before)
    const html = new MarkdownIt().render(text)
    expect(html).toContain('<code>Meeting `notes`</code>')
  })

  it('closes an unfinished message fence before its attachment list', () => {
    const text = formatSelectedMessagesForExport([{ ...question, content: '```text\nPlease review this file.' }], t)
    expect(text).toContain('Please review this file.\n```\n\n### Attachments')
    const blocks: ExportBlock[] = new MarkdownIt().parse(text, {})
    expect(blocks.find(block => block.type === 'fence')?.content).toBe('Please review this file.\n')
    expect(blocks.some(block => block.type === 'inline' && block.content === 'Attachments')).toBe(true)
  })

  it('keeps written text, attachment names and optional sources with their original message', () => {
    const source: Message = { ...question, content: 'Please compare these documents.', citations: message.citations }
    const copy = formatSelectedMessagesForExport([source, { ...message, id: 'next', citations: undefined }], t)
    const exported = formatSelectedMessagesForExport([source, { ...message, id: 'next', citations: undefined }], t, { includeSources: true })
    for (const text of [copy, exported]) {
      const [first, second] = text.split('\n\n---\n\n')
      expect(first).toContain('Please compare these documents.\n\n### Attachments')
      expect(first).toContain('Meeting `notes`')
      expect(second).toContain('Answer [1].')
      expect(second).not.toContain('Attachments')
    }
    expect(copy).not.toContain('Atlas pilot policy')
    expect(exported).toContain('- ` 年度资料.pdf `\n\n### Captured sources for this message')
  })

  it('ignores empty names and uncaptured composer selections', () => {
    const uncaptured: Message = { ...question, attachments: [
      { ...question.attachments![0], name: '   ' },
      { ...question.attachments![0], name: 'Unsent document choice', savedDocumentId: 'not-captured' },
    ] }
    const text = formatSelectedMessagesForExport([uncaptured], t)
    expect(text).toContain(t('messageBubble.emptyResponse'))
    expect(text).not.toContain('Unsent document choice')
    expect(text).not.toContain(t('messageBubble.exportAttachmentsTitle'))
  })

  it.each(['en', 'ja', 'zh-CN'])('explains the metadata-only attachment list in %s', language => {
    const translate = i18n.getFixedT(language)
    const text = formatSelectedMessagesForExport([question], translate, { language })
    for (const key of ['exportAttachmentsTitle', 'exportAttachmentsNotice']) {
      expect(text).toContain(translate(`messageBubble.${key}`))
      expect(translate(`messageBubble.${key}`)).not.toBe(`messageBubble.${key}`)
    }
  })
})

it.each(['en', 'ja', 'zh-CN'])('formats selected-message dates in the requested %s application language', language => {
  const before = JSON.stringify(message)
  const translate = i18n.getFixedT(language)
  const options = { language }
  const expected = `## 1. ${translate('messageBubble.roleAssistant')} · ${new Date(message.timestamp).toLocaleString(language)}\n\nAnswer [1].`
  expect(formatSelectedMessagesForExport([message], translate, options)).toBe(expected)
  expect(JSON.stringify(message)).toBe(before)
})

it.each([8_640_000_000_000_001, -8_640_000_000_000_001])('keeps readable copy and export text for a historical out-of-range timestamp %s', timestamp => {
  const retained = { ...message, timestamp, citations: undefined }
  const original = JSON.stringify(retained)
  const expected = '## 1. Assistant · —\n\nAnswer [1].'
  expect(formatSelectedMessagesForExport([retained], t, { language: 'en' })).toBe(expected)
  expect(formatSelectedMessagesForExport([retained], t, { language: 'en', includeSources: true })).toBe(expected)
  expect(JSON.stringify(retained)).toBe(original)
})

it('quotes the public assistant answer but keeps protocol code written by the user verbatim', () => {
  const internal = '<THINK>Private outer <think>Private inner</THINK> Private tail</think>'
  const assistant = { ...message, responseText: `${internal}\nAnswer [1].` }
  const legacy = { ...message, responseText: undefined, content: `${internal}\nLegacy answer.` }
  const user: Message = { ...message, role: 'user', responseText: undefined, content: '```xml\n<think>Literal user example</think>\n```' }
  const before = JSON.stringify([assistant, legacy, user])
  expect(buildQuotedMessageDraft(assistant, t)).toBe('Quote Assistant:\n> Answer [1].\n\n')
  expect(buildQuotedMessageDraft(legacy, t)).toBe('Quote Assistant:\n> Legacy answer.\n\n')
  expect(buildQuotedMessageDraft(user, t)).toBe('Quote User:\n> ```xml\n> <think>Literal user example</think>\n> ```\n\n')
  expect(JSON.stringify([assistant, legacy, user])).toBe(before)
})

it('keeps each message’s captured order, including repeated titles, without global reference definitions or private source bodies', () => {
  const messages: Message[] = [message, { ...message, id: 'second', citations: [{ id: 'other', type: 'memory', title: 'Another source', excerpt: 'private memory' }] }]
  const before = JSON.stringify(messages)
  const text = formatSelectedMessagesForExport(messages, t, { includeSources: true })
  const parts = text.split('\n\n---\n\n')
  expect(parts).toHaveLength(2)
  expect(parts[0]).toContain('- \\[1\\] ` Atlas pilot policy ` — Local knowledge')
  expect(parts[0]).toContain('- \\[2\\] ` Atlas pilot policy ` — Local knowledge')
  expect(parts[0]).not.toContain('Another source')
  expect(parts[1]).toContain('- \\[1\\] ` Another source ` — Long-term memory')
  expect(parts[1]).not.toContain('Atlas pilot policy')
  expect(text).not.toContain('private')
  expect(text).not.toMatch(/^\[\d+\]:/m)
  expect(text.match(/Answer \[1\]\./g)).toHaveLength(2)
  expect(text).toContain(t('messageBubble.exportSourcesNotice'))
  expect(JSON.stringify(messages)).toBe(before)
})

it('keeps hostile Markdown, raw HTML and auto-linkable titles inert in the installed renderer', () => {
  const citation = {
    id: 'web', type: 'web' as const,
    title: '`[click](https://should-not-load.invalid)`` ![image](https://should-not-load.invalid/image) <img src=x> https://should-not-load.invalid\n# Heading token=fixture-only-value',
    url: 'https://example.com/a(b)?x=<tag>&n=2',
  }
  const text = formatSelectedMessagesForExport([{ ...message, citations: [citation] }], t, { includeSources: true })
  const html = new MarkdownIt({ html: true, linkify: true }).render(text)
  expect(html.match(/<a /g)).toHaveLength(1)
  expect(html).toContain('href="https://example.com/a(b)?x=%3Ctag%3E&amp;n=2"')
  expect(html).toContain('<code>')
  expect(html).toContain('&lt;img src=x&gt;')
  expect(html).not.toMatch(/<img|<h1>|fixture-only-value/)
  expect(html).toContain('[redacted]')
})

it('only adds permitted explicit URLs, not credential links, local URIs or sourceUri fallbacks', () => {
  for (const url of ['file:///private/source.md', 'javascript:alert(1)', 'https://user:fixture@example.com', 'https://example.com/?access_token=fixture', 'https://example.com/?%61pi-key=fixture', 'https://example.com/#token=fixture']) {
    const text = formatSelectedMessagesForExport([{ ...message, citations: [{ id: 'source', type: 'web', title: 'Reference', url }] }], t, { includeSources: true })
    expect(text).not.toContain(url)
    expect(text).toContain(t('messageBubble.exportSourceNoLink'))
  }
  const text = formatSelectedMessagesForExport([{ ...message, citations: [{ id: 'source', type: 'knowledge', title: '', sourceUri: 'https://example.com/private-import' }] }], t, { includeSources: true })
  expect(text).not.toContain('private-import')
  expect(text).toContain(t('source.capturedCitation'))
})

it('provides source disclosure and fallback labels in every supported language', () => {
  for (const language of ['en', 'ja', 'zh-CN']) {
    const localT = i18n.getFixedT(language)
    const text = formatSelectedMessagesForExport([message], localT, { includeSources: true })
    for (const key of ['exportSourcesTitle', 'exportSourcesNotice', 'exportSourceNoLink']) {
      expect(text).toContain(localT(`messageBubble.${key}`))
      expect(localT(`messageBubble.${key}`)).not.toBe(`messageBubble.${key}`)
    }
    expect(localT('messageBubble.exportSourcesConfirmMessage')).not.toBe('messageBubble.exportSourcesConfirmMessage')
  }
})

describe('message boundaries after unfinished code fences', () => {
  const parser = new MarkdownIt()
  const following: Message = { id: 'following', role: 'assistant', timestamp: 1788854500366, status: 'done', content: 'Following answer.' }
  const retainedMessage = (content: string): Message => ({ ...message, role: 'user', content, responseText: undefined, citations: undefined })
  const blocks = (text: string): ExportBlock[] => parser.parse(text, {})

  it.each([
    ['backticks', '```js\nconst value = 1'],
    ['tildes', '~~~text\nFirst code'],
    ['long fence', '`````markdown\n```\nFirst code'],
    ['opening only', '```'],
    ['opening with info only', '~~~text'],
    ['a new opening after a closed block', '```text\nEarlier code\n```\n\n```js'],
    ['short closing', '````js\nFirst code\n```'],
    ['other closing character', '```js\nFirst code\n~~~'],
    ['closing with text', '```js\nFirst code\n``` extra'],
    ['four-space closing', '```js\nFirst code\n    ```'],
    ['non-ASCII closing indentation', '```js\nFirst code\n\u00a0```'],
  ])('keeps the next message outside %s', (_label, content) => {
    const messages = [retainedMessage(content), following]
    const before = JSON.stringify(messages)
    const text = formatSelectedMessagesForExport(messages, t)
    const tokens = blocks(text)
    expect(tokens.filter(token => token.type === 'heading_open' && token.tag === 'h2')).toHaveLength(2)
    expect(tokens.find(token => token.type === 'fence')?.content).not.toContain('Following answer.')
    expect(tokens.some(token => token.type === 'inline' && token.content === 'Following answer.')).toBe(true)
    expect(text).toContain(content)
    expect(JSON.stringify(messages)).toBe(before)
  })

  it.each(['\n', '\r\n', '\r'])('keeps original body line breaks %j while separating source notes and the next message', separator => {
    const content = ['Introduction.', '', '   ~~~~text', 'First code'].join(separator)
    const original = { ...retainedMessage(content), citations: message.citations }
    const text = formatSelectedMessagesForExport([original, following], t, { includeSources: true })
    const tokens = blocks(text)
    expect(tokens.filter(token => token.type === 'heading_open' && token.tag === 'h2')).toHaveLength(2)
    expect(tokens.filter(token => token.type === 'heading_open' && token.tag === 'h3')).toHaveLength(1)
    expect(tokens.find(token => token.type === 'fence')?.content).toBe('First code\n')
    expect(text).toContain(content)
  })

  it.each(['```', '~~~'])('separates the source section of the final message after %s', fence => {
    const content = fence + 'text\nFirst code'
    const original = { ...retainedMessage(content), citations: message.citations }
    const text = formatSelectedMessagesForExport([original], t, { includeSources: true })
    const tokens = blocks(text)
    expect(tokens.filter(token => token.type === 'heading_open' && token.tag === 'h3')).toHaveLength(1)
    expect(tokens.find(token => token.type === 'fence')?.content).toBe('First code\n')
    expect(tokens.some(token => token.type === 'inline' && token.content === t('messageBubble.exportSourcesTitle'))).toBe(true)
  })

  it.each([
    '```js\nFirst code\n```',
    '~~~text\nFirst code\n~~~~~',
    '```js\nFirst code\n  ```\t',
    '> ```js\n> First code',
    '- ```js\n  First code',
    'Paragraph.\n\n    ```\n    First code',
    '```bad`info\nNot a fence.',
    'Ordinary text with `inline code`.',
  ])('preserves bodies that already end before the next message: %j', content => {
    const text = formatSelectedMessagesForExport([retainedMessage(content), following], t)
    expect(text).toContain('\n\n' + content.trim() + '\n\n---\n\n')
    expect(blocks(text).filter(token => token.type === 'heading_open' && token.tag === 'h2')).toHaveLength(2)
  })

  it.each([{}, { includeSources: false }, { includeSources: true }])('keeps an unfinished final body without sources unchanged: %j', options => {
    const content = '```js\nFirst code'
    const text = formatSelectedMessagesForExport([retainedMessage(content)], t, options)
    expect(text.endsWith('\n\n' + content)).toBe(true)
  })
})
