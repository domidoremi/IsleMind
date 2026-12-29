import { createLazyComponent } from '@/utils/lazyLoad'

export default createLazyComponent(async () => {
  const [{ default: DocumentEditorScreen }, { documentLibrary, downloadDocumentMarkdown, shareDocumentMarkdown }, { documentRevision }] = await Promise.all([
    import('@/presentation/features/documents/DocumentEditorScreen'),
    import('@/bootstrap/documentLibrary'),
    import('@/bootstrap/documentRevision'),
  ])
  return { default: () => <DocumentEditorScreen repository={documentLibrary} revision={documentRevision} downloadMarkdown={downloadDocumentMarkdown} shareMarkdown={shareDocumentMarkdown} /> }
})
