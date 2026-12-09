import { useSyncExternalStore } from 'react'
import { Appearance } from 'react-native'

const listeners = new Set<() => void>()
let appearanceSubscription: ReturnType<typeof Appearance.addChangeListener> | undefined

function subscribe(onChange: () => void) {
  listeners.add(onChange)
  if (listeners.size === 1) {
    appearanceSubscription = Appearance.addChangeListener(() => {
      for (const listener of listeners) listener()
    })
  }
  return () => {
    listeners.delete(onChange)
    if (listeners.size > 0) return
    appearanceSubscription?.remove()
    appearanceSubscription = undefined
  }
}

function readColorScheme(): 'light' | 'dark' | null {
  const scheme = Appearance.getColorScheme()
  return scheme === 'light' || scheme === 'dark' ? scheme : null
}

function serverColorScheme() {
  return null
}

/** One shared subscription and fresh snapshots keep nested theme consumers in sync. */
export function useSystemColorScheme() {
  return useSyncExternalStore(subscribe, readColorScheme, serverColorScheme)
}
