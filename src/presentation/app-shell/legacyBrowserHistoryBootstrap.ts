import { startLegacyBrowserHistory } from './legacyBrowserHistory'

// Install before Expo can handle popstate and unmount the guarded screen.
if (typeof window !== 'undefined') startLegacyBrowserHistory(window)
