import { useWorkspaceViewport } from './WorkspaceViewport'
import { resolveWorkspaceLayout } from './workspaceLayout'

export function useWorkspaceLayout() {
  return resolveWorkspaceLayout(useWorkspaceViewport())
}
