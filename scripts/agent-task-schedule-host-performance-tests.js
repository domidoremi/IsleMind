const { test } = require('node:test')
const assert = require('node:assert/strict')
const { SCHEMA, REPORT_PREFIX, collectScenarios } = require('./agent-task-schedule-host-performance')
const { summarize } = require('./provider-performance-baseline')

function fixture() {
  return ['once', 'daily', 'weekly'].map(repeat => ({ schema: SCHEMA, repeat,
    scope: 'host-synthetic-not-android', nativeQualified: false, samples: 30, warmups: 5, retainedTerminalClaims: 1000,
    priorRevisionClaims: 500, latestOrder: 'plan-revision',
    definitionSource: 'sqlite', definitionBinding: 'revision-and-digest', admissionDefinitionReads: 2, bindingRecheck: 'dispatch-transaction',
    conversationSource: 'sqlite', conversationMessages: 128, conversationMessageTextLength: 512,
    admissionConversationReads: 1, admissionConversationSummaryReads: 1,
    operationPreparation: 'session-with-empty-catalog', operationCatalogReads: 1, operationConversationMessages: 0,
    contextPreparation: 'assembler-with-sqlite', admissionContextWrites: 1, contextVerifiedAfterReopen: true,
    managementSavedPlans: 100, managementPageSize: 20, managementPeerTextLength: 1024,
    metrics: Object.fromEntries(['admission', 'settlement', 'recoveryObservation', 'interruptedReconciliation', 'planManagement'].map(name => {
      const latencySamplesMs = Array.from({ length: 30 }, (_, index) => index + 1)
      return [name, { latencySamplesMs, ...summarize(latencySamplesMs) }]
    })), memorySamples: Array.from({ length: 30 }, () => ({ rssBefore: 200, rssAfter: 220, heapUsedBefore: 100, heapUsedAfter: 120 })),
    maxObservedRssBytes: 220, maxObservedHeapUsedBytes: 120,
  }))
}

const output = scenarios => ['unrelated Jest output', ...scenarios.map(value => `    ${REPORT_PREFIX}${JSON.stringify(value)}`),
  'Tests: 3 passed'].join('\n')

test('extracts only explicit host records, preserves raw samples and returns a stable repeat order', () => {
  const scenarios = fixture()
  assert.deepEqual(collectScenarios(output([...scenarios].reverse())), scenarios)
  assert.equal(collectScenarios(output(scenarios))[0].nativeQualified, false)
})

for (const name of ['missing', 'duplicate', 'unknown']) {
  test(`rejects ${name} scenario inventory`, () => {
    const scenarios = fixture()
    if (name === 'missing') scenarios.pop()
    else if (name === 'duplicate') scenarios[2] = scenarios[0]
    else scenarios[2].repeat = 'monthly'
    assert.throws(() => collectScenarios(output(scenarios)), /Missing or duplicate/)
  })
}

for (const field of ['nativeQualified', 'samples', 'warmups', 'retainedTerminalClaims', 'priorRevisionClaims', 'latestOrder',
  'admissionDefinitionReads', 'managementSavedPlans', 'managementPageSize', 'managementPeerTextLength']) {
  test(`rejects a forged or different ${field} condition`, () => {
    const scenarios = fixture()
    scenarios[0][field] = field === 'nativeQualified' ? true : field === 'latestOrder' ? 'due-at' : 1
    assert.throws(() => collectScenarios(output(scenarios)), /measurement conditions/)
  })
}

test('rejects in-memory Agent lookups or records without the SQLite admission condition', () => {
  const scenarios = fixture()
  scenarios[1].definitionSource = 'memory'
  assert.throws(() => collectScenarios(output(scenarios)), /measurement conditions/)
  delete scenarios[1].definitionSource
  assert.throws(() => collectScenarios(output(scenarios)), /measurement conditions/)
})

test('rejects a missing or revision-only Agent binding and pre-digest measurements', () => {
  const scenarios = fixture()
  delete scenarios[2].definitionBinding
  assert.throws(() => collectScenarios(output(scenarios)), /measurement conditions/)
  scenarios[2].definitionBinding = 'revision-only'
  assert.throws(() => collectScenarios(output(scenarios)), /measurement conditions/)
  scenarios[2].definitionBinding = 'revision-and-digest'
  scenarios[2].schema = 'islemind.agent-task-schedule-host-performance.v5'
  assert.throws(() => collectScenarios(output(scenarios)), /measurement conditions/)
})

for (const [field, replacement] of [['conversationSource', 'memory'], ['conversationMessages', 0],
  ['conversationMessageTextLength', 1], ['admissionConversationReads', 2], ['admissionConversationSummaryReads', 0],
  ['operationPreparation', 'mock'], ['operationCatalogReads', 0], ['operationConversationMessages', 128],
  ['contextPreparation', 'mock'], ['admissionContextWrites', 0], ['admissionContextWrites', 2],
  ['contextVerifiedAfterReopen', false], ['schema', 'islemind.agent-task-schedule-host-performance.v9'],
  ['bindingRecheck', 'before-dispatch'], ['schema', 'islemind.agent-task-schedule-host-performance.v8'],
  ['schema', 'islemind.agent-task-schedule-host-performance.v7'],
  ['schema', 'islemind.agent-task-schedule-host-performance.v6']]) {
  test(`the schedule baseline requires the SQLite conversation workload: ${field}`, () => {
    const scenarios = fixture()
    scenarios[0][field] = replacement
    assert.throws(() => collectScenarios(output(scenarios)), /measurement conditions/)
    delete scenarios[0][field]
    assert.throws(() => collectScenarios(output(scenarios)), /measurement conditions/)
  })
}

test('an already-settled restart measurement cannot substitute for interrupted reconciliation', () => {
  const scenarios = fixture()
  delete scenarios[1].metrics.interruptedReconciliation
  assert.throws(() => collectScenarios(output(scenarios)), /raw samples/)
})

test('a recovered run observation cannot substitute for the full saved-plan management page', () => {
  const scenarios = fixture()
  delete scenarios[0].metrics.planManagement
  assert.throws(() => collectScenarios(output(scenarios)), /raw samples/)
})

for (const [name, field] of [['admission', 'p95Ms'], ['settlement', 'p95Ms'], ['recoveryObservation', 'p95Ms'],
  ['interruptedReconciliation', 'p95Ms'], ['planManagement', 'p95Ms'],
  ['settlement', 'p50Ms'], ['recoveryObservation', 'minMs'], ['settlement', 'maxMs'], ['admission', 'percentileMethod']]) {
  test(`rejects ${name} ${field} that disagrees with the raw samples`, () => {
    const scenarios = fixture()
    scenarios[0].metrics[name][field] = field === 'percentileMethod' ? 'linear' : 0
    assert.throws(() => collectScenarios(output(scenarios)), /statistics do not match/)
  })
}

test('rejects settlement before admission for the same sample even when both distributions match', () => {
  const scenarios = fixture()
  scenarios[1].metrics.settlement.latencySamplesMs.reverse()
  assert.throws(() => collectScenarios(output(scenarios)), /settlement precedes admission/)
})

for (const name of ['negative', 'missing sample', 'wrong maximum']) {
  test(`rejects ${name} observed-memory records without treating endpoints as peaks`, () => {
    const scenarios = fixture()
    if (name === 'negative') scenarios[0].memorySamples[0].rssAfter = -1
    else if (name === 'missing sample') scenarios[0].memorySamples.pop()
    else scenarios[0].maxObservedHeapUsedBytes++
    assert.throws(() => collectScenarios(output(scenarios)), /observed memory does not match/)
  })
}
