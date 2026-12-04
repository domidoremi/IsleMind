import {
  createResponseLifecycle,
  isMessageResponseActive,
  lifecycleStageForTrace,
  normalizeResponseLifecycle,
  responseLifecycleElapsedMs,
  responseLifecycleTraceTimestamp,
  safeResponseLifecycleSummary,
  safeResponseLifecycleTraceSummary,
  transitionResponseLifecycle,
} from './responseLifecycle'
import { collectLifecycleActivitySteps } from './lifecycleActivityTimeline'

describe('response lifecycle', () => {
  it('retains nonterminal pause history and resumes without inventing completion', () => {
    const working = createResponseLifecycle(100, 'working')
    const paused = transitionResponseLifecycle(working, 'paused', 150, { summary: 'Capacity admission is paused.' })
    expect(paused.stage).toBe('paused')
    expect(paused.completedAt).toBeUndefined()
    expect(collectLifecycleActivitySteps(paused).at(-1)).toMatchObject({ stage: 'paused', live: false })
    expect(normalizeResponseLifecycle(paused, 100, 'streaming')).toEqual(paused)
    const resumed = transitionResponseLifecycle(paused, 'working', 220)
    expect(resumed.stage).toBe('working')
    expect(resumed.completedAt).toBeUndefined()
    expect(resumed.history[1]).toMatchObject({ stage: 'paused', startedAt: 150, completedAt: 220 })
  })

  it('does not advertise an unfinished paused response as active generation', () => {
    const message = { role: 'assistant', status: 'streaming', responseLifecycle: { stage: 'paused' } }
    expect(isMessageResponseActive(message)).toBe(false)
    expect(isMessageResponseActive({ ...message, responseLifecycle: { stage: 'working' } })).toBe(true)
    expect(isMessageResponseActive({ ...message, status: 'sending', responseLifecycle: undefined })).toBe(true)
    expect(isMessageResponseActive({ ...message, status: 'done', responseLifecycle: undefined })).toBe(false)
    expect(isMessageResponseActive({ ...message, role: 'user', responseLifecycle: undefined })).toBe(false)
  })

  it('records real stage boundaries without resetting a repeated stage timer', () => {
    const created = createResponseLifecycle(100, 'preparing')
    const thinking = transitionResponseLifecycle(created, 'thinking', 140)
    const repeated = transitionResponseLifecycle(thinking, 'thinking', 220, {
      summary: 'Analyzing the relevant constraints.',
    })

    expect(repeated.stage).toBe('thinking')
    expect(repeated.startedAt).toBe(100)
    expect(repeated.stageStartedAt).toBe(140)
    expect(repeated.history).toHaveLength(2)
    expect(repeated.history[1]).toMatchObject({
      stage: 'thinking',
      startedAt: 140,
      summary: 'Analyzing the relevant constraints.',
    })
    expect(responseLifecycleElapsedMs(repeated, 340)).toBe(200)
  })

  it('does not reopen a terminal response when a late provider event arrives', () => {
    const completed = transitionResponseLifecycle(
      createResponseLifecycle(100, 'working'),
      'completed',
      480,
    )
    const lateTrace = transitionResponseLifecycle(completed, 'tool_calling', 510)

    expect(lateTrace).toEqual(completed)
    expect(responseLifecycleElapsedMs(lateTrace, 9_999)).toBe(380)
  })

  it('maps provider trace events to observable work stages', () => {
    expect(lifecycleStageForTrace({ type: 'reasoning', status: 'running' })).toBe('thinking')
    expect(lifecycleStageForTrace({ type: 'tool', status: 'running' })).toBe('tool_calling')
    expect(lifecycleStageForTrace({ type: 'tool', status: 'done' })).toBe('tool_result')
    expect(lifecycleStageForTrace({ type: 'retrieval', status: 'running' })).toBe('working')
    expect(lifecycleStageForTrace({ type: 'reasoning', status: 'done' }, true)).toBe('generating')
  })

  it('uses completion time for terminal trace stages', () => {
    expect(responseLifecycleTraceTimestamp({
      status: 'running',
      startedAt: 120,
      completedAt: undefined,
    }, 300)).toBe(120)
    expect(responseLifecycleTraceTimestamp({
      status: 'done',
      startedAt: 120,
      completedAt: 280,
    }, 300)).toBe(280)
  })

  it('ignores stale non-terminal events without blocking a later tool loop', () => {
    const generating = transitionResponseLifecycle(
      createResponseLifecycle(100, 'thinking'),
      'generating',
      300,
    )
    const staleReasoning = transitionResponseLifecycle(generating, 'thinking', 240)

    expect(staleReasoning).toEqual(generating)

    const toolCalling = transitionResponseLifecycle(generating, 'tool_calling', 360)
    const toolResult = transitionResponseLifecycle(toolCalling, 'tool_result', 410)
    const resumedGeneration = transitionResponseLifecycle(toolResult, 'generating', 430)

    expect(resumedGeneration.stage).toBe('generating')
    expect(resumedGeneration.stageStartedAt).toBe(430)
    expect(resumedGeneration.history.map((entry) => entry.stage)).toEqual([
      'thinking',
      'generating',
      'tool_calling',
      'tool_result',
      'generating',
    ])
  })

  it('uses persisted message completion time when normalizing a legacy terminal response', () => {
    const lifecycle = normalizeResponseLifecycle(undefined, 100, 'done', 620)

    expect(lifecycle).toMatchObject({
      stage: 'completed',
      startedAt: 100,
      completedAt: 620,
    })
    expect(responseLifecycleElapsedMs(lifecycle!, 9_999)).toBe(520)
  })

  it('redacts secrets and removes private thinking blocks from summaries', () => {
    const summary = safeResponseLifecycleSummary(
      '<think>private chain of thought</think> Checking the implementation. api_key=top-secret-token',
    )

    expect(summary).toContain('Checking the implementation.')
    expect(summary).not.toContain('private chain of thought')
    expect(summary).not.toContain('top-secret-token')
  })

  it('keeps a mixed-case nested thinking block out of a lifecycle summary', () => {
    const trace = {
      metadata: { safeSummary: '<THINK>Outer thought. <think>Inner thought.</THINK> Still private.</think> Comparing options.' },
    }
    expect(safeResponseLifecycleTraceSummary(trace)).toBe('Comparing options.')
  })
})
