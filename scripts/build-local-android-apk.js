const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { normalizeVariant, supportedVariants } = require('./model-catalog')
const { apkOutputDirName, formatApkArtifactName } = require('./release-artifact-contract')
const {
  assertReleaseInputsUnchanged,
  captureReleaseBuildArtifact,
  captureReleaseBuildInputs,
  snapshotReleaseInputs,
  writeReleaseSourceSnapshot,
} = require('./release-freshness-contract')
const { resolveAndroidReleaseOptimization } = require('./android-release-build-contract')
const { selectAndroidJavaHome, assertQualifiedNodeRuntime } = require('./android-build-toolchain')

const projectRoot = path.resolve(__dirname, '..')
const androidDir = path.join(projectRoot, 'android')
const reactNativeAndroidDir = path.join(projectRoot, 'node_modules', 'react-native', 'ReactAndroid')
const onnxruntimeAndroidDir = path.join(projectRoot, 'node_modules', 'onnxruntime-react-native', 'android')
const androidManifestPath = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml')
const outputDir = path.join(projectRoot, apkOutputDirName)
const packageJson = require(path.join(projectRoot, 'package.json'))
const apkOutputWaitMs = 10 * 60 * 1000
const apkOutputPollMs = 2000
const gradleNativeRetryAttempts = 3
const preferredCmakeVersions = ['3.22.1', '4.1.2']
const androidReleaseSigningProperties = [
  'ISLEMIND_UPLOAD_STORE_FILE',
  'ISLEMIND_UPLOAD_STORE_PASSWORD',
  'ISLEMIND_UPLOAD_KEY_ALIAS',
  'ISLEMIND_UPLOAD_KEY_PASSWORD',
]
const releaseBuildPasses = [
  {
    label: 'universal-64',
    arch: 'universal-64',
    abiFilters: 'arm64-v8a,x86_64',
    reactNativeArchitectures: 'arm64-v8a,x86_64',
    enableAbiSplits: 'false',
    universalApk: 'false',
    required: ['universal-64'],
  },
  {
    label: 'arm64-v8a',
    arch: 'arm64-v8a',
    abiFilters: 'arm64-v8a',
    reactNativeArchitectures: 'arm64-v8a',
    enableAbiSplits: 'false',
    universalApk: 'false',
    required: ['arm64-v8a'],
  },
  {
    label: 'x86_64',
    arch: 'x86_64',
    abiFilters: 'x86_64',
    reactNativeArchitectures: 'x86_64',
    enableAbiSplits: 'false',
    universalApk: 'false',
    required: ['x86_64'],
  },
  {
    label: 'armeabi-v7a-legacy',
    arch: 'armeabi-v7a-legacy',
    abiFilters: 'armeabi-v7a',
    reactNativeArchitectures: 'armeabi-v7a',
    enableAbiSplits: 'false',
    universalApk: 'false',
    required: ['armeabi-v7a-legacy'],
  },
]

function parseArgs(argv) {
  const args = {
    variant: 'no-model',
    buildType: 'debug',
    clean: false,
    runChecks: false,
    installDevice: '',
    releaseArch: '',
    optimizeRelease: false,
    unsigned: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item === '--variant') {
      args.variant = argv[index + 1]
      index += 1
    } else if (item.startsWith('--variant=')) {
      args.variant = item.slice('--variant='.length)
    } else if (item === '--all-variants') {
      args.variant = 'all'
    } else if (item === '--release') {
      args.buildType = 'release'
    } else if (item === '--debug') {
      args.buildType = 'debug'
    } else if (item === '--clean') {
      args.clean = true
    } else if (item === '--checks') {
      args.runChecks = true
    } else if (item === '--install-device') {
      args.installDevice = argv[index + 1] || ''
      index += 1
    } else if (item.startsWith('--install-device=')) {
      args.installDevice = item.slice('--install-device='.length)
    } else if (item === '--release-arch') {
      args.releaseArch = argv[index + 1] || ''
      index += 1
    } else if (item.startsWith('--release-arch=')) {
      args.releaseArch = item.slice('--release-arch='.length)
    } else if (item === '--optimize-release') {
      args.optimizeRelease = true
    } else if (item === '--unsigned') {
      args.unsigned = true
    }
  }
  args.variant = args.variant === 'all' ? 'all' : normalizeVariant(args.variant)
  if (![...supportedVariants(), 'all'].includes(args.variant)) {
    throw new Error(`Unsupported --variant "${args.variant}". Use no-model, with-model-small, or --all-variants.`)
  }
  if (!['debug', 'release'].includes(args.buildType)) {
    throw new Error(`Unsupported build type "${args.buildType}".`)
  }
  resolveAndroidReleaseOptimization(args)
  if (args.unsigned && (args.buildType !== 'release' || args.installDevice)) {
    throw new Error('--unsigned requires --release and cannot be installed before legitimate signing.')
  }
  if (args.releaseArch && args.buildType !== 'release') {
    throw new Error('--release-arch can only be used with --release.')
  }
  if (args.releaseArch && !releaseBuildPasses.some((pass) => pass.arch === args.releaseArch)) {
    throw new Error(`Unsupported --release-arch "${args.releaseArch}". Use ${releaseBuildPasses.map((pass) => pass.arch).join(', ')}.`)
  }
  return args
}

function commandName(command) {
  if (command === 'node') return process.execPath
  return process.platform === 'win32' ? `${command}.cmd` : command
}

function gradleCommand() {
  return process.platform === 'win32' ? 'gradlew.bat' : './gradlew'
}

function envPathKey(env) {
  if (Object.prototype.hasOwnProperty.call(env, 'Path')) return 'Path'
  if (Object.prototype.hasOwnProperty.call(env, 'PATH')) return 'PATH'
  const existing = Object.keys(env).find((key) => key.toLowerCase() === 'path')
  return existing || 'PATH'
}

function childEnv(overrides = {}) {
  const env = { ...process.env, ...overrides }
  // JDK 24+ prints a restricted-method WARNING that AGP's CMake/Prefab tasks treat as fatal;
  // the warning originates in Gradle daemons spawned outside the daemon JVM, so it must be
  // suppressed through the environment inherited by every child JVM.
  const nativeAccessFlag = '--enable-native-access=ALL-UNNAMED'
  if (!String(env.JAVA_TOOL_OPTIONS || '').includes(nativeAccessFlag)) {
    env.JAVA_TOOL_OPTIONS = [env.JAVA_TOOL_OPTIONS, nativeAccessFlag].filter(Boolean).join(' ')
  }
  if (!Object.prototype.hasOwnProperty.call(overrides, 'FORCE_COLOR')) {
    delete env.FORCE_COLOR
  }
  if (!Object.prototype.hasOwnProperty.call(overrides, 'NO_COLOR')) {
    delete env.NO_COLOR
  }
  if (env.FORCE_COLOR && env.NO_COLOR) {
    delete env.NO_COLOR
  }
  return env
}

function androidBuildEnv(overrides = {}) {
  const javaHome = selectAndroidJavaHome()
  const env = childEnv({ ...overrides })
  if (javaHome) {
    env.JAVA_HOME = javaHome
    const javaBin = path.join(javaHome, 'bin')
    const pathKey = envPathKey(env)
    env[pathKey] = `${javaBin}${path.delimiter}${env[pathKey] || ''}`
  }
  return env
}

function releaseEnv(overrides = {}) {
  return androidBuildEnv({ NODE_ENV: 'production', ...overrides })
}

function run(command, args, options = {}) {
  const label = [command, ...args].join(' ')
  console.log(`\n> ${label}`)
  const isWindowsScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
  const executable = isWindowsScript ? (process.env.ComSpec || 'cmd.exe') : command
  const spawnArgs = isWindowsScript ? ['/d', '/s', '/c', command, ...args] : args
  const result = spawnSync(executable, spawnArgs, {
    cwd: options.cwd || projectRoot,
    env: childEnv(options.env),
    shell: false,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}.`)
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function removeDir(dir) {
  if (!fs.existsSync(dir)) return
  let lastError = null
  const attempts = 8
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 })
      return
    } catch (error) {
      lastError = error
      if (!isRetryableRemoveError(error) || attempt === attempts) break
      sleep(Math.min(1000 * attempt, 5000))
    }
  }
  const detail = lastError?.code ? `${lastError.code}: ${lastError.message}` : String(lastError)
  throw new Error(`Could not remove ${dir} after ${attempts} attempts. Last error: ${detail}`)
}

function isRetryableRemoveError(error) {
  return ['EBUSY', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error?.code)
}

function removeNativeBuildOutputs(buildType) {
  const dirs = [
    path.join(androidDir, 'app', '.cxx'),
    path.join(reactNativeAndroidDir, '.cxx'),
    path.join(reactNativeAndroidDir, 'build'),
    path.join(onnxruntimeAndroidDir, '.cxx'),
    path.join(onnxruntimeAndroidDir, 'build'),
    path.join(androidDir, 'app', 'build', 'intermediates', 'merged_native_libs', buildType),
    path.join(androidDir, 'app', 'build', 'intermediates', 'stripped_native_libs', buildType),
    path.join(androidDir, 'app', 'build', 'intermediates', 'incremental', `package${capitalizeBuildType(buildType)}`),
    path.join(androidDir, 'app', 'build', 'outputs', 'apk', buildType),
  ]
  const failures = []
  for (const dir of dirs) {
    try {
      removeDir(dir)
    } catch (error) {
      failures.push({ dir, error })
    }
  }
  return failures
}

function capitalizeBuildType(buildType) {
  return `${buildType.slice(0, 1).toUpperCase()}${buildType.slice(1)}`
}

function runGradleAssembleWithNativeRetry(args, env, source) {
  const buildType = args[0] === 'assembleRelease' ? 'release' : 'debug'
  let lastError = null
  for (let attempt = 1; attempt <= gradleNativeRetryAttempts; attempt += 1) {
    try {
      assertReleaseInputsUnchanged(projectRoot, source)
    } catch (sourceError) {
      if (lastError) throw new AggregateError([lastError, sourceError], `${lastError.message}; ${sourceError.message}`)
      throw sourceError
    }
    let gradleError = null
    try {
      run(gradleCommand(), args, { cwd: androidDir, env: androidBuildEnv(env) })
    } catch (error) {
      gradleError = error
    }
    try {
      assertReleaseInputsUnchanged(projectRoot, source)
    } catch (sourceError) {
      if (gradleError) throw new AggregateError([gradleError, sourceError], `${gradleError.message}; ${sourceError.message}`)
      throw sourceError
    }
    if (!gradleError) return
    lastError = gradleError
    if (attempt === gradleNativeRetryAttempts) break
    console.warn(`Gradle failed; clearing native/package build outputs and retrying (${attempt}/${gradleNativeRetryAttempts - 1}).`)
    const cleanupFailures = removeNativeBuildOutputs(buildType)
    for (const failure of cleanupFailures) {
      const detail = failure.error?.code ? `${failure.error.code}: ${failure.error.message}` : String(failure.error)
      console.warn(`Could not remove ${failure.dir}; continuing retry. ${detail}`)
    }
  }
  throw lastError
}

function allowReleaseCleartextTraffic() {
  if (!fs.existsSync(androidManifestPath)) {
    throw new Error(`AndroidManifest.xml was not found at ${androidManifestPath}. Run expo prebuild first.`)
  }
  const source = fs.readFileSync(androidManifestPath, 'utf8')
  if (source.includes('android:usesCleartextTraffic=')) return
  const next = source.replace(/<application\b([^>]*)>/, '<application$1 android:usesCleartextTraffic="true">')
  if (next === source) {
    throw new Error('Could not find the Android application tag to allow user-configured HTTP MCP endpoints.')
  }
  fs.writeFileSync(androidManifestPath, next)
}

function ensureAndroidLocalProperties() {
  const sdkDir = resolveAndroidSdkDir()
  if (!sdkDir) return
  const localPropertiesPath = path.join(androidDir, 'local.properties')
  const properties = readLocalProperties(localPropertiesPath)
  properties.set('sdk.dir', sdkDir)
  const cmakeDir = resolvePreferredCmakeDir(sdkDir)
  if (cmakeDir) {
    properties.set('cmake.dir', cmakeDir)
  }
  writeLocalProperties(localPropertiesPath, properties)
}

function resolveAndroidSdkDir() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    readLocalProperties(path.join(androidDir, 'local.properties')).get('sdk.dir'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    const normalized = path.resolve(candidate)
    if (fs.existsSync(normalized)) return normalized
  }
  return ''
}

function resolvePreferredCmakeDir(sdkDir) {
  for (const version of preferredCmakeVersions) {
    const cmakeDir = path.join(sdkDir, 'cmake', version)
    const cmakeExecutable = path.join(cmakeDir, 'bin', process.platform === 'win32' ? 'cmake.exe' : 'cmake')
    if (fs.existsSync(cmakeExecutable)) return cmakeDir
  }
  return ''
}

function readLocalProperties(filePath) {
  const properties = new Map()
  if (!fs.existsSync(filePath)) return properties
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 0) continue
    const key = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim().replace(/\\:/g, ':').replace(/\\\\/g, '\\')
    if (key) properties.set(key, value)
  }
  return properties
}

function writeLocalProperties(filePath, properties) {
  const body = [...properties.entries()]
    .map(([key, value]) => `${key}=${formatLocalPropertyValue(value)}`)
    .join('\n')
  fs.writeFileSync(filePath, `${body}\n`, 'utf8')
}

function formatLocalPropertyValue(value) {
  return path.resolve(value).replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1\\:')
}

function writeSha256File(filePath, hash) {
  const checksumPath = `${filePath}.sha256`
  fs.writeFileSync(checksumPath, `${hash}  ${path.basename(filePath)}`, 'ascii')
  return checksumPath
}

function writeReleaseSidecars(artifact, workspace) {
  writeSha256File(artifact.path, artifact.apk.sha256)
  writeReleaseSourceSnapshot(projectRoot, artifact.path, { build: artifact, workspace })
}

function listApks(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.apk'))
    .map((name) => path.join(dir, name))
}

function waitForApks(dir, timeoutMs = apkOutputWaitMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const apks = listApks(dir)
    if (apks.length) return apks
    sleep(apkOutputPollMs)
  }
  return listApks(dir)
}

function copyOutputs(variant, buildType, pass, artifactBuildType = buildType) {
  const sourceDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', buildType)
  const apks = waitForApks(sourceDir)
  if (!apks.length) {
    throw new Error(`No APK files were found in ${sourceDir}.`)
  }
  ensureDir(outputDir)
  const copied = []
  if (buildType === 'release' && pass?.arch) {
    if (apks.length !== 1) {
      throw new Error(`Expected exactly one APK for release pass ${pass.label}, found ${apks.length}: ${apks.map((apk) => path.basename(apk)).join(', ')}`)
    }
    const targetName = formatApkArtifactName({ version: packageJson.version, buildType: artifactBuildType, variant, arch: pass.arch })
    const target = path.join(outputDir, targetName)
    fs.copyFileSync(apks[0], target)
    copied.push(target)
    if (artifactBuildType === 'release') assertReleaseOutputs(copied, variant, pass, artifactBuildType)
    return copied
  }
  for (const apk of apks) {
    const base = path.basename(apk)
    const arch = inferArch(base, pass)
    const targetName = formatApkArtifactName({ version: packageJson.version, buildType: artifactBuildType, variant, arch })
    const target = path.join(outputDir, targetName)
    fs.copyFileSync(apk, target)
    copied.push(target)
  }
  if (buildType === 'release' && artifactBuildType === 'release') {
    assertReleaseOutputs(copied, variant, pass)
  }
  return copied
}

function inferArch(fileName, pass) {
  if (fileName.includes('universal')) return pass?.label === '64-bit' ? 'universal-64' : 'universal'
  if (fileName.includes('arm64-v8a')) return 'arm64-v8a'
  if (fileName.includes('armeabi-v7a')) return pass?.label === '32-bit legacy' ? 'armeabi-v7a-legacy' : 'armeabi-v7a'
  if (fileName.includes('x86_64')) return 'x86_64'
  if (fileName.includes('x86')) return 'x86'
  return 'universal'
}

function assertReleaseOutputs(outputs, variant, pass, artifactBuildType = 'release') {
  const required = pass?.required ?? ['universal-64', 'arm64-v8a', 'x86_64', 'armeabi-v7a-legacy']
  const missing = required.filter((arch) => {
    const expected = formatApkArtifactName({ version: packageJson.version, buildType: artifactBuildType, variant, arch })
    return !outputs.some((output) => path.basename(output) === expected)
  })
  if (missing.length) {
    throw new Error(`Release build for ${variant}${pass ? ` (${pass.label})` : ''} is missing APK split(s): ${missing.join(', ')}.`)
  }
}

function resolveLocalReleaseSigningMode(args) {
  if (args.unsigned) return { mode: 'unsigned', env: {} }
  const values = new Map(androidReleaseSigningProperties.map((name) => [
    name,
    process.env[`ORG_GRADLE_PROJECT_${name}`] || process.env[name] || '',
  ]))
  const configured = androidReleaseSigningProperties.filter((name) => String(values.get(name)).trim())
  if (!configured.length) return { mode: 'qa-debug', env: {} }
  if (configured.length !== androidReleaseSigningProperties.length) {
    const missing = androidReleaseSigningProperties.filter((name) => !String(values.get(name)).trim())
    throw new Error(`Android release signing is partially configured. Missing: ${missing.join(', ')}.`)
  }

  const storeFile = String(values.get('ISLEMIND_UPLOAD_STORE_FILE')).trim()
  const storeCandidates = [
    path.resolve(androidDir, 'app', storeFile),
    path.resolve(androidDir, storeFile),
    path.resolve(projectRoot, storeFile),
  ]
  if (!storeCandidates.some((candidate) => fs.existsSync(candidate))) {
    throw new Error(`Android release signing keystore was not found at ${storeFile}.`)
  }
  const env = {}
  for (const name of androidReleaseSigningProperties) {
    env[`ORG_GRADLE_PROJECT_${name}`] = String(values.get(name))
  }
  return { mode: 'signed', env }
}

function prepareAndroidProjectForRelease(args) {
  const releaseOptimization = resolveAndroidReleaseOptimization(args)
  const signing = resolveLocalReleaseSigningMode(args)
  if (signing.mode === 'qa-debug') {
    console.warn('Local release APKs are QA artifacts signed with the Android debug certificate.')
    console.warn('Do not publish them as production releases; they are named with an android-release-debug marker and cannot update a production-signed installation.')
  } else if (signing.mode === 'unsigned') {
    console.warn('Explicit unsigned release packaging: no certificate is used; this artifact cannot be installed or published as a signed release.')
  } else {
    console.log('Local release APKs use the configured IsleMind release signing certificate.')
  }
  console.warn(`R8 and resource shrinking: ${releaseOptimization.enabled ? 'enabled for explicit QA validation' : 'disabled until exact-current device validation passes'}.`)
  const env = releaseEnv(signing.env)
  run(commandName('node'), ['scripts/patch-onnxruntime-16kb.js'], { env })
  prepareAndroidProject(env)
  allowReleaseCleartextTraffic()
  run(commandName('node'), ['scripts/patch-onnxruntime-16kb.js'], { env })
  run(commandName('node'), [
    'scripts/configure-android-release.js',
    ...(signing.mode === 'qa-debug' ? ['--skip-signing'] : []),
    ...(signing.mode === 'unsigned' ? ['--unsigned'] : []),
  ], { env })
  return signing.mode
}

function prepareAndroidProject(env) {
  run(commandName('node'), ['node_modules/expo/bin/cli', 'prebuild', '--platform', 'android'], { env })
  ensureAndroidLocalProperties()
}

function withStableBuildInputs(source, operation) {
  assertReleaseInputsUnchanged(projectRoot, source)
  let result
  let operationError
  try {
    result = operation()
  } catch (error) {
    operationError = error
  }
  try {
    assertReleaseInputsUnchanged(projectRoot, source)
  } catch (sourceError) {
    if (operationError) throw new AggregateError([operationError, sourceError], `${operationError.message}; ${sourceError.message}`)
    throw sourceError
  }
  if (operationError) throw operationError
  return result
}

function buildVariant(variant, args, artifactBuildType, previousInputs) {
  const assembleTask = args.buildType === 'release' ? 'assembleRelease' : 'assembleDebug'
  const releaseOptimization = resolveAndroidReleaseOptimization(args)
  assertReleaseInputsUnchanged(projectRoot, { inputs: previousInputs })
  run(commandName('node'), ['scripts/patch-onnxruntime-16kb.js'])
  run(commandName('node'), ['scripts/prepare-model-bundle.js', '--variant', variant])
  const source = captureReleaseBuildInputs(projectRoot, variant, previousInputs)
  if (args.clean) {
    withStableBuildInputs(source, () => {
      removeDir(path.join(androidDir, 'app', '.cxx'))
      run(gradleCommand(), ['clean', '--no-daemon'], { cwd: androidDir, env: androidBuildEnv() })
    })
  }
  const passes = args.buildType === 'release'
    ? releaseBuildPasses
    : [releaseBuildPasses[0]]
  const selectedPasses = args.releaseArch ? passes.filter((pass) => pass.arch === args.releaseArch) : passes
  const outputs = []
  const artifacts = []
  for (const pass of selectedPasses) {
    removeDir(path.join(androidDir, 'app', 'build', 'outputs', 'apk', args.buildType))
    if (args.buildType === 'release') {
      removeNativeBuildOutputs(args.buildType)
    }
    runGradleAssembleWithNativeRetry([
      assembleTask,
      ...(args.buildType === 'release' ? ['--rerun-tasks'] : []),
      '--no-daemon',
      ...(args.buildType === 'release' ? ['--no-parallel'] : []),
      '--stacktrace',
      `-PislemindAbiFilters=${pass.abiFilters}`,
      `-PislemindEnableAbiSplits=${pass.enableAbiSplits ?? 'true'}`,
      `-PislemindUniversalApk=${pass.universalApk}`,
      `-PreactNativeArchitectures=${pass.reactNativeArchitectures}`,
      `-Dorg.gradle.project.reactNativeArchitectures=${pass.reactNativeArchitectures}`,
      '-PhermesEnabled=true',
      ...releaseOptimization.gradleArgs,
    ], {
      ...(args.buildType === 'release' ? { NODE_ENV: 'production' } : {}),
      ISLEMIND_MODEL_BUNDLE: variant,
      EXPO_PUBLIC_ISLEMIND_MODEL_BUNDLE: variant,
    }, source)
    const copied = withStableBuildInputs(source, () => copyOutputs(variant, args.buildType, pass, artifactBuildType))
    for (const output of copied) artifacts.push(captureReleaseBuildArtifact(projectRoot, output, source))
    outputs.push(...copied)
  }
  if (args.buildType === 'release') {
    const sixtyFourBitOutputs = outputs.filter((output) => !path.basename(output).includes('armeabi-v7a-legacy'))
    withStableBuildInputs(source, () => run(commandName('node'), ['scripts/validate-android-16kb-apk.js', '--strict', ...sixtyFourBitOutputs]))
  }
  return { outputs, artifacts, source }
}

function installApk(device, apks) {
  const universal = apks.find((apk) => /-universal-64(?:-|\.apk$)/.test(path.basename(apk)))
    || apks.find((apk) => /-universal(?:-|\.apk$)/.test(path.basename(apk)))
    || apks[0]
  run('adb', ['-s', device, 'install', '-r', universal])
}

function main() {
  assertQualifiedNodeRuntime()
  const args = parseArgs(process.argv.slice(2))
  if (!fs.existsSync(androidDir)) {
    throw new Error('android directory does not exist. Run expo prebuild before local native APK builds.')
  }
  // Older releases and their integrity receipts are retained for rollback.
  let artifactBuildType = args.buildType
  if (args.buildType === 'release') {
    const signingMode = prepareAndroidProjectForRelease(args)
    artifactBuildType = signingMode === 'signed' ? 'release' : signingMode === 'unsigned' ? 'release-unsigned' : 'release-debug'
  } else {
    prepareAndroidProject(androidBuildEnv())
  }
  if (args.runChecks) {
    run(commandName('bun'), ['run', 'type-check'])
    run(commandName('bun'), ['run', 'test:provider-intelligence'])
  }

  const variants = args.variant === 'all' ? supportedVariants() : [args.variant]
  const outputs = []
  const artifacts = []
  let source = { inputs: snapshotReleaseInputs(projectRoot) }
  let buildError
  try {
    for (const variant of variants) {
      const built = buildVariant(variant, args, artifactBuildType, source.inputs)
      outputs.push(...built.outputs)
      artifacts.push(...built.artifacts)
      source = built.source
    }
  } catch (error) {
    buildError = error
    throw error
  } finally {
    if (args.buildType === 'release') {
      let sourceError
      if (!buildError) {
        try { assertReleaseInputsUnchanged(projectRoot, source) } catch (error) { sourceError = error }
      }
      try {
        run(commandName('node'), ['scripts/prepare-model-bundle.js', '--variant', 'no-model'])
        source = captureReleaseBuildInputs(projectRoot, 'no-model', source.inputs)
      } catch (restorationError) {
        const primaryError = buildError || sourceError
        if (primaryError) throw new AggregateError([primaryError, restorationError], `${primaryError.message}; default model-bundle restoration failed: ${restorationError.message}`)
        throw restorationError
      }
      if (sourceError) throw sourceError
    }
  }
  if (args.buildType === 'release' && artifactBuildType === 'release') {
    withStableBuildInputs(source, () => run(commandName('node'), ['scripts/validate-android-release-signing.js', ...outputs]))
  }
  for (const artifact of artifacts) {
    writeReleaseSidecars(artifact, source)
  }
  assertReleaseInputsUnchanged(projectRoot, source)
  if (args.installDevice) {
    installApk(args.installDevice, outputs)
  }

  console.log('\nLocal APK build complete:')
  for (const output of outputs) {
    console.log(`- ${output}`)
  }
}

main()
