import { useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import type { GenerationParameterKey } from '@/core'
import type { AIProvider, ProviderModelParameterConfiguration } from '@/types/providerContracts'
import { applyProviderModelParameterOverrides, parseProviderModelParameterConfiguration, providerSettingsEndpointOrigin, PROVIDER_MODEL_PARAMETERS_SCHEMA, type ProviderRuntimeChatRequest } from '@/modules/providers'
import { resolveProviderModelExecutionProfile } from '@/bootstrap/providerModelExecutionProfile'
import { providerRequestSerializer } from '@/bootstrap/providerRequestBinding'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleField, IsleSearchField } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useModelsDevCatalog } from '@/hooks/useModelsDevCatalog'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { WorkspaceChoice } from '@/presentation/layout/WorkspaceChoice'
import { getProviderDisplayModel } from '@/utils/providerModels'
import { ProviderModelPagination, PROVIDER_MODEL_PAGE_SIZE } from './ProviderModelSourceFilter'
import { ProviderModelDeploymentEditor, parseModelDeploymentDrafts, type ProviderModelDeploymentDrafts } from './ProviderModelDeploymentEditor'
import { formatModelOverrideDraft } from './modelOverrideDraft'

export type ProviderModelParameterDrafts = Record<string, Partial<Record<GenerationParameterKey, string>>>
const parameterKeys: readonly GenerationParameterKey[] = ['temperature', 'topP', 'topK', 'maxTokens']
const chooseModelTestId = 'provider-parameter-choose-model'

export function modelParameterDrafts(configuration: AIProvider['modelParameterOverrides']): ProviderModelParameterDrafts {
  const drafts: ProviderModelParameterDrafts = {}
  for (const [model, values] of Object.entries(parseProviderModelParameterConfiguration(configuration)?.models ?? {})) {
    drafts[model] = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, formatModelOverrideDraft(value)]))
  }
  return drafts
}

export function parseModelParameterDrafts(drafts: ProviderModelParameterDrafts): ProviderModelParameterConfiguration | undefined {
  const models: ProviderModelParameterConfiguration['models'] = Object.create(null)
  for (const [model, fields] of Object.entries(drafts)) {
    const values: Partial<Record<GenerationParameterKey, number>> = {}
    for (const key of parameterKeys) {
      const text = fields[key]?.trim()
      if (!text) continue
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(text)) throw new Error('Invalid model parameter draft.')
      values[key] = Number(text)
    }
    if (Object.keys(values).length) models[model] = values
  }
  return parseProviderModelParameterConfiguration({ schema: PROVIDER_MODEL_PARAMETERS_SCHEMA, models })
}

export function ProviderModelParameterEditor({ provider: savedProvider, models, initialModel, selectedModel, onSelectedModelChange, search: controlledSearch, onSearchChange, disabled, drafts, onChange, deploymentDrafts, onDeploymentChange, onClearDeploymentFeedback, validationSummary }: {
  provider: AIProvider
  models: string[]
  initialModel?: string
  selectedModel?: string
  onSelectedModelChange?: (model: string) => void
  search?: string
  onSearchChange?: (value: string) => void
  disabled?: boolean
  drafts: ProviderModelParameterDrafts
  onChange: (drafts: SetStateAction<ProviderModelParameterDrafts>) => void
  deploymentDrafts?: ProviderModelDeploymentDrafts
  onDeploymentChange?: (drafts: SetStateAction<ProviderModelDeploymentDrafts>) => void
  onClearDeploymentFeedback?: (model: string) => void
  validationSummary?: string | null
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const catalogRevision = useModelsDevCatalog()
  const provider = useMemo(() => {
    if (!deploymentDrafts) return savedProvider
    try { return { ...savedProvider, modelDeploymentOverrides: parseModelDeploymentDrafts(deploymentDrafts) } }
    catch { return savedProvider }
  }, [savedProvider, deploymentDrafts])
  const [localSelected, setSelected] = useState(initialModel ?? models[0] ?? '')
  const requestedSelection = selectedModel ?? localSelected
  const selected = models.includes(requestedSelection) ? requestedSelection : models[0] ?? ''
  const [localSearch, setSearch] = useState('')
  const search = controlledSearch ?? localSearch
  const [pickerOpen, setPickerOpen] = useState(false)
  const editorHost = useRef<View>(null)
  const pickerHost = useRef<View>(null)
  const closedPicker = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (pickerOpen) return
    const picker = closedPicker.current
    closedPicker.current = null
    if (!picker || disabled) return
    const { activeElement, body } = picker.ownerDocument
    if (activeElement && activeElement !== body && !picker.contains(activeElement)) return
    const editor = editorHost.current as unknown as HTMLElement | null
    const trigger = editor?.querySelector<HTMLElement>(`[data-testid="${chooseModelTestId}"]`)
    if (trigger?.isConnected) trigger.focus()
  }, [disabled, pickerOpen])
  function closePicker(model?: string) {
    if (Platform.OS === 'web') {
      const picker = pickerHost.current as unknown as HTMLElement | null
      closedPicker.current = picker?.contains(picker.ownerDocument.activeElement) ? picker : null
    }
    if (model !== undefined) (onSelectedModelChange ?? setSelected)(model)
    setPickerOpen(false)
  }
  const [page, setPage] = useState({ query: search, index: 0 })
  const [showUnsupported, setShowUnsupported] = useState(false)
  const [scopeOpen, setScopeOpen] = useState(false)
  const matches = useMemo(() => models.filter(model => `${model} ${getProviderDisplayModel(provider, model)}`.toLowerCase()
    .includes(search.trim().toLowerCase())), [models, provider, search])
  const currentPage = page.query === search ? Math.min(page.index, Math.max(0, Math.ceil(matches.length / PROVIDER_MODEL_PAGE_SIZE) - 1)) : 0
  const choices = matches.slice(currentPage * PROVIDER_MODEL_PAGE_SIZE, (currentPage + 1) * PROVIDER_MODEL_PAGE_SIZE)
  const profile = useMemo(() => selected ? resolveProviderModelExecutionProfile({ provider, model: selected }) : undefined, [provider, selected, catalogRevision])
  const baseRequest = useMemo<ProviderRuntimeChatRequest>(() => ({
    provider, model: selected, messages: [],
    generationParameterSources: { temperature: 'provider-default', topP: 'provider-default', topK: 'provider-default', maxTokens: 'provider-default' },
  }), [provider, selected])
  const support = useMemo(() => selected ? providerRequestSerializer.serialize(baseRequest).conformance.parameterDiagnostics : undefined,
    [baseRequest, selected, catalogRevision])
  const modelDrafts = drafts[selected]
  const preview = useMemo(() => {
    if (!selected) return undefined
    try {
      const overrides = parseModelParameterDrafts({ [selected]: modelDrafts ?? {} })
      if (!overrides) return support
      return providerRequestSerializer.serialize(applyProviderModelParameterOverrides({
        ...baseRequest, provider: { ...baseRequest.provider, modelParameterOverrides: overrides },
      })).conformance.parameterDiagnostics
    } catch { return undefined }
  }, [baseRequest, modelDrafts, selected, support])
  const unsupported = parameterKeys.filter(key => {
    const reason = support?.entries[key].reason
    return reason === 'unsupported-model' || reason === 'unsupported-endpoint' || reason === 'reasoning-conflict'
  })
  const typography = colors.design!.semantic.typography
  const endpoint = providerSettingsEndpointOrigin(provider)
  const secondary = [typography.body, { color: colors.textSecondary }]
  const edited = parameterKeys.some(key => drafts[selected]?.[key]?.trim())
  if (!models.length) return <Text style={[typography.body, { color: colors.textSecondary }]}>{t('providerSettings.addModelHint')}</Text>
  return <View ref={Platform.OS === 'web' ? editorHost : undefined} testID="provider-model-parameters" style={styles.root}>
    <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{t('usage.modelParameters')}</Text>
    <WorkspaceSurface role="support" testID="provider-parameter-identity" style={styles.identity}>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{provider.name}</Text>
      {endpoint ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{endpoint}</Text> : null}
      <Text accessibilityRole="header" testID="provider-parameter-model" style={[typography.title, { color: colors.text }]}>{getProviderDisplayModel(provider, selected)}</Text>
      <Text selectable style={secondary}>{selected}</Text>
      {profile && profile.upstreamModel !== selected ? <Text selectable style={secondary}>{t('modelConfiguration.upstream', { model: profile.upstreamModel })}</Text> : null}
      <IsleButton testID={chooseModelTestId} label={t(pickerOpen ? 'common.close' : 'modelConfiguration.changeModel')}
        disabled={disabled} onPress={() => pickerOpen ? closePicker() : setPickerOpen(true)} />
    </WorkspaceSurface>
    {pickerOpen ? <View ref={Platform.OS === 'web' ? pickerHost : undefined} testID="provider-parameter-picker" style={styles.picker}>
      <IsleSearchField testID="provider-parameter-search" value={search} onChangeText={value => (onSearchChange ?? setSearch)(value)}
        autoCapitalize="none" autoCorrect={false} placeholder={t('providerSettings.searchModels')}
        accessibilityLabel={t('providerSettings.searchModels')} clearAccessibilityLabel={t('common.clear')} onClear={() => (onSearchChange ?? setSearch)('')} />
      {choices.map(model => <WorkspaceChoice key={model} testID={`provider-parameter-choice-${model}`} role="radio"
        label={getProviderDisplayModel(provider, model)} accessibilityLabel={`${getProviderDisplayModel(provider, model)} · ${model}`}
        selected={model === selected} disabled={disabled} style={styles.choice}
        onPress={() => closePicker(model)} />)}
      {!choices.length ? <Text style={secondary}>{t('providerSettings.noMatchingModels')}</Text> : null}
      <ProviderModelPagination total={matches.length} page={currentPage} onChange={index => setPage({ query: search, index })} colors={colors} />
    </View> : null}
    <Text style={secondary}>{t('modelConfiguration.scopeSummary')}</Text>
    <IsleButton testID="provider-parameter-scope-toggle" label={t(scopeOpen ? 'modelConfiguration.hideScope' : 'modelConfiguration.showScope')}
      onPress={() => setScopeOpen(value => !value)} />
    {scopeOpen ? <View testID="provider-parameter-scope" style={{ gap: 8 }}>
      <Text style={secondary}>{t('usage.parameterScopeHint')}</Text>
      {profile ? <Text style={secondary}>{t('usage.modelBounds', {
        context: profile.modelConfig.contextWindow.toLocaleString(),
        output: profile.modelConfig.outputTokenLimit?.tokens.toLocaleString() ?? t('usage.executionNotReported'),
        source: t(`usage.modelSource.${profile.modelConfig.outputTokenLimit?.source ?? 'unknown'}`),
      })}</Text> : null}
    </View> : null}
    {deploymentDrafts && onDeploymentChange && profile ? <ProviderModelDeploymentEditor provider={provider} model={profile.upstreamModel}
      drafts={deploymentDrafts} onChange={onDeploymentChange} disabled={disabled} validationSummary={validationSummary}
      onClearFeedback={onClearDeploymentFeedback ? () => onClearDeploymentFeedback(profile.upstreamModel) : undefined} /> : null}
    {parameterKeys.map(key => {
      const entry = preview?.entries[key]
      const supported = !unsupported.includes(key)
      if (!supported && !showUnsupported) return null
      let invalid = false
      try { parseModelParameterDrafts({ [selected]: { [key]: drafts[selected]?.[key] } }) } catch { invalid = true }
      const effective = entry?.effectiveValue
      const constrained = effective !== undefined && drafts[selected]?.[key]?.trim() && Number(drafts[selected]?.[key]) !== effective
      return <View key={key} style={[styles.parameter, { borderColor: colors.ui.section.divider }]}>
        <IsleField label={t(`usage.parameter.${key}`)} note={supported
          ? t(key === 'maxTokens' ? 'usage.outputDefaultPolicyHint' : 'usage.parameterDefaultHint') : t('usage.parameterUnsupported')}
          inputProps={{
            testID: `provider-parameter-${key}`, value: drafts[selected]?.[key] ?? '',
            editable: supported && !disabled, keyboardType: key === 'topK' || key === 'maxTokens' ? 'number-pad' : 'decimal-pad',
            placeholder: t('modelConfiguration.inherit'),
            onChangeText: text => onChange(current => Object.fromEntries([...Object.entries(current), [selected, { ...current[selected], [key]: text }]])),
          }} />
        <View testID={`provider-parameter-preview-${key}`} style={styles.preview}>
          {invalid ? (validationSummary === t('usage.parameterInvalid') ? null : <Text accessibilityRole="alert" style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('usage.parameterInvalid')}</Text>)
            : <>
              <Text style={[typography.label, { color: colors.text }]}>{t('modelConfiguration.previewValue', {
                value: !preview ? t('modelConfiguration.awaitValid') : effective ?? t('modelConfiguration.omitted'),
              })}</Text>
              {entry && entry.decision === entry.finalDecision ? <Text style={secondary}>{t(`modelConfiguration.reason.${entry.reason}`)}</Text> : null}
              {constrained ? <Text style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('modelConfiguration.constrained')}</Text> : null}
            </>}
        </View>
      </View>
    })}
    <Text style={secondary}>{t('modelConfiguration.previewScope')}</Text>
    {unsupported.length ? <IsleButton label={t(showUnsupported ? 'usage.hideUnsupportedParameters' : 'usage.showUnsupportedParameters', { count: unsupported.length })}
      disabled={disabled} onPress={() => setShowUnsupported(value => !value)} /> : null}
    <IsleButton testID="provider-parameter-reset" label={t('usage.restoreModelDefaults')} disabled={disabled || !edited} onPress={() => {
      onChange(current => Object.fromEntries(Object.entries(current).filter(([model]) => model !== selected)))
    }} />
  </View>
}

const styles = StyleSheet.create({
  root: { minWidth: 0, gap: 16, paddingVertical: 12 },
  identity: { gap: 6 },
  picker: { minWidth: 0, gap: 4 },
  choice: { alignItems: 'flex-start' },
  parameter: { minWidth: 0, gap: 10, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 16 },
  preview: { minWidth: 0, gap: 4, paddingBottom: 4 },
})
