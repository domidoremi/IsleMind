import type { Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { st } from '@/i18n/service'
import { getModelConfig } from '@/types/modelCatalog'
import { normalizeSearchText } from '@/utils/text'
import { createHistoryConversationScanner, scanConversationMessageMatches } from './historySearch'
import { createHistorySearchScheduler } from './historySearchScheduler'

function thread(messages: Message[], title = 'Project notes'): Conversation {
  return {
    id: 'search-fixture', title, providerId: null, model: null, systemPrompt: '',
    temperature: 0.7, maxTokens: 512, createdAt: 1, updatedAt: 2, messages,
  }
}

function assistant(content: string, responseText?: string): Message {
  return { id: 'answer', role: 'assistant', content, responseText, status: 'done', timestamp: 2 }
}

function search(conversation: Conversation, query: string) {
  return collect(createHistoryConversationScanner(normalizeSearchText(query), new Map(), st)([conversation]))
}

function collect<Result>(scan: Generator<void, Result>) {
  let yields = 0
  let step = scan.next()
  while (!step.done) {
    yields++
    step = scan.next()
  }
  return { results: step.value, yields }
}

function documentMessage(title: string, text: string): Message {
  return {
    ...assistant('Please review the attached source'), id: 'sent/source?draft', role: 'user',
    attachments: [{ id: 'saved-document:source', type: 'text', uri: '', name: title, mimeType: 'text/plain', size: text.length,
      textSnapshot: { schema: 'islemind.document-attachment.v1', documentId: 'source', revision: 'captured-revision',
        title, text, updatedAt: 1 } }],
  }
}

describe('in-conversation message search', () => {
  it('keeps the first visible match per message in input order, including retained reply versions', () => {
    const source = documentMessage('Harbor lamp', 'Another harbor lamp')
    const file = { id: 'file', type: 'pdf' as const, name: 'Harbor Lamp.pdf', uri: '', mimeType: 'application/pdf', size: 12 }
    const messages = [
      { ...source, id: 'body', content: 'First harbor\n  LAMP note' },
      { ...source, id: 'title' },
      { ...documentMessage('Log', 'Check the harbor lamp'), id: 'snapshot' },
      { ...source, id: 'file', attachments: [file] },
      { ...assistant('Stored draft', 'Harbor lamp'), id: 'initial' },
      { ...assistant('Revised harbor lamp answer'), id: 'revision', answerVersionOf: 'initial' },
      ...Array.from({ length: 8 }, (_, index) => ({ ...assistant('Unrelated'), id: `recent-${index}` })),
    ]
    const scan = scanConversationMessageMatches(messages, normalizeSearchText(' Harbor  lamp '), st)
    expect(collect(scan).results).toEqual([
      { messageId: 'body', field: 'message', preview: 'First harbor LAMP note' },
      { messageId: 'title', field: 'document', preview: 'Harbor lamp' },
      { messageId: 'snapshot', field: 'document', preview: 'Check the harbor lamp' },
      { messageId: 'file', field: 'attachment', preview: 'Harbor Lamp.pdf' },
      { messageId: 'initial', field: 'message', preview: 'Harbor lamp' },
      { messageId: 'revision', field: 'message', preview: 'Revised harbor lamp answer' },
    ])
  })

  it('excludes private assistant text, unselected content, diagnostics, unsent selections and file data', () => {
    const file = { id: 'file', type: 'text' as const, name: 'Notes', mimeType: 'text/plain', size: 12,
      uri: 'synthetic-location', base64: 'synthetic-bytes' }
    const messages: Message[] = [
      assistant('Public <think>synthetic thought</think> answer'),
      { ...assistant('Synthetic content', 'Selected response'), id: 'selected' },
      { ...assistant('{"contextPrompt":"synthetic diagnostic only"}'), id: 'diagnostic' },
      { ...assistant('See notes'), id: 'sent', role: 'user', attachments: [
        file, { ...file, id: 'live', savedDocumentId: 'selection', name: 'synthetic unsent title' },
      ] },
    ]
    expect(collect(scanConversationMessageMatches(messages, 'synthetic', st)).results).toEqual([])
    expect(collect(scanConversationMessageMatches(messages, 'public answer', st)).results).toEqual([
      { messageId: 'answer', field: 'message', preview: 'Public answer' },
    ])
  })

  it('immediately finishes an empty query without reading messages', () => {
    const messages: Message[] = []
    Object.defineProperty(messages, 0, { get() { throw new Error('Unexpected message read') } })
    expect(scanConversationMessageMatches(messages, '', st).next()).toEqual({ done: true, value: [] })
  })

  it('can cancel within a long message, between attachment names and between short matching messages', async () => {
    const short: Message = { ...assistant('Harbor'), role: 'user' }
    const batches: Message[][] = [
      [{ ...short, content: 'x'.repeat(8192 * 8) }],
      [{ ...short, content: '', attachments: Array.from({ length: 10 }, (_, index) => ({
        id: `file-${index}`, type: 'text', name: 'Notes', mimeType: 'text/plain', size: 12, uri: '',
      })) }],
      Array.from({ length: 10 }, (_, index) => ({ ...short, id: `short-${index}` })),
    ]
    for (const batch of batches) {
      Object.defineProperty(batch, batch.length, { get() { throw new Error('Scanned past cancellation') } })
      const controller = new AbortController()
      const scheduler = createHistorySearchScheduler(controller.signal, { sliceSteps: 2 })
      const pending = scheduler.scan(scanConversationMessageMatches(batch, 'harbor', st))
      controller.abort()
      await expect(pending).resolves.toBeUndefined()
    }
  })
})

describe('sent attachment filenames', () => {
  it.each([
    { type: 'pdf', name: 'Budget Q4.PDF', query: 'budget q4' },
    { type: 'image', name: '設計図😀.png', query: '設計図😀' },
    { type: 'text', name: 'README.Markdown', query: 'readme.markdown' },
    { type: 'document', name: 'Archive data.zip', query: 'archive data' },
  ] as const)('finds $name and addresses its containing message without requiring file bytes', ({ type, name, query }) => {
    const source: Message = { ...assistant('Please review the attached file'), id: 'sent/file?upload', role: 'user',
      attachments: [{ id: 'file-a', type, name, uri: '', mimeType: 'application/octet-stream', size: 42 }] }
    const [match] = search(thread([source]), query).results
    expect(match).toMatchObject({ field: 'attachment', messageId: source.id, preview: name })
    expect(match.conversation).not.toHaveProperty('messages')
  })

  it('matches the visible filename without reading file bytes or locations', () => {
    const attachment = { id: 'file-a', type: 'pdf' as const, name: 'Harbor diagram.pdf', mimeType: 'application/pdf', size: 42,
      get uri(): string { throw new Error('File locations must not be read by filename search') },
      get base64(): string { throw new Error('File bytes must not be read by filename search') },
    }
    const attachments = [attachment]
    const source: Message = { ...assistant('Please review the attached file'), id: 'file-message', role: 'user', attachments }
    expect(search(thread([source]), 'harbor diagram').results).toMatchObject([{
      field: 'attachment', messageId: source.id, preview: attachment.name,
    }])
    expect(source.attachments).toBe(attachments)
  })

  it('keeps one ranked result and prefers a better message or title match', () => {
    const source: Message = { ...assistant('Please review the attached file'), id: 'file-message', role: 'user',
      attachments: [{ id: 'file-a', type: 'pdf', name: 'Annual report.pdf', uri: '', mimeType: 'application/pdf', size: 42 }] }
    const answer = { ...assistant('Annual report'), id: 'answer-message' }
    expect(search(thread([source, answer]), 'annual report').results).toMatchObject([{
      field: 'message', messageId: answer.id, preview: 'Annual report',
    }])
    expect(search(thread([source, answer], 'Annual report'), 'annual report').results).toMatchObject([{
      field: 'title', preview: 'Annual report',
    }])
  })

  it('yields between filenames instead of eagerly walking every attachment in a large legacy message', () => {
    let readLastName = false
    const source: Message = { ...assistant('Please review the attached files'), id: 'file-message', role: 'user',
      attachments: Array.from({ length: 4_000 }, (_, index) => ({
        id: `file-${index}`, type: 'document', uri: '', mimeType: 'application/octet-stream', size: 0,
        get name() {
          if (index !== 3_999) return `Routine-${index}.txt`
          readLastName = true
          return 'Harbor diagram.pdf'
        },
      })),
    }
    const scanner = createHistoryConversationScanner('harbor diagram', new Map(), st)([thread([source])])
    for (let step = 0; step < 10; step++) expect(scanner.next().done).toBe(false)
    expect(readLastName).toBe(false)
    expect(collect(scanner).results).toMatchObject([{ field: 'attachment', messageId: source.id, preview: 'Harbor diagram.pdf' }])
    expect(readLastName).toBe(true)
  })
})

describe('sent document snapshots', () => {
  it.each(['Harbor checklist', 'copper lantern'])('finds the captured title or text (%s) and addresses the containing message', query => {
    const source = documentMessage('Harbor checklist', 'Review the copper\n  LANTERN before departure.')
    const [match] = search(thread([source]), query).results
    expect(match).toMatchObject({ field: 'document', messageId: source.id })
    expect(normalizeSearchText(match.preview)).toContain(normalizeSearchText(query))
    expect(match.conversation).not.toHaveProperty('messages')
    expect(match).not.toHaveProperty('documentId')
  })

  it('searches literal quoted document text without treating it as an assistant private block', () => {
    const source = documentMessage('Markup guide', 'Explain <think>quoted example</think> in the document.')
    expect(search(thread([source]), 'quoted example').results).toMatchObject([{
      field: 'document', messageId: source.id, preview: expect.stringContaining('<think>quoted example</think>'),
    }])
  })

  it('never reads live document selections, attachment transport fields, or image data', () => {
    const source = documentMessage('Captured title', 'Retained source wording')
    const { textSnapshot: _snapshot, ...attachment } = source.attachments![0]
    const live = { ...attachment, savedDocumentId: 'unresolved selection', name: 'unread filename',
      uri: 'unread transport location', base64: 'unread binary data' }
    expect(search(thread([{ ...source, attachments: [live] }]), 'unread').results).toEqual([])
    expect(search(thread([{ ...source, attachments: [live] }]), 'unresolved').results).toEqual([])
  })

  it('keeps one ranked result per conversation and prefers a better ordinary message excerpt', () => {
    const source = documentMessage('Imported notes', 'Read the harbor forecast before departure')
    const better = { ...assistant('Harbor forecast'), id: 'public-answer' }
    expect(search(thread([source, better]), 'harbor forecast').results).toMatchObject([{
      field: 'message', messageId: better.id, preview: 'Harbor forecast',
    }])
    expect(search(thread([source], 'Harbor forecast'), 'harbor forecast').results).toMatchObject([{
      field: 'title', preview: 'Harbor forecast',
    }])
  })

  it('yields through a long captured document and keeps its excerpt bounded', () => {
    const source = documentMessage('Archived source', `${'Routine wording. '.repeat(2500)} Copper lantern inspected.`)
    const { results, yields } = search(thread([source]), 'copper lantern')
    expect(results).toMatchObject([{ field: 'document', messageId: source.id }])
    expect(results[0].preview).toContain('Copper lantern inspected')
    expect(results[0].preview.length).toBeLessThanOrEqual(240)
    expect(yields).toBeGreaterThan(4)
  })
})

it('yields repeatedly within one conversation before reaching a match after thousands of short messages', () => {
  const target = 'Archived wording'
  let reachedTarget = false
  const messages = Array.from({ length: 4_000 }, (_, index): Message => ({
    id: `message-${index}`, role: 'user', status: 'done', timestamp: index,
    get content() {
      // The middle messages are visited newest first, after the first two and last eight.
      if (index !== 2) return 'Routine note'
      reachedTarget = true
      return target
    },
  }))
  const conversation: Conversation = {
    id: 'long-conversation', title: 'Notes', providerId: null, model: null, systemPrompt: '',
    temperature: 0.7, maxTokens: 512, createdAt: 1, updatedAt: 2, messages,
  }
  const scan = createHistoryConversationScanner(target.toLowerCase(), new Map(), st)([conversation])

  for (let step = 0; step < 3; step++) {
    expect(scan.next().done).toBe(false)
    expect(reachedTarget).toBe(false)
  }

  let result = scan.next()
  while (!result.done) result = scan.next()
  expect(reachedTarget).toBe(true)
  expect(result.value).toMatchObject([{ conversation: { id: conversation.id }, field: 'message', messageId: 'message-2', preview: target }])
  expect(result.value[0].conversation).not.toHaveProperty('messages')
})

it('binds the winning excerpt to just its source ID, including ties and metadata-only results', () => {
  const conversation = thread([
    { ...assistant('Consider the lighthouse option'), id: 'early', role: 'user' },
    { ...assistant('Unrelated'), id: 'version-1', responseText: 'Lighthouse' },
    { ...assistant('Lighthouse'), id: 'version-2', answerVersionOf: 'version-1' },
  ])
  const [match] = search(conversation, 'lighthouse').results
  expect(match).toMatchObject({ field: 'message', messageId: 'version-1', preview: 'Lighthouse' })
  expect(match).not.toHaveProperty('message')
  expect(search(conversation, 'consider').results[0]).toMatchObject({ field: 'message', messageId: 'early' })
  const [title] = search({ ...conversation, title: 'Lighthouse' }, 'lighthouse').results
  expect(title.field).toBe('title')
  expect(title).not.toHaveProperty('messageId')
})

it('does not expose persisted diagnostic output as a search result or a row preview', () => {
  const internalText = '{"contextPrompt":"synthetic diagnostic only"}'
  const conversation: Conversation = {
    id: 'diagnostic', title: 'Project notes', providerId: null, model: null, systemPrompt: '',
    temperature: 0.7, maxTokens: 512, createdAt: 1, updatedAt: 2,
    messages: [{ id: 'diagnostic-answer', role: 'assistant', content: internalText, status: 'done', timestamp: 2 }],
  }
  expect(search(conversation, 'synthetic diagnostic only').results).toEqual([])
  const { results } = search(conversation, 'project notes')
  expect(results).toHaveLength(1)
  expect(results[0].conversation.preview).not.toContain('synthetic diagnostic only')
})

it('matches displayed model labels across pages without mixing connections or changing excerpts', () => {
  const model = 'fixture/nightly'
  const providers = new Map<string, AIProvider>([
    ['nightly', { id: 'nightly', name: 'First connection', type: 'openai', apiKey: '', enabled: true,
      models: [model], modelConfigs: [
        { ...getModelConfig(model), name: 'Editorial' },
        { ...getModelConfig('archive/daily'), name: 'Editorial' },
      ] }],
    ['daily', { id: 'daily', name: 'Second connection', type: 'openai', apiKey: '', enabled: true,
      models: [model], modelConfigs: [{ ...getModelConfig(model), name: 'Production' }] }],
  ])
  const scan = createHistoryConversationScanner('editorial', providers, st)
  const fixture = { ...thread([]), providerId: 'nightly', model }

  expect(collect(scan([{ ...fixture, id: 'first' }])).results).toMatchObject([
    { conversation: { id: 'first' }, field: 'model', preview: 'Editorial (nightly)' },
  ])
  expect(collect(scan([{ ...fixture, id: 'second', providerId: 'daily' }, { ...fixture, id: 'third' }])).results).toMatchObject([
    { conversation: { id: 'third' }, field: 'model', preview: 'Editorial (nightly)' },
  ])
})

it('yields within the first model lookup instead of blocking on a large catalog', () => {
  const model = getModelConfig('archive/supplier')
  let readLastModel = false
  const modelConfigs = Array.from({ length: 4_000 }, (_, index) => ({ ...model, id: `archive/supplier-${index}` }))
  const target = { ...model }
  Object.defineProperty(target, 'name', { get() { readLastModel = true; return 'Editorial' } })
  const provider: AIProvider = { id: 'test', name: 'Provider', type: 'openai', apiKey: '', enabled: true,
    models: [model.id], modelConfigs: [...modelConfigs, target] }
  const conversation = { ...thread([]), providerId: provider.id, model: model.id }
  const scan = createHistoryConversationScanner('editorial', new Map([[provider.id, provider]]), st)([conversation])

  // The scheduler must regain control after entering the first catalog lookup.
  for (let step = 0; step < 5; step++) expect(scan.next().done).toBe(false)
  expect(readLastModel).toBe(false)
  expect(collect(scan).results).toMatchObject([{ field: 'model', preview: 'Editorial' }])
  expect(readLastModel).toBe(true)
})

it('matches visible prose across nested and stray tags without including internals in excerpts', () => {
  const content = `Public</reasoning><THINK>hidden alpha <thought>hidden beta</thought> hidden gamma</think> answer <\tISLEMIND_MCP_CALL action="sample">hidden delta</ islemind_mcp_call> confirmed <tool_call>hidden unfinished`
  const conversation = thread([assistant(content)])
  expect(search(conversation, 'hidden').results).toEqual([])
  expect(search(conversation, 'public answer confirmed').results).toMatchObject([{
    field: 'message', preview: 'Public answer confirmed',
  }])
})

it('preserves searchable partial replies without replacing them with an error headline', () => {
  const partial: Message = { ...assistant('Archived partial wording'), status: 'error', errorCode: 'network_error', errorHasPartialResponse: true }
  expect(search(thread([partial]), 'archived partial wording').results[0]?.preview).toBe('Archived partial wording')
  expect(search(thread([partial]), st('messageBubble.error.network_error')).results).toEqual([])
})

it('rebuilds the error from visible text without recovering details from an unclosed private block', () => {
  const error: Message = { ...assistant('Old error wording\n(synthetic connection detail)'), status: 'error', errorCode: 'network_error' }
  const currentHeadline = st('messageBubble.error.network_error')
  expect(search(thread([error]), currentHeadline).results[0]?.preview).toContain('synthetic connection detail')
  expect(search(thread([error]), 'old error wording').results).toEqual([])

  const hidden = { ...error, content: 'Old <think>private error prelude\n(synthetic connection detail)' }
  expect(search(thread([hidden]), currentHeadline).results[0]?.preview).toContain(currentHeadline)
  expect(search(thread([hidden]), 'synthetic connection detail').results).toEqual([])

  const diagnostic = { ...error, content: '{"contextPrompt":"synthetic diagnostic only"}', responseText: error.content }
  expect(search(thread([diagnostic]), currentHeadline).results).toEqual([])
  expect(search(thread([diagnostic]), 'synthetic diagnostic only').results).toEqual([])
})

it('keeps oversized legacy failure text on the sliced search path', () => {
  const text = `Archived error ${'x'.repeat(8192 * 16)} retained detail`
  const error: Message = { ...assistant(text), status: 'error', errorCode: 'network_error' }
  const match = search(thread([error]), 'retained detail')
  expect(match.results[0]?.preview).toContain('retained detail')
  expect(match.yields).toBeGreaterThan(16)
})

it.each(['islemind_tool_call', 'islemind_delegate'])('excludes %s from assistant results and keeps user examples', tag => {
  const operation = `<${tag}>synthetic private input</${tag}>`
  const answer = assistant(`Public ${operation} answer.`)
  expect(search(thread([answer]), 'synthetic private input').results).toEqual([])
  expect(search(thread([answer]), 'public answer').results[0]?.preview).toBe('Public answer.')
  const user: Message = { ...assistant(operation), role: 'user' }
  expect(search(thread([user]), 'synthetic private input').results[0]?.preview).toContain(operation)
})

it('never turns unknown tags into hidden blocks, and honors an empty selected response', () => {
  const text = 'Use <thinkingExample>literal instructions</thinkingExample> in the mockup.'
  expect(search(thread([assistant(text)]), 'literal instructions').results[0]?.preview).toContain('literal instructions</thinkingExample>')
  expect(search(thread([assistant('<think2>numbered example</think2>')]), 'numbered example').results[0]?.preview).toContain('numbered example')
  expect(search(thread([assistant(text, '')]), 'literal instructions').results).toEqual([])
})

it('yields throughout a huge hidden span whose opening and closing tags straddle scan slices', () => {
  const chunk = 8192
  const prefix = `${'x'.repeat(chunk - 11)}Start <tool`
  const open = '_call:args name="x > y">'
  const marker = ' PRIVATE SEARCH FIXTURE '
  const endOfHidden = chunk * 160 - 2
  const padding = 'q'.repeat(endOfHidden - prefix.length - open.length - marker.length)
  const message = `${prefix}${open}${marker}${padding}</TOOL_CALL> Budget \u{1F600} approved.`
  const conversation = thread([assistant(message)])

  const hidden = search(conversation, 'private search fixture')
  const visible = search(conversation, 'start budget \u{1F600} approved.')
  expect(hidden.results).toEqual([])
  expect(visible.results[0]).toMatchObject({ field: 'message' })
  expect(visible.results[0].preview).toContain('Start Budget \u{1F600} approved.')
  expect(visible.results[0].preview).not.toMatch(/PRIVATE|tool_call/i)
  expect(visible.yields).toBeGreaterThan(150)
})

it.each([
  '<think><tool_call> private start </think> private middle </tool_call>',
  '<think> private start </ think>',
  '<tool_call> private start < /tool_call>',
])('keeps unclosed private text hidden after malformed nesting or a malformed close (%s)', markup => {
  const conversation = thread([assistant(`Public ${markup} uncertain tail`)])
  expect(search(conversation, 'public').results[0]?.preview).toBe('Public')
  expect(search(conversation, 'uncertain tail').results).toEqual([])
})

it('allows a title hit without re-reading the last message for a separate row preview', () => {
  const lastMessage = assistant('')
  const body = jest.fn(() => `<think>${'unpublished note '.repeat(16_000)}`)
  Object.defineProperty(lastMessage, 'content', { get: body })
  const conversation = thread([lastMessage], 'Release retrospective')
  expect(search(conversation, conversation.title).results).toMatchObject([{
    field: 'title', preview: conversation.title, conversation: { status: 'done' },
  }])
  expect(body).not.toHaveBeenCalled()
})

it('does not publish early matches before checking a late diagnostic in either assistant text field', () => {
  const lateMarker = `${'a'.repeat(8192 * 4)}"missingEvidence"\n: ["internal note"]`
  const answer = 'Visible roadmap review'
  const embedded = thread([assistant(`${answer} ${lateMarker}`)])
  const otherField = thread([assistant(lateMarker, answer)])
  for (const conversation of [embedded, otherField]) {
    const result = search(conversation, answer)
    expect(result.yields).toBeGreaterThan(4)
    expect(result.results).toEqual([])
  }
})

it('rechecks a long diagnostic exposed by removing a tool block and streamed status', () => {
  const payload = JSON.stringify({ sourceCount: 1, citationCount: 1, confidence: 0.5, note: `${'a'.repeat(8192 * 2)} fixture evidence` })
  const text = `<think><tool_call>hidden arguments</tool_call></think>Thinking:...${' '.repeat(8192)}\n${payload}`
  expect(search(thread([assistant(text)]), 'fixture evidence').results).toEqual([])
  expect(search(thread([assistant(text)]), 'thinking').results).toEqual([])
  const response = 'Explicit public answer'
  expect(search(thread([assistant(text, response)]), response).results[0]?.preview).toBe(response)
})

it('keeps the localized Android receipt searchable without indexing raw fields or hidden label text', () => {
  const alarm = (hour: number) => JSON.stringify({ target: 'alarm', opened: true, hour, minutes: 30, message: 'Morning <think>private alarm token</think>', extra: 'raw receipt fixture' })
  const conversation = thread([assistant(alarm(6), alarm(7))])
  expect(search(conversation, '07:30').results[0]?.preview).toContain('07:30')
  for (const term of ['06:30', 'raw receipt fixture', 'private alarm token']) {
    expect(search(conversation, term).results).toEqual([])
  }
  expect(search(thread([assistant(alarm(6), '')]), '06:30').results[0]?.preview).toContain('06:30')
})

it('suppresses unsupported assistant channel envelopes without hiding the same user-authored text', () => {
  const body = `${' '.repeat(8192 - 4)}<|CHANNEL|>analysis<|message|>Private draft thought`
  const response = assistant(body)
  expect(search(thread([response]), 'private draft thought').results).toEqual([])
  expect(search(thread([{ ...response, role: 'user' }]), 'private draft thought').results[0]?.preview).toContain('Private draft thought')
})
