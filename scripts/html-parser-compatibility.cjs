const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')

async function verifyHtmlParserCompatibility() {
  const fromJsdom = createRequire(require.resolve('jsdom'))
  const parserPath = fromJsdom.resolve('parse5')
  const parserRoot = path.resolve(path.dirname(parserPath), '..')
  assert.equal(JSON.parse(fs.readFileSync(path.join(parserRoot, 'package.json'), 'utf8')).version, '8.1.1')
  // Node 24 supports the parser's synchronous ESM entry in jsdom's CJS adapter.
  for (const parser of [fromJsdom('parse5'), await import(pathToFileURL(parserPath).href)]) {
    for (const text of ['中文', 'A🙂B', 'café', 'é']) {
      const html = `<main title="ok"><p>${text} &amp; text</p></main>`
      assert.equal(parser.serialize(parser.parseFragment(html)), html)
    }
  }
  const { JSDOM } = require('jsdom')
  const dom = new JSDOM('<!doctype html><title>Local fixture</title><main><p>中文 🙂 &amp; text</p>'
    + '<template><b>saved</b></template><table><tr><td>cell</td></tr></table></main>', { includeNodeLocations: true })
  try {
    const { document } = dom.window
    assert.equal(document.title, 'Local fixture')
    assert.equal(document.querySelector('p').textContent, '中文 🙂 & text')
    assert.equal(document.querySelector('template').content.querySelector('b').textContent, 'saved')
    assert.equal(document.querySelector('table > tbody > tr > td').textContent, 'cell')
    assert.equal(dom.nodeLocation(document.querySelector('main')).startLine, 1)
    const container = document.createElement('section')
    container.innerHTML = '<svg viewBox="0 0 4 4"><path d="M0 0"/></svg><p data-id="1">fragment</p>'
    assert.equal(container.querySelector('svg').namespaceURI, 'http://www.w3.org/2000/svg')
    assert.equal(container.querySelector('p').dataset.id, '1')
    assert.equal(new dom.window.DOMParser().parseFromString('<h1>parsed</h1>', 'text/html')
      .querySelector('h1').textContent, 'parsed')
  } finally {
    dom.window.close()
  }
  console.log('parse5 CJS/ESM and the real jsdom HTML adapter compatibility passed.')
}

module.exports = { verifyHtmlParserCompatibility }
if (require.main === module) verifyHtmlParserCompatibility().catch(error => { console.error(error); process.exitCode = 1 })
