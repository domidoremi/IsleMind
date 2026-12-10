const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { selectAndroidJava } = require('./android-build-toolchain')

const root = path.resolve(__dirname, '..')

function runKotlinFixture(source, mainClass) {
  const native = path.dirname(require.resolve('react-native/package.json', { paths: [root] }))
  const kotlin = /^kotlin\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(native, 'gradle/libs.versions.toml'), 'utf8'))[1]
  const cache = path.join(process.env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle'), 'caches/modules-2/files-2.1')
  function jar(group, name, version) {
    const folder = path.join(cache, group, name, version)
    if (fs.existsSync(folder)) {
      for (const entry of fs.readdirSync(folder)) {
        const file = path.join(folder, entry, `${name}-${version}.jar`)
        if (fs.existsSync(file)) return file
      }
    }
    throw new Error(`Missing cached ${name} ${version} for the Kotlin fixture.`)
  }
  const stdlib = jar('org.jetbrains.kotlin', 'kotlin-stdlib', kotlin)
  const annotations = jar('org.jetbrains', 'annotations', '13.0')
  const compiler = [
    jar('org.jetbrains.kotlin', 'kotlin-compiler-embeddable', kotlin), stdlib,
    jar('org.jetbrains.kotlin', 'kotlin-script-runtime', kotlin),
    jar('org.jetbrains.kotlin', 'kotlin-reflect', '1.6.10'),
    jar('org.jetbrains.intellij.deps', 'trove4j', '1.0.20200330'),
    jar('org.jetbrains.kotlinx', 'kotlinx-coroutines-core-jvm', '1.8.0'), annotations,
  ]
  const java = selectAndroidJava().executable
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'islemind-kotlin-fixture-'))
  const verifyTemporary = () => {
    assert.equal(path.dirname(fs.realpathSync(temporary)), fs.realpathSync(os.tmpdir()))
    assert.ok(path.basename(temporary).startsWith('islemind-kotlin-fixture-'))
  }
  verifyTemporary()
  const exec = args => {
    const result = spawnSync(java, args, {
      cwd: root, encoding: 'utf8', shell: false, windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
    })
    if (result.error || result.status !== 0) throw result.error || new Error([result.stdout, result.stderr].filter(Boolean).join('\n'))
    if (result.stdout.trim()) console.log(result.stdout.trim())
  }
  try {
    const file = path.join(temporary, 'Fixture.kt')
    const output = path.join(temporary, 'fixture.jar')
    fs.writeFileSync(file, source, 'utf8')
    exec(['-cp', compiler.join(path.delimiter), 'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler',
      '-no-stdlib', '-no-reflect', '-classpath', [stdlib, annotations].join(path.delimiter), '-d', output, file])
    exec(['-cp', [output, stdlib].join(path.delimiter), mainClass])
  } finally {
    verifyTemporary()
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

module.exports = { runKotlinFixture }
