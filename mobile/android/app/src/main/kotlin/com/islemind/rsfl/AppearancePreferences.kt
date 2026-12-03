package com.islemind.rsfl

import android.content.Context
import android.provider.Settings
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel

/** A single local UI preference. No model, credential or chat data is stored here. */
internal class AppearancePreferences(context: Context) : MethodChannel.MethodCallHandler {
    private val app = context.applicationContext
    private val shape = Regex("(minimal|glass)/(system|light|dark)/(normal|opaque)")

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        if (call.method == "readHighContrastText") {
            // The legacy text switch is separate from Flutter's UiModeManager contrast signal.
            val enabled = try {
                Settings.Secure.getInt(app.contentResolver, "high_text_contrast_enabled", 0) == 1
            } catch (_: SecurityException) {
                false
            }
            result.success(enabled)
            return
        }
        if (call.method != "read" && call.method != "write") {
            result.notImplemented()
            return
        }
        try {
            // This handler runs on a serial background task queue; commit()
            // acknowledges the user's choice only after persistence succeeds.
            val prefs = app.getSharedPreferences("islemind_appearance", Context.MODE_PRIVATE)
            if (call.method == "read") {
                result.success(prefs.getString("choice", null))
            } else {
                val choice = call.arguments as? String
                if (choice == null || !shape.matches(choice)) {
                    result.error("appearance_invalid", "Invalid preference", null)
                } else if (!prefs.edit().putString("choice", choice).commit()) {
                    result.error("appearance_unavailable", "Preference not saved", null)
                } else {
                    result.success(null)
                }
            }
        } catch (_: RuntimeException) {
            result.error("appearance_unavailable", "Preference unavailable", null)
        }
    }
}
