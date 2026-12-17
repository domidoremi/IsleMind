import {
  createExpoAndroidStatusNotificationPort,
  type AndroidStatusNotificationAdapterDependencies,
  type AndroidStatusNotificationNativeModule,
  type AndroidStatusNotificationResult,
} from './androidStatusNotification'

function deferred<T>() {
  let complete: (value: T) => void
  const promise = new Promise<T>((resolve) => { complete = resolve })
  return { promise, resolve: (value: T) => complete(value) }
}

function createDependencies(overrides: Partial<AndroidStatusNotificationAdapterDependencies> = {}) {
  const nativeCalls: string[] = []
  const nativeModule: AndroidStatusNotificationNativeModule = {
    async getPermissionStatus() {
      nativeCalls.push('permission')
      return { available: true, granted: true, backgroundReliable: false, androidApiLevel: 36 }
    },
    async updateStatus() {
      nativeCalls.push('update')
      return { shown: true, reason: 'shown', backgroundReliable: false }
    },
    async clearStatus() {
      nativeCalls.push('clear')
      return { shown: false, reason: 'cleared', backgroundReliable: false }
    },
  }
  const dependencies: AndroidStatusNotificationAdapterDependencies = {
    platform: { os: 'android', version: 36 },
    nativeModule,
    postNotificationsPermission: 'android.permission.POST_NOTIFICATIONS',
    grantedPermissionResult: 'granted',
    requestPermission: async () => 'granted',
    applicationId: 'com.islemind.app',
    startActivity: async () => undefined,
    ...overrides,
  }
  return { dependencies, nativeCalls, nativeModule }
}

const payload = {
  state: 'generating' as const,
  title: 'Generating',
  message: 'Thinking',
}

describe('Expo Android status notification port', () => {
  it('fails closed when the native runtime is unavailable', async () => {
    const { dependencies } = createDependencies({
      platform: { os: 'web', version: 0 },
      nativeModule: undefined,
    })
    const port = createExpoAndroidStatusNotificationPort(dependencies)

    expect(port.isAvailable()).toBe(false)
    await expect(port.getPermissionStatus()).resolves.toMatchObject({
      available: false,
      granted: false,
      reason: 'unavailable',
    })
    await expect(port.update(payload, { enabled: true })).resolves.toEqual({
      shown: false,
      reason: 'unavailable',
      backgroundReliable: false,
    })
  })

  it('requires explicit enablement before permission or native work', async () => {
    const { dependencies, nativeCalls } = createDependencies()
    const port = createExpoAndroidStatusNotificationPort(dependencies)

    await expect(port.update(payload)).resolves.toEqual({
      shown: false,
      reason: 'disabled',
      backgroundReliable: false,
    })
    expect(nativeCalls).toEqual([])

    await expect(port.update(payload, { enabled: true })).resolves.toMatchObject({ shown: true, reason: 'shown' })
    expect(nativeCalls).toEqual(['permission', 'update'])
  })

  it('keeps foreground-service updates behind the same preference gate', async () => {
    const { dependencies, nativeCalls } = createDependencies()
    const port = createExpoAndroidStatusNotificationPort(dependencies)

    await expect(port.update({ ...payload, foregroundService: true })).resolves.toMatchObject({ shown: false, reason: 'disabled' })
    expect(nativeCalls).toEqual([])
  })

  it('deduplicates identical updates at the native boundary', async () => {
    const { dependencies, nativeCalls } = createDependencies()
    const port = createExpoAndroidStatusNotificationPort(dependencies)

    const first = port.update({ ...payload, foregroundService: true }, { enabled: true })
    const duplicate = port.update({ ...payload, foregroundService: true }, { enabled: true })

    await expect(duplicate).resolves.toMatchObject({ shown: false, reason: 'deduplicated' })
    await expect(first).resolves.toMatchObject({ shown: true, reason: 'shown' })
    expect(nativeCalls).toEqual(['permission', 'update'])
  })

  it('preserves a newer identical update when an older update fails', async () => {
    const { dependencies, nativeModule } = createDependencies()
    const oldStarted = deferred<void>()
    const oldResult = deferred<AndroidStatusNotificationResult>()
    const clearStarted = deferred<void>()
    const clearResult = deferred<AndroidStatusNotificationResult>()
    const shown = { shown: true, reason: 'shown', backgroundReliable: false }
    const updateStatus = jest.fn(async () => shown).mockImplementationOnce(() => {
      oldStarted.resolve(undefined)
      return oldResult.promise
    })
    nativeModule.updateStatus = updateStatus
    nativeModule.clearStatus = () => {
      clearStarted.resolve(undefined)
      return clearResult.promise
    }
    const port = createExpoAndroidStatusNotificationPort(dependencies)
    const options = { enabled: true, owner: 'chat' }

    const old = port.update(payload, options)
    await oldStarted.promise
    const clearing = port.clear()
    const current = port.update({ ...payload }, options)
    oldResult.resolve({ shown: false, reason: 'native_error', backgroundReliable: false })
    await expect(old).resolves.toMatchObject({ reason: 'native_error' })
    await clearStarted.promise
    const duplicate = port.update({ ...payload }, options)
    clearResult.resolve({ shown: false, reason: 'cleared', backgroundReliable: false })

    await expect(clearing).resolves.toMatchObject({ reason: 'cleared' })
    await expect(current).resolves.toMatchObject({ reason: 'shown' })
    await expect(duplicate).resolves.toMatchObject({ reason: 'deduplicated' })
    expect(updateStatus).toHaveBeenCalledTimes(2)
  })

  it('preserves a newer identical clear when an older clear fails', async () => {
    const { dependencies, nativeModule } = createDependencies()
    const oldStarted = deferred<void>()
    const oldResult = deferred<AndroidStatusNotificationResult>()
    const updateStarted = deferred<void>()
    const updateResult = deferred<AndroidStatusNotificationResult>()
    const cleared = { shown: false, reason: 'cleared', backgroundReliable: false }
    const clearStatus = jest.fn(async () => cleared).mockImplementationOnce(() => {
      oldStarted.resolve(undefined)
      return oldResult.promise
    })
    nativeModule.clearStatus = clearStatus
    nativeModule.updateStatus = () => {
      updateStarted.resolve(undefined)
      return updateResult.promise
    }
    const port = createExpoAndroidStatusNotificationPort(dependencies)

    const old = port.clear()
    await oldStarted.promise
    const updating = port.update(payload, { enabled: true })
    const current = port.clear()
    oldResult.resolve({ shown: false, reason: 'native_error', backgroundReliable: false })
    await expect(old).resolves.toMatchObject({ reason: 'native_error' })
    await updateStarted.promise
    const duplicate = port.clear()
    updateResult.resolve({ shown: true, reason: 'shown', backgroundReliable: false })

    await expect(updating).resolves.toMatchObject({ reason: 'shown' })
    await expect(current).resolves.toMatchObject({ reason: 'cleared' })
    await expect(duplicate).resolves.toMatchObject({ reason: 'deduplicated' })
    expect(clearStatus).toHaveBeenCalledTimes(2)
  })

  it.each(['update', 'clear'] as const)('keeps a failed latest %s eligible for retry', async kind => {
    const { dependencies, nativeModule } = createDependencies()
    const success = { shown: kind === 'update', reason: kind === 'update' ? 'shown' : 'cleared', backgroundReliable: false }
    const operation = jest.fn(async () => success).mockRejectedValueOnce(new Error('native failure'))
    if (kind === 'update') nativeModule.updateStatus = operation
    else nativeModule.clearStatus = operation
    const port = createExpoAndroidStatusNotificationPort(dependencies)
    const mutate = kind === 'update' ? () => port.update(payload, { enabled: true }) : () => port.clear()

    await expect(mutate()).resolves.toMatchObject({ shown: false, reason: 'native_error', errorMessage: 'native failure' })
    await expect(mutate()).resolves.toEqual(success)
    await expect(mutate()).resolves.toMatchObject({ reason: 'deduplicated' })
    expect(operation).toHaveBeenCalledTimes(2)
  })

  it('does not let a stale owner clear a newer notification', async () => {
    const { dependencies, nativeCalls } = createDependencies()
    const port = createExpoAndroidStatusNotificationPort(dependencies)

    await expect(port.update({ ...payload, title: 'Chat' }, { enabled: true, owner: 'chat' })).resolves.toMatchObject({ shown: true })
    await expect(port.clear({ owner: 'provider-import' })).resolves.toMatchObject({ shown: false, reason: 'superseded' })
    await expect(port.clear({ owner: 'chat' })).resolves.toMatchObject({ shown: false, reason: 'cleared' })
    expect(nativeCalls).toEqual(['permission', 'update', 'clear'])
  })

  it('normalizes permission and native failures without claiming background reliability', async () => {
    const { dependencies } = createDependencies({
      requestPermission: async () => {
        throw new Error('permission bridge failed')
      },
      nativeModule: {
        async getPermissionStatus() {
          throw new Error('native permission failed')
        },
        async updateStatus() {
          throw new Error('native update failed')
        },
        async clearStatus() {
          throw new Error('native clear failed')
        },
      },
    })
    const port = createExpoAndroidStatusNotificationPort(dependencies)

    await expect(port.requestPermission({
      title: 'Permission',
      message: 'Allow notifications',
      buttonPositive: 'Allow',
      buttonNegative: 'Not now',
    })).resolves.toMatchObject({
      available: true,
      granted: false,
      backgroundReliable: false,
      reason: 'native_error',
      errorMessage: 'permission bridge failed',
    })
    await expect(port.update(payload, { enabled: true })).resolves.toMatchObject({
      shown: false,
      backgroundReliable: false,
      reason: 'native_error',
      errorMessage: 'native permission failed',
    })
    await expect(port.clear()).resolves.toMatchObject({
      shown: false,
      backgroundReliable: false,
      reason: 'native_error',
      errorMessage: 'native clear failed',
    })
  })

  it('rejects malformed native permission and status results', async () => {
    const { dependencies: malformedPermissionDependencies } = createDependencies({
      nativeModule: {
        async getPermissionStatus() {
          return { available: 'yes', granted: 'yes', backgroundReliable: false }
        },
        async updateStatus() {
          return { shown: 'yes', reason: 42, backgroundReliable: false }
        },
        async clearStatus() {
          return { shown: false, reason: 42, backgroundReliable: false }
        },
      },
    })
    const permissionPort = createExpoAndroidStatusNotificationPort(malformedPermissionDependencies)

    await expect(permissionPort.getPermissionStatus()).resolves.toMatchObject({
      available: true,
      granted: false,
      backgroundReliable: false,
      reason: 'native_error',
      errorMessage: 'Android status notification native permission status is invalid.',
    })

    const { dependencies: malformedStatusDependencies } = createDependencies({
      nativeModule: {
        async getPermissionStatus() {
          return { available: true, granted: true, backgroundReliable: false }
        },
        async updateStatus() {
          return { shown: 'yes', reason: 42, backgroundReliable: false }
        },
        async clearStatus() {
          return { shown: false, reason: 42, backgroundReliable: false }
        },
      },
    })
    const statusPort = createExpoAndroidStatusNotificationPort(malformedStatusDependencies)
    await expect(statusPort.update(payload, { enabled: true })).resolves.toMatchObject({
      shown: false,
      backgroundReliable: false,
      reason: 'native_error',
      errorMessage: 'Android status notification native status result is invalid.',
    })
    await expect(statusPort.clear()).resolves.toMatchObject({
      shown: false,
      backgroundReliable: false,
      reason: 'native_error',
      errorMessage: 'Android status notification native status result is invalid.',
    })
  })

  it('preserves API gating and the settings fallback order', async () => {
    const attempts: string[] = []
    const { dependencies } = createDependencies({
      platform: { os: 'android', version: 35 },
      startActivity: async (action) => {
        attempts.push(action)
        if (action === 'android.settings.APP_NOTIFICATION_SETTINGS') throw new Error('primary unavailable')
      },
    })
    const port = createExpoAndroidStatusNotificationPort(dependencies)

    await expect(port.openSettings('promoted')).resolves.toEqual({
      opened: false,
      target: 'promoted',
      reason: 'unsupported_api',
    })
    await expect(port.openSettings('notifications')).resolves.toEqual({
      opened: true,
      target: 'notifications',
      reason: 'opened',
    })
    expect(attempts).toEqual([
      'android.settings.APP_NOTIFICATION_SETTINGS',
      'android.settings.APPLICATION_DETAILS_SETTINGS',
    ])
  })

  it('keeps notification actions fail-closed when the settings bridge is unavailable', async () => {
    const nativeCalls: string[] = []
    jest.doMock('react-native', () => ({
      NativeModules: {
        AndroidStatusNotification: {
          async getPermissionStatus() {
            nativeCalls.push('permission')
            return { available: true, granted: true, backgroundReliable: false, androidApiLevel: 36 }
          },
          async updateStatus() {
            nativeCalls.push('update')
            return { shown: true, reason: 'shown', backgroundReliable: false }
          },
          async clearStatus() {
            nativeCalls.push('clear')
            return { shown: false, reason: 'cleared', backgroundReliable: false }
          },
        },
      },
      Platform: { OS: 'android', Version: 36 },
      PermissionsAndroid: {
        PERMISSIONS: { POST_NOTIFICATIONS: 'android.permission.POST_NOTIFICATIONS' },
        RESULTS: { GRANTED: 'granted' },
      },
    }))
    jest.doMock('expo-application', () => ({ applicationId: 'com.islemind.app' }))
    jest.doMock('expo-intent-launcher', () => {
      throw new Error('settings bridge missing')
    })

    const port = createExpoAndroidStatusNotificationPort()

    expect(port.isAvailable()).toBe(true)
    await expect(port.update(payload, { enabled: true })).resolves.toMatchObject({ shown: true, reason: 'shown' })
    await expect(port.clear()).resolves.toMatchObject({ shown: false, reason: 'cleared' })
    await expect(port.openSettings()).resolves.toEqual({
      opened: false,
      target: 'notifications',
      reason: 'failed',
      errorMessage: 'Android notification settings launcher is unavailable.',
    })
    expect(nativeCalls).toEqual(['permission', 'update', 'clear'])

    jest.dontMock('react-native')
    jest.dontMock('expo-application')
    jest.dontMock('expo-intent-launcher')
  })
})
