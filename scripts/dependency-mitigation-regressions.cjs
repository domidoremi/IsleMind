const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { test } = require('node:test')

test('deepmerge retains ordinary merging and does not copy a poisoned prototype', () => {
  const directory = path.dirname(require.resolve('deepmerge/package.json'))
  const bundled = fs.readFileSync(path.join(directory, 'dist/cjs.js'), 'utf8')
  const predicate = new Function(`${bundled.split('function emptyTarget(val)')[0]}\nreturn isMergeableObject;`)()
  const source = { exports: {} }
  new Function('require', 'module', 'exports', fs.readFileSync(path.join(directory, 'index.js'), 'utf8'))(
    name => { assert.equal(name, 'is-mergeable-object'); return predicate }, source, source.exports)
  for (const merge of [source.exports, require(path.join(directory, 'dist/cjs.js')),
    require(path.join(directory, 'dist/umd.js'))]) {
    const input = Object.create(null)
    input.__proto__ = { poisoned: true }
    const result = merge(input, {})
    assert.equal(Object.getPrototypeOf(result), Object.prototype)
    assert.equal(result.poisoned, undefined)
    assert.equal({}.poisoned, undefined)
    assert.deepEqual(merge({ items: [1] }, { items: [2] }), { items: [1, 2] })
  }
})

test('Zod v3 CJS and ESM bound invalid issues and async fan-out without truncating valid arrays', async () => {
  const variants = [require('zod'), require('zod/v3'), await import('zod'), await import('zod/v3')]
  for (const { z } of variants) {
    const invalid = z.array(z.number()).safeParse(Array(100000).fill('invalid'))
    assert.equal(invalid.success, false)
    assert.ok(invalid.error.issues.length > 0 && invalid.error.issues.length <= 1000)
    const constrained = z.array(z.number()).max(1).safeParse(Array(100000).fill(1))
    assert.equal(constrained.success, false)
    assert.equal(constrained.error.issues[0].code, 'too_big')
    const valid = Array(2000).fill(2)
    assert.deepEqual(await z.array(z.number()).parseAsync(valid), valid)
    assert.equal(z.union([z.array(z.number()), z.array(z.string())]).safeParse(Array(2000).fill('valid')).success, true)
    let active = 0, peak = 0
    const asynchronous = z.array(z.number().transform(async value => {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      return value
    }))
    assert.deepEqual(await asynchronous.parseAsync(Array(256).fill(1)), Array(256).fill(1))
    assert.ok(peak <= 64)
  }
})

test('glob and minimatch cancellation, public exports, matching and preprocessing regressions', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'dependency-backport-tests.js')], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr || result.stdout)
})
