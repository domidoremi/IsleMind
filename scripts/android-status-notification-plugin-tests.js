const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { runArchitectureContractSmoke } = require('./architecture-contract-smoke')
const { selectAndroidJava } = require('./android-build-toolchain')

const root = path.resolve(__dirname, '..')
const appJsonPath = path.join(root, 'app.json')
const pluginManifestPath = path.join(root, 'plugins', 'android-status-notification', 'withAndroidStatusNotification.js')
const pluginModulePath = path.join(root, 'plugins', 'android-status-notification', 'AndroidStatusNotificationModule.kt')
const pluginIconPath = path.join(root, 'plugins', 'android-status-notification', 'ic_islemind_status.xml')
const nativeModulePath = path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'islemind', 'app', 'AndroidStatusNotificationModule.kt')
const nativePackagePath = path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'islemind', 'app', 'AndroidStatusNotificationPackage.kt')
const mainApplicationPath = path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'islemind', 'app', 'MainApplication.kt')
const manifestPath = path.join(root, 'android', 'app', 'src', 'main', 'AndroidManifest.xml')
const nativeIconPath = path.join(root, 'android', 'app', 'src', 'main', 'res', 'drawable', 'ic_islemind_status.xml')

function runJvmLifecycle(moduleText) {
  const native = path.dirname(require.resolve('react-native/package.json', { paths: [root] }))
  const kotlin = /^kotlin\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(native, 'gradle/libs.versions.toml'), 'utf8'))[1]
  const cache = path.join(process.env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle'), 'caches/modules-2/files-2.1')
  function jar(group, name, version) {
    const folder = path.join(cache, group, name, version)
    if (fs.existsSync(folder)) {
      for (const entry of fs.readdirSync(folder)) {
        const file = path.join(folder, entry, `${name}-${version}.jar`)
        if (fs.existsSync(file)) return file
      }
    }
    throw new Error(`Missing cached ${name} ${version} for the optional JVM lifecycle test.`)
  }
  const stdlib = jar('org.jetbrains.kotlin', 'kotlin-stdlib', kotlin)
  const annotations = jar('org.jetbrains', 'annotations', '13.0')
  const compiler = [
    jar('org.jetbrains.kotlin', 'kotlin-compiler-embeddable', kotlin), stdlib,
    jar('org.jetbrains.kotlin', 'kotlin-script-runtime', kotlin),
    jar('org.jetbrains.kotlin', 'kotlin-reflect', '1.6.10'),
    jar('org.jetbrains.intellij.deps', 'trove4j', '1.0.20200330'),
    jar('org.jetbrains.kotlinx', 'kotlinx-coroutines-core-jvm', '1.8.0'), annotations,
  ]
  const java = selectAndroidJava().executable
  // Extract the real method intact. The fixture records Android calls and does not mirror its branching.
  const method = moduleText.match(/^  fun updateStatus\([\s\S]*?(?=\r?\n  @ReactMethod)/m)?.[0]
  assert.ok(method, 'The lifecycle fixture must exercise the actual updateStatus method.')
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/AndroidStatusNotificationLifecycleTest.kt'), 'utf8')
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'islemind-status-lifecycle-'))
  const verifyTemporary = () => {
    assert.equal(path.dirname(fs.realpathSync(temporary)), fs.realpathSync(os.tmpdir()))
    assert.ok(path.basename(temporary).startsWith('islemind-status-lifecycle-'))
  }
  verifyTemporary()
  const exec = args => {
    const result = spawnSync(java, args, {
      cwd: root, encoding: 'utf8', shell: false, windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
    })
    if (result.error || result.status !== 0) throw result.error || new Error(result.stderr || result.stdout)
    if (result.stdout.trim()) console.log(result.stdout.trim())
  }
  try {
    const source = path.join(temporary, 'AndroidStatusNotificationLifecycleTest.kt')
    const output = path.join(temporary, 'lifecycle.jar')
    fs.writeFileSync(source, fixture.replace('/* UPDATE_STATUS_SOURCE */', () => method), 'utf8')
    exec(['-cp', compiler.join(path.delimiter), 'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler',
      '-no-stdlib', '-no-reflect', '-classpath', [stdlib, annotations].join(path.delimiter), '-d', output, source])
    exec(['-cp', [output, stdlib].join(path.delimiter), 'AndroidStatusNotificationLifecycleTestKt'])
  } finally {
    verifyTemporary()
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

function run() {
  const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'))
  const pluginText = fs.readFileSync(pluginManifestPath, 'utf8')
  const moduleText = fs.readFileSync(pluginModulePath, 'utf8')
  const pluginIconText = fs.readFileSync(pluginIconPath, 'utf8')
  const nativeModuleText = fs.readFileSync(nativeModulePath, 'utf8')
  const nativePackageText = fs.readFileSync(nativePackagePath, 'utf8')
  const mainApplicationText = fs.readFileSync(mainApplicationPath, 'utf8')
  const manifestText = fs.readFileSync(manifestPath, 'utf8')
  const nativeIconText = fs.readFileSync(nativeIconPath, 'utf8')

  assert.equal(nativeModuleText, moduleText.replace(/^package .+$/m, `package ${appJson.expo.android.package}`),
    'Generated native status notification module must match the plugin source.')

  assert.ok(
    Array.isArray(appJson?.expo?.plugins) && appJson.expo.plugins.includes('./plugins/android-status-notification/withAndroidStatusNotification'),
    'app.json must include the Android status notification config plugin.'
  )

  for (const permission of ['android.permission.POST_NOTIFICATIONS', 'android.permission.POST_PROMOTED_NOTIFICATIONS', 'android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_DATA_SYNC']) {
    assert.ok(pluginText.includes(permission), `Android status notification plugin manifest hook must include ${permission}.`)
    assert.ok(manifestText.includes(permission), `AndroidManifest must declare ${permission}.`)
  }

  assert.ok(pluginText.includes('AndroidStatusNotificationService'), 'Android status notification plugin must declare the foreground service.')
  assert.ok(pluginText.includes('android:foregroundServiceType'), 'Android status notification plugin must declare the service foreground type.')
  assert.ok(manifestText.includes('AndroidStatusNotificationService'), 'AndroidManifest must declare AndroidStatusNotificationService.')
  assert.ok(manifestText.includes('android:foregroundServiceType="dataSync"'), 'AndroidManifest must mark the status service as dataSync.')

  assert.ok(pluginText.includes('add(AndroidStatusNotificationPackage())'), 'Android status notification plugin must register AndroidStatusNotificationPackage.')
  assert.ok(mainApplicationText.includes('add(AndroidStatusNotificationPackage())'), 'MainApplication must register AndroidStatusNotificationPackage.')
  assert.ok(nativePackageText.includes('AndroidStatusNotificationModule.NAME'), 'AndroidStatusNotificationPackage must expose AndroidStatusNotificationModule.')

  for (const snippet of [
    'CHANNEL_ID = "islemind_status"',
    'PROMOTED_ONGOING_EXTRA = "android.requestPromotedOngoing"',
    'islemind://chat/$it',
    'canPostPromotedNotifications()',
    'requestPromotedOngoing',
    'startForegroundService',
    'FOREGROUND_SERVICE_TYPE_DATA_SYNC',
    'foregroundServiceStarted',
    'notificationPosted',
    'R.drawable.ic_islemind_status',
    'notificationAccent(payload.state)',
    'TERMINAL_NOTIFICATION_TIMEOUT_MS',
  ]) {
    assert.ok(moduleText.includes(snippet), `Android status notification module must include ${snippet}.`)
    assert.ok(nativeModuleText.includes(snippet), `Generated native Android status notification module must include ${snippet}.`)
  }

  assert.ok(pluginText.includes('ic_islemind_status.xml'), 'Android status notification plugin must install the monochrome status icon.')
  assert.match(pluginIconText, /android:fillColor="#FFFFFFFF"/, 'Status icon source must be a monochrome white notification glyph.')
  assert.equal(nativeIconText, pluginIconText, 'Generated native status icon must match the plugin source.')

  if (process.argv.includes('--jvm')) runJvmLifecycle(moduleText)

  runArchitectureContractSmoke({
    label: 'Android status notification plugin',
    checkIds: ['agentic-workflow-engine-boundary', 'audit-evidence-boundary'],
  })

  console.log('Android status notification plugin tests passed')
}

if (require.main === module) run()

module.exports = { run }
