// The runner inserts updateStatus from the plugin source; only platform boundaries are stubbed.
private const val NOTIFICATION_ID = 1937

private data class ReadableMap(
    val foregroundService: Boolean?,
    val ongoing: Boolean?,
    val state: String? = null
)

private data class AndroidStatusNotificationPayload(
    val foregroundService: Boolean?, val ongoing: Boolean?, val state: String?
) {
  fun effectiveOngoing(): Boolean = ongoing ?: (state == "generating" || state == "running")
  companion object {
    fun fromReadableMap(map: ReadableMap) = AndroidStatusNotificationPayload(map.foregroundService, map.ongoing, map.state)
  }
}

private class Promise {
  var result: Map<String, Any?>? = null
  var errorCode: String? = null
  fun resolve(value: Map<String, Any?>) { result = value }
  fun reject(code: String, message: String?, error: Exception) { errorCode = code }
}

private class FixtureContext {
  val calls = mutableListOf<String>()
  var permission = true
  var buildFails = false
  var startFails = false
  var notifyFails = false
}

private object AndroidStatusNotificationSupport {
  fun canPostNotifications(context: FixtureContext) = context.permission
  fun shouldRequestPromotedOngoing(payload: AndroidStatusNotificationPayload) = payload.effectiveOngoing()
  fun ensureChannel(context: FixtureContext) { context.calls.add("channel") }
  fun buildNotification(context: FixtureContext, payload: AndroidStatusNotificationPayload, promoted: Boolean): String {
    context.calls.add("build")
    if (context.buildFails) error("build failed")
    return "notification"
  }
  fun notificationManager(context: FixtureContext) = FixtureNotificationManager(context)
  fun promotedNotificationState(promoted: Boolean, context: FixtureContext) = if (promoted) "requested" else "not_requested"
  fun canPostPromotedNotifications(context: FixtureContext) = true
}

private class FixtureNotificationManager(private val context: FixtureContext) {
  fun notify(id: Int, notification: String) {
    check(id == NOTIFICATION_ID)
    context.calls.add("notify")
    if (context.notifyFails) error("notify failed")
  }
}

private class FixtureModule(private val reactContext: FixtureContext) {
  /* UPDATE_STATUS_SOURCE */

  private fun startForegroundStatus(payload: AndroidStatusNotificationPayload, promoted: Boolean) {
    reactContext.calls.add("start")
    if (reactContext.startFails) error("start failed")
  }
  private fun stopForegroundStatus() { reactContext.calls.add("stop") }
  private fun resultMap(
      shown: Boolean,
      reason: String,
      backgroundReliable: Boolean = false,
      foregroundServiceStarted: Boolean = false,
      promotedOngoingRequested: Boolean = false,
      promotedNotificationState: String = "not_requested",
      canPostPromotedNotifications: Boolean? = null,
      errorMessage: String? = null
  ): Map<String, Any?> = mapOf(
      "shown" to shown, "reason" to reason,
      "backgroundReliable" to backgroundReliable, "foregroundServiceStarted" to foregroundServiceStarted,
      "errorMessage" to errorMessage
  )
}

private fun update(context: FixtureContext, foreground: Boolean?, ongoing: Boolean?, state: String? = null): Promise {
  val promise = Promise()
  FixtureModule(context).updateStatus(ReadableMap(foreground, ongoing, state), promise)
  return promise
}

fun main() {
  var cases = 0
  for (foreground in listOf(null, false, true)) {
    for ((ongoing, state) in listOf(true to null, false to null, null to "generating", null to "completed")) {
      val context = FixtureContext()
      val result = update(context, foreground, ongoing, state).result!!
      val runsService = foreground == true && (ongoing ?: (state == "generating"))
      val expected = if (runsService) listOf("channel", "build", "notify", "start") else listOf("channel", "build", "stop", "notify")
      check(context.calls == expected) { "foreground=$foreground ongoing=$ongoing state=$state: ${context.calls}, expected $expected" }
      check(result["shown"] == true && result["reason"] == "shown")
      check(result["backgroundReliable"] == runsService && result["foregroundServiceStarted"] == runsService)
      cases++
    }
  }

  for (foreground in listOf(null, false, true)) {
    val denied = FixtureContext().apply { permission = false }
    check(update(denied, foreground, true).result?.get("reason") == "permission_denied")
    check(denied.calls.isEmpty())
    val buildFailure = FixtureContext().apply { buildFails = true }
    check(update(buildFailure, foreground, true).errorCode == "android_status_notification_failed")
    check(buildFailure.calls == listOf("channel", "build"))
    cases += 2
  }

  val startFailure = FixtureContext().apply { startFails = true }
  val fallback = update(startFailure, true, true).result!!
  check(startFailure.calls == listOf("channel", "build", "notify", "start"))
  check(fallback["shown"] == true && fallback["backgroundReliable"] == false)
  check(fallback["foregroundServiceStarted"] == false && fallback["errorMessage"] == "start failed")
  cases++

  val notifyFailure = FixtureContext().apply { notifyFails = true }
  check(update(notifyFailure, null, false).errorCode == "android_status_notification_failed")
  check(notifyFailure.calls == listOf("channel", "build", "stop", "notify"))
  cases++
  println("Android status notification lifecycle: $cases cases passed (platform calls stubbed)")
}
