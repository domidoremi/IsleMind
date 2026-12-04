import { fireEvent, render } from '@testing-library/react-native'
import { Platform } from 'react-native'
import { ProviderModelSelectionRow } from './ProviderModelSelectionRow'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))

it('toggles a Web model checkbox once with Space and ignores repeat and disabled presses', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const onPress = jest.fn()
  const preventDefault = jest.fn()
  const stopPropagation = jest.fn()
  const row = (disabled: boolean) => <ProviderModelSelectionRow model="model-id" label="Model" selected disabled={disabled} onPress={onPress} />
  try {
    const screen = await render(row(false))
    try {
      const checkbox = () => screen.getByRole('checkbox', { name: /model-id$/, checked: true })
      const space = { key: ' ', preventDefault, stopPropagation }
      await fireEvent(checkbox(), 'keyDown', space)
      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(stopPropagation).toHaveBeenCalledTimes(1)
      expect(onPress).toHaveBeenCalledTimes(1)
      await fireEvent(checkbox(), 'keyDown', { ...space, repeat: true })
      await screen.rerender(row(true))
      await fireEvent(checkbox(), 'keyDown', space)
      expect(onPress).toHaveBeenCalledTimes(1)
    } finally { await screen.unmount() }
  } finally { platform.restore() }
})
