import { useSyncExternalStore } from 'react'
import { AccessibilityInfo, Platform } from 'react-native'

interface ThemeMediaQueryList {
  matches: boolean
  addEventListener?: (type: 'change', listener: () => void) => void
  removeEventListener?: (type: 'change', listener: () => void) => void
  addListener?: (listener: () => void) => void
  removeListener?: (listener: () => void) => void
}

type ThemeWindow = {
  matchMedia?: (query: string) => ThemeMediaQueryList
}

const TRANSPARENCY_FALLBACK_QUERIES = [
  '(prefers-reduced-transparency: reduce)',
  '(forced-colors: active)',
  '(prefers-contrast: more)',
] as const

const listeners = new Set<() => void>()
let currentReduced = defaultTransparencyPreference()
let webQueries: ThemeMediaQueryList[] | undefined
let releaseSubscription: (() => void) | undefined
let subscriptionEpoch = 0

export function useTransparencyPreference(): boolean {
  return useSyncExternalStore(subscribe, readTransparencyPreference, defaultTransparencyPreference)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) startSubscription()
  let subscribed = true
  return () => {
    if (!subscribed) return
    subscribed = false
    listeners.delete(listener)
    if (listeners.size > 0) return
    subscriptionEpoch++
    releaseSubscription?.()
    releaseSubscription = undefined
    webQueries = undefined
    currentReduced = defaultTransparencyPreference()
  }
}

function readTransparencyPreference(): boolean {
  if (Platform.OS !== 'web') return currentReduced
  const queries = readWebQueries()
  return queries ? queries.some(query => query.matches) : true
}

function readWebQueries(): ThemeMediaQueryList[] | undefined {
  if (webQueries) return webQueries
  const themeWindow = resolveThemeWindow()
  const matchMedia = themeWindow?.matchMedia
  if (matchMedia) {
    webQueries = TRANSPARENCY_FALLBACK_QUERIES.map(query => matchMedia.call(themeWindow, query))
  }
  return webQueries
}

function defaultTransparencyPreference(): boolean {
  return Platform.OS !== 'android'
}

/** Retained screens share one OS query and subscription for their material policy. */
function startSubscription() {
  const epoch = ++subscriptionEpoch
  const update = (reduced: boolean) => {
    if (epoch !== subscriptionEpoch || listeners.size === 0) return
    currentReduced = reduced
    for (const listener of listeners) listener()
  }
  if (Platform.OS === 'ios') {
    let eventSeen = false
    const subscription = AccessibilityInfo.addEventListener('reduceTransparencyChanged', enabled => {
      eventSeen = true
      update(enabled)
    })
    releaseSubscription = () => subscription.remove()
    void AccessibilityInfo.isReduceTransparencyEnabled()
      .then(enabled => { if (!eventSeen) update(enabled) })
      .catch(() => undefined)
    return
  }
  const queries = Platform.OS === 'web' ? readWebQueries() : undefined
  if (!queries) {
    update(defaultTransparencyPreference())
    return
  }
  const changed = () => update(queries.some(query => query.matches))
  for (const query of queries) {
    if (query.addEventListener) query.addEventListener('change', changed)
    else query.addListener?.(changed)
  }
  releaseSubscription = () => {
    for (const query of queries) {
      if (query.removeEventListener) query.removeEventListener('change', changed)
      else query.removeListener?.(changed)
    }
  }
  changed()
}

function resolveThemeWindow(): ThemeWindow | undefined {
  return (globalThis as typeof globalThis & { window?: ThemeWindow }).window
}
