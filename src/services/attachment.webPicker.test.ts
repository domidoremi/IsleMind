import { Platform } from 'react-native'
import { pickImage, takePhoto } from './attachment'

jest.mock('expo', () => ({ PermissionStatus: { GRANTED: 'granted' } }))
jest.mock('expo-image-picker', () => jest.requireActual('expo-image-picker/src/ExponentImagePicker.web').default)
jest.mock('expo-document-picker', () => ({}))
jest.mock('./imageCompression', () => ({ smartCompressImage: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({}))

function makeInput() {
  return Object.assign(new EventTarget(), {
    files: [] as File[], style: {}, setAttribute: jest.fn(),
  })
}

describe.each([
  { source: 'gallery', pick: pickImage },
  { source: 'camera', pick: takePhoto },
])('installed Web $source picker', ({ source, pick }) => {
  let inputs: ReturnType<typeof makeInput>[]
  let attached: Set<ReturnType<typeof makeInput>>
  let activeUrls: Set<string>
  let revoke: jest.SpyInstance
  let restoreGlobals: () => void
  let restorePlatform: () => void

  beforeEach(() => {
    inputs = []; attached = new Set(); activeUrls = new Set()
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    restorePlatform = () => platform.restore()
    const descriptors = ['document', 'window', 'MouseEvent', 'Image'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
    restoreGlobals = () => descriptors.forEach(([name, descriptor]) => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    })
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: {} },
      MouseEvent: { configurable: true, value: class extends Event {} },
      Image: { configurable: true, value: class {
        naturalWidth = 2
        naturalHeight = 3
        onload?: () => void
        set src(_uri: string) { this.onload?.() }
      } },
      document: { configurable: true, value: {
        createElement: (tag: string) => {
          if (tag === 'video') return new class {
            videoWidth = 320
            videoHeight = 240
            duration = 1
            onloadedmetadata?: () => void
            set src(_url: string) { this.onloadedmetadata?.() }
          }()
          const input = makeInput()
          inputs.push(input)
          return input
        },
        body: {
          appendChild: (input: ReturnType<typeof makeInput>) => attached.add(input),
          removeChild: (input: ReturnType<typeof makeInput>) => attached.delete(input),
        },
      } },
    })
    jest.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const uri = `blob:picker-${inputs.length}`
      activeUrls.add(uri)
      return uri
    })
    revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(uri => { activeUrls.delete(uri) })
  })

  afterEach(() => {
    restoreGlobals(); restorePlatform(); jest.restoreAllMocks()
  })

  function select(file: File) {
    const input = inputs[inputs.length - 1]
    input.files = [file]
    input.dispatchEvent(new Event('change'))
  }

  it.each(['', 'text/plain', 'video/mp4'])('releases a rejected %s file URL and allows a successful retry', async type => {
    const invalid = new File(['unrecognized'], 'selection.png', { type })
    const read = jest.spyOn(invalid, 'arrayBuffer')
    const rejected = pick()
    select(invalid)
    await expect(rejected).rejects.toThrow('Unsupported file type:')
    expect(read).not.toHaveBeenCalled()
    expect(attached.size).toBe(0)
    expect(activeUrls.size).toBe(0)
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenLastCalledWith('blob:picker-1')

    const retry = pick()
    select(new File(['image'], 'selected.png', { type: 'image/png' }))
    await expect(retry).resolves.toMatchObject({ type: 'image', name: 'selected.png', mimeType: 'image/png', size: 5, base64: 'aW1hZ2U=' })
    expect(attached.size).toBe(0)
    expect(activeUrls.size).toBe(0)
    expect(revoke).toHaveBeenCalledTimes(2)
    expect(revoke).toHaveBeenLastCalledWith('blob:picker-2')
  })

  it('uses the format of an unnamed Web image instead of assuming JPEG', async () => {
    const result = pick()
    select(new File(['image'], '', { type: 'image/png' }))
    await expect(result).resolves.toMatchObject({ name: source === 'gallery' ? 'image.png' : 'photo.png', mimeType: 'image/png', base64: 'aW1hZ2U=' })
    expect(activeUrls.size).toBe(0)
  })

  it('hands a successful URL to the attachment service until its File read settles', async () => {
    let finish!: (bytes: ArrayBuffer) => void
    const bytes = new Promise<ArrayBuffer>(resolve => { finish = resolve })
    let started!: () => void
    const reading = new Promise<void>(resolve => { started = resolve })
    const file = new File(['image'], 'selected.png', { type: 'image/png' })
    jest.spyOn(file, 'arrayBuffer').mockImplementation(() => { started(); return bytes })
    const picking = pick()
    select(file)
    await reading
    expect(revoke).not.toHaveBeenCalled()
    expect(activeUrls.size).toBe(1)
    finish(Uint8Array.of(1, 2, 3).buffer)
    await expect(picking).resolves.toMatchObject({ size: 3, base64: 'AQID' })
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(activeUrls.size).toBe(0)
  })
})
