import { NativeModules, Platform } from 'react-native'
import Constants from 'expo-constants'
import type { DesktopAction, DesktopLinkPort, DesktopNativeView } from '../nativeContracts'

interface NativeModule {
  availability(): Promise<boolean>
  scanPairing(): Promise<string>
  execute(intent: string): Promise<string>
}
function native(): NativeModule {
  if (Constants.expoConfig?.extra?.desktopLinkEnabled !== true) {
    throw new Error('Desktop link is disabled in this build.')
  }
  const module = Platform.OS === 'android' ? NativeModules.AndroidDesktopLink as NativeModule | undefined : undefined
  if (!module) throw new Error('Desktop Agent native module is unavailable.')
  return module
}
// TypeScript carries display data and closed intents. It never decodes wire frames,
// creates command IDs/digests, validates receipts, or opens a database.
export const desktopLinkNative: DesktopLinkPort = {
  async available() {
    try { return await native().availability() } catch { return false }
  },
  scanPairing: () => native().scanPairing(),
  async execute(action: DesktopAction): Promise<unknown> {
    return JSON.parse(await native().execute(JSON.stringify(action))) as unknown
  },
  async state(): Promise<DesktopNativeView> {
    return JSON.parse(await native().execute('{"type":"state"}')) as DesktopNativeView
  },
}
