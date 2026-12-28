import { createKnowledgeDocumentImporter } from './knowledgeDocumentImporter'
import { KnowledgeRepositoryConflictError, type KnowledgeDocumentImporterDependencies } from '../contracts'

const segmenterDescriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')

afterEach(() => {
  if (segmenterDescriptor) Object.defineProperty(Intl, 'Segmenter', segmenterDescriptor)
  else Reflect.deleteProperty(Intl, 'Segmenter')
})

function fallback(mode: 'missing' | 'throws') {
  Object.defineProperty(Intl, 'Segmenter', {
    configurable: true,
    value: mode === 'missing' ? undefined : class {
      constructor() { throw new Error('Sentence segmentation unavailable') }
    },
  })
}

function importCapture(targetChunkLength = 1_200, index?: KnowledgeDocumentImporterDependencies['index']) {
  const saveDocument = jest.fn<ReturnType<KnowledgeDocumentImporterDependencies['repository']['saveDocument']>,
    Parameters<KnowledgeDocumentImporterDependencies['repository']['saveDocument']>>(async () => undefined)
  const unexpected = async () => { throw new Error('Unexpected repository operation') }
  const updateDocumentStatus = jest.fn<ReturnType<KnowledgeDocumentImporterDependencies['repository']['updateDocumentStatus']>,
    Parameters<KnowledgeDocumentImporterDependencies['repository']['updateDocumentStatus']>>(unexpected)
  let sequence = 0
  const importer = createKnowledgeDocumentImporter({
    repository: {
      saveDocument,
      loadSnapshot: unexpected,
      prepareReplacementSnapshot() { throw new Error('Unexpected snapshot replacement') },
      listDocuments: unexpected,
      listChunks: unexpected,
      deleteDocument: unexpected,
      clearDocuments: unexpected,
      updateDocumentStatus,
      replaceSnapshot: unexpected,
    },
    clock: { now: () => 1 },
    ids: { next: prefix => `${prefix}-${++sequence}` },
    targetChunkLength,
    index,
  })
  return {
    saveDocument,
    updateDocumentStatus,
    async import(text: string) {
      const result = await importer.import({
        title: 'notes.txt', mimeType: 'text/plain', size: text.length, text,
      }, { signal: new AbortController().signal })
      return { result, chunks: saveDocument.mock.calls[0][1] }
    },
  }
}

it.each(['missing', 'throws'] as const)(
  'keeps paragraph breaks and actual headings when Intl.Segmenter is %s',
  async mode => {
    fallback(mode)
    const text = [
      '# Field notes',
      '',
      'The librarian keeps the original wording beside each observation. '.repeat(10).trim(),
      '',
      '## 本機閱讀筆記',
      '',
      '第一張筆記記錄黃色椅子。第二張筆記記錄藍色杯子。',
      '',
      '## 読書ノート',
      '',
      '元の見出しと段落を保存します。',
    ].join('\n')
    const { chunks } = await importCapture().import(text)
    expect(chunks).toHaveLength(1)
    expect(chunks[0].content).toBe(text)
    expect(chunks[0].headingPath).toEqual(['notes.txt', 'Field notes', '本機閱讀筆記', '読書ノート'])
  },
)

it.each(['Intl', 'fallback'] as const)('separates headings from the body with mixed line endings using %s', async mode => {
  if (mode === 'fallback') fallback('missing')
  const text = '# 标题\r正文\r\r## 次节\r\n  内容\n- 条目'
  const { chunks } = await importCapture().import(text)

  expect(chunks.map(chunk => chunk.content)).toEqual(['# 标题\n正文\n\n## 次节\n  内容\n- 条目'])
  expect(chunks[0].headingPath).toEqual(['notes.txt', '标题', '次节'])
})

it('preserves a failed canonical-only save without attempting index status recovery', async () => {
  const capture = importCapture()
  const failure = new Error('Canonical save unavailable')
  capture.saveDocument.mockRejectedValueOnce(failure)
  await expect(capture.import('Retained notes.')).rejects.toBe(failure)
  expect(capture.updateDocumentStatus).not.toHaveBeenCalled()
})

it('preserves a canonical ownership conflict without attempting status or index writes', async () => {
  const synchronize = jest.fn(async () => undefined)
  const capture = importCapture(1_200, { synchronize })
  const conflict = new KnowledgeRepositoryConflictError()
  capture.saveDocument.mockRejectedValueOnce(conflict)
  await expect(capture.import('Retained notes.')).rejects.toBe(conflict)
  expect(capture.updateDocumentStatus).not.toHaveBeenCalled()
  expect(synchronize).not.toHaveBeenCalled()
})

it('preserves the original canonical failure if recoverable status cannot be recorded', async () => {
  const synchronize = jest.fn(async () => undefined)
  const capture = importCapture(1_200, { synchronize })
  const failure = new Error('Canonical commit acknowledgment unavailable')
  capture.saveDocument.mockRejectedValueOnce(failure)
  capture.updateDocumentStatus.mockRejectedValueOnce(new Error('Status write unavailable'))
  await expect(capture.import('Retained notes.')).rejects.toBe(failure)
  expect(capture.updateDocumentStatus).toHaveBeenCalledWith('knowledge-document-1', 'error', failure.message, {
    expectedDocument: capture.saveDocument.mock.calls[0][0],
    expectedChunks: capture.saveDocument.mock.calls[0][1],
  })
  expect(synchronize).not.toHaveBeenCalled()
})

it('normalizes CRLF while retaining blank lines, indentation and list boundaries in the fallback', async () => {
  fallback('missing')
  const text = 'First paragraph.\r\n\r\n  Indented paragraph.\r\n- Yellow chair\r\n- Blue cup'
  const { chunks } = await importCapture().import(text)
  expect(chunks).toHaveLength(1)
  expect(chunks[0].content).toBe(text.replace(/\r\n/g, '\n'))
  expect(chunks[0].headingPath).toEqual(['notes.txt'])
})

it.each(['Intl', 'fallback'] as const)('keeps blank paragraphs and every punctuation mark with %s segmentation', async mode => {
  if (mode === 'fallback') fallback('missing')
  const text = '## 检查记录\n\n你确定吗！？\n\n; standalone\n\n!!Next!?\n\n完成；；'
  const { chunks } = await importCapture().import(text)

  expect(chunks.map(chunk => chunk.content)).toEqual([text])
  expect(chunks[0].headingPath).toEqual(['notes.txt', '检查记录'])
})

it('retains source separators when fallback passages span several chunks', async () => {
  fallback('missing')
  const text = [
    '# Morning',
    'The yellow chair is beside the window.',
    '',
    '## Afternoon',
    'The blue cup is still on the table.',
    '',
    '## Evening',
    'The notebook keeps both observations.',
  ].join('\n')
  const { chunks } = await importCapture(90).import(text)
  expect(chunks.length).toBeGreaterThan(1)
  const saved = chunks.map(chunk => chunk.content).join('\n')
  for (const line of text.split('\n').filter(Boolean)) expect(saved).toContain(line)
  expect(chunks.some(chunk => chunk.content.includes('\n'))).toBe(true)
  const headings = new Set(['notes.txt', 'Morning', 'Afternoon', 'Evening'])
  for (const chunk of chunks) {
    for (const heading of chunk.headingPath ?? []) expect(headings.has(heading)).toBe(true)
  }
})

it.each([
  { nextLength: 300, overlapStart: 1 },
  { nextLength: 450, overlapStart: 2 },
  { nextLength: 800, overlapStart: 3 },
  { nextLength: 1_400, overlapStart: 3 },
])('adds the $nextLength-character sentence with only the overlap that fits', async ({ nextLength, overlapStart }) => {
  const sentences = [300, 400, 500, nextLength].map((length, index) => `${'甲乙丙丁'[index].repeat(length - 1)}。`)
  const { result, chunks } = await importCapture().import(sentences.join(''))

  expect(chunks.map(({ ordinal, sentenceStart, sentenceEnd }) => [ordinal, sentenceStart, sentenceEnd])).toEqual([
    [0, 0, 2], [1, overlapStart, 3],
  ])
  expect(chunks[0].content).toBe(sentences.slice(0, 3).join(''))
  expect(chunks[1].content).toBe(sentences.slice(overlapStart).join(''))
  expect(result).toMatchObject({ chunkCount: 2 })
})

it.each(['Intl', 'fallback'] as const)('preserves a long single sentence in bounded chunks with %s segmentation', async mode => {
  if (mode === 'fallback') fallback('missing')
  const text = `${'甲'.repeat(1_599)}🟦${'乙'.repeat(1_600)}末尾`
  const { result, chunks } = await importCapture().import(text)

  expect(chunks.length).toBeGreaterThan(1)
  expect(result).toMatchObject({ chunkCount: chunks.length })
  expect(chunks.every(chunk => chunk.content.length <= 1_600)).toBe(true)
  expect(chunks.map(chunk => chunk.content).join('')).toBe(text)
  expect(chunks.some(chunk => chunk.content.includes('🟦'))).toBe(true)
  expect(chunks.every(chunk => chunk.sentenceStart === 0 && chunk.sentenceEnd === 0)).toBe(true)
})

it('keeps surrounding sentences in order around an oversized sentence', async () => {
  fallback('missing')
  const longSentence = `${'甲'.repeat(3_200)}。`
  const { chunks } = await importCapture().import(`开头。${longSentence}结尾。`)

  expect(chunks[0]).toMatchObject({ content: '开头。', sentenceStart: 0, sentenceEnd: 0 })
  expect(chunks.slice(1, -1).map(chunk => chunk.content).join('')).toBe(longSentence)
  expect(chunks.at(-1)).toMatchObject({ content: '结尾。', sentenceStart: 2, sentenceEnd: 2 })
})

it('refuses whitespace-only fallback text before saving a document', async () => {
  fallback('missing')
  const capture = importCapture()
  await expect(capture.import(' \r\n\r\n\t ')).rejects.toThrow('no indexable text')
  expect(capture.saveDocument).not.toHaveBeenCalled()
})
