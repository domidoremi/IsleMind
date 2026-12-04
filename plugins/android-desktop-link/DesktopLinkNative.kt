package com.islemind.app

/** JNI stays on the native side. Neither plaintext keys nor unverified receipts cross React. */
internal object DesktopLinkNative {
  val available: Boolean = android.os.Build.VERSION.SDK_INT >= 28 && try { System.loadLibrary("desktop_link_android"); true } catch (_: UnsatisfiedLinkError) { false }
  @JvmStatic external fun nativeGenerateRecord(): ByteArray
  @JvmStatic external fun nativeOpen(directory: String, record: ByteArray): Long
  @JvmStatic external fun nativeExecute(handle: Long, intent: String): String
  @JvmStatic external fun nativeScan(handle: Long, qr: String): String
  /** Native issuer port. Bearer ticket never crosses a React method. */
  @JvmStatic external fun nativeStageRelay(handle: Long, deviceId: String, endpoint: String, ticket: String): String
  @JvmStatic external fun nativeClose(handle: Long)
}
