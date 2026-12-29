import { useCallback, useEffect, useRef, useState } from 'react'
import * as SystemUI from 'expo-system-ui'
import { Platform } from 'react-native'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { initializePortableDataApplication } from '@/bootstrap/portableDataApplication'
import { recoverInterruptedPortableImport } from '@/bootstrap/portableImportRecovery'
import { initializeConversationReplyStart } from '@/bootstrap/conversationReplyStart'
import { initializeConversationSkills } from '@/bootstrap/conversationSkills'
import { initializeConversationStorePersistence } from '@/bootstrap/conversationStorePersistence'
import { initializeConversationComposerDraftPersistence } from '@/bootstrap/conversationComposerDrafts'
import { initializeSettingsStorePersistence } from '@/bootstrap/settingsStorePersistence'
import { ApplicationDataRecordPersistenceError } from '@/bootstrap/applicationDataRecordRuntime'
import { SettingsPersistenceValidationError } from '@/modules/settings'
import type { ApkUpdateResult } from '@/platform/native/androidApkUpdates'
import { ProviderMetadataPersistenceValidationError } from '@/modules/providers'
import { cancelAllConversationAssistantDetachedWork } from '@/bootstrap/conversationAssistantDetachedWorkRegistry'
import { initI18n } from '@/i18n'
import { LanguagePreferenceReadError } from '@/i18n/languagePreference'
import { extractUserFacingErrorDetail } from '@/core'
import { st } from '@/i18n/service'
import { isWebSqliteAccessHandleConflict } from '@/platform/storage/expoSqliteDatabase'
import { claimWebStorageOwnership } from '@/platform/storage/webStorageOwnership'
import { useAppTheme } from './useAppTheme'
import { useScheduledApkUpdateCheck } from '@/hooks/useScheduledApkUpdateCheck'

type BootstrapStatus = 'loading' | 'ready' | 'blocked'

interface BootstrapFailure {
  reference: 'BOOT-PORTABLE-RECOVERY' | 'BOOT-STARTUP'
  message: string
}

export function useBootstrap() {
  const loadChats = useChatStore((state) => state.load)
  const loadSettings = useSettingsStore((state) => state.load)
  const { colors } = useAppTheme()
  const retryRequestedRef = useRef(false)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState(() => ({
    status: 'loading' as BootstrapStatus,
    ready: false,
    updateChecksReady: false,
    errorCount: 0,
    bootStartedAt: Date.now(),
    availableApkUpdate: null as ApkUpdateResult | null,
    failure: null as BootstrapFailure | null,
  }))

  const retry = useCallback(() => {
    if (retryRequestedRef.current) return
    retryRequestedRef.current = true
    useChatStore.getState().setError(null)
    setState((current) => ({
      ...current,
      status: 'loading',
      ready: false,
      updateChecksReady: false,
      bootStartedAt: Date.now(),
      availableApkUpdate: null,
      failure: null,
    }))
    setAttempt((current) => current + 1)
  }, [])

  useEffect(() => {
    let mounted = true
    const recoveryController = new AbortController()
    retryRequestedRef.current = false

    function blockBootstrap(reference: BootstrapFailure['reference'], message: string) {
      if (!mounted || recoveryController.signal.aborted) return
      useChatStore.getState().setError(message)
      retryRequestedRef.current = false
      setState((current) => ({
        ...current,
        status: 'blocked',
        ready: false,
        errorCount: current.errorCount + 1,
        failure: { reference, message },
      }))
    }

    async function safeBootstrap(label: string, task: () => Promise<void>): Promise<void> {
      try {
        await task()
      } catch (error) {
        if (mounted && !recoveryController.signal.aborted) {
          const message = extractUserFacingErrorDetail(error) || st('error.unknownError')
          useChatStore.getState().setError(st('bootstrap.failed', { label, message }))
        }
        throw error
      }
    }

    async function recoverStartupRuntimeState(): Promise<void> {
      try {
        const [
          { recoverChatRuns },
          { createConversationRuntime },
          { recoverConversationWorkspaceWritebackReceipts },
          { recoverInterruptedTasks },
          { recoverWorkflowCheckpoints },
        ] = await Promise.all([
          import('@/presentation/features/conversations/plainChatCommand'),
          import('@/bootstrap/conversationRuntime'),
          import('@/bootstrap/conversationWorkspaceWritebackRecoveryRuntime'),
          import('@/bootstrap/taskRuntime'),
          import('@/bootstrap/workflowCheckpointRecovery'),
        ])
        if (!mounted || recoveryController.signal.aborted) return

        let deferredErrors = 0
        const recoveredRuns = await recoverChatRuns(createConversationRuntime())
        if (!mounted || recoveryController.signal.aborted) return
        const workflowCheckpointRecovery = await recoverWorkflowCheckpoints(
          recoveredRuns.map((run) => run.id),
          { signal: recoveryController.signal },
        )
        if (!mounted || recoveryController.signal.aborted) return
        if (workflowCheckpointRecovery.completion === 'cancelled') throw new Error('Startup checkpoint recovery was cancelled.')
        if (workflowCheckpointRecovery.failedCount > 0) deferredErrors += 1
        const workspaceReceiptRecovery = await recoverConversationWorkspaceWritebackReceipts(
          { signal: recoveryController.signal },
        )
        if (!mounted || recoveryController.signal.aborted) return
        if (workspaceReceiptRecovery.status === 'cancelled') throw new Error('Startup workspace recovery was cancelled.')
        if (
          workspaceReceiptRecovery.ambiguousReceiptCount > 0
          || workspaceReceiptRecovery.failedReceiptCount > 0
        ) {
          deferredErrors += 1
        }
        const taskRecovery = await recoverInterruptedTasks()
        if (!taskRecovery.ok) throw new Error(taskRecovery.error.message)
        if (deferredErrors > 0 && mounted && !recoveryController.signal.aborted) {
          setState((current) => ({ ...current, errorCount: current.errorCount + deferredErrors }))
        }
      } catch (error) {
        if (!mounted || recoveryController.signal.aborted) return
        throw error
      }
    }

    async function load() {
      let blockingFailureReference: BootstrapFailure['reference'] = 'BOOT-STARTUP'
      try {
        if (Platform.OS === 'web') {
          // Claim shared storage before recovery can migrate the journal or open OPFS.
          const ownership = await claimWebStorageOwnership({ waitForRelease: attempt > 0 })
          if (!mounted || recoveryController.signal.aborted) return
          if (ownership !== 'owned') {
            blockBootstrap('BOOT-STARTUP', st(ownership === 'busy' ? 'bootstrap.webStorageBusy' : 'bootstrap.webStorageUnavailable'))
            return
          }
        }

        blockingFailureReference = 'BOOT-PORTABLE-RECOVERY'
        const portableImportRecovery = await recoverInterruptedPortableImport()
        if (portableImportRecovery.status === 'recovery_required' || portableImportRecovery.settingsRefreshPending) {
          throw new Error('Portable import recovery requires attention.')
        }
        if (!mounted || recoveryController.signal.aborted) return

        blockingFailureReference = 'BOOT-STARTUP'
        initializePortableDataApplication()
        initializeConversationStorePersistence()
        initializeConversationComposerDraftPersistence(useChatStore)
        initializeSettingsStorePersistence()
        initializeConversationSkills()
        initializeConversationReplyStart()
        const results = await Promise.allSettled([
          safeBootstrap(st('bootstrap.chatData'), loadChats),
          safeBootstrap(st('bootstrap.settings'), loadSettings),
        ])
        if (!mounted || recoveryController.signal.aborted) return

        const initialErrors = results.filter((result) => result.status === 'rejected').length
        initI18n(useSettingsStore.getState().settings.language)

        // A failed read is not an empty Chat history. A later runtime recovery
        // can succeed after a transient storage conflict, but it does not hydrate
        // this projection. Keep the existing startup Retry surface authoritative.
        if (results[0].status === 'rejected') throw results[0].reason
        // Missing records may use defaults; unreadable configured records may not.
        if (results[1].status === 'rejected' && isRequiredSettingsHydrationFailure(results[1].reason)) {
          throw results[1].reason
        }

        // Recovery-only runtime instances cannot distinguish a new live run
        // owned by another instance from an interrupted row. Keep Chat (and its
        // stale-message recovery hook) closed until durable startup recovery has
        // finished; otherwise it can terminalize new work or cancel its projection.
        await recoverStartupRuntimeState()
        if (!mounted || recoveryController.signal.aborted) return
        setState((current) => ({
          ...current,
          status: 'ready',
          ready: true,
          errorCount: current.errorCount + initialErrors,
          failure: null,
        }))
        void safeBootstrap(st('bootstrap.stagedApkCleanup'), async () => {
          const { clearStagedApkDownloads } = await import('@/services/apkInstallCache')
          await clearStagedApkDownloads({ preserveActive: true })
          if (mounted && !recoveryController.signal.aborted && results[1].status === 'fulfilled') {
            setState((current) => ({ ...current, updateChecksReady: true }))
          }
        }).catch(() => {
          if (!mounted) return
          setState((current) => ({ ...current, errorCount: current.errorCount + 1 }))
        })
      } catch (error) {
        if (!mounted || recoveryController.signal.aborted) return
        const message = blockingFailureReference === 'BOOT-PORTABLE-RECOVERY'
          ? st('bootstrap.portableRecoveryRequired')
          : isWebSqliteAccessHandleConflict(error)
            ? st('bootstrap.webStorageBusy')
            : st('bootstrap.failed', {
              label: st(isRequiredSettingsHydrationFailure(error) ? 'bootstrap.settings' : 'bootstrap.chatData'),
              message: formatBootstrapFailureMessage(error),
            })
        blockBootstrap(blockingFailureReference, message)
      }
    }
    void load()
    return () => {
      mounted = false
      recoveryController.abort()
      cancelAllConversationAssistantDetachedWork()
    }
  }, [attempt, loadChats, loadSettings])

  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(colors.surface)
  }, [colors.surface])

  const availableApkUpdate = useScheduledApkUpdateCheck(state.ready && state.updateChecksReady)
  return { ...state, availableApkUpdate, retry }
}

function isRequiredSettingsHydrationFailure(error: unknown): boolean {
  return error instanceof SettingsPersistenceValidationError
    || error instanceof ProviderMetadataPersistenceValidationError
    || error instanceof LanguagePreferenceReadError
    || error instanceof ApplicationDataRecordPersistenceError
      && (error.storageKey === 'SETTINGS' || error.storageKey === 'PROVIDERS')
}

function formatBootstrapFailureMessage(error: unknown): string {
  const message = extractUserFacingErrorDetail(error) || st('error.unknownError')
  return message
    .replace(/\b(tp-[A-Za-z0-9_-]{24,})\b/g, 'tp-***')
    .replace(/\b(sk-[A-Za-z0-9_-]{20,})\b/g, 'sk-***')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, 'gh***')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}\b/gi, '$1***')
    .replace(/([?&](?:api[_-]?key|key|token|access_token)=)[^&\s]+/gi, '$1***')
    .slice(0, 320)
}
