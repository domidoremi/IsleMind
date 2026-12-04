import { render } from '@testing-library/react-native'
import { TextInput } from 'react-native'
import { Card as NativeCard } from 'animal-island-ui-rn'

import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { getColors } from '@/theme/colors'
import { IsleCard } from './IsleKit'
import { IsleThemeProvider } from './IsleThemeProvider'
import { IslePanel } from './Panel'
import { ThemeExpressionSurface } from './ThemeExpressionSurface'

jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))

function setTheme(mode: 'light' | 'dark') {
  const colors = getColors(mode, 'animal-island-ui')
  jest.mocked(useAppTheme).mockReturnValue({
    colors, design: colors.design!, canonicalThemeId: 'animal-island-ui', mode, themeMode: mode,
    isDark: mode === 'dark', isLiquidGlass: false, isAnimalIsland: true,
  } as ReturnType<typeof useAppTheme>)
  return colors
}

it('detects a real component-library dot pattern', async () => {
  setTheme('light')
  const screen = await render(<IsleThemeProvider><NativeCard pattern="default" /></IsleThemeProvider>)

  expect(screen.container.queryAll(node => node.type === 'RNSVGPattern')).toHaveLength(2)
})

it.each(['card', 'panel', 'workspace', 'message'] as const)(
  'keeps the island %s surface free of repeating patterns through a mode change',
  async surface => {
    const tree = (mode: 'light' | 'dark') => {
      const colors = setTheme(mode)
      const content = <TextInput testID="kept-input" value="Unsent draft" selection={{ start: 3, end: 7 }} />
      return <IsleThemeProvider>{
        surface === 'card' ? <IsleCard>{content}</IsleCard>
          : surface === 'panel' ? <IslePanel>{content}</IslePanel>
            : surface === 'workspace' ? <WorkspaceSurface role="support">{content}</WorkspaceSurface>
              : <ThemeExpressionSurface family="animal-island-ui" colors={colors} kind="message">{content}</ThemeExpressionSurface>
      }</IsleThemeProvider>
    }
    const screen = await render(tree('light'))
    const input = screen.getByTestId('kept-input')

    for (const mode of ['light', 'dark', 'light'] as const) {
      await screen.rerender(tree(mode))
      expect(screen.container.queryAll(node => node.type === 'RNSVGPattern')).toHaveLength(0)
      expect(screen.getByTestId('kept-input')).toBe(input)
      expect(input.props.value).toBe('Unsent draft')
      expect(input.props.selection).toEqual({ start: 3, end: 7 })
    }
  },
)
