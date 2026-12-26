import type { Message } from '@/types/chatContracts'
import { clampTraceText, projectProcessTrace, redactSensitiveText, type ProcessTrace } from '@/core/trace'
import { normalizeExternalToolExecutionResult } from '@/modules/integrations/externalToolObservation'
import { createWorkflowStepExecutor } from '@/modules/tasks/application/workflowStepExecutor'
import {
  buildWorkflowAndroidUndoFollowUp,
  projectWorkflowAndroidUndoFollowUpMetadata,
} from '@/modules/tasks/application/workflowAndroidUndoFollowUpPolicy'
import { buildAndroidUndoPromptContext } from './chatAndroidUndoPrompt'

const undoOperations = [1, 2].map(index => ({
  id: `undo-move-${index}`,
  action: 'move',
  sourceUri: `content://documents/tree/reports/document/report-${index}.pdf`,
  sourceParentUri: 'content://documents/tree/reports',
  sourceName: `report-${index}.pdf`,
  targetParentUri: 'content://documents/tree/downloads',
  targetName: `report-${index}.pdf`,
  conflictPolicy: 'rename',
  requiresUserConfirmation: true,
  createdAt: 1,
}))

function messageWithTraces(toolCalls: ProcessTrace[], reasoning: ProcessTrace[] = []): Message {
  return {
    id: 'assistant-android-undo',
    role: 'assistant',
    content: 'Moved two files.',
    timestamp: 1,
    status: 'done',
    toolCalls,
    reasoning,
  }
}

function manifestTrace(metadata: Record<string, unknown> = {}): ProcessTrace {
  return {
    id: 'android-apply',
    type: 'tool',
    title: 'Android apply',
    status: 'done',
    content: JSON.stringify({ undoOperations }),
    metadata: { source: 'android', toolId: 'android:files.apply_operations', ...metadata },
  }
}

function readPromptOperations(prompt: string): unknown {
  expect(prompt).toContain('Undo operations JSON:\n')
  const json = prompt.split('Undo operations JSON:\n')[1]?.split('\nVisible confirmation required:')[0]
  return JSON.parse(json ?? '')
}

it.each(['long receipt', 'truncated tool output', 'partial failure'])(
  'keeps complete undo operations after production workflow projection: %s', async scenario => {
    const receipt = JSON.stringify({
      results: [{ status: 'done', details: 'Completed move. '.repeat(scenario === 'truncated tool output' ? 400 : 100) }],
      undoOperations,
    }, null, 2)
    expect(receipt.length).toBeGreaterThan(1600)
    if (scenario === 'truncated tool output') expect(receipt.length).toBeGreaterThan(4800)
    else expect(receipt.length).toBeLessThan(4800)
    const output = scenario === 'partial failure' ? 'A later file move failed.' : clampTraceText(receipt, 4800)
    const metadata = { undoOperations, undoOperationCount: undoOperations.length }
    const result = normalizeExternalToolExecutionResult({
      toolId: 'android:files.apply_operations',
      source: 'android',
      name: 'android.files.apply_operations',
      ok: scenario !== 'partial failure',
      output,
      metadata,
      diagnostic: { content: output, metadata },
    })
    const executeStep = createWorkflowStepExecutor({
      clock: { now: () => 2 },
      executeTool: async () => result.observation,
      redactText: redactSensitiveText,
      projectTrace: projectProcessTrace,
    })
    const step = await executeStep({
      id: 'move-files',
      title: 'Move files',
      toolRequest: { toolId: 'android:files.apply_operations', source: 'android' },
    })
    if (scenario !== 'partial failure') expect(step.observation?.diagnostic.content).toContain('[output truncated]')
    const followUp = buildWorkflowAndroidUndoFollowUp({ steps: [step] })
    expect(followUp?.count).toBe(2)
    const prompt = buildAndroidUndoPromptContext(messageWithTraces(step.trace, [projectProcessTrace({
      id: 'workflow-complete',
      type: 'system',
      title: 'Agent workflow',
      status: 'done',
      metadata: projectWorkflowAndroidUndoFollowUpMetadata(followUp),
    })]), 'Empty response')

    expect(readPromptOperations(prompt)).toEqual(undoOperations)
    expect(prompt).toContain('Undo operations: 2')
    expect(prompt).toContain('Visible confirmation required: yes')
    expect(prompt).toContain('Delete-based rollback: unsupported')
  },
)

it.each(['metadata', 'json'] as const)('does not offer a new undo for an older undo tool result: %s', async format => {
  const receipt = { mode: 'undo', undoOperations }
  const request = { toolId: 'android:files.undo_operations', source: 'android' as const }
  const result = normalizeExternalToolExecutionResult({
    ...request, name: 'android.files.undo_operations', ok: true, output: JSON.stringify(receipt),
    metadata: format === 'metadata' ? receipt : {},
  })
  const executeStep = createWorkflowStepExecutor({
    clock: { now: () => 2 }, executeTool: async () => result.observation,
    redactText: redactSensitiveText, projectTrace: projectProcessTrace,
  })
  const step = await executeStep({ id: 'undo-move', title: 'Undo move', toolRequest: request })
  expect(step.status).toBe('done')
  expect(buildWorkflowAndroidUndoFollowUp({ steps: [step] })).toBeUndefined()
})

it.each([{ source: 'builtin' }, { toolId: 'android:files.undo_operations' }, { mode: 'undo' }])(
  'ignores unrelated undo lists in metadata and JSON: %p', identity => {
    const output = JSON.stringify({ undoOperations })
    const other = { ...identity, undoOperations }
    expect(buildWorkflowAndroidUndoFollowUp({ steps: [{ observation: { output, metadata: other } }] })).toBeUndefined()
    expect(buildWorkflowAndroidUndoFollowUp({ steps: [{ observation: { output: JSON.stringify(other) } }] })).toBeUndefined()
  },
)

it.each([undefined, {}, { undoOperations: [] }])('keeps legacy completion counts when metadata has no manifest: %p', metadata => {
  expect(buildWorkflowAndroidUndoFollowUp({
    steps: [{ observation: { output: JSON.stringify({ undoOperations }), metadata } }],
  })?.count).toBe(2)
})

it.each([undefined, [], [null], 'invalid'])('reads legacy receipt JSON when metadata has no usable manifest: %p', value => {
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([
    manifestTrace({ undoOperations: value }),
  ]), 'Empty response')

  expect(readPromptOperations(prompt)).toEqual(undoOperations)
})

it.each([
  { source: 'builtin' },
  { toolId: 'android:files.undo_operations' },
  { mode: 'undo' },
])('ignores metadata from a different tool: %p', metadata => {
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([
    manifestTrace({ ...metadata, undoOperations }),
  ], [
    { id: 'old', type: 'system', title: 'Agent workflow', status: 'done', metadata: {
      androidUndoOperationCount: 2, androidUndoToolName: 'android.files.undo_operations',
      androidUndoRequiresVisibleConfirmation: true, androidUndoSummary: 'Two moves available to reverse.',
    } },
  ]), 'Empty response')

  expect(prompt).not.toContain('Undo operations JSON:')
  expect(prompt).not.toContain('Undo operations: 2')
  expect(prompt).not.toContain('Two moves available to reverse.')
})

it.each([{ mode: 'undo' }, { source: 'builtin' }, { toolId: 'android:files.undo_operations' }])('ignores a non-apply receipt in the legacy JSON fallback: %p', identity => {
  const trace = manifestTrace()
  trace.content = JSON.stringify({ ...identity, undoOperations })
  expect(buildAndroidUndoPromptContext(messageWithTraces([trace]), 'Empty response')).not.toContain('Undo operations JSON:')
})

it('redacts sensitive fields in a complete structured manifest', () => {
  const trace = manifestTrace({
    undoOperations: [{
      ...undoOperations[0],
      token: 'fixture-private-value',
    }],
  })
  trace.content = '[output truncated]'
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([trace]), 'Empty response')
  const operations = readPromptOperations(prompt) as Record<string, unknown>[]

  expect(operations).toEqual([{ ...undoOperations[0], token: '[redacted]' }])
  expect(prompt).not.toContain('fixture-private-value')
})

it('preserves complete long URIs when the operation fits the JSON budget', () => {
  const operations = [{
    ...undoOperations[0],
    sourceUri: `content://documents/tree/reports/document/${'report'.repeat(220)}.pdf`,
  }]
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([
    manifestTrace({ undoOperations: operations }),
  ]), 'Empty response')

  expect(readPromptOperations(prompt)).toEqual(operations)
  expect(prompt).not.toContain('[output truncated]')
})

it('omits whole operations at the JSON budget while keeping the remaining manifest parseable', () => {
  const operations = Array.from({ length: 32 }, (_, index) => ({
    ...undoOperations[index % undoOperations.length],
    id: `undo-move-${index}`,
    reason: 'Move "report".\nReturn to original folder.',
  }))
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([
    manifestTrace({ undoOperations: operations }),
  ]), 'Empty response')
  const included = readPromptOperations(prompt) as unknown[]

  expect(included.length).toBeGreaterThan(0)
  expect(included.length).toBeLessThan(operations.length)
  expect(included).toEqual(operations.slice(0, included.length))
  expect(JSON.stringify(included, null, 2).length).toBeLessThanOrEqual(2400)
  expect(JSON.stringify(operations.slice(0, included.length + 1), null, 2).length).toBeGreaterThan(2400)
  expect(prompt).toContain(`${included.length} of 32; ${32 - included.length} omitted`)
  expect(prompt).toContain('Only prepare the listed operations; do not infer omitted operations.')
  expect(prompt).not.toContain('[output truncated]')
})

it('omits an oversized operation intact and can include a later complete operation', () => {
  const operations = [{ ...undoOperations[0], sourceUri: `content://documents/tree/reports/document/${'x'.repeat(2500)}` }, undoOperations[1]]
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([
    manifestTrace({ undoOperations: operations }),
  ]), 'Empty response')

  expect(readPromptOperations(prompt)).toEqual([undoOperations[1]])
  expect(prompt).toContain('1 of 2; 1 omitted')
})

it('states when no complete operation fits instead of exposing an incomplete manifest', () => {
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([
    manifestTrace({ undoOperations: [{ ...undoOperations[0], sourceUri: `content://documents/tree/reports/document/${'x'.repeat(2500)}` }] }),
  ]), 'Empty response')

  expect(prompt).toContain('Undo operations: 0')
  expect(prompt).toContain('0 of 1; 1 omitted')
  expect(prompt).not.toContain('Undo operations JSON:')
  expect(prompt).not.toContain('"truncated": true')
})

it.each([2400, 2401])('only includes an entire operation within the JSON budget: %i characters', size => {
  const operation = { ...undoOperations[0], reason: '' }
  operation.reason = 'x'.repeat(size - JSON.stringify([operation], null, 2).length)
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([
    manifestTrace({ undoOperations: [operation] }),
  ]), 'Empty response')

  if (size === 2400) expect(readPromptOperations(prompt)).toEqual([operation])
  else {
    expect(prompt).not.toContain('Undo operations JSON:')
    expect(prompt).toContain('0 of 1; 1 omitted')
  }
})

it('does not invent a manifest from a damaged legacy receipt', () => {
  const trace = manifestTrace()
  trace.content = '{"undoOperations": [\n[output truncated]'
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([trace]), 'Empty response')

  expect(prompt).not.toContain('Undo operations JSON:')
})

it('counts operations damaged by the integration metadata budget as omitted', () => {
  const operations = Array.from({ length: 32 }, (_, index) => ({
    ...undoOperations[0],
    id: `undo-move-${index}`,
    sourceUri: `content://documents/tree/reports/document/${'s'.repeat(1000)}`,
    sourceParentUri: `content://documents/tree/${'s'.repeat(1000)}`,
    targetParentUri: `content://documents/tree/${'t'.repeat(1000)}`,
  }))
  const metadata = {
    fileOperationReceipts: operations.map(operation => ({ sourceUri: operation.sourceUri, targetUri: operation.targetParentUri })),
    results: operations.map(operation => ({ sourceUri: operation.sourceUri, targetUri: operation.targetParentUri })),
    undoOperations: operations,
  }
  const result = normalizeExternalToolExecutionResult({
    toolId: 'android:files.apply_operations',
    source: 'android',
    name: 'android.files.apply_operations',
    ok: true,
    output: 'File receipt exceeded the text budget.\n[output truncated]',
    metadata,
    diagnostic: { metadata },
  })
  const trace = projectProcessTrace(result.observation.diagnostic)
  expect((trace.metadata?.undoOperations as Record<string, unknown>[])[0]).toMatchObject({ id: '', action: '', sourceUri: '' })
  const prompt = buildAndroidUndoPromptContext(messageWithTraces([trace]), 'Empty response')

  expect(prompt).toContain('Undo operations: 0')
  expect(prompt).toContain('0 of 32; 32 omitted')
  expect(prompt).not.toContain('Undo operations JSON:')
})

it.each(['sourceUri', 'sourceParentUri', 'targetParentUri', 'targetName', 'id', 'conflictPolicy'])(
  'omits a manifest whose %s was emptied by normalization', field => {
    const trace = manifestTrace({ undoOperations: [{ ...undoOperations[0], [field]: '' }] })
    trace.content = '[output truncated]'
    const prompt = buildAndroidUndoPromptContext(messageWithTraces([trace]), 'Empty response')

    expect(prompt).toContain('0 of 1; 1 omitted')
    expect(prompt).not.toContain('Undo operations JSON:')
  },
)

it.each(['report…', 'draft[node-limit].pdf'])(
  'preserves a complete operation with a legitimate filename: %s', name => {
    const operations = [{
      ...undoOperations[0],
      sourceUri: `content://documents/tree/reports/document/${encodeURIComponent(name)}`,
      targetName: name,
    }]
    const metadataPrompt = buildAndroidUndoPromptContext(messageWithTraces([
      manifestTrace({ undoOperations: operations }),
    ]), 'Empty response')
    const legacyTrace = manifestTrace()
    legacyTrace.content = JSON.stringify({ undoOperations: operations })
    const legacyPrompt = buildAndroidUndoPromptContext(messageWithTraces([legacyTrace]), 'Empty response')

    expect(readPromptOperations(metadataPrompt)).toEqual(operations)
    expect(readPromptOperations(legacyPrompt)).toEqual(operations)
  },
)
