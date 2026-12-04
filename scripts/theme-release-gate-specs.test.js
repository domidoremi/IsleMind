const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { collectThemeSystemReleaseGateReport } = require('./theme-release-gate-specs')

let fixtureRoot
beforeEach(() => { fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'islemind-theme-boundary-')) })
afterEach(() => {
  const resolved = path.resolve(fixtureRoot)
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('islemind-theme-boundary-')) {
    throw new Error('Unexpected theme fixture cleanup path')
  }
  fs.rmSync(resolved, { recursive: true, force: true })
})

function file(relativePath) {
  const fullPath = path.join(fixtureRoot, relativePath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, '')
}

it('ignores dependency and evidence copies when determining app native eligibility', () => {
  for (const prefix of ['node_modules', '.bun/install/cache', 'test-evidence/archive', 'build', 'ios/Pods', '.swiftpm', '.build']) {
    file(`${prefix}/dependency/ios/Dependency.xcodeproj/project.pbxproj`)
    file(`${prefix}/dependency/Package.swift`)
  }
  expect(collectThemeSystemReleaseGateReport({ repoRoot: fixtureRoot }).nativeIosBoundary).toEqual({
    mode: 'rn-fallback', nativeTargetAvailable: false,
    repoOwnedProjectFiles: [], repoOwnedWorkspaceFiles: [], repoOwnedPbxprojFiles: [], repoOwnedPackageSwiftFiles: [],
  })
})

it('reports repository project and workspace directories with paths relative to the supplied root', () => {
  file('ios/IsleMind.xcodeproj/project.pbxproj')
  file('ios/IsleMind.xcworkspace/contents.xcworkspacedata')
  const boundary = collectThemeSystemReleaseGateReport({ repoRoot: fixtureRoot }).nativeIosBoundary
  expect(boundary).toMatchObject({ mode: 'native-eligible', nativeTargetAvailable: true })
  expect(boundary.repoOwnedProjectFiles).toEqual(['ios/IsleMind.xcodeproj'])
  expect(boundary.repoOwnedWorkspaceFiles).toEqual(['ios/IsleMind.xcworkspace'])
  expect(boundary.repoOwnedPbxprojFiles).toEqual(['ios/IsleMind.xcodeproj/project.pbxproj'])
})

it('keeps repository Swift packages eligible while excluding their build products', () => {
  file('native/Package.swift')
  file('native/.build/checkouts/dependency/Package.swift')
  const boundary = collectThemeSystemReleaseGateReport({ repoRoot: fixtureRoot }).nativeIosBoundary
  expect(boundary.mode).toBe('native-eligible')
  expect(boundary.repoOwnedPackageSwiftFiles).toEqual(['native/Package.swift'])
})
