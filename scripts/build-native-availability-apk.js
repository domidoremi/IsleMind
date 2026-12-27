#!/usr/bin/env node
// Builds a side-by-side qualification APK. Never installs or publishes anything.
// All native/config instrumentation happens in a disposable source copy.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { inspectBuildToolchain } = require('./android-build-toolchain')
const { qualificationProfile, qualificationInputFingerprint, configureQualificationGradle, configureQualificationManifest,
  instrumentQualificationStartupActivity, instrumentQualificationStartupBootstrap, instrumentQualificationStartupFonts, instrumentQualificationStartupRoot, instrumentQualificationUsageScreen,
  instrumentQualificationUsageRoute, instrumentQualificationStreamText, instrumentQualificationHistoryHome,
  instrumentQualificationHistoryStreamList, instrumentQualificationAdmittedStarts } = require('./native-availability-qualification')

const root = path.resolve(__dirname, '..')
const args = process.argv.slice(2)
const option = (name) => args[args.indexOf(name) + 1]
const profile = qualificationProfile(args.includes('--network'))
const pkg = profile.package
const stage = args.includes('--stage') && path.resolve(option('--stage'))
assert(stage && stage.toLowerCase() !== root.toLowerCase() && !stage.toLowerCase().startsWith(root.toLowerCase() + path.sep), '--stage must be outside the repository')
assert(stage !== path.parse(stage).root, 'A dedicated staging directory is required')
assert(process.platform !== 'win32' || path.parse(stage).root.toLowerCase() === path.parse(root).root.toLowerCase(),
  'On Windows, --stage must use the repository drive so Gradle can relativize linked dependency paths')
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
assert(sdk, 'Resolved ANDROID_HOME is required')
const toolchain = inspectBuildToolchain()
const javaHome = toolchain.java.home
const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH'
const buildPath = [path.dirname(process.execPath), path.dirname(toolchain.bun.executable), path.join(javaHome, 'bin'), process.env[pathKey]].filter(Boolean).join(path.delimiter)
const inheritedKeys = new Set(['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'LOCALAPPDATA',
  'APPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'GRADLE_USER_HOME',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'])
const buildEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => inheritedKeys.has(key.toUpperCase()))),
  JAVA_HOME: javaHome, [pathKey]: buildPath, EXPO_NO_DOTENV: '1', NODE_ENV: 'production',
  CMAKE_BUILD_PARALLEL_LEVEL: '1', JAVA_TOOL_OPTIONS: '--enable-native-access=ALL-UNNAMED' }
const marker = path.join(stage, 'stage9-build.json')
assert(!fs.existsSync(stage), 'Use a new staging directory; existing native/signing files must not enter qualification')
function revision() {
  const result = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true })
  return result.status === 0 ? result.stdout.trim() : null
}
const sourceRevision = revision()
fs.mkdirSync(stage, { recursive: true })
const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const receipt = { schema: 'islemind.native-availability-build.v1', package: pkg, source: root, stage, profile: profile.name,
  buildType: profile.buildType, productionRelease: false, sourceRevision,
  createdAt: new Date().toISOString(), node: process.execPath, javaHome, toolchain,
  instrumentation: [profile.internet ? 'explicit network qualification permission' : 'offline permission overlay', 'separate package, scheme and label', 'backup disabled',
    'optimized JS/Hermes with dev support disabled; dedicated debuggable qualification build',
    'native frame metrics and startup clock', 'Usage and opt-in startup process PSS and uptime', 'staged bootstrap/root-ready/page-commit/SQL-read callbacks'], files: {} }
fs.writeFileSync(marker, JSON.stringify(receipt, null, 2))

function copy(relative) {
  const source = path.join(root, relative)
  if (!fs.existsSync(source)) return
  fs.cpSync(source, path.join(stage, relative), { recursive: true, filter(file) {
    const parts = path.relative(source, file).split(path.sep)
    return !parts.some(p => ['build', '.gradle', '.cxx', 'node_modules'].includes(p))
  } })
}
for (const item of ['app', 'src', 'assets', 'plugins', 'patches', 'public', 'scripts', 'docs/user-guide',
  'package.json', 'bun.lock', 'mise.toml', 'app.json', 'babel.config.js', 'metro.config.js', 'tsconfig.json', 'react-native.config.js', 'index.ts', 'App.tsx']) copy(item)
// Fingerprint the actual copied inputs, including uncommitted files, before
// linking dependencies, generating Android sources or applying instrumentation.
assert.equal(revision(), sourceRevision, 'Source revision changed during qualification staging')
receipt.inputFingerprintSha256 = qualificationInputFingerprint(stage)
const dependencies = path.join(stage, 'node_modules')
if (!fs.existsSync(dependencies)) fs.symlinkSync(path.join(root, 'node_modules'), dependencies, process.platform === 'win32' ? 'junction' : 'dir')
// Regenerate only the disposable copy. This exercises config plugins (including
// the wrapper checksum) without overwriting the user's ignored native project.
const prebuild = spawnSync(process.execPath, [path.join(root, 'node_modules/expo/bin/cli'),
  'prebuild', '--platform', 'android', '--no-install'], {
  cwd: stage, env: { ...buildEnv, CI: '1' }, stdio: 'inherit', windowsHide: true,
})
assert.equal(prebuild.status, 0, `Isolated native regeneration failed: ${prebuild.error || prebuild.status}`)
const generatedApplication = fs.readFileSync(path.join(stage, 'android/app/src/main/java/com/islemind/app/MainApplication.kt'), 'utf8')
const expectedPackages = ['AndroidDeviceToolsPackage', 'AndroidFileIntegrityPackage', 'AndroidStatusNotificationPackage', 'AndroidTrustedWebFetchPackage']
for (const name of expectedPackages) assert.equal(generatedApplication.split(`add(${name}())`).length, 2, `Native plugin registration changed: ${name}`)
const generatedManifest = fs.readFileSync(path.join(stage, 'android/app/src/main/AndroidManifest.xml'), 'utf8')
receipt.regeneratedNative = { registeredPackages: expectedPackages,
  permissionsBeforeIsolation: [...generatedManifest.matchAll(/<uses-permission\s+android:name="([^"]+)"/g)].map(match => match[1]).sort(),
  mainApplicationSha256: hash(path.join(stage, 'android/app/src/main/java/com/islemind/app/MainApplication.kt')),
  manifestSha256: hash(path.join(stage, 'android/app/src/main/AndroidManifest.xml')),
  wrapperSha256: hash(path.join(stage, 'android/gradle/wrapper/gradle-wrapper.properties')) }
function edit(relative, transform) {
  const file = path.join(stage, relative)
  fs.writeFileSync(file, transform(fs.readFileSync(file, 'utf8')))
}
function replaceOnce(text, before, after) {
  assert.equal(text.split(before).length, 2, `Staging instrumentation anchor changed: ${before.slice(0, 90)}`)
  return text.replace(before, after)
}
const app = JSON.parse(fs.readFileSync(path.join(stage, 'app.json'), 'utf8'))
app.expo.name = `IsleMind Qualification (${profile.name})`
app.expo.scheme = profile.scheme
app.expo.android.package = pkg
app.expo.version = '1.1.0-qualification'
app.expo.android.versionCode = 9001
fs.writeFileSync(path.join(stage, 'app.json'), JSON.stringify(app, null, 2))
edit('android/app/build.gradle', text => configureQualificationGradle(text, profile))
edit('android/app/src/main/AndroidManifest.xml', text => configureQualificationManifest(text, profile))
edit('android/app/src/main/res/values/strings.xml', text => text.replace(/(<string name="app_name">)[^<]+/, `$1IsleMind Qualification (${profile.name})`))
const javaDir = 'android/app/src/main/java/com/islemind/app'
for (const file of fs.readdirSync(path.join(stage, javaDir)).filter(f => f.endsWith('.kt'))) {
  edit(`${javaDir}/${file}`, text => text.replaceAll('com.islemind.app', pkg))
}
edit(`${javaDir}/MainApplication.kt`, text => text
  .replace('context = applicationContext,', 'context = applicationContext,\n      useDevSupport = false,')
  .replace('PackageList(this).packages.apply {', 'PackageList(this).packages.apply {\n          add(Stage9Package())'))
edit(`${javaDir}/MainActivity.kt`, instrumentQualificationStartupActivity)
fs.writeFileSync(path.join(stage, javaDir, 'Stage9ProcessSampler.kt'), replaceOnce(
  fs.readFileSync(path.join(stage, 'scripts/Stage9ProcessSampler.kt'), 'utf8'), 'package com.islemind.stage9', `package ${pkg}`))
fs.writeFileSync(path.join(stage, javaDir, 'Stage9Module.kt'), `package ${pkg}

import android.os.Debug
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.os.SystemClock
import android.view.Choreographer
import android.view.FrameMetrics
import android.view.Window
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.*
import com.facebook.react.common.LifecycleState
import com.facebook.react.uimanager.ViewManager

object Stage9Environment {
  var startedAt = -1L
  var startupInterrupted = false
  var startupPssRequested = false
  var activityRecreated = false
  var mode = "bench"
  var runId = "manual"
  var restartScheduleLaunchId = ""
}
// Activity creation precedes React module initialization. Keep the PSS reader
// off the UI thread, bounded even if React never mounts or acknowledges a frame.
internal object Stage9StartupPss {
  private const val KEY = "startup"
  private var worker: HandlerThread? = null
  private var sampler: Stage9ProcessSampler? = null

  @Synchronized fun start(window: Any) {
    val thread = HandlerThread("Stage9StartupPss").apply { start() }
    worker = thread
    val handler = Handler(thread.looper)
    val reader = Stage9ProcessSampler(SystemClock::uptimeMillis, Debug::getPss, handler::postDelayed, handler::removeCallbacks)
    sampler = reader
    if (reader.start(KEY, window) == null || !handler.postDelayed({ stop() }, Stage9ProcessSampler.TIMEOUT_MS)) stop()
  }

  @Synchronized fun snapshot(window: Any, end: Long) = sampler?.snapshot(KEY, window, end)

  @Synchronized fun stop() {
    sampler?.stop()
    sampler = null
    worker?.quitSafely()
    worker = null
  }
}
// Arm only for an explicit command. Start at Activity.onResume, before React
// can emit AppState.active. A second pause/resume or a new window invalidates it.
internal object Stage9WarmStart {
  private class Attempt(val key: String, owner: Any, val sampler: Stage9ProcessSampler, val handler: Handler) : Runnable {
    val window = java.lang.ref.WeakReference(owner)
    val armedAt = SystemClock.uptimeMillis()
    var paused = false
    var resumedAt: Long? = null
    override fun run() = expire(this)
  }
  private var active: Attempt? = null

  @Synchronized fun arm(key: String, window: Any, sampler: Stage9ProcessSampler, handler: Handler): Long? {
    if (active != null || Stage9Environment.activityRecreated) return null
    val attempt = Attempt(key, window, sampler, handler)
    if (!handler.postDelayed(attempt, Stage9ProcessSampler.TIMEOUT_MS)) return null
    active = attempt
    return attempt.armedAt
  }
  @Synchronized fun pause(window: Any?) {
    val attempt = active ?: return
    if (window == null || attempt.window.get() !== window || attempt.paused) return stop()
    attempt.paused = true
  }
  @Synchronized fun resume(window: Any?) {
    val attempt = active ?: return
    val now = SystemClock.uptimeMillis()
    if (!attempt.paused || window == null || attempt.window.get() !== window || attempt.resumedAt != null ||
        now - attempt.armedAt !in 0 until Stage9ProcessSampler.TIMEOUT_MS || attempt.sampler.start(attempt.key, window) == null) return stop()
    attempt.resumedAt = now
  }
  @Synchronized fun resumeTime(key: String, window: Any, end: Long): Long? {
    val attempt = active ?: return null
    if (attempt.key != key || attempt.window.get() !== window || end - attempt.armedAt !in 0 until Stage9ProcessSampler.TIMEOUT_MS) return null
    return attempt.resumedAt?.takeIf { it <= end }
  }
  @Synchronized private fun expire(attempt: Attempt) { if (active === attempt) stop() }
  @Synchronized fun stop(key: String? = null) {
    val attempt = active ?: return
    if (key != null && key != attempt.key) return
    active = null
    attempt.handler.removeCallbacks(attempt)
    attempt.sampler.stop(attempt.key)
  }
}
class Stage9Package : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(Stage9Module(context))
  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
class Stage9Module(context: ReactApplicationContext) : ReactContextBaseJavaModule(context), LifecycleEventListener {
  private val frames = mutableListOf<WritableMap>()
  private val worker = HandlerThread("Stage9FrameMetrics").apply { start() }
  private val handler = Handler(worker.looper)
  private val sampler = Stage9ProcessSampler(SystemClock::uptimeMillis, Debug::getPss, handler::postDelayed, handler::removeCallbacks)
  @Volatile private var closed = false
  private var frameWindow: Window? = null
  private var listener: Window.OnFrameMetricsAvailableListener? = null
  private var dropped = 0
  override fun getName() = "Stage9"
  override fun getConstants(): MutableMap<String, Any> = mutableMapOf(
    "packageName" to reactApplicationContext.packageName,
    "mode" to Stage9Environment.mode, "runId" to Stage9Environment.runId,
    "restartScheduleLaunchId" to Stage9Environment.restartScheduleLaunchId,
    "startupPssRequested" to Stage9Environment.startupPssRequested,
    "activityStartUptimeMs" to Stage9Environment.startedAt.toDouble(),
    "processStartUptimeMs" to Process.getStartUptimeMillis().toDouble())
  override fun initialize() {
    super.initialize()
    reactApplicationContext.addLifecycleEventListener(this)
  }
  override fun onHostResume() = Unit
  override fun onHostPause() = sampler.stop()
  override fun onHostDestroy() {
    Stage9WarmStart.stop()
    sampler.stop()
    detachFrames()
  }
  override fun invalidate() {
    closed = true
    reactApplicationContext.removeLifecycleEventListener(this)
    UiThreadUtil.runOnUiThread {
      sampler.stop()
      Stage9StartupPss.stop()
      Stage9WarmStart.stop()
      detachFrames()
      worker.quitSafely()
    }
    super.invalidate()
  }
  private fun activeWindow(): Window? {
    val activity = reactApplicationContext.currentActivity ?: return null
    if (closed || activity.isFinishing || activity.isDestroyed || reactApplicationContext.lifecycleState != LifecycleState.RESUMED) return null
    return activity.window?.takeIf { it.decorView.isAttachedToWindow }
  }
  @ReactMethod fun startUsageSampling(commandId: String, promise: Promise) {
    UiThreadUtil.runOnUiThread {
      val window = activeWindow()
      val start = window?.let { sampler.start(commandId, it) }
      if (start == null) { promise.reject("NO_SAMPLE", "Usage sampling requires an idle foreground window"); return@runOnUiThread }
      promise.resolve(Arguments.createMap().apply {
        putString("commandId", commandId)
        putString("clock", "android-uptime")
        putDouble("uptimeMs", start.toDouble())
        putInt("pid", Process.myPid())
        putDouble("memorySampleIntervalMs", Stage9ProcessSampler.INTERVAL_MS.toDouble())
      })
    }
  }
  @ReactMethod fun stopUsageSampling(commandId: String) {
    UiThreadUtil.runOnUiThread { sampler.stop(commandId) }
  }
  @ReactMethod fun stopStartupSampling() = Stage9StartupPss.stop()
  @ReactMethod fun armWarmStart(commandId: String, promise: Promise) {
    UiThreadUtil.runOnUiThread {
      val window = activeWindow()
      val armedAt = if (window != null && reactApplicationContext.packageName == "com.islemind.stage9" && Stage9Environment.mode == "app")
        Stage9WarmStart.arm(commandId, window, sampler, handler) else null
      if (armedAt == null) { promise.reject("NO_ARM", "Warm start requires the original offline foreground window"); return@runOnUiThread }
      promise.resolve(Arguments.createMap().apply {
        putString("commandId", commandId)
        putDouble("armedAtMs", armedAt.toDouble())
        putInt("pid", Process.myPid())
      })
    }
  }
  @ReactMethod fun stopWarmStart(commandId: String) {
    UiThreadUtil.runOnUiThread { Stage9WarmStart.stop(commandId) }
  }
  @ReactMethod fun warmPresented(commandId: String, promise: Promise) = present(commandId, promise, warm = true)
  @ReactMethod fun usagePresented(commandId: String, promise: Promise) = present(commandId, promise)
  @ReactMethod fun presented(promise: Promise) = present(null, promise)
  private fun present(commandId: String?, promise: Promise, warm: Boolean = false) {
    UiThreadUtil.runOnUiThread {
      val window = activeWindow()
      if (window == null) { promise.reject("NO_WINDOW", "An active isolated test window is required"); return@runOnUiThread }
      Choreographer.getInstance().postFrameCallback {
        Choreographer.getInstance().postFrameCallback frame@{
          if (activeWindow() !== window) { promise.reject("NO_WINDOW", "The isolated window changed"); return@frame }
          val end = SystemClock.uptimeMillis()
          val resume = if (warm && commandId != null) Stage9WarmStart.resumeTime(commandId, window, end) else null
          if (warm && resume == null) {
            promise.reject("NO_RESUME", "Missing uninterrupted foreground resume")
            return@frame
          }
          val points = if (commandId == null) Stage9StartupPss.snapshot(window, end) else sampler.snapshot(commandId, window, end)
          if (commandId != null && points == null) {
            promise.reject("NO_SAMPLE", "Missing foreground process memory observations")
            return@frame
          }
          if (commandId == null) reactApplicationContext.currentActivity?.reportFullyDrawn()
          promise.resolve(Arguments.createMap().apply {
            putString("clock", "android-uptime")
            putDouble("uptimeMs", end.toDouble())
            putDouble("activityElapsedMs", (end - Stage9Environment.startedAt).toDouble())
            putDouble("processElapsedMs", (end - Process.getStartUptimeMillis()).toDouble())
            putInt("pid", Process.myPid())
            val view = window.decorView
            view.display?.let { display ->
              putMap("display", Arguments.createMap().apply {
                putDouble("refreshRateHz", display.refreshRate.toDouble())
                putDouble("fontScale", view.resources.configuration.fontScale.toDouble())
                putInt("densityDpi", view.resources.displayMetrics.densityDpi)
                putInt("widthPx", view.width)
                putInt("heightPx", view.height)
              })
            }
            if (commandId == null) putBoolean("startupInterrupted", Stage9Environment.startupInterrupted)
            if (points != null) {
              if (commandId != null) putString("commandId", commandId)
              if (resume != null) putDouble("resumeUptimeMs", resume.toDouble())
              if (commandId == null || warm) putDouble("memorySampleIntervalMs", Stage9ProcessSampler.INTERVAL_MS.toDouble())
              putArray("memorySamples", Arguments.createArray().apply {
                points.forEach { point -> pushMap(Arguments.createMap().apply {
                  putString("clock", "android-uptime")
                  putDouble("atMs", point.atMs.toDouble())
                  putDouble("bytes", point.bytes.toDouble())
                }) }
              })
            }
          })
        }
      }
    }
  }
  private fun detachFrames() {
    listener?.let { frameWindow?.removeOnFrameMetricsAvailableListener(it) }
    listener = null
    frameWindow = null
  }
  @ReactMethod fun startFrames(promise: Promise) {
    UiThreadUtil.runOnUiThread {
      val window = activeWindow()
      if (window == null) { promise.reject("NO_WINDOW", "An active isolated test window is required"); return@runOnUiThread }
      detachFrames()
      frameWindow = window
      synchronized(frames) { frames.clear(); dropped = 0 }
      val frameListener = Window.OnFrameMetricsAvailableListener { _, metrics, lost ->
        synchronized(frames) {
          dropped += lost
          if (frames.size < 20000) frames.add(Arguments.createMap().apply {
            putDouble("totalMs", metrics.getMetric(FrameMetrics.TOTAL_DURATION) / 1000000.0)
            putDouble("layoutMs", metrics.getMetric(FrameMetrics.LAYOUT_MEASURE_DURATION) / 1000000.0)
            putDouble("drawMs", metrics.getMetric(FrameMetrics.DRAW_DURATION) / 1000000.0)
            putDouble("intendedVsyncNs", metrics.getMetric(FrameMetrics.INTENDED_VSYNC_TIMESTAMP).toDouble())
            putBoolean("firstDraw", metrics.getMetric(FrameMetrics.FIRST_DRAW_FRAME) == 1L)
          }) else dropped++
        }
      }
      listener = frameListener
      window.addOnFrameMetricsAvailableListener(frameListener, handler)
      promise.resolve(null)
    }
  }
  @ReactMethod fun stopFrames(promise: Promise) {
    UiThreadUtil.runOnUiThread {
      detachFrames()
      synchronized(frames) {
        promise.resolve(Arguments.createMap().apply {
          putArray("frames", Arguments.createArray().apply { frames.forEach { pushMap(it) } })
          putInt("droppedReports", dropped)
        })
        frames.clear()
      }
    }
  }
}
`)
// Source-copy callbacks measure production bootstrap; the isolated SQL inspector owns its UI callbacks.
edit('src/hooks/useBootstrap.ts', instrumentQualificationStartupBootstrap)
if (!profile.internet) edit('src/bootstrap/agentTaskRuntime.ts', instrumentQualificationAdmittedStarts)
edit('src/theme/useAppFontsReady.ts', instrumentQualificationStartupFonts)
edit('app/_layout.tsx', instrumentQualificationStartupRoot)
edit('src/components/settings/UsageStatisticsScreen.tsx', instrumentQualificationUsageScreen)
edit('app/settings/usage.tsx', instrumentQualificationUsageRoute)
edit('src/components/chat/MessageContent.tsx', instrumentQualificationStreamText)
edit('src/components/main/HomeScreenContent.tsx', instrumentQualificationHistoryHome)
edit('src/components/chat/ChatActiveMessageVirtualList.tsx', instrumentQualificationHistoryStreamList)
edit('src/platform/storage/expoSqliteDatabase.ts', text => replaceOnce(text,
  '      return database.getAllAsync<Row>(source, ...(parameters as SQLite.SQLiteVariadicBindParams))',
  '      ;(globalThis as any).__stage9SqlRead?.(source)\n      return database.getAllAsync<Row>(source, ...(parameters as SQLite.SQLiteVariadicBindParams))'))
// Metro barrels can expose nonconfigurable getters. Instrument the disposable
// provider copy, not SDK exports or production source, and delegate every call.
edit('src/bootstrap/knowledgeEmbeddingProvider.ts', text => {
  const measure = `\nfunction stage9Measure<T>(phase: string, work: () => Promise<T>): Promise<T> {\n  return (globalThis as any).__stage9EmbeddingMeasure?.(phase, work) ?? work()\n}\n`
  text = replaceOnce(text, 'await resolveConfiguredLocalEmbeddingModel(settings, signal)',
    "await stage9Measure('catalogue-and-integrity', () => resolveConfiguredLocalEmbeddingModel(settings, signal))")
  text = replaceOnce(text, '        await getOnnxRuntime()\n', "        await stage9Measure('runtime-import', () => getOnnxRuntime())\n")
  text = replaceOnce(text, "await FileSystem.readAsStringAsync(`${directoryUri}tokenizer.json`, { encoding: FileSystem.EncodingType.UTF8 })",
    "await stage9Measure('tokenizer-read', () => FileSystem.readAsStringAsync(`${directoryUri}tokenizer.json`, { encoding: FileSystem.EncodingType.UTF8 }))")
  text = replaceOnce(text, "? parseXlmRobertaTokenizer(raw) :", "? stage9Measure('tokenizer-build', () => parseXlmRobertaTokenizer(raw)) :")
  return text + measure
})

for (const file of ['scripts/native-availability-entry.tsx', 'scripts/native-availability-qualification.js', 'app/_layout.tsx',
  'scripts/native-history-fixture.ts', 'src/store/chatStore.ts', 'src/bootstrap/conversationStorePersistence.ts',
  'src/bootstrap/conversationPersistence.ts', 'src/modules/conversations/adapters/sqliteConversationRepository.ts',
  'scripts/native-usage-fixture.ts', 'scripts/Stage9ProcessSampler.kt', `${javaDir}/Stage9ProcessSampler.kt`, 'src/bootstrap/usageStatisticsRuntime.ts',
  'src/modules/diagnostics/adapters/sqliteUsageRecordRepository.ts', 'src/modules/diagnostics/application/usageStatistics.ts',
  'src/components/settings/UsageStatisticsScreen.tsx', 'app/settings/usage.tsx',
  'scripts/NativeStreamEvidenceScreen.tsx', 'scripts/native-stream-fixture.ts', 'src/modules/providers/providerStreamEventBuffer.ts',
  'scripts/native-history-stream.ts', 'src/components/main/HomeScreenContent.tsx', 'src/store/chatStreamingStore.ts',
  'src/components/chat/ChatActiveMessageVirtualList.tsx', 'src/components/chat/ChatActiveMessageItem.tsx',
  'src/components/chat/MessageContent.tsx', 'src/components/chat/MessageBubble.tsx',
  'scripts/native-tool-discovery-evidence.ts', 'scripts/tool-discovery-fixture.ts',
  'scripts/NativeModelEvidenceScreen.tsx', 'scripts/useNativeModelEvidencePage.ts',
  'scripts/native-embedding-evidence.ts', 'scripts/native-lifecycle-evidence.ts', 'src/bootstrap/agentTaskRuntime.ts',
  'src/bootstrap/knowledgeEmbeddingProvider.ts', 'src/bootstrap/providerModelAvailabilityRuntime.ts',
  'src/modules/providers/adapters/sqliteModelAvailabilityRepository.ts', 'src/platform/storage/expoSqliteDatabase.ts',
  'src/hooks/useBootstrap.ts', 'src/theme/useAppFontsReady.ts', 'src/theme/appFontAssets.ts',
  'android/app/build.gradle', 'android/app/src/main/AndroidManifest.xml', `${javaDir}/MainActivity.kt`, `${javaDir}/Stage9Module.kt`]) {
  receipt.files[file] = { stagedSha256: hash(path.join(stage, file)), ...(fs.existsSync(path.join(root, file)) ? { sourceSha256: hash(path.join(root, file)) } : {}) }
}
fs.writeFileSync(marker, JSON.stringify(receipt, null, 2))
if (!args.includes('--prepare-only')) {
  const java = path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  const gradleArgs = ['-classpath', path.join(stage, 'android/gradle/wrapper/gradle-wrapper.jar'),
    'org.gradle.wrapper.GradleWrapperMain', 'app:assembleQualification', '-PreactNativeArchitectures=arm64-v8a',
    '--console=plain', '--max-workers=1', '--no-daemon', '-Dorg.gradle.parallel=false']
  const result = spawnSync(java, gradleArgs, {
    cwd: path.join(stage, 'android'), env: buildEnv, stdio: 'inherit', windowsHide: true,
  })
  assert.equal(result.status, 0, `Isolated Gradle build failed: ${result.error || result.status}`)
  receipt.apk = path.join(stage, 'android/app/build/outputs/apk/qualification/app-qualification.apk')
  receipt.apkSha256 = hash(receipt.apk)
  receipt.completedAt = new Date().toISOString()
  fs.writeFileSync(marker, JSON.stringify(receipt, null, 2))
  console.log(JSON.stringify({ apk: receipt.apk, sha256: receipt.apkSha256, package: pkg }))
}
