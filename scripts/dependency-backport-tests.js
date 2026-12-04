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

async function verifyDependencyBackports() {
  const { pathToFileURL } = require('node:url')
  const globRoot = path.dirname(require.resolve('glob/package.json'))
  assert.equal(JSON.parse(fs.readFileSync(path.join(globRoot, 'package.json'), 'utf8')).version, '13.0.7')
  const minimatchRoot = path.dirname(require.resolve('minimatch/package.json', { paths: [globRoot] }))
  assert.equal(JSON.parse(fs.readFileSync(path.join(minimatchRoot, 'package.json'), 'utf8')).version, '10.2.6')
  for (const branch of ['commonjs', 'esm']) {
    boundedPatternProbe(pathToFileURL(path.join(minimatchRoot, `dist/${branch}/index.js`)).href)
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
    console.log('Dependency regressions passed: glob 13.0.7 public/raw identity, CJS/ESM ignore budgets, cancellation and stream resume, bounded minimatch preprocessing, literal #/! escaping, and legacy matching.')
  } finally {
    const resolved = fs.realpathSync(directory)
    assert.equal(path.dirname(resolved).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase())
    assert.ok(path.basename(resolved).startsWith(prefix))
    fs.rmSync(resolved, { recursive: true, force: true })
  }
}

module.exports = { verifyDependencyBackports }
if (require.main === module) verifyDependencyBackports().catch(error => { console.error(error); process.exitCode = 1 })
