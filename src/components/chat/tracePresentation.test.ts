import type { ProcessTrace } from '@/core'
import { st } from '@/i18n/service'
import { WORK_ARTIFACT_WORKFLOW_CONTRACT } from '@/modules/integrations'
import type { TFunction } from 'i18next'
import { getMessageActivityLabel } from './messageActivityPreview'
import { collectMessageActivityRows } from './messageActivityRows'
import {
  formatProcessTraceForCopy,
  formatProcessTraceForDisplay,
  getActiveTraceTitle,
  metadataSummaryForTrace,
  safeProcessTraceContent,
  traceStatusLabel,
} from './tracePresentation'

function legacyWorkArtifactTrace(): ProcessTrace {
  return {
    id: 'work-artifact', type: 'tool', status: 'done', title: 'Agent work_artifact.summarize UNVERIFIED_TITLE',
    content: 'Evidence: UNVERIFIED_OUTPUT', startedAt: 1, completedAt: 20,
    metadata: {
      source: 'work-artifact', contract: WORK_ARTIFACT_WORKFLOW_CONTRACT,
      quality: 'complete', qualityAuditOk: true, evidenceCount: 2, sourceEvidenceCount: 3, qualityGapCount: 0,
      primaryNextStep: 'UNVERIFIED_NEXT_STEP', followUpPrompt: 'Continue with UNVERIFIED_FOLLOW_UP',
      qualitySummary: 'UNVERIFIED_QUALITY', qualityGapCodes: ['UNVERIFIED_GAP'],
      inputSummary: 'UNVERIFIED_INPUT', outputSummary: 'UNVERIFIED_FALLBACK',
      toolName: 'UNVERIFIED_TOOL',
      workArtifactOutput: { handoffText: 'UNVERIFIED_HANDOFF' },
    },
  }
}

describe('trace presentation privacy', () => {
  it('keeps valid zero compression measurements visible in trace metadata', () => {
    const trace: ProcessTrace = {
      id: 'compression-zero', type: 'system', title: 'Context compression', status: 'done',
      metadata: {
        compressionStrategy: 'structured-v2', compressionEstimatedSavedTokens: 0, compressionRatio: 0,
        summarySourceMessageCount: 0, summaryKeptMessageCount: 0,
      },
    }
    const summary = metadataSummaryForTrace(trace)
    expect(summary).toContain(st('trace.meta.contextCompressionSavings', { value: '0' }))
    expect(summary).toContain(st('trace.meta.contextCompressionRatio', { value: 0 }))
    expect(summary).toContain(st('trace.meta.contextCompressionCoverage', { source: 0, kept: 0 }))
  })

  it.each(['done', 'error'] as const)('shows only structured legacy work-artifact facts in detail and clipboard (%s)', status => {
    const trace = { ...legacyWorkArtifactTrace(), status }
    const original = JSON.stringify(trace)
    const metadata = metadataSummaryForTrace(trace)
    const display = formatProcessTraceForDisplay(trace)
    const copy = formatProcessTraceForCopy(trace)
    expect([metadata, display.title, display.content, copy].join('\n')).not.toContain('UNVERIFIED_')
    expect(metadata).toContain(st('trace.meta.qualityAuditPassed'))
    expect(metadata).toContain(st('trace.meta.evidence', { count: 2 }))
    expect(metadata).toContain(st('trace.meta.sources', { count: 3 }))
    expect(metadata).toContain(st('trace.meta.qualityGaps', { value: 0 }))
    expect(copy).toContain(traceStatusLabel(status))
    expect(JSON.stringify(trace)).toBe(original)
  })

  it('keeps a completed work-artifact row and its audit counts without raw input or output', () => {
    const trace = legacyWorkArtifactTrace()
    const rows = collectMessageActivityRows({ id: 'message', role: 'assistant', status: 'done', timestamp: 1, content: 'Public answer.' }, [trace])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'trace:work-artifact', kind: 'tool', state: 'done' })
    expect(JSON.stringify(rows)).not.toContain('UNVERIFIED_')
    expect(rows[0].details[0].text).toContain(st('trace.meta.evidence', { count: 2 }))
  })

  it('uses the audit facts in the settled activity preview instead of unverified trace prose', () => {
    const label = getMessageActivityLabel({
      id: 'message', role: 'assistant', status: 'done', timestamp: 1, content: 'Public answer.',
      toolCalls: [legacyWorkArtifactTrace()],
    }, ((key: string) => key) as TFunction)
    expect(label).not.toContain('UNVERIFIED_')
    expect(label).toContain(st('trace.meta.qualityAuditPassed'))
    expect(label).toContain(st('trace.meta.evidence', { count: 2 }))
  })

  it('uses the filtered audit summary for the settled workflow activity label', () => {
    const label = getActiveTraceTitle([legacyWorkArtifactTrace()], 'done')
    expect(label).toContain(st('trace.meta.evidence', { count: 2 }))
    expect(label).not.toContain('UNVERIFIED_')
  })

  it('shows only an explicitly safe reasoning summary', () => {
    const trace: ProcessTrace = {
      id: 'reasoning-safe-summary',
      type: 'reasoning',
      title: 'Reasoning',
      content: 'Private chain-of-thought with api_key=top-secret-token',
      status: 'done',
      startedAt: 100,
      completedAt: 180,
      metadata: {
        safeSummary: 'Comparing the supported implementation options.',
      },
    }

    expect(safeProcessTraceContent(trace)).toBe(
      'Comparing the supported implementation options.',
    )
    const copy = formatProcessTraceForCopy(trace)
    expect(copy).toContain('Comparing the supported implementation options.')
    expect(copy).not.toContain('Private chain-of-thought')
    expect(copy).not.toContain('top-secret-token')
  })

  it('does not expose raw reasoning when no safe summary exists', () => {
    const trace: ProcessTrace = {
      id: 'reasoning-private-only',
      type: 'reasoning',
      title: 'Reasoning',
      content: 'Internal reasoning details that must stay private.',
      status: 'running',
      startedAt: 100,
    }

    expect(safeProcessTraceContent(trace)).toBe('')
    expect(formatProcessTraceForCopy(trace)).not.toContain(
      'Internal reasoning details that must stay private.',
    )
  })

  it('filters provider markup from a reasoning summary in detail and copy', () => {
    const trace: ProcessTrace = {
      id: 'reasoning-marked-up-summary',
      type: 'reasoning',
      title: 'Reasoning',
      status: 'done',
      metadata: { displaySummary: '<think>Private detail.</think> Comparing the supported options.' },
    }
    expect(safeProcessTraceContent(trace)).toBe('Comparing the supported options.')
    const copy = formatProcessTraceForCopy(trace)
    expect(copy).toContain('Comparing the supported options.')
    expect(copy).not.toContain('Private detail.')
  })
})
