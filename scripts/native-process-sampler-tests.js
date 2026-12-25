const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { runKotlinFixture } = require('./android-kotlin-fixture')

test('the staged process sampler isolates attempts and bounds PSS sampling across presentation and cancellation', () => {
  const source = fs.readFileSync(path.join(__dirname, 'Stage9ProcessSampler.kt'), 'utf8')
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/Stage9ProcessSamplerTest.kt'), 'utf8')
  runKotlinFixture(source + '\n' + fixture, 'com.islemind.stage9.FixtureKt')
})
