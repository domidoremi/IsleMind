import { decideToolPermission, resolveManifestExecutionPolicy, type ConversationToolCatalogManifest } from '@/modules/integrations'
import { resolveWorkflowRunLimitsFromSettings, type WorkflowRunLimits, type WorkflowRunLimitSettings } from '@/modules/tasks'
import { listAndroidDeviceToolManifests } from '@/services/androidDeviceTools'

function accessFor(tool: ConversationToolCatalogManifest, limits: WorkflowRunLimits) {
  const { decision, code } = decideToolPermission(tool, {}, limits)
  if (code === 'tool_unavailable') return 'unavailable'
  if (decision === 'deny') return tool.permission === 'read-only' ? 'readDisabled' : 'writeDisabled'
  if (tool.metadata?.opensSystemPicker) return 'picker'
  if (tool.metadata?.requiresExternalConfirmation) return 'handoff'
  if (decision === 'confirm' || resolveManifestExecutionPolicy(tool).requiresConfirmation) return 'confirm'
  return 'readOnly'
}

/** Preview the same workflow policy without probing an app, opening a picker or granting access. */
export function listDeviceToolCapabilities(settings: WorkflowRunLimitSettings) {
  const limits = resolveWorkflowRunLimitsFromSettings(settings)
  return listAndroidDeviceToolManifests().map(tool => ({ name: tool.name, access: accessFor(tool, limits) }))
}
