jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: { desktopLinkEnabled: false } } } }))
jest.mock('react-native', () => ({ Platform: { OS: 'android' }, NativeModules: { AndroidDesktopLink: { availability: jest.fn(async () => true), execute: jest.fn(async () => '{}'), scanPairing: jest.fn(async () => 'pairing') } } }))

import Constants from 'expo-constants'
import { NativeModules } from 'react-native'
import { desktopLinkNative } from './desktopLinkNative'

beforeEach(() => {
  Constants.expoConfig!.extra!.desktopLinkEnabled = false
  jest.clearAllMocks()
})

test('a disabled build cannot call a stale generated native registration', async () => {
  expect(await desktopLinkNative.available()).toBe(false)
  await expect(desktopLinkNative.execute({ type: 'state' })).rejects.toThrow('disabled in this build')
  expect(NativeModules.AndroidDesktopLink.availability).not.toHaveBeenCalled()
  expect(NativeModules.AndroidDesktopLink.execute).not.toHaveBeenCalled()
})

test('an admitted build uses the available Android module', async () => {
  Constants.expoConfig!.extra!.desktopLinkEnabled = true
  expect(await desktopLinkNative.available()).toBe(true)
  expect(await desktopLinkNative.state()).toEqual({})
  expect(NativeModules.AndroidDesktopLink.execute).toHaveBeenCalledWith('{"type":"state"}')
})
