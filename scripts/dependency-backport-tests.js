const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')

function boundedPatternProbe(entrypoint) {
  const result = spawnSync(process.execPath, ['--max-old-space-size=128', '-e', `
    const assert = require('node:assert/strict');
    (async () => {
      const { Minimatch, escape } = await import(${JSON.stringify(entrypoint)});
      const amplified = Array(30).fill('**/../a/b').join('/');
      assert.equal(new Minimatch(amplified, { optimizationLevel: 2, braceExpandMax: 64 }).set.length, 64);
      const ordinary = new Minimatch('**/../a/b/**/../c/d', { optimizationLevel: 2 });
      assert.equal(ordinary.set.length, 4);
      assert.equal(ordinary.match('../a/b/../c/d'), true);
      assert.equal(ordinary.match('x/a/b/y/c/d'), true);
      const large = new Minimatch('{x,*}/{0..999}', { optimizationLevel: 2 });
      assert.equal(large.set.length, 2000);
      assert.equal(large.match('x/5'), true);
      assert.equal(large.match('y/999'), true);
      assert.equal(large.match('.y/5'), false);
      for (const windowsPathsNoEscape of [false, true]) {
        for (const magicalBraces of [false, true]) {
          const options = { windowsPathsNoEscape, magicalBraces };
          const literals = ['#secret', '!secret', '!!secret', '#!secret', '!#secret',
            '#file[1].txt', '!file?.txt', 'a*!?.txt', 'directory/#name', 'directory/!name', ''];
          for (const literal of literals) {
            const pattern = escape(literal, options);
            const matcher = new Minimatch(pattern, options);
            assert.equal(matcher.match(literal), true, 'Escaped text matches its exact literal: ' + literal);
            for (const other of ['unrelated.txt', literal + 'x', literal.slice(1)]) {
              if (other !== literal) assert.equal(matcher.match(other), false,
                'Escaped leading #/! cannot comment out or negate the literal: ' + literal);
            }
            if (windowsPathsNoEscape && literal.startsWith('!')) {
              assert.equal(new Minimatch(pattern, { ...options, noext: true }).match('unrelated.txt'), false,
                'Disabling extglobs cannot turn an escaped Windows ! into a broad negation');
            }
          }
        }
      }
    })().catch(error => { console.error(error); process.exitCode = 1 });
  `], { encoding: 'utf8', timeout: 5000, windowsHide: true })
  assert.equal(result.error, undefined, 'Pattern preprocessing must stay within the process budget')
  assert.equal(result.status, 0, result.stderr || result.stdout)
}

async function verifyIgnoreBudgets(name, glob, directory) {
  const asPath = value => ({ relative: () => value, fullpath: () => `/fixture/${value}` })
  for (const braceExpandMax of [1, 2, 4, 16]) {
    const ignore = new glob.Ignore(['{0..31}'], { braceExpandMax })
    assert.equal(ignore.relative.length, braceExpandMax, `${name}: ignore honors the caller's expansion budget`)
    assert.equal(ignore.ignored(asPath(String(braceExpandMax - 1))), true)
    assert.equal(ignore.ignored(asPath(String(braceExpandMax))), false,
      `${name}: ignores outside the expansion budget are not compiled`)
    const appended = new glob.Ignore([], { braceExpandMax })
    appended.add('{0..31}')
    assert.equal(appended.relative.length, braceExpandMax, `${name}: Ignore.add retains the same budget`)
  }
  const defaults = new glob.Ignore(['{0..10000}'], {})
  assert.equal(defaults.relative.length, 10000, `${name}: ignore defaults to glob's 10000 expansion limit`)
  assert.equal(defaults.ignored(asPath('9999')), true)
  assert.equal(defaults.ignored(asPath('10000')), false)
  const optimized = new glob.Ignore([Array(8).fill('**/../a/b').join('/')], { braceExpandMax: 4 })
  assert.equal(optimized.relative.length, 4, `${name}: ignore preprocessing shares the expansion budget`)
  for (const braceExpandMax of [1, 2]) {
    const options = { cwd: directory, ignore: '{a,b}', braceExpandMax }
    const expected = new Set(braceExpandMax === 1 ? ['b', 'fixture.txt'] : ['fixture.txt'])
    assert.deepEqual(new Set(glob.globSync('*', options)), expected,
      `${name}: sync walking passes the configured budget to ignore compilation`)
    assert.deepEqual(new Set(await glob.glob('*', options)), expected,
      `${name}: async walking passes the configured budget to ignore compilation`)
  }
}

async function verifyGlobNumericIgnores(name, glob, directory) {
  const cwd = path.join(directory, 'numeric-ignore')
  fs.mkdirSync(cwd)
  try {
    for (const file of ['0', '98', '99', '100', '999', '1000', 'kept.txt']) {
      fs.writeFileSync(path.join(cwd, file), 'synthetic numeric-ignore fixture', 'utf8')
    }
    for (const [ignore, expected] of [
      ['{0..98}', ['99', '100', '999', '1000', 'kept.txt']],
      ['{0..99}', ['100', '999', '1000', 'kept.txt']],
      ['{0..999}', ['1000', 'kept.txt']],
    ]) {
      const options = { cwd, nodir: true, ignore: [ignore] }
      assert.deepEqual(glob.globSync('*', options).sort(), [...expected].sort(),
        `${name}: sync walking preserves numeric ignore ${ignore}`)
      assert.deepEqual((await glob.glob('*', options)).sort(), [...expected].sort(),
        `${name}: async walking preserves numeric ignore ${ignore}`)
    }
  } finally {
    const resolved = fs.realpathSync(cwd)
    assert.equal(path.dirname(resolved), fs.realpathSync(directory))
    assert.equal(path.basename(resolved), 'numeric-ignore')
    for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) assert.equal(entry.isSymbolicLink(), false)
    fs.rmSync(resolved, { recursive: true })
  }
}

async function verifyTestExcludeDirectoryBoundaries() {
  const { createRequire } = require('node:module')
  const testExcludeRoot = path.dirname(require.resolve('test-exclude'))
  const fromTestExclude = createRequire(path.join(testExcludeRoot, 'index.js'))
  const loaded = { exports: {} }
  // Exercise the actual Windows entry on every host with Windows path semantics.
  new Function('require', 'module', 'exports', fs.readFileSync(path.join(testExcludeRoot, 'is-outside-dir-win32.js'), 'utf8'))(
    name => name === 'path' ? path.win32 : fromTestExclude(name), loaded, loaded.exports)
  const outside = loaded.exports
  for (const directory of [String.raw`C:\workspace\plain`, String.raw`C:\workspace\brace-{7,8}`,
    String.raw`C:\workspace\bracket-[ab]`, String.raw`C:\workspace\ext-@(a|b)`,
    String.raw`C:\工作空间\bang-!dir`, String.raw`\\server\share\brace-{7,8}`]) {
    for (const file of ['kept.js', 'nested/kept.js', '.hidden.js', '..cache/kept.js']) {
      assert.equal(outside(directory, file), false, `Windows directory contains its relative file: ${directory}, ${file}`)
      assert.equal(outside(directory, path.win32.resolve(directory, file)), false,
        `Windows directory contains its absolute file: ${directory}, ${file}`)
    }
    for (const file of [String.raw`..\escaped.js`, path.win32.join(`${directory}-adjacent`, 'kept.js'),
      String.raw`D:\other\kept.js`, String.raw`\\other-server\share\kept.js`]) {
      assert.equal(outside(directory, file), true, `Windows directory excludes an outside path: ${directory}, ${file}`)
    }
    assert.equal(outside(directory.toUpperCase(), path.win32.join(directory.toLowerCase(), 'kept.js')), false,
      'Windows directory containment follows case-insensitive path semantics')
  }
  assert.equal(outside('C:\\', String.raw`C:\kept.js`), false, 'A Windows drive root contains a file on that drive')
  assert.equal(outside('C:\\', String.raw`D:\kept.js`), true, 'A Windows drive root excludes another drive')
  assert.equal(outside(String.raw`\\server\share`, String.raw`\\server\share-other\kept.js`), true,
    'A UNC share excludes an adjacent share')
  console.log('test-exclude Windows literal directory and path boundary checks passed.')
}

async function verifyTestExcludeConsumers() {
  const { createRequire } = require('node:module')
  const fromTestExclude = createRequire(require.resolve('test-exclude'))
  const prefix = 'islemind-test-exclude-'
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  try {
    const TestExclude = require('test-exclude')
    const legacyGlob = fromTestExclude('glob')
    const { transformSync } = require('@babel/core')
    const { runInNewContext } = require('node:vm')
    const istanbul = require('babel-plugin-istanbul')
    assert.equal(createRequire(require.resolve('babel-plugin-istanbul')).resolve('test-exclude'),
      require.resolve('test-exclude'), 'Babel coverage uses the reviewed test-exclude entry')
    for (const name of ['plain', 'brace-{7,8}', 'bracket-[ab]', 'ext-@(ab)', '中文-!dir']) {
      const cwd = path.join(temporary, name)
      fs.mkdirSync(path.join(cwd, 'src/nested'), { recursive: true })
      for (const file of ['src/kept.js', 'src/excluded.js', 'src/nested/kept.js', 'src/nested/notes.txt']) {
        fs.writeFileSync(path.join(cwd, file), 'synthetic source fixture', 'utf8')
      }
      const expected = ['src/kept.js', 'src/nested/kept.js']
      assert.deepEqual(legacyGlob.sync('**/*.js', { cwd, ignore: ['**/excluded.js'] }).sort(), expected,
        'The real legacy glob preserves relative excludes under a literal cwd')
      const exclude = new TestExclude({ cwd, include: ['src/**'], exclude: ['**/excluded.js'], extension: ['.js'] })
      assert.deepEqual(exclude.globSync().sort(), expected, `Sync coverage discovery keeps the intended files under ${name}`)
      assert.deepEqual((await exclude.glob()).sort(), expected, `Async coverage discovery keeps the intended files under ${name}`)
      assert.equal(exclude.shouldInstrument(path.join(cwd, 'src/kept.js')), true)
      assert.equal(exclude.shouldInstrument(path.join(cwd, 'src/excluded.js')), false)
      assert.equal(exclude.shouldInstrument(path.join(temporary, 'outside.js')), false)
      for (const file of expected.concat('src/excluded.js')) {
        const filename = path.join(cwd, file)
        const transformed = transformSync('function fixture(value) { return value + 1 }\nglobalThis.fixtureResult = fixture(2)', {
          filename, cwd, configFile: false, babelrc: false, sourceType: 'script',
          plugins: [[istanbul, { cwd, include: ['src/**'], exclude: ['**/excluded.js'], extension: ['.js'] }]],
        })
        const context = {}
        runInNewContext(transformed.code, context, { timeout: 1000 })
        assert.equal(context.fixtureResult, 3, 'Coverage instrumentation preserves executable behavior')
        const coverage = Object.values(context.__coverage__ ?? {})
        assert.equal(coverage.length, expected.includes(file) ? 1 : 0,
          `Babel coverage includes intended files and retains exclusions under ${name}`)
        if (coverage.length) {
          assert.equal(coverage[0].path, filename)
          assert.ok(Object.values(coverage[0].s).every(count => count > 0), 'Included statements report actual execution')
        }
      }
    }
  } finally {
    const resolved = fs.realpathSync(temporary)
    assert.equal(path.dirname(resolved).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase())
    assert.ok(path.basename(resolved).startsWith(prefix))
    for (const entry of fs.readdirSync(resolved, { recursive: true, withFileTypes: true })) {
      assert.equal(entry.isSymbolicLink(), false, 'Coverage fixtures must not contain links')
    }
    fs.rmSync(resolved, { recursive: true, force: true })
  }
  console.log('test-exclude real sync/async discovery and Babel execution coverage under literal directories passed.')
}

function verifyExpoGlobConsumers(directory) {
  const { IOSConfig } = require('@expo/config-plugins')
  const { globAllPackageJsonPaths } = require('@expo/metro-config/build/getWatchFolders')
  for (const name of ['plain', 'brace-{7,8}', 'bracket-[ab]']) {
    const cwd = path.join(directory, name)
    const fixture = (relative, content) => {
      const file = path.join(cwd, relative)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content, 'utf8')
      return file
    }
    const project = fixture('ios/App.xcodeproj/project.pbxproj', '')
    const workspace = fixture('packages/app/package.json', '{}')
    for (const excluded of ['Pods', 'Carthage', 'node_modules']) {
      fixture(`ios/${excluded}/Library.xcodeproj/project.pbxproj`, '')
      fixture(`packages/${excluded}/library/package.json`, '{}')
    }
    fixture('ios/vendor/Library.xcodeproj/project.pbxproj', '')
    assert.deepEqual(IOSConfig.Paths.getAllPBXProjectPaths(cwd), [project],
      `Expo discovers only the application project under ${name}`)
    assert.deepEqual(globAllPackageJsonPaths(cwd, ['packages/**']), [workspace],
      `Metro discovers only the workspace package under ${name}`)
  }
}

async function verifyDependencyBackports() {
  await verifyTestExcludeDirectoryBoundaries()
  await verifyTestExcludeConsumers()
  const { pathToFileURL } = require('node:url')
  const globRoot = path.dirname(require.resolve('glob/package.json'))
  assert.equal(JSON.parse(fs.readFileSync(path.join(globRoot, 'package.json'), 'utf8')).version, '13.0.7')
  const minimatchRoot = path.dirname(require.resolve('minimatch/package.json', { paths: [globRoot] }))
  assert.equal(JSON.parse(fs.readFileSync(path.join(minimatchRoot, 'package.json'), 'utf8')).version, '10.2.6')
  for (const branch of ['commonjs', 'esm']) {
    boundedPatternProbe(pathToFileURL(path.join(minimatchRoot, `dist/${branch}/index.js`)).href)
    const matcher = await import(pathToFileURL(path.join(minimatchRoot, `dist/${branch}/index.js`)).href)
    require('./minimatch-literal-compatibility.cjs').verifyMinimatchLiteralCompatibility(branch, matcher)
  }
  const legacyRoot = path.dirname(require.resolve('glob/package.json', {
    paths: [path.dirname(require.resolve('test-exclude'))],
  }))
  const legacy = require(require.resolve('minimatch', { paths: [legacyRoot] }))
  assert.equal(typeof legacy.Minimatch.prototype.firstPhasePreProcess, 'undefined',
    'The locked v3 branch does not expose the vulnerable optimization pass')
  assert.equal(new legacy.Minimatch(Array(30).fill('**/../a/b').join('/'), { optimizationLevel: 2 }).set.length, 1)

  const prefix = 'islemind-dependency-backports-'
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  function tree(target, depth) {
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(target, 'fixture.txt'), 'synthetic fixture')
    if (depth) for (const name of ['a', 'b']) tree(path.join(target, name), depth - 1)
  }
  tree(directory, 5)
  try {
    const legacyGlob = require(legacyRoot)
    await verifyGlobNumericIgnores('legacy-callback', {
      globSync: legacyGlob.sync,
      glob: require('node:util').promisify(legacyGlob),
    }, directory)
    const variants = [
      ['public-cjs', require('glob')], ['raw-cjs', require('glob/raw')],
      ['public-esm', await import('glob')], ['raw-esm', await import('glob/raw')],
    ]
    assert.equal(variants[0][1].Glob, variants[1][1].Glob,
      'Public CommonJS uses the maintained raw implementation and patched external dependencies')
    assert.equal(variants[2][1].Glob, variants[3][1].Glob,
      'Public ESM uses the maintained raw implementation and patched external dependencies')
    for (const [name, glob] of variants) {
      await verifyIgnoreBudgets(name, glob, directory)
      await verifyGlobNumericIgnores(name, glob, directory)
      const patterns = new glob.Glob(Array(30).fill('**/../a/b').join('/'), { cwd: directory, braceExpandMax: 64 })
      assert.equal(patterns.patterns.length, 64, `${name}: minimatch preprocessing is bounded`)
      for (const streaming of [false, true]) {
        const controller = new AbortController()
        const reason = new Error('synthetic abort')
        let reads = 0
        const counted = { ...fs, readdir(...args) {
          if (++reads === 1) controller.abort(reason)
          return fs.readdir(...args)
        } }
        const options = { cwd: directory, signal: controller.signal, fs: counted }
        const work = streaming ? (async () => { for await (const _ of glob.globStream('**', options)) {} })()
          : glob.glob('**', options)
        await assert.rejects(work, error => error === reason)
        const atRejection = reads
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.equal(reads, atRejection, `${name}: aborted ${streaming ? 'stream' : 'walk'} performs no further directory reads`)
        assert.equal(reads, 1)
      }
      const controller = new AbortController()
      const reason = new Error('synthetic sync abort')
      let syncReads = 0
      const counted = { ...fs, readdirSync(...args) {
        if (++syncReads === 1) controller.abort(reason)
        return fs.readdirSync(...args)
      } }
      const syncStream = glob.globStreamSync('**', { cwd: directory, signal: controller.signal, fs: counted })
      await new Promise((resolve, reject) => {
        syncStream.on('error', error => {
          try { assert.equal(error, reason); assert.equal(syncReads, 1); resolve() } catch (failure) { reject(failure) }
        })
        syncStream.resume()
      })
      const paused = glob.globStream('**', { cwd: directory })
      await new Promise(resolve => setTimeout(resolve, 25))
      const matches = []
      for await (const match of paused) matches.push(match)
      assert.deepEqual(new Set(matches), new Set(glob.globSync('**', { cwd: directory })),
        `${name}: paused streams resume and retain all ordinary matches`)
    }
    verifyExpoGlobConsumers(directory)
    console.log('Dependency regressions passed: Expo iOS and Metro relative exclusions, glob 13.0.7 public/raw identity, CJS/ESM ignore budgets and numeric-range file exclusions, cancellation and stream resume, bounded minimatch preprocessing, literal #/! escaping, and legacy matching.')
  } finally {
    const resolved = fs.realpathSync(directory)
    assert.equal(path.dirname(resolved).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase())
    assert.ok(path.basename(resolved).startsWith(prefix))
    fs.rmSync(resolved, { recursive: true, force: true })
  }
}

module.exports = { verifyDependencyBackports, verifyGlobNumericIgnores, verifyTestExcludeDirectoryBoundaries, verifyTestExcludeConsumers }
if (require.main === module) verifyDependencyBackports().catch(error => { console.error(error); process.exitCode = 1 })
