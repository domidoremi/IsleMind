import { createContext, useContext, useEffect, useState } from 'react'
import { Keyboard, Platform, type KeyboardMetrics } from 'react-native'

/** Native chat chrome shares the same corrected IME inset as the composer. */
export const CompactKeyboardEditingContext = createContext<boolean | undefined>(undefined)

/** A landscape IME may leave less room than separate header and composer rows. */
export function useCompactKeyboardEditing() {
  const corrected = useContext(CompactKeyboardEditingContext)
  const [compact, setCompact] = useState(false)
  useEffect(() => {
    if (corrected !== undefined || Platform.OS === 'web') return
    const apply = (metrics?: KeyboardMetrics) => setCompact(Boolean(metrics && metrics.height > 0 && metrics.screenY > 0 && metrics.screenY < 240))
    const shown = Keyboard.addListener('keyboardDidShow', event => apply(event.endCoordinates))
    const hidden = Keyboard.addListener('keyboardDidHide', () => apply())
    apply(Keyboard.metrics())
    return () => { shown.remove(); hidden.remove() }
  }, [corrected])
  return corrected ?? compact
}
