const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const vm = require('node:vm')
const { once } = require('node:events')
const { test } = require('node:test')
const { installWebIsolationHeaders } = require('./metro-web-isolation.cjs')

const root = path.resolve(__dirname, '..')

function configuredExclusions(blockList) {
  const config = { watchFolders: [], resolver: { blockList, assetExts: [] }, server: {} }
  const isolatedRequire = name => {
    if (name === 'expo/metro-config') return { getDefaultConfig: () => config }
    if (name === 'path') return path
    if (name === './scripts/metro-web-isolation.cjs') return { installWebIsolationHeaders() {} }
    if (name === './scripts/user-guide') return { writeGuide() {} }
    throw new Error(`Unexpected Metro config dependency: ${name}`)
  }
  isolatedRequire.resolve = name => {
    assert.equal(name, 'animal-island-ui-rn/package.json')
    return path.join(root, 'node_modules', name)
  }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'metro.config.js'), 'utf8'), {
    module: { exports: {} }, require: isolatedRequire, __dirname: root, RegExp,
  }, { filename: 'metro.config.js' })
  return Array.isArray(config.resolver.blockList) ? Array.from(config.resolver.blockList) : [config.resolver.blockList]
}

function assertTaskExclusions(exclusions) {
  const excluded = filename => exclusions.some(pattern => pattern.test(filename))
  assert.equal(excluded(path.join(root, '.codex')), true)
  assert.equal(excluded(path.join(root, '.codex', 'temporary.js')), true)
  assert.equal(excluded(path.join(root, '.codex', 'temporary.js').replaceAll(path.sep, '/')), true)
  assert.equal(excluded(path.join(root, '.codex-assets', 'source.js')), false)
  assert.equal(excluded(path.join(root, 'src', 'index.ts')), false)
}

function assertMetroAcceptsExclusions(exclusions) {
  const config = require('expo/metro-config').getDefaultConfig(root)
  config.resolver.blockList = exclusions
  const metroRoot = path.dirname(require.resolve('metro/package.json'))
  const createFileMap = require(path.join(metroRoot, 'src/node-haste/DependencyGraph/createFileMap.js')).default
  // Construction exercises Metro's real regex-combination contract without
  // building a file map, starting watchers, or writing a cache.
  assert.doesNotThrow(() => createFileMap(config, { watch: false }))
}

test('Metro retains every inherited exclusion when Expo returns an array', () => {
  const inherited = [/[/\\]generated[/\\]/i, /[/\\]vendor-cache[/\\]/i]
  const exclusions = configuredExclusions(inherited)
  assert.equal(exclusions.some(pattern => pattern.test(path.join(root, 'GENERATED', 'output.js'))), true)
  assert.equal(exclusions.some(pattern => pattern.test(path.join(root, 'vendor-cache', 'cached.js'))), true)
  assert.equal(inherited.length, 2)
  assertMetroAcceptsExclusions(exclusions)
  assertTaskExclusions(exclusions)
})

test('Metro preserves a single inherited expression and its matching flags', () => {
  const exclusions = configuredExclusions(/[/\\]generated[/\\]/i)
  assert.equal(exclusions.some(pattern => pattern.test(path.join(root, 'GENERATED', 'output.js'))), true)
  assertMetroAcceptsExclusions(exclusions)
  assertTaskExclusions(exclusions)
})

test('Metro applies task exclusions when there are no inherited exclusions', () => {
  const exclusions = configuredExclusions(undefined)
  assertTaskExclusions(exclusions)
  assertMetroAcceptsExclusions(exclusions)
})

test('Metro keeps the installed Expo defaults when adding task exclusions', () => {
  const defaults = require('expo/metro-config').getDefaultConfig(root).resolver.blockList
  const inherited = Array.isArray(defaults) ? defaults : [defaults]
  const exclusions = configuredExclusions(defaults)
  for (const original of inherited) {
    assert.ok(exclusions.some(pattern => pattern.source === original.source && pattern.flags === original.flags),
      `Missing Expo exclusion: ${original}`)
  }
  assertTaskExclusions(exclusions)
  assertMetroAcceptsExclusions(exclusions)
})

test('Expo root HTML and Metro deep links both enable the SQLite worker', async () => {
  const cliRoot = path.dirname(require.resolve('@expo/cli/package.json'))
  const { ManifestMiddleware } = require(path.join(cliRoot, 'build/src/start/server/middleware/ManifestMiddleware.js'))
  const nativeManifestHandler = ManifestMiddleware.prototype.handleRequestAsync
  installWebIsolationHeaders()
  const firstHandler = ManifestMiddleware.prototype.handleWebRequestAsync
  installWebIsolationHeaders()
  assert.equal(ManifestMiddleware.prototype.handleWebRequestAsync, firstHandler)
  assert.equal(ManifestMiddleware.prototype.handleRequestAsync, nativeManifestHandler)

  const document = '<!doctype html><title>IsleMind</title><main>Existing conversation</main>'
  const manifest = { getSingleHtmlTemplateAsync: async () => document }
  const server = http.createServer((request, response) => {
    if (request.url === '/') {
      // Exercise the real Expo HTML handler before any Metro middleware runs.
      void ManifestMiddleware.prototype.handleWebRequestAsync.call(manifest, request, response)
        .catch(error => { response.statusCode = 500; response.end(String(error)) })
      return
    }
    response.setHeader('Cross-Origin-Embedder-Policy', 'credentialless')
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    response.setHeader('Content-Type', 'text/html')
    response.end(document)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const origin = `http://127.0.0.1:${server.address().port}`
    for (const route of ['/', '/chat/existing-conversation']) {
      const response = await fetch(origin + route)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cross-origin-embedder-policy'), 'credentialless')
      assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin')
      assert.equal(response.headers.get('content-type'), 'text/html')
      assert.equal(await response.text(), document)
    }
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
