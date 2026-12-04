package com.islemind.app

import android.content.Context
import android.os.Bundle
import android.util.AtomicFile
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

/** Opt-in JNI/Core conformance. All decisions are supplied by the PC reviewer. */
internal class CodexConformanceRunner(private val context: Context, private val arguments: Bundle) {
  private val runId = arguments.getString("runId") ?: error("Explicit runId required")
  private val directory = File(context.filesDir, runId)
  private val passed = mutableListOf<String>()
  private val approvals = linkedMapOf<String, String>()
  private val commands = mutableListOf<String>()
  private var handle = 0L
  private var device = ""
  private var session = ""
  private var lastAction = "open"
  private var reconnects = 0
  private var executionLimit = 360L
  private var reviewLimit = 600L

  private fun save(name: String, value: JSONObject) {
    check(name.matches(Regex("[a-zA-Z0-9_-]+\\.json"))) { "Evidence filename" }
    val file = AtomicFile(File(directory, name))
    val stream = file.startWrite()
    try { stream.write(value.toString(2).toByteArray(Charsets.UTF_8)); file.finishWrite(stream) }
    catch (error: Throwable) { file.failWrite(stream); throw error }
  }

  private fun report(stage: String, extra: JSONObject = JSONObject()) {
    extra.put("stage", stage).put("runId", runId).put("sessionId", session)
      .put("action", lastAction).put("passed", JSONArray(passed)).put("commandIds", JSONArray(commands))
      .put("approvalCount", approvals.size).put("reconnects", reconnects)
      .put("realProductCompatibility", 0).put("acceptedL2AndM1", false)
      .put("artifacts", JSONArray(directory.listFiles().orEmpty()
        .filter { it.isFile && it.name.endsWith(".json") && it.name != "result.json" }
        .map { it.name }.sorted()))
    save("result.json", extra)
  }

  private fun execute(type: String, vararg values: Pair<String, Any>): JSONObject {
    lastAction = type
    val request = JSONObject().put("type", type)
    for ((key, value) in values) request.put(key, value)
    return JSONObject(DesktopLinkNative.nativeExecute(handle, request.toString()))
  }

  private fun state() = execute("state")

  private fun snapshot(): JSONObject {
    val sessions = state().getJSONArray("sessions")
    for (index in 0 until sessions.length()) {
      val found = sessions.getJSONObject(index)
      if (found.getString("sessionId") == session) return found
    }
    error("Missing conformance session")
  }

  private fun receipt(command: String): JSONObject? {
    val receipts = state().getJSONArray("receipts")
    for (index in 0 until receipts.length()) {
      val found = receipts.getJSONObject(index)
      if (found.getString("commandId") == command) return found
    }
    return null
  }

  private fun commandIds(view: JSONObject): Set<String> {
    val result = mutableSetOf<String>()
    val pending = view.getJSONArray("pendingCommands")
    for (index in 0 until pending.length()) result.add(pending.getString(index))
    val receipts = view.getJSONArray("receipts")
    for (index in 0 until receipts.length()) result.add(receipts.getJSONObject(index).getString("commandId"))
    return result
  }

  private fun submit(type: String, vararg values: Pair<String, Any>): String {
    val before = commandIds(state())
    var uncertainty: Throwable? = null
    try { execute(type, *values) } catch (error: Throwable) { uncertainty = error }
    // A transport failure can follow a durable outbox insert. Discover that
    // command and query its ID; never repeat the original write.
    val added = commandIds(state()) - before
    if (added.size != 1) throw uncertainty ?: IllegalStateException("Expected one new command ID")
    return added.single()
  }

  private fun until(timeoutSeconds: Long, action: () -> Boolean) {
    val start = System.nanoTime()
    while (!action()) {
      check((System.nanoTime() - start) / 1000000000 < timeoutSeconds) { "Conformance deadline" }
      Thread.sleep(150)
    }
  }

  private fun lease() {
    until(25) {
      try {
        execute("acquireSession", "sessionId" to session, "sessionRevision" to snapshot().getString("sessionRevision"))
        true
      } catch (error: IllegalStateException) {
        if (error.message != "BRIDGE_REJECTED") throw error
        Thread.sleep(400)
        false
      }
    }
  }

  private fun terminal(command: String, seconds: Long): JSONObject {
    var found: JSONObject? = null
    until(seconds) {
      execute("status", "commandId" to command)
      found = receipt(command)
      found != null && found!!.getInt("status") >= 5
    }
    return found!!
  }

  private fun reconnect(command: String, reason: String) {
    check(reconnects < 3) { "Reconnect budget exhausted" }
    val before = receipt(command) ?: error("Missing durable receipt before reconnect")
    execute("disconnect")
    execute("connect", "deviceId" to device)
    execute("status", "commandId" to command)
    execute("session", "sessionId" to session)
    execute("syncEvents", "sessionId" to session)
    lease()
    val after = receipt(command) ?: error("Missing original receipt after reconnect")
    check(before.getJSONArray("commandDigest").toString() == after.getJSONArray("commandDigest").toString()) {
      "Reconnect changed the original command digest"
    }
    reconnects++
    save("reconnect-$reconnects.json", JSONObject().put("commandId", command)
      .put("commandDigest", after.getJSONArray("commandDigest")).put("reason", reason)
      .put("writeResubmitted", false).put("newNoiseHandshake", true))
  }

  private fun engineeringTerminal(command: String, round: Int): JSONObject {
    val start = System.nanoTime()
    var previous = start
    var waiting = false
    var reviewNanos = 0L
    var renewed = start
    val requested = mutableSetOf<String>()
    val roundApprovals = mutableListOf<String>()
    while (true) {
      val now = System.nanoTime()
      if (waiting) reviewNanos += now - previous
      previous = now
      waiting = false
      try { execute("status", "commandId" to command) }
      catch (error: Throwable) {
        if (state().getBoolean("connected")) throw error
        reconnect(command, "transport-loss")
        continue
      }
      val currentReceipt = receipt(command)
      if (currentReceipt != null && currentReceipt.getInt("status") >= 5) {
        for (approvalCommand in roundApprovals) {
          val applied = terminal(approvalCommand, 15)
          save("$approvalCommand-receipt.json", applied)
          check(applied.getInt("status") == 5) { "Approval application not confirmed" }
        }
        return currentReceipt
      }
      val current = snapshot()
      check(current.getBoolean("pendingControlsComplete")) { "Pending-control pagination must be reviewed completely" }
      if ((now - renewed) / 1000000000 >= 5) {
        execute("renewSession", "sessionId" to session, "sessionRevision" to current.getString("sessionRevision"))
        renewed = System.nanoTime()
      }
      val waitingIds = mutableListOf<String>()
      val controls = current.getJSONArray("pendingControls")
      for (index in 0 until controls.length()) {
        val control = controls.getJSONObject(index).getJSONObject("control")
        val approval = control.optJSONObject("approval")
        if (approval == null) {
          save("unexpected-control.json", control)
          error("Unexpected typed question or unsupported pending control requires separate acceptance")
        }
        val id = approval.getString("approvalId")
        check(id.matches(Regex("approval-[a-f0-9]{64}"))) { "Approval identifier" }
        check(approval.getBoolean("presentationComplete") && !approval.getBoolean("containsRedactedSecret")) {
          "Incomplete approval presentation cannot be accepted"
        }
        if (requested.add(id)) save("$id.json", approval)
        val original = JSONObject(File(directory, "$id.json").readText(Charsets.UTF_8))
        check(original.getJSONArray("contentDigest").toString() == approval.getJSONArray("contentDigest").toString()) {
          "Approval changed after presentation"
        }
        if (approvals.containsKey(id)) continue
        val decisionFile = File(directory, "$id-decision.json")
        if (decisionFile.isFile) {
          check(decisionFile.length() <= 4096) { "Decision bounds" }
          val decision = JSONObject(decisionFile.readText(Charsets.UTF_8)).getInt("decision")
          check(decision == 1 || decision == 2) { "Only one-time accept or deny is allowed" }
          val approvalCommand = submit("approve", "sessionId" to session,
            "sessionRevision" to snapshot().getString("sessionRevision"), "approvalId" to id, "decision" to decision)
          approvals[id] = approvalCommand
          roundApprovals.add(approvalCommand)
          save("$id-submitted.json", JSONObject().put("approvalId", id).put("commandId", approvalCommand)
            .put("contentDigest", approval.getJSONArray("contentDigest")).put("decision", decision))
        } else { waiting = true; waitingIds.add(id) }
      }
      report(if (waiting) "review-required" else "running-round-$round", JSONObject().put("round", round)
        .put("waitingApprovals", JSONArray(waitingIds)).put("wallSeconds", (now - start) / 1000000000)
        .put("reviewSeconds", reviewNanos / 1000000000))
      check((now - start - reviewNanos) / 1000000000 < executionLimit) { "Engineering execution deadline; review excluded" }
      check(reviewNanos / 1000000000 < reviewLimit) { "Approval review deadline" }
      Thread.sleep(200)
    }
  }

  private fun engineeringRound(round: Int, prompt: String) {
    lease()
    val current = snapshot()
    val model = current.getJSONObject("modelConfiguration")
    check(model.getInt("status") == 1) { "Current model settings are unavailable or unconfirmed" }
    val command = submit("send", "sessionId" to session, "sessionRevision" to current.getString("sessionRevision"),
      "modelRevision" to model.getString("modelRevision"), "text" to prompt)
    commands.add(command)
    save("round-$round-ack.json", receipt(command) ?: error("Missing send ACK"))
    if (round == 1) reconnect(command, "intentional-after-durable-send")
    val completed = engineeringTerminal(command, round)
    save("round-$round-receipt.json", completed)
    check(completed.getInt("status") == 5) { "Engineering command was not applied" }
    save("round-$round-snapshot.json", snapshot())
    save("round-$round-history.json", execute("history", "sessionId" to session, "cursor" to ""))
    report("round-$round-awaiting-verification", JSONObject().put("round", round))
    val verification = File(directory, "round-$round-verification.json")
    until(120) { verification.isFile }
    val result = JSONObject(verification.readText(Charsets.UTF_8))
    check(result.getInt("round") == round && result.getBoolean("passed")) { "Independent PC engineering verification failed" }
    passed.add("round-$round-native-send-and-independent-tests")
  }

  fun run(): Boolean {
    try {
      check(arguments.getString("mode") == "codex-conformance") { "Explicit conformance mode required" }
      check(runId.matches(Regex("codex-[a-zA-Z0-9_-]{1,80}"))) { "Unique conformance runId required" }
      check(!directory.exists() && directory.mkdirs()) { "New evidence directory required" }
      val input = JSONObject(File(context.filesDir, "$runId-input.json").readText(Charsets.UTF_8))
      executionLimit = input.optLong("executionSeconds", 360).coerceIn(60, 1800)
      reviewLimit = input.optLong("reviewSeconds", 600).coerceIn(60, 1800)
      check(DesktopLinkNative.available)
      handle = DesktopLinkKeyStore.open(context, runId)
      check(handle != 0L)
      save("diagnostics.json", execute("diagnostics"))
      passed.add("android-keystore-jni-core-open")
      val sas = DesktopLinkNative.nativeScan(handle, input.getString("qr"))
      report("pairing", JSONObject().put("sas", sas))
      execute("confirmPairing", "sas" to sas)
      check(state().getBoolean("connected"))
      check(state().getJSONObject("bootstrap").getJSONObject("agentCatalog").getJSONArray("entries").length() == 0)
      passed.add("pairing-without-implicit-grants")
      device = state().getJSONArray("devices").getJSONObject(0).getString("deviceId")
      report("awaiting-grants")
      until(40) {
        execute("connect", "deviceId" to device)
        state().getJSONObject("bootstrap").getJSONObject("agentCatalog").getJSONArray("entries").length() == 1
      }
      save("bootstrap.json", state().getJSONObject("bootstrap"))
      execute("acquireCreate", "catalogIndex" to 0)
      val create = submit("create", "catalogIndex" to 0)
      val created = terminal(create, 90)
      save("create-receipt.json", created)
      check(created.getInt("status") == 5) { "Real Codex session creation failed" }
      session = created.getString("sessionId")
      passed.add("real-codex-session-created-through-android-noise")
      lease()
      save("initial-snapshot.json", snapshot())
      save("model-page.json", execute("models", "sessionId" to session, "kind" to 1, "cursor" to ""))
      // Report exactly what upstream supplied; no alternate-option assumptions
      // and no invented reasoning catalog or actual-execution model claim.
      try { save("reasoning-page.json", execute("models", "sessionId" to session, "kind" to 2, "cursor" to "")) }
      catch (error: Exception) { save("reasoning-page.json", JSONObject().put("available", false).put("reason", error.message)) }
      engineeringRound(1, input.getString("round1"))
      engineeringRound(2, input.getString("round2"))
      check(approvals.isNotEmpty()) { "No real approval round trip observed" }
      check(reconnects > 0) { "Reconnect not verified" }
      save("final-snapshot.json", snapshot())
      passed.add("one-time-approvals-applied")
      passed.add("same-command-query-after-new-noise-handshake")
      report("complete", JSONObject().put("engineeringTaskVerified", true).put("androidNativeCore", true))
      return true
    } catch (error: Throwable) {
      if (directory.isDirectory) report("failed", JSONObject().put("error", error.javaClass.simpleName)
        .put("detail", error.message?.take(400)).put("engineeringTaskVerified", false))
      return false
    } finally {
      if (handle != 0L) DesktopLinkNative.nativeClose(handle)
    }
  }
}
