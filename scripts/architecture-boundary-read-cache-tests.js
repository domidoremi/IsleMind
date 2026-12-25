const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { collectArchitectureBoundaryAudit } = require('./architecture-boundary-audit')

const workspaceFile = 'src/components/chat/ChatWorkspace.tsx'
const workspaceSource = 'export function ChatWorkspace() { return null }\n'
const barrelImport = "import type { FixtureMessage } from '@/types'\n"

function withFixture(work) {
  const temporaryRoot = fs.realpathSync(os.tmpdir())
  const prefix = 'islemind-architecture-read-cache-'
  const root = fs.mkdtempSync(path.join(temporaryRoot, prefix))
  const directories = new Set(['app', 'src', 'src/components', 'src/components/chat'])
  const files = new Set(['app/index.ts', workspaceFile])
  const appPath = path.join(root, 'app', 'index.ts')
  const workspacePath = path.join(root, workspaceFile)
  try {
    fs.mkdirSync(path.dirname(appPath), { recursive: true })
    fs.mkdirSync(path.dirname(workspacePath), { recursive: true })
    fs.writeFileSync(appPath, 'export default function FixtureApp() { return null }\n', 'utf8')
    fs.writeFileSync(workspacePath, workspaceSource, 'utf8')
    return work({ root, appPath, workspacePath })
  } finally {
    assert.equal(fs.lstatSync(root).isSymbolicLink(), false)
    assert.equal(path.dirname(fs.realpathSync(root)), temporaryRoot)
    assert.ok(path.basename(root).startsWith(prefix))
    const pending = [{ absolute: root, relative: '' }]
    while (pending.length) {
      const directory = pending.pop()
      for (const entry of fs.readdirSync(directory.absolute, { withFileTypes: true })) {
        assert.equal(entry.isSymbolicLink(), false)
        const relative = path.posix.join(directory.relative, entry.name)
        if (entry.isDirectory()) {
          assert.ok(directories.has(relative), `Unexpected fixture directory: ${relative}`)
          pending.push({ absolute: path.join(directory.absolute, entry.name), relative })
        } else {
          assert.ok(entry.isFile() && files.has(relative), `Unexpected fixture entry: ${relative}`)
        }
      }
    }
    fs.rmSync(root, { recursive: true })
    assert.equal(fs.existsSync(root), false)
  }
}

function observeReads(root, work, fault) {
  const originalRead = fs.readFileSync
  const reads = new Map()
  fs.readFileSync = function (file, ...args) {
    if (typeof file === 'string') {
      const absolute = path.resolve(file)
      if (absolute.startsWith(root + path.sep)) {
        reads.set(absolute, (reads.get(absolute) ?? 0) + 1)
        if (absolute === fault?.path) throw fault.error
      }
    }
    return originalRead.call(this, file, ...args)
  }
  try {
    return { result: work(), reads }
  } finally {
    fs.readFileSync = originalRead
  }
}

function typesIssues(result) {
  const check = result.checks.find(item => item.id === 'types-barrel-containment')
  assert.ok(check, 'The real collector must still evaluate types barrel containment')
  return check.issues
}

test('reads each file once across contract markers, source scans and ChatWorkspace extraction', () => {
  withFixture(fixture => {
    const { result, reads } = observeReads(fixture.root, () => collectArchitectureBoundaryAudit(fixture.root))
    assert.deepEqual([...reads.keys()].sort(), [fixture.appPath, fixture.workspacePath].sort())
    for (const [file, count] of reads) assert.equal(count, 1, `Repeated source read: ${file}`)
    assert.ok(result.blockingIssues.some(item => item.issue.startsWith('Missing required marker ')
      && item.issue.endsWith(` in ${workspaceFile}.`)), 'The fixture must exercise a real contract marker read')
    assert.deepEqual(typesIssues(result), [])
    const extraction = result.checks.find(item => item.id === 'chat-workspace-extraction-boundary')
    assert.ok(extraction?.evidence.includes(workspaceFile), 'The same file must also reach ChatWorkspace extraction')
  })
})

test('a later collector reads an edited file and detects its new types barrel import', () => {
  withFixture(fixture => {
    assert.deepEqual(typesIssues(collectArchitectureBoundaryAudit(fixture.root)), [])
    fs.writeFileSync(fixture.workspacePath, barrelImport + workspaceSource, 'utf8')
    const { result, reads } = observeReads(fixture.root, () => collectArchitectureBoundaryAudit(fixture.root))
    assert.equal(reads.get(fixture.workspacePath), 1)
    assert.ok(typesIssues(result).some(issue => issue.includes(`@/types barrel import at ${workspaceFile}:1.`)))
  })
})

test('a later collector does not reuse the contents of a deleted file', () => {
  withFixture(fixture => {
    fs.writeFileSync(fixture.workspacePath, barrelImport + workspaceSource, 'utf8')
    assert.ok(typesIssues(collectArchitectureBoundaryAudit(fixture.root)).some(issue => issue.includes(workspaceFile)))
    fs.unlinkSync(fixture.workspacePath)
    const { result, reads } = observeReads(fixture.root, () => collectArchitectureBoundaryAudit(fixture.root))
    assert.equal(reads.has(fixture.workspacePath), false)
    assert.deepEqual(typesIssues(result), [])
    const extraction = result.checks.find(item => item.id === 'chat-workspace-extraction-boundary')
    assert.ok(extraction?.issues.includes(`Missing ${workspaceFile}.`))
  })
})

test('a read failure propagates unchanged, restores the observer and does not poison the next collector', () => {
  withFixture(fixture => {
    const originalRead = fs.readFileSync
    const error = new Error('Synthetic architecture source read failure')
    assert.throws(() => observeReads(fixture.root, () => collectArchitectureBoundaryAudit(fixture.root),
      { path: fixture.workspacePath, error }), actual => actual === error)
    assert.equal(fs.readFileSync, originalRead)
    const { result, reads } = observeReads(fixture.root, () => collectArchitectureBoundaryAudit(fixture.root))
    assert.equal(reads.get(fixture.workspacePath), 1)
    assert.deepEqual(typesIssues(result), [])
    assert.equal(fs.readFileSync, originalRead)
  })
})
