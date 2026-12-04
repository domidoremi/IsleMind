import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from 'react'
import { Dimensions, type ScaledSize } from 'react-native'

const WorkspaceViewportContext = createContext<ScaledSize | undefined>(undefined)
const ignoreWindowChanges = () => () => {}
function subscribeToWindow(notify: () => void) {
  const subscription = Dimensions.addEventListener('change', notify)
  return () => subscription.remove()
}
let previousWindow: ScaledSize | undefined
function readWindow() {
  const window = Dimensions.get('window')
  if (!previousWindow || previousWindow.width !== window.width || previousWindow.height !== window.height ||
    previousWindow.scale !== window.scale || previousWindow.fontScale !== window.fontScale) previousWindow = window
  return previousWindow
}

/** Available page canvas; modal overlays continue to use the physical window. */
export function WorkspaceViewport({ value, children }: { value: ScaledSize; children: ReactNode }) {
  return <WorkspaceViewportContext.Provider value={value}>{children}</WorkspaceViewportContext.Provider>
}
export function useWorkspaceViewport() {
  const viewport = useContext(WorkspaceViewportContext)
  const read = useCallback(() => viewport ?? readWindow(), [viewport])
  // The canvas owner already subscribes to the physical window. Its consumers
  // must not schedule another render with the previous canvas dimensions.
  return useSyncExternalStore(viewport ? ignoreWindowChanges : subscribeToWindow, read, read)
}
