const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
import AsyncStorage from '@react-native-async-storage/async-storage'
const { loadLanguagePreferenceSource, resolveEffectiveLanguage } = require('../src/i18n/languagePreference')
const {
  captureSourceDigest, concreteRoute, findDefaultControls, guideRouteSets, layout, measureFirstScreen, recordInitialDocumentPath, seedEvidenceSettings,
} = require('./collect-complete-ui-web-evidence')

it.each([
  ['/chat/[id]', '/chat/qa-ui-missing'],
  ['/agent/run/[runId]', '/agent/run/qa-ui-missing'],
  ['/help/[slug]', '/help/chat'],
  ['/settings/knowledge/[documentId]', '/settings/knowledge/qa-ui-missing'],
])('resolves the %s route to an isolated browser fixture path', (template, expected) => {
  expect(concreteRoute(template)).toBe(expected)
})

it('fails closed when a route template needs an unconfigured parameter', () => {
  expect(() => concreteRoute('/unknown/[missing]')).toThrow('Unknown dynamic route parameter: missing')
})

it('plans every bundled chapter separately for each supported language', () => {
  const routeSets = guideRouteSets()
  expect(routeSets.map(set => set.language)).toEqual(['zh-CN', 'en', 'ja'])
  const paths = routeSets[0].routes.map(item => item.route)
  expect(paths).toHaveLength(12)
  expect(new Set(paths).size).toBe(paths.length)
  for (const { routes } of routeSets) expect(routes.map(item => item.route)).toEqual(paths)
  expect(routeSets.map(set => set.routes.find(item => item.route === '/help/quick-start')?.guideTitle))
    .toEqual(['开始使用', 'Get started', 'はじめに'])
})

it.each([['zh-CN', 'ja'], ['en', 'zh-CN'], ['ja', 'en']])('uses fixture language %s on a browser set to %s', async (language, browserLanguage) => {
  const records = new Map()
  const localStorage = { getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value) }
  // Playwright serializes the function into an isolated page before the application starts.
  const initialise = vm.runInNewContext(`(${seedEvidenceSettings.toString()})`, { localStorage })
  initialise({ language, family: 'monet', mode: 'dark' })
  const stored = JSON.parse(localStorage.getItem('@islemind/settings'))
  const read = jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async key => localStorage.getItem(key))
  try {
    const source = await loadLanguagePreferenceSource({ strict: true })
    expect(resolveEffectiveLanguage(stored.language, source, browserLanguage)).toBe(language)
    expect(stored).toMatchObject({ themeId: 'monet', theme: 'dark', autoCheckApkUpdate: false })

    const changed = { ...stored, language: browserLanguage, theme: 'system' }
    localStorage.setItem('@islemind/settings', JSON.stringify(changed))
    initialise({ language, family: 'monet', mode: 'dark' })
    expect(JSON.parse(localStorage.getItem('@islemind/settings'))).toEqual(changed)
  } finally { read.mockRestore() }
})

it('detects changes to app entry points and Expo and Metro inputs without reading environment files', () => {
  const projectRoot = path.resolve('synthetic-web-source-root')
  const linkedUi = path.resolve('synthetic-web-linked-ui-root')
  const configuration = ['index.ts', 'index.web.ts', 'app.config.js', 'app.json', 'tsconfig.json', 'scripts/metro-web-isolation.cjs', 'scripts/user-guide.js']
  const inputs = new Map([...configuration, 'package.json', '.env'].map(file => [path.join(projectRoot, file), 'original']))
  const exists = jest.spyOn(fs, 'existsSync').mockImplementation(file => inputs.has(file))
  const stat = jest.spyOn(fs, 'statSync').mockReturnValue({ isDirectory: () => false })
  const read = jest.spyOn(fs, 'readFileSync').mockImplementation(file => inputs.get(file))
  const observations = []
  try {
    const baseline = captureSourceDigest(projectRoot, linkedUi)
    for (const file of [...configuration, '.env']) {
      const absolute = path.join(projectRoot, file)
      inputs.set(absolute, 'changed')
      observations.push([file, captureSourceDigest(projectRoot, linkedUi).hash !== baseline.hash])
      inputs.set(absolute, 'original')
    }
  } finally {
    exists.mockRestore()
    stat.mockRestore()
    read.mockRestore()
  }
  expect(observations).toEqual([...configuration.map(file => [file, true]), ['.env', false]])
})

it('identifies visible browser controls that still use platform appearance', () => {
  expect(findDefaultControls([
    { tag: 'BUTTON', label: 'Themed button', appearance: 'none' },
    { tag: 'INPUT', label: 'Search', appearance: 'auto' },
    { tag: 'SELECT', label: 'Choice', appearance: 'menulist' },
    { tag: 'TEXTAREA', label: 'Draft', appearance: 'none' },
    { tag: 'DIV', label: 'Custom control', appearance: 'auto' },
  ])).toEqual([
    { tag: 'INPUT', label: 'Search', appearance: 'auto' },
    { tag: 'SELECT', label: 'Choice', appearance: 'menulist' },
  ])
})

it('includes default-control findings in each route measurement', async () => {
  const page = { evaluate: async () => ({ family: 'minimal', mode: 'light', controlStyles: [
    { tag: 'BUTTON', label: 'Save', appearance: 'auto' },
  ] }) }
  await expect(layout(page)).resolves.toMatchObject({ defaultControls: [{ tag: 'BUTTON', label: 'Save', appearance: 'auto' }] })
})

const baseUrl = 'http://localhost:8081'

function pageForNavigation(httpStatus, finalUrl, boot = 'ready', documentUrl) {
  let url
  const app = { isVisible: async () => boot === 'ready' }
  const blocked = { isVisible: async () => boot === 'blocked' }
  app.or = () => ({ first: () => ({ waitFor: async () => {} }) })
  return {
    goto: jest.fn(async destination => {
      url = destination
      return httpStatus === null ? null : { status: () => httpStatus, url: () => documentUrl ?? destination }
    }),
    waitForFunction: jest.fn(),
    waitForLoadState: jest.fn(async () => { url = finalUrl }),
    getByTestId: jest.fn(id => id === 'app-workspace-viewport' ? app : blocked),
    url: () => url,
    evaluate: jest.fn(async () => ({ family: 'minimal', mode: 'light', overflow: [], controlStyles: [], textLength: 10 })),
  }
}

it.each([
  { language: 'en', chapter: 'Usage & costs', expectedFailure: undefined },
  { language: 'zh-CN', chapter: 'Usage & costs', expectedFailure: 'Page language mismatch: expected en; got zh-CN' },
  { language: 'en', chapter: 'Chat & attachments', expectedFailure: 'Missing guide chapter heading: Usage & costs' },
  { language: 'en', chapter: undefined, expectedFailure: 'Missing guide chapter heading: Usage & costs' },
])('checks the settled guide locale and visible chapter ($language/$chapter)', async ({ language, chapter, expectedFailure }) => {
  const page = pageForNavigation(200, baseUrl + '/help/usage')
  const getByRole = jest.fn((_role, options) => ({ isVisible: async () => chapter === options.name }))
  page.locator = jest.fn(() => ({ getAttribute: async () => language }))
  const getByTestId = page.getByTestId.getMockImplementation()
  page.getByTestId.mockImplementation(id => id === 'guide-anchor-title' ? { getByRole } : getByTestId(id))
  const result = await measureFirstScreen(page, baseUrl, '/help/usage', { language: 'en', guideTitle: 'Usage & costs' })
  expect(result.failure).toBe(expectedFailure)
  expect(result.actualLanguage).toBe(language)
  if (language === 'en') {
    expect(page.getByTestId).toHaveBeenCalledWith('guide-anchor-title')
    expect(getByRole).toHaveBeenCalledWith('heading', { name: 'Usage & costs', exact: true, level: 1 })
  }
  expect(page.evaluate).toHaveBeenCalledTimes(expectedFailure ? 0 : 1)
})

it('does not count a themed non-guide route in the wrong language', async () => {
  const page = pageForNavigation(200, baseUrl + '/settings/providers')
  page.locator = jest.fn(() => ({ getAttribute: async () => 'en' }))
  await expect(measureFirstScreen(page, baseUrl, '/settings/providers', { language: 'zh-CN' })).resolves.toMatchObject({
    actualLanguage: 'en', failure: 'Page language mismatch: expected zh-CN; got en',
  })
  expect(page.evaluate).not.toHaveBeenCalled()
})

it('does not count a correctly themed route when the application is blocked at startup', async () => {
  const page = pageForNavigation(200, baseUrl + '/agent', 'blocked')
  page.locator = jest.fn(() => ({ getAttribute: async () => 'zh-CN' }))
  await expect(measureFirstScreen(page, baseUrl, '/agent', { language: 'zh-CN' })).resolves.toEqual({
    httpStatus: 200, expectedPath: '/agent', finalOrigin: baseUrl, finalPath: '/agent',
    failure: 'Application startup is blocked',
  })
  expect(page.waitForLoadState).not.toHaveBeenCalled()
  expect(page.evaluate).not.toHaveBeenCalled()
})

it.each([404, 500, null])('does not count a themed page with document status %s', async httpStatus => {
  const page = pageForNavigation(httpStatus, baseUrl + '/documents/edit')
  const result = await measureFirstScreen(page, baseUrl, '/documents/edit')
  expect(result).toEqual({ httpStatus, expectedPath: '/documents/edit', failure: httpStatus === null
    ? 'No document HTTP response' : `Document HTTP status ${httpStatus}; expected 2xx` })
  expect(page.evaluate).not.toHaveBeenCalled()
})

it.each([
  ['/help/[slug]', '/help/chat', '/settings', baseUrl],
  ['/help/[slug]', '/help/chat', '/help/chat', 'http://localhost:8082'],
  ['/help/[slug]', '/help/chat', '/help/chat/', baseUrl],
  ['/chat', '/conversations', '/chat', baseUrl],
])('rejects %s when the expected %s does not match the settled path %s at %s', async (template, expectedPath, finalPath, finalOrigin) => {
  const page = pageForNavigation(200, finalOrigin + finalPath)
  page.evaluate.mockResolvedValueOnce(null)
  await expect(measureFirstScreen(page, baseUrl, template)).resolves.toMatchObject({
    httpStatus: 200, expectedPath, finalOrigin, finalPath,
    failure: `Final route mismatch: expected ${baseUrl}${expectedPath}; got ${finalOrigin}${finalPath}`,
  })
  expect(page.evaluate).toHaveBeenCalledTimes(1)
})

it.each([
  [baseUrl + '/agent', '/agent', true, '/agent'],
  [baseUrl + '/?source=fixture#private', '/', false, '/'],
  [baseUrl + '/agent', null, false, '/agent'],
])('records the document response and initial pathname when the task page settles at home (%s)', async (documentUrl, initialDocumentPath, taskScreenVisible, documentResponsePath) => {
  const page = pageForNavigation(200, baseUrl + '/', 'ready', documentUrl)
  page.evaluate.mockResolvedValueOnce(initialDocumentPath)
  const getByTestId = page.getByTestId.getMockImplementation()
  page.getByTestId.mockImplementation(id => id === 'agent-tasks-new' ? { isVisible: async () => taskScreenVisible } : getByTestId(id))
  await expect(measureFirstScreen(page, baseUrl, '/agent')).resolves.toMatchObject({
    httpStatus: 200, expectedPath: '/agent', finalPath: '/', documentResponseOrigin: baseUrl,
    documentResponsePath, initialDocumentPath, taskScreenVisible,
    failure: `Final route mismatch: expected ${baseUrl}/agent; got ${baseUrl}/`,
  })
})

it('records the document pathname before a same-document URL change', () => {
  const context = vm.createContext({ location: { pathname: '/agent' } })
  vm.runInContext(`(${recordInitialDocumentPath.toString()})()`, context)
  context.location.pathname = '/'
  expect(context.__islemindFirstScreenInitialPath).toBe('/agent')
})

it.each([
  ['/chat', '/chat', '/conversations'],
  ['/chat/[id]', '/chat/qa-ui-missing', '/chat/qa-ui-missing'],
])('measures %s only after Expo settles on the expected destination', async (template, requestedPath, expectedPath) => {
  const page = pageForNavigation(200, `${baseUrl}${expectedPath}?source=fixture#content`)
  await expect(measureFirstScreen(page, baseUrl, template)).resolves.toMatchObject({
    httpStatus: 200, expectedPath, finalOrigin: baseUrl, finalPath: expectedPath, family: 'minimal', mode: 'light',
  })
  expect(page.goto).toHaveBeenCalledWith(baseUrl + requestedPath, expect.any(Object))
  expect(page.evaluate).toHaveBeenCalledTimes(1)
})
