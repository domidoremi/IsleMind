const assert = require('node:assert/strict')

function verifyMinimatchLiteralCompatibility(name, api) {
  let cases = 0
  for (const windowsPathsNoEscape of [false, true]) {
    for (const magicalBraces of [false, true]) {
      const options = { windowsPathsNoEscape, magicalBraces }
      const literals = ['', 'plain.txt', '#notes.txt', '!important.txt', '!!notes.txt',
        'meta[1]*?.txt', '!meta[1]*?.txt', 'directory/#notes', 'directory/!notes']
      if (magicalBraces) literals.push('brace{a,b}.txt', '!brace{a,b}.txt', '#brace{a,b}.txt')
      if (magicalBraces && !windowsPathsNoEscape) {
        literals.push(String.raw`folder\name*.{txt,log}`, String.raw`literal\{a,b}?.txt`)
      }
      for (const literal of literals) {
        const escaped = api.escape(literal, options)
        // A backslash is a filename character only with POSIX path semantics.
        // Windows match() always normalizes it to a path separator.
        const matchOptions = literal.includes('\\') ? { ...options, platform: 'linux' } : options
        assert.equal(api.unescape(escaped, options), literal,
          `${name}: escape/unescape round trip ${JSON.stringify({ literal, ...options })}`)
        const matcher = new api.Minimatch(escaped, matchOptions)
        assert.equal(matcher.match(literal), true, `${name}: escaped literal matches ${literal}`)
        assert.equal(api.minimatch(literal, escaped, matchOptions), true, `${name}: public matcher matches ${literal}`)
        for (const other of ['unrelated.txt', `${literal}x`]) {
          if (other !== literal) assert.equal(matcher.match(other), false, `${name}: keeps ${other} distinct from ${literal}`)
        }
        if (windowsPathsNoEscape) {
          assert.equal(new api.Minimatch(escaped, { magicalBraces, allowWindowsEscape: false }).match(literal), true,
            `${name}: legacy Windows option preserves ${literal}`)
        }
        cases++
      }
    }
  }
  assert.deepEqual(api.braceExpand('note{a,b}.txt'), ['notea.txt', 'noteb.txt'], `${name}: ordinary brace alternatives`)
  assert.deepEqual(api.braceExpand('note{1..3}.txt'), ['note1.txt', 'note2.txt', 'note3.txt'], `${name}: ordinary numeric braces`)
  return cases + 2
}

async function main() {
  for (const [name, api] of [['CJS', require('minimatch')], ['ESM', await import('minimatch')]]) {
    console.log(`${name}: ${verifyMinimatchLiteralCompatibility(name, api)} ordinary literal/brace cases passed`)
  }
}

module.exports = { verifyMinimatchLiteralCompatibility }
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
