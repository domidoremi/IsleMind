import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files

private class Uri(private val value: String) {
  override fun toString() = value
  companion object {
    fun parse(value: String) = Uri(value)
    fun fromFile(file: File) = Uri(file.toURI().toString())
  }
}
private object Build {
  object VERSION { var SDK_INT = 29 }
  object VERSION_CODES { const val Q = 29 }
}
private object Environment {
  const val DIRECTORY_DOWNLOADS = "Download"
  var directory = File(System.getProperty("java.io.tmpdir"), "Download")
  fun getExternalStoragePublicDirectory(name: String) = directory
}
private class ContentValues {
  val entries = mutableMapOf<String, Any>()
  fun put(key: String, value: Any) { entries[key] = value }
}
private object MediaStore {
  const val VOLUME_EXTERNAL_PRIMARY = "external_primary"
  object MediaColumns {
    const val DISPLAY_NAME = "name"
    const val MIME_TYPE = "mime"
    const val RELATIVE_PATH = "path"
    const val IS_PENDING = "pending"
  }
  object Downloads { fun getContentUri(volume: String) = Uri.parse("content://downloads/$volume") }
}
private class Intent(val action: String, val uri: Uri) {
  companion object { const val ACTION_MEDIA_SCANNER_SCAN_FILE = "scan" }
}
private class Promise {
  var resolved: String? = null
  var rejected: Exception? = null
  var code: String? = null
  fun resolve(value: String) { resolved = value }
  fun reject(code: String, message: String?, error: Exception) { this.code = code; rejected = error }
}
private class FixtureContext {
  val contentResolver = FixtureResolver()
  val broadcasts = mutableListOf<Intent>()
  fun sendBroadcast(intent: Intent) { broadcasts.add(intent) }
}
private class FixtureResolver {
  val source = "{\"backup\":true}".toByteArray()
  val bytes = ByteArrayOutputStream()
  val uri = Uri.parse("content://downloads/73")
  val copyError = IOException("copy failed")
  val readError = IOException("read failed")
  val inputCloseError = IOException("input close failed")
  val finalizeError = IOException("finalize failed")
  val cleanupError = IOException("cleanup failed")
  var allocated = false
  var visible = false
  var inputClosed = false
  var outputClosed = false
  var inserted: ContentValues? = null
  var inputMissing = false
  var outputMissing = false
  var insertMissing = false
  var failCopy = false
  var failRead = false
  var failInputClose = false
  var failFinalize = false
  var failCleanup = false
  var finalizedRows = 1
  var deleteCount = 0
  fun insert(collection: Uri, values: ContentValues): Uri? {
    if (insertMissing) return null
    allocated = true
    inserted = values
    return uri
  }
  fun openInputStream(sourceUri: Uri): InputStream? = if (inputMissing) null else object : ByteArrayInputStream(source) {
    var readCount = 0
    override fun read(data: ByteArray, offset: Int, length: Int): Int {
      if (failRead && readCount++ > 0) throw readError
      return super.read(data, offset, if (failRead) minOf(2, length) else length)
    }
    override fun close() {
      inputClosed = true
      super.close()
      if (failInputClose) throw inputCloseError
    }
  }
  fun openOutputStream(target: Uri, mode: String): OutputStream? {
    check(target === uri && mode == "w")
    if (outputMissing) return null
    return object : OutputStream() {
      override fun write(value: Int) { bytes.write(value) }
      override fun write(data: ByteArray, offset: Int, length: Int) {
        if (failCopy) { bytes.write(data, offset, minOf(2, length)); throw copyError }
        bytes.write(data, offset, length)
      }
      override fun close() { outputClosed = true }
    }
  }
  fun update(target: Uri, values: ContentValues, selection: String?, args: Array<String>?): Int {
    check(target === uri && values.entries[MediaStore.MediaColumns.IS_PENDING] == 0)
    if (failFinalize) throw finalizeError
    if (finalizedRows > 0) visible = true
    return finalizedRows
  }
  fun delete(target: Uri, selection: String?, args: Array<String>?): Int {
    check(target === uri)
    deleteCount++
    if (failCleanup) throw cleanupError
    allocated = false
    return 1
  }
}
private class FixtureModule(private val reactContext: FixtureContext) {
  /* PUBLISH_SOURCE */
}

private fun publish(context: FixtureContext): Promise {
  val promise = Promise()
  FixtureModule(context).publishPortableJsonFileToDownloads("file:///private/backup.json", "islemind-export-test.json", "application/json", promise)
  return promise
}

fun main() {
  val failures = mutableListOf<String>()
  var passed = 0
  fun test(name: String, body: () -> Unit) {
    try { body(); passed++ } catch (error: Throwable) { failures.add("$name: ${error.message}") }
  }
  test("modern success returns the inserted content URI") {
    val context = FixtureContext()
    val result = publish(context)
    val resolver = context.contentResolver
    check(result.resolved == resolver.uri.toString()) { "resolved=${result.resolved}" }
    check(result.rejected == null && resolver.allocated && resolver.visible)
    check(resolver.bytes.toByteArray().contentEquals(resolver.source))
    check(resolver.inputClosed && resolver.outputClosed && resolver.deleteCount == 0)
    check(resolver.inserted?.entries?.get(MediaStore.MediaColumns.IS_PENDING) == 1)
    check(context.broadcasts.isEmpty())
  }
  for (failure in listOf("input", "output", "copy", "finalize", "missing row")) {
    test("modern $failure cleans its own pending row") {
      val context = FixtureContext()
      val resolver = context.contentResolver.apply {
        inputMissing = failure == "input"; outputMissing = failure == "output"
        failCopy = failure == "copy"; failFinalize = failure == "finalize"
        if (failure == "missing row") finalizedRows = 0
      }
      val result = publish(context)
      check(result.resolved == null && result.code == "android_device_publish_failed")
      check(!resolver.allocated && resolver.deleteCount == 1) { "allocated=${resolver.allocated}, deleted=${resolver.deleteCount}" }
      check(context.broadcasts.isEmpty())
      if (!resolver.inputMissing) check(resolver.inputClosed)
      if (!resolver.outputMissing) check(resolver.outputClosed)
      if (failure == "copy") check(result.rejected === resolver.copyError)
      if (failure == "finalize") check(result.rejected === resolver.finalizeError)
    }
  }
  test("cleanup failure preserves the copy error") {
    val context = FixtureContext()
    val resolver = context.contentResolver.apply { failCopy = true; failCleanup = true }
    val result = publish(context)
    check(result.resolved == null && result.rejected === resolver.copyError)
    check(resolver.deleteCount == 1 && result.rejected!!.suppressed.toList() == listOf(resolver.cleanupError))
  }
  test("failed insert has no row to clean") {
    val context = FixtureContext()
    val resolver = context.contentResolver.apply { insertMissing = true }
    val result = publish(context)
    check(result.resolved == null && result.code == "android_device_publish_failed")
    check(!resolver.allocated && resolver.deleteCount == 0)
  }
  test("legacy path keeps file URI and media scan") {
    val temporary = Files.createTempDirectory("islemind-downloads-legacy-").toFile()
    try {
      Environment.directory = temporary
      Build.VERSION.SDK_INT = 28
      val context = FixtureContext()
      val result = publish(context)
      val file = File(temporary, "islemind-export-test.json")
      check(result.resolved == Uri.fromFile(file).toString() && result.rejected == null)
      check(file.readBytes().contentEquals(context.contentResolver.source))
      check(context.broadcasts.single().uri.toString() == result.resolved)
      check(context.contentResolver.inputClosed && !context.contentResolver.allocated)
    } finally {
      Build.VERSION.SDK_INT = 29
      check(temporary.parentFile.canonicalFile == File(System.getProperty("java.io.tmpdir")).canonicalFile)
      check(temporary.name.startsWith("islemind-downloads-legacy-"))
      check(temporary.deleteRecursively())
    }
  }
  for (failure in listOf("input", "read", "close")) {
    test("legacy $failure removes its incomplete public file") {
      val temporary = Files.createTempDirectory("islemind-downloads-legacy-").toFile()
      try {
        Environment.directory = temporary
        Build.VERSION.SDK_INT = 28
        val context = FixtureContext()
        val resolver = context.contentResolver.apply {
          inputMissing = failure == "input"
          failRead = failure == "read"
          failInputClose = failure == "close"
        }
        val result = publish(context)
        check(result.resolved == null && result.code == "android_device_publish_failed")
        check(!File(temporary, "islemind-export-test.json").exists())
        check(context.broadcasts.isEmpty() && !resolver.allocated)
        if (!resolver.inputMissing) check(resolver.inputClosed)
        if (failure == "read") check(result.rejected === resolver.readError)
        if (failure == "close") check(result.rejected === resolver.inputCloseError)
      } finally {
        Build.VERSION.SDK_INT = 29
        check(temporary.parentFile.canonicalFile == File(System.getProperty("java.io.tmpdir")).canonicalFile)
        check(temporary.name.startsWith("islemind-downloads-legacy-"))
        check(temporary.deleteRecursively())
      }
    }
  }
  test("legacy publication preserves an existing export with the same name") {
    val temporary = Files.createTempDirectory("islemind-downloads-legacy-").toFile()
    try {
      Environment.directory = temporary
      Build.VERSION.SDK_INT = 28
      val file = File(temporary, "islemind-export-test.json")
      val existing = "{\"previous\":true}".toByteArray()
      file.writeBytes(existing)
      val context = FixtureContext()
      val result = publish(context)
      check(result.resolved == null && result.code == "android_device_publish_failed")
      check(file.readBytes().contentEquals(existing))
      check(context.broadcasts.isEmpty())
    } finally {
      Build.VERSION.SDK_INT = 29
      check(temporary.parentFile.canonicalFile == File(System.getProperty("java.io.tmpdir")).canonicalFile)
      check(temporary.name.startsWith("islemind-downloads-legacy-"))
      check(temporary.deleteRecursively())
    }
  }
  failures.forEach { println("FAILED $it") }
  check(failures.isEmpty()) { "Downloads publication: ${failures.size} failed, $passed passed" }
  println("Android Downloads publication: $passed cases passed (ContentResolver stubbed)")
}
