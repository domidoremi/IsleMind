import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { router } from 'expo-router'
import { useSettingsStore } from '@/store/settingsStore'
import { SettingsNavigationContent } from './SettingsNavigationContent'
import type { CanonicalThemeId } from '@/types/settingsContracts'
import { Dimensions, Platform, TextInput, useWindowDimensions } from 'react-native'
import type { IsleSearchFieldProps } from '@/components/ui/isle/SearchField'
import { createSettingsSearchPersistence, SETTINGS_SEARCH_SCHEMA } from '@/modules/settings'
import {
  bindSettingsStorePersistence,
  releaseSettingsStorePersistence,
  type SettingsStorePersistence,
} from '@/presentation/features/settings/settingsStorePersistenceCommand'

const mockTranslate = (key: string, values?: { count?: number }) => {
  if (!/^taskWorkspace\.settings\.resultCount(?:One)?$/.test(key)) return key
  const en = jest.requireActual('@/i18n/resources/en.json')
  const value = key.split('.').reduce((node, part) => node?.[part], en)
  return typeof value === 'string' ? value.replace('{{count}}', String(values?.count)) : key
}
let mockState: any
let mockTheme: CanonicalThemeId = 'minimal'
let searchPersistence: SettingsStorePersistence
let savedQuery: unknown
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: jest.fn(select => select(mockState)) }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate, i18n: { language: 'en' } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', mockTheme), canonicalThemeId: mockTheme }) }))
jest.mock('@/components/ui/isle/GlassSurface', () => ({ GlassSurface: require('react-native').View }))
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({ __esModule: true, default: jest.fn(() => ({ width: 390, height: 844, fontScale: 1, scale: 1 })) }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ AnimatedNavigationTrigger: () => null }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({
  IslePressable: require('react-native').Pressable,
  IsleMotionFrame: require('react-native').View,
  IsleSearchField: ({ inputRef, onChangeText, onClear, clearAccessibilityLabel, ...props }: IsleSearchFieldProps) => {
    const React = require('react')
    const { Pressable, TextInput } = require('react-native')
    return React.createElement(React.Fragment, null,
      React.createElement(TextInput, { ...props, ref: inputRef, onChangeText }),
      props.value ? React.createElement(Pressable, {
        accessibilityRole: 'button', accessibilityLabel: clearAccessibilityLabel,
        onPress: () => { onChangeText?.(''); onClear?.() },
      }) : null)
  },
  IsleButton: ({ label, onPress }: any) => {
    const React = require('react')
    const { Pressable, Text } = require('react-native')
    return React.createElement(Pressable, { accessibilityRole: 'button', onPress }, React.createElement(Text, null, label))
  },
}))

beforeEach(() => {
  mockTheme = 'minimal'
  jest.mocked(useWindowDimensions).mockReturnValue({ width: 390, height: 844, fontScale: 1, scale: 1 })
  mockState = { providers: [], settings: { language: 'en' } }
  savedQuery = null
  searchPersistence = {
    settings: { load: async () => null, save: jest.fn() },
    providers: { load: async () => [], save: jest.fn() },
    search: createSettingsSearchPersistence({ read: async () => savedQuery, write: async record => { savedQuery = record } }),
  }
  bindSettingsStorePersistence(searchPersistence)
})
afterEach(() => {
  releaseSettingsStorePersistence(searchPersistence)
  jest.restoreAllMocks()
  jest.useRealTimers()
  jest.clearAllMocks()
})
it('opens actual settings directly instead of category detours', async () => {
  const screen = await render(<SettingsNavigationContent />)
  for (const id of ['providers', 'appearance', 'preferences']) expect(screen.getByTestId(`settings-entry-${id}`)).toBeTruthy()
  await fireEvent.press(screen.getByTestId('settings-entry-preferences'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/preferences', params: { returnTo: 'settings' } })
  await fireEvent.press(screen.getByTestId('settings-entry-providers'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/providers', params: { setup: 'add', returnTo: 'settings' } })
  expect(screen.queryByTestId('settings-quick-start')).toBeNull()
  expect(screen.queryByTestId('settings-category-models')).toBeNull()
  for (const id of ['mcp', 'governance', 'data']) expect(screen.getByTestId(`settings-entry-${id}`)).toBeTruthy()
  await fireEvent.press(screen.getByTestId('settings-entry-help'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/help', params: { returnTo: 'settings' } })
})
it('updates input immediately but isolates debounced search from store subscribers', async () => {
  jest.useFakeTimers()
  const schedule = jest.spyOn(global, 'setTimeout')
  const cancel = jest.spyOn(global, 'clearTimeout')
  const screen = await render(<SettingsNavigationContent />)
  const reads = jest.mocked(useSettingsStore).mock.calls.length
  await fireEvent.changeText(screen.getByLabelText('settings.search'), 'temperature')
  expect(screen.getByLabelText('settings.search').props.value).toBe('temperature')
  expect(screen.queryByTestId('settings-result-temperature')).toBeNull()
  await act(() => jest.advanceTimersByTime(120))
  expect(jest.mocked(useSettingsStore).mock.calls.length).toBe(reads)
  await fireEvent.press(screen.getByTestId('settings-result-temperature'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/preferences', params: { section: 'generation-temperature', locate: expect.any(String), returnTo: 'settings' } })
  const scheduled = schedule.mock.calls.findLastIndex(([, delay]) => delay === 120)
  const debounce = schedule.mock.results[scheduled].value
  await screen.unmount()
  expect(cancel).toHaveBeenCalledWith(debounce)
})

it.each(['web', 'android'] as const)('clears settings search immediately with the expected input focus on %s', async os => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  if (os === 'web') Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const focus = jest.spyOn(TextInput.prototype, 'focus').mockClear()
  try {
    const screen = await render(<SettingsNavigationContent />)
    try {
      const search = screen.getByLabelText('settings.search')
      await fireEvent.changeText(search, 'temperature')
      await act(() => jest.advanceTimersByTime(120))
      expect(screen.getByTestId('settings-result-temperature')).toBeTruthy()

      await fireEvent.press(screen.getByRole('button', { name: 'common.clearSearch' }))
      expect(screen.getByLabelText('settings.search')).toBe(search)
      expect(search).toHaveProp('value', '')
      expect(screen.queryByTestId('settings-search-results')).toBeNull()
      expect(screen.getByTestId('settings-entry-preferences')).toBeTruthy()
      expect(savedQuery).toEqual({ schema: SETTINGS_SEARCH_SCHEMA, query: '' })
      expect(focus).toHaveBeenCalledTimes(os === 'web' ? 1 : 0)
    } finally {
      await screen.unmount()
    }
  } finally {
    platform.restore()
    if (os === 'web') {
      if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  }
})

it('keeps field-level matches out of category lists', async () => {
  const screen = await render(<SettingsNavigationContent category="privacy" />)
  expect(screen.getByTestId('settings-entry-governance')).toBeTruthy()
  expect(screen.queryByTestId('settings-entry-governance.proxyBaseUrl')).toBeNull()
})

it('opens device tool details directly from settings, tools and a calendar search', async () => {
  const screen = await render(<SettingsNavigationContent />)
  const destination = { pathname: '/settings/preferences', params: { section: 'device-capabilities', locate: expect.any(String), returnTo: 'settings' } }
  await fireEvent.press(screen.getByTestId('settings-entry-device-capabilities'))
  expect(router.push).toHaveBeenLastCalledWith(destination)
  await screen.rerender(<SettingsNavigationContent category="tools" />)
  await fireEvent.press(screen.getByTestId('settings-entry-device-capabilities'))
  expect(router.push).toHaveBeenLastCalledWith(destination)
  await fireEvent.changeText(screen.getByLabelText('settings.search'), '日历')
  await fireEvent.press(await screen.findByTestId('settings-result-device-capabilities'))
  expect(router.push).toHaveBeenCalledTimes(3)
  expect(router.push).toHaveBeenLastCalledWith(destination)
})

it('keeps the result count in search, not in the settings groups', async () => {
  const screen = await render(<SettingsNavigationContent />)
  expect(screen.queryByText('1 matching destination')).toBeNull()
  await fireEvent.changeText(screen.getByLabelText('settings.search'), 'settings.systemStatusNotifications')
  await waitFor(() => expect(screen.getByTestId('settings-result-notifications')).toBeTruthy())
  expect(screen.getByText('1 matching destination')).toBeTruthy()
})

it.each([false, true])('opens the same connection destination from search as from the settings list (configured: %s)', async hasConnections => {
  jest.useFakeTimers()
  if (hasConnections) mockState.providers = [{ id: 'one', name: 'Existing connection', enabled: true }]
  const screen = await render(<SettingsNavigationContent />)
  const title = hasConnections ? 'settings.providerManagement' : 'settingsUx.addConnection'
  expect(screen.getByTestId('settings-entry-providers')).toHaveTextContent(title)
  await fireEvent.changeText(screen.getByLabelText('settings.search'), title)
  await act(() => jest.advanceTimersByTime(120))
  const result = screen.getByTestId('settings-result-providers')
  expect(within(result).getByText(title)).toBeVisible()
  await fireEvent.press(result)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/providers', params: hasConnections
    ? { returnTo: 'settings' } : { setup: 'add', returnTo: 'settings' } })
})

it('locates the Web search settings with the same title as its panel', async () => {
  jest.useFakeTimers()
  const screen = await render(<SettingsNavigationContent />)
  await fireEvent.changeText(screen.getByLabelText('settings.search'), 'settings.webSearch')
  await act(() => jest.advanceTimersByTime(120))
  const result = screen.getByTestId('settings-result-search-provider')
  expect(within(result).getByText('settings.webSearch')).toBeVisible()
  await fireEvent.press(result)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/context', params: { section: 'search-provider', locate: expect.any(String), returnTo: 'settings' } })
})

it('shows only the default connection and a model explicitly selected for that provider', async () => {
  mockState = { providers: [{ id: 'one', name: 'Local test connection', enabled: true }], settings: {
    language: 'en', defaultProvider: 'one', lastPreferredModel: { providerId: 'other', model: 'unrelated-model' },
  } }
  const screen = await render(<SettingsNavigationContent />)
  expect(screen.getByText('Local test connection')).toBeTruthy()
  expect(screen.queryByText('unrelated-model')).toBeNull()
  await fireEvent.press(screen.getByTestId('settings-entry-providers'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/providers', params: { returnTo: 'settings' } })
  mockState.settings.lastPreferredModel = { providerId: 'one', model: 'selected-model' }
  await screen.rerender(<SettingsNavigationContent shellNavigation />)
  expect(screen.getByText('Local test connection · selected-model')).toBeTruthy()
})

it('does not label a disabled default connection as active', async () => {
  mockState = { providers: [{ id: 'one', name: 'Disabled connection', enabled: false }], settings: { language: 'en', defaultProvider: 'one' } }
  const screen = await render(<SettingsNavigationContent />)
  expect(screen.queryByText('Disabled connection')).toBeNull()
  await fireEvent.press(screen.getByTestId('settings-entry-providers'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/providers', params: { returnTo: 'settings' } })
})

it('manages existing connections without forcing import when no default is selected', async () => {
  mockState = { providers: [{ id: 'one', name: 'Existing connection', enabled: true }], settings: { language: 'en' } }
  const screen = await render(<SettingsNavigationContent />)
  expect(screen.queryByText('settingsUx.addConnection')).toBeNull()
  expect(screen.queryByText('settingsUx.design.currentConnection')).toBeNull()
  expect(screen.getByText('settings.providerManagement')).toBeTruthy()
  await fireEvent.press(screen.getByTestId('settings-entry-providers'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/providers', params: { returnTo: 'settings' } })
  await screen.rerender(<SettingsNavigationContent category="models" />)
  await fireEvent.press(screen.getByTestId('settings-entry-providers'))
  expect(router.push).toHaveBeenLastCalledWith({ pathname: '/settings/providers', params: { returnTo: 'settings' } })
})

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const)('%s places every destination in one scannable list', async family => {
  mockTheme = family
  const screen = await render(<SettingsNavigationContent />)
  const entries = screen.getAllByTestId(/^settings-entry-/).map(row => row.props.testID)
  expect(entries.slice(0, 3)).toEqual(['settings-entry-providers', 'settings-entry-appearance', 'settings-entry-preferences'])
  expect(entries).toHaveLength(20)
  expect(new Set(entries).size).toBe(20)
  expect(entries).toEqual(expect.arrayContaining(['settings-entry-routing', 'settings-entry-scenes', 'settings-entry-device-capabilities', 'settings-entry-danger']))
  for (const id of ['general', 'assistant', 'connections', 'system']) {
    expect(screen.getByTestId(`settings-group-${id}`)).toHaveStyle({ width: '100%' })
    expect(screen.getAllByText(`settingsUx.sections.${id}`)).toHaveLength(1)
  }
  expect(router.push).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByTestId('settings-entry-providers'))
  expect(router.push).toHaveBeenLastCalledWith({ pathname: '/settings/providers', params: { setup: 'add', returnTo: 'settings' } })
  await fireEvent.press(screen.getByTestId('settings-entry-appearance'))
  expect(router.push).toHaveBeenLastCalledWith({ pathname: '/settings/system/appearance', params: { returnTo: 'settings' } })
})

it('preserves single-column settings and search identity at large desktop font scale', async () => {
  mockTheme = 'material'
  const dimensions = jest.spyOn(Dimensions, 'get')
  dimensions.mockReturnValue({ width: 1280, height: 900, fontScale: 1, scale: 1 })
  jest.mocked(useWindowDimensions).mockReturnValue({ width: 1280, height: 900, fontScale: 1, scale: 1 })
  const screen = await render(<SettingsNavigationContent />)
  const search = screen.getByLabelText('settings.search')
  const groups = screen.getAllByTestId(/^settings-group-/)
  dimensions.mockReturnValue({ width: 1280, height: 900, fontScale: 1.6, scale: 1 })
  jest.mocked(useWindowDimensions).mockReturnValue({ width: 1280, height: 900, fontScale: 1.6, scale: 1 })
  await screen.rerender(<SettingsNavigationContent shellNavigation />)
  expect(screen.getAllByTestId(/^settings-group-/)).toEqual(groups)
  expect(screen.getByTestId('settings-entry-appearance')).toHaveStyle({ flexDirection: 'row' })
  expect(screen.getByLabelText('settings.search')).toBe(search)
})

it('keeps the list mounted through search and appearance changes without writing settings', async () => {
  jest.useFakeTimers()
  const screen = await render(<SettingsNavigationContent />)
  const search = screen.getByLabelText('settings.search')
  const mcp = screen.getByTestId('settings-entry-mcp')
  await fireEvent.changeText(search, 'temperature')
  await act(() => jest.advanceTimersByTime(120))
  expect(screen.getByTestId('settings-result-temperature')).toBeTruthy()
  expect(screen.queryByTestId('settings-entry-mcp')).toBeNull()
  await fireEvent.changeText(search, '')
  await act(() => jest.advanceTimersByTime(120))
  expect(screen.getByTestId('settings-entry-mcp')).toBe(mcp)
  for (const family of ['monet', 'material', 'liquid-glass', 'animal-island-ui'] as const) {
    mockTheme = family
    await screen.rerender(<SettingsNavigationContent />)
    expect(screen.getByLabelText('settings.search')).toBe(search)
    expect(screen.getByTestId('settings-entry-mcp')).toBe(mcp)
  }
  await screen.unmount()
  const returned = await render(<SettingsNavigationContent />)
  expect(returned.getByTestId('settings-entry-mcp')).toBeTruthy()
  expect(searchPersistence.settings.save).not.toHaveBeenCalled()
  expect(searchPersistence.providers.save).not.toHaveBeenCalled()
  expect(router.push).not.toHaveBeenCalled()
})

it('retains exact search across remount, legacy category navigation and a fresh persistence instance', async () => {
  jest.useFakeTimers()
  const screen = await render(<SettingsNavigationContent />)
  await fireEvent.changeText(screen.getByLabelText('settings.search'), 'temperature')
  await act(() => jest.advanceTimersByTime(120))
  await fireEvent.press(screen.getByTestId('settings-result-temperature'))
  await screen.unmount()
  const category = await render(<SettingsNavigationContent category="privacy" />)
  expect(category.getByLabelText('settings.search').props.value).toBe('temperature')
  expect(category.getByTestId('settings-result-temperature')).toBeTruthy()
  await category.unmount()
  releaseSettingsStorePersistence(searchPersistence)
  searchPersistence = { ...searchPersistence, search: createSettingsSearchPersistence({
    read: async () => savedQuery,
    write: async record => { savedQuery = record },
  }) }
  bindSettingsStorePersistence(searchPersistence)
  const restored = await render(<SettingsNavigationContent />)
  await act(() => jest.advanceTimersByTime(120))
  expect(restored.getByLabelText('settings.search').props.value).toBe('temperature')
  expect(savedQuery).toEqual({ schema: SETTINGS_SEARCH_SCHEMA, query: 'temperature' })
  expect(searchPersistence.settings.save).not.toHaveBeenCalled()
  expect(searchPersistence.providers.save).not.toHaveBeenCalled()
})

it('shows persistence failure with retry while retaining the query and existing selections', async () => {
  releaseSettingsStorePersistence(searchPersistence)
  const write = jest.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined)
  searchPersistence = { ...searchPersistence, search: createSettingsSearchPersistence({ read: async () => null, write }) }
  bindSettingsStorePersistence(searchPersistence)
  const screen = await render(<SettingsNavigationContent />)
  await fireEvent.changeText(screen.getByLabelText('settings.search'), 'skills')
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  expect(screen.getByLabelText('settings.search').props.value).toBe('skills')
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(write).toHaveBeenLastCalledWith({ schema: SETTINGS_SEARCH_SCHEMA, query: 'skills' })
  expect(searchPersistence.settings.save).not.toHaveBeenCalled()
  expect(searchPersistence.providers.save).not.toHaveBeenCalled()
})
