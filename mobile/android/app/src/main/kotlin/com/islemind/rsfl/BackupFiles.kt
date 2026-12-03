package com.islemind.rsfl

import android.app.Activity
import android.content.Intent
import android.net.Uri
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

/** SAF grants access only to the document the user picks. No path resolution,
 * persistent permission, storage permission or background retry is needed. */
internal class BackupFiles(private val activity: Activity) : MethodChannel.MethodCallHandler {
    private companion object {
        const val OPEN = 0x4951
        const val CREATE = 0x4952
        const val TEXT = 0x4953
        const val CREATE_TEXT = 0x4954
        const val OPEN_DEFINITION = 0x4955
        const val CREATE_DOCUMENT = 0x4956
        const val MAX_BYTES = 16 * 1024 * 1024
        const val MAX_TEXT = 512 * 1024
        const val MAX_DEFINITION = 64 * 1024
    }
    private data class Request(val code: Int, val result: MethodChannel.Result, val bytes: ByteArray?)
    private class TooLarge : Exception()
    private val io = Executors.newSingleThreadExecutor()
    private val resolver = activity.applicationContext.contentResolver
    // Only accessed on the platform thread, including the completion after I/O.
    private var pending: Request? = null

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        val code = when (call.method) {
            "openBackup" -> OPEN
            "openAgentDefinition", "openSkillDefinition" -> OPEN_DEFINITION
            "openText" -> TEXT
            "saveText" -> CREATE_TEXT
            "saveBackup" -> CREATE
            "saveDocumentBackup" -> CREATE_DOCUMENT
            else -> { result.notImplemented(); return }
        }
        if (pending != null) {
            result.error("busy", "已有文件操作正在进行。", null)
            return
        }
        val creating = isCreate(code)
        val bytes = if (creating) call.arguments as? ByteArray else null
        // The text file may also contain a short title header before the body.
        val limit = if (code == CREATE_TEXT) MAX_TEXT + 1024 else MAX_BYTES
        if (creating && (bytes == null || bytes.isEmpty() || bytes.size > limit)) {
            result.error("file_size", "所选内容为空或超过文件大小限制。", null)
            return
        }
        val intent = Intent(if (creating) Intent.ACTION_CREATE_DOCUMENT else Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
        if (code == TEXT) {
            intent.type = "text/*"
        } else if (code == OPEN || code == OPEN_DEFINITION) {
            intent.type = "*/*"
            intent.putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("application/json", "text/plain", "application/octet-stream"))
        } else if (code == CREATE_TEXT) {
            intent.type = "text/plain"
            intent.putExtra(Intent.EXTRA_TITLE, "IsleMind-note.txt")
        } else {
            intent.type = "application/json"
            intent.putExtra(
                Intent.EXTRA_TITLE,
                if (code == CREATE_DOCUMENT) "IsleMind-RS-document.json" else "IsleMind-RS-chats.json",
            )
        }
        pending = Request(code, result, bytes)
        try {
            activity.startActivityForResult(intent, code)
        } catch (_: RuntimeException) {
            pending = null
            result.error("picker", "无法打开系统文件选择器。", null)
        }
    }

    private fun isCreate(code: Int) = code == CREATE || code == CREATE_TEXT || code == CREATE_DOCUMENT

    fun handles(code: Int) = code == OPEN || code == OPEN_DEFINITION || code == TEXT || isCreate(code)

    fun finish(code: Int, status: Int, data: Intent?) {
        val request = pending ?: return // Process/activity recreation never resumes a write.
        if (request.code != code) return
        if (status == Activity.RESULT_CANCELED) {
            pending = null
            request.result.success(if (isCreate(code)) false else null)
            return
        }
        val uri: Uri? = data?.data
        if (status != Activity.RESULT_OK || uri == null || uri.scheme != "content") {
            pending = null
            request.result.error("picker", "未获得所选文件的访问权限。", null)
            return
        }
        io.execute {
            val outcome = runCatching {
                if (!isCreate(code)) {
                    val max = when (request.code) {
                        OPEN_DEFINITION -> MAX_DEFINITION
                        TEXT -> MAX_TEXT
                        else -> MAX_BYTES
                    }
                    val input = resolver.openInputStream(uri) ?: throw java.io.IOException()
                    input.use {
                        val sink = ByteArrayOutputStream()
                        val buffer = ByteArray(32 * 1024)
                        while (true) {
                            val n = it.read(buffer)
                            if (n < 0) break
                            if (n == 0) throw java.io.IOException()
                            if (n > max - sink.size()) throw TooLarge()
                            sink.write(buffer, 0, n)
                        }
                        sink.toByteArray()
                    }
                } else {
                    val output = resolver.openOutputStream(uri, "wt") ?: throw java.io.IOException()
                    output.use { it.write(checkNotNull(request.bytes)); it.flush() }
                    true
                }
            }
            activity.runOnUiThread {
                if (pending !== request) return@runOnUiThread
                pending = null
                outcome.fold(
                    onSuccess = request.result::success,
                    onFailure = {
                        val reason = when {
                            it is TooLarge -> "backup_size"
                            isCreate(code) -> "write_unconfirmed"
                            else -> "read_failed"
                        }
                        request.result.error(reason, null, null)
                    },
                )
            }
        }
    }

    fun close() {
        pending = null
        io.shutdown()
    }
}
