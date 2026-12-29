import * as Crypto from 'expo-crypto'
import { Platform } from 'react-native'
import { createSqliteDocumentRepository } from '@/modules/documents'
import { downloadBrowserTextFile } from '@/platform/native/browserFileDownload'
import { createExpoSqliteDatabaseProvider } from '@/platform/storage'

export { shareDocumentMarkdown } from '@/platform/native/documentMarkdownShare'
export { pickDocumentTextFile } from './documentTextImport'

export const documentLibrary = createSqliteDocumentRepository({
  databaseProvider: createExpoSqliteDatabaseProvider(),
  createId: () => Crypto.randomUUID(),
  now: Date.now,
  pageExitStorage: Platform.OS === 'web' ? () => window.sessionStorage : undefined,
})

export function downloadDocumentMarkdown(body: string, filename: string) {
  downloadBrowserTextFile(body, filename, 'text/markdown;charset=utf-8')
}
