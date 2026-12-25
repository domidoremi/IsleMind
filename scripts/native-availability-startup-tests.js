const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { transformTypeScriptModule, parseTypeScriptModule } = require('./node-ts-support')
const { instrumentQualificationStartupRoot, assertQualificationStartupReady } = require('./native-availability-qualification')

const root = path.resolve(__dirname, '..')
const filename = path.join(root, 'scripts/native-availability-entry.tsx')
const entry = transformTypeScriptModule(fs.readFileSync(filename, 'utf8'), filename)

function fixture() {
  const writes = [], presentations = []
  const native = {
    packageName: 'com.islemind.stage9', mode: 'app', runId: 'synthetic-startup',
    presented() {
      let resolve, reject
      const promise = new Promise((yes, no) => { resolve = yes; reject = no })
      presentations.push({ resolve, reject })
      return promise
    },
  }
  const imports = {
    react: {}, 'react/jsx-runtime': {},
    'react-native': { AppState: { currentState: 'active', addEventListener() {} }, NativeModules: { Stage9: native } },
    expo: { registerRootComponent() {} },
    'expo-file-system': {
      Paths: { document: 'synthetic://disposable-not-a-real-directory' },
      File: class {
        constructor(...parts) { this.uri = parts.join('/') }
        write(value) { writes.push({ uri: this.uri, value: JSON.parse(value) }) }
      },
    },
    '../src/i18n': { initI18n() {} },
    '../src/store/settingsStore': { useSettingsStore: { getState: () => ({ settings: {
      autoUpdateCheckEnabled: false, lastPreferredModel: { model: 'synthetic-model' },
    } }) } },
  }
  const context = vm.createContext({
    __DEV__: false, HermesInternal: {},
    performance: { now: () => 12, memory: { usedJSHeapSize: 1024, totalJSHeapSize: 2048 } },
    require(name) {
      assert(Object.hasOwn(imports, name), `Unexpected qualification dependency: ${name}`)
      return imports[name]
    },
  })
  vm.runInContext(entry, context, { filename })
  return { context, writes, presentations }
}

const ready = { bootstrapReady: true, fontsReady: true }
const rendered = { uptimeMs: 100, activityElapsedMs: 20, processElapsedMs: 30 }
async function flush() { await Promise.resolve(); await Promise.resolve() }

test('bootstrap completion cannot present or write startup while the root still waits for fonts', () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady({ initialErrors: 0 })
  assert.equal(presentations.length, 0)
  assert.equal(writes.length, 0)
})

test('startup waits for root commit and the native presentation reply, then writes one exact ready receipt', async () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady({ initialErrors: 0 })
  const dispose = context.__stage9AppReady(ready)
  assert.equal(typeof dispose, 'function')
  assert.equal(presentations.length, 1)
  assert.equal(writes.length, 0)
  presentations[0].resolve(rendered)
  await flush()
  assert.equal(writes.length, 1)
  const result = writes[0].value
  assert.equal(result.id, 'synthetic-startup')
  assert.equal(result.name, 'startup')
  assert.equal(result.value.startupPhase, 'root-navigation-presented')
  assert.equal(result.value.bootstrapReady, true)
  assert.equal(result.value.fontsReady, true)
  assert.equal(result.value.initialErrors, 0)
  assert.equal(result.value.activityElapsedMs, 20)
  assert.equal(result.value.hermes, true)
  assert.equal(result.value.dev, false)
  assert.equal(assertQualificationStartupReady(result.value), true)
  context.__stage9BootstrapReady({ initialErrors: 0 })
  context.__stage9AppReady(ready)
  assert.equal(presentations.length, 1)
  assert.equal(writes.length, 1)
})

test('root-first notification still waits for bootstrap diagnostics', async () => {
  const { context, writes, presentations } = fixture()
  context.__stage9AppReady(ready)
  assert.equal(presentations.length, 0)
  context.__stage9BootstrapReady({ initialErrors: 2 })
  assert.equal(presentations.length, 1)
  presentations[0].resolve(rendered)
  await flush()
  assert.equal(writes[0].value.value.initialErrors, 2)
})

test('an unmounted root cannot turn a late native reply into a ready receipt, and a new commit can be measured', async () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady({ initialErrors: 0 })
  const dispose = context.__stage9AppReady(ready)
  dispose()
  context.__stage9AppReady(ready)
  assert.equal(presentations.length, 2)
  presentations[0].resolve(rendered)
  await flush()
  assert.equal(writes.length, 0)
  presentations[1].resolve({ ...rendered, activityElapsedMs: 40 })
  await flush()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].value.value.activityElapsedMs, 40)
})

test('presentation failure is an error receipt, never a successful startup', async () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady({ initialErrors: 0 })
  context.__stage9AppReady(ready)
  presentations[0].reject(new Error('synthetic presentation unavailable'))
  await flush()
  assert.equal(writes.length, 1)
  assert.match(writes[0].value.error, /synthetic presentation unavailable/)
  assert.equal(writes[0].value.value, undefined)
})

test('invalid root-readiness callbacks do not initiate native measurement', () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady({ initialErrors: 0 })
  assert.throws(() => context.__stage9AppReady({ bootstrapReady: true, fontsReady: false }), /root is not ready/)
  assert.equal(presentations.length, 0)
  assert.equal(writes.length, 0)
})

function stagedRootGate() {
  const rootFile = path.join(root, 'app/_layout.tsx')
  const source = instrumentQualificationStartupRoot(fs.readFileSync(rootFile, 'utf8'))
  const ast = parseTypeScriptModule(source, rootFile)
  const layout = ast.program.body.find(node => node.type === 'ExportDefaultDeclaration').declaration
  const declarations = ['boot', 'fontsReady', 'appReady'].map(name => layout.body.body.find(node =>
    node.type === 'VariableDeclaration' && node.declarations.some(value => value.id.name === name)))
  const effect = layout.body.body[layout.body.body.indexOf(declarations[2]) + 1]
  const types = require('@babel/types'), generate = require('@babel/generator').default
  const gate = transformTypeScriptModule(generate(types.program([...declarations, effect])).code, rootFile)
  return new Function('useBootstrap', 'useAppFontsReady', 'useLayoutEffect', 'useEffect', 'globalThis', gate)
}

test('staged actual root gates the callback on bootstrap and fonts, after the effect commits', () => {
  const execute = stagedRootGate()
  for (const [bootstrapReady, fontsReady] of [[false, false], [false, true], [true, false], [true, true]]) {
    const effects = [], passive = [], observations = []
    const dispose = () => undefined
    execute(() => ({ ready: bootstrapReady }), () => fontsReady, work => effects.push(work), work => passive.push(work), {
      __stage9AppReady(detail) { observations.push(detail); return dispose },
    })
    assert.equal(observations.length, 0, 'rendering alone must not announce a committed root')
    assert.equal(effects.length, 1, 'root lifetime must be bound to commit-phase layout setup/cleanup')
    assert.equal(passive.length, 0, 'passive cleanup leaves a committed-unmount to reply gap')
    const cleanup = effects[0]()
    assert.equal(observations.length, Number(bootstrapReady && fontsReady))
    if (bootstrapReady && fontsReady) {
      assert.deepEqual(observations[0], ready)
      assert.equal(cleanup, dispose)
    } else assert.equal(cleanup, undefined)
  }
})

test('committed readiness loss revokes the old presentation before any passive cleanup', async () => {
  const { context, writes, presentations } = fixture()
  const execute = stagedRootGate(), layouts = [], passive = []
  const render = fontsReady => execute(() => ({ ready: true }), () => fontsReady,
    work => layouts.push(work), work => passive.push(work), context)
  context.__stage9BootstrapReady({ initialErrors: 0 })
  render(true)
  const cleanup = layouts.shift()()
  assert.equal(presentations.length, 1)
  render(false)
  cleanup()
  assert.equal(layouts.shift()(), undefined)
  assert.equal(passive.length, 0)
  presentations[0].resolve(rendered)
  await flush()
  assert.equal(writes.length, 0)
  render(true)
  layouts.shift()()
  presentations[1].resolve(rendered)
  await flush()
  assert.equal(writes.length, 1)
})

test('staging refuses missing, duplicated or already instrumented root anchors', () => {
  const source = fs.readFileSync(path.join(root, 'app/_layout.tsx'), 'utf8')
  const anchor = '  const appReady = boot.ready && fontsReady'
  assert.throws(() => instrumentQualificationStartupRoot(source.replace(anchor, '')), /anchor changed/)
  assert.throws(() => instrumentQualificationStartupRoot(source + '\n' + anchor), /anchor changed/)
  assert.throws(() => instrumentQualificationStartupRoot(instrumentQualificationStartupRoot(source)), /uninstrumented source/)
  const staged = instrumentQualificationStartupRoot(source.replace(/\r\n/g, '\n'))
  assert.equal(staged.includes('\r\n'), false)
})

test('qualification rejects bootstrap-only, incomplete-font and unavailable timing receipts', () => {
  const value = { ...rendered, jsElapsedMs: 12, ...ready, startupPhase: 'root-navigation-presented',
    hermes: true, dev: false, initialErrors: 0 }
  assert.equal(assertQualificationStartupReady(value), true)
  for (const mutation of [
    { startupPhase: undefined }, { bootstrapReady: false }, { fontsReady: false },
    { initialErrors: 1 }, { dev: true }, { hermes: false }, { activityElapsedMs: NaN }, { processElapsedMs: -1 },
  ]) assert.throws(() => assertQualificationStartupReady({ ...value, ...mutation }))
})
