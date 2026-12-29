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

test('native presentation reads the current window display without inventing missing conditions', () => {
  const template = fs.readFileSync(path.join(__dirname, 'build-native-availability-apk.js'), 'utf8')
  // Compile the staged Kotlin projection itself; only the Android view and map bridge are stand-ins.
  const projection = /private fun present\([\s\S]*?(val view = window\.decorView[\s\S]*?)(?=\n +if \(commandId == null\))/.exec(template)[1]
  runKotlinFixture(`
class Display(val refreshRate: Float)
class Configuration(val fontScale: Float)
class Metrics(val densityDpi: Int)
class Resources(val configuration: Configuration, val displayMetrics: Metrics)
class View(var display: Display?, val resources: Resources, val width: Int, val height: Int)
class Window(var decorView: View)
object Arguments { fun createMap() = WritableMap() }
class WritableMap : HashMap<String, Any>() {
  fun putDouble(key: String, value: Double) { put(key, value) }
  fun putInt(key: String, value: Int) { put(key, value) }
  fun putMap(key: String, value: WritableMap) { put(key, value) }
}
fun capture(window: Window) = Arguments.createMap().apply {
  ${projection}
}
fun main() {
  val window = Window(View(Display(119.88f), Resources(Configuration(1.3f), Metrics(440)), 1080, 2340))
  val first = capture(window)
  check(first["display"] == mapOf("refreshRateHz" to 119.88f.toDouble(), "fontScale" to 1.3f.toDouble(),
    "densityDpi" to 440, "widthPx" to 1080, "heightPx" to 2340))
  window.decorView.display = null
  check(!capture(window).containsKey("display"))
  window.decorView = View(Display(60f), Resources(Configuration(2f), Metrics(320)), 2000, 900)
  check(capture(window)["display"] == mapOf("refreshRateHz" to 60.0, "fontScale" to 2.0,
    "densityDpi" to 320, "widthPx" to 2000, "heightPx" to 900))
}`, 'FixtureKt')
})

test('staged activity limits startup PSS to opt-in launches and one same-window warm pause/resume', () => {
  const template = fs.readFileSync(path.join(__dirname, 'build-native-availability-apk.js'), 'utf8')
  const sampler = fs.readFileSync(path.join(__dirname, 'Stage9ProcessSampler.kt'), 'utf8')
  const environment = /object Stage9Environment [\s\S]+?(?=class Stage9Package :)/.exec(template)[0]
  const activity = instrumentQualificationStartupActivity(`class MainActivity : ReactActivity() {
  override fun onCreate(state: Any?) { super.onCreate(null) }
}`)
  runKotlinFixture(`${sampler}
${environment}
object android { object os { object SystemClock { fun uptimeMillis() = 123L } } }
object SystemClock { var now = 125L; fun uptimeMillis() = now }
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
    var restartSchedule: String? = null
    fun getStringExtra(key: String) = when (key) {
      "stage9Mode" -> "app"
      "stage9StartupPss" -> pss
      "stage9RestartScheduleLaunchId" -> restartSchedule
      else -> "test-id"
    }
  }
  open fun onCreate(state: Any?) {
    check(Stage9Environment.startedAt == 123L)
    check(Stage9Environment.mode == "app" && Stage9Environment.runId == "test-id")
    if (Stage9Environment.startupPssRequested && !Stage9Environment.startupInterrupted) check(queue.containsKey(0L))
  }
  open fun onPause() { check(Stage9Environment.startupInterrupted) }
  open fun onResume() { }
}
${activity}
fun main() {
  MainActivity().onCreate(null)
  check(queue.isEmpty() && !Stage9Environment.startupPssRequested)
  check(Stage9Environment.restartScheduleLaunchId.isEmpty())
  Stage9Environment.startedAt = -1L
  MainActivity().apply { intent.restartSchedule = "old-launch"; onCreate(null) }
  check(Stage9Environment.restartScheduleLaunchId == "old-launch")
  Stage9Environment.startedAt = -1L
  MainActivity().apply { packageName += ".network"; intent.pss = "1"; onCreate(null) }
  check(Stage9Environment.restartScheduleLaunchId.isEmpty())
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

  val handler = Handler(Any())
  val reader = Stage9ProcessSampler(SystemClock::uptimeMillis, Debug::getPss, handler::postDelayed, handler::removeCallbacks)
  Stage9Environment.startedAt = -1L
  Stage9Environment.activityRecreated = false
  Stage9Environment.startupPssRequested = false
  val app = MainActivity().apply { onCreate(null); onResume() }
  val window = app.window!!
  fun arm(key: String) {
    check(Stage9WarmStart.arm(key, window, reader, handler) == SystemClock.now)
    check(Stage9WarmStart.arm("busy", window, reader, handler) == null)
    check(queue.keys == setOf(30_000L))
  }
  arm("one")
  val oldTimeout = queue.getValue(30_000L)
  app.onPause()
  check(!queue.containsKey(0L))
  SystemClock.now = 250L
  app.onResume()
  check(Stage9WarmStart.resumeTime("one", window, 249L) == null)
  check(Stage9WarmStart.resumeTime("one", window, 250L) == null)
  check(Stage9WarmStart.resumeTime("one", window, 251L) == 250L)
  check(Stage9WarmStart.resumeTime("other", window, 251L) == null)
  check(Stage9WarmStart.resumeTime("one", Any(), 251L) == null)
  check(Stage9WarmStart.resumeTime("one", window, 30_125L) == null)
  SystemClock.now = 255L
  queue.remove(0L)!!.run()
  check(Stage9WarmStart.resumeTime("one", window, 270L) == 250L)
  check(reader.snapshot("one", window, 270L) == listOf(Stage9ProcessSampler.Point(255L, 42L * 1024L)))
  Stage9WarmStart.stop("one")
  check(queue.isEmpty())
  arm("two")
  oldTimeout.run()
  Stage9WarmStart.stop("one")
  check(queue.isNotEmpty())
  app.onResume() // no intervening pause
  check(queue.isEmpty())
  arm("interrupted")
  app.onPause(); app.onResume(); app.onPause()
  check(queue.isEmpty())
  arm("changed")
  app.onPause(); Stage9WarmStart.resume(Any())
  check(queue.isEmpty())
  arm("timeout")
  queue.getValue(30_000L).run()
  check(queue.isEmpty())
  arm("recreated")
  app.onPause(); MainActivity().onCreate(null)
  check(queue.isEmpty() && Stage9WarmStart.arm("late", window, reader, handler) == null)
}`, 'com.islemind.stage9.FixtureKt')
})
