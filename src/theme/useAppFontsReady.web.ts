import { Asset } from 'expo-asset'
import { appFontAssets } from './appFontAssets'

// Register Metro's exported asset URLs without loading the faces. The browser
// fetches them as matching text appears and displays fallback text meanwhile.
if (typeof document !== 'undefined' && typeof FontFace !== 'undefined' && document.fonts) {
  for (const [family, moduleId] of Object.entries(appFontAssets)) {
    const url = Asset.fromModule(moduleId).uri
    document.fonts.add(new FontFace(family, `url(${JSON.stringify(url)})`, { display: 'swap' }))
  }
}

export function useAppFontsReady(): boolean {
  return true
}
