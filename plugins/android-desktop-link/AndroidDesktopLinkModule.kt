package com.islemind.app

import android.app.Activity
import android.content.Intent
import com.facebook.react.bridge.*
import com.facebook.react.module.annotations.ReactModule
import com.google.zxing.integration.android.IntentIntegrator
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.RejectedExecutionException
import org.json.JSONObject

@ReactModule(name = AndroidDesktopLinkModule.NAME)
class AndroidDesktopLinkModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val normal = ThreadPoolExecutor(2, 2, 30, TimeUnit.SECONDS, ArrayBlockingQueue<Runnable>(16))
  private val stop = ThreadPoolExecutor(1, 1, 30, TimeUnit.SECONDS, ArrayBlockingQueue<Runnable>(4))
  @Volatile private var owner = 0L
  @Volatile private var invalidated = false
  private var scanPromise: Promise? = null
  private val activityListener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      val scan = IntentIntegrator.parseActivityResult(requestCode, resultCode, data) ?: return
      val promise = synchronized(this@AndroidDesktopLinkModule) { val p = scanPromise; scanPromise = null; p } ?: return
      if (scan.contents == null) { promise.reject("E_REMOTE_SCAN_CANCELLED", "Pairing scan cancelled."); return }
      // QR PSK goes directly from the native scanner into Rust; JS receives only the SAS.
      enqueue(normal, promise) { DesktopLinkNative.nativeScan(handle(), scan.contents) }
    }
  }
  init { context.addActivityEventListener(activityListener) }
  override fun getName() = NAME
  @Synchronized private fun handle(): Long {
    check(!invalidated)
    if (owner == 0L) owner = DesktopLinkKeyStore.open(context)
    return owner
  }
  @ReactMethod fun availability(promise: Promise) { promise.resolve(DesktopLinkNative.available) }
  @ReactMethod fun execute(intent: String, promise: Promise) {
    if (intent.toByteArray(Charsets.UTF_8).size > 65536) { promise.reject("E_REMOTE_INPUT", "Remote intent exceeds its limit."); return }
    val isStop = try { JSONObject(intent).optString("type") == "stop" } catch (_: Exception) { false }
    enqueue(if (isStop) stop else normal, promise) { DesktopLinkNative.nativeExecute(handle(), intent) }
  }
  @ReactMethod fun scanPairing(promise: Promise) {
    val activity = context.currentActivity
    if (activity == null || !DesktopLinkNative.available || invalidated) { promise.reject("E_REMOTE_UNAVAILABLE", "Native pairing is unavailable."); return }
    synchronized(this) {
      if (scanPromise != null) { promise.reject("E_REMOTE_BUSY", "A pairing scan is already active."); return }
      scanPromise = promise
    }
    activity.runOnUiThread {
      try { IntentIntegrator(activity).setDesiredBarcodeFormats(listOf(IntentIntegrator.QR_CODE)).setBeepEnabled(false).setOrientationLocked(false).initiateScan() }
      catch (_: Exception) { synchronized(this) { scanPromise = null }; promise.reject("E_REMOTE_SCAN", "Could not open the pairing scanner.") }
    }
  }
  private fun enqueue(executor: ThreadPoolExecutor, promise: Promise, block: () -> String) {
    if (invalidated || !DesktopLinkNative.available) { promise.reject("E_REMOTE_UNAVAILABLE", "Native remote control is unavailable."); return }
    try { executor.execute { try { promise.resolve(block()) } catch (_: Exception) { promise.reject("E_REMOTE_OPERATION", "Remote operation was not confirmed. Refresh and review the computer.") } } }
    catch (_: RejectedExecutionException) { promise.reject("E_REMOTE_BUSY", "Remote operation queue is full.") }
  }
  override fun invalidate() {
    synchronized(this) {
      invalidated = true
      if (owner != 0L) { DesktopLinkNative.nativeClose(owner); owner = 0L }
    }
    context.removeActivityEventListener(activityListener)
    synchronized(this) { scanPromise?.reject("E_REMOTE_CLOSED", "Remote screen closed."); scanPromise = null }
    normal.shutdownNow(); stop.shutdownNow(); super.invalidate()
  }
  companion object { const val NAME = "AndroidDesktopLink" }
}
