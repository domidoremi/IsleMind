'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { scopeFixture, verifyBatches } = require('./verify-batch-return.cjs')

const source = scopeFixture()
const blank = { title: '新对话', createdAt: 2, updatedAt: 2, messages: [] }
function batch(rows, part) {
  const prefix = `rsfl-copy-${String(part).padStart(32, '0')}`
  let message = 0
  const conversations = rows.map((c, i) => ({ ...c, id: `${prefix}-c${i}`,
    providerId: null, model: null, systemPrompt: '', temperature: 1, maxTokens: 4096,
    messages: c.messages.map(m => ({ ...m, id: `${prefix}-m${message++}` })),
  }))
  return { schema: 'islemind.portable-backup.v2', version: 2, createdAt: 2,
    selection: { mode: 'selective', categories: ['conversations'] },
    payload: { app: 'islemind', version: 2, exportedAt: 2, settings: null, providers: [], skills: [], mcpServers: [],
      context: { memories: [], documents: [], chunks: [] }, conversations },
  }
}
const file = doc => ({ doc, text: JSON.stringify(doc) })
const verify = docs => verifyBatches(file(source), docs.map(file))
const parts = () => [batch(source.conversations.slice(0, 250), 1), batch(source.conversations.slice(250), 2)]

test('legacy preview, cancel, confirm and re-export across unordered batches', async () => {
  const rows = source.conversations
  const docs = [batch(rows.slice(400).reverse(), 1), batch([blank, ...rows.slice(0, 200)], 2), batch(rows.slice(200, 400), 3)]
  assert.deepEqual(await verify(docs), { batches: 3, conversations: 500, messages: 500, blankChats: 1,
    cancelledWrites: 0, confirmedWrites: 3, legacyReexport: true })
})

test('logical duplicate with fresh IDs cannot mask a missing conversation; omission alone also fails', async () => {
  const [first] = parts()
  await assert.rejects(verify([first, batch(source.conversations.slice(249, 499), 2)]), /Repeated logical conversation/)
  await assert.rejects(verify([first, batch(source.conversations.slice(250, 499), 2)]), /Incomplete batch set/)
})

test('copy IDs must be unique across batches even for different logical records', async () => {
  for (const kind of ['chat', 'message']) {
    const docs = parts(), [a, b] = docs.map(d => d.payload.conversations[0])
    if (kind === 'chat') b.id = a.id
    else b.messages[0].id = a.messages[0].id
    await assert.rejects(verify(docs), /reused copy ID/)
  }
})

test('tampering or extra non-QA data in a later batch is rejected', async () => {
  for (const change of [
    p => { p.conversations[0].messages[0].content = 'wrong' },
    p => { p.conversations[0].messages[0].timestamp = 2 },
    p => { p.conversations[0].messages[0].extra = 'not in fixture' },
    p => { p.conversations[0].title = 'not in fixture' },
    p => { p.providers = [{ id: 'not in fixture' }] },
  ]) {
    const docs = parts()
    change(docs[1].payload)
    await assert.rejects(verify(docs), /QA message differs|Unexpected QA conversation|Invalid conversation-only QA batch/)
  }
  const files = parts().map(file)
  files[1].text = files[1].text.replace('"providers":[]', '"providers":[{"id":"not in fixture"}],"providers":[]')
  files[1].doc = JSON.parse(files[1].text)
  await assert.rejects(verifyBatches(file(source), files), /Ambiguous QA JSON/)
})

test('the optional empty conversation can occur only once in the entire set', async () => {
  await assert.rejects(verify([...parts(), batch([blank], 3), batch([blank], 4)]), /Repeated logical conversation/)
})
