import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { AppNavigationButton } from '@/presentation/app-shell/AppNavigationButton'
import type { ReactNode, Ref } from 'react'
import { StyleSheet, View } from 'react-native'

import { AppIcon, appIconStroke, type AppIconName } from '@/components/ui/AppIcon'
import { IslePressable, IsleScreen, type IsleBackgroundState } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { PageFeedbackIndicator } from '@/components/ui/PageFeedback'
import { WorkspaceHeader } from '@/presentation/layout/WorkspaceHeader'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import { WORKSPACE_LIST_MAX_WIDTH } from '@/presentation/layout/workspaceLayout'
import { useAppNavigation } from './AppNavigationContext'

type ThemeDetailFrameProps = {
  kind: 'source' | 'missing-chat' | 'missing-page' | 'providers' | 'usage' | 'documents' | 'agents' | 'report'
  title: string
  titleRef?: Ref<View>
  subtitle?: string
  contextLabel?: string
  onBack: () => void
  backLabel: string
  leadingIcon?: AppIconName
  actions?: ReactNode
  backgroundState?: IsleBackgroundState
  headerMode?: 'full' | 'canvas'
  navigationMode?: 'workspace' | 'detail'
  headerMaxWidth?: number
  scrolled?: boolean
  readingProgress?: number
  children: ReactNode
}

export function ThemeDetailFrame({
  kind, title, titleRef, subtitle, contextLabel, onBack, backLabel, leadingIcon = 'back-previous', actions,
  backgroundState = 'idle', headerMode = 'full', navigationMode = 'detail', headerMaxWidth = WORKSPACE_LIST_MAX_WIDTH, scrolled = false, readingProgress = 0, children,
}: ThemeDetailFrameProps) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { width, fontScale } = useWorkspaceViewport()
  const layout = useWorkspaceLayout()
  const appNavigation = useAppNavigation()
  const workspaceMenu = navigationMode === 'workspace' && !!appNavigation
  const family = canonicalThemeId
  // Keep business content at one reconciliation path when only appearance changes.
  return (
    <IsleScreen padded={false} background={kind === 'source' ? 'focus' : 'default'} backgroundState={backgroundState}>
      <View style={styles.routeFrame} testID={`theme-detail-${family}-${kind}`}>
        {headerMode === 'full' ? <View style={[styles.headerContainer, {
          maxWidth: headerMaxWidth, paddingHorizontal: layout.gutter,
        }]}>
          <WorkspaceHeader title={title} titleRef={titleRef} subtitle={subtitle} contextLabel={contextLabel} compact={width / fontScale < 430}
            scrolled={scrolled} readingProgress={readingProgress}
            leading={workspaceMenu ? <AppNavigationButton /> : (
              <IslePressable accessibilityRole="button" accessibilityLabel={backLabel} onPress={onBack} style={styles.routeBack}>
                <AppIcon name={leadingIcon} color={colors.text} size={18} strokeWidth={appIconStroke.strong} />
              </IslePressable>
            )}
            trailing={<><PageFeedbackIndicator compact />{actions}{!workspaceMenu ? <AppNavigationButton /> : null}</>} />
        </View> : null}
        <View key="content" style={styles.routeContent}>{children}</View>
      </View>
    </IsleScreen>
  )
}

const styles = StyleSheet.create({
  routeFrame: { flex: 1, minWidth: 0, overflow: 'hidden' },
  headerContainer: { width: '100%', paddingTop: 8, alignSelf: 'center' },
  routeBack: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  routeContent: { flex: 1, minHeight: 0, minWidth: 0 },
})
