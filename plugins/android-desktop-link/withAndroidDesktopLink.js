const fs = require('fs')
const path = require('path')
const { withDangerousMod, withMainApplication, withAppBuildGradle } = require('@expo/config-plugins')

const files = ['DesktopLinkNative.kt', 'DesktopLinkKeyStore.kt', 'AndroidDesktopLinkModule.kt', 'AndroidDesktopLinkPackage.kt']
module.exports = function withAndroidDesktopLink(config) {
  if (config.android?.package !== 'com.islemind.app') throw new Error('Desktop link JNI is built for com.islemind.app.')
  config = withMainApplication(config, mod => {
    const registration = 'add(AndroidDesktopLinkPackage())'
    if (!mod.modResults.contents.includes(registration)) {
      const anchor = 'PackageList(this).packages.apply {'
      if (!mod.modResults.contents.includes(anchor)) throw new Error('Desktop link package registration anchor is missing.')
      mod.modResults.contents = mod.modResults.contents.replace(anchor, `${anchor}\n                ${registration}`)
    }
    return mod
  })
  config = withAppBuildGradle(config, mod => {
    const dependency = 'implementation("com.journeyapps:zxing-android-embedded:4.3.0")'
    if (!mod.modResults.contents.includes(dependency)) {
      if (!mod.modResults.contents.includes('dependencies {')) throw new Error('Android dependency anchor is missing.')
      mod.modResults.contents = mod.modResults.contents.replace('dependencies {', `dependencies {\n    ${dependency}`)
    }
    return mod
  })
  return withDangerousMod(config, ['android', mod => {
    const nativeRoot = path.join(__dirname, 'jniLibs')
    const abis = ['arm64-v8a', 'x86_64']
    // Admission is explicit in app.config.js. An admitted build must have the
    // complete native input set before writing any generated Android files.
    for (const abi of abis) {
      const library = path.join(nativeRoot, abi, 'libdesktop_link_android.so')
      if (!fs.existsSync(library)) throw new Error(`Desktop link ${abi} library missing; run desktop-link Android build first.`)
    }
    const target = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'java', 'com', 'islemind', 'app')
    fs.mkdirSync(target, { recursive: true })
    for (const file of files) fs.copyFileSync(path.join(__dirname, file), path.join(target, file))
    for (const abi of abis) {
      const library = path.join(nativeRoot, abi, 'libdesktop_link_android.so')
      const output = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'jniLibs', abi)
      fs.mkdirSync(output, { recursive: true }); fs.copyFileSync(library, path.join(output, 'libdesktop_link_android.so'))
    }
    return mod
  }])
}
