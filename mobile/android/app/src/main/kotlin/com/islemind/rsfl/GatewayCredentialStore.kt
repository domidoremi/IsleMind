package com.islemind.rsfl

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.DataInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.URI
import java.security.KeyStore
import java.security.MessageDigest
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val MAX_KEY_BYTES = 8192
private const val IV_BYTES = 12
private const val TAG_BYTES = 16
private val MAGIC = byteArrayOf(0x49, 0x47, 0x4b, 1)
private val CREDENTIAL_SLOT = Regex("key-[0-9a-f]{32}")
private class InvalidGatewayInput : Exception()

/** Keep endpoint paths and nondefault ports distinct, even on the same host. */
internal fun credentialBaseUrl(input: String): String {
    if (input.length !in 1..4096) throw InvalidGatewayInput()
    val uri = try { URI(input) } catch (_: java.net.URISyntaxException) { throw InvalidGatewayInput() }
    val scheme = uri.scheme?.lowercase(Locale.ROOT)
    val host = uri.host?.lowercase(Locale.ROOT) ?: throw InvalidGatewayInput()
    if (scheme !in setOf("http", "https") || uri.rawUserInfo != null || uri.rawQuery != null ||
        uri.rawFragment != null || '%' in host || uri.rawAuthority.endsWith(':') ||
        (uri.port != -1 && uri.port !in 1..65535)
    ) throw InvalidGatewayInput()
    val path = uri.rawPath.orEmpty()
    // Do not reinterpret a path separator or collapse it across credential scopes.
    if ("//" in path || path.any { it.code !in 0x21..0x7e } ||
        path.contains(Regex("%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)", RegexOption.IGNORE_CASE)) ||
        path.split('/').any { it.replace("%2e", ".", ignoreCase = true) in setOf(".", "..") }
    ) throw InvalidGatewayInput()
    val port = when (uri.port) {
        -1, if (scheme == "https") 443 else 80 -> ""
        else -> ":${uri.port}"
    }
    val authority = if (':' in host && !host.startsWith('[')) "[$host]" else host
    return "$scheme://$authority$port${path.removeSuffix("/")}"
}

internal class GatewayCredentialStore(private val directory: File) : MethodChannel.MethodCallHandler {
    // Multiple Flutter engines in the same process share the private directory and Keystore.
    private companion object { val lock = Any() }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        if (call.method !in setOf("hasKey", "loadKey", "saveKey", "removeKey")) {
            result.notImplemented()
            return
        }
        try {
            val args = call.arguments as? Map<*, *> ?: throw InvalidGatewayInput()
            val base = credentialBaseUrl(args["baseUrl"] as? String ?: throw InvalidGatewayInput())
            val slot = when (val value = args["credentialSlot"]) {
                null -> null
                is String -> value.takeIf(CREDENTIAL_SLOT::matches) ?: throw InvalidGatewayInput()
                else -> throw InvalidGatewayInput()
            }
            val value: Any? = synchronized(lock) {
                val entry = Entry(base, slot, directory)
                when (call.method) {
                    "hasKey" -> entry.hasKey()
                    "loadKey" -> entry.load()
                    "saveKey" -> { entry.save(args["key"] as? String ?: throw InvalidGatewayInput()); null }
                    else -> { entry.remove(); null }
                }
            }
            result.success(value)
        } catch (_: InvalidGatewayInput) {
            result.error("invalid_gateway_input", "网关地址或访问密钥无效。", null)
        } catch (_: Exception) {
            // Do not leak the key, URL, private path or exception details across the channel.
            result.error("gateway_credentials_unavailable", "无法安全访问该网关的本机凭据。", null)
        }
    }

    private class Entry(base: String, private val slot: String?, dir: File) {
        // Preserve the legacy filename, Keystore alias and AAD when no slot is supplied.
        private val scope = (if (slot == null) base else "islemind.gateway-slot\u0000$base\u0000$slot")
            .toByteArray(Charsets.UTF_8)
        private val id = MessageDigest.getInstance("SHA-256").digest(scope).joinToString("") {
            "%02x".format(Locale.ROOT, it.toInt() and 0xff)
        }
        private val alias = "com.islemind.rsfl.gateway.$id"
        private val target = File(dir, "gateway-$id.bin")
        private val pending = File(dir, "gateway-$id.pending")
        private val store by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }

        fun hasKey(): Boolean {
            readRecord() ?: return false
            check(store.isKeyEntry(alias))
            return true // Presence only. Authentication of the GCM tag happens at load.
        }

        fun load(): String? {
            val record = readRecord() ?: run {
                check(slot == null) // A missing named slot must not become an anonymous request.
                return null
            }
            val plain = decrypt(record, existingKey())
            return try { plain.toString(Charsets.US_ASCII) } finally { plain.fill(0) }
        }

        fun save(value: String) {
            if (value.length !in 1..MAX_KEY_BYTES || value.any { it.code !in 0x21..0x7e }) {
                throw InvalidGatewayInput()
            }
            val previous = readRecord()
            // Changing credentials requires a new slot ID so Rust can invalidate old dispatches.
            check(slot == null || previous == null)
            val key = if (previous != null || store.containsAlias(alias)) existingKey() else createKey()
            // An unreadable or incompatible record must survive a failed replacement.
            if (previous != null) decrypt(previous, key).fill(0)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key) // The Keystore chooses a fresh random IV.
            cipher.updateAAD(scope)
            val plain = value.toByteArray(Charsets.US_ASCII)
            val ciphertext = try { cipher.doFinal(plain) } finally { plain.fill(0) }
            check(cipher.iv.size == IV_BYTES)
            unlinkIfPresent(pending)
            check(pending.createNewFile())
            try {
                FileOutputStream(pending).use {
                    it.write(MAGIC)
                    it.write(cipher.iv)
                    it.write(ciphertext)
                    it.fd.sync()
                }
                Os.rename(pending.absolutePath, target.absolutePath) // Same directory; atomic replacement.
            } finally {
                if (pending.exists()) pending.delete() // Only uncommitted ciphertext.
            }
        }

        fun remove() {
            unlinkIfPresent(pending)
            unlinkIfPresent(target) // Do not retire the key while a failed unlink leaves the file in place.
            if (store.containsAlias(alias)) store.deleteEntry(alias)
        }

        private fun unlinkIfPresent(file: File) {
            try {
                check(OsConstants.S_ISREG(Os.lstat(file.absolutePath).st_mode))
                Os.remove(file.absolutePath)
            } catch (e: ErrnoException) { if (e.errno != OsConstants.ENOENT) throw e }
        }

        private fun readRecord(): ByteArray? {
            val stat = try { Os.lstat(target.absolutePath) }
            catch (e: ErrnoException) { if (e.errno == OsConstants.ENOENT) return null else throw e }
            val overhead = MAGIC.size + IV_BYTES + TAG_BYTES
            check(OsConstants.S_ISREG(stat.st_mode) && stat.st_size in (overhead + 1L)..(overhead + MAX_KEY_BYTES).toLong())
            val bytes = ByteArray(stat.st_size.toInt())
            DataInputStream(target.inputStream()).use { it.readFully(bytes); check(it.read() == -1) }
            check(MAGIC.indices.all { bytes[it] == MAGIC[it] })
            return bytes
        }

        private fun existingKey(): SecretKey = store.getKey(alias, null) as? SecretKey
            ?: throw IllegalStateException("Gateway wrapping key unavailable")

        private fun createKey(): SecretKey {
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            generator.init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            return generator.generateKey()
        }

        private fun decrypt(record: ByteArray, key: SecretKey): ByteArray {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BYTES * 8, record, MAGIC.size, IV_BYTES))
            cipher.updateAAD(scope)
            val offset = MAGIC.size + IV_BYTES
            val plain = cipher.doFinal(record, offset, record.size - offset)
            if (!plain.all { it.toInt() in 0x21..0x7e }) {
                plain.fill(0)
                throw IllegalStateException("Incompatible gateway credential")
            }
            return plain
        }
    }
}
