'use strict'

// Run with Node24: node scripts/svg-css-compatibility.cjs
// Exercise installed SVG XML/CSS source, its actual AST adapter and selectors.
// Only SVG's native presentation imports use the real RN-Web component family;
// no selector implementation, AST traversal or CSS rule is replaced.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const Module = require('node:module')
const { pathToFileURL } = require('node:url')
const { transformTypeScriptModule } = require('./node-ts-support')
const babel = require('@babel/core')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const web = require('react-native-web')

const svgRoot = path.dirname(require.resolve('react-native-svg/package.json'))
const svgRequire = Module.createRequire(path.join(svgRoot, 'package.json'))
const cssSourcePath = path.join(svgRoot, 'src/css/css.tsx')

// Ordinary inputs with explicit expectations, including existing SVG15 limits.
const fixtures = [
  {
    name: 'tag, class, id and attribute selectors',
    xml: '<svg><style>rect { fill: red } .accent { stroke: blue } #target { opacity: .75 } [fill="none"] { stroke-width: 3 }</style><rect id="target" class="accent" fill="none"/><circle id="other"/></svg>',
    expected: { target: { style: { fill: 'red', stroke: 'blue', opacity: '.75', strokeWidth: '3' } }, other: { style: undefined } },
  },
  {
    name: 'descendant and child selectors',
    xml: '<svg><style>g.outer .leaf { fill: teal } g.outer > .leaf { stroke: orange }</style><g class="outer"><rect id="direct" class="leaf"/><g><circle id="nested" class="leaf"/></g></g><rect id="outside" class="leaf"/></svg>',
    expected: { direct: { style: { fill: 'teal', stroke: 'orange' } }, nested: { style: { fill: 'teal' } }, outside: { style: undefined } },
  },
  {
    name: 'adjacent and general sibling selectors',
    xml: '<svg><style>.anchor + rect { fill: purple } .anchor ~ circle { stroke: gold }</style><g><path class="anchor"/><rect id="adjacent"/><rect id="not-adjacent"/><circle id="later"/></g><circle id="unrelated"/></svg>',
    expected: { adjacent: { style: { fill: 'purple' } }, 'not-adjacent': { style: undefined }, later: { style: { stroke: 'gold' } }, unrelated: { style: undefined } },
  },
  {
    name: 'grouped selectors',
    xml: '<svg><style>.first, #second { fill: navy; stroke-width: 2 }</style><rect id="first" class="first"/><circle id="second"/><path id="excluded"/></svg>',
    expected: { first: { style: { fill: 'navy', strokeWidth: '2' } }, second: { style: { fill: 'navy', strokeWidth: '2' } }, excluded: { style: undefined } },
  },
  {
    name: 'specificity, source order and inline priority',
    xml: '<svg><style>rect { fill: red; stroke: black }.tone { fill: green; stroke: blue } #specific { fill: purple }.tone { stroke: orange }.inline { fill: navy }</style><rect id="specific" class="tone"/><rect id="ordered" class="tone"/><rect id="inline" class="inline" style="fill: cyan"/></svg>',
    expected: { specific: { style: { fill: 'purple', stroke: 'orange' } }, ordered: { style: { fill: 'green', stroke: 'orange' } }, inline: { style: { fill: 'cyan', stroke: 'black' } } },
  },
  {
    name: 'important stylesheet and inline declarations',
    xml: '<svg><style>rect { fill: red !important; stroke: navy !important } #keep { fill: blue !important }</style><rect id="override" style="fill: green; stroke: gold"/><rect id="keep" style="fill: cyan !important"/></svg>',
    expected: { override: { style: { fill: 'red', stroke: 'navy' } }, keep: { style: { fill: 'cyan', stroke: 'navy' } } },
  },
  {
    name: 'attribute variables, nesting and fallback',
    xml: '<svg><style>svg { --brand: #247a61; --nested: var(--brand) }</style><rect id="variable" fill="var(--nested)" stroke="var(--missing, #987654)"/><circle id="literal" fill="#112233"/></svg>',
    expected: { variable: { fill: '#247a61', stroke: '#987654' }, literal: { fill: '#112233', style: undefined } },
  },
  {
    name: 'stylesheet variable token retains existing SVG behavior',
    xml: '<svg><style>svg { --brand: #247a61 } .tone { fill: var(--brand) }</style><rect id="style-variable" class="tone"/></svg>',
    expected: { 'style-variable': { style: { fill: 'var(--brand)' } } },
  },
  {
    name: 'currentColor and inherited color remain renderable',
    xml: '<svg><style>.palette { color: #2468ac } .icon { fill: currentColor }</style><g id="palette" class="palette"><rect id="icon" class="icon"/></g></svg>',
    expected: { palette: { style: { color: '#2468ac' } }, icon: { style: { fill: 'currentColor' } } },
    markupIncludes: ['color:rgba(36,104,172,1.00)', 'fill:currentColor'],
  },
  {
    name: 'SVG without style stays unchanged',
    xml: '<svg viewBox="0 0 16 16" color="#123456"><g><rect id="plain" fill="currentColor" style="stroke: blue"/><circle id="plain-circle" fill="#abcdef"/></g></svg>',
    expected: { plain: { fill: 'currentColor', style: { stroke: 'blue' } }, 'plain-circle': { fill: '#abcdef', style: undefined } },
    unchanged: true,
  },
]

function packageInfo(entry) {
  let directory = path.dirname(entry)
  while (!fs.existsSync(path.join(directory, 'package.json'))) {
    const parent = path.dirname(directory)
    assert.notEqual(parent, directory, 'Missing package metadata: ' + entry)
    directory = parent
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))
  return { directory, manifest }
}

// Resolve the actual import condition, not the CJS build of older dual packages.
function importEntry(requireEntry) {
  const { directory, manifest } = packageInfo(requireEntry)
  if (!manifest.exports) return pathToFileURL(requireEntry).href
  const exportMap = manifest.exports['.'] ?? manifest.exports
  const target = typeof exportMap === 'string' ? exportMap : exportMap?.import ?? exportMap?.default
  assert.equal(typeof target, 'string', 'Expected package import/default export for ' + manifest.name)
  return pathToFileURL(path.resolve(directory, target)).href
}

function sourceModule(filename, substitutions = {}) {
  const compiled = transformTypeScriptModule(fs.readFileSync(filename, 'utf8'), filename)
  const loaded = new Module(filename, module)
  loaded.filename = filename
  loaded.paths = Module._nodeModulePaths(path.dirname(filename))
  const nativeRequire = loaded.require.bind(loaded)
  loaded.require = request => Object.hasOwn(substitutions, request) ? substitutions[request] : nativeRequire(request)
  loaded._compile(compiled, filename)
  return loaded.exports
}

function setupXmlRuntime() {
  const originalLoad = Module._load
  const svgCjsRoot = path.join(svgRoot, 'lib/commonjs')
  const xmlTagsPath = path.join(svgCjsRoot, 'xmlTags.js')
  Module._load = function (request, parent, ...rest) {
    if (parent?.filename.startsWith(svgRoot + path.sep) && request === 'react-native') return web
    if (parent?.filename === xmlTagsPath && request === './elements') {
      return originalLoad.call(this, path.join(svgCjsRoot, 'elements.web.js'), parent, ...rest)
    }
    return originalLoad.call(this, request, parent, ...rest)
  }
  try {
    const fetchData = require(path.join(svgCjsRoot, 'utils/fetchData.js'))
    return { ...sourceModule(path.join(svgRoot, 'src/xml.tsx'), {
      './xmlTags': require(xmlTagsPath),
      './utils/fetchData': fetchData,
    }), ...fetchData }
  } finally {
    Module._load = originalLoad
  }
}

function moduleDataUrl(source) {
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
}

async function sourceEsmModule(xml, selectorImportUrl) {
  const runtimeKey = Symbol.for('islemind-svg-css-compat-real-xml')
  globalThis[runtimeKey] = xml
  // Actual XML exports and css-tree1's CJS exports need explicit ES bridges.
  // css-select is imported directly by Node, without any interop-marker shim.
  const xmlBridge = moduleDataUrl("const runtime = globalThis[Symbol.for('islemind-svg-css-compat-real-xml')]; export const { camelCase, fetchText, parse, SvgAst } = runtime;")
  const treeBridge = moduleDataUrl('import tree from ' + JSON.stringify(pathToFileURL(require.resolve('css-tree')).href) + '; export default tree; export const List = tree.List;')
  const importTargets = {
    react: pathToFileURL(require.resolve('react')).href,
    'react-native-svg': xmlBridge,
    'css-tree': treeBridge,
    'css-select': selectorImportUrl,
  }
  try {
    const transformed = babel.transformSync(fs.readFileSync(cssSourcePath, 'utf8'), {
      filename: cssSourcePath,
      babelrc: false,
      configFile: false,
      sourceType: 'module',
      plugins: [
        [require.resolve('@babel/plugin-transform-typescript'), { isTSX: true, allExtensions: true }],
        [require.resolve('@babel/plugin-transform-react-jsx'), { runtime: 'classic' }],
      ],
    }).code
    const rewritten = babel.transformSync(transformed, {
      filename: cssSourcePath + '.esm.js',
      babelrc: false,
      configFile: false,
      sourceType: 'module',
      plugins: [{ visitor: { ImportDeclaration(importPath) {
        const name = importPath.node.source.value
        assert.ok(Object.hasOwn(importTargets, name), 'Unmapped real-source import: ' + name)
        importPath.node.source.value = importTargets[name]
      } } }],
    }).code
    return await import(moduleDataUrl(rewritten))
  } finally {
    delete globalThis[runtimeKey]
  }
}

function snapshot(ast) {
  return {
    tag: ast.tag,
    props: JSON.parse(JSON.stringify(ast.props)),
    children: ast.children.map(child => typeof child === 'string' ? child : snapshot(child)),
  }
}

function indexById(ast, result = {}) {
  if (ast.props.id) result[ast.props.id] = ast.props
  for (const child of ast.children) if (typeof child !== 'string') indexById(child, result)
  return result
}

function runFixture(xml, inlineStyles, fixture) {
  let before, after
  const result = xml.parse(fixture.xml, ast => {
    before = snapshot(ast)
    const returned = inlineStyles(ast)
    assert.equal(returned, ast, fixture.name + ': preserves root AST identity')
    after = snapshot(ast)
    return returned
  })
  assert.ok(result, fixture.name + ': parsed SVG')
  if (fixture.unchanged) assert.deepEqual(after, before, fixture.name)
  const indexed = indexById(after)
  for (const [id, props] of Object.entries(fixture.expected)) {
    assert.ok(indexed[id], fixture.name + ': ' + id + ' exists')
    for (const [name, expected] of Object.entries(props)) {
      assert.deepEqual(indexed[id][name], expected, fixture.name + ': ' + id + '.' + name)
    }
  }
  if (fixture.markupIncludes) {
    const markup = renderToStaticMarkup(React.createElement(xml.SvgAst, { ast: result }))
    for (const value of fixture.markupIncludes) assert.ok(markup.includes(value), fixture.name + ': ' + value + '; markup=' + markup)
  }
  return after
}

async function main() {
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node24 for CJS require(ESM) compatibility')
  const selectorEntry = svgRequire.resolve('css-select')
  const engineRequire = Module.createRequire(selectorEntry)
  const parserEntry = engineRequire.resolve('css-what')
  const utilsEntry = engineRequire.resolve('domutils')
  const cjsEngine = svgRequire('css-select')
  const esmEngine = await import(importEntry(selectorEntry))
  assert.equal(typeof cjsEngine.default, 'function')
  assert.equal(typeof esmEngine.default, 'function')
  const parser = engineRequire('css-what')
  const esmParser = await import(importEntry(parserEntry))
  const parsed = parser.parse('g > .icon, #selected')
  assert.equal(parser.stringify(parsed), 'g > .icon, #selected')
  assert.deepEqual(esmParser.parse('g > .icon, #selected'), parsed)
  const utils = engineRequire('domutils')
  const esmUtils = await import(importEntry(utilsEntry))
  const handler = engineRequire('domhandler')
  const child = new handler.Element('rect', { id: 'rect' })
  const parent = new handler.Element('g', {}, [child])
  child.parent = parent
  for (const api of [utils, esmUtils]) {
    assert.deepEqual(api.getChildren(parent), [child])
    assert.equal(api.getName(child), 'rect')
    assert.equal(api.getParent(child), parent)
  }
  for (const api of [cjsEngine, esmEngine]) assert.deepEqual(api.default('#rect', parent), [child])

  const diagnostics = []
  const originalWarn = console.warn
  const originalError = console.error
  console.warn = (...args) => diagnostics.push(['warn', ...args])
  console.error = (...args) => diagnostics.push(['error', ...args])
  try {
    const xml = setupXmlRuntime()
    const cjs = sourceModule(cssSourcePath, { 'react-native-svg': xml })
    const esm = await sourceEsmModule(xml, importEntry(selectorEntry))
    for (const fixture of fixtures) {
      const cjsResult = runFixture(xml, cjs.inlineStyles, fixture)
      const esmResult = runFixture(xml, esm.inlineStyles, fixture)
      assert.deepEqual(esmResult, cjsResult, fixture.name + ': CJS/native ESM snapshot equality')
    }
  } finally {
    console.warn = originalWarn
    console.error = originalError
  }
  assert.deepEqual(diagnostics, [], 'No XML/CSS warnings or errors')
  const graph = [selectorEntry, parserEntry, utilsEntry].map(entry => {
    const { manifest } = packageInfo(entry)
    return { name: manifest.name, version: manifest.version }
  })
  console.log('PASS: ' + fixtures.length + ' real SVG CSS fixtures in Node24 CJS and native ESM; no XML/CSS warnings/errors')
  console.log(JSON.stringify({
    node: process.version,
    svgVersion: packageInfo(path.join(svgRoot, 'src/css/css.tsx')).manifest.version,
    cssSourceSha256: crypto.createHash('sha256').update(fs.readFileSync(cssSourcePath)).digest('hex'),
    graph,
  }, null, 2))
}

module.exports = { verifySvgCssCompatibility: main }
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
