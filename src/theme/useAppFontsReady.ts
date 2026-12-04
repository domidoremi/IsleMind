import { useFonts } from 'expo-font'
import { appFontAssets } from './appFontAssets'

export function useAppFontsReady(): boolean {
  const [loaded, error] = useFonts(appFontAssets)
  return loaded || Boolean(error)
}
