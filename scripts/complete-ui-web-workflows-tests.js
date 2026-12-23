const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')
const { measureFirstScreen, seedEvidenceSettings, settle } = require('./collect-complete-ui-web-evidence')
const worklist = require('./fixtures/worklists/complete-ui-experience-worklist.json')
const en = require('../src/i18n/resources/en.json')
const zh = require('../src/i18n/resources/zh-CN.json')

const root = path.resolve(__dirname, '..')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const baseUrl = option('--base-url', 'http://localhost:8081').replace(/\/$/, '')
const output = path.resolve(root, option('--output', 'test-evidence/qa/complete-ui-web-workflows.json'))

async function checkGuideKeyboard(page) {
  const url = baseUrl + '/settings/system/appearance'
  const entry = await measureFirstScreen(page, baseUrl, '/settings/system/appearance', { language: 'en' })
  assert.equal(entry.failure, undefined)
  const draft = '#123ABC'
  const accent = page.getByTestId('settings-theme-accent-input')
  const guide = en.settingsWorkspace
  const trigger = page.getByRole('button', { name: guide.openManual, exact: true })
  const close = page.getByRole('button', { name: guide.closeManual, exact: true })
  const contents = page.getByRole('button', { name: guide.chapterContents, exact: true })
  const steps = page.getByRole('button', { name: 'Steps', exact: true })
  const stepsHeading = page.getByTestId('guide-anchor-steps').getByRole('heading', { level: 2, name: 'Steps', exact: true })
  const focused = locator => locator.evaluate(node => document.activeElement === node)
  async function tabTo(locator, shortcut = 'Tab') {
    await locator.waitFor({ state: 'visible' })
    for (let count = 0; count < 24 && !await focused(locator); count += 1) await page.keyboard.press(shortcut)
    assert.equal(await focused(locator), true, `${shortcut} reaches ${await locator.getAttribute('aria-label') ?? await locator.innerText()}`)
  }
  await accent.fill(draft)
  await accent.evaluate(node => { globalThis.__uiGuideAccent = node })
  await tabTo(trigger, 'Shift+Tab')
  await page.keyboard.press('Enter')
  await contents.waitFor({ state: 'visible' })
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await tabTo(contents)
  await page.keyboard.press('Enter')
  await tabTo(steps)
  await stepsHeading.evaluate(node => { globalThis.__uiGuideSteps = node })
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => {
    const scroll = document.querySelector('[data-testid="guide-scroll"]')
    const heading = document.querySelector('[data-testid="guide-anchor-steps"] h2')
    if (!scroll || !heading || !document.querySelector('[data-testid="workspace-reading-progress"]')) return false
    const viewport = scroll.getBoundingClientRect(), bounds = heading.getBoundingClientRect()
    return scroll.scrollTop > 0 && bounds.top >= viewport.top - 1 && bounds.bottom <= viewport.bottom + 1
  })
  assert.deepEqual(await stepsHeading.evaluate(node => ({
    sameNode: node === globalThis.__uiGuideSteps, focused: document.activeElement === node, tabIndex: node.tabIndex,
  })), { sameNode: true, focused: true, tabIndex: -1 })
  await page.keyboard.press('Tab')
  assert.equal(await page.getByTestId('guide-frame').evaluate(frame => frame.contains(document.activeElement)), true, 'Tab stays inside the guide')

  async function assertDraftAndFocus() {
    await close.waitFor({ state: 'hidden' })
    await page.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label, guide.openManual)
    assert.equal(page.url(), url)
    assert.deepEqual(await accent.evaluate(node => ({
      sameNode: node === globalThis.__uiGuideAccent,
      value: node.value,
      storedAccent: JSON.parse(localStorage.getItem('@islemind/settings')).themeAccent ?? null,
    })), { sameNode: true, value: draft, storedAccent: null })
  }
  await page.evaluate(() => history.back())
  await assertDraftAndFocus()
  await page.evaluate(() => history.forward())
  await tabTo(close)
  assert.equal(page.url(), url)
  await page.keyboard.press('Enter')
  await assertDraftAndFocus()
}

async function main() {
  if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(baseUrl) || !output.startsWith(root + path.sep)) throw new Error('Use a local server and workspace evidence path')
  const browser = await chromium.launch({ executablePath: option('--browser-path', 'C:/Program Files/Google/Chrome/Application/chrome.exe'), headless: true })
  const checks = []
  const errors = []
  let failure
  let page
  let diagnostic
  let stage = 'appearance preview'
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block' })
    await context.routeWebSocket('**/*', socket => socket.close())
    await context.route('**/*', request => request.request().url().startsWith(baseUrl + '/') || /^(data|blob):/.test(request.request().url()) ? request.continue() : request.abort())
    await context.addInitScript(seedEvidenceSettings, { family: 'minimal', mode: 'light', language: 'zh-CN' })
    await context.addInitScript(() => {
      // Clipboard outcomes are controlled in this browser only. Never write the OS clipboard.
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async text => {
          globalThis.__uiCopiedText = text
          globalThis.__uiCopyCalls = (globalThis.__uiCopyCalls || 0) + 1
          if (globalThis.__uiCopyImmediate) return
          await new Promise((resolve, reject) => { globalThis.__uiFinishCopy = resolve; globalThis.__uiRejectCopy = reject })
        },
      } })
      // Expo can fall back to execCommand after a denied asynchronous write.
      const execCommand = document.execCommand.bind(document)
      document.execCommand = (command, ...parameters) => {
        if (/^(copy|cut|paste)$/i.test(command)) {
          globalThis.__uiLegacyClipboardCalls = (globalThis.__uiLegacyClipboardCalls || 0) + 1
          return false
        }
        return execCommand(command, ...parameters)
      }
    })
    page = await context.newPage()
    page.on('pageerror', error => errors.push(error.message.slice(0, 250)))
    const entry = await measureFirstScreen(page, baseUrl, '/settings/system/appearance', { language: 'zh-CN' })
    assert.equal(entry.failure, undefined)
    await page.getByTestId('settings-theme-family-monet').click()
    await page.waitForFunction(() => document.documentElement.dataset.themeId === 'monet' && JSON.parse(localStorage.getItem('@islemind/settings')).themeId === 'monet')
    checks.push('family selection applies and persists without a second button')

    const originalAccent = await page.evaluate(() => JSON.parse(localStorage.getItem('@islemind/settings')).themeAccent ?? null)
    await page.getByTestId('settings-theme-accent-teal').click()
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('@islemind/settings')).themeAccent ?? null), originalAccent)
    checks.push('accent selection remains a local preview')
    await page.getByTestId('settings-theme-family-minimal').click()
    await page.waitForFunction(() => document.documentElement.dataset.themeId === 'minimal' && JSON.parse(localStorage.getItem('@islemind/settings')).themeId === 'minimal')
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('@islemind/settings')).themeAccent ?? null), originalAccent)
    await page.getByTestId('settings-appearance-apply').click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('@islemind/settings')).themeAccent === '#0F766E')
    checks.push('immediate family changes retain the pending accent until explicit Apply')
    await page.getByTestId('settings-theme-accent-default').click()
    await page.getByTestId('settings-appearance-apply').click()
    await page.waitForFunction(() => !JSON.parse(localStorage.getItem('@islemind/settings')).themeAccent)

    await page.getByTestId('settings-theme-mode-system').click()
    const rawDraft = '#unfinished'
    await page.getByTestId('settings-theme-accent-input').fill(rawDraft)
    await page.evaluate(() => { globalThis.__uiAccentNode = document.querySelector('[data-testid="settings-theme-accent-input"]') })
    for (const family of worklist.families) {
      stage = `apply ${family}`
      await page.getByTestId(`settings-theme-family-${family}`).click()
      await page.waitForFunction(family => document.documentElement.dataset.themeId === family && JSON.parse(localStorage.getItem('@islemind/settings')).theme === 'system', family)
      await page.waitForFunction(label => document.querySelector('[data-testid="settings-appearance-status-glyph"]')?.getAttribute('aria-label') === label, zh.settings.appearanceApplied)
      assert.equal(await page.getByTestId('settings-theme-accent-input').inputValue(), rawDraft)
      assert.equal(await page.evaluate(() => globalThis.__uiAccentNode === document.querySelector('[data-testid="settings-theme-accent-input"]')), true, 'native input identity survives family changes')
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('@islemind/settings')).themeId), family)
      checks.push(`${family}: applies durably without replacing the raw color input`)
      await page.getByTestId('settings-theme-accent-input').focus()
      for (const scheme of ['dark', 'light']) {
        stage = `${family}: system ${scheme}`
        await page.emulateMedia({ colorScheme: scheme })
        await page.waitForFunction(scheme => document.documentElement.dataset.themeMode === scheme, scheme)
        assert.equal(await page.evaluate(() => document.activeElement === globalThis.__uiAccentNode), true)
        assert.equal(await page.getByTestId('settings-theme-accent-input').inputValue(), rawDraft)
        checks.push(`${family}/${scheme}: follows system and retains focus/draft`)
      }
    }
    await page.getByTestId('settings-theme-accent-input').fill('')
    assert.equal(await page.getByTestId('app-toast-motion').count(), 0)

    stage = 'usage export denial and retry'
    await page.goto(baseUrl + '/settings/usage', { waitUntil: 'domcontentloaded' })
    assert.equal(await settle(page), undefined)
    await page.getByRole('button', { name: 'JSON', exact: true }).click()
    await page.waitForFunction(() => typeof globalThis.__uiRejectCopy === 'function')
    assert.equal(await page.getByRole('button', { name: zh.usage.exporting, exact: true }).isDisabled(), true)
    await page.evaluate(() => globalThis.__uiRejectCopy(new Error('QA usage clipboard denied')))
    await page.waitForFunction(label => document.querySelector('[data-testid="page-action-feedback"]')?.textContent.includes(label), zh.usage.exportFailed)
    assert.equal(await page.getByTestId('app-toast-motion').count(), 0)
    assert.equal(await page.getByRole('button', { name: 'JSON', exact: true }).isEnabled(), true)
    checks.push('usage export denial remains page-local and releases its controls')
    await page.getByTestId('page-action-feedback').getByRole('button', { name: zh.common.close, exact: true }).click()
    await page.evaluate(() => { globalThis.__uiCopyImmediate = true })
    await page.getByRole('button', { name: 'JSON', exact: true }).click()
    await page.waitForFunction(label => document.querySelector('[data-testid="page-feedback-indicator-announcement"]')?.textContent.includes(label), zh.usage.exportCopied)
    assert.equal(await page.getByTestId('page-action-feedback').count(), 0)
    assert.equal(await page.evaluate(() => globalThis.__uiCopyCalls), 2)
    assert.equal(await page.evaluate(() => globalThis.__uiLegacyClipboardCalls), 1)
    assert.equal(await page.evaluate(() => typeof globalThis.__uiCopiedText === 'string' && globalThis.__uiCopiedText.length > 0), true)
    checks.push('usage export retry confirms a real result rather than an exported-file claim')

    stage = 'source original launch denial'
    const sourceUrl = baseUrl + '/source?url=' + encodeURIComponent('https://example.invalid/qa-ui-original')
    await page.goto(sourceUrl, { waitUntil: 'domcontentloaded' })
    assert.equal(await settle(page), undefined)
    await page.evaluate(() => { window.open = () => { throw new Error('QA popup denied') } })
    await page.getByRole('button', { name: zh.source.openOriginal, exact: true }).click()
    await page.waitForFunction(label => document.querySelector('[data-testid="page-action-feedback"]')?.textContent.includes(label), zh.source.cannotOpen)
    assert.equal(page.url(), sourceUrl)
    assert.equal(await page.getByTestId('app-toast-motion').count(), 0)
    checks.push('source launch denial stays on its route with local feedback and no external popup')

    stage = 'document save and reload'
    await page.goto(baseUrl + '/documents/edit', { waitUntil: 'domcontentloaded' })
    assert.equal(await settle(page), undefined)
    const title = 'QA complete UI document'
    const body = 'A browser-owned fixture. No model or external service is contacted.'
    await page.getByTestId('document-title').fill(title)
    await page.getByTestId('document-body').fill(body)
    await page.getByRole('button', { name: zh.common.save, exact: true }).click()
    await page.waitForFunction(label => document.querySelector('[data-testid="document-save-status"]')?.textContent === label, zh.documents.saved)
    await page.waitForURL(url => url.pathname === '/documents/edit' && Boolean(url.searchParams.get('id')))
    const documentUrl = page.url()
    await page.reload({ waitUntil: 'domcontentloaded' })
    assert.equal(await settle(page), undefined)
    assert.equal(page.url(), documentUrl)
    assert.equal(await page.getByTestId('document-title').inputValue(), title)
    assert.equal(await page.getByTestId('document-body').inputValue(), body)
    checks.push('document save survives an actual browser reload')

    const draft = body + '\nNot saved.'
    stage = 'pending copy through system changes'
    await page.getByTestId('document-body').fill(draft)
    await page.getByRole('button', { name: zh.documents.copyText, exact: true }).click()
    assert.equal(await page.getByRole('button', { name: zh.documents.copyText, exact: true }).isDisabled(), true)
    await page.getByTestId('document-body').focus()
    await page.evaluate(() => {
      globalThis.__uiBodyNode = document.querySelector('[data-testid="document-body"]')
      globalThis.__uiBodyNode.setSelectionRange(5, 12)
    })
    for (const scheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme: scheme })
      await page.waitForFunction(scheme => document.documentElement.dataset.themeMode === scheme, scheme)
      assert.equal(await page.getByTestId('document-body').inputValue(), draft)
      assert.equal(await page.evaluate(() => document.activeElement === globalThis.__uiBodyNode && globalThis.__uiBodyNode.selectionStart === 5 && globalThis.__uiBodyNode.selectionEnd === 12), true)
    }
    stage = 'clipboard denial'
    await page.evaluate(() => globalThis.__uiRejectCopy(new Error('QA clipboard denied')))
    await page.waitForFunction(label => document.querySelector('[data-testid="document-copy-feedback"]')?.textContent.includes(label), zh.chat.clipboardUnavailable)
    assert.equal(await page.getByTestId('app-toast-motion').count(), 0)
    assert.equal(await page.getByTestId('document-body').inputValue(), draft)
    checks.push('clipboard failure stays inline and retains an unsaved document through system changes')
    stage = 'clipboard retry'
    await page.evaluate(() => { globalThis.__uiCopyImmediate = true })
    await page.getByRole('button', { name: zh.documents.copyText, exact: true }).click()
    await page.waitForFunction(label => document.querySelector('[data-testid="document-copy-announcement"]')?.textContent === label, zh.common.copied)
    assert.equal(await page.getByTestId('document-copy-feedback').count(), 0)
    assert.equal(await page.evaluate(() => globalThis.__uiCopiedText), draft)
    assert.equal(await page.evaluate(() => globalThis.__uiCopyCalls), 2)
    assert.equal(await page.evaluate(() => globalThis.__uiLegacyClipboardCalls), 1)
    assert.equal(await page.getByTestId('document-save-status').innerText(), zh.documents.unsaved)
    assert.equal(await page.getByTestId('app-toast-motion').count(), 0)
    checks.push('copy retry confirms its real outcome without saving the draft or showing a toast')
    await context.close()
    for (const { viewport, family, mode, reducedMotion } of [
      { viewport: { width: 390, height: 844 }, family: 'minimal', mode: 'light', reducedMotion: 'reduce' },
      { viewport: { width: 844, height: 390 }, family: 'monet', mode: 'dark', reducedMotion: 'no-preference' },
    ]) {
      stage = `help keyboard and history ${viewport.width}x${viewport.height}`
      const guideContext = await browser.newContext({ viewport, colorScheme: mode, reducedMotion, serviceWorkers: 'block' })
      await guideContext.routeWebSocket('**/*', socket => socket.close())
      await guideContext.route('**/*', request => request.request().url().startsWith(baseUrl + '/') || /^(data|blob):/.test(request.request().url()) ? request.continue() : request.abort())
      await guideContext.addInitScript(seedEvidenceSettings, { family, mode, language: 'en' })
      page = await guideContext.newPage()
      page.on('pageerror', error => errors.push(error.message.slice(0, 250)))
      await checkGuideKeyboard(page)
      checks.push(`${stage}: heading focus survives scroll; Back, Forward and Close preserve the unsaved editor`)
      if (viewport.width === 390) {
        stage = 'standalone guide title at 320px'
        await page.setViewportSize({ width: 320, height: 640 })
        const guide = await measureFirstScreen(page, baseUrl, '/help/personalization', { language: 'en' })
        assert.equal(guide.failure, undefined)
        // The standalone guide also has a navigation button beside Close.
        const title = page.getByTestId('guide-frame').getByRole('heading', { level: 1 }).first()
        assert.equal(await title.innerText(), 'Personalization')
        assert.equal(await title.evaluate(node => {
          const range = document.createRange()
          range.selectNodeContents(node)
          return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size
        }), 1, 'header actions wrap before the title breaks mid-word')
        checks.push(stage)
      }
      await guideContext.close()
    }
    assert.equal(errors.length, 0, JSON.stringify(errors))
  } catch (error) {
    failure = error.message.slice(0, 1500)
    if (page) diagnostic = await page.evaluate(() => ({
      family: document.documentElement.dataset.themeId,
      mode: document.documentElement.dataset.themeMode,
      mediaDark: matchMedia('(prefers-color-scheme: dark)').matches,
      storedTheme: JSON.parse(localStorage.getItem('@islemind/settings'))?.theme,
      copyReceipt: document.querySelector('[data-testid="document-copy-feedback"]')?.textContent?.slice(0, 160),
      pageReceipt: document.querySelector('[data-testid="page-action-feedback"]')?.textContent?.slice(0, 160),
    })).catch(() => undefined)
  }
  finally { await browser.close() }
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.writeFileSync(output, JSON.stringify({ schema: 'islemind.complete-ui-web-workflows.v1', capturedAt: new Date().toISOString(), checks, errors, failure, failureStage: failure ? stage : undefined, diagnostic, nativeAcceptance: false, isolatedBrowserData: true, osClipboardWritten: false, legacyClipboardBlocked: true }, null, 2))
  console.log(JSON.stringify({ passed: checks.length, failure, failureStage: failure ? stage : undefined, diagnostic, errors: errors.length, nativeAcceptance: false }))
  if (failure) process.exitCode = 1
}
main().catch(error => { console.error(error.message.slice(0, 1000)); process.exitCode = 1 })
