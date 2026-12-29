import { SettingsTaskWorkspace } from './SettingsTaskWorkspace'
import { DeviceToolCapabilities } from './DeviceToolCapabilities'
import { usePreferenceUndo } from './usePreferenceUndo'
import { SettingsValueSlider } from './SettingsValueSlider'
import { SavedSettingsField, SettingsFieldReceipt, useSettingsFieldSession } from './SettingsFieldSession'
import { SettingsSection, useSettingsTarget, useSettingsUndoAction } from './SettingsSection'
import { IsleButton } from '@/components/ui/isle'
import { useEffect, useState } from 'react'
import type { Settings } from '@/types/settingsContracts'
import { StyleSheet, View, useWindowDimensions, type StyleProp, type ViewStyle } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { MotiView } from 'moti'
import { useTranslation } from 'react-i18next'
import { AppIcon } from '@/components/ui/AppIcon'
import { IsleField, IslePressable, IsleToggle } from '@/components/ui/isle'
import { switchKeyboardProps } from '@/components/ui/isle/switchKeyboard'
import { acceptNumericDraft, commitNumericDraft, type NumericDraftKind, type NumericDraftRange } from '@/components/ui/numericDraft'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { normalizeSettingsIdentityDisplayName, SETTINGS_IDENTITY_DISPLAY_NAME_MAX_LENGTH } from '@/modules/settings'
import {
  clampProviderPlatformOutputTokens,
  clampProviderPlatformTemperature,
  PROVIDER_PLATFORM_MAX_OUTPUT_TOKENS,
  PROVIDER_PLATFORM_MAX_TEMPERATURE,
  PROVIDER_PLATFORM_MIN_CONFIGURED_OUTPUT_TOKENS,
  PROVIDER_PLATFORM_MIN_TEMPERATURE,
} from '@/modules/providers'
import { useSettingsStore } from '@/store/settingsStore'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'

export function PreferenceSettingsContent() {
  const { colors, canonicalThemeId } = useAppTheme()
  const { t } = useTranslation()
  const motion = useMotionPreference(true)
  const settings = useSettingsStore((state) => state.settings)
  const { updateSettings, undo, canUndo } = usePreferenceUndo()
  const { fontScale } = useWindowDimensions()
  const [contentWidth, setContentWidth] = useState(0)
  const fieldSession = useSettingsFieldSession()
  useSettingsUndoAction(canUndo, undo, fieldSession.busy)
  const target = useSettingsTarget()
  // The page applies safe-area/padding and a maxWidth. Window width can select
  // columns that do not fit (notably 200% text in landscape). Stay stacked until
  // the actual content box is measured, without remounting editable fields.
  const compact = contentWidth / fontScale < 430
  const fieldRowStyle = { flexDirection: compact ? 'column' : 'row', gap: 10, marginBottom: 8 } as const
  const fieldFlexStyle = compact ? undefined : { flex: 1, minWidth: 0 }
  const foldoutCardStyle = {
    marginTop: 8,
    borderRadius: Math.min(colors.ui.radius.card, 8),
    padding: compact ? 10 : 11,
    backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted,
    borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
    borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border,
  } as const
  const workflowMaxSteps = settings.agentWorkflowMaxSteps ?? 3
  const workflowMaxToolCalls = settings.agentWorkflowMaxToolCallsPerStep ?? 1
  const workflowOutputLimit = settings.agentWorkflowOutputCharLimit ?? 4800
  const capabilityTileWidth: ViewStyle['flexBasis'] = canonicalThemeId === 'material' ? '100%' : compact ? '48%' : canonicalThemeId === 'minimal' ? '48%' : '24%'
  const identitySection = (
      <View testID="preference-section-identity">
        <View style={{ marginTop: 10 }}>
          <SavedSettingsField
            session={fieldSession}
            settingKey="assistantDisplayName"
            label={t('preferences.assistantDisplayName')}
            value={settings.assistantDisplayName ?? ''}
            inputProps={{ placeholder: t('preferences.assistantDisplayNamePlaceholder'), maxLength: SETTINGS_IDENTITY_DISPLAY_NAME_MAX_LENGTH * 2, autoCorrect: false }}
            onCommit={(value) => updateSettings({ assistantDisplayName: normalizeSettingsIdentityDisplayName(value) })}
          />
        </View>
      </View>
  )
  const generationSection = (
      <View testID="preference-section-generation">
        <View testID="preference-generation-fields" style={[fieldRowStyle, { marginTop: 10, marginBottom: 0 }]}>
          <SettingsSection id="generation-temperature" style={fieldFlexStyle}><PreferenceNumericField
            session={fieldSession} settingKey="defaultTemperature"
            label={t('chat.temperature')}
            value={settings.defaultTemperature}
            onReset={() => updateSettings({ defaultTemperature: undefined })}
            range={{ min: PROVIDER_PLATFORM_MIN_TEMPERATURE, max: PROVIDER_PLATFORM_MAX_TEMPERATURE }}
            kind="decimal"
            placeholder={t('preferences.followModel')}
            normalize={clampProviderPlatformTemperature}
            onCommit={(value) => updateSettings({ defaultTemperature: value })}
          /></SettingsSection>
          <SettingsSection id="generation-tokens" style={fieldFlexStyle}><PreferenceNumericField
            session={fieldSession} settingKey="defaultMaxTokens"
            label={t('chat.maxTokens')}
            value={settings.defaultMaxTokens}
            onReset={() => updateSettings({ defaultMaxTokens: undefined })}
            range={{ min: PROVIDER_PLATFORM_MIN_CONFIGURED_OUTPUT_TOKENS, max: PROVIDER_PLATFORM_MAX_OUTPUT_TOKENS }}
            kind="integer"
            placeholder={t('preferences.followModel')}
            normalize={clampProviderPlatformOutputTokens}
            onCommit={(value) => updateSettings({ defaultMaxTokens: value })}
          /></SettingsSection>
        </View>
      </View>
  )
  const interactionSection = (
      <View testID="preference-section-interaction">
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
          <PreferenceCapabilityTile
            icon={settings.hapticsEnabled ? 'sun' : 'moon'}
            title={t('settings.haptics')}
            active={settings.hapticsEnabled}
            width={capabilityTileWidth}
            onPress={() => updateSettings({ hapticsEnabled: !settings.hapticsEnabled })}
          />
          <PreferenceCapabilityTile
            icon="command"
            title={t('preferences.commandPalette')}
            active={settings.commandPaletteEnabled ?? true}
            width={capabilityTileWidth}
            onPress={() => updateSettings({ commandPaletteEnabled: !(settings.commandPaletteEnabled ?? true) })}
          />


        </View>
      </View>
  )
  const workflowSection = (
      <View testID="preference-section-workflow"><MotiView from={target || motion !== 'full' ? undefined : { opacity: 0, translateY: -6 }} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={[foldoutCardStyle, canonicalThemeId === 'material' ? { borderRadius: 4, borderLeftWidth: 3, borderLeftColor: colors.ui.section.divider } : canonicalThemeId === 'liquid-glass' ? { borderRadius: colors.ui.radius.panel, borderWidth: 1, borderColor: colors.ui.semantic.chrome.border } : null]}>
          <View style={fieldRowStyle}>
            <SettingsSection id="workflow-steps" style={fieldFlexStyle}><PreferenceNumericField
              session={fieldSession} settingKey="agentWorkflowMaxSteps"
              label={t('preferences.agentWorkflowMaxSteps')}
              note={t('preferences.agentWorkflowMaxStepsNote')}
              value={settings.agentWorkflowMaxSteps ?? 3}
              range={{ min: 1, max: 8 }}
              kind="integer"
              onCommit={(value) => updateSettings({ agentWorkflowMaxSteps: value })}
            /></SettingsSection>
            <SettingsSection id="workflow-tools" style={fieldFlexStyle}><PreferenceNumericField
              session={fieldSession} settingKey="agentWorkflowMaxToolCallsPerStep"
              label={t('preferences.agentWorkflowMaxToolCalls')}
              note={t('preferences.agentWorkflowMaxToolCallsNote')}
              value={settings.agentWorkflowMaxToolCallsPerStep ?? 1}
              range={{ min: 1, max: 3 }}
              kind="integer"
              onCommit={(value) => updateSettings({ agentWorkflowMaxToolCallsPerStep: value })}
            /></SettingsSection>
          </View>
          <SettingsSection id="workflow-output"><PreferenceNumericField
            session={fieldSession} settingKey="agentWorkflowOutputCharLimit"
            label={t('preferences.agentWorkflowOutputLimit')}
            note={t('preferences.agentWorkflowOutputLimitNote')}
            value={settings.agentWorkflowOutputCharLimit ?? 4800}
            range={{ min: 512, max: 12000 }}
            kind="integer"
            onCommit={(value) => updateSettings({ agentWorkflowOutputCharLimit: value })}
          /></SettingsSection>
          <View style={{ gap: 8, marginTop: 10 }}>
            <IsleToggle
              icon={foreground => <AppIcon name="shield" color={foreground} size={18} />}
              title={t('preferences.agentWorkflowReadOnlyTools')}
              description={t('preferences.agentWorkflowReadOnlyToolsDescription')}
              active={settings.agentWorkflowAllowReadOnlyTools ?? true}
              onPress={() => updateSettings({ agentWorkflowAllowReadOnlyTools: !(settings.agentWorkflowAllowReadOnlyTools ?? true) })}
            />
            <IsleToggle
              icon={foreground => <AppIcon name="shield" color={foreground} size={18} />}
              title={t('preferences.agentWorkflowVisibleWrites')}
              description={t('preferences.agentWorkflowVisibleWritesDescription')}
              active={(settings.agentWorkflowAllowReadWriteTools ?? 'visible') !== false}
              onPress={() => updateSettings({ agentWorkflowAllowReadWriteTools: (settings.agentWorkflowAllowReadWriteTools ?? 'visible') === false ? 'visible' : false })}
            />
            <IsleToggle
              icon={foreground => <AppIcon name="shield" color={foreground} size={18} />}
              title={t('preferences.agentWorkflowDestructiveConfirm')}
              description={t('preferences.agentWorkflowDestructiveConfirmDescription')}
              active={(settings.agentWorkflowAllowDestructiveTools ?? 'confirm') === 'confirm'}
              onPress={() => updateSettings({ agentWorkflowAllowDestructiveTools: (settings.agentWorkflowAllowDestructiveTools ?? 'confirm') === 'confirm' ? false : 'confirm' })}
            />
          </View>
        </MotiView></View>
  )
  return (
    <View testID="preference-settings-content" style={{ width: '100%', minWidth: 0 }} onLayout={event => setContentWidth(event.nativeEvent.layout.width)}>
    <SettingsTaskWorkspace inline alwaysVisible={['identity', 'interaction', 'generation']} tasks={[
      { id: 'identity', title: t('preferences.identity'), description: t('settingsUx.identityHint'), icon: 'bot', summary: settings.assistantDisplayName || t('preferences.identityDefault'), content: <SettingsSection id="identity">{identitySection}</SettingsSection> },
      { id: 'generation', title: t('preferences.generation'), description: t('settingsUx.generationHint'), icon: 'settings-sliders', targets: ['generation-temperature', 'generation-tokens'], content: <SettingsSection id="generation">{generationSection}</SettingsSection> },
      { id: 'interaction', title: t('preferences.interaction'), description: t('settingsUx.interactionHint'), icon: 'command', content: <SettingsSection id="interaction">{interactionSection}</SettingsSection> },
      { id: 'workflow', title: t('preferences.agentWorkflow'), description: t('settingsUx.workflowHint'), icon: 'workflow', targets: ['workflow-steps', 'workflow-tools', 'workflow-output'], content: <SettingsSection id="workflow">{workflowSection}</SettingsSection> },
      { id: 'device-capabilities', title: t('deviceCapabilities.title'), description: t('deviceCapabilities.scope'), icon: 'device',
        content: <SettingsSection id="device-capabilities"><DeviceToolCapabilities settings={settings} /></SettingsSection> },
    ]} />
    </View>
  )
}

function PreferenceSectionHeading({
  icon,
  title,
  detail,
}: {
  icon: Parameters<typeof AppIcon>[0]['name']
  title: string
  detail?: string
}) {
  const { colors, canonicalThemeId } = useAppTheme()
  if (canonicalThemeId === 'minimal') {
    return (
      <View style={{ paddingBottom: 7, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.ui.semantic.chrome.border }}>
        <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{title}</Text>
        {detail ? <Text style={{ marginTop: 2, color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '500' }}>{detail}</Text> : null}
      </View>
    )
  }
  if (canonicalThemeId === 'material') {
    return (
      <View style={{ gap: 2 }}>
        <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{title}</Text>
        {detail ? <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '500' }}>{detail}</Text> : null}
      </View>
    )
  }
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}>
      <View style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center', borderRadius: 7, backgroundColor: colors.ui.semantic.surface.muted }}>
        <AppIcon name={icon} color={colors.textSecondary} size={16} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{title}</Text>
        {detail ? <Text style={{ marginTop: 1, color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '600', includeFontPadding: false }}>{detail}</Text> : null}
      </View>
    </View>
  )
}

function PreferenceCapabilityTile({
  icon,
  title,
  active,
  width,
  onPress,
}: {
  icon: Parameters<typeof AppIcon>[0]['name']
  title: string
  active: boolean
  width: ViewStyle['flexBasis']
  onPress: () => void
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const typography = colors.design!.semantic.typography
  return <IslePressable haptic accessibilityRole="switch" accessibilityLabel={title}
    accessibilityState={{ checked: active }} onPress={onPress} {...switchKeyboardProps(onPress)}
    style={{ flexGrow: 1, flexBasis: width, minWidth: 0 }}>
    <WorkspaceSurface role="task" selected={active} style={{ minHeight: 88, gap: 10, height: '100%' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <AppIcon name={icon} color={colors.ui.icon.accentForeground} size={18} />
        <Text style={[typography.label, { color: colors.text, flex: 1, minWidth: 0 }]}>{title}</Text>
      </View>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{t(active ? 'settings.enabled' : 'settings.disabled')}</Text>
    </WorkspaceSurface>
  </IslePressable>
}

function PreferenceNumericField({ session, settingKey, label, note, value, range, kind, placeholder, normalize, onCommit, onReset, style }: {
  session: ReturnType<typeof useSettingsFieldSession>; settingKey: keyof Settings;
  label: string; note?: string; value: number | undefined; range: NumericDraftRange; kind: NumericDraftKind; placeholder?: string;
  normalize?: (value: number) => number; onCommit: (value: number) => void; onReset?: () => void; style?: StyleProp<ViewStyle>
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const saved = typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
  const entry = session.entries[settingKey]
  const draft = entry?.draft ?? saved
  const [custom, setCustom] = useState(!onReset || value !== undefined)
  useEffect(() => { setCustom(!onReset || value !== undefined || Boolean(entry)) }, [value, Boolean(entry)])
  const parsed = commitNumericDraft(draft, range, kind)
  const invalid = Boolean(entry) && parsed === undefined
  function apply(next: number) { onCommit(normalize ? normalize(next) : next) }
  function commitDraft(text: string) {
    const next = commitNumericDraft(text, range, kind)
    if (next === undefined) throw new Error('Invalid numeric preference draft')
    apply(next)
  }
  function adjust(next: number) { if (next !== value) apply(next) }
  function step(direction: number) {
    const amount = kind === 'decimal' ? 0.1 : range.max > 1000 ? 256 : 1
    const next = commitNumericDraft(String(Math.round(((value ?? range.min) + direction * amount) * 10) / 10), range, kind)
    if (next !== undefined) adjust(next)
  }
  const locked = session.busy || Boolean(entry)
  return <View style={[style, { gap: 8 }]}>
    {onReset ? <>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 20 }}>
        <Text style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: '700', color: colors.text }}>{label}</Text>
        <SettingsFieldReceipt session={session} settingKey={settingKey} />
      </View>
      <View accessibilityRole="radiogroup" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {[false, true].map(option => {
          const select = () => {
            setCustom(option)
            if (!option) onReset()
          }
          return <IslePressable key={String(option)} disabled={locked} accessibilityRole="radio" accessibilityState={{ checked: custom === option, disabled: locked }} onPress={select} {...switchKeyboardProps(select, locked)} style={{ minHeight: 44, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: colors.ui.semantic.chrome.border, backgroundColor: custom === option ? colors.ui.control.primaryBackground : colors.ui.semantic.surface.muted }}>
            <Text style={{ fontSize: 14, color: custom === option ? colors.ui.control.primaryForeground : colors.text }}>{t(option ? 'settingsWorkspace.customValue' : 'settingsWorkspace.modelDefault')}</Text>
          </IslePressable>
        })}
      </View>
    </> : null}
    {custom ? <>
      {onReset && value === undefined && !entry ? <Text style={{ fontSize: 14, color: colors.textSecondary }}>{t('settingsWorkspace.chooseValue')}</Text> : null}
      {onReset && !locked ? <SettingsValueSlider label={label} value={value ?? range.min} min={range.min} max={range.max} step={kind === 'decimal' ? 0.1 : 1} logarithmic={kind === 'integer' && range.min > 0} onCommit={adjust} /> : null}
      {note ? <Text style={[colors.design!.semantic.typography.caption, { color: colors.textSecondary }]}>{note}</Text> : null}
      <IsleField label={onReset ? '' : label} labelAccessory={onReset ? undefined : <SettingsFieldReceipt session={session} settingKey={settingKey} />} inputProps={{ accessibilityLabel: label, value: draft, editable: !session.busy, onChangeText: next => {
        const accepted = acceptNumericDraft(draft, next, kind)
        if (accepted !== draft) session.edit(settingKey, accepted, saved)
      }, keyboardType: kind === 'integer' ? 'number-pad' : 'decimal-pad', placeholder: onReset ? t('settingsWorkspace.chooseValue') : placeholder }} />
      {entry ? <>
        <Text accessibilityRole={entry.error ? 'alert' : 'text'} accessibilityLiveRegion={entry.error ? 'assertive' : 'polite'} style={{ fontSize: 14, color: entry.error ? colors.ui.tone.danger.foreground : colors.textSecondary }}>{t(invalid ? 'settingsWorkspace.error' : entry.error ? `settingsWorkspace.${entry.error}` : 'settingsWorkspace.unsaved')}</Text>
        <Text style={{ fontSize: 14, color: colors.textSecondary }}>{range.min}–{range.max}</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <IsleButton label={t('settingsWorkspace.save')} feedbackPhase={session.savingKey === settingKey ? 'pending' : 'idle'}
            icon={foreground => <AppIcon name="check" size={16} color={foreground} />} busy={session.savingKey === settingKey}
            disabled={session.busy || invalid} onPress={() => void session.save(settingKey, commitDraft, text => text)} />
          <IsleButton label={t('settingsWorkspace.reload')} disabled={session.busy} onPress={() => session.discard(settingKey)} />
        </View>
      </> : null}
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <IsleButton label="−" accessibilityLabel={label + ' −'} disabled={locked} onPress={() => step(-1)} />
        <IsleButton label="+" accessibilityLabel={label + ' +'} disabled={locked} onPress={() => step(1)} />
      </View>
    </> : null}
  </View>
}

function PreferenceFoldoutHeader({ title, description }: { title: string; description?: string }) {
  const { colors } = useAppTheme()
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
        {title}
      </Text>
      {description ? (
        <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 2, fontWeight: '700', includeFontPadding: false }}>
          {description}
        </Text>
      ) : null}
    </View>
  )
}
