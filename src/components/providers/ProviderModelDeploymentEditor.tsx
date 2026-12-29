import { useState, type SetStateAction } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import type { AIProvider, ModelDeploymentField, ModelDeploymentValues } from '@/types/providerContracts'
import { getModelConfig } from '@/types/modelCatalog'
import { MODEL_DEPLOYMENT_FIELDS, parseProviderModelDeploymentConfiguration } from '@/types/modelDeployment'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleField } from '@/components/ui/isle'
import { WorkspaceChoice } from '@/presentation/layout/WorkspaceChoice'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useModelsDevCatalog } from '@/hooks/useModelsDevCatalog'
import { formatModelOverrideDraft } from './modelOverrideDraft'

export type ProviderModelDeploymentDrafts = Record<string, Partial<Record<ModelDeploymentField, string>>>
const booleanFields = ['supportsTools', 'supportsVision', 'supportsFiles', 'supportsStreaming'] as const

export function modelDeploymentDrafts(configuration: AIProvider['modelDeploymentOverrides']): ProviderModelDeploymentDrafts {
  return Object.fromEntries(Object.entries(parseProviderModelDeploymentConfiguration(configuration)?.models ?? {}).map(([id, fields]) =>
    [id, Object.fromEntries(Object.entries(fields).map(([field, value]) => [field,
      Array.isArray(value) ? value.length ? value.join(', ') : '[]' : formatModelOverrideDraft(value)]))]))
}

export function parseModelDeploymentDrafts(drafts: ProviderModelDeploymentDrafts): AIProvider['modelDeploymentOverrides'] {
  const models: Record<string, ModelDeploymentValues> = Object.create(null)
  for (const [id, fields] of Object.entries(drafts)) {
    const values: Record<string, unknown> = {}
    for (const field of MODEL_DEPLOYMENT_FIELDS) {
      const text = fields[field]?.trim()
      if (!text) continue
      if (field === 'contextWindow' || field === 'maxOutputTokens' || field === 'maxTemperature') {
        if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(text)) throw new Error('Invalid deployment limit.')
        values[field] = Number(text)
      } else if (field.startsWith('supports')) {
        if (text !== 'true' && text !== 'false') throw new Error('Invalid deployment capability.')
        values[field] = text === 'true'
      } else if (field === 'reasoningEfforts' || field === 'supportedParameters') {
        values[field] = text === '[]' ? [] : text.split(/[,，]/u).map(value => value.trim())
      } else values[field] = text
    }
    if (Object.keys(values).length) models[id] = values as ModelDeploymentValues
  }
  return parseProviderModelDeploymentConfiguration({ schema: 'islemind.provider-model-deployments.v1', models })
}

export function ProviderModelDeploymentEditor({ provider, model, drafts, onChange, onClearFeedback, disabled, validationSummary }: {
  provider: AIProvider; model: string; drafts: ProviderModelDeploymentDrafts
  onChange(drafts: SetStateAction<ProviderModelDeploymentDrafts>): void; onClearFeedback?: () => void; disabled?: boolean
  validationSummary?: string | null
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  useModelsDevCatalog()
  const [expanded, setExpanded] = useState(false)
  const typography = colors.design!.semantic.typography
  const body = [typography.body, { color: colors.textSecondary }]
  let valid = true
  let effective = getModelConfig(model, provider.type, provider)
  try {
    effective = getModelConfig(model, provider.type, { ...provider,
      modelDeploymentOverrides: parseModelDeploymentDrafts({ [model]: drafts[model] ?? {} }) })
  } catch { valid = false }
  const change = (field: ModelDeploymentField, value: string) => onChange(current => Object.fromEntries([...Object.entries(current), [model, { ...current[model], [field]: value }]]))
  const edited = Object.values(drafts[model] ?? {}).some(value => value?.trim())
  const sourceText = (field: ModelDeploymentField) => {
    const evidence = effective.fieldEvidence?.[field]
    const source = evidence?.source ?? (effective.source === 'inferred' ? 'inferred' : 'unknown')
    const value = field === 'maxOutputTokens' ? effective.outputTokenLimit?.tokens ?? effective[field] : effective[field]
    const unknown = source === 'unknown' || value === undefined || value === null || source === 'inferred' && field.startsWith('supports')
    const display = unknown ? t('modelDeployment.unknown') : typeof value === 'boolean'
      ? t(value ? 'modelDeployment.supported' : 'modelDeployment.unsupported')
      : Array.isArray(value) ? value.join(', ') || t('modelDeployment.empty') : String(value)
    return `${t('modelDeployment.effective', { value: display, source: source === 'models.dev' ? 'models.dev' : t(`modelDeployment.source.${source}`) })}${evidence?.verifiedAt ? ` · ${evidence.verifiedAt.slice(0, 10)}` : ''}`
  }
  return <View testID="provider-model-deployment" style={{ gap: 12, minWidth: 0 }}>
    <IsleButton testID="provider-deployment-toggle" label={t(expanded ? 'modelDeployment.hide' : 'modelDeployment.title')}
      onPress={() => setExpanded(value => !value)} />
    {expanded ? <View style={{ gap: 16 }}>
      <Text style={body}>{t('modelDeployment.scope', { model })}</Text>
      <Text style={body}>{t('modelDeployment.boundsHint')}</Text>
      {(['contextWindow', 'maxOutputTokens', 'maxTemperature'] as const).map(field => <View key={field} style={{ gap: 6 }}>
        <IsleField label={t(`modelDeployment.field.${field}`)} inputProps={{
          testID: `provider-deployment-${field}`, value: drafts[model]?.[field] ?? '', editable: !disabled,
          keyboardType: field === 'maxTemperature' ? 'decimal-pad' : 'number-pad', placeholder: t('modelConfiguration.inherit'),
          onChangeText: value => change(field, value),
        }} />
        <Text testID={`provider-deployment-effective-${field}`} style={body}>{valid ? sourceText(field) : t('modelConfiguration.awaitValid')}</Text>
      </View>)}
      {booleanFields.map(field => <View key={field} style={{ gap: 6 }}>
        <Text style={[typography.label, { color: colors.text }]}>{t(`modelDeployment.field.${field}`)}</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
          {['', 'true', 'false'].map(value => <WorkspaceChoice key={value} role="radio"
            testID={`provider-deployment-${field}-${value || 'inherit'}`} selected={(drafts[model]?.[field] ?? '') === value} disabled={disabled}
            label={t(value === '' ? 'modelConfiguration.inherit' : value === 'true' ? 'modelDeployment.supported' : 'modelDeployment.unsupported')}
            accessibilityLabel={`${t(`modelDeployment.field.${field}`)} · ${t(value === '' ? 'modelConfiguration.inherit' : value === 'true' ? 'modelDeployment.supported' : 'modelDeployment.unsupported')}`}
            onPress={() => change(field, value)} />)}
        </View>
        <Text testID={`provider-deployment-effective-${field}`} style={body}>{valid ? sourceText(field) : t('modelConfiguration.awaitValid')}</Text>
      </View>)}
      {(['preferredEndpoint', 'reasoningMode', 'reasoningEfforts', 'supportedParameters'] as const).map(field => <View key={field} style={{ gap: 6 }}>
        <IsleField label={t(`modelDeployment.field.${field}`)} note={t(`modelDeployment.hint.${field}`)} inputProps={{
          testID: `provider-deployment-${field}`, value: drafts[model]?.[field] ?? '', editable: !disabled,
          autoCapitalize: 'none', autoCorrect: false, placeholder: t('modelConfiguration.inherit'), onChangeText: value => change(field, value),
        }} />
        <Text style={body}>{valid ? sourceText(field) : t('modelConfiguration.awaitValid')}</Text>
      </View>)}
      {!valid && validationSummary !== t('modelDeployment.invalid') ? <Text accessibilityRole="alert" style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('modelDeployment.invalid')}</Text> : null}
      <IsleButton testID="provider-deployment-reset" label={t('modelDeployment.reset')} disabled={disabled || !edited} onPress={() => {
        onChange(current => Object.fromEntries(Object.entries(current).filter(([id]) => id !== model)))
      }} />
      {provider.modelDeploymentObservations?.models[model] && onClearFeedback ? <View style={{ gap: 6 }}>
        <Text style={body}>{t('modelDeployment.clearFeedbackHint')}</Text>
        <IsleButton testID="provider-deployment-clear-feedback" label={t('modelDeployment.clearFeedback')} disabled={disabled} onPress={onClearFeedback} />
      </View> : null}
    </View> : null}
  </View>
}
