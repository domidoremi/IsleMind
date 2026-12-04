import { router } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { createLazyComponent } from '@/utils/lazyLoad'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'

const Content = createLazyComponent(async () => {
  const [{ DesktopAgentScreen }, { desktopLinkNative }] = await Promise.all([
    import('@/presentation/features/desktop-link/DesktopAgentScreen'), import('@/modules/desktop-link'),
  ])
  return { default: () => <DesktopAgentScreen port={desktopLinkNative} /> }
})
export default function DesktopAgentRoute() {
  const { t } = useTranslation()
  return <ThemeDetailFrame kind="agents" title={t('desktopAgent.title')} onBack={() => router.canGoBack() ? router.back() : router.replace('/agent')} backLabel={t('common.back')}><Content /></ThemeDetailFrame>
}
