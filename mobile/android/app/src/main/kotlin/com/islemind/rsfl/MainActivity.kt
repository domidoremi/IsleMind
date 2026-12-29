package com.islemind.rsfl

import android.content.Intent
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.StandardMethodCodec
import java.io.File

class MainActivity : FlutterActivity() {
    private var backups: BackupFiles? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.islemind.rsfl/storage")
            .setMethodCallHandler { call, result ->
                if (call.method == "chatDatabasePath") {
                    // Android owns the private directory; only Rust opens the database.
                    result.success(File(noBackupFilesDir, "chat.sqlite3").absolutePath)
                } else {
                    result.notImplemented()
                }
            }
        val messenger = flutterEngine.dartExecutor.binaryMessenger
        MethodChannel(
            messenger, "com.islemind.rsfl/appearance", StandardMethodCodec.INSTANCE,
            messenger.makeBackgroundTaskQueue(),
        ).setMethodCallHandler(AppearancePreferences(applicationContext))
        backups = BackupFiles(this).also {
            MethodChannel(messenger, "com.islemind.rsfl/backup-files").setMethodCallHandler(it)
        }
        MethodChannel(
            messenger, "com.islemind.rsfl/gateway", StandardMethodCodec.INSTANCE,
            messenger.makeBackgroundTaskQueue(),
        ).setMethodCallHandler(GatewayCredentialStore(noBackupFilesDir))
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        val handler = backups
        if (handler != null && handler.handles(requestCode)) {
            handler.finish(requestCode, resultCode, data)
        } else {
            super.onActivityResult(requestCode, resultCode, data)
        }
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.islemind.rsfl/appearance")
            .setMethodCallHandler(null)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.islemind.rsfl/backup-files")
            .setMethodCallHandler(null)
        backups?.close()
        backups = null
        super.cleanUpFlutterEngine(flutterEngine)
    }
}
