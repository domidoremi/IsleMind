const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { main } = require('./collect-product-mobile-native-adb-evidence')
const { assertBlockedNativeDeviceEvidenceResult, assertNativeInteractionProofs } = require('./product-mobile-native-evidence-tests')

jest.mock('node:fs', () => ({ ...jest.requireActual('node:fs'), mkdirSync: jest.fn(), writeFileSync: jest.fn() }))
jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), execFileSync: jest.fn() }))

const target = 'authorized-android'
const isolatedApp = 'com.islemind.uiuxdebug'
const productionApp = 'com.islemind.app'
const online = `List of devices attached\nother-device\tdevice\n${target}\tdevice\n`

beforeEach(() => {
  execFileSync.mockReset()
  fs.mkdirSync.mockClear()
  fs.writeFileSync.mockClear()
})

it.each([undefined, '', '-s', 'two serials'])('does not enumerate devices or write evidence without an explicit valid serial (%s)', serial => {
  const env = { ...process.env }
  delete env.QA_DEVICE_SERIAL
  const replaced = jest.replaceProperty(process, 'env', env)
  try {
    expect(() => main(serial)).toThrow(/QA_DEVICE_SERIAL/)
  } finally {
    replaced.restore()
  }
  expect(execFileSync).not.toHaveBeenCalled()
  expect(fs.mkdirSync).not.toHaveBeenCalled()
  expect(fs.writeFileSync).not.toHaveBeenCalled()
})

it.each([
  online.replace(`${target}\tdevice\n`, ''),
  online.replace(`${target}\tdevice`, `${target}\tunauthorized`),
  `${online}${target}\toffline\n`,
  `${online}${target}\tdevice\n`,
  new Error('synthetic ADB failure'),
])('does not fall back to another device or alter evidence when the authorized target is not uniquely ready', inventory => {
  execFileSync.mockImplementationOnce(() => {
    if (inventory instanceof Error) throw inventory
    return inventory
  })
  expect(() => main(target)).toThrow(/ADB|authorized/)
  expect(execFileSync.mock.calls.map(([_, args]) => args)).toEqual([['devices']])
  expect(fs.mkdirSync).not.toHaveBeenCalled()
  expect(fs.writeFileSync).not.toHaveBeenCalled()
})

it.each(['', `package:/data/app/~~fixture/${productionApp}-fixture/base.apk\n`])('refuses missing or mismatched isolated install data before launch', installedPaths => {
  execFileSync.mockReturnValueOnce(online).mockReturnValueOnce(installedPaths)
  expect(() => main(target)).toThrow(/com\.islemind\.uiuxdebug/)
  expect(execFileSync.mock.calls.map(([_, args]) => args)).toEqual([
    ['devices'], ['-s', target, 'shell', 'pm', 'path', isolatedApp],
  ])
  expect(fs.mkdirSync).not.toHaveBeenCalled()
  expect(fs.writeFileSync).not.toHaveBeenCalled()
})

it.each([
  [productionApp, `mCurrentFocus=Window{b u0 ${productionApp}/.MainActivity}`],
  ['unknown', 'mCurrentFocus=null'],
  ['unknown', `mCurrentFocus=Window{b u0 ${productionApp}/.MainActivity}\n  mCurrentFocus=Window{c u0 ${isolatedApp}/.MainActivity}`],
])('launches the isolated app but refuses to capture unverified focus (%s)', (focus, currentFocus) => {
  const sleep = jest.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
  jest.spyOn(console, 'log').mockImplementation(() => {})
  execFileSync.mockImplementation((_, args) => {
    if (args[0] === 'devices') return online
    const command = args.slice(3).join(' ')
    if (command === `pm path ${isolatedApp}`) return `package:/data/app/~~fixture/${isolatedApp}-fixture/base.apk\n`
    if (command === 'wm size') return 'Physical size: 1080x2400\n'
    if (command === 'wm density') return 'Physical density: 440\n'
    if (command === 'dumpsys window windows') return [
      `Window #0 Window{a u0 ${isolatedApp}/.MainActivity}:`,
      `  ${currentFocus}`,
      `  mFocusedApp=ActivityRecord{a u0 ${isolatedApp}/.MainActivity t1}`,
    ].join('\n')
    return ''
  })
  try {
    main(target)
    const commands = execFileSync.mock.calls.map(([_, args]) => args)
    expect(commands.slice(1).every(args => args[0] === '-s' && args[1] === target)).toBe(true)
    expect(commands).toContainEqual(['-s', target, 'shell', 'am', 'force-stop', isolatedApp])
    expect(commands).toContainEqual(['-s', target, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'islemind://conversations', '-p', isolatedApp])
    expect(commands.some(args => args.includes('uiautomator') || args.includes('screencap'))).toBe(false)
    expect(JSON.parse(fs.writeFileSync.mock.calls[0][1])).toMatchObject({
      expectedAppPackage: isolatedApp,
      status: 'blocked-native-ui-verification',
      captures: [],
      errors: [expect.stringContaining(`focused=${focus}`)],
    })
  } finally {
    sleep.mockRestore()
    jest.mocked(console.log).mockRestore()
  }
})

it.each(['missing baseline', 'restore command failed', 'readback mismatch', 'readback matches'])('preserves the original display settings (%s)', scenario => {
  const sleep = jest.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
  const log = jest.spyOn(console, 'log').mockImplementation(() => {})
  const oldExitCode = process.exitCode
  const physical = 'Physical size: 1080x2400'
  const original = '1000x2100'
  let override = original
  let reads = 0
  execFileSync.mockImplementation((_, args) => {
    if (args[0] === 'devices') return online
    const command = args.slice(3).join(' ')
    if (command === `pm path ${isolatedApp}`) return `package:/data/app/~~fixture/${isolatedApp}-fixture/base.apk\n`
    if (command === 'wm size') {
      if (++reads === 2 && scenario === 'missing baseline') throw new Error('device read failed')
      return `${physical}\nOverride size: ${override}\n`
    }
    if (command === 'wm density') return 'Physical density: 440\n'
    if (command.startsWith('wm size ')) {
      const next = args.at(-1)
      if (next === original && scenario === 'restore command failed') throw new Error('device write failed')
      if (next !== original || scenario !== 'readback mismatch') override = next
    }
    if (command === 'dumpsys window windows') return `  mCurrentFocus=Window{b u0 ${productionApp}/.MainActivity}`
    return ''
  })
  try {
    if (scenario === 'missing baseline') {
      expect(() => main(target)).toThrow(/original display size/)
      expect(fs.mkdirSync).not.toHaveBeenCalled()
      expect(fs.writeFileSync).not.toHaveBeenCalled()
      expect(override).toBe(original)
      return
    }
    main(target)
    const commands = execFileSync.mock.calls.map(([_, args]) => args.slice(3).join(' '))
    expect(commands.filter(command => command.startsWith('wm size '))).toEqual(['wm size 880x1562', `wm size ${original}`])
    const restored = scenario === 'readback matches'
    const report = JSON.parse(fs.writeFileSync.mock.calls[0][1])
    expect(report).toMatchObject({ displaySizeRestored: restored, status: restored ? 'blocked-native-ui-verification' : 'failed' })
    if (restored || scenario === 'readback mismatch') expect(commands.at(-1)).toBe('wm size')
    if (!restored) {
      expect(report.errors).toContainEqual(expect.stringContaining('Unable to verify restoration of the original display size'))
      expect(process.exitCode).toBe(1)
    }
  } finally {
    process.exitCode = oldExitCode
    sleep.mockRestore()
    log.mockRestore()
  }
})

describe('fresh native UI hierarchy', () => {
  const dumpArgs = ['-s', target, 'exec-out', 'uiautomator', 'dump', '/dev/tty']
  const historyNode = '<node text="Search chats" bounds="[0,0][200,40]" />'
  const staleHistory = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><hierarchy rotation="0">${historyNode}<node text="Chats" /></hierarchy>`
  let oldExitCode
  let dump

  beforeEach(() => {
    jest.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    jest.spyOn(console, 'log').mockImplementation(() => {})
    oldExitCode = process.exitCode
    dump = jest.fn()
    let override = '1000x2100'
    execFileSync.mockImplementation((_, args) => {
      if (args[0] === 'devices') return online
      const command = args.slice(3).join(' ')
      if (command === `pm path ${isolatedApp}`) return `package:/data/app/~~fixture/${isolatedApp}-fixture/base.apk\n`
      if (command === 'wm size') return `Physical size: 1080x2400\nOverride size: ${override}\n`
      if (command === 'wm density') return 'Physical density: 440\n'
      if (command.startsWith('wm size ')) override = args.at(-1)
      if (command === 'dumpsys window windows') return `  mCurrentFocus=Window{a u0 ${isolatedApp}/.MainActivity}`
      if (command.startsWith('uiautomator dump ')) return dump()
      if (command === 'cat /sdcard/islemind-window.xml') return staleHistory
      return ''
    })
  })

  afterEach(() => {
    process.exitCode = oldExitCode
    jest.restoreAllMocks()
  })

  it.each([
    ['command failure', new Error('synthetic dump timeout'), 'uiautomator hierarchy dump failed'],
    ['error output', 'ERROR: could not get idle state.', 'uiautomator hierarchy dump returned no complete hierarchy'],
    ['truncated XML', `<hierarchy>${historyNode}`, 'uiautomator hierarchy dump returned no complete hierarchy'],
    ['unclosed node', `<hierarchy><node>${historyNode}</hierarchy>`, 'uiautomator hierarchy dump returned no complete hierarchy'],
  ])('blocks capture instead of using old XML after an unsuccessful dump (%s)', (_, output, reason) => {
    dump.mockImplementation(() => {
      if (output instanceof Error) throw output
      return output
    })

    main(target)

    const commands = execFileSync.mock.calls.map(([_, args]) => args)
    expect(commands.some(args => args.includes('cat') || args.includes('input') || args.includes('screencap'))).toBe(false)
    expect(commands.filter(args => args.includes('uiautomator'))).toEqual([dumpArgs])
    const report = JSON.parse(fs.writeFileSync.mock.calls[0][1])
    expect(report).toMatchObject({
      status: 'blocked-native-ui-verification',
      captures: [],
      displaySizeRestored: true,
      errors: [expect.stringContaining(reason)],
    })
    expect(() => assertBlockedNativeDeviceEvidenceResult(report)).not.toThrow()
  })

  it('accepts Android dump confirmation and uses each current hierarchy for route verification', () => {
    dump.mockReturnValueOnce(`${staleHistory}\r\nUI hierchary dumped to: /dev/tty\r\n`)
      .mockReturnValue('<hierarchy rotation="0"><node text="Settings" /></hierarchy>')

    main(target)

    const commands = execFileSync.mock.calls.map(([_, args]) => args)
    expect(commands.filter(args => args.includes('uiautomator'))).toEqual([dumpArgs, dumpArgs, dumpArgs])
    expect(commands.some(args => args.includes('cat') || args.includes('input') || args.includes('screencap'))).toBe(false)
    expect(JSON.parse(fs.writeFileSync.mock.calls[0][1])).toMatchObject({
      status: 'blocked-native-ui-verification',
      displaySizeRestored: true,
      errors: [expect.stringContaining('lost expected native UI text before screenshot')],
    })
  })
})

describe('screenshot focus', () => {
  const capture = {
    id: 'fixture-route', route: '/conversations', mode: 'history', targetViewportDp: '320x568',
    mustFindUiText: [['Recent chats']],
  }
  const proof = {
    ...capture, id: 'fixture-interaction', captureId: capture.id,
    status: 'pending-native-recapture', trigger: 'Tap fixture status', mustVerify: ['Status details open'],
    tapUiText: ['Recent chats'], mustFindUiTextAfterTap: [['Recent chats'], ['Status details']],
  }
  const worklist = { requiredCaptures: [capture], requiredInteractionProofs: [proof] }
  const focusArgs = ['-s', target, 'shell', 'dumpsys', 'window', 'windows']
  const screenshotArgs = ['-s', target, 'exec-out', 'screencap', '-p']
  const logcatArgs = ['-s', target, 'logcat', '-d', '-v', 'time', '-t', '300']
  const readableLogcat = '--------- beginning of main\r\n12-03 12:34:56.789 I/IsleMind( 1234): fixture ready\r\n'
  const hierarchy = '<hierarchy rotation="0"><node text="Recent chats" bounds="[0,0][200,40]" /></hierarchy>'
  const openedHierarchy = hierarchy.replace('</hierarchy>', '<node text="Status details" /></hierarchy>')
  const png = Buffer.alloc(33)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png)
  png.writeUInt32BE(880, 16)
  png.writeUInt32BE(1562, 20)
  let oldExitCode

  beforeEach(() => {
    oldExitCode = process.exitCode
    jest.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(fs, 'existsSync').mockImplementation(file => fs.writeFileSync.mock.calls.some(([written]) => written === file))
    jest.spyOn(fs, 'readFileSync').mockImplementation(file => file.endsWith('.png')
      ? fs.writeFileSync.mock.calls.find(([written]) => written === file)?.[1]
      : JSON.stringify(worklist))
  })

  afterEach(() => {
    process.exitCode = oldExitCode
    jest.restoreAllMocks()
  })

  function runCapture(failureScope, failureStage, routeCapture = capture) {
    if (routeCapture !== capture) fs.readFileSync.mockReturnValueOnce(JSON.stringify({ requiredCaptures: [routeCapture] }))
    let routeLaunches = 0
    let dumpsInScope = 0
    let tapped = false
    let override = '1000x2100'
    let focus = isolatedApp
    execFileSync.mockImplementation((_, args) => {
      if (args[0] === 'devices') return online
      const command = args.slice(3).join(' ')
      const scope = routeLaunches === 1 ? 'route' : 'interaction'
      if (command === `pm path ${isolatedApp}`) return `package:/data/app/~~fixture/${isolatedApp}-fixture/base.apk\n`
      if (command === 'wm size') return `Physical size: 1080x2400\nOverride size: ${override}\n`
      if (command === 'wm density') return 'Physical density: 440\n'
      if (command.startsWith('wm size ')) override = args.at(-1)
      if (command.startsWith('am start ')) {
        routeLaunches++
        dumpsInScope = 0
        tapped = false
        focus = isolatedApp
      }
      if (command === 'dumpsys window windows') return `  mCurrentFocus=Window{a u0 ${focus}/.MainActivity}`
      if (command === 'uiautomator dump /dev/tty') {
        if (++dumpsInScope === (scope === 'route' ? 2 : 3) && scope === failureScope) {
          if (failureStage === 'before') focus = productionApp
          if (failureStage === 'invalid hierarchy') return 'ERROR: could not get idle state.'
        }
        if (scope === 'interaction' && dumpsInScope === 2 && scope === failureScope) {
          if (failureStage === 'already open') return openedHierarchy
          if (failureStage === 'outside viewport') return hierarchy.replace('[0,0][200,40]', '[900,10][950,40]')
          if (failureStage === 'empty bounds') return hierarchy.replace('[0,0][200,40]', '[100,10][100,40]')
          if (failureStage === 'lost tap focus') focus = productionApp
        }
        return tapped && !(scope === failureScope && failureStage === 'no UI change') ? openedHierarchy : hierarchy
      }
      if (command.startsWith('input tap ')) {
        if (scope === failureScope && failureStage === 'tap failed') throw new Error('synthetic input command failure')
        tapped = true
      }
      if (args[2] === 'logcat') {
        if (scope === failureScope) {
          if (failureStage === 'logcat command failed') throw new Error('synthetic ADB logcat failure')
          if (failureStage === 'logcat empty') return ' \r\n'
          if (failureStage === 'logcat diagnostic only') return 'logcat: failed to read the buffer\r\n'
          if (failureStage === 'logcat fatal') return `${readableLogcat}12-03 12:34:56.790 E/AndroidRuntime( 1234): FATAL EXCEPTION: main\r\n`
        }
        return readableLogcat
      }
      if (command === 'screencap -p') {
        if (scope === failureScope) {
          if (failureStage === 'after') focus = productionApp
          if (failureStage === 'missing PNG') return Buffer.alloc(0)
          if (failureStage === 'invalid signature') return Buffer.alloc(png.length)
          if (failureStage === 'wrong size') {
            const differentSize = Buffer.from(png)
            differentSize.writeUInt32BE(879, 16)
            return differentSize
          }
        }
        return png
      }
      return ''
    })

    main(target)

    const writes = fs.writeFileSync.mock.calls
    const commands = execFileSync.mock.calls.map(([_, args]) => args)
    return { report: JSON.parse(writes.at(-1)[1]), commands, screenshots: writes.slice(0, -1).map(([file]) => file) }
  }

  it.each([
    ['route', 'before', 0], ['route', 'after', 1], ['interaction', 'before', 1], ['interaction', 'after', 2],
  ])('does not save a %s screenshot when focus changes %s the capture command', (scope, stage, screenshotCommands) => {
    const { report, commands, screenshots } = runCapture(scope, stage)
    const expectedError = expect.stringContaining(`${stage} screenshot; focused=${productionApp}`)
    if (scope === 'route') {
      expect(screenshots).toEqual([])
      expect(report).toMatchObject({
        status: 'blocked-native-ui-verification', captures: [], displaySizeRestored: true, errors: [expectedError],
      })
      expect(() => assertBlockedNativeDeviceEvidenceResult(report)).not.toThrow()
    } else {
      expect(screenshots).toEqual([expect.stringMatching(/islemind-fixture-route\.png$/)])
      expect(report).toMatchObject({
        status: 'captured', captures: [{ id: capture.id }], displaySizeRestoredAfterInteractionProofs: true,
        interactiveProofStatus: 'blocked-native-ui-verification',
        interactionProofs: [{ status: 'blocked-native-ui-verification', blockedReason: expectedError }],
      })
      expect(() => assertNativeInteractionProofs(report, worklist)).not.toThrow()
    }
    expect(commands.filter(args => args.includes('screencap'))).toHaveLength(screenshotCommands)
  })

  it.each([
    ['route', 'invalid signature', 'is not a PNG'], ['route', 'wrong size', '879x1562 do not match device viewport 880x1562'],
    ['interaction', 'invalid signature', 'is not a PNG'], ['interaction', 'wrong size', '879x1562 do not match device viewport 880x1562'],
    ['interaction', 'missing PNG', 'screencap returned no PNG data'],
    ['interaction', 'invalid hierarchy', 'uiautomator hierarchy dump returned no complete hierarchy'],
  ])('does not write %s evidence with %s', (scope, invalid, reason) => {
    const { report, screenshots } = runCapture(scope, invalid)
    if (scope === 'route') {
      expect(screenshots).toEqual([])
      expect(report).toMatchObject({
        status: 'failed', captures: [], displaySizeRestored: true, errors: [expect.stringContaining(reason)],
      })
    } else {
      expect(screenshots).toEqual([expect.stringMatching(/islemind-fixture-route\.png$/)])
      expect(report).toMatchObject({
        status: 'captured', captures: [{ id: capture.id }], displaySizeRestoredAfterInteractionProofs: true,
        interactiveProofStatus: 'blocked-native-ui-verification',
        interactionProofs: [{ status: 'blocked-native-ui-verification', blockedReason: expect.stringContaining(reason) }],
      })
      expect(() => assertNativeInteractionProofs(report, worklist)).not.toThrow()
    }
  })

  it.each([
    ['already open', 'already displayed the expected status UI before tap', 0, 4],
    ['outside viewport', 'tap point is outside the device viewport', 0, 4],
    ['empty bounds', 'could not find a tappable boundary status text', 0, 4],
    ['lost tap focus', `before tap; focused=${productionApp}`, 0, 4],
    ['tap failed', 'could not send the native tap', 1, 4],
    ['no UI change', 'did not expose expected status UI text after tap', 1, 5],
  ])('blocks interaction evidence when the operation was not demonstrated (%s)', (stage, reason, tapCount, dumpCount) => {
    const { report, commands, screenshots } = runCapture('interaction', stage)
    expect(report).toMatchObject({
      status: 'captured', displaySizeRestoredAfterInteractionProofs: true,
      interactiveProofStatus: 'blocked-native-ui-verification',
      interactionProofs: [{ status: 'blocked-native-ui-verification', blockedReason: expect.stringContaining(reason) }],
    })
    expect(screenshots).toEqual([expect.stringMatching(/islemind-fixture-route\.png$/)])
    expect(commands.filter(args => args.includes('tap'))).toHaveLength(tapCount)
    expect(commands.filter(args => args.includes('uiautomator'))).toHaveLength(dumpCount)
    expect(() => assertNativeInteractionProofs(report, worklist)).not.toThrow()
  })

  it('reports Composer tools tap failure and does not attempt a route screenshot', () => {
    const composer = {
      ...capture,
      interaction: 'open-composer-tools',
      tapUiText: ['Recent chats'],
      preInteractionMustFindUiText: capture.mustFindUiText,
      mustFindUiText: [['Status details']],
    }
    const { report, commands, screenshots } = runCapture('route', 'tap failed', composer)
    expect(report).toMatchObject({
      status: 'blocked-native-ui-verification', captures: [], displaySizeRestored: true,
      errors: [expect.stringContaining('Composer tools trigger could not send the native tap')],
    })
    expect(commands.filter(args => args.includes('uiautomator'))).toHaveLength(2)
    expect(commands).not.toContainEqual(screenshotArgs)
    expect(screenshots).toEqual([])
    expect(() => assertBlockedNativeDeviceEvidenceResult(report)).not.toThrow()
  })

  describe.each(['route', 'interaction'])('%s logcat evidence', scope => {
    it.each([
      ['logcat command failed', 'native logcat read failed'],
      ['logcat empty', 'native logcat contained no readable entries'],
      ['logcat diagnostic only', 'native logcat contained no readable entries'],
      ['logcat fatal', 'native logcat reported 1 fatal error line'],
    ])('does not write a screenshot when the check cannot verify zero errors (%s)', (stage, reason) => {
      const { report, commands, screenshots } = runCapture(scope, stage)
      expect(commands.filter(args => args[2] === 'logcat')).toEqual(scope === 'route' ? [logcatArgs] : [logcatArgs, logcatArgs])
      if (scope === 'route') {
        expect(screenshots).toEqual([])
        expect(report).toMatchObject({
          status: 'failed', captures: [], displaySizeRestored: true, errors: [expect.stringContaining(reason)],
        })
        expect(process.exitCode).toBe(1)
      } else {
        expect(screenshots).toEqual([expect.stringMatching(/islemind-fixture-route\.png$/)])
        expect(report).toMatchObject({
          status: 'captured', interactiveProofStatus: 'blocked-native-ui-verification',
          displaySizeRestoredAfterInteractionProofs: true,
          captures: [{ logcatFatalErrors: 0 }],
          interactionProofs: [{ status: 'blocked-native-ui-verification', blockedReason: expect.stringContaining(reason) }],
        })
        expect(() => assertNativeInteractionProofs(report, worklist)).not.toThrow()
      }
    })
  })

  it('saves both kinds of capture when the isolated app has focus on both sides of each screenshot', () => {
    const { report, commands, screenshots } = runCapture()
    expect(screenshots).toEqual([
      expect.stringMatching(/islemind-fixture-route\.png$/), expect.stringMatching(/islemind-fixture-interaction\.png$/),
    ])
    expect(report).toMatchObject({
      status: 'captured', interactiveProofStatus: 'captured',
      captures: [{ screenshotMatchesDeviceViewport: true, logcatFatalErrors: 0 }],
      interactionProofs: [{ screenshotMatchesDeviceViewport: true, logcatFatalErrors: 0 }],
    })
    expect(() => assertNativeInteractionProofs(report, worklist)).not.toThrow()
    const tapIndex = commands.findIndex(args => args.includes('tap'))
    expect(commands.slice(tapIndex - 1, tapIndex + 1)).toEqual([focusArgs, ['-s', target, 'shell', 'input', 'tap', '100', '20']])
    const screenshotIndexes = commands.flatMap((args, index) => args.includes('screencap') ? [index] : [])
    expect(screenshotIndexes).toHaveLength(2)
    for (const index of screenshotIndexes) {
      expect(commands.slice(index - 1, index + 3)).toEqual([focusArgs, screenshotArgs, focusArgs, logcatArgs])
    }
  })

  it.each([null, '0', '', false])('rejects nonnumeric logcat counts (%p)', logcatFatalErrors => {
    const { report } = runCapture()
    report.interactionProofs[0].logcatFatalErrors = logcatFatalErrors
    expect(() => assertNativeInteractionProofs(report, worklist)).toThrow(/records zero fatal logcat errors/)
  })

  it.each([false, true])('rejects a viewport mismatch independently of the reported match flag (%s)', reportedMatch => {
    const { report } = runCapture()
    Object.assign(report.interactionProofs[0], {
      actualViewportPx: { width: 879, height: 1562 }, screenshotMatchesDeviceViewport: reportedMatch,
    })
    expect(() => assertNativeInteractionProofs(report, worklist)).toThrow(/PNG IHDR dimensions match the interaction viewport/)
  })

  it('requires an explicit match flag even when the dimensions match', () => {
    const { report } = runCapture()
    report.interactionProofs[0].screenshotMatchesDeviceViewport = false
    expect(() => assertNativeInteractionProofs(report, worklist)).toThrow(/interaction screenshot dimensions match the native device viewport/)
  })

  it('accepts matched screenshot dimensions in the rotated orientation', () => {
    const { report } = runCapture()
    report.interactionProofs[0].actualViewportPx = { width: 1562, height: 880 }
    expect(() => assertNativeInteractionProofs(report, worklist)).not.toThrow()
  })

  it('accepts missing or explicit pending results when the proof awaits recapture', () => {
    expect(() => assertNativeInteractionProofs({}, worklist)).not.toThrow()
    const report = {
      interactiveProofStatus: 'pending-native-recapture',
      interactionProofs: [{ ...proof, blockedReason: 'Pending native recapture' }],
    }
    expect(() => assertNativeInteractionProofs(report, worklist)).not.toThrow()
  })
})
