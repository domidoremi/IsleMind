import { fireEvent, render } from '@testing-library/react-native'
import { Platform } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { PageFeedbackBoundary } from '@/components/ui/PageFeedback'
import { IsleDialogContext } from '@/components/ui/isle/isleDialogContext'
import type { IsleDialogApi } from '@/components/ui/isle/isleDialogTypes'
import type { UsageExecutionDetail, UsageRecord } from '@/modules/diagnostics'
import { projectUsageRequests } from '@/modules/diagnostics/application/usageRequests'
import { summarizeUsageRecords } from '@/modules/diagnostics/application/usageSummary'
import { UsageExecutionDetailScreen } from './UsageExecutionDetailScreen'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: () => false },
  useFocusEffect: () => undefined,
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 } }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', mode: 'light', isDark: false }
} }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: { children: import('react').ReactNode }) => {
  const { View } = require('react-native')
  const { PageFeedbackIndicator } = jest.requireActual<typeof import('@/components/ui/PageFeedback')>('@/components/ui/PageFeedback')
  // Keep the real header feedback owner while isolating navigation and theme chrome.
  return <View><PageFeedbackIndicator compact />{children}</View>
} }))

const globalApi: IsleDialogApi = {
  toast: jest.fn(), notice: jest.fn(), confirm: jest.fn().mockResolvedValue(false),
  banner: jest.fn().mockReturnValue('banner'), dismissBanner: jest.fn(),
  hasPendingDialogs: jest.fn().mockReturnValue(false), subscribeDialogs: jest.fn().mockReturnValue(() => undefined),
}
const attempts: UsageRecord[] = [{
  schema: 'islemind.usage-record.v1', id: 'attempt', attemptIdentity: 'attempt', occurredAt: 100, completedAt: 200,
  providerId: 'recorded-provider', providerName: 'Recorded connection', requestedModel: 'selected', upstreamModel: 'upstream',
  operationSource: 'chat', dataSource: 'live-provider', measurementSource: 'unavailable', status: 'success',
  durationMs: 100, attempt: 0, attemptReason: 'initial', tokens: {}, costProvenance: 'unavailable',
  execution: { schema: 'islemind.request-execution.v1', logicalRequestId: 'request', requestStartedAt: 50 },
}]
const detail: UsageExecutionDetail = {
  reference: { kind: 'request', id: 'request' }, requests: projectUsageRequests(attempts), attempts,
  summary: summarizeUsageRecords(attempts), truncated: false,
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(Clipboard.setStringAsync).mockReset()
  jest.replaceProperty(Platform, 'OS', 'web')
})
afterEach(() => jest.restoreAllMocks())

it.each(['false', 'reject'] as const)('shows a local summary-copy failure and permits retry after %s', async outcome => {
  const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  if (outcome === 'reject') write.mockRejectedValueOnce(new Error('Clipboard unavailable'))
  else write.mockResolvedValueOnce(false)
  const loadDetail = jest.fn(async () => detail)
  // Match the request route's real boundary without loading the application bootstrap.
  const view = await render(<IsleDialogContext.Provider value={globalApi}>
    <PageFeedbackBoundary scopeKey={JSON.stringify(detail.reference)}>
      <UsageExecutionDetailScreen reference={detail.reference} params={{}} loadDetail={loadDetail} />
    </PageFeedbackBoundary>
  </IsleDialogContext.Provider>)
  try {
    await view.findByTestId('usage-execution-detail')
    expect(view.queryByTestId('page-action-feedback')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'usage.copyRedactedSummary' }))
    expect(await view.findByRole('alert', { name: 'chat.clipboardUnavailable' })).toBeTruthy()
    expect(view.getByText('chat.clipboardUnavailable')).toBeTruthy()
    expect(globalApi.toast).not.toHaveBeenCalled()

    await fireEvent.press(view.getByRole('button', { name: 'common.close' }))
    expect(view.queryByTestId('page-action-feedback')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'usage.copyRedactedSummary' }))
    expect(await view.findByRole('button', { name: 'common.copied' })).toBeTruthy()
    expect(view.queryByTestId('page-action-feedback')).toBeNull()
    expect(write).toHaveBeenCalledTimes(2)
    expect(globalApi.toast).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
  }
})
