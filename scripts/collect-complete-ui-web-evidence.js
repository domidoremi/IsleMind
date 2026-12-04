const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const root = path.resolve(__dirname, '..')
const worklist = require('./fixtures/worklists/complete-ui-experience-worklist.json')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const baseUrl = option('--base-url', 'http://localhost:8081').replace(/\/$/, '')
const smoke = args.includes('--smoke')
const helpMatrix = args.includes('--help-matrix')
const output = path.resolve(root, option('--output', helpMatrix ? 'test-evidence/qa/complete-ui-web-help' : 'test-evidence/qa/complete-ui-web'))
const summaryOnly = args.includes('--source-only')

function sourceRoutes(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) return sourceRoutes(file)
    if (!entry.name.endsWith('.tsx') || /^[+_]/.test(entry.name)) return []
    const route = '/' + path.relative(path.join(root, 'app'), file).replace(/\\/g, '/').replace(/\.tsx$/, '').replace(/(^|\/)index$/, '')
    return [route.replace(/\/$/, '') || '/']
  })
}
function routeTemplate(route) {
  return route.replace(/\/settings\/category\/[^/]+$/, '/settings/category/[category]')
    .replace(/\/settings\/system\/[^/]+$/, '/settings/system/[panel]')
}
function concreteRoute(route) {
  const parameters = { id: 'qa-ui-missing', runId: 'qa-ui-missing', slug: 'chat', documentId: 'qa-ui-missing' }
  return route.replace(/\[([^\]]+)\]/g, (_match, name) => {
    if (!Object.hasOwn(parameters, name)) throw new Error(`Unknown dynamic route parameter: ${name}`)
    return encodeURIComponent(parameters[name])
  })
}
function validateWorklist() {
  const actual = sourceRoutes(path.join(root, 'app'))
  const covered = new Set(worklist.routes.map(routeTemplate))
  const missing = actual.filter(route => !covered.has(route))
  const stale = [...covered].filter(route => !actual.includes(route))
  if (missing.length || stale.length) throw new Error(JSON.stringify({ missing, stale }))
  if (new Set(worklist.routes).size !== worklist.routes.length) throw new Error('Duplicate route coverage')
  for (const route of worklist.routes) concreteRoute(route)
  const contracts = fs.readFileSync(path.join(root, 'src/types/settingsContracts.ts'), 'utf8')
  for (const family of worklist.families) if (!contracts.includes(`'${family}'`)) throw new Error(`Unknown family: ${family}`)
}
function guideRouteSets() {
  const { loadGuide, renderBundle } = require('./user-guide')
  const guide = loadGuide()
  if (fs.readFileSync(path.join(root, 'src/generated/userGuide.ts'), 'utf8') !== renderBundle(guide)) {
    throw new Error('Offline guide bundle is stale; chapter evidence requires a synchronized guide')
  }
  return Object.entries(guide.chapters).map(([language, chapters]) => ({ language, routes: chapters.map(chapter => ({
    route: `/help/${encodeURIComponent(chapter.slug)}`, guideTitle: chapter.title,
  })) }))
}
function seedEvidenceSettings({ family, mode, language }) {
  if (localStorage.getItem('islemind-complete-ui-fixture')) return
  localStorage.setItem('@islemind/settings', JSON.stringify({
    themeId: family, theme: mode, language, autoCheckApkUpdate: false,
    systemStatusNotificationsEnabled: false, backgroundMotion: 'static',
  }))
  localStorage.setItem('@islemind/language-source', 'user')
  localStorage.setItem('islemind-complete-ui-fixture', '1')
}
function recordInitialDocumentPath() {
  globalThis.__islemindFirstScreenInitialPath = location.pathname
}
function captureSourceDigest(projectRoot = root, linkedUi = path.dirname(require.resolve('animal-island-ui-rn/package.json'))) {
  const hash = crypto.createHash('sha256')
  let files = 0
  function add(file, label) {
    if (!fs.existsSync(file)) return
    const stat = fs.statSync(file)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) add(path.join(file, name), `${label}/${name}`)
      return
    }
    hash.update(label).update('\0').update(fs.readFileSync(file)).update('\0')
    files += 1
  }
  // Include the config and guide inputs Metro reads before serving the app.
  for (const name of ['app', 'src', 'assets', 'index.ts', 'index.web.ts', 'package.json', 'bun.lock', 'app.json', 'app.config.js', 'app.config.ts',
    'tsconfig.json', 'babel.config.js', 'metro.config.js', 'scripts/metro-web-isolation.cjs', 'scripts/user-guide.js', 'docs/user-guide',
    'scripts/collect-complete-ui-web-evidence.js', 'scripts/complete-ui-web-workflows-tests.js', 'scripts/fixtures/worklists/complete-ui-experience-worklist.json']) {
    add(path.join(projectRoot, name), name)
  }
  for (const name of ['src', 'dist', 'package.json']) add(path.join(linkedUi, name), `linked-ui/${name}`)
  return { algorithm: 'sha256', files, hash: hash.digest('hex') }
}
async function settle(page) {
  const workspace = page.getByTestId('app-workspace-viewport')
  const blocked = page.getByTestId('app-startup-blocked')
  await workspace.or(blocked).first().waitFor({ state: 'visible', timeout: 60_000 })
  if (await blocked.isVisible()) return 'Application startup is blocked'
  await page.waitForFunction(() => document.documentElement.dataset.themeReady === 'true', null, { timeout: 60_000 })
  await page.waitForLoadState('networkidle', { timeout: 30_000 })
  if (!await workspace.isVisible()) return 'Application workspace is not visible'
}
async function layout(page) {
  const measured = await page.evaluate(() => {
    const visible = element => {
      for (let node = element; node && node !== document.body; node = node.parentElement) {
        const style = getComputedStyle(node)
        if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none' || Number(style.opacity) === 0 || node.getAttribute('aria-hidden') === 'true') return false
      }
      return true
    }
    const overflow = [...document.querySelectorAll('button,input,textarea,select,progress,meter,[role="button"],[role="radio"],[role="switch"]')]
      .filter(visible).flatMap(element => {
        const rect = element.getBoundingClientRect()
        if (!rect.width || rect.right <= innerWidth + 2 && rect.left >= -2) return []
        return [{ label: (element.getAttribute('aria-label') || element.getAttribute('data-testid') || element.textContent || '').slice(0, 80), left: Math.round(rect.left), right: Math.round(rect.right) }]
      }).slice(0, 8)
    const controlStyles = [...document.querySelectorAll('button,input,textarea,select,progress,meter')]
      .filter(visible).map(element => ({
        tag: element.tagName,
        label: (element.getAttribute('aria-label') || element.getAttribute('data-testid') || element.textContent || '').slice(0, 80),
        appearance: getComputedStyle(element).appearance,
      }))
    const text = document.body.innerText.trim()
    return {
      family: document.documentElement.dataset.themeId,
      mode: document.documentElement.dataset.themeMode,
      overflow,
      controlStyles,
      documentOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) > innerWidth + 2,
      textLength: text.length,
      excerpt: text.slice(0, 140),
    }
  })
  const { controlStyles, ...result } = measured
  return { ...result, defaultControls: findDefaultControls(controlStyles) }
}
function findDefaultControls(controls) {
  const nativeHosts = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'PROGRESS', 'METER'])
  return controls.filter(control => nativeHosts.has(control.tag) && control.appearance !== 'none')
}
async function measureFirstScreen(page, baseUrl, template, { language, guideTitle } = {}) {
  const route = concreteRoute(template)
  const origin = new URL(baseUrl).origin
  // app/chat/index.tsx replaces this legacy URL after the Expo route mounts.
  const expectedPath = route === '/chat' ? '/conversations' : route
  const response = await page.goto(baseUrl + route, { waitUntil: 'domcontentloaded', timeout: 90_000 })
  const httpStatus = response?.status() ?? null
  if (httpStatus === null) return { httpStatus, expectedPath, failure: 'No document HTTP response' }
  if (httpStatus < 200 || httpStatus >= 300) {
    return { httpStatus, expectedPath, failure: `Document HTTP status ${httpStatus}; expected 2xx` }
  }
  const startupFailure = await settle(page)
  const { origin: finalOrigin, pathname: finalPath } = new URL(page.url())
  const navigation = { httpStatus, expectedPath, finalOrigin, finalPath }
  if (finalOrigin !== origin || finalPath !== expectedPath) {
    const { origin: documentResponseOrigin, pathname: documentResponsePath } = new URL(response.url())
    const initialDocumentPath = await page.evaluate(() => globalThis.__islemindFirstScreenInitialPath ?? null).catch(() => null)
    return {
      ...navigation, documentResponseOrigin, documentResponsePath, initialDocumentPath,
      ...(route === '/agent' ? { taskScreenVisible: await page.getByTestId('agent-tasks-new').isVisible().catch(() => null) } : {}),
      failure: `Final route mismatch: expected ${origin}${expectedPath}; got ${finalOrigin}${finalPath}`,
    }
  }
  if (startupFailure) return { ...navigation, failure: startupFailure }
  if (language) {
    const actualLanguage = await page.locator('html').getAttribute('lang')
    navigation.actualLanguage = actualLanguage
    if (actualLanguage !== language) {
      return { ...navigation, failure: `Page language mismatch: expected ${language}; got ${actualLanguage}` }
    }
  }
  if (guideTitle !== undefined) {
    const heading = page.getByTestId('guide-anchor-title').getByRole('heading', { name: guideTitle, exact: true, level: 1 })
    if (!await heading.isVisible()) return { ...navigation, failure: `Missing guide chapter heading: ${guideTitle}` }
    navigation.guideTitle = guideTitle
  }
  return { ...navigation, ...await layout(page) }
}
async function main() {
  if (smoke && helpMatrix) throw new Error('--smoke and --help-matrix cannot be combined')
  validateWorklist()
  const families = smoke ? worklist.families.slice(0, 1) : worklist.families
  const modes = smoke ? worklist.modes.slice(0, 1) : worklist.modes
  const viewports = smoke ? worklist.viewports.slice(0, 1) : helpMatrix
    ? [...worklist.viewports, { id: 'mobile-landscape', width: 844, height: 390 }]
    : worklist.viewports
  const routeSets = helpMatrix ? guideRouteSets() : [{ language: 'zh-CN', routes: (smoke
    ? ['/', '/documents/edit', '/settings/providers', '/settings/preferences', '/settings/knowledge', '/settings/system/appearance', '/help/chat', '/report']
    : worklist.routes).map(route => ({ route })) }]
  const routeCount = new Set(routeSets.flatMap(({ routes }) => routes.map(({ route }) => route))).size
  const combinations = routeSets.reduce((total, { routes }) => total + routes.length, 0) * families.length * modes.length * viewports.length
  if (summaryOnly) {
    console.log(JSON.stringify({ routes: routeCount, ...(helpMatrix ? { languages: routeSets.map(({ language }) => language) } : {}), families: families.length, combinations }))
    return
  }
  if (!output.startsWith(root + path.sep)) throw new Error('Evidence output must remain inside the workspace')
  if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(baseUrl)) throw new Error('Use an explicit local development server')
  const startedAt = new Date().toISOString()
  const sourceStart = captureSourceDigest()
  fs.mkdirSync(output, { recursive: true })
  const { chromium } = require('playwright')
  const browser = await chromium.launch({
    executablePath: option('--browser-path', 'C:/Program Files/Google/Chrome/Application/chrome.exe'),
    headless: true,
  })
  const checks = []
  const blockedOrigins = new Set()
  try {
    for (const { language, routes } of routeSets) for (const family of families) for (const mode of modes) for (const viewport of viewports) {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, colorScheme: mode, reducedMotion: 'reduce', serviceWorkers: 'block' })
      await context.routeWebSocket('**/*', socket => socket.close())
      await context.route('**/*', request => {
        const url = request.request().url()
        if (url.startsWith(baseUrl + '/') || /^(data|blob):/.test(url)) return request.continue()
        try { blockedOrigins.add(new URL(url).origin) } catch {}
        return request.abort()
      })
      // This storage exists only in a new ephemeral browser context, never a user profile.
      await context.addInitScript(seedEvidenceSettings, { family, mode, language })
      await context.addInitScript(recordInitialDocumentPath)
      const page = await context.newPage()
      let errors = []
      page.on('pageerror', error => errors.push(error.message.slice(0, 200)))
      for (const { route, guideTitle } of routes) {
        errors = []
        let measured
        try {
          measured = await measureFirstScreen(page, baseUrl, route, { language, guideTitle })
        } catch (error) { measured = { failure: error.message.slice(0, 250) } }
        const passed = measured.failure === undefined && !errors.length && measured.family === family && measured.mode === mode
          && !measured.overflow.length && !measured.defaultControls.length && !measured.documentOverflow && measured.textLength > 0
        const result = { route, language, family, mode, viewport: viewport.id, passed, ...measured, errors }
        checks.push(result)
        fs.writeFileSync(path.join(output, 'progress.json'), JSON.stringify({ completed: checks.length, failed: checks.filter(check => !check.passed).length, latest: result }, null, 2))
        if (passed && route === '/settings/system/appearance') {
          await page.getByTestId('settings-appearance-preview').scrollIntoViewIfNeeded()
          await page.screenshot({ path: path.join(output, `${family}-${mode}-${viewport.id}.jpg`), type: 'jpeg', quality: 60 })
        }
      }
      console.log(`${language}/${family}/${mode}/${viewport.id}: ${checks.slice(-routes.length).filter(check => check.passed).length}/${routes.length}`)
      await context.close()
    }
  } finally { await browser.close() }
  const failed = checks.filter(check => !check.passed)
  const sourceEnd = captureSourceDigest()
  const sourceStable = sourceStart.files === sourceEnd.files && sourceStart.hash === sourceEnd.hash
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({
    schema: 'islemind.complete-ui-web-evidence.v1', scope: helpMatrix ? 'help-matrix' : smoke ? 'smoke' : 'full', startedAt, capturedAt: new Date().toISOString(),
    sourceStart, sourceEnd, sourceStable,
    routeCount, checks, passed: checks.length - failed.length,
    failed: failed.length, blockedOrigins: [...blockedOrigins], nativeAcceptance: false,
    ...(helpMatrix ? {} : { dynamicRouteState: worklist.dynamicRouteState }),
  }, null, 2))
  console.log(JSON.stringify({ checks: checks.length, passed: checks.length - failed.length, failed: failed.length, sourceStable, nativeAcceptance: false }))
  if (failed.length || !sourceStable) process.exitCode = 1
}

module.exports = { validateWorklist, sourceRoutes, routeTemplate, concreteRoute, guideRouteSets, seedEvidenceSettings, recordInitialDocumentPath, captureSourceDigest, findDefaultControls, settle, layout, measureFirstScreen }
if (require.main === module) main().catch(error => { console.error(error.message.slice(0, 1000)); process.exitCode = 1 })
