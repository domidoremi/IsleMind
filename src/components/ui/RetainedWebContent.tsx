import { Suspense, type ReactNode } from 'react'
import { Platform } from 'react-native'

const hiddenContent = new Promise<void>(() => {})

function RetainedContent({ active, children }: { active: boolean; children: ReactNode }) {
  // Web stack routes use display:none. A measuring list must not commit zero
  // layouts or render its whole dataset while its route is hidden. Suspense
  // retains the mounted tree and applies the latest props when it is revealed.
  if (Platform.OS === 'web' && !active) throw hiddenContent
  return children
}

/** Pause only presentation work; execution and input owners stay outside. */
export function RetainedWebContent({ active, children }: { active: boolean; children: ReactNode }) {
  return <Suspense fallback={null}><RetainedContent active={active}>{children}</RetainedContent></Suspense>
}
