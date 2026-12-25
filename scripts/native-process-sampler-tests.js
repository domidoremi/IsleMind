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

test('only an opted-in offline launch samples PSS before React, with bounded pause, recreation and timeout cleanup', () => {
  const template = fs.readFileSync(path.join(__dirname, 'build-native-availability-apk.js'), 'utf8')
  const sampler = fs.readFileSync(path.join(__dirname, 'Stage9ProcessSampler.kt'), 'utf8')
  const environment = /object Stage9Environment [\s\S]+?(?=class Stage9Package :)/.exec(template)[0]
  const activity = instrumentQualificationStartupActivity(`class MainActivity : ReactActivity() {
  override fun onCreate(state: Any?) { super.onCreate(null) }
}`)
  runKotlinFixture(`${sampler}
${environment}
object android { object os { object SystemClock { fun uptimeMillis() = 123L } } }
object SystemClock { fun uptimeMillis() = 125L }
object Debug { fun getPss() = 42L }
val queue = mutableMapOf<Long, Runnable>()
var closed = 0
class HandlerThread(name: String) {
  val looper = Any()
  fun start() = Unit
  fun quitSafely() { closed++; queue.clear() }
}
class Handler(looper: Any) {
  fun postDelayed(task: Runnable, delay: Long): Boolean { queue[delay] = task; return true }
  fun removeCallbacks(task: Runnable) { queue.values.remove(task) }
}
open class ReactActivity {
  var packageName = "com.islemind.stage9"
  val window: Any? = Any()
  val intent = Intent()
  class Intent {
    var pss: String? = null
    fun getStringExtra(key: String) = when (key) {
      "stage9Mode" -> "app"
      "stage9StartupPss" -> pss
      else -> "test-id"
    }
  }
  open fun onCreate(state: Any?) {
    check(Stage9Environment.startedAt == 123L)
    check(Stage9Environment.mode == "app" && Stage9Environment.runId == "test-id")
    if (Stage9Environment.startupPssRequested && !Stage9Environment.startupInterrupted) check(queue.containsKey(0L))
  }
  open fun onPause() { check(Stage9Environment.startupInterrupted) }
}
${activity}
fun main() {
  MainActivity().onCreate(null)
  check(queue.isEmpty() && !Stage9Environment.startupPssRequested)
  Stage9Environment.startedAt = -1L
  MainActivity().apply { packageName += ".network"; intent.pss = "1"; onCreate(null) }
  check(queue.isEmpty() && !Stage9Environment.startupPssRequested)
  fun freshLaunch(): MainActivity {
    Stage9Environment.startedAt = -1L
    Stage9Environment.startupInterrupted = false
    return MainActivity().apply { intent.pss = "1"; onCreate(null) }
  }
  val first = freshLaunch()
  check(!Stage9Environment.startupInterrupted)
  queue.remove(0L)!!.run()
  val point = Stage9ProcessSampler.Point(125L, 42L * 1024L)
  check(Stage9StartupPss.snapshot(first.window!!, 125L) == listOf(point))
  check(Stage9StartupPss.snapshot(Any(), 125L) == null)
  first.onPause()
  check(Stage9Environment.startupInterrupted && closed == 1 && queue.isEmpty())
  freshLaunch()
  MainActivity().apply { intent.pss = "1"; onCreate(null) } // recreate without a pause callback
  check(Stage9Environment.startupInterrupted && closed == 2 && queue.isEmpty())
  freshLaunch()
  queue.getValue(30_000L).run()
  Stage9StartupPss.stop()
  check(closed == 3 && queue.isEmpty())
  freshLaunch()
  Stage9StartupPss.stop()
  check(closed == 4 && queue.isEmpty())
}`, 'com.islemind.stage9.FixtureKt')
})
