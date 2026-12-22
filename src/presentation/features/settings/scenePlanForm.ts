import { snapshotPlainData, type ScenePlan } from '@/core'
import { normalizeScenePlan } from '@/modules/settings'
import type { ScenePlanCatalog } from './scenePlanWorkspacePort'

type ResourceField = 'skillIds' | 'enabledTools' | 'knowledgeSources'

export interface ScenePlanForm {
  plan: ScenePlan
  thresholdText: string
  variableDrafts: Record<string, string>
  modelMode: 'keep' | 'single' | 'routing'
  resourceModes: Record<ResourceField, 'keep' | 'selected' | 'none'>
  resourceDrafts: Partial<Record<ResourceField, string>>
}

export function sceneThresholdText(ratio: number): string {
  // At 10–200%, the eight-character field fits seven significant digits and a decimal point.
  return String(Number((ratio * 100).toPrecision(7)))
}

export function scenePlanToForm(plan: ScenePlan, globalThreshold: number): ScenePlanForm {
  plan = snapshotPlainData(plan)
  return {
    plan: { ...plan, configuration: { ...plan.configuration } },
    thresholdText: sceneThresholdText(plan.configuration.contextPolicy?.remoteCompactThreshold ?? globalThreshold),
    variableDrafts: Object.fromEntries(Object.entries(plan.configuration.skillVariables ?? {}).map(([name, value]) => [name, String(value)])),
    resourceDrafts: {},
    modelMode: !plan.configuration.model ? 'keep' : plan.configuration.model.routingPlan ? 'routing' : 'single',
    resourceModes: Object.fromEntries((['skillIds', 'enabledTools', 'knowledgeSources'] as const).map(field => [
      field, plan.configuration[field] === undefined ? 'keep' : plan.configuration[field]!.length ? 'selected' : 'none',
    ])) as ScenePlanForm['resourceModes'],
  }
}

// Keep unfinished separators in the text field while resolving the same IDs for skill variables and saving.
export function sceneResourceIds(form: ScenePlanForm, field: ResourceField) {
  if (form.resourceModes[field] !== 'selected') return []
  const text = form.resourceDrafts[field]
  return text === undefined ? form.plan.configuration[field] ?? []
    : [...new Set(text.split(/[,，\n]/).map(id => id.trim()).filter(Boolean))]
}

export function scenePlanFromForm(form: ScenePlanForm, catalog: ScenePlanCatalog | undefined): ScenePlan | undefined {
  const configuration = { ...form.plan.configuration }
  if (form.modelMode === 'keep') delete configuration.model
  else if (!configuration.model || form.modelMode === 'routing' && !configuration.model.routingPlan) return undefined
  else if (form.modelMode === 'single') configuration.model = { target: configuration.model.target }
  for (const field of ['skillIds', 'enabledTools', 'knowledgeSources'] as const) {
    if (form.resourceModes[field] === 'keep') delete configuration[field]
    else if (form.resourceModes[field] === 'none') configuration[field] = []
    else {
      const ids = sceneResourceIds(form, field)
      if (!ids.length) return undefined
      configuration[field] = ids
    }
  }
  if (configuration.contextPolicy) {
    const text = form.thresholdText.trim()
    if (!text || !/^\d+(?:\.\d+)?$/.test(text)) return undefined
    // An imported ratio can have more precision than the editor displays.
    if (text !== sceneThresholdText(configuration.contextPolicy.remoteCompactThreshold)) {
      configuration.contextPolicy = { ...configuration.contextPolicy, remoteCompactThreshold: Number(text) / 100 }
    }
  }
  if (configuration.skillIds?.length) {
    const definitions = new Map(configuration.skillIds.flatMap(id => catalog?.skillVariables[id] ?? []).map(variable => [variable.name, variable]))
    // Missing skills may still own saved values; only prune with a complete selection.
    const selectionKnown = catalog && configuration.skillIds.every(id => Object.hasOwn(catalog.skillVariables, id))
    const variables: Record<string, string | number | boolean> = {}
    for (const [name, text] of Object.entries(form.variableDrafts)) {
      if (!text.trim()) continue
      const definition = definitions.get(name)
      if (selectionKnown && !definition) continue
      const original = configuration.skillVariables?.[name]
      const type = definition?.type ?? (typeof original === 'number' ? 'number' : typeof original === 'boolean' ? 'boolean' : 'text')
      if (type === 'number') {
        if (!Number.isFinite(Number(text))) return undefined
        variables[name] = Number(text)
      } else if (type === 'boolean') {
        if (text !== 'true' && text !== 'false') return undefined
        variables[name] = text === 'true'
      } else variables[name] = text
    }
    if (Object.keys(variables).length) configuration.skillVariables = variables
    else delete configuration.skillVariables
  } else delete configuration.skillVariables
  return normalizeScenePlan({ ...form.plan, name: form.plan.name.trim(), description: form.plan.description?.trim(), configuration })
}
