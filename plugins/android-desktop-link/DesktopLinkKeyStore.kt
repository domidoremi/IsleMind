package com.islemind.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal object DesktopLinkKeyStore {
  private const val ALIAS = "islemind.desktop-link.wrap.v1"
  @Synchronized fun open(context: Context, directoryName: String = "desktop-link-v1"): Long {
    check(DesktopLinkNative.available) { "Remote native library is unavailable for this ABI." }
    check(directoryName.matches(Regex("[a-zA-Z0-9-]{1,80}")))
    val directory = File(context.noBackupFilesDir, directoryName).apply { check(mkdirs() || isDirectory) }
    val wrapped = AtomicFile(File(directory, "keys.keystore"))
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val hasRecord = wrapped.baseFile.isFile || File(directory, "keys.keystore.bak").isFile
    val hasDatabase = File(directory, "control.db").exists() || File(directory, "events.db").exists()
    check(hasRecord || !hasDatabase) { "Remote database exists without its key record." }
    check(!hasRecord || keyStore.containsAlias(ALIAS)) { "Remote wrapping key is missing." }
    val key = if (keyStore.containsAlias(ALIAS)) keyStore.getKey(ALIAS, null) as SecretKey else {
      KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
        init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
          .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
          .setKeySize(256).setRandomizedEncryptionRequired(true).build())
      }.generateKey()
    }
    val record = if (hasRecord) {
      val encrypted = wrapped.openRead().use { it.readBytes() }
      check(encrypted.size == 156) { "Invalid remote key record." }
      Cipher.getInstance("AES/GCM/NoPadding").run {
        init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, encrypted.copyOfRange(0, 12)))
        doFinal(encrypted, 12, encrypted.size - 12)
      }
    } else {
      DesktopLinkNative.nativeGenerateRecord().also { plaintext ->
        try {
          val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
          check(cipher.iv.size == 12)
          val encrypted = cipher.iv + cipher.doFinal(plaintext)
          val output = wrapped.startWrite()
          try { output.write(encrypted); wrapped.finishWrite(output) } catch (error: Exception) { wrapped.failWrite(output); throw error }
        } catch (error: Exception) { plaintext.fill(0); throw error }
      }
    }
    try { check(record.size == 128); return DesktopLinkNative.nativeOpen(directory.canonicalPath, record) }
    finally { record.fill(0) }
  }
}
