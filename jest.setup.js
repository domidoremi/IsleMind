// Mock AsyncStorage
jest.mock('@react-native-async-storage/async-storage', () => ({
  setItem: jest.fn(),
  getItem: jest.fn(),
  removeItem: jest.fn(),
  clear: jest.fn(),
  getAllKeys: jest.fn(),
  multiGet: jest.fn(),
  multiSet: jest.fn(),
  multiRemove: jest.fn(),
}))

// Mock Expo modules
jest.mock('expo-file-system', () => ({
  documentDirectory: 'file://mock-directory/',
  readAsStringAsync: jest.fn(),
  writeAsStringAsync: jest.fn(),
  deleteAsync: jest.fn(),
  getInfoAsync: jest.fn(),
  makeDirectoryAsync: jest.fn(),
  downloadAsync: jest.fn(),
}))

jest.mock('expo-secure-store', () => ({
  setItemAsync: jest.fn(),
  getItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}))

jest.mock('expo-sqlite', () => ({
  openDatabase: jest.fn(() => ({
    transaction: jest.fn(),
    readTransaction: jest.fn(),
    execAsync: jest.fn(),
    runAsync: jest.fn(),
    getAllAsync: jest.fn(),
  })),
}))

// Reanimated 4's main entry resolves to ESM; use its CommonJS Jest entry here.
jest.mock('react-native-worklets', () =>
  require('react-native-worklets/src/mock')
)
require('react-native-reanimated/mock').setUpTests()

// Screens rendered without the root layout still share the clipboard adapter.
jest.mock('./src/presentation/app-shell/clipboardRuntime', () => {
  const runtime = jest.requireActual('./src/presentation/app-shell/clipboardRuntime')
  runtime.bindClipboardRuntime(require('./src/platform/native/clipboard'))
  return runtime
})

// Silence the warning: Animated: `useNativeDriver` is not supported
jest.mock('react-native/src/private/animated/NativeAnimatedHelper')

// Mock console methods to reduce noise in test output
global.console = {
  ...console,
  error: jest.fn(),
  warn: jest.fn(),
}
