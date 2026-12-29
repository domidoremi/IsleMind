import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import type { AIProvider } from '@/types/providerContracts'
import { useSettingsStore } from '@/store/settingsStore'
import { createProviderUsageQueryConfiguration, type ProviderUsageQueryResult } from '@/modules/providers'
import { EMPTY_APP_TOAST_QUEUE, enqueueAppToast } from '@/components/ui/appFeedbackState'
import { ProviderUsageQueryEditor } from '../ProviderUsageQueryEditor'

const mockQueryProviderUsage = jest.fn()
const mockInvalidateProviderUsage = jest.fn()
const mockToast = jest.fn()
const mockNotice = jest.fn()
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { value?: string; unit?: string }) => options?.value === undefined ? key : key + ' ' + options.value + (options.unit ?? '') }) }))

jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))

jest.mock('moti', () => {
  const React = require('react')
  const { View } = require('react-native')
  return {
    AnimatePresence: ({ children }: { children: unknown }) => children,
    MotiView: (props: Record<string, unknown>) => React.createElement(View, props),
  }
})

jest.mock('@/components/ui/AppIcon', () => ({
  AppIcon: () => null,
}))

jest.mock('@/components/ui/isle', () => ({
  ...jest.requireActual('@/components/ui/isle'),
  useIsleDialog: () => ({ toast: mockToast, notice: mockNotice }),
}))

jest.mock('@/bootstrap/providerUsageRuntime', () => ({
  queryProviderUsage: (...args: unknown[]) => mockQueryProviderUsage(...args),
  invalidateProviderUsage: (...args: unknown[]) => mockInvalidateProviderUsage(...args),
}))

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { promise, resolve, reject }
}

function provider(usageQueryConfiguration: unknown, id = 'provider-a'): AIProvider {
  return {
    id,
    type: 'google',
    name: 'Provider A',
    apiKey: 'test-key',
    baseUrl: 'https://example.test/v1',
    models: ['test-model'],
    enabled: true,
    usageQueryConfiguration,
  }
}

async function applyProviderPatch(id: string, updates: Partial<AIProvider>) {
  useSettingsStore.setState(state => ({ providers: state.providers.map(item => item.id === id ? { ...item, ...updates } : item) }))
}

const savedRecipe = {
  schema: 'islemind.provider-usage-query-recipe.v1' as const,
  method: 'GET' as const,
  path: '/saved-usage',
  extract: { remaining: '/remaining' },
}

describe('ProviderUsageQueryEditor', () => {
  const originalUpdateProvider = useSettingsStore.getState().updateProvider
  const originalProviders = useSettingsStore.getState().providers
  const originalFlushProviderPersistence = useSettingsStore.getState().flushProviderPersistence
  const mockFlushProviderPersistence = jest.fn<Promise<void>, []>()

  beforeEach(() => {
    mockFlushProviderPersistence.mockResolvedValue(undefined)
    useSettingsStore.setState({ flushProviderPersistence: mockFlushProviderPersistence })
  })

  afterEach(() => {
    useSettingsStore.setState({ updateProvider: originalUpdateProvider, providers: originalProviders,
      flushProviderPersistence: originalFlushProviderPersistence })
    mockFlushProviderPersistence.mockReset()
    mockQueryProviderUsage.mockReset()
    mockInvalidateProviderUsage.mockReset()
    mockToast.mockReset()
    mockNotice.mockReset()
  })

  it('saves locally without a request and queries only after an explicit refresh', async () => {
    let feedback = EMPTY_APP_TOAST_QUEUE
    let sequence = 0
    mockToast.mockImplementation(options => {
      feedback = enqueueAppToast(feedback, { ...options, id: ++sequence, occurrences: 1 })
    })
    const update = deferred<void>()
    const refresh = deferred<null>()
    const updateProvider = jest.fn((id: string, updates: Partial<AIProvider>) => update.promise.then(() => applyProviderPatch(id, updates)))
    useSettingsStore.setState({ updateProvider })
    mockQueryProviderUsage.mockReturnValue(refresh.promise)

    const initialProvider = provider(createProviderUsageQueryConfiguration(false, []))
    useSettingsStore.setState({ providers: [initialProvider] })
    const view = await render(<ProviderUsageQueryEditor provider={initialProvider} />)

    await fireEvent.press(view.getByRole('switch'))
    await fireEvent.press(view.getByTestId('provider-usage-query-save'))
    expect(updateProvider).toHaveBeenCalledTimes(1)
    expect(view.getByTestId('provider-usage-query-save').props.accessibilityState).toMatchObject({ busy: true })

    await act(async () => {
      update.resolve()
      await update.promise
    })

    const savedConfiguration = updateProvider.mock.calls[0]?.[1]?.usageQueryConfiguration
    useSettingsStore.setState({ providers: [provider(savedConfiguration)] })
    await view.rerender(<ProviderUsageQueryEditor provider={provider(savedConfiguration)} />)

    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
    expect(mockFlushProviderPersistence).toHaveBeenCalledTimes(1)
    expect(view.getByTestId('provider-usage-query-save').props.accessibilityState?.busy).not.toBe(true)
    expect(feedback.active?.title).toBe('providerSettings.usageQuerySaved')
    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(1)
    expect(mockQueryProviderUsage.mock.calls[0][1]).toMatchObject({ maxAttempts: 1, forceRefresh: true })
    expect(view.getByTestId('provider-usage-query-save').props.accessibilityState).toMatchObject({ busy: true })
    const toggleDisabledDuringRefresh = view.getByRole('switch').props.accessibilityState.disabled
    const titleDuringRefresh = feedback.active?.title

    await act(async () => {
      refresh.resolve(null)
      await refresh.promise
    })

    await waitFor(() => {
      expect(view.getByTestId('provider-usage-query-save').props.accessibilityState?.busy).not.toBe(true)
    })
    expect(toggleDisabledDuringRefresh).toBe(true)
    expect(titleDuringRefresh).toBe('providerSettings.usageQueryRefreshing')
    expect(view.getByRole('switch')).toBeEnabled()
  })

  it('does not refresh an old provider after the editor switches provider', async () => {
    const update = deferred<void>()
    const updateProvider = jest.fn((id: string, updates: Partial<AIProvider>) => update.promise.then(() => applyProviderPatch(id, updates)))
    useSettingsStore.setState({ updateProvider })

    const disabledConfiguration = createProviderUsageQueryConfiguration(false, [])
    useSettingsStore.setState({ providers: [provider(disabledConfiguration), provider(disabledConfiguration, 'provider-b')] })
    const view = await render(<ProviderUsageQueryEditor provider={provider(disabledConfiguration)} />)

    await fireEvent.press(view.getByRole('switch'))
    await fireEvent.press(view.getByTestId('provider-usage-query-save'))
    expect(updateProvider).toHaveBeenCalledTimes(1)
    await view.rerender(<ProviderUsageQueryEditor provider={provider(disabledConfiguration, 'provider-b')} />)

    await act(async () => {
      update.resolve()
      await update.promise
    })

    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
    expect(view.getByTestId('provider-usage-query-editor-provider-b')).toBeTruthy()
  })

  it('shows numeric quota only after a manual query', async () => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [{
      schema: 'islemind.provider-usage-query-recipe.v1', method: 'GET', path: '/usage', extract: { remaining: '/remaining' },
    }]))
    useSettingsStore.setState({ providers: [configured] })
    mockQueryProviderUsage.mockResolvedValue({ endpoint: 'https://example.test/usage', status: 200, remaining: 12.5, unit: 'USD' })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)
    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
    expect(view.queryByTestId('provider-usage-result')).toBeNull()
    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    await waitFor(() => expect(view.getByText('providerSettings.usageRemaining 12.5 USD')).toBeTruthy())
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(1)
  })

  it('keeps saved recipes when disabling a custom query with an invalid draft', async () => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const updateProvider = jest.fn(applyProviderPatch)
    useSettingsStore.setState({ providers: [configured], updateProvider })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.changeText(view.getByTestId('provider-usage-query-json-input'), '{')
    await fireEvent.press(view.getByRole('switch'))
    await fireEvent.press(view.getByTestId('provider-usage-query-save'))

    await waitFor(() => expect(mockFlushProviderPersistence).toHaveBeenCalledTimes(1))
    expect(updateProvider).toHaveBeenCalledWith(configured.id, {
      usageQueryConfiguration: createProviderUsageQueryConfiguration(false, [savedRecipe]),
    }, { expectedProvider: configured, signal: expect.any(AbortSignal), preserveCredentialHealth: true })
    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
  })

  it('saves a valid edited recipe when disabling the custom query', async () => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const updateProvider = jest.fn(applyProviderPatch)
    useSettingsStore.setState({ providers: [configured], updateProvider })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)
    const editedRecipe = { ...savedRecipe, path: '/edited-usage' }

    await fireEvent.changeText(view.getByTestId('provider-usage-query-json-input'), JSON.stringify(editedRecipe))
    await fireEvent.press(view.getByRole('switch'))
    await fireEvent.press(view.getByTestId('provider-usage-query-save'))

    await waitFor(() => expect(mockFlushProviderPersistence).toHaveBeenCalledTimes(1))
    expect(updateProvider).toHaveBeenCalledWith(configured.id, {
      usageQueryConfiguration: createProviderUsageQueryConfiguration(false, [editedRecipe]),
    }, { expectedProvider: configured, signal: expect.any(AbortSignal), preserveCredentialHealth: true })
    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
  })

  it.each(['recipe text', 'enabled state'] as const)('loads the latest saved configuration after reverting the local %s', async field => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const updateProvider = jest.fn(applyProviderPatch)
    useSettingsStore.setState({ providers: [configured], updateProvider })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)
    const originalText = view.getByTestId('provider-usage-query-json-input').props.value
    const draftText = JSON.stringify({ ...savedRecipe, path: '/draft-usage' })

    if (field === 'recipe text') await fireEvent.changeText(view.getByTestId('provider-usage-query-json-input'), draftText)
    else await fireEvent.press(view.getByRole('switch'))

    const currentRecipe = { ...savedRecipe, path: '/current-usage' }
    const current = provider(createProviderUsageQueryConfiguration(true, [currentRecipe]))
    useSettingsStore.setState({ providers: [current] })
    await view.rerender(<ProviderUsageQueryEditor provider={current} />)
    if (field === 'recipe text') {
      expect(view.getByTestId('provider-usage-query-json-input').props.value).toBe(draftText)
      await fireEvent.changeText(view.getByTestId('provider-usage-query-json-input'), originalText)
    } else {
      expect(view.getByRole('switch').props.accessibilityState.checked).toBe(false)
      await fireEvent.press(view.getByRole('switch'))
    }

    expect(view.getByTestId('provider-usage-query-json-input').props.value).toBe(JSON.stringify(currentRecipe, null, 2))
    expect(view.getByTestId('provider-usage-query-save')).toBeDisabled()
    expect(view.queryByRole('button', { name: 'common.cancel' })).toBeNull()
    expect(useSettingsStore.getState().providers[0]).toEqual(current)
    expect(updateProvider).not.toHaveBeenCalled()
    expect(mockFlushProviderPersistence).not.toHaveBeenCalled()
    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
  })

  it.each(['saved', 'conflict'] as const)('replaces earlier configuration feedback with the %s result', async outcome => {
    let feedback = EMPTY_APP_TOAST_QUEUE
    let sequence = 0
    mockToast.mockImplementation(options => {
      feedback = enqueueAppToast(feedback, { ...options, id: ++sequence, occurrences: 1 })
    })
    const configured = provider(createProviderUsageQueryConfiguration(false, []))
    const updateProvider = jest.fn(applyProviderPatch)
    useSettingsStore.setState({ providers: [configured], updateProvider })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)
    await fireEvent.press(view.getByRole('switch'))
    if (outcome === 'conflict') {
      useSettingsStore.setState({ providers: [provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))] })
    }

    await fireEvent.press(view.getByTestId('provider-usage-query-save'))
    const title = outcome === 'saved' ? 'providerSettings.usageQuerySaved' : 'settingsWorkspace.conflict'
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title })))
    expect(feedback.active?.title).toBe(title)
    expect(feedback.pending).toHaveLength(0)
    expect(updateProvider).toHaveBeenCalledTimes(outcome === 'saved' ? 1 : 0)
    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
  })

  it.each([
    ['success', 'providerSettings.usageQueryRefreshDone'],
    ['unavailable', 'providerSettings.usageQueryRefreshUnavailable'],
    ['failure', 'providerSettings.usageQueryRefreshFailed'],
  ] as const)('replaces refresh progress with the %s outcome', async (outcome, title) => {
    let feedback = EMPTY_APP_TOAST_QUEUE
    let sequence = 0
    mockToast.mockImplementation(options => {
      feedback = enqueueAppToast(feedback, { ...options, id: ++sequence, occurrences: 1 })
    })
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const refresh = deferred<ProviderUsageQueryResult | null>()
    mockQueryProviderUsage.mockReturnValue(refresh.promise)
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    expect(feedback.active?.title).toBe('providerSettings.usageQueryRefreshing')
    await act(async () => {
      if (outcome === 'failure') {
        refresh.reject(new Error('fixture query failed'))
        await refresh.promise.catch(() => undefined)
      } else {
        refresh.resolve(outcome === 'success'
          ? { endpoint: 'https://example.test/saved-usage', status: 200, remaining: 12.5 }
          : null)
        await refresh.promise
      }
    })

    expect(within(view.getByTestId('provider-usage-result')).getByText(title)).toBeTruthy()
    expect(view.getByTestId('provider-usage-query-refresh')).toBeEnabled()
    expect(feedback.active?.title).toBe(title)
    expect(feedback.pending).toHaveLength(0)
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(1)
    expect(mockFlushProviderPersistence).not.toHaveBeenCalled()
  })

  it.each<[string, Partial<AIProvider>]>([
    ['endpoint', { baseUrl: 'https://other.example.test/v1' }],
    ['enabled state', { enabled: false }],
    ['query recipe', { usageQueryConfiguration: createProviderUsageQueryConfiguration(true, [{ ...savedRecipe, path: '/new-usage' }]) }],
    ['credentials', { credentialGroups: [{ id: 'alternate', label: 'Alternate', enabled: true, apiKey: '' }] }],
  ])('discards an old quota response after the saved %s changes', async (_label, patch) => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const refresh = deferred<ProviderUsageQueryResult | null>()
    mockQueryProviderUsage.mockReturnValue(refresh.promise)
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    const oldSignal = mockQueryProviderUsage.mock.calls[0][1].signal as AbortSignal
    await view.rerender(<ProviderUsageQueryEditor provider={{ ...configured, ...patch }} />)
    await act(async () => {
      refresh.resolve({ endpoint: 'https://example.test/saved-usage', status: 200, remaining: 12.5 })
      await refresh.promise
    })

    expect(view.queryByTestId('provider-usage-result')).toBeNull()
    expect(oldSignal.aborted).toBe(true)
    expect(view.getByTestId('provider-usage-query-refresh').props.accessibilityState?.busy).not.toBe(true)
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(1)
  })

  it.each(['resolve', 'reject'] as const)('keeps the new explicit query busy when the old query will %s', async outcome => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const oldRefresh = deferred<ProviderUsageQueryResult | null>()
    const newRefresh = deferred<ProviderUsageQueryResult | null>()
    mockQueryProviderUsage.mockReturnValueOnce(oldRefresh.promise).mockReturnValueOnce(newRefresh.promise)
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    const changed = { ...configured, baseUrl: 'https://other.example.test/v1' }
    await view.rerender(<ProviderUsageQueryEditor provider={changed} />)
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(2)
    expect(mockQueryProviderUsage.mock.calls[1][0]).toBe(changed)
    const feedbackCount = mockToast.mock.calls.length

    await act(async () => {
      if (outcome === 'resolve') {
        oldRefresh.resolve({ endpoint: 'https://example.test/saved-usage', status: 200, remaining: 12.5 })
        await oldRefresh.promise
      } else {
        oldRefresh.reject(new Error('fixture old request failed'))
        await oldRefresh.promise.catch(() => undefined)
      }
    })
    expect(view.queryByTestId('provider-usage-result')).toBeNull()
    expect(mockToast).toHaveBeenCalledTimes(feedbackCount)
    expect(view.getByTestId('provider-usage-query-refresh').props.accessibilityState).toMatchObject({ busy: true })
    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(2)

    await act(async () => {
      newRefresh.resolve({ endpoint: 'https://other.example.test/saved-usage', status: 200, remaining: 25 })
      await newRefresh.promise
    })
    expect(view.getByText('providerSettings.usageRemaining 25')).toBeTruthy()
    expect(view.queryByText('providerSettings.usageRemaining 12.5')).toBeNull()
    expect(view.getByTestId('provider-usage-query-refresh').props.accessibilityState?.busy).not.toBe(true)
  })

  it('clears a completed quota result after the saved connection changes', async () => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    mockQueryProviderUsage.mockResolvedValue({ endpoint: 'https://example.test/saved-usage', status: 200, remaining: 12.5 })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    expect(view.getByText('providerSettings.usageRemaining 12.5')).toBeTruthy()
    await view.rerender(<ProviderUsageQueryEditor provider={{ ...configured, baseUrl: 'https://other.example.test/v1' }} />)

    expect(view.queryByTestId('provider-usage-result')).toBeNull()
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(1)
  })

  it('aborts an unfinished query when the editor unmounts', async () => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const refresh = deferred<ProviderUsageQueryResult | null>()
    mockQueryProviderUsage.mockReturnValue(refresh.promise)
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    const signal = mockQueryProviderUsage.mock.calls[0][1].signal as AbortSignal
    await view.unmount()
    expect(signal.aborted).toBe(true)
    await act(async () => {
      refresh.resolve(null)
      await refresh.promise
    })
    expect(mockQueryProviderUsage).toHaveBeenCalledTimes(1)
  })

  it('keeps an active query across an unrelated model inventory update', async () => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const refresh = deferred<ProviderUsageQueryResult | null>()
    mockQueryProviderUsage.mockReturnValue(refresh.promise)
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.press(view.getByTestId('provider-usage-query-refresh'))
    const signal = mockQueryProviderUsage.mock.calls[0][1].signal as AbortSignal
    await view.rerender(<ProviderUsageQueryEditor provider={{ ...configured, models: ['new-model'] }} />)
    expect(signal.aborted).toBe(false)
    expect(view.getByTestId('provider-usage-query-refresh').props.accessibilityState).toMatchObject({ busy: true })

    await act(async () => {
      refresh.resolve({ endpoint: 'https://example.test/saved-usage', status: 200, remaining: 12.5 })
      await refresh.promise
    })
    expect(view.getByText('providerSettings.usageRemaining 12.5')).toBeTruthy()
  })

  it('keeps saving controls busy until provider persistence finishes', async () => {
    const configured = provider(createProviderUsageQueryConfiguration(false, []))
    const persistence = deferred<void>()
    mockFlushProviderPersistence.mockReturnValue(persistence.promise)
    const updateProvider = jest.fn(applyProviderPatch)
    useSettingsStore.setState({ providers: [configured], updateProvider })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.press(view.getByRole('switch'))
    await fireEvent.press(view.getByTestId('provider-usage-query-save'))
    await waitFor(() => expect(mockFlushProviderPersistence).toHaveBeenCalledTimes(1))
    const next = { ...configured, ...updateProvider.mock.calls[0][1] }
    useSettingsStore.setState({ providers: [next] })
    await view.rerender(<ProviderUsageQueryEditor provider={next} />)
    const busyBeforePersistence = view.getByTestId('provider-usage-query-save').props.accessibilityState?.busy
    const toggleDisabledBeforePersistence = view.getByRole('switch').props.accessibilityState.disabled

    await act(async () => {
      persistence.resolve()
      await persistence.promise
    })

    expect(busyBeforePersistence).toBe(true)
    expect(toggleDisabledBeforePersistence).toBe(true)
    expect(view.getByTestId('provider-usage-query-save').props.accessibilityState?.busy).not.toBe(true)
    expect(view.getByRole('switch')).toBeEnabled()
    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
  })

  it.each(['resolve', 'reject'] as const)('does not publish late save feedback when persistence will %s after unmount', async outcome => {
    const configured = provider(createProviderUsageQueryConfiguration(false, []))
    const persistence = deferred<void>()
    const updateProvider = jest.fn(applyProviderPatch)
    mockFlushProviderPersistence.mockReturnValue(persistence.promise)
    useSettingsStore.setState({ providers: [configured], updateProvider })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.press(view.getByRole('switch'))
    await fireEvent.press(view.getByTestId('provider-usage-query-save'))
    await waitFor(() => expect(mockFlushProviderPersistence).toHaveBeenCalledTimes(1))
    await view.unmount()
    mockToast.mockClear()
    mockNotice.mockClear()

    await act(async () => {
      if (outcome === 'resolve') {
        persistence.resolve()
        await persistence.promise
      } else {
        persistence.reject(new Error('fixture persistence failed'))
        await persistence.promise.catch(() => undefined)
      }
    })

    expect(mockToast).not.toHaveBeenCalled()
    expect(mockNotice).not.toHaveBeenCalled()
    expect(mockFlushProviderPersistence).toHaveBeenCalledTimes(1)
    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
  })

  it.each(['update', 'persistence'] as const)('keeps the usage draft retryable after a failed %s', async failure => {
    const configured = provider(createProviderUsageQueryConfiguration(true, [savedRecipe]))
    const updateProvider = jest.fn(applyProviderPatch)
    if (failure === 'update') updateProvider.mockRejectedValueOnce(new Error('fixture update failed'))
    else mockFlushProviderPersistence.mockRejectedValueOnce(new Error('fixture persistence failed'))
    useSettingsStore.setState({ providers: [configured], updateProvider })
    const draftText = JSON.stringify({ ...savedRecipe, path: '/retry-usage' })
    const view = await render(<ProviderUsageQueryEditor provider={configured} />)

    await fireEvent.changeText(view.getByTestId('provider-usage-query-json-input'), draftText)
    await fireEvent.press(view.getByTestId('provider-usage-query-save'))
    await waitFor(() => expect(mockNotice).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.usageQuerySaveFailed' })))
    await view.rerender(<ProviderUsageQueryEditor provider={useSettingsStore.getState().providers[0]} />)
    expect(view.getByTestId('provider-usage-query-json-input').props.value).toBe(draftText)
    expect(view.getByTestId('provider-usage-query-save')).toBeEnabled()

    await fireEvent.press(view.getByTestId('provider-usage-query-save'))
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.usageQuerySaved' })))
    expect(updateProvider).toHaveBeenCalledTimes(2)
    expect(mockFlushProviderPersistence).toHaveBeenCalledTimes(failure === 'update' ? 1 : 2)
    expect(useSettingsStore.getState().providers[0].usageQueryConfiguration).toEqual(
      createProviderUsageQueryConfiguration(true, [{ ...savedRecipe, path: '/retry-usage' }]),
    )
    expect(mockQueryProviderUsage).not.toHaveBeenCalled()
  })
})
