import { useState } from 'react'
import { StyleSheet, View, useWindowDimensions } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Modal } from '@/components/ui/AppModal'
import { AppBackdrop } from '@/components/ui/AppBackdrop'
import { Text } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { Attachment } from '@/types/chatContracts'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { documentDateLabel } from '@/presentation/features/documents/documentDatePresentation'

/** Historical message text only. Opening this reader cannot acquire a current document. */
export function MessageTextAttachments({ attachments }: { attachments: readonly Attachment[] }) {
  const { colors } = useAppTheme()
  const { t, i18n } = useTranslation()
  const insets = useSafeAreaInsets()
  const { height } = useWindowDimensions()
  const [selected, setSelected] = useState<string>()
  const [details, setDetails] = useState(false)
  const items = attachments.filter(item => item.textSnapshot)
  const snapshot = items.find(item => item.id === selected)?.textSnapshot
  const typography = colors.design!.semantic.typography
  if (!items.length) return null
  return <View style={{ gap: 6, marginBottom: 8 }}>
    {items.map(item => <IsleButton key={item.id} testID={`message-document-${item.id}`} compact
      label={t('chat.savedDocuments.readSnapshot', { name: item.textSnapshot!.title })} onPress={() => { setDetails(false); setSelected(item.id) }} />)}
    {snapshot ? <Modal visible transparent animationType="none" onRequestClose={() => setSelected(undefined)}>
      <View testID="message-document-reader" accessibilityViewIsModal style={{ flex: 1, justifyContent: 'flex-end', alignItems: 'center' }}>
        <AppBackdrop onPress={() => setSelected(undefined)} style={[StyleSheet.absoluteFill, { backgroundColor: colors.backdrop }]} />
        <WorkspaceSurface role="reading" style={{ width: '100%', maxWidth: 760, height: Math.max(160, height - insets.top - 32),
          backgroundColor: colors.ui.semantic.surface.base, padding: 16, paddingBottom: Math.max(16, insets.bottom), gap: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text accessibilityRole="header" style={[typography.title, { flex: 1, color: colors.text }]}>{snapshot.title}</Text>
            <IsleButton compact label={t('common.close')} onPress={() => setSelected(undefined)} />
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 12, paddingBottom: 20 }}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('chat.savedDocuments.snapshotNotice')}</Text>
            <IsleButton compact label={t('source.savedSourceDetails')} onPress={() => setDetails(value => !value)} />
            {details ? <View style={{ gap: 6 }}>
              <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{documentDateLabel(snapshot.updatedAt, i18n.language)} · {snapshot.documentId}</Text>
              <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{snapshot.revision}</Text>
            </View> : null}
            <Text selectable testID="message-document-text" style={[typography.body, { color: colors.text }]}>{snapshot.text}</Text>
          </ScrollView>
        </WorkspaceSurface>
      </View>
    </Modal> : null}
  </View>
}
