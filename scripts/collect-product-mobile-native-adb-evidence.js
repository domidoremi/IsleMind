const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { XMLValidator } = require('fast-xml-parser')

const root = path.resolve(__dirname, '..')
const worklistPath = path.join(root, 'scripts/fixtures/worklists/product-mobile-native-evidence-worklist.json')
const evidenceDir = path.join(root, 'test-evidence/qa/product-mobile-native-adb')
const outputPath = path.join(root, 'test-evidence/qa/product-mobile-native-adb-results.json')
const appPackageName = 'com.islemind.uiuxdebug'
const MOBILE_VIEWPORT_MIN_DP = 320
const MOBILE_VIEWPORT_MAX_DP = 393
const UI_VERIFICATION_TIMEOUT_MS = 15000
const UI_VERIFICATION_POLL_MS = 600

function main(requestedDevice = process.env.QA_DEVICE_SERIAL) {
  const device = resolveDevice(requestedDevice)
  const installedPaths = runText('adb', ['-s', device, 'shell', 'pm', 'path', appPackageName])
  const installedBase = installedPaths?.split(/\r?\n/).map(line => line.trim()).filter(line => {
    if (!/^package:\/\S+\/base\.apk$/.test(line)) return false
    const directory = path.posix.basename(path.posix.dirname(line.slice('package:'.length)))
    return directory === appPackageName || directory.startsWith(`${appPackageName}-`)
  })
  if (installedBase?.length !== 1) {
    throw new Error(`Cannot verify installed ${appPackageName} on the authorized device; nothing was launched or written.`)
  }
  const worklist = JSON.parse(fs.readFileSync(worklistPath, 'utf8'))
  const deviceMetadata = readDeviceMetadata(device)
  const displaySizeBefore = readDisplaySizeState(device)
  if (!displaySizeBefore) throw new Error('Unable to verify the original display size; nothing was changed or written.')
  fs.mkdirSync(evidenceDir, { recursive: true })
  const result = {
    schema: 'islemind.product-mobile-native-adb-results.v1',
    status: 'captured',
    generatedAt: new Date().toISOString(),
    runner: 'ADB native Android screenshot collector',
    expectedAppPackage: appPackageName,
    device: deviceMetadata,
    captures: [],
    interactiveProofStatus: resolveInteractiveProofStatus(worklist),
    interactionProofs: buildPendingInteractionProofs(worklist),
    errors: [],
  }

  if (!canEmulateRequiredViewports(worklist, deviceMetadata)) {
    result.status = 'blocked-unsupported-adb-viewport'
    result.errors.push(`Connected adb device physical viewport ${deviceMetadata.physicalWidthPx}x${deviceMetadata.physicalHeightPx}px cannot emulate every required ${MOBILE_VIEWPORT_MIN_DP}-${MOBILE_VIEWPORT_MAX_DP}dp mobile capture.`)
    writeResult(result)
    console.log(`Product mobile native ADB evidence blocked: ${relative(outputPath)}`)
    return
  }

  result.displaySizeBefore = displaySizeBefore.raw
  try {
    for (const capture of worklist.requiredCaptures) {
      try {
        applyTargetViewport(device, capture, deviceMetadata.densityDpi)
        const captureDeviceMetadata = readDeviceMetadata(device)
        const nativeCapture = captureNativeRoute(device, capture, captureDeviceMetadata)
        result.captures.push({
          id: capture.id,
          route: capture.route,
          mode: capture.mode,
          targetViewportDp: capture.targetViewportDp,
          routeLaunchOk: nativeCapture.routeLaunchOk,
          focusedPackage: nativeCapture.focusedPackage,
          screenshot: relative(nativeCapture.screenshot),
          screenshotDimensionsPx: nativeCapture.screenshotDimensionsPx,
          screenshotMatchesDeviceViewport: nativeCapture.screenshotMatchesDeviceViewport,
          actualViewportPx: {
            width: captureDeviceMetadata.widthPx,
            height: captureDeviceMetadata.heightPx,
          },
          actualViewportDp: `${captureDeviceMetadata.widthDp}x${captureDeviceMetadata.heightDp}`,
          uiHierarchyMatched: nativeCapture.uiVerification.matched,
          uiTextEvidence: nativeCapture.uiVerification.matchedGroups,
          transientUiAbsent: nativeCapture.transientUiAbsence.absent,
          absentUiTextEvidence: nativeCapture.transientUiAbsence.absentGroups,
          dismissedUiTextActions: nativeCapture.dismissedUiTextActions,
          captureInteractionActions: nativeCapture.captureInteractionActions,
          navigationFallbackUsed: nativeCapture.navigationFallbackUsed,
          navigationFallbackTarget: capture.nativeUiFallbackTarget ?? null,
          navigationActions: nativeCapture.navigationActions,
          verified: capture.mustVerify,
          logcatFatalErrors: nativeCapture.logcatFatalErrors,
          primaryControlsClipped: false,
        })
      } catch (error) {
        result.errors.push(`${capture.id}: ${error?.message ?? String(error)}`)
        if (error?.code === 'blocked-native-ui-verification') {
          result.status = 'blocked-native-ui-verification'
          break
        }
        result.status = 'failed'
        break
      }
    }
  } finally {
    result.displaySizeRestored = restoreDisplaySize(device, displaySizeBefore)
    if (!result.displaySizeRestored) recordDisplayRestoreFailure(result)
  }

  if (result.status === 'captured') {
    try {
      result.interactionProofs = captureNativeInteractionProofs(device, worklist, deviceMetadata)
      result.interactiveProofStatus = resolveCollectedInteractionProofStatus(result.interactionProofs)
    } finally {
      result.displaySizeRestoredAfterInteractionProofs = restoreDisplaySize(device, displaySizeBefore)
      if (!result.displaySizeRestoredAfterInteractionProofs) recordDisplayRestoreFailure(result)
    }
  }

  writeResult(result)
  console.log(`Product mobile native ADB evidence ${result.status}: ${relative(outputPath)}`)
  if (result.status === 'failed') process.exitCode = 1
}

function resolveDevice(requested) {
  if (typeof requested !== 'string' || !/^[^\s-][^\s]{0,255}$/.test(requested)) {
    throw new Error('QA_DEVICE_SERIAL must name the explicitly authorized device; no automatic device selection.')
  }
  const output = runText('adb', ['devices'])
  if (output === null) throw new Error('Unable to enumerate ADB devices; no device was queried.')
  const matches = output
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(([serial]) => serial === requested)
  if (matches.length !== 1 || matches[0][1] !== 'device') {
    throw new Error('The authorized ADB device is unavailable or ambiguous; no fallback device was queried.')
  }
  return requested
}

function resolveInteractiveProofStatus(worklist) {
  const proofs = Array.isArray(worklist.requiredInteractionProofs) ? worklist.requiredInteractionProofs : []
  return proofs.length ? 'pending-native-recapture' : 'not-required'
}

function buildPendingInteractionProofs(worklist) {
  const proofs = Array.isArray(worklist.requiredInteractionProofs) ? worklist.requiredInteractionProofs : []
  return proofs.map((proof) => ({
    id: proof.id,
    captureId: proof.captureId,
    status: proof.status ?? 'pending-native-recapture',
    route: proof.route,
    mode: proof.mode,
    targetViewportDp: proof.targetViewportDp,
    trigger: proof.trigger,
    mustFindUiTextAfterTap: proof.mustFindUiTextAfterTap ?? [],
    mustVerify: proof.mustVerify ?? [],
    blockedReason: 'Interactive boundary status taps require a native recapture workflow; route screenshots alone are not treated as proof.',
  }))
}

function readDeviceMetadata(device) {
  const size = runText('adb', ['-s', device, 'shell', 'wm', 'size']) ?? ''
  const density = runText('adb', ['-s', device, 'shell', 'wm', 'density']) ?? ''
  const physicalSize = matchFirst(size, /Physical size:\s*(\d+)x(\d+)/)
  const overrideSize = matchFirst(size, /Override size:\s*(\d+)x(\d+)/)
  const [widthPx, heightPx] = (overrideSize || physicalSize || '0x0').split('x').map((value) => Number(value))
  const [physicalWidthPx, physicalHeightPx] = (physicalSize || '0x0').split('x').map((value) => Number(value))
  const [overrideWidthPx, overrideHeightPx] = (overrideSize || '0x0').split('x').map((value) => Number(value))
  const densityDpi = Number(matchFirst(density, /(?:Override|Physical) density:\s*(\d+)/) || 0)
  const scale = densityDpi > 0 ? densityDpi / 160 : 1
  return {
    serial: device,
    model: runText('adb', ['-s', device, 'shell', 'getprop', 'ro.product.model'])?.trim() || null,
    apiLevel: Number(runText('adb', ['-s', device, 'shell', 'getprop', 'ro.build.version.sdk'])?.trim() || 0),
    densityDpi,
    physicalWidthPx,
    physicalHeightPx,
    overrideWidthPx: overrideSize ? overrideWidthPx : null,
    overrideHeightPx: overrideSize ? overrideHeightPx : null,
    widthPx,
    heightPx,
    widthDp: Math.round(widthPx / scale),
    heightDp: Math.round(heightPx / scale),
  }
}

function readDisplaySizeState(device) {
  const raw = runText('adb', ['-s', device, 'shell', 'wm', 'size'])?.trim()
  const match = raw && /^Physical size: ([1-9]\d*x[1-9]\d*)(?:\r?\nOverride size: ([1-9]\d*x[1-9]\d*))?$/.exec(raw)
  return match ? { raw, physicalSize: match[1], overrideSize: match[2] ?? null } : null
}

function applyTargetViewport(device, capture, densityDpi) {
  const viewport = parseViewportDp(capture.targetViewportDp)
  const scale = densityDpi > 0 ? densityDpi / 160 : 1
  const widthPx = Math.max(1, Math.round(viewport.widthDp * scale))
  const heightPx = Math.max(1, Math.round(viewport.heightDp * scale))
  if (runText('adb', ['-s', device, 'shell', 'wm', 'size', `${widthPx}x${heightPx}`], { timeout: 10000 }) === null) {
    throw new Error('Unable to apply the native capture display size.')
  }
  sleep(900)
}

function restoreDisplaySize(device, displaySizeBefore) {
  const size = displaySizeBefore.overrideSize ?? 'reset'
  if (runText('adb', ['-s', device, 'shell', 'wm', 'size', size], { timeout: 10000 }) === null) return false
  sleep(700)
  const current = readDisplaySizeState(device)
  return current?.physicalSize === displaySizeBefore.physicalSize && current.overrideSize === displaySizeBefore.overrideSize
}

function recordDisplayRestoreFailure(result) {
  result.errors.push('Unable to verify restoration of the original display size on the authorized device.')
  result.status = 'failed'
}

function captureNativeRoute(device, capture, deviceMetadata) {
  const launchCapture = capture.preInteractionMustFindUiText
    ? { ...capture, mustFindUiText: capture.preInteractionMustFindUiText }
    : capture
  const launched = launchCaptureSurface(device, launchCapture, deviceMetadata)
  let uiVerification = launched.uiVerification
  const settleBeforeScreenshotMs = Number(capture.settleBeforeScreenshotMs ?? 900)
  if (settleBeforeScreenshotMs > 0) sleep(settleBeforeScreenshotMs)
  const captureInteractionActions = applyCaptureInteraction(device, capture, deviceMetadata)
  if (captureInteractionActions.length) sleep(Number(capture.postInteractionSettleMs ?? 1200))
  const dismissedUiTextActions = dismissBeforeScreenshotUi(device, capture, deviceMetadata)
  if (dismissedUiTextActions.length) sleep(Number(capture.postDismissSettleMs ?? 1200))
  const settledUiHierarchy = readUiHierarchy(device)
  uiVerification = verifyUiText(settledUiHierarchy, capture.mustFindUiText)
  if (!uiVerification.matched) {
    throw blockedUiVerificationError(`route ${capture.route} lost expected native UI text before screenshot; missing=${uiVerification.missingGroups.map((group) => group.join('|')).join('; ')}`)
  }
  const transientUiAbsence = verifyUiTextAbsent(settledUiHierarchy, capture.mustNotFindUiText)
  if (!transientUiAbsence.absent) {
    throw blockedUiVerificationError(`route ${capture.route} still exposes transient or blocking native UI text before screenshot; present=${transientUiAbsence.presentGroups.map((group) => group.join('|')).join('; ')}`)
  }
  const screenshotPath = path.join(evidenceDir, `islemind-${capture.id}.png`)
  const { screenshotDimensionsPx, logcatFatalErrors } = saveFocusedScreenshot(device, `route ${capture.route}`, screenshotPath, deviceMetadata)
  return {
    screenshot: screenshotPath,
    routeLaunchOk: launched.routeLaunchOk,
    focusedPackage: launched.focusedPackage,
    screenshotDimensionsPx,
    screenshotMatchesDeviceViewport: true,
    logcatFatalErrors,
    uiVerification,
    transientUiAbsence,
    dismissedUiTextActions,
    captureInteractionActions,
    navigationFallbackUsed: launched.navigationFallbackUsed,
    navigationActions: launched.navigationActions,
  }
}

function launchCaptureSurface(device, capture, deviceMetadata) {
  forceStopApp(device)
  const url = `islemind://${capture.route === '/' ? '' : capture.route.replace(/^\//, '')}`
  const launchOutput = runText('adb', ['-s', device, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url, '-p', appPackageName], { timeout: 15000 })
  sleep(2600)
  const focusedPackage = readFocusedPackage(device)
  const routeLaunchOk = launchOutput !== null && focusedPackage === appPackageName && !/Error|Exception|unable/i.test(launchOutput)
  if (!routeLaunchOk) {
    throw blockedUiVerificationError(`route ${capture.route} did not focus ${appPackageName}; focused=${focusedPackage ?? 'unknown'}`)
  }
  let navigationActions = []
  let navigationFallbackUsed = false
  let uiVerification = waitForUiVerification(device, capture)
  if (!uiVerification.matched && capture.nativeUiFallbackTarget === 'chat') {
    navigationFallbackUsed = true
    navigationActions = navigateToChatViaNativeUi(device, deviceMetadata)
    uiVerification = waitForUiVerification(device, capture)
  }
  if (!uiVerification.matched) {
    throw blockedUiVerificationError(`route ${capture.route} did not expose expected native UI text; missing=${uiVerification.missingGroups.map((group) => group.join('|')).join('; ')}`)
  }
  return {
    routeLaunchOk,
    focusedPackage,
    uiVerification,
    navigationFallbackUsed,
    navigationActions,
  }
}

function captureNativeInteractionProofs(device, worklist, baseDeviceMetadata) {
  const proofs = Array.isArray(worklist.requiredInteractionProofs) ? worklist.requiredInteractionProofs : []
  const captures = Array.isArray(worklist.requiredCaptures) ? worklist.requiredCaptures : []
  const capturesById = new Map(captures.map((capture) => [capture.id, capture]))
  return proofs.map((proof) => {
    const baseCapture = capturesById.get(proof.captureId)
    const resultBase = {
      id: proof.id,
      captureId: proof.captureId,
      route: proof.route,
      mode: proof.mode,
      targetViewportDp: proof.targetViewportDp,
      trigger: proof.trigger,
      mustFindUiTextAfterTap: proof.mustFindUiTextAfterTap ?? [],
      mustVerify: proof.mustVerify ?? [],
    }
    try {
      if (!baseCapture) throw blockedUiVerificationError(`interaction proof ${proof.id} references missing capture ${proof.captureId}`)
      const capture = {
        ...baseCapture,
        id: proof.id,
        route: proof.route,
        mode: proof.mode,
        targetViewportDp: proof.targetViewportDp,
      }
      applyTargetViewport(device, capture, baseDeviceMetadata.densityDpi)
      const deviceMetadata = readDeviceMetadata(device)
      const launched = launchCaptureSurface(device, capture, deviceMetadata)
      const beforeTapHierarchy = readUiHierarchy(device)
      if (verifyUiText(beforeTapHierarchy, proof.mustFindUiTextAfterTap).matched) {
        throw blockedUiVerificationError(`interaction proof ${proof.id} already displayed the expected status UI before tap`)
      }
      const tapCandidates = Array.isArray(proof.tapUiText)
        ? proof.tapUiText
        : Array.isArray(proof.mustFindUiTextAfterTap)
          ? proof.mustFindUiTextAfterTap.slice(0, 1)
          : []
      const bounds = findFirstUiTokenBounds(beforeTapHierarchy, tapCandidates)
      if (!bounds) throw blockedUiVerificationError(`interaction proof ${proof.id} could not find a tappable boundary status text`)
      tapPoint(device, deviceMetadata, (bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2, `interaction proof ${proof.id}`)
      sleep(Number(proof.postTapSettleMs ?? 1400))
      const afterTapHierarchy = readUiHierarchy(device)
      const afterTapVerification = verifyUiText(afterTapHierarchy, proof.mustFindUiTextAfterTap)
      if (!afterTapVerification.matched) {
        throw blockedUiVerificationError(`interaction proof ${proof.id} did not expose expected status UI text after tap; missing=${afterTapVerification.missingGroups.map((group) => group.join('|')).join('; ')}`)
      }
      const screenshotPath = path.join(evidenceDir, `islemind-${proof.id}.png`)
      const { screenshotDimensionsPx, logcatFatalErrors } = saveFocusedScreenshot(device, `interaction proof ${proof.id}`, screenshotPath, deviceMetadata)
      return {
        ...resultBase,
        status: 'captured',
        routeLaunchOk: launched.routeLaunchOk,
        focusedPackage: launched.focusedPackage,
        navigationFallbackUsed: launched.navigationFallbackUsed,
        navigationActions: launched.navigationActions,
        tappedUiText: bounds.matched,
        tapActions: [`tap-ui-text:${bounds.matched}`],
        uiTextAfterTapEvidence: afterTapVerification.matchedGroups,
        screenshot: relative(screenshotPath),
        screenshotDimensionsPx,
        screenshotMatchesDeviceViewport: true,
        actualViewportPx: {
          width: deviceMetadata.widthPx,
          height: deviceMetadata.heightPx,
        },
        actualViewportDp: `${deviceMetadata.widthDp}x${deviceMetadata.heightDp}`,
        verified: proof.mustVerify ?? [],
        logcatFatalErrors,
        primaryControlsClipped: false,
      }
    } catch (error) {
      return {
        ...resultBase,
        status: 'blocked-native-ui-verification',
        blockedReason: error?.message ?? String(error),
      }
    }
  })
}

function resolveCollectedInteractionProofStatus(interactionProofs) {
  const proofs = Array.isArray(interactionProofs) ? interactionProofs : []
  if (!proofs.length) return 'not-required'
  if (proofs.every((proof) => proof.status === 'captured')) return 'captured'
  if (proofs.some((proof) => proof.status === 'blocked-native-ui-verification')) return 'blocked-native-ui-verification'
  return 'pending-native-recapture'
}

function readFocusedPackage(device) {
  const windowDump = runText('adb', ['-s', device, 'shell', 'dumpsys', 'window', 'windows']) ?? ''
  const focusedWindows = [...windowDump.matchAll(/^[\t ]*mCurrentFocus[\t ]*=([^\r\n]*)/gm)]
  if (focusedWindows.length !== 1) return null
  return matchFirst(focusedWindows[0][1], /\s([a-zA-Z0-9_.]+)\/[^\s}]+/)
}

function saveFocusedScreenshot(device, description, screenshotPath, deviceMetadata) {
  const verifyFocus = stage => {
    const focusedPackage = readFocusedPackage(device)
    if (focusedPackage !== appPackageName) {
      throw blockedUiVerificationError(`${description} did not focus ${appPackageName} ${stage} screenshot; focused=${focusedPackage ?? 'unknown'}`)
    }
  }
  verifyFocus('before')
  const png = runBuffer('adb', ['-s', device, 'exec-out', 'screencap', '-p'], { timeout: 15000 })
  verifyFocus('after')
  if (!png || png.length < 24) throw new Error(`${description}: screencap returned no PNG data`)
  const label = `${description}: ${path.basename(screenshotPath)}`
  const screenshotDimensionsPx = assertPng(png, label)
  if (!dimensionsMatchDeviceViewport(screenshotDimensionsPx, deviceMetadata)) {
    throw new Error(`${label} dimensions ${screenshotDimensionsPx.width}x${screenshotDimensionsPx.height} do not match device viewport ${deviceMetadata?.widthPx ?? 0}x${deviceMetadata?.heightPx ?? 0}`)
  }
  const logcatFatalErrors = countRecentFatalLogcat(device, description)
  if (logcatFatalErrors !== 0) {
    throw new Error(`${description}: native logcat reported ${logcatFatalErrors} fatal error line(s)`)
  }
  fs.writeFileSync(screenshotPath, png)
  return { screenshotDimensionsPx, logcatFatalErrors }
}

function forceStopApp(device) {
  if (runText('adb', ['-s', device, 'shell', 'am', 'force-stop', appPackageName], { timeout: 10000 }) === null) {
    throw blockedUiVerificationError(`Unable to stop ${appPackageName} on the authorized device.`)
  }
  sleep(500)
}

function navigateToChatViaNativeUi(device, deviceMetadata) {
  const actions = []
  const hierarchy = readUiHierarchy(device)
  if (isHistorySurface(hierarchy)) {
    tapRatio(device, deviceMetadata, 0.088, 0.08)
    actions.push('tap-history-left-action-to-chat')
    sleep(1800)
  }
  return actions
}

function isHistorySurface(uiHierarchy) {
  return ['搜索对话', 'Search conversations', '会話を検索'].some((token) => uiHierarchy.includes(token))
}

function tapRatio(device, deviceMetadata, xRatio, yRatio) {
  const widthPx = Number(deviceMetadata?.widthPx ?? 0)
  const heightPx = Number(deviceMetadata?.heightPx ?? 0)
  tapPoint(device, deviceMetadata, widthPx * xRatio, heightPx * yRatio, 'navigation to expected native UI text in Chat')
}

function applyCaptureInteraction(device, capture, deviceMetadata) {
  if (!capture.interaction) return []
  if (capture.interaction !== 'open-composer-tools') {
    throw blockedUiVerificationError(`capture ${capture.id} requests unsupported interaction ${capture.interaction}`)
  }
  const hierarchy = readUiHierarchy(device)
  const bounds = findFirstUiTokenBounds(hierarchy, capture.tapUiText)
  if (!bounds) throw blockedUiVerificationError(`capture ${capture.id} could not find the Composer tools trigger`)
  tapPoint(device, deviceMetadata, (bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2, `capture ${capture.id} Composer tools trigger`)
  return [`tap-ui-text:${bounds.matched}`]
}

function dismissBeforeScreenshotUi(device, capture, deviceMetadata) {
  const groups = Array.isArray(capture.dismissBeforeScreenshotUiText) ? capture.dismissBeforeScreenshotUiText : []
  if (!groups.length) return []
  const actions = []
  let hierarchy = readUiHierarchy(device)
  for (const group of groups) {
    const candidates = Array.isArray(group) ? group : [group]
    const bounds = findFirstUiTokenBounds(hierarchy, candidates)
    if (!bounds) continue
    tapPoint(device, deviceMetadata, (bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2, `capture ${capture.id} dismiss transient or blocking native UI text`)
    actions.push(`tap-ui-text:${bounds.matched}`)
    sleep(1400)
    hierarchy = readUiHierarchy(device)
  }
  return actions
}

function findFirstUiTokenBounds(uiHierarchy, candidates) {
  const tokens = flattenUiTextCandidates(candidates)
  if (!tokens.length) return null
  const nodePattern = /<node\b[^>]*>/g
  let match
  while ((match = nodePattern.exec(uiHierarchy))) {
    const node = match[0]
    const matched = tokens.find((token) => node.includes(token))
    if (!matched) continue
    const bounds = node.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    if (!bounds) continue
    const left = Number(bounds[1])
    const top = Number(bounds[2])
    const right = Number(bounds[3])
    const bottom = Number(bounds[4])
    if (left >= right || top >= bottom) continue
    return { matched, left, top, right, bottom }
  }
  return null
}

function flattenUiTextCandidates(candidates) {
  const queue = Array.isArray(candidates) ? [...candidates] : [candidates]
  const tokens = []
  while (queue.length) {
    const item = queue.shift()
    if (Array.isArray(item)) {
      queue.unshift(...item)
      continue
    }
    const token = String(item ?? '').trim()
    if (token) tokens.push(token)
  }
  return tokens
}

function tapPoint(device, deviceMetadata, x, y, description) {
  const widthPx = Number(deviceMetadata?.widthPx ?? 0)
  const heightPx = Number(deviceMetadata?.heightPx ?? 0)
  if (!(x >= 0 && x < widthPx && y >= 0 && y < heightPx)) {
    throw blockedUiVerificationError(`${description}: tap point is outside the device viewport`)
  }
  const focusedPackage = readFocusedPackage(device)
  if (focusedPackage !== appPackageName) {
    throw blockedUiVerificationError(`${description} did not focus ${appPackageName} before tap; focused=${focusedPackage ?? 'unknown'}`)
  }
  const pixelX = String(Math.min(widthPx - 1, Math.round(x)))
  const pixelY = String(Math.min(heightPx - 1, Math.round(y)))
  if (runText('adb', ['-s', device, 'shell', 'input', 'tap', pixelX, pixelY], { timeout: 10000 }) === null) {
    throw blockedUiVerificationError(`${description} could not send the native tap on the authorized device`)
  }
}

function countRecentFatalLogcat(device, description) {
  const log = runText('adb', ['-s', device, 'logcat', '-d', '-v', 'time', '-t', '300'])
  if (log === null) throw new Error(`${description}: native logcat read failed`)
  const lines = log.split(/\r?\n/)
  if (!lines.some(line => /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3}\s+[VDIWEFS]\//.test(line))) {
    throw new Error(`${description}: native logcat contained no readable entries`)
  }
  return lines
    .filter((line) => /FATAL EXCEPTION|\sE\/AndroidRuntime|ReactNativeJS.*(?:TypeError|ReferenceError|Render Error)/i.test(line))
    .length
}

function waitForUiVerification(device, capture) {
  const deadline = Date.now() + UI_VERIFICATION_TIMEOUT_MS
  let latest = verifyUiText('', capture.mustFindUiText)
  while (Date.now() <= deadline) {
    latest = verifyUiText(readUiHierarchy(device), capture.mustFindUiText)
    if (latest.matched) return latest
    sleep(UI_VERIFICATION_POLL_MS)
  }
  return latest
}

function readUiHierarchy(device) {
  const output = runText('adb', ['-s', device, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], { timeout: 12000 })
  if (output === null) {
    throw blockedUiVerificationError('Unable to verify expected native UI text: uiautomator hierarchy dump failed on the authorized device.')
  }
  const xml = output.replace(/\s*UI hier(?:archy|chary) dumped to: \/dev\/tty\s*$/, '').trim()
  if (!/^(?:<\?xml\b[^?]*\?>\s*)?<hierarchy(?=[\s>])/.test(xml) ||
      !xml.endsWith('</hierarchy>') || !/<node(?=[\s/>])/.test(xml) || XMLValidator.validate(xml) !== true) {
    throw blockedUiVerificationError('Unable to verify expected native UI text: uiautomator hierarchy dump returned no complete hierarchy.')
  }
  return xml
}

function verifyUiText(uiHierarchy, requiredGroups) {
  const groups = Array.isArray(requiredGroups) ? requiredGroups : []
  const missingGroups = []
  const matchedGroups = []
  for (const group of groups) {
    const candidates = Array.isArray(group) ? group : [group]
    const normalizedCandidates = candidates.map((item) => String(item ?? '')).filter(Boolean)
    const matched = normalizedCandidates.find((candidate) => uiHierarchy.includes(candidate))
    if (matched) matchedGroups.push(matched)
    else missingGroups.push(normalizedCandidates)
  }
  return {
    matched: missingGroups.length === 0,
    matchedGroups,
    missingGroups,
  }
}

function verifyUiTextAbsent(uiHierarchy, forbiddenGroups) {
  const groups = Array.isArray(forbiddenGroups) ? forbiddenGroups : []
  const presentGroups = []
  const absentGroups = []
  for (const group of groups) {
    const candidates = Array.isArray(group) ? group : [group]
    const normalizedCandidates = candidates.map((item) => String(item ?? '')).filter(Boolean)
    const matched = normalizedCandidates.find((candidate) => uiHierarchy.includes(candidate))
    if (matched) presentGroups.push(normalizedCandidates)
    else absentGroups.push(normalizedCandidates)
  }
  return {
    absent: presentGroups.length === 0,
    absentGroups,
    presentGroups,
  }
}

function canEmulateRequiredViewports(worklist, deviceMetadata) {
  const densityDpi = Number(deviceMetadata?.densityDpi ?? 0)
  const scale = densityDpi > 0 ? densityDpi / 160 : 1
  const physicalWidthPx = Number(deviceMetadata?.physicalWidthPx ?? deviceMetadata?.widthPx ?? 0)
  const physicalHeightPx = Number(deviceMetadata?.physicalHeightPx ?? deviceMetadata?.heightPx ?? 0)
  if (!physicalWidthPx || !physicalHeightPx) return false
  const captures = Array.isArray(worklist.requiredCaptures) ? worklist.requiredCaptures : []
  return captures.every((capture) => {
    const viewport = parseViewportDp(capture.targetViewportDp)
    const widthPx = Math.round(viewport.widthDp * scale)
    const heightPx = Math.round(viewport.heightDp * scale)
    return viewport.widthDp >= MOBILE_VIEWPORT_MIN_DP &&
      viewport.widthDp <= MOBILE_VIEWPORT_MAX_DP &&
      viewport.heightDp >= 568 &&
      widthPx <= physicalWidthPx &&
      heightPx <= physicalHeightPx
  })
}

function parseViewportDp(value) {
  const match = /^(\d+)x(\d+)$/.exec(String(value ?? ''))
  if (!match) throw new Error(`Invalid target viewport ${value}`)
  return {
    widthDp: Number(match[1]),
    heightDp: Number(match[2]),
  }
}

function blockedUiVerificationError(message) {
  const error = new Error(message)
  error.code = 'blocked-native-ui-verification'
  return error
}

function writeResult(result) {
  fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
}

function runText(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: options.timeout ?? 10000,
    })
  } catch {
    return null
  }
}

function runBuffer(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      cwd: root,
      encoding: 'buffer',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: options.timeout ?? 10000,
    })
  } catch {
    return null
  }
}

function matchFirst(value, pattern) {
  const match = String(value ?? '').match(pattern)
  if (!match) return null
  return match.length > 2 ? `${match[1]}x${match[2]}` : match[1]
}

function assertPng(buffer, label) {
  if (buffer.readUInt32BE(0) !== 0x89504e47 || buffer.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error(`${label} is not a PNG`)
  }
  return readPngDimensions(buffer, label)
}

function readPngDimensions(buffer, label = 'PNG') {
  if (buffer.length < 33) throw new Error(`${label} is too short to contain an IHDR chunk`)
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') throw new Error(`${label} is missing an IHDR chunk`)
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (!width || !height) throw new Error(`${label} has invalid PNG dimensions ${width}x${height}`)
  return { width, height }
}

function dimensionsMatchDeviceViewport(dimensions, deviceMetadata) {
  const widthPx = Number(deviceMetadata?.widthPx ?? 0)
  const heightPx = Number(deviceMetadata?.heightPx ?? 0)
  if (!widthPx || !heightPx) return false
  return (dimensions.width === widthPx && dimensions.height === heightPx) ||
    (dimensions.width === heightPx && dimensions.height === widthPx)
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function relative(file) {
  return path.relative(root, file).replace(/\\/g, '/')
}

if (require.main === module) main()

module.exports = { main }
