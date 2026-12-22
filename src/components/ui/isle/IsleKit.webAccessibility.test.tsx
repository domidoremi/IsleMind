import type { ReactNode } from 'react'
import { useAppTheme } from '@/hooks/useAppTheme'
import { getColors } from '@/theme/colors'
import { IsleButton } from './Controls'
import { IsleThemeProvider } from './IsleThemeProvider'
import { IsleSwitch, IsleToggle } from './Primitives'

const { renderToStaticMarkup }: { renderToStaticMarkup: (node: ReactNode) => string } = require('react-dom/server')

jest.mock('react-native', () => require('react-native-web'))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: () => false }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn() }))
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  Easing: require('react-native').Easing,
  default: { createAnimatedComponent: (component: unknown) => component },
  useSharedValue: (value: number) => require('react').useRef({ value }).current,
  useAnimatedStyle: (worklet: () => unknown) => worklet(),
  cancelAnimation: jest.fn(),
}))

function markup(child: ReactNode) {
  const family = 'animal-island-ui'
  const colors = getColors('light', family)
  jest.mocked(useAppTheme).mockReturnValue({ colors, design: colors.design, canonicalThemeId: family, mode: 'light' } as ReturnType<typeof useAppTheme>)
  return renderToStaticMarkup(<IsleThemeProvider>{child}</IsleThemeProvider>)
}

it.each([false, true])('exposes expanded=%s on the island disclosure button', expanded => {
  const html = markup(<IsleButton label="Choose a model" accessibilityState={{ expanded }} />)
  expect(html).toContain('role="button"')
  expect(html).toContain('aria-label="Choose a model"')
  expect(html).toContain(`aria-expanded="${expanded}"`)
})

it('keeps a single named switch for an entire island toggle row', () => {
  const html = markup(<IsleToggle title="Continue in background" active onPress={jest.fn()} />)
  expect(html.match(/role="switch"/g)).toHaveLength(1)
  expect(html).toContain('aria-label="Continue in background"')
  expect(html).toContain('aria-checked="true"')
})

it('keeps standalone island switches interactive and decorative ones out of the input order', () => {
  expect(markup(<IsleSwitch active />)).not.toContain('role="switch"')
  expect(markup(<IsleSwitch active onChange={jest.fn()} />)).toContain('role="switch"')
})
