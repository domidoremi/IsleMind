import { render } from '@testing-library/react-native'
import { StyleSheet } from 'react-native'

import { AppFontContext } from '@/components/ui/AppText'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { IsleDisclosure } from './Primitives'

jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: jest.fn(() => 'none') }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({
  MotiView: require('react-native').View,
  AnimatePresence: require('react').Fragment,
}))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))

const USER_FONT = 'User Selected Font'

function setTheme(family: CanonicalThemeId, mode: 'light' | 'dark') {
  const colors = getColors(mode, family)
  jest.mocked(useAppTheme).mockReturnValue({
    colors,
    design: colors.design!,
    canonicalThemeId: family,
    mode,
    themeMode: mode,
    themeAccent: undefined,
    isDark: mode === 'dark',
    isMinimal: family === 'minimal',
    isMonet: family === 'monet',
    isMaterial: family === 'material',
    isLiquidGlass: family === 'liquid-glass',
    isAnimalIsland: family === 'animal-island-ui',
  } as ReturnType<typeof useAppTheme>)
}

beforeEach(() => {
  jest.mocked(useMotionPreference).mockReturnValue('none')
})

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'uses $family $mode semantic disclosure typography and keeps the selected font',
  async ({ family, mode }) => {
    setTheme(family, mode)
    const colors = getColors(mode, family)
    const typography = colors.design!.semantic.typography
    const tree = (expanded: boolean) => <AppFontContext.Provider value={USER_FONT}>
      <IsleDisclosure title="Runtime details" summary="Diagnostics ready" expanded={expanded} onPress={jest.fn()} />
    </AppFontContext.Provider>

    const screen = await render(tree(false))
    expect(StyleSheet.flatten(screen.getByText('Runtime details').props.style)).toMatchObject({
      ...typography.label,
      fontFamily: USER_FONT,
      color: colors.text,
    })
    expect(StyleSheet.flatten(screen.getByText('Diagnostics ready').props.style)).toMatchObject({
      ...typography.caption,
      fontFamily: USER_FONT,
      color: colors.textTertiary,
    })

    await screen.rerender(tree(true))
    expect(StyleSheet.flatten(screen.getByText('Diagnostics ready').props.style)).toMatchObject({
      ...typography.body,
      fontFamily: USER_FONT,
      color: colors.textSecondary,
    })
  },
)
