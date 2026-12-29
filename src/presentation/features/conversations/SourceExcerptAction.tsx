import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Keyboard, KeyboardAvoidingView, Platform, StyleSheet, View, useWindowDimensions } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useIsFocused } from 'expo-router'
import { Modal } from '@/components/ui/AppModal'
import { AppBackdrop } from '@/components/ui/AppBackdrop'
import { Text, TextInput } from '@/components/ui/AppText'
import { IsleButton, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { formatConversationSourceExcerpt } from '@/modules/conversations'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { appendToConversationComposerDraft } from './conversationComposerDraftCommand'

type SourceExcerptInput = Omit<Parameters<typeof formatConversationSourceExcerpt>[0], 'selectedText'>

const PASSAGES_PER_PAGE = 8

export function SourceExcerptAction({ source, refreshing }: { source: SourceExcerptInput; refreshing?: boolean }) {
  const { t } = useTranslation()
  const focused = useIsFocused()
  // Covered stack screens stay mounted; retire their modal and add callbacks on blur.
  if (!focused) return null
  // Retire the old picker and its callbacks without collapsing every measured section.
  if (refreshing) return source.availableText.trim()
    ? <IsleButton compact disabled accessibilityState={{ busy: true }} label={t('source.excerpt.choose')} /> : null
  const key = JSON.stringify([source.conversationId, source.messageId, source.citationId,
    source.scope, source.documentId, source.chunkId, source.updatedAt, source.availableText])
  return <SourceExcerptPicker key={key} source={source} />
}

function SourceExcerptPicker({ source }: { source: SourceExcerptInput }) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const { height } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const motion = useMotionPreference(true)
  const [open, setOpen] = useState(false)
  const [selection, setSelection] = useState<{ index: number; text: string }>()
  const [choosing, setChoosing] = useState(true)
  const [page, setPage] = useState(0)
  const [status, setStatus] = useState<'idle' | 'busy' | 'added' | 'failed'>('idle')
  const pending = useRef(false)
  const editorScroll = useRef<ScrollView>(null)
  // The list remembers the last position, but only the currently visible preview may append.
  const preview = open && !choosing ? selection : undefined
  const activePreview = useRef<typeof preview>(undefined)
  useLayoutEffect(() => {
    activePreview.current = preview
    return () => { activePreview.current = undefined }
  }, [preview])
  const selectedText = preview?.text ?? ''
  const start = page * PASSAGES_PER_PAGE
  const pieces = useMemo(() => {
    const parts: string[] = []
    for (const paragraph of source.availableText.split(/\n\s*\n/)) {
      const characters = Array.from(paragraph)
      for (let index = 0; index < characters.length; index += 1000) {
        const part = characters.slice(index, index + 1000).join('')
        if (part.trim()) parts.push(part)
      }
    }
    return parts
  }, [source.availableText])
  const valid = !!selectedText.trim() && selectedText.length <= 4000 && source.availableText.includes(selectedText)
  async function add() {
    if (!preview || activePreview.current !== preview || !valid || pending.current) return
    pending.current = true
    setStatus('busy')
    try {
      await appendToConversationComposerDraft(source.conversationId, formatConversationSourceExcerpt({ ...source, selectedText }))
      if (activePreview.current === preview) {
        activePreview.current = undefined
        setStatus('added')
        setOpen(false)
      }
    } catch { if (activePreview.current === preview) setStatus('failed') }
    finally { pending.current = false }
  }
  if (!pieces.length) return null
  return <View style={{ gap: 6 }}>
    <IsleButton compact label={t('source.excerpt.choose')} onPress={() => {
      setSelection(undefined); setPage(0); setChoosing(true); setStatus('idle'); setOpen(true)
    }} />
    {status === 'added' ? <Text accessibilityLiveRegion="polite" style={[typography.caption, { color: colors.textSecondary }]}>{t('source.excerpt.added')}</Text> : null}
    {open ? <Modal visible transparent animationType={motion === 'full' ? 'fade' : 'none'} onRequestClose={() => {
      if (Platform.OS === 'android' && Keyboard.isVisible()) Keyboard.dismiss()
      else if (!pending.current) setOpen(false)
    }}>
      <View testID="source-excerpt-sheet" accessibilityViewIsModal style={{ flex: 1 }}>
        <AppBackdrop onPress={() => { if (status !== 'busy') setOpen(false) }} style={[StyleSheet.absoluteFill, { backgroundColor: colors.backdrop }]} />
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, justifyContent: 'flex-end', alignItems: 'center' }}>
        <WorkspaceSurface role="reading" style={{ width: '100%', maxWidth: 760, height: Math.max(160, Math.min(620, height - insets.top - 32)), maxHeight: '100%',
          backgroundColor: colors.ui.semantic.surface.base, padding: 16, paddingBottom: Math.max(16, insets.bottom), gap: 10 }}>
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <Text accessibilityRole="header" style={[typography.title, { flex: 1, color: colors.text }]}>{t('source.excerpt.choose')}</Text>
            <IsleButton compact label={t('common.close')} disabled={status === 'busy'} onPress={() => setOpen(false)} />
          </View>
          <ScrollView ref={editorScroll} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12, paddingBottom: 16 }}>
            {choosing ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('source.excerpt.hint')}</Text> : null}
            <Text style={[typography.label, { color: colors.text }]}>{source.title}</Text>
            {!preview ? <>{pieces.slice(start, start + PASSAGES_PER_PAGE).map((part, offset) => {
              const index = start + offset
              const selected = selection?.index === index
              const sample = Array.from(part.trim()).slice(0, 96).join('')
              return <IslePressable key={index} accessibilityRole="button"
                accessibilityLabel={t('source.excerpt.passage', { index: index + 1 }) + ' · ' + sample}
                accessibilityState={{ selected, disabled: status === 'busy' }} disabled={status === 'busy'}
                testID={`source-excerpt-passage-${offset}`} onPress={() => { setSelection({ index, text: part }); setChoosing(false) }}
                style={{ minHeight: 44, padding: 12, borderWidth: 1, borderRadius: colors.ui.radius.field,
                  flexDirection: 'row', gap: 10, borderColor: selected ? colors.ui.semantic.control.focus : colors.border }}>
                <Text style={[typography.label, { color: colors.textSecondary }]}>{index + 1}</Text>
                <Text numberOfLines={4} style={[typography.body, { flex: 1, color: colors.text }]}>{part}</Text>
              </IslePressable>
            })}
            {pieces.length > PASSAGES_PER_PAGE ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <IsleButton compact label={t('agentTasks.previousPage')} disabled={page === 0 || status === 'busy'} onPress={() => setPage(page - 1)} />
              <IsleButton compact label={t('agentTasks.nextPage')} disabled={start + PASSAGES_PER_PAGE >= pieces.length || status === 'busy'} onPress={() => setPage(page + 1)} />
            </View> : null}</> : <>
            <IsleButton compact label={t('source.excerpt.chooseAnother')} disabled={status === 'busy'} onPress={() => { setChoosing(true); setStatus('idle') }} />
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'space-between' }}>
              <Text style={[typography.label, { color: colors.textSecondary }]}>{t('source.excerpt.selection')}</Text>
              <Text style={[typography.caption, { color: colors.textTertiary }]}>{selectedText.length.toLocaleString()} / 4,000</Text>
            </View>
            <TextInput testID="source-excerpt-selection" multiline value={selectedText} editable={status !== 'busy'} maxLength={4000}
              onFocus={() => editorScroll.current?.scrollToEnd({ animated: motion === 'full' })}
              onChangeText={text => { setSelection({ ...preview, text }); setStatus('idle') }}
              accessibilityLabel={t('source.excerpt.selection')} placeholder={t('source.excerpt.selection')}
              placeholderTextColor={colors.textTertiary} style={[typography.body, { color: colors.text, minHeight: 132, padding: 12,
                borderWidth: 1, borderColor: colors.border, borderRadius: colors.ui.radius.field, textAlignVertical: 'top' }]} />
            </>}
            {selectedText && !valid ? <Text accessibilityRole="alert" style={[typography.caption, { color: colors.textSecondary }]}>{t('source.excerpt.invalid')}</Text> : null}
            {status === 'failed' ? <Text accessibilityRole="alert" style={[typography.caption, { color: colors.textSecondary }]}>{t('source.excerpt.failed')}</Text> : null}
          </ScrollView>
          <IsleButton testID="source-excerpt-add" label={t('source.excerpt.add')} disabled={!valid || status === 'busy'} busy={status === 'busy'} onPress={() => void add()} />
        </WorkspaceSurface>
        </KeyboardAvoidingView>
      </View>
    </Modal> : null}
  </View>
}
