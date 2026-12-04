package com.islemind.app

import android.app.Instrumentation
import android.os.Bundle
import android.util.AtomicFile
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

/** Separate test APK. It neither loads React nor starts the phone's local Harness. */
class OfflineInstrumentation : Instrumentation() {
  private lateinit var arguments: Bundle
  private var handle = 0L
  private var lastAction = "open"
  private val storeName get() = arguments.getString("runId", "desktop-link-v1")!!
  private val passed = mutableListOf<String>()
  override fun onCreate(arguments: Bundle?) { super.onCreate(arguments); this.arguments = arguments ?: Bundle(); start() }
  private fun report(stage: String, extra: JSONObject = JSONObject()) {
    extra.put("stage", stage).put("runId", storeName).put("passed", JSONArray(passed)).put("realProductCompatibility", 0)
    val file = AtomicFile(File(targetContext.filesDir, "result.json")); val out = file.startWrite()
    try { out.write(extra.toString().toByteArray(Charsets.UTF_8)); file.finishWrite(out) } catch (e: Exception) { file.failWrite(out); throw e }
  }
  private fun execute(type: String, vararg pairs: Pair<String, Any>): JSONObject {
    lastAction = type
    val input = JSONObject().put("type", type); for ((key,value) in pairs) input.put(key,value)
    return JSONObject(DesktopLinkNative.nativeExecute(handle,input.toString()))
  }
  private fun state() = execute("state")
  private fun until(timeoutMs: Long = 30000, block: () -> Boolean) {
    val end = System.nanoTime() + timeoutMs * 1000000
    while (!block()) { check(System.nanoTime() < end) { "Test deadline" }; Thread.sleep(80) }
  }
  private fun snapshot(id: String): JSONObject {
    val sessions=state().getJSONArray("sessions")
    for(i in 0 until sessions.length()) if(sessions.getJSONObject(i).getString("sessionId")==id) return sessions.getJSONObject(i)
    error("Missing session")
  }
  private fun poll() {
    val commands=state().getJSONArray("pendingCommands")
    for(i in 0 until commands.length()) execute("status", "commandId" to commands.getString(i))
  }
  private fun lease(id:String) {
    // Reconnection discards local proofs; the old Bridge lease still excludes
    // every phone until its monotonic TTL expires. No takeover is implicit.
    until(22000) {
      try { execute("acquireSession", "sessionId" to id,"sessionRevision" to snapshot(id).getString("sessionRevision")); true }
      catch(e:IllegalStateException) { if(e.message!="BRIDGE_REJECTED") throw e; Thread.sleep(600); false }
    }
  }
  private fun send(id:String,text:String) {
    val s=snapshot(id)
    execute("send", "sessionId" to id,"sessionRevision" to s.getString("sessionRevision"),"modelRevision" to s.getJSONObject("modelConfiguration").getString("modelRevision"),"text" to text)
  }
  private fun terminal(operation:Int,status:Int,session:String?=null):Boolean {
    poll(); val receipts=state().getJSONArray("receipts")
    for(i in 0 until receipts.length()){val r=receipts.getJSONObject(i);if(r.getInt("operation")==operation && r.getInt("status")==status && (session==null||r.optString("sessionId")==session))return true}
    return false
  }
  override fun onStart() {
    if(arguments.getString("mode")=="codex-conformance") {
      val complete=CodexConformanceRunner(targetContext,arguments).run()
      finish(if(complete)0 else 1,Bundle().apply{putString("result",if(complete)"PASS" else "FAIL")})
      return
    }
    try {
      check(DesktopLinkNative.available); handle=DesktopLinkKeyStore.open(targetContext,storeName); check(handle!=0L)
      passed.add("keystore-wrapped-record-and-jni-open")
      val diagnostics=execute("diagnostics");passed.add("fixed-vector:"+diagnostics.getString("fixedVectorDigest"))
      passed.add("schema:"+diagnostics.getString("schemaFingerprint"))
      report("starting")
      val mode=arguments.getString("mode","chain")
      if(mode=="reopen") {
        check(state().getJSONArray("devices").length()>0);passed.add("keystore-and-sqlcipher-reopen")
        report("complete");finish(0,Bundle().apply{putString("result","PASS")});return
      }
      if(mode=="missing-key") {
        DesktopLinkNative.nativeClose(handle);handle=0
        val directory=File(targetContext.noBackupFilesDir,storeName)
        check(File(directory,"control.db").isFile)
        val record=File(directory,"keys.keystore");val held=File(directory,"keys.keystore.test-held");check(record.renameTo(held))
        try { var refused=false;try{DesktopLinkKeyStore.open(targetContext,storeName)}catch(_:Exception){refused=true};check(refused);check(!record.exists());passed.add("missing-key-refuses-write") }
        finally { check(held.renameTo(record)) }
        report("complete");finish(0,Bundle().apply{putString("result","PASS")});return
      }
      val input=JSONObject(File(targetContext.filesDir,"input.json").readText(Charsets.UTF_8))
      val sas=DesktopLinkNative.nativeScan(handle,input.getString("qr"))
      report("pairing",JSONObject().put("sas",sas))
      execute("confirmPairing","sas" to sas)
      check(state().getBoolean("connected"));check(state().getJSONObject("bootstrap").getJSONObject("agentCatalog").getJSONArray("entries").length()==0)
      passed.add("pairing-without-implicit-grants");report("awaiting-grants")
      val device=state().getJSONArray("devices").getJSONObject(0).getString("deviceId")
      until { execute("connect","deviceId" to device);state().getJSONObject("bootstrap").getJSONObject("agentCatalog").getJSONArray("entries").length()>0 }
      execute("acquireCreate","catalogIndex" to 0);execute("createDraft","catalogIndex" to 0,"text" to "Offline Android draft")
      var id=""
      until { poll();val list=state().getJSONArray("sessions");if(list.length()>0){val s=list.getJSONObject(0);if(s.getInt("state")==2){id=s.getString("sessionId");true}else false}else false }
      val draft=state().getJSONArray("drafts").getJSONObject(0);check(draft.getString("text")=="Offline Android draft");check(draft.getString("sessionId")==id)
      passed.add("create-preserves-draft-and-session-binding")
      lease(id)
      var s=snapshot(id);var m=s.getJSONObject("modelConfiguration")
      val page=execute("models","sessionId" to id,"kind" to 1,"cursor" to "").getJSONObject("message").getJSONObject("modelOptionsPage")
      execute("setModel","sessionId" to id,"sessionRevision" to s.getString("sessionRevision"),"modelRevision" to m.getString("modelRevision"),"catalogRevision" to m.getString("modelCatalogRevision"),"kind" to 1,"optionId" to page.getJSONArray("options").getJSONObject(1).getString("optionId"))
      until { terminal(7,5,id) }
      s=snapshot(id);m=s.getJSONObject("modelConfiguration")
      execute("sendDraft","draftId" to draft.getString("id"),"draftRevision" to draft.getString("revision"),"sessionId" to id,"sessionRevision" to s.getString("sessionRevision"),"modelRevision" to m.getString("modelRevision"))
      until { terminal(2,5,id) };check(state().getJSONArray("drafts").length()==0)
      passed.add("model-readback-and-atomic-draft-outbox-send")
      execute("disconnect");execute("connect","deviceId" to device);execute("session","sessionId" to id);execute("syncEvents","sessionId" to id)
      val history=execute("history","sessionId" to id,"cursor" to "").getJSONObject("message").getJSONObject("sessionHistory");check(history.getJSONArray("items").length()>=2)
      check(state().getJSONArray("eventGaps").length()==0);passed.add("reconnect-and-history-replay")
      report("awaiting-relay")
      val routeFile=File(targetContext.filesDir,"relay.json")
      until { routeFile.isFile }
      val route=JSONObject(routeFile.readText(Charsets.UTF_8))
      val routeId=DesktopLinkNative.nativeStageRelay(handle,device,route.getString("endpoint"),route.getString("ticket"))
      check(routeFile.delete())
      execute("connect","deviceId" to device,"routeId" to routeId)
      execute("session","sessionId" to id);execute("syncEvents","sessionId" to id)
      check(execute("history","sessionId" to id,"cursor" to "").getJSONObject("message").getJSONObject("sessionHistory").getJSONArray("items").length()>=2)
      passed.add("direct-to-relay-fresh-noise-and-cursor-recovery")
      report("relay-connected")
      report("acquiring-stop-test-lease")
      lease(id);send(id,"fixture:hold")
      report("waiting-running-turn")
      until { val t=snapshot(id);t.getInt("state")==3 && !t.isNull("activeTurnId") }
      s=snapshot(id);execute("stop","sessionId" to id,"sessionRevision" to s.getString("sessionRevision"),"turnId" to s.getString("activeTurnId"))
      report("waiting-stop-receipt")
      until { terminal(4,5,id) };passed.add("independent-stop-channel")
      lease(id);send(id,"fixture:crash");until { terminal(2,9,id) };check(snapshot(id).getInt("state")==5);passed.add("lost-agent-fences-unknown")
      execute("unknowns","cursor" to "","controlRevision" to "0")
      report("complete",JSONObject().put("sessionId",id));finish(0,Bundle().apply{putString("result","PASS")})
    } catch(e:Throwable) { report("failed",JSONObject().put("action",lastAction).put("error",e.javaClass.simpleName).put("detail",e.message?.take(240)));finish(1,Bundle().apply{putString("result","FAIL")}) }
    finally {if(handle!=0L)DesktopLinkNative.nativeClose(handle)}
  }
}
