import { createContext } from 'react'
import { StyleSheet, Text } from 'react-native'
import { render } from '@testing-library/react-native'
import { DocumentMarkdownPreview } from './DocumentMarkdownPreview'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'

let mockFamily: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
let mockLanguage: 'en' | 'ja' | 'zh-CN' = 'en'
let mockAccent = '#7B41AD'
const mockAppearanceRefresh = createContext('')
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  require('react').useContext(mockAppearanceRefresh)
  return { colors: jest.requireActual('@/theme/colors').getColors(mockMode, mockFamily, undefined, mockAccent),
    canonicalThemeId: mockFamily, mode: mockMode, isDark: mockMode === 'dark' }
} }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => {
  const resources = mockLanguage === 'en' ? require('@/i18n/resources/en.json')
    : mockLanguage === 'ja' ? require('@/i18n/resources/ja.json') : require('@/i18n/resources/zh-CN.json')
  return key.split('.').reduce((current: any, part) => current?.[part], resources) ?? key
} }) }))

const labels = {
  en: { inline: 'inline_code', heading: 'Heading', link: 'Reference', image: 'Illustration', cell: 'Value' },
  ja: { inline: '行内_コード', heading: '見出し', link: '参照', image: '図', cell: '値' },
  'zh-CN': { inline: '行内_代码', heading: '标题', link: '参考', image: '插图', cell: '值' },
}
const appearances = CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).flatMap(mode =>
  (['en', 'ja', 'zh-CN'] as const).map(language => ({ family, mode, language }))))
const headings = appearances.flatMap(appearance => ([4, 5, 6] as const).map(level => ({ ...appearance, level })))
const palette = () => getColors(mockMode, mockFamily, undefined, mockAccent)
beforeEach(() => { mockFamily = 'minimal'; mockMode = 'light'; mockLanguage = 'en'; mockAccent = '#7B41AD' })
afterEach(() => jest.restoreAllMocks())

// The Markdown parser, AST renderer, style merging and native text hosts are real.
// Only appearance and translation inputs are controlled. This is not device QA.
it.each(appearances)('themes $family/$mode/$language inline code through the real Markdown renderer', async ({ family, mode, language }) => {
  mockFamily = family; mockMode = mode; mockLanguage = language
  const colors = palette(), typography = colors.design!.semantic.typography
  const screen = await render(<DocumentMarkdownPreview body={`Before \`${labels[language].inline}\` after.`} />)
  expect(screen.getByText(labels[language].inline)).toHaveStyle({
    ...typography.code, color: colors.text, backgroundColor: colors.ui.semantic.surface.muted,
    borderColor: colors.ui.section.divider, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: colors.ui.radius.controlSmall,
    paddingHorizontal: colors.design!.semantic.spacing.xs, paddingVertical: colors.design!.semantic.spacing.xxs,
  })
  await screen.unmount()
})

it.each(headings)('themes $family/$mode/$language heading $level through the real Markdown renderer', async ({ family, mode, language, level }) => {
  mockFamily = family; mockMode = mode; mockLanguage = language
  const colors = palette(), typography = colors.design!.semantic.typography
  const title = `${labels[language].heading} ${level}`
  const screen = await render(<DocumentMarkdownPreview body={`${'#'.repeat(level)} ${title}`} />)
  expect(screen.getByText(title)).toHaveStyle({ ...(level === 4 ? typography.label : typography.caption), color: colors.text })
  await screen.unmount()
})

it('exposes all six headings and keeps local links out of the interactive tree', async () => {
  const titles = ['Title', 'Section', 'Topic', 'Detail', 'Note', 'Example']
  const source = titles.map((title, index) => `${'#'.repeat(index + 1)} ${title}`).join('\n\n')
  const screen = await render(<DocumentMarkdownPreview body={`${source}

[Reference](https://example.com/reference)

[![Illustration](https://example.com/image.png)](https://example.com/image)`} />)
  expect(screen.getAllByRole('header')).toHaveLength(6)
  for (const name of titles) expect(screen.getByRole('header', { name })).toBeTruthy()
  const interactive = screen.getByTestId('document-preview').queryAll(node => typeof node.props.onPress === 'function')
  expect(interactive).toHaveLength(0)
  expect(screen.getByText('Reference')).toBeTruthy()
  expect(screen.getByText(require('@/i18n/resources/en.json').documents.imageNotLoaded)).toBeTruthy()
})

it('retains scroll regions while a parent updates reading progress', async () => {
  const body = '```ts\nconst original = 1\n```\n\n| A | B |\n| - | - |\n| one | two |'
  const Reader = ({ progress }: { progress: number }) => <>
    <DocumentMarkdownPreview body={body} />
    <Text>{progress}%</Text>
  </>
  const screen = await render(<Reader progress={0} />)
  const code = screen.getByTestId('document-code-scroll'), table = screen.getByTestId('document-table-scroll')
  await screen.rerender(<Reader progress={92} />)
  expect(screen.getByText('92%')).toBeTruthy()
  expect(screen.getByTestId('document-code-scroll') === code).toBe(true)
  expect(screen.getByTestId('document-table-scroll') === table).toBe(true)
})

it.each(CANONICAL_THEME_IDS)('keeps %s preview content, overflow and blocked resources while appearance changes', async family => {
  mockFamily = family
  const source = '# Original title\n\nBefore `retained_code` after.\n\n```ts\nconst original = 1\n```\n\n| A | B |\n| - | - |\n| one | two |\n\n[Reference](https://example.com/reference)\n\n![image](https://example.com/image.png)'
  const tree = () => <mockAppearanceRefresh.Provider value={`${mockMode}:${mockLanguage}:${mockAccent}`}>
    <DocumentMarkdownPreview body={source} />
  </mockAppearanceRefresh.Provider>
  const screen = await render(tree()), root = screen.getByTestId('document-preview')
  for (const mode of ['light', 'dark'] as const) for (const language of ['en', 'ja', 'zh-CN'] as const) {
    mockMode = mode; mockLanguage = language; mockAccent = mockAccent === '#7B41AD' ? '#176B59' : '#7B41AD'
    await screen.rerender(tree())
    const colors = palette()
    expect(screen.getByTestId('document-preview')).toBe(root)
    expect(screen.getByText('Original title')).toHaveStyle(colors.design!.semantic.typography.headline)
    expect(screen.getByText('retained_code')).toHaveStyle({ ...colors.design!.semantic.typography.code,
      borderColor: colors.ui.section.divider, borderRadius: colors.ui.radius.controlSmall })
    expect(screen.getByTestId('document-code-scroll').props.horizontal).toBe(true)
    expect(screen.getByTestId('document-code-scroll').props.nestedScrollEnabled).toBe(true)
    expect(screen.getByTestId('document-table-scroll').props.horizontal).toBe(true)
    expect(screen.getByTestId('document-table-scroll').props.nestedScrollEnabled).toBe(true)
    expect(screen.getByText('const original = 1').props.selectable).toBe(true)
    expect(screen.getByText('const original = 1')).toHaveStyle(colors.design!.semantic.typography.code)
    expect(screen.getByText('one')).toBeTruthy(); expect(screen.getByText('two')).toBeTruthy()
    const resources = language === 'en' ? require('@/i18n/resources/en.json')
      : language === 'ja' ? require('@/i18n/resources/ja.json') : require('@/i18n/resources/zh-CN.json')
    expect(screen.getByText(resources.documents.imageNotLoaded)).toBeTruthy()
    expect(screen.getByText(resources.documents.previewNotice)).toBeTruthy()
    expect(screen.queryAllByLabelText(labels[language].image)).toHaveLength(0)
    expect(screen.getByText('Reference')).toBeTruthy()
  }
  await screen.unmount()
})

it.each([100_000, 100_001])('preserves the existing %i-character preview boundary', async length => {
  const source = 'x'.repeat(length - 4) + 'tail'
  const screen = await render(<DocumentMarkdownPreview body={source} />)
  const resources = require('@/i18n/resources/en.json')
  expect(screen.getByText(source.slice(0, 100_000))).toBeTruthy()
  expect(screen.queryByText(resources.documents.previewLimit) !== null).toBe(length > 100_000)
  expect(screen.getByText(resources.documents.previewNotice)).toBeTruthy()
  await screen.unmount()
})

it.each(['🙂', '𠮷'])('keeps %s complete at the document preview boundary', async character => {
  const resources = require('@/i18n/resources/en.json')
  const fitting = 'x'.repeat(99_998) + character
  const screen = await render(<DocumentMarkdownPreview body={fitting} />)
  try {
    expect(screen.queryAllByText(fitting)).toHaveLength(1)
    expect(screen.queryByText(resources.documents.previewLimit)).toBeNull()

    const prefix = 'x'.repeat(99_999)
    await screen.rerender(<DocumentMarkdownPreview body={prefix + character + ' end'} />)
    expect(screen.queryAllByText(prefix)).toHaveLength(1)
    expect(screen.getByText(resources.documents.previewLimit)).toBeTruthy()
    expect(screen.getByText(resources.documents.previewNotice)).toBeTruthy()
  } finally { await screen.unmount() }
})
