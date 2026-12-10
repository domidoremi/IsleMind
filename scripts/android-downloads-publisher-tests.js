const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { runKotlinFixture } = require('./android-kotlin-fixture')

function run() {
  const module = fs.readFileSync(path.join(__dirname, '../plugins/android-device-tools/AndroidDeviceToolsModule.kt'), 'utf8')
  const methods = module.match(/^  fun publishPortableJsonFileToDownloads\([\s\S]*?(?=\r?\n  companion object)/m)?.[0]
  assert.ok(methods, 'The fixture must compile the actual Downloads publication method and name sanitizer.')
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/AndroidDownloadsPublisherTest.kt'), 'utf8')
  runKotlinFixture(fixture.replace('/* PUBLISH_SOURCE */', () => methods), 'FixtureKt')
}

if (require.main === module) run()
module.exports = { run }
