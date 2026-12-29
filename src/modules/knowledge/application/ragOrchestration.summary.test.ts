import type { RagRetrievalCandidate } from '@/types/contextContracts'
import type { Settings } from '@/types/settingsContracts'
import { estimateTextTokens, TOKEN_ESTIMATOR_VERSION } from '@/core'
import {
  buildCompressedContextPrompt,
  compressRagSource,
  createRagQueryPlan,
  extractiveSummary,
  packRagContext,
  rerankAgenticCandidates,
  splitTextIntoSentenceChunks,
} from './ragOrchestration'

const segmenterDescriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')

it('keeps zero-item contexts empty even when callers supply candidates directly', () => {
  const plan = createRagQueryPlan({
    query: 'Find the ferry.', settings: { language: 'en', ragProfile: 'fast' } as Settings, maxContextItems: 0,
  })
  const source: RagRetrievalCandidate = {
    id: 'ferry', candidateId: 'ferry', type: 'knowledge', origin: 'knowledge', title: 'Ferry', content: 'Dock 1',
  }
  expect(packRagContext(plan, [source])).toMatchObject({
    sources: [], citations: [], contextPrompt: '',
    quality: { candidateCount: 1, sourceCount: 0, citationCoverage: 0, missingEvidence: true },
  })
  expect(rerankAgenticCandidates(plan, [source]).after).toEqual([])
})

it('honors the tighter of plan and caller budgets and reports the full rendered prompt', () => {
  const plan = createRagQueryPlan({ query: 'Ferry', settings: { language: 'en' } as Settings })
  const source: RagRetrievalCandidate = {
    id: 'ferry', candidateId: 'ferry', type: 'knowledge', origin: 'knowledge', title: 'Ferry', content: 'Dock 1',
  }
  const zero = { ...plan, tokenBudget: 0 }
  for (const empty of [packRagContext(zero, [source]), packRagContext(zero, [source], 512), packRagContext(plan, [source], 0)]) {
    expect(empty).toMatchObject({
      plan: { tokenBudget: 0 }, sources: [], citations: [], contextPrompt: '',
      quality: { tokenBudget: 0, estimatedContextTokens: 0, missingEvidence: true },
    })
  }
  const packed = packRagContext(plan, [source], 512)
  expect(packed.contextPrompt).toContain('Dock 1')
  expect(packed.quality).toMatchObject({
    tokenBudget: 512, estimatedContextTokens: estimateTextTokens(packed.contextPrompt), tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
  })
  expect(packed.trace.find(step => step.stage === 'verify')?.metadata).toMatchObject(packed.quality)
  expect(plan.tokenBudget).toBeGreaterThan(512)
})

afterEach(() => {
  if (segmenterDescriptor) Object.defineProperty(Intl, 'Segmenter', segmenterDescriptor)
  else Reflect.deleteProperty(Intl, 'Segmenter')
})

function configureSegmenter(mode: 'Intl' | 'missing' | 'throws') {
  if (mode === 'Intl') return
  Object.defineProperty(Intl, 'Segmenter', {
    configurable: true,
    value: mode === 'missing' ? undefined : class {
      constructor() { throw new Error('Sentence segmentation unavailable') }
    },
  })
}

describe.each(['Intl', 'missing', 'throws'] as const)('RAG summaries with %s sentence segmentation', mode => {
  beforeEach(() => configureSegmenter(mode))

  it.each([
    ['# Schedule', 'The ferry leaves at noon!?', 'Later departures are listed separately.'],
    ['# 时刻表', '轮渡中午出发！？', '其他班次另列。'],
    ['# 時刻表', 'フェリーは正午に出発！？', 'ほかの便は別に記載します。'],
  ])('preserves the paragraph between %s and its first sentence, including every punctuation mark', (heading, sentence, rest) => {
    const text = `${heading}\n\n${sentence}\n\n${rest}`
    expect(extractiveSummary(text)).toBe(`${heading}\n\n${sentence}`)
  })

  it('retains repeated punctuation and a standalone punctuation line without borrowing a later sentence', () => {
    expect(extractiveSummary('Ready!?\n\n!!\n\nLater.')).toBe('Ready!?\n\n!!')
  })

  it('does not spend the sentence limit on leading blank lines', () => {
    expect(extractiveSummary('\n\nFirst sentence.\n\nSecond sentence!\n\nThird sentence.'))
      .toBe('First sentence.\n\nSecond sentence!')
  })

  it.each(['🙂', '𠮷'])('never cuts %s into an unpaired surrogate when shortening a summary', character => {
    const splitPrefix = 'a'.repeat(219)
    expect(extractiveSummary(`${splitPrefix}${character} later details.`)).toBe(`${splitPrefix}...`)

    const completePrefix = 'a'.repeat(218)
    expect(extractiveSummary(`${completePrefix}${character} later details.`)).toBe(`${completePrefix}${character}...`)
    expect(extractiveSummary(`${completePrefix}${character}`)).toBe(`${completePrefix}${character}`)
  })

  it('retains the original ASCII truncation limit and three-dot suffix', () => {
    expect(extractiveSummary('a'.repeat(221))).toBe(`${'a'.repeat(220)}...`)
  })

  it.each(['🙂', '𠮷'])('never cuts %s into an unpaired surrogate in compressed sources or packed citations', character => {
    const prefix = 'a'.repeat(179)
    const text = `${prefix}${character} later details.`
    const expected = `${prefix}...`
    const source: RagRetrievalCandidate = {
      id: 'unicode-note', candidateId: 'unicode-note', type: 'knowledge', origin: 'knowledge',
      title: 'Unicode note', content: text,
    }
    expect(compressRagSource(source, 180)).toMatchObject({ content: expected, excerpt: expected })

    const plan = createRagQueryPlan({
      query: 'Find the note.', settings: { language: 'en', ragProfile: 'balanced' } as Settings,
    })
    const packed = packRagContext(plan, [source])
    expect(packed.citations[0].excerpt).toBe(expected)
  })

  it('keeps only the overlap that fits beside a new sentence', () => {
    const chunks = splitTextIntoSentenceChunks('一。二。三。四五六。', 6)
    expect(chunks.map(chunk => chunk.content)).toEqual(['一。二。三。', '三。四五六。'])
    expect(chunks[1]).toMatchObject({ sentenceStart: 2, sentenceEnd: 3 })
  })

  it('splits an oversized sentence without breaking a Unicode pair', () => {
    const text = '甲'.repeat(1_599) + '🙂乙'
    const chunks = splitTextIntoSentenceChunks(text)
    expect(chunks.map(chunk => chunk.content)).toEqual(['甲'.repeat(1_599), '🙂乙'])
  })

  it('preserves a complete multi-paragraph source when it fits in one chunk', () => {
    const text = '# Ferry notes\n\nThe ferry leaves at noon!?\n\n!!\n\n- Later departures vary.'
    const chunks = splitTextIntoSentenceChunks(text)
    expect(chunks).toHaveLength(1)
    expect(chunks[0].content).toBe(text)
  })

  it('does not improve a retrieval score just because a source has more blank lines', () => {
    const sentences = [
      'The ferry leaves at noon and arrives at the island before the evening!',
      'Later departures from the harbour are listed on the same timetable!',
      'Passengers can check the timetable for their return journey!',
    ]
    const source: RagRetrievalCandidate = {
      id: 'ferry-note', candidateId: 'ferry-note', type: 'knowledge', origin: 'knowledge',
      title: 'Ferry note', content: sentences.join(' '),
    }
    const plan = createRagQueryPlan({
      query: 'When does the ferry leave?', settings: { language: 'en', ragProfile: 'balanced' } as Settings,
    })
    const compact = rerankAgenticCandidates(plan, [source]).after[0]
    const spaced = rerankAgenticCandidates(plan, [{ ...source, content: sentences.join('\n\n') }]).after[0]
    expect(spaced.rerankScore).toBe(compact.rerankScore)
  })

  it('preserves paragraph and list boundaries in compressed sources and packed model context', () => {
    const text = '# Ferry notes\n\n- The ferry leaves at noon!?\n\n- Later departures vary.'
    const expected = '# Ferry notes\n\n- The ferry leaves at noon!?'
    const source: RagRetrievalCandidate = {
      id: 'ferry-note', candidateId: 'ferry-note', type: 'knowledge', origin: 'knowledge',
      title: 'Ferry note', content: text,
    }
    expect(compressRagSource(source)).toMatchObject({ content: expected, excerpt: expected })
    expect(buildCompressedContextPrompt([source])).toBe(`[1] Ferry note\n${expected}`)

    const plan = createRagQueryPlan({
      query: 'When does the ferry leave?', settings: { language: 'en', ragProfile: 'balanced' } as Settings,
    })
    plan.enabledTechniques = ['llmlingua']
    const packed = packRagContext(plan, [source])
    expect(packed.sources).toHaveLength(1)
    expect(packed.sources[0].content).toBe(expected)
    expect(packed.citations[0].excerpt).toBe(expected)
    expect(packed.contextPrompt).toContain(expected)
    expect(packed.contextPrompt).not.toContain('Later departures')
  })
})
