'use strict'
const { isDeepStrictEqual: same } = require('node:util')
const { read, check, selected, portableChat, loadLegacy, memoryRestore, cli } = require('./verify-device-return.cjs')

const count = 500, blankTitle = '新对话'
const safeTime = n => Number.isSafeInteger(n) && n >= 0
const defaults = { providerId: null, model: null, systemPrompt: '', temperature: 1, maxTokens: 4096 }
function scopeFixture() {
  return { app: 'islemind', version: 2, providers: [], exportedAt: 1, conversations: Array.from({ length: count }, (_, i) => ({
    id: `scope-${i}`, title: `synthetic exit ${i}`, createdAt: 1, updatedAt: 1,
    messages: [{ id: `msg-${i}`, role: 'user', status: 'done', timestamp: 1, content: `preserve ${i}` }],
  })) }
}

// In valid JSON, each ':' outside a string names one property. A duplicate key
// disappears on parse; reject it even if the last value matches the QA fixture.
function keyCount(json) {
  let count = 0, string = false
  for (let i = 0; i < json.length; i++) {
    if (json[i] === '"') string = !string
    else if (string && json[i] === '\\') i++
    else if (!string && json[i] === ':') count++
  }
  return count
}
function uniqueKeys(text, doc) {
  check(keyCount(text) === keyCount(JSON.stringify(doc)), 'Ambiguous QA JSON.')
}

// Validate the whole input set before loading the production reader or confirming any import.
function validate({ doc: source, text: sourceText }, files) {
  check(same(source, scopeFixture()), 'Invalid synthetic source.')
  uniqueKeys(sourceText, source)
  const originals = new Map(source.conversations.map(c => [c.title, c]))
  const titles = new Set(), ids = new Set(), batches = []
  let bytes = 0
  function copyId(id, format) {
    check(typeof id === 'string' && format.test(id) && !ids.has(id), 'Invalid or reused copy ID.')
    ids.add(id)
  }
  for (const { doc, text } of files) {
    bytes += Buffer.byteLength(text)
    check(bytes <= 16 * 1024 * 1024 && batches.length < count + 1, 'Batch set exceeds QA bounds.')
    const { createdAt, payload, ...envelope } = doc ?? {}
    const { conversations, ...metadata } = payload ?? {}
    check(safeTime(createdAt) && same(envelope, { schema: 'islemind.portable-backup.v2', version: 2, selection: selected }) &&
      same(metadata, { app: 'islemind', version: 2, exportedAt: createdAt, settings: null, providers: [], skills: [], mcpServers: [],
        context: { memories: [], documents: [], chunks: [] } }) &&
      Array.isArray(conversations) && conversations.length > 0 && conversations.length <= count, 'Invalid conversation-only QA batch.')
    for (const chat of conversations) {
      const { id, title, createdAt, updatedAt, messages, ...settings } = chat ?? {}
      check(!titles.has(title), 'Repeated logical conversation.')
      check(same(settings, defaults) && Array.isArray(messages), 'Unexpected chat fields.')
      copyId(id, /^rsfl-copy-[a-f0-9]{32}-c(?:0|[1-9][0-9]{0,2})$/)
      if (title === blankTitle) {
        check(messages.length === 0 && safeTime(createdAt) && safeTime(updatedAt), 'Invalid default conversation.')
      } else {
        const original = originals.get(title)
        check(original && createdAt === original.createdAt && updatedAt === original.updatedAt && messages.length === 1, 'Unexpected QA conversation.')
        const message = messages[0]
        copyId(message?.id, /^rsfl-copy-[a-f0-9]{32}-m(?:0|[1-9][0-9]{0,2})$/)
        check(same(message, { ...original.messages[0], id: message.id }), 'QA message differs.')
      }
      titles.add(title)
    }
    uniqueKeys(text, doc)
    batches.push({ text, conversations })
  }
  check(batches.length >= 2 && titles.size === count + Number(titles.has(blankTitle)), 'Incomplete batch set.')
  return batches
}

function verifyRows(actual, expected) {
  const byTitle = new Map(actual.map(c => [c.title, c]))
  check(actual.length === expected.length && byTitle.size === expected.length && expected.every(c => {
    const restored = byTitle.get(c.title)
    return restored && same(portableChat(restored), portableChat(c)) && restored.temperature === c.temperature &&
      restored.maxTokens === c.maxTokens && restored.systemPrompt === c.systemPrompt
  }), 'Legacy restore or re-export changed a conversation.')
}

async function verifyBatches(source, files) {
  const batches = validate(source, files)
  const port = memoryRestore(loadLegacy()), expected = []
  for (const { text, conversations } of batches) {
    const before = structuredClone(port.rows), writes = port.writes
    for (const confirm of [false, true]) {
      let previews = 0
      const result = await port.runtime.importJson(text, { confirmRestore: preview => {
        check(same(preview.selectedCategories, ['conversations']) && preview.counts.conversations === conversations.length &&
          same(preview.conflicts, []) && same(preview.missingDependencies, []) && preview.preserveSecureState === true &&
          preview.secretsIncluded === false, 'Unexpected legacy preview.')
        previews++
        return confirm
      } })
      check(previews === 1 && port.writes === writes + Number(confirm), 'Unexpected preview or write count.')
      if (confirm) {
        expected.push(...conversations)
        check(result.ok && result.kind === 'islemind' && result.conversations === expected.length, 'Legacy confirmation failed.')
        verifyRows(port.rows, expected)
      } else {
        check(!result.ok && result.reason === 'operation_cancelled' && same(port.rows, before), 'Legacy cancellation changed state.')
      }
    }
  }
  const exported = JSON.parse((await port.runtime.exportJson({ selection: selected })).json)
  check(same(exported.selection, selected), 'Legacy re-export changed selection.')
  verifyRows(exported.payload.conversations, expected)
  return { batches: batches.length, conversations: count, messages: count, blankChats: expected.length - count,
    cancelledWrites: 0, confirmedWrites: port.writes, legacyReexport: true }
}

module.exports = { scopeFixture, verifyBatches }
if (require.main === module) cli(async ([sourcePath, ...paths]) => {
  check(sourcePath && paths.length >= 2 && paths.length <= count + 1,
    'Usage: node verify-batch-return.cjs <scope-fixture.json> <batch-1.json> <batch-2.json> [additional-batch.json ...]')
  function* files() { for (const path of paths) yield read(path) }
  console.log(JSON.stringify(await verifyBatches(read(sourcePath), files())))
})
