const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const test = require('node:test')

// Exercise the SQL used by the Rust store without a native Rust build. Protobuf
// backfill and encrypted reopen are covered by the Rust store tests separately.
const source = fs.readFileSync(path.join(__dirname, '../crates/core/src/store.rs'), 'utf8')
function queryIn(method) {
  const body = source.slice(source.indexOf(`pub fn ${method}(`))
  return body.match(/"(SELECT command,receipt FROM outbox[^"]+)"/)[1]
}
function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(source.match(/CREATE TABLE IF NOT EXISTS outbox\([^;]+;/)[0])
  db.exec(source.match(/ALTER TABLE outbox ADD COLUMN client_device_id[^";]+;[\s\S]*?receipt_status[^";]+;/)[0])
  db.exec(source.match(/CREATE INDEX IF NOT EXISTS outbox_pairing_status[^;]+;/)[0])
  const insert = db.prepare('INSERT INTO outbox(id,command,digest,receipt,client_device_id,pairing_epoch,receipt_status) VALUES(?,?,?,?,?,?,?)')
  const add = (id, peer, epoch, status) => insert.run(id, Buffer.from(id), Buffer.alloc(32), status ? Buffer.from([status]) : null, peer, epoch, status)
  add('old-pending', 'phone', 'epoch', 0)
  add('old-running', 'phone', 'epoch', 3)
  for (const [peer, epoch] of [['phone', 'epoch'], ['other-phone', 'epoch'], ['phone', 'old-epoch']]) {
    for (let i = 0; i < 150; i++) add(`${peer}-${epoch}-${i}`, peer, epoch, 5)
  }
  return db
}

test('exact recovery uses the command ID even outside recent history and requires its pairing', () => {
  const db = fixture()
  try {
    const exact = db.prepare(queryIn('outbox_command'))
    assert.equal(Buffer.from(exact.get('old-pending', 'phone', 'epoch').command).toString(), 'old-pending')
    assert.equal(exact.get('old-pending', 'other-phone', 'epoch'), undefined)
    assert.equal(exact.get('old-pending', 'phone', 'old-epoch'), undefined)
  } finally { db.close() }
})

test('pairing is filtered before the terminal window and every unfinished command remains visible', () => {
  const db = fixture()
  try {
    const visible = db.prepare(queryIn('outbox_for_pairing'))
    const rows = visible.all('phone', 'epoch')
    const ids = rows.map(row => Buffer.from(row.command).toString())
    assert.equal(rows.length, 102)
    assert.ok(ids.includes('old-pending'))
    assert.ok(ids.includes('old-running'))
    assert.ok(ids.includes('phone-epoch-149'))
    assert.equal(ids.includes('phone-epoch-0'), false)
    assert.equal(ids.some(id => id.startsWith('other-phone-') || id.startsWith('phone-old-epoch-')), false)
    db.prepare(source.match(/"(UPDATE outbox SET receipt=\?,receipt_status=\? WHERE id=\?)"/)[1]).run(Buffer.from([8]), 8, 'old-pending')
    assert.equal(visible.all('phone', 'epoch').length, 101)
  } finally { db.close() }
})
