package com.islemind.app

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

class AndroidDesktopLinkPackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
    if (name == AndroidDesktopLinkModule.NAME) AndroidDesktopLinkModule(reactContext) else null
  override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
    mapOf(AndroidDesktopLinkModule.NAME to ReactModuleInfo(AndroidDesktopLinkModule.NAME, AndroidDesktopLinkModule::class.java.name, false, false, false, false))
  }
}
