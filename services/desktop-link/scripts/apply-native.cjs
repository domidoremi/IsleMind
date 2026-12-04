const { compileModsAsync } = require('@expo/config-plugins')
const plugin = require('../../../plugins/android-desktop-link/withAndroidDesktopLink')
compileModsAsync(plugin({ name: 'IsleMind', slug: 'islemind', android: { package: 'com.islemind.app' } }), {
  projectRoot: process.cwd(), platforms: ['android'], assertMissingModProviders: true,
}).then(() => console.log('Desktop-link config plugin applied.')).catch(error => { console.error(error); process.exitCode = 1 })
