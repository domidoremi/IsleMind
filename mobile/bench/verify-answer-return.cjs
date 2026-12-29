'use strict'
const { writeFileSync } = require('node:fs')
const { isDeepStrictEqual: same } = require('node:util')
const { read, check, selected, portableChat, loadLegacy, memoryRestore, cli } = require('./verify-device-return.cjs')

const createdAt = 1764547200000
const variants = { a1: 'a1', a2: 'a2-new' }
const expectedOrder = ['q1', 'a1', 'q2', 'a2-new']
const fixture = {
  id: 'rsfl-answer-versions', title: 'RSFL QA Answer Versions', createdAt, updatedAt: createdAt + 7,
  answerVersionSelections: variants,
  messages: [
    ['q1'], ['a1'], ['a1-new', 'a1'], ['q2'], ['a2'], ['a2-new', 'a2'], ['a2-stop', 'a2', 'cancelled'],
  ].map(([id, parent, status = 'done'], index) => {
    const role = id.startsWith('q') ? 'user' : 'assistant'
    return { id, role, status, timestamp: createdAt + index + 1, content: `RSFL-${id}`,
      ...(parent && { answerVersionOf: parent }),
      ...(role === 'assistant' && { citations: [{ id: `ref-${id}`, type: 'knowledge', title: `Source ${id}`, excerpt: `Evidence ${id}` }] }) }
  }),
}

async function generate(legacy) {
  const port = memoryRestore(legacy, [fixture])
  const { json } = await port.runtime.exportJson({ selection: selected })
  const rows = JSON.parse(json).payload.conversations
  check(rows.length === 1 && same(rows[0].answerVersionSelections, variants) &&
    fixture.messages.every((expected, i) => {
      const actual = rows[0].messages[i]
      return actual?.id === expected.id && actual.answerVersionOf === expected.answerVersionOf &&
        same(actual.citations, expected.citations)
    }) && rows[0].messages.length === 7, 'Legacy export changed the synthetic answer choices.')
  return json
}

async function verify(legacy, android) {
  const original = JSON.parse(await generate(legacy)).payload.conversations[0]
  const { doc, text, sha256 } = android
  const { createdAt: stamp, payload, ...envelope } = doc ?? {}
  const { conversations, ...metadata } = payload ?? {}
  check(Number.isSafeInteger(stamp) && stamp >= 0 && same(envelope, { schema: 'islemind.portable-backup.v2', version: 2, selection: selected }) &&
    same(metadata, { app: 'islemind', version: 2, exportedAt: stamp, settings: null, providers: [], skills: [], mcpServers: [],
      context: { memories: [], documents: [], chunks: [] } }) && conversations?.length === 1,
  'Expected a single conversation-only Android QA export.')
  const { id, messages, ...chat } = conversations[0]
  const m = typeof id === 'string' && /^(rsfl-copy-[a-f0-9]{32}-)c0$/.exec(id)
  check(m && same(chat, { title: original.title, createdAt: original.createdAt, updatedAt: original.updatedAt,
    providerId: null, model: null, systemPrompt: '', temperature: 1, maxTokens: 4096 }) &&
    Array.isArray(messages) && messages.length === expectedOrder.length, 'Wrong conversation or answer count.')
  let reference = 0
  expectedOrder.forEach((originalId, i) => {
    const { id: _, answerVersionOf: _parent, citations, ...expected } = fixture.messages.find(row => row.id === originalId)
    check(same(messages[i], { ...expected, id: `${m[1]}m${i}`,
      ...(citations && { citations: citations.map(c => ({ ...c, id: `${m[1]}s${reference++}` })) }) }),
    `Selected message or its citation differs at position ${i + 1}.`)
  })
  const port = memoryRestore(legacy, [original])
  for (const confirm of [false, true]) {
    let previews = 0
    const result = await port.runtime.importJson(text, { confirmRestore: preview => {
      previews++
      check(same(preview.selectedCategories, ['conversations']) && preview.counts.conversations === 1 &&
        same(preview.conflicts, []) && preview.preserveSecureState && !preview.secretsIncluded, 'Unexpected legacy import plan.')
      return confirm
    } })
    check(previews === 1 && result.ok === confirm && port.writes === Number(confirm), 'Unexpected legacy confirmation or write.')
    if (!confirm) check(same(port.rows, [original]), 'Cancelling changed the original.')
  }
  function verifyBoth(rows) {
    const originalRow = rows.find(row => row.id === original.id)
    const copy = rows.find(row => row.id === id)
    check(rows.length === 2 && originalRow && copy, 'Expected the original and one restored copy.')
    // The legacy restore plan can materialize optional properties with undefined values.
    check(same(JSON.parse(JSON.stringify(originalRow)), original),
      'Legacy reimport or export changed the original conversation or its answer choices.')
    check(same(portableChat(copy), portableChat(conversations[0])),
      'Legacy reimport or export changed the restored copy.')
  }
  verifyBoth(port.rows)
  const { json } = await port.runtime.exportJson({ selection: selected })
  verifyBoth(JSON.parse(json).payload.conversations)
  return { exportSha256: sha256, originalMessages: original.messages.length, selectedMessages: messages.length,
    selectedCitations: reference, cancelledWrites: 0, confirmedWrites: port.writes, legacyReexport: true }
}

if (require.main === module) cli(async ([command, file, ...rest]) => {
  check(!rest.length && file && ['fixture', 'verify'].includes(command),
    'Usage: node verify-answer-return.cjs fixture <new-file.json> | verify <android-export.json>')
  if (command === 'fixture') {
    writeFileSync(file, await generate(loadLegacy()), { flag: 'wx', encoding: 'utf8' })
  } else {
    const android = read(file)
    console.log(JSON.stringify(await verify(loadLegacy(), android)))
  }
})
