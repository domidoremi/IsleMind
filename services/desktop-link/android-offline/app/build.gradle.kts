plugins { id("com.android.application"); id("org.jetbrains.kotlin.android") }

android {
    namespace = "com.islemind.app"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.islemind.desktoplink.offline"
        minSdk = 28
        targetSdk = 35
        versionCode = 1
        versionName = "0.1-offline"
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    sourceSets["main"].apply {
        java.srcDir(layout.buildDirectory.dir("generated/native-owner"))
        jniLibs.srcDir("../../../../plugins/android-desktop-link/jniLibs")
    }
    packaging { jniLibs.useLegacyPackaging = false }
}
val syncNativeOwner by tasks.registering(Sync::class) {
    from("../../../../plugins/android-desktop-link") { include("DesktopLinkNative.kt", "DesktopLinkKeyStore.kt") }
    into(layout.buildDirectory.dir("generated/native-owner"))
}
tasks.named("preBuild") { dependsOn(syncNativeOwner) }
