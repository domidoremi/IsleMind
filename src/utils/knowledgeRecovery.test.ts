import type { KnowledgeDocument, RagIndexingJobStatus } from '@/types/contextContracts'
import { buildKnowledgeRecoverySummary } from './knowledgeRecovery'

function document(id: string, values: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
  return {
    id, title: id, mimeType: 'text/plain', size: 1, chunkCount: 1,
    status: 'error', createdAt: 0, updatedAt: 0, ...values,
  }
}

function job(id: string, values: Partial<RagIndexingJobStatus> = {}): RagIndexingJobStatus {
  return { id, kind: 'index', status: 'error', createdAt: 0, updatedAt: 0, ...values }
}

it('returns an empty summary without documents or jobs', () => {
  expect(buildKnowledgeRecoverySummary([])).toEqual({
    failedDocuments: 0, emptyDocuments: 0, indexingDocuments: 0,
    failedJobs: 0, runningJobs: 0, recoverableDocuments: 0, lastError: undefined,
  })
})

it.each([undefined, '', ' \t\r\n'])(
  'shows a later document error when the first failure has error %p',
  error => {
    const summary = buildKnowledgeRecoverySummary([
      document('no-details', { error }),
      document('details', { error: 'Cannot read the selected document' }),
      document('later-details', { error: 'Another document error' }),
    ], [job('job-details', { error: 'Indexing failed' })])
    expect(summary.lastError).toBe('Cannot read the selected document')
    expect(summary.failedDocuments).toBe(3)
    expect(summary.failedJobs).toBe(1)
  }
)

it.each([undefined, '', ' \t\r\n'])(
  'shows a later job error when the first failure has error %p',
  error => {
    const summary = buildKnowledgeRecoverySummary([
      document('no-details'), document('blank-details', { error: ' ' }),
    ], [
      job('no-details', { error }),
      job('details', { error: 'Indexing the selected document failed' }),
      job('later-details', { error: 'Another indexing error' }),
    ])
    expect(summary.lastError).toBe('Indexing the selected document failed')
    expect(summary.failedJobs).toBe(3)
  }
)

it('keeps document errors ahead of job errors and preserves the original message', () => {
  expect(buildKnowledgeRecoverySummary([
    document('first', { error: '  Original document error\n' }),
    document('second', { error: 'Later document error' }),
  ], [job('job', { error: 'Job error' })]).lastError).toBe('  Original document error\n')
})

it('does not show stale errors from documents or jobs that are not failed', () => {
  const summary = buildKnowledgeRecoverySummary([
    document('ready', { status: 'ready', error: 'Old document error' }),
    document('extracting', { status: 'extracting', error: 'Old extraction error' }),
    document('failed-without-details'),
  ], [
    job('pending', { status: 'pending', error: 'Old pending error' }),
    job('running', { status: 'running', error: 'Old running error' }),
    job('completed', { status: 'completed', error: 'Old completed error' }),
    job('failed-without-details'),
  ])
  expect(summary.lastError).toBeUndefined()
})

it('counts recovery states independently of the selected error', () => {
  const summary = buildKnowledgeRecoverySummary([
    document('ready', { status: 'ready', chunkCount: 2 }),
    document('empty', { status: 'ready', chunkCount: 0 }),
    document('negative', { status: 'ready', chunkCount: -1 }),
    document('extracting', { status: 'extracting', chunkCount: 0 }),
    document('failed', { chunkCount: 0, error: 'Document error' }),
  ], [
    job('pending', { status: 'pending' }),
    job('running', { status: 'running' }),
    job('completed', { status: 'completed' }),
    job('failed', { error: 'Job error' }),
  ])
  expect(summary).toEqual({
    failedDocuments: 1, emptyDocuments: 2, indexingDocuments: 1,
    failedJobs: 1, runningJobs: 2, recoverableDocuments: 4, lastError: 'Document error',
  })
})

it('leaves the error absent when every failed item has no readable details', () => {
  expect(buildKnowledgeRecoverySummary([
    document('missing'), document('empty', { error: '' }), document('blank', { error: '\n ' }),
  ], [
    job('missing'), job('empty', { error: '' }), job('blank', { error: '\t ' }),
  ]).lastError).toBeUndefined()
})
