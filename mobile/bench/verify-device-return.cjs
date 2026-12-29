'use strict'
// Offline QA only: no device, model call, persistence, or content in diagnostics.
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual: same } = require('node:util')
const { fixture } = require('./replay.cjs')
class CheckFailure extends Error {}
function check(ok, label) { if (!ok) throw new CheckFailure(label) }
function read(file) {
  check(!/^(?:\\\\|\/\/)/.test(path.resolve(file)), 'Use local QA files, not a network path.')
  const stat = fs.lstatSync(file)
  check(stat.isFile() && stat.size <= 16 * 1024 * 1024, 'Expected an ordinary QA JSON file no larger than 16 MiB.')
  const bytes = fs.readFileSync(file)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return { doc: JSON.parse(text), text, sha256: createHash('sha256').update(bytes).digest('hex') }
}
const refFields = c => [c.type, c.title, c.excerpt]
const fields = m => [m.role, m.status, m.timestamp, m.content, m.responseText, m.providerId, m.model, (m.citations ?? []).map(refFields)]
const portableChat = c => [c.id, c.title, c.createdAt, c.updatedAt, c.providerId, c.model,
  c.messages.map(m => [m.id, ...fields(m), (m.citations ?? []).map(r => r.id)])]
const keys = (obj, list) => Object.keys(obj).every(k => list.includes(k))
const selected = { mode: 'selective', categories: ['conversations'] }

function loadLegacy() {
  const legacy = createRequire(path.resolve(process.env.RSFL_LEGACY_ROOT ?? path.join(__dirname, '../..'), 'package.json'))
  legacy('./scripts/provider-intelligence-tests.js') // repo TS/alias loader; native ports are memory fixtures
  return legacy
}

function memoryRestore(legacy, initial = []) {
  let rows = structuredClone(initial), writes = 0
  const load = async () => structuredClone(rows)
  const runtime = legacy('./src/modules/data-management/application/portableDataPayload.ts').createPortableDataPayloadRuntime({
    records: { loadSettings: async () => null, loadProviders: async () => [], loadSkills: async () => [], loadMcpServers: async () => [], loadLanguagePreferenceSource: async () => 'system' },
    conversations: { loadAll: load, loadReplacementSnapshot: load },
    knowledge: { exportSnapshot: async () => ({ memories: [], documents: [], chunks: [] }) },
    workspaces: { listScopeIds: async () => [], exportSnapshots: async () => [], exportActiveScopeLinks: async () => ({}) },
    recovery: { importApplication: async request => {
      const plan = request.buildPlan ? await request.buildPlan() : request
      check(plan?.preserveSecureState === true && same(plan.credentialProviders, []) && same(plan.selection, selected), 'Unsafe legacy recovery plan.')
      rows = structuredClone(plan.conversations); writes++
      return { status: 'committed', cancellationObserved: false }
    } },
    now: () => Date.now(), reportFailure: async () => { throw new CheckFailure('Legacy operation failed.') },
  })
  return { runtime, get rows() { return rows }, get writes() { return writes } }
}

async function run([basePath, devicePath, question, answer, model, ...rest]) {
  check([basePath, devicePath, question, answer, model].every(Boolean) && !rest.length,
    'Usage: node verify-device-return.cjs <synthetic-fixture.json> <android-export.json> <expected-question> <expected-answer> <expected-model>')
  const base = read(basePath).doc
  check(same(base, fixture()), 'Source is not the canonical synthetic 1,000-message QA fixture.')
  const original = base.payload.conversations[0]
  const { doc, text, sha256 } = read(devicePath), p = doc.payload
  check(doc.schema === base.schema && doc.version === 2 && same(doc.selection, selected) &&
    keys(doc, ['schema', 'version', 'createdAt', 'selection', 'payload']) &&
    p?.app === 'islemind' && p.version === 2 && keys(p, ['app','version','exportedAt','settings','providers','skills','mcpServers','context','conversations']) &&
    p.settings === null && [p.providers, p.skills, p.mcpServers].every(a => same(a, [])) &&
    same(p.context, { memories: [], documents: [], chunks: [] }), 'Expected an isolated, conversation-only export.')
  const chats = p.conversations, targets = chats.filter(c => c.title === original.title)
  check(targets.length === 1 && chats.length <= 2 && chats.every(c => c === targets[0] ||
    (c.title === '新对话' && c.messages.length === 0)), 'Unexpected conversations: use only the isolated QA workspace.')
  const copy = targets[0], before = original.messages.length
  check(copy.createdAt === original.createdAt && copy.messages.length === before + 2, 'Expected the original history and exactly one exchange.')
  const ids = new Set([original.id, ...original.messages.flatMap(m => [m.id, ...(m.citations ?? []).map(r => r.id)])])
  function fresh(id) {
    check(typeof id === 'string' && id.length > 0 && !ids.has(id), 'A copy ID is missing, reused, or collides with the original.')
    ids.add(id)
  }
  for (const c of chats) {
    check(c.providerId === null && c.model === null && c.systemPrompt === '' &&
      keys(c, ['id','title','createdAt','updatedAt','providerId','model','systemPrompt','temperature','maxTokens','messages']), 'Unexpected chat data or active model binding.')
    fresh(c.id)
    for (const m of c.messages) {
      check(keys(m, ['id','role','content','responseText','timestamp','status','providerId','model','citations']), 'Unexpected message data.')
      fresh(m.id)
      for (const r of m.citations ?? []) { check(keys(r, ['id','type','title','excerpt']), 'Unexpected citation data.'); fresh(r.id) }
    }
  }
  original.messages.forEach((m, i) => check(same(fields(m), fields(copy.messages[i])), `Historical message or citation differs at position ${i + 1}.`))
  const [q, a] = copy.messages.slice(-2)
  check(q.role === 'user' && a.role === 'assistant' && q.status === 'done' && a.status === 'done' &&
    q.content === question && a.content === answer && (a.responseText ?? a.content) === answer && a.model === model &&
    !q.citations?.length && !a.citations?.length, 'The new exchange or its model differs from the expected fixture.')

  // Load the real legacy store and portable importer/exporter only after both inputs pass QA validation.
  const legacy = loadLegacy()
  const store = legacy('./src/store/chatStore.ts').useChatStore
  store.setState({ conversations: [structuredClone(original)], currentId: null })
  const oldTail = ['旧端独立续写（测试）', '旧端独立回答（测试）']
  for (const [i, content] of oldTail.entries()) await store.getState().addMessage(original.id, {
    id: `legacy-qa-tail-${i}`, role: i ? 'assistant' : 'user', content, status: 'done', timestamp: original.updatedAt + i + 1,
  }, { persist: false })
  const old = store.getState().conversations[0]
  check(old.messages.length === before + 2 && same(old.messages.slice(-2).map(m => m.content), oldTail) &&
    same(portableChat({ ...old, messages: old.messages.slice(0, before), updatedAt: original.updatedAt }), portableChat(original)),
    'The legacy chat store did not independently preserve and continue the original.')
  const port = memoryRestore(legacy, [old]), { runtime } = port
  for (const decision of [false, true]) {
    let previews = 0
    const result = await runtime.importJson(text, { confirmRestore: preview => {
      check(same(preview.selectedCategories, ['conversations']) && preview.counts.conversations === chats.length &&
        same(preview.conflicts, []), 'Unexpected legacy preview or collision with the original.')
      previews++; return decision
    } })
    check(previews === 1 && result.ok === decision && port.writes === Number(decision), 'Cancel/confirm write count differs.')
    if (!decision) check(same(port.rows, [old]), 'Cancelling changed the original.')
  }
  const verifyRows = actual => {
    check(actual.length === chats.length + 1, 'Unexpected number of restored conversations.')
    for (const c of [old, ...chats]) {
      const restored = actual.find(r => r.id === c.id)
      check(restored && same(portableChat(c), portableChat(restored)), 'Legacy restore or re-export changed a branch, message, or citation.')
    }
  }
  verifyRows(port.rows)
  const reexport = JSON.parse((await runtime.exportJson({ selection: selected })).json)
  check(same(reexport.selection, selected), 'Legacy re-export changed selection.')
  verifyRows(reexport.payload.conversations)
  const archivedCitations = original.messages.reduce((n, m) => n + (m.citations?.length ?? 0), 0)
  console.log(JSON.stringify({ deviceSha256: sha256, originalMessages: before, archivedCitations,
    legacyBranchMessages: old.messages.length, deviceBranchMessages: copy.messages.length, blankChats: chats.length - 1, cancelledWrites: 0, confirmedWrites: port.writes, legacyReexport: true }))
}
function cli(action) {
  action(process.argv.slice(2)).catch(e => { console.error(e instanceof CheckFailure ? e.message : 'Could not read the QA files or run the legacy runtime; check inputs and local dependencies.'); process.exitCode = 1 })
}
module.exports = { read, check, selected, portableChat, loadLegacy, memoryRestore, cli }
if (require.main === module) cli(run)
