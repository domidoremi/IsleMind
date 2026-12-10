const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { runArchitectureContractSmoke } = require('./architecture-contract-smoke')
const { runKotlinFixture } = require('./android-kotlin-fixture')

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
  // Extract the real method intact. The fixture records Android calls and does not mirror its branching.
  const method = moduleText.match(/^  fun updateStatus\([\s\S]*?(?=\r?\n  @ReactMethod)/m)?.[0]
  assert.ok(method, 'The lifecycle fixture must exercise the actual updateStatus method.')
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/AndroidStatusNotificationLifecycleTest.kt'), 'utf8')
  runKotlinFixture(fixture.replace('/* UPDATE_STATUS_SOURCE */', () => method), 'FixtureKt')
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
