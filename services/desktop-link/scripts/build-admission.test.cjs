const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

const root = path.resolve(__dirname, '../../..')
const pluginId = './plugins/android-desktop-link/withAndroidDesktopLink'

function configure(env = {}) {
  const context = { module: { exports: {} }, process: { env } }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'app.config.js'), 'utf8'), context)
  const config = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8')).expo
  return context.module.exports({ config })
}

test('clean local, CI and EAS builds omit internal desktop native inputs by default', () => {
  for (const env of [{}, { CI: 'true' }, { EAS_BUILD_PROFILE: 'google-play' }, { ISLEMIND_DESKTOP_LINK_ENABLED: '0' }]) {
    const config = configure(env)
    assert.equal(config.extra.desktopLinkEnabled, false)
    assert.equal(config.plugins.includes(pluginId), false)
  }
})

test('an explicit build admission includes the plugin and public availability flag', () => {
  const config = configure({ ISLEMIND_DESKTOP_LINK_ENABLED: '1' })
  assert.equal(config.extra.desktopLinkEnabled, true)
  assert.equal(config.plugins.filter(plugin => plugin === pluginId).length, 1)
  assert.throws(() => configure({ ISLEMIND_DESKTOP_LINK_ENABLED: 'true' }), /must be 0 or 1/)
})

function applyNativeInputs(availableAbis) {
  const writes = []
  let dangerousMod
  const source = path.join(root, 'plugins/android-desktop-link/withAndroidDesktopLink.js')
  const context = {
    module: { exports: {} },
    __dirname: path.dirname(source),
    require(id) {
      if (id === 'path') return path
      if (id === 'fs') return {
        existsSync(file) { return availableAbis.some(abi => file === path.join(path.dirname(source), 'jniLibs', abi, 'libdesktop_link_android.so')) },
        mkdirSync(file) { writes.push(['mkdir', file]) },
        copyFileSync(from, to) { writes.push(['copy', from, to]) },
      }
      assert.equal(id, '@expo/config-plugins')
      return {
        withMainApplication(config) { return config },
        withAppBuildGradle(config) { return config },
        withDangerousMod(config, [, mod]) { dangerousMod = mod; return config },
      }
    },
  }
  vm.runInNewContext(fs.readFileSync(source, 'utf8'), context)
  context.module.exports({ android: { package: 'com.islemind.app' } })
  return { writes, run: () => dangerousMod({ modRequest: { platformProjectRoot: path.join(root, 'android') } }) }
}

test('an admitted build requires both native ABIs before copying any generated files', () => {
  for (const available of [[], ['arm64-v8a'], ['x86_64']]) {
    const mod = applyNativeInputs(available)
    assert.throws(mod.run, /library missing/)
    assert.deepEqual(mod.writes, [])
  }
  const mod = applyNativeInputs(['arm64-v8a', 'x86_64'])
  mod.run()
  const copies = mod.writes.filter(([kind]) => kind === 'copy')
  assert.equal(copies.length, 6)
  for (const abi of ['arm64-v8a', 'x86_64']) {
    assert.ok(copies.some(([, , to]) => to.endsWith(path.join('jniLibs', abi, 'libdesktop_link_android.so'))))
  }
})
