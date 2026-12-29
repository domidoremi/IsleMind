'use strict'
// Used only by legacy_roundtrip.rs. All persistence is injected memory. The legacy
// exporter, importer, confirmation and merge decisions below are production code.
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')
const { fixture } = require('../../../../bench/replay.cjs')
const legacy = createRequire(path.join(process.env.RSFL_LEGACY_ROOT ?? path.resolve(__dirname, '../../../../..'), 'package.json'))
legacy('./scripts/provider-intelligence-tests.js') // shared TS/alias and native-test loader
const { createPortableDataPayloadRuntime } = legacy('./src/modules/data-management/application/portableDataPayload.ts')

async function run() {
  const { payload, createdAt } = fixture()
  const original = payload.conversations[0]
  Object.assign(original.messages[1], { responseText: '独立回复文本 🌊', providerId: 'fixture-provider', model: 'fixture-model' })
  let rows = [original], writes = 0
  const loadRows = async () => rows
  const runtime = createPortableDataPayloadRuntime({
    records: { loadSettings: async () => null, loadProviders: async () => payload.providers,
      loadSkills: async () => [], loadMcpServers: async () => [], loadLanguagePreferenceSource: async () => 'system' },
    conversations: { loadAll: loadRows, loadReplacementSnapshot: loadRows },
    knowledge: { exportSnapshot: async () => ({ memories: [], documents: [], chunks: [] }) },
    workspaces: { listScopeIds: async () => [], exportActiveScopeLinks: async () => ({}), exportSnapshots: async () => [] },
    recovery: { importApplication: async request => {
      const plan = request.buildPlan ? await request.buildPlan() : request
      assert.deepEqual(plan.selection, { mode: 'selective', categories: ['conversations'] })
      assert.equal(plan.preserveSecureState, true)
      assert.deepEqual(plan.credentialProviders, [])
      rows = plan.conversations
      writes++
      return { status: 'committed', cancellationObserved: false }
    } },
    now: () => createdAt,
    reportFailure: ({ detail, error }) => { throw new Error(`Legacy operation failed at ${detail}`, { cause: error }) },
  })
  const { json } = await runtime.exportJson({ selection: { mode: 'selective', categories: ['providers', 'models', 'conversations'] } })
  process.stdout.write(JSON.stringify(json) + '\n')
  const parts = []
  for await (const part of process.stdin) parts.push(part)
  const copyJson = Buffer.concat(parts).toString('utf8')
  const wire = JSON.parse(copyJson)
  assert.deepEqual(wire.selection, { mode: 'selective', categories: ['conversations'] })
  assert.deepEqual(wire.payload.providers, [])
  assert.equal(wire.payload.conversations[0].rsflRoutingSnapshotV1.primary.modelId, 'workbuddy/fixture')
  assert.deepEqual(wire.payload.conversations[0].rsflRoutingSnapshotV2.groupAlternates, ['c'.repeat(64), 'b'.repeat(64)])

  const baseMessages = original.messages.slice()
  for (const [i, [role, content]] of [['user', '旧端续写'], ['assistant', '旧端回答']].entries())
    original.messages.push({ id: `legacy-new-${i}`, role, status: 'done', timestamp: createdAt + 1 + i, content })
  original.updatedAt = createdAt + 2
  const confirm = (preview, decision, conflicts = []) => {
    assert.deepEqual(preview.selectedCategories, ['conversations'])
    assert.equal(preview.counts.conversations, 1)
    assert.deepEqual(preview.conflicts, conflicts)
    return decision
  }
  const cancelled = await runtime.importJson(copyJson, { confirmRestore: preview => confirm(preview, false) })
  assert.equal(cancelled.ok, false)
  assert.equal(writes, 0)
  const restored = await runtime.importJson(copyJson, { confirmRestore: preview => confirm(preview, true) })
  assert.equal(restored.ok, true)
  assert.equal(writes, 1)
  assert.equal(rows.length, 2)
  const old = rows.find(c => c.id === original.id)
  const copy = rows.find(c => c.id !== original.id)
  assert.ok(old && copy)
  assert.equal(old.messages.length, 1002)
  assert.equal(copy.messages.length, 1002)
  assert.deepEqual(old.messages.slice(-2).map(m => m.content), ['旧端续写', '旧端回答'])
  assert.deepEqual(copy.messages.slice(-2).map(m => m.content), ['Rust 端续写', 'Rust 端回答'])
  assert.equal(copy.providerId, null)
  assert.equal(copy.model, null)
  assert.equal(copy.routingPlan, undefined, 'an RS route must not activate in the legacy client')
  const reexport = await runtime.exportJson({ selection: { mode: 'selective', categories: ['conversations'] } })
  const reexported = JSON.parse(reexport.json).payload.conversations.find(row => row.id === copy.id)
  assert.ok(reexported)
  assert.deepEqual(reexported.rsflRoutingSnapshotV1, wire.payload.conversations[0].rsflRoutingSnapshotV1,
    'the production codec preserves the hint as inert portable metadata')
  assert.deepEqual(reexported.rsflRoutingSnapshotV2, wire.payload.conversations[0].rsflRoutingSnapshotV2,
    'the production codec preserves the ordered group without activating it')
  const oldIds = new Set(old.messages.map(m => m.id))
  assert.equal(new Set(copy.messages.map(m => m.id)).size, copy.messages.length)
  assert.ok(!copy.messages.some(m => oldIds.has(m.id)))
  const fields = (row, keys) => keys.map(k => row[k])
  let excerpts = 0
  for (const [i, src] of baseMessages.entries()) {
    assert.equal(old.messages[i].id, src.id)
    for (const actual of [old.messages[i], copy.messages[i]]) {
      const keys = ['role', 'status', 'timestamp', 'content', 'responseText', 'providerId', 'model']
      assert.deepEqual(fields(actual, keys), fields(src, keys))
    }
    const before = src.citations ?? [], after = copy.messages[i].citations ?? []
    assert.equal(after.length, before.length)
    for (const [index, citation] of before.entries()) {
      assert.notEqual(after[index].id, citation.id)
      assert.deepEqual(fields(after[index], ['type', 'title', 'excerpt']), fields(citation, ['type', 'title', 'excerpt']))
      excerpts++
    }
  }
  assert.equal(excerpts, 71)

  // The exact same export has the same copy ID on every import. Once returned,
  // editing that copy in the legacy app is different from editing the original.
  const initialBranches = structuredClone(rows)
  async function reimport(decision) {
    let previews = 0
    const before = writes
    const result = await runtime.importJson(copyJson, { confirmRestore: preview => {
      previews++
      return confirm(preview, decision, [{ category: 'conversations', id: copy.id }])
    } })
    assert.equal(previews, 1)
    assert.equal(result.ok, decision)
    assert.equal(writes, before + Number(decision))
  }
  await reimport(true)
  assert.deepEqual(rows, initialBranches, 'identical unedited copies are not duplicated')

  const extra = ['回迁后在旧版继续写', '这条回答只在旧版副本里'].map((content, i) => ({
    id: `legacy-copy-new-${i}`, role: i ? 'assistant' : 'user', content,
    status: 'done', timestamp: copy.updatedAt + 1 + i,
  }))
  rows = rows.map(row => row.id === copy.id
    ? { ...row, updatedAt: extra[1].timestamp, messages: [...row.messages, ...extra] } : row)
  const editedBranches = structuredClone(rows)
  await reimport(false)
  assert.deepEqual(rows, editedBranches, 'cancelling preserves the original and every edit to the copy')
  await reimport(true)
  assert.deepEqual(rows, initialBranches, 'confirmation restores the file version of the copy, not a merge of messages')
}
run().catch(err => { console.error(err); process.exitCode = 1 })
