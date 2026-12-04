import * as FileSystem from 'expo-file-system/legacy'
import { Platform } from 'react-native'
import {
  createLocalModelArtifactInstaller,
  type LocalModelArtifactDescriptor,
  type LocalModelArtifactInstallOptions,
  type LocalModelArtifactInstallResult,
} from '@/modules/knowledge'
import { createExpoLocalModelArtifactInstallerPort } from '@/platform/localModels'

export const LOCAL_MODEL_ROOT_DIRECTORY = `${FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? ''}islemind-models/`

const localModelArtifactPort = createExpoLocalModelArtifactInstallerPort()
export const localModelArtifactInstaller = createLocalModelArtifactInstaller(
  localModelArtifactPort,
)

export function installLocalModelArtifacts(
  model: LocalModelArtifactDescriptor,
  options: Omit<LocalModelArtifactInstallOptions, 'rootDirectory'> = {},
): Promise<LocalModelArtifactInstallResult> {
  return localModelArtifactInstaller.install(model, {
    ...options,
    rootDirectory: LOCAL_MODEL_ROOT_DIRECTORY,
  })
}

export function deleteInstalledLocalModelArtifacts(modelId: string, signal?: AbortSignal): Promise<void> {
  return localModelArtifactInstaller.deleteInstalledModel(modelId, LOCAL_MODEL_ROOT_DIRECTORY, signal)
}

export async function clearDownloadedLocalModelArtifacts(): Promise<void> {
  if (Platform.OS === 'web') return
  if (!LOCAL_MODEL_ROOT_DIRECTORY.startsWith('file://')) {
    throw new Error('Local model download storage is unavailable.')
  }
  // This root belongs to the downloader, including staging and backups for retired models.
  await localModelArtifactPort.delete(LOCAL_MODEL_ROOT_DIRECTORY)
}
