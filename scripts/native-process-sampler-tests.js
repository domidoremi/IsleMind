const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { runKotlinFixture } = require('./android-kotlin-fixture')
const { instrumentQualificationStartupActivity } = require('./native-availability-qualification')

test('the staged process sampler isolates attempts and bounds PSS sampling across presentation and cancellation', () => {
  const source = fs.readFileSync(path.join(__dirname, 'Stage9ProcessSampler.kt'), 'utf8')
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/Stage9ProcessSamplerTest.kt'), 'utf8')
  runKotlinFixture(source + '\n' + fixture, 'com.islemind.stage9.FixtureKt')
})

test('staged startup remembers an early pause or a second activity even before React attaches', () => {
  const template = fs.readFileSync(path.join(__dirname, 'build-native-availability-apk.js'), 'utf8')
  const environment = /object Stage9Environment \{[^}]*\}/.exec(template)[0]
  const activity = instrumentQualificationStartupActivity(`class MainActivity : ReactActivity() {
  override fun onCreate(state: Any?) { super.onCreate(null) }
}`)
  runKotlinFixture(`package com.islemind.stage9
${environment}
object android { object os { object SystemClock { fun uptimeMillis() = 123L } } }
open class ReactActivity {
  val intent = Intent()
  class Intent { fun getStringExtra(key: String) = if (key == "stage9Mode") "app" else "test-id" }
  open fun onCreate(state: Any?) {
    check(Stage9Environment.startedAt == 123L)
    check(Stage9Environment.mode == "app" && Stage9Environment.runId == "test-id")
  }
  open fun onPause() { check(Stage9Environment.startupInterrupted) }
}
${activity}
fun main() {
  val first = MainActivity()
  first.onCreate(null)
  check(!Stage9Environment.startupInterrupted)
  first.onPause()
  check(Stage9Environment.startupInterrupted)
  Stage9Environment.startupInterrupted = false // simulate recreation without a pause callback
  MainActivity().onCreate(null)
  check(Stage9Environment.startupInterrupted)
}`, 'com.islemind.stage9.FixtureKt')
})
