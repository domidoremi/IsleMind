import type { RagRetrievalCandidate } from '@/types/contextContracts'
import type { Settings } from '@/types/settingsContracts'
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
