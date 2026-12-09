import { useEffect } from 'react'
import { AppState } from 'react-native'
import * as Network from 'expo-network'
import { modelsDevSync } from '@/bootstrap/modelsDevSync'

/** Hydrate offline, refresh only in the foreground, and retry on network recovery. */
export function useModelsDevSync(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let online = false
    let hydrated = false
    let foreground = AppState.currentState !== 'background' && AppState.currentState !== 'inactive'
    let networkRevision = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let refreshing = false
    const refresh = () => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
      if (disposed || !hydrated || !online || !foreground || refreshing) return
      refreshing = true
      void modelsDevSync.refresh(() => !disposed && online && foreground).finally(() => {
        refreshing = false
        if (disposed || !online || !foreground) return
        timer = setTimeout(refresh, Math.max(1000, modelsDevSync.nextRefreshAt() - Date.now()))
      })
    }
    const publishNetwork = (state: Network.NetworkState) => {
      if (disposed) return
      online = state.isConnected !== false && state.isInternetReachable !== false
      refresh()
    }
    // Wait for the local cache before making a network-refresh decision.
    void modelsDevSync.hydrate().then(() => { hydrated = true; refresh() })
    const revision = networkRevision
    void Network.getNetworkStateAsync().then(state => {
      if (revision === networkRevision) publishNetwork(state)
    }, () => {
      // Where the platform cannot report connectivity, let the timed request decide.
      if (!disposed && revision === networkRevision) { online = true; refresh() }
    })
    const network = Network.addNetworkStateListener(state => { networkRevision += 1; publishNetwork(state) })
    const activity = AppState.addEventListener('change', state => { foreground = state === 'active'; refresh() })
    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      network.remove()
      activity.remove()
    }
  }, [enabled])
}
