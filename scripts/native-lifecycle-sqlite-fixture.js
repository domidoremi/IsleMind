const { DatabaseSync } = require('node:sqlite')

// Host-only persistence for lifecycle and interruption tests. Serialize the
// transactions when multiple runtime owners share the same connection.
function lifecycleSqliteFixture(filename = ':memory:') {
  const native = new DatabaseSync(filename)
  let tail = Promise.resolve()
  const db = {
    async exec(sql) { native.exec(sql) },
    async run(sql, args = []) {
      const result = native.prepare(sql).run(...args)
      return { changes: result.changes, lastInsertRowId: result.lastInsertRowid }
    },
    async getFirst(sql, args = []) { return native.prepare(sql).get(...args) ?? null },
    async getAll(sql, args = []) { return native.prepare(sql).all(...args) },
    transaction(work) {
      const task = tail.then(async () => {
        native.exec('BEGIN IMMEDIATE')
        try { const value = await work(db); native.exec('COMMIT'); return value }
        catch (error) { native.exec('ROLLBACK'); throw error }
      })
      tail = task.then(() => undefined, () => undefined)
      return task
    },
  }
  return { native, provider: { get: async () => db } }
}

module.exports = { lifecycleSqliteFixture }
