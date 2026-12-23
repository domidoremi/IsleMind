import { render } from '@testing-library/react-native'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@/i18n/resources/en.json'
import ja from '@/i18n/resources/ja.json'
import zhCN from '@/i18n/resources/zh-CN.json'
import { conversationAnswerGroups } from '@/modules/conversations'
import type { Message } from '@/types/chatContracts'
import { CompressionBanner } from './ChatStatusBanners'
import { findLatestCompressionSummary, renderCompressionDetails } from './compressionSummary'

let mockTheme = 'minimal'
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = jest.requireActual('@/theme/colors').getColors('light', mockTheme)
  return { colors, design: colors.design, canonicalThemeId: mockTheme, isLiquidGlass: mockTheme === 'liquid-glass' }
} }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({ ISLE_MIN_TOUCH_TARGET: 44, IslePressable: require('react-native').Pressable }))
jest.mock('@/components/navigation/AnimatedNavigationIcon', () => ({ AnimatedNavigationIcon: () => null }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ useNavigationTrigger: jest.fn() }))

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en }, ja: { translation: ja }, 'zh-CN': { translation: zhCN } } })
})

function banner(metadata: Record<string, unknown>) {
  const message: Message = { id: 'answer', role: 'assistant', status: 'done', content: '', timestamp: 1,
    reasoning: [{ id: 'pack', type: 'system', title: 'Context', status: 'done', metadata }] }
  const compression = findLatestCompressionSummary(conversationAnswerGroups({ messages: [message] }).at(-1))
  if (!compression) throw new Error('Expected a compression summary')
  return <I18nextProvider i18n={i18n}><CompressionBanner compression={compression} onOpenDetails={jest.fn()} compact /></I18nextProvider>
}

it.each([
  ['minimal', 'zh-CN'], ['material', 'en'], ['monet', 'ja'], ['liquid-glass', 'zh-CN'],
])('shows only available measurements in %s (%s)', async (theme, language) => {
  mockTheme = theme
  await i18n.changeLanguage(language)
  const view = await render(banner({ compactMode: 'remote', pressureRatio: 1.2, nativeServerCompact: true }))
  if (theme === 'minimal') expect(view.getByRole('button')).toHaveStyle({ minHeight: 44 })
  expect(view.getByRole('button').props.accessibilityHint).toContain(i18n.t('contextPanel.selfTest.tapForDetails'))
  expect(view.getByText(i18n.t('chatRunner.trace.compactRemoteEligible'))).toBeOnTheScreen()
  expect(view.queryByText(/%/)).toBeNull()
  expect(view.queryByText(i18n.t('chat.compressionSavedTokens', { count: 0 }))).toBeNull()
  await view.rerender(banner({ compressionTriggered: true, compressionStrategy: 'application-model-summary',
    summarySourceMessageCount: 4, summaryKeptMessageCount: 6, compressionSourceTokens: 1000, compressionCompressedTokens: 250 }))
  expect(view.getByText(/6\/10/)).toBeOnTheScreen()
  expect(view.getByText('25%')).toBeOnTheScreen()
  expect(view.getByText(i18n.t('chat.compressionSavedTokens', { count: 750 }))).toBeOnTheScreen()
  await view.rerender(banner({ compressionTriggered: true, compressionEstimatedSavedTokens: 0 }))
  expect(view.queryByText(/%|0\/1/)).toBeNull()
  expect(view.getByText(i18n.t('chat.compressionSavedTokens', { count: 0 }))).toBeOnTheScreen()
})

it.each(['en', 'ja', 'zh-CN'])('localizes the measurement and estimate in the detail text (%s)', async language => {
  await i18n.changeLanguage(language)
  const text = renderCompressionDetails({
    messageId: 'test', mode: 'local', titleKey: 'chat.compressionBannerLocalTitle', messageKey: 'chat.compressionReasonLocalSummary',
    ratio: 0.25, savedTokens: 750, metadata: { sourceTokens: 1000, compressedTokens: 250, keptMessageCount: 1 },
  }, i18n.t)
  expect(text).toContain(i18n.t('chat.contextCapacity.estimatedOnly'))
  expect(text).toContain(i18n.t('chat.contextCapacity.compressionKept', { count: 1 }))
  expect(text).toContain(i18n.t('chat.contextCapacity.compressionSaved', { count: 750 }))
  expect(text).not.toMatch(/chat\.|trace\.|{{|undefined/)
})
