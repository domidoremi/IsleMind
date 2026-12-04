import { fireEvent, render } from '@testing-library/react-native'
import { Platform, StyleSheet } from 'react-native'

import { AppFontContext, AppTextThemeContext, Text, TextInput } from './AppText'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS } from '@/types/settingsContracts'

const USER_FONT = 'Selected App Font'

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'uses $family $mode body typography for unstyled text and inputs',
  async ({ family, mode }) => {
    const colors = getColors(mode, family)
    const body = colors.design!.semantic.typography.body
    const onChangeText = jest.fn()
    const screen = await render(
      <AppTextThemeContext.Provider value={{ colors, mode }}>
        <AppFontContext.Provider value={USER_FONT}>
          <Text testID="default-text">Theme body</Text>
          <TextInput testID="default-input" value="Draft" onChangeText={onChangeText}
            selection={{ start: 2, end: 2 }} />
          <Text testID="parent-text"><Text testID="nested-text">Inherited body</Text></Text>
          <Text testID="custom-text" style={{ fontSize: 19, fontFamily: 'monospace', color: '#123456' }}>
            Explicit style
          </Text>
        </AppFontContext.Provider>
      </AppTextThemeContext.Provider>,
    )

    const expectedBody = { ...body, fontFamily: USER_FONT }
    expect(StyleSheet.flatten(screen.getByTestId('default-text').props.style)).toMatchObject({
      ...expectedBody,
      color: colors.text,
    })
    expect(StyleSheet.flatten(screen.getByTestId('default-input').props.style)).toMatchObject({
      ...expectedBody,
      color: colors.text,
    })
    expect(StyleSheet.flatten(screen.getByTestId('parent-text').props.style)).toMatchObject(expectedBody)
    expect(StyleSheet.flatten(screen.getByTestId('nested-text').props.style)?.fontSize).toBeUndefined()
    expect(StyleSheet.flatten(screen.getByTestId('custom-text').props.style)).toMatchObject({
      fontSize: 19,
      fontFamily: 'monospace',
      color: '#123456',
    })

    await fireEvent.changeText(screen.getByTestId('default-input'), 'Retained draft')
    expect(onChangeText).toHaveBeenCalledWith('Retained draft')
    expect(screen.getByTestId('default-input').props.selection).toEqual({ start: 2, end: 2 })
  },
)

it('keeps the default body line box relative to the theme font on Web', async () => {
  const originalPlatform = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  try {
    const colors = getColors('light', 'animal-island-ui')
    const body = colors.design!.semantic.typography.body
    const expectedLineHeight = String(Math.max(1.5, body.lineHeight / body.fontSize))
    const screen = await render(
      <AppTextThemeContext.Provider value={{ colors, mode: 'light' }}>
        <AppFontContext.Provider value={USER_FONT}>
          <Text testID="web-text">Web body</Text>
          <TextInput testID="web-input" value="Draft" onChangeText={jest.fn()} />
        </AppFontContext.Provider>
      </AppTextThemeContext.Provider>,
    )

    expect(StyleSheet.flatten(screen.getByTestId('web-text').props.style)).toMatchObject({
      fontSize: body.fontSize,
      lineHeight: expectedLineHeight,
    })
    expect(StyleSheet.flatten(screen.getByTestId('web-input').props.style)).toMatchObject({
      fontSize: body.fontSize,
      lineHeight: expectedLineHeight,
    })
  } finally {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform })
  }
})
