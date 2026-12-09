export type LocalKnowledgeModelCapability = 'embedding' | 'reranker' | 'colbert' | 'compressor'

export interface LocalKnowledgeModelView {
  model: {
    files: readonly unknown[]
    sizeBytes: number
  }
}

export interface LocalKnowledgeCapabilitySettings {
  embeddingMode?: 'provider' | 'local' | 'hybrid'
  ragCrossEncoderEnabled?: boolean
  ragColbertEnabled?: boolean
  ragLlmlinguaEnabled?: boolean
}

export function isDownloadableLocalModel(view: LocalKnowledgeModelView): boolean {
  return hasCompleteLocalModelManifest(view.model)
}

export function hasCompleteLocalModelManifest({ files, sizeBytes }: LocalKnowledgeModelView['model']): boolean {
  return sizeBytes > 0 && files.length > 0 && files.every(file =>
    typeof file === 'object' && file !== null && 'sha256' in file && isLocalModelSha256(file.sha256),
  )
}

export function isLocalModelSha256(value: unknown): boolean {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
}

export function splitLocalModelViews<T extends LocalKnowledgeModelView>(
  views: readonly T[],
): { downloadable: T[]; planned: T[] } {
  return {
    downloadable: views.filter(isDownloadableLocalModel),
    planned: views.filter((view) => !isDownloadableLocalModel(view)),
  }
}

export function localCapabilityEnabled(
  capability: LocalKnowledgeModelCapability,
  settings: LocalKnowledgeCapabilitySettings,
): boolean {
  switch (capability) {
    case 'reranker':
      return settings.ragCrossEncoderEnabled !== false
    case 'colbert':
      return settings.ragColbertEnabled !== false
    case 'compressor':
      return settings.ragLlmlinguaEnabled !== false
    case 'embedding':
      return (settings.embeddingMode ?? 'hybrid') !== 'provider'
  }
}
