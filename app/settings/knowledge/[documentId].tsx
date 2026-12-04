import { useLocalSearchParams } from 'expo-router'
import { createLazyComponent } from '@/utils/lazyLoad'
import { PageFeedbackBoundary } from '@/components/ui/PageFeedback'
import type { KnowledgeLocalSourceReader } from '@/modules/knowledge'

const KnowledgeDocumentScreen = createLazyComponent(() => import('@/presentation/features/knowledge/KnowledgeDocumentScreen'))
const readLocalSource: KnowledgeLocalSourceReader['readLocalSource'] = async (reference, options) => {
  const { knowledgeRepository } = await import('@/bootstrap/knowledgeRepository')
  return knowledgeRepository.readLocalSource(reference, options)
}

export default function KnowledgeDocumentRoute() {
  const params = useLocalSearchParams<{ documentId?: string | string[] }>()
  const documentId = Array.isArray(params.documentId) ? params.documentId[0] : params.documentId
  return <PageFeedbackBoundary scopeKey={documentId}>
    <KnowledgeDocumentScreen documentId={documentId ?? ''} readLocalSource={readLocalSource} />
  </PageFeedbackBoundary>
}
