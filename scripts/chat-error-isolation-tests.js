const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8')
}

function run() {
  const chatStoreSource = read('src/store/chatStore.ts')
  assert.ok(chatStoreSource.includes('error: string | null'), 'Chat state exposes one recoverable error value')
  assert.ok(chatStoreSource.includes('setError: (error: string | null, owner?: ChatErrorOwner) => void'), 'one Chat error setter supports optional conversation ownership')
  assert.match(chatStoreSource, /setError:\s*\(error, owner\)\s*=>\s*\{\s*set\(\{ error, errorOwner: error \? owner : undefined \}\)/, 'ordinary or cleared errors drop previous ownership')
  assert.equal(/modeErrors|setErrorForMode|getErrorForMode|type ModeErrors/.test(chatStoreSource), false, 'mode-scoped error storage stays deleted')
  const clearAllSource = chatStoreSource.match(/\n  clearAll:\s*async\s*\(mode\)\s*=>\s*\{[\s\S]*?\n  \},/)?.[0] ?? ''
  assert.match(clearAllSource, /error:\s*null,\s*errorOwner:\s*undefined/, 'clearAll resets the Chat error and owner')
  assert.ok(
    /importData:\s*\(conversations:\s*Conversation\[\]\)\s*=>\s*\{[\s\S]*?error:\s*null,\s*errorOwner:\s*undefined/.test(chatStoreSource),
    'importData resets the Chat error and owner',
  )
  assert.ok(chatStoreSource.includes("get().setError(st('chat.providerMissingDescription'"), 'missing-provider failures use the visible Chat error channel')
  assert.ok(chatStoreSource.includes("get().setError(st('chat.modelSwitchBlockedMessage'"), 'blocked-model failures use the visible Chat error channel')

  const legacyChatRunnerPath = path.join(root, 'src/services/chatRunner.ts')
  const assistantProjectionSource = read('src/modules/conversations/application/conversationAssistantMessageProjection.ts')
  const assistantProjectionBootstrapSource = read('src/bootstrap/conversationAssistantMessageProjection.ts')
  const webContextRuntimePath = path.join(root, 'src/modules/assistant-runtime/application/assistantConversationWebContextRuntime.ts')
  const webContextBootstrapPath = path.join(root, 'src/bootstrap/conversationWebContextRuntime.ts')
  const contextAcquisitionSource = read('src/modules/assistant-runtime/application/assistantConversationContextAcquisitionRuntime.ts')
  const conversationControlSource = read('src/presentation/features/conversations/conversationControlController.ts')
  const conversationControlCommandSource = read('src/presentation/features/conversations/conversationControlCommand.ts')
  const conversationMessageSource = read('src/presentation/features/conversations/conversationMessageController.ts')
  const conversationReplyDispatchSource = read('src/presentation/features/conversations/conversationReplyDispatchController.ts')
  const plainProjectionSource = read('src/presentation/features/conversations/plainChatProjection.ts')
  const plainControllerSource = read('src/presentation/features/conversations/plainChatController.ts')

  assert.equal(/\bproductMode\b/.test(conversationMessageSource), false, 'new user turns no longer carry retired product-mode state')
  assert.ok(conversationMessageSource.includes('dependencies.store.setError(null)'), 'message entry clears the single Chat error before dispatch')
  assert.equal(fs.existsSync(legacyChatRunnerPath), false, 'the replaced legacy message and reply-start facade stays deleted')

  assert.equal(fs.existsSync(webContextRuntimePath), false, 'the fixed pre-search application runtime stays deleted')
  assert.equal(fs.existsSync(webContextBootstrapPath), false, 'the fixed pre-search bootstrap binding stays deleted')
  assert.equal(/resolveWebContext|productMode/.test(contextAcquisitionSource), false, 'context acquisition cannot restore hidden web I/O or historical mode authority')

  assert.match(conversationControlSource, /(?:return|await) restart\(conversationId, assistantMessageId, 'retry'\)/, 'retry uses the shared restart path')
  assert.match(conversationControlSource, /await restart\(conversationId, latest\.id, 'regenerate'\)/, 'regenerate uses the shared restart path')
  assert.match(conversationControlSource, /await dependencies\.startAssistantReplyAfterHistoryProjection\(conversationId, messageId\)/, 'restart passes conversation and answer version identity without product mode')
  assert.match(conversationControlSource, /\.catch\(error => \{\s*if \(pendingRestarts\.get\(conversationId\)\?\.operation === operation && isConversationStoreRevisionCurrent\(revision\)\s*&& dependencies\.isConversationCurrent\(conversationId\) && !stopped\(\)\) \{\s*dependencies\.reportReplyStartFailure\(kind, error\)\s*\}\s*throw error/, 'only the current, non-stopped restart reports its failure and every caller gets the original rejection')
  assert.ok(conversationControlCommandSource.includes("setError(describeUserFacingError(error, st, { headlineKey: fallbackKey }))"), 'retry and regenerate failures write the single Chat error in the selected language')
  assert.equal(conversationControlSource.includes('previousUser.productMode ??'), false, 'historical user mode cannot select retry or regenerate execution')
  assert.ok(conversationReplyDispatchSource.includes('reportError(message: string): void'), 'ordinary and structured startup share one mode-free error contract')

  assert.ok(assistantProjectionSource.includes('error: string'), 'terminal projection emits one Chat error value')
  assert.equal(/modeError|reportModeError|ProductInteractionMode/.test(assistantProjectionSource), false, 'terminal reply projection has no mode-scoped error contract')
  assert.ok(
    /reportError\(error\)\s*\{[\s\S]*?setError\(error\)/.test(assistantProjectionBootstrapSource),
    'bootstrap applies the terminal projection to the single Chat error channel',
  )
  assert.ok(plainProjectionSource.includes('useChatStore.getState().setError(message)'), 'plain-Chat failure projection writes the single Chat error')
  assert.equal(plainControllerSource.includes('resolvePlainChatProjectionErrorMode'), false, 'the redundant fixed-mode resolver stays deleted')

  const chatStatusLayerSource = read('src/components/chat/ChatActiveStatusLayer.tsx')
  const programErrorBannerSource = read('src/components/chat/ProgramErrorBanner.tsx')
  assert.ok(chatStatusLayerSource.includes('state.error'), 'active status presentation reads the single Chat error')
  assert.match(chatStatusLayerSource, /function isConversationErrorProjected\([\s\S]*?message\.status !== 'error' && message\.status !== 'cancelled'[\s\S]*?value\?\.trim\(\) === normalizedError/, 'session failures and cancellations already projected into the message list do not render a duplicate warning')
  assert.match(chatStatusLayerSource, /useState\(\(\) => incomingProgramError \? \{ message: incomingProgramError, owner: errorOwner \} : null\)/, 'the initial program warning retains its owner')
  assert.match(chatStatusLayerSource, /if \(incomingProgramError\) setNotice\([\s\S]*?\{ message: incomingProgramError, owner: errorOwner \}\)/, 'new program errors stay latched with their owner until explicit dismissal')
  assert.ok(chatStatusLayerSource.includes('belongsHere(state.errorOwner)') && chatStatusLayerSource.includes('belongsHere(noticeOwner)'), 'both store and latched errors respect conversation ownership')
  assert.ok(chatStatusLayerSource.includes('onDismiss={dismissProgramError}') && chatStatusLayerSource.includes('setNotice(null)'), 'the program warning exposes an explicit manual close path')
  assert.match(chatStatusLayerSource, /if \(state\.error === message && state\.errorOwner === owner\) state\.setError\(null\)/, 'dismissal only clears the matching error and owner')
  assert.ok(chatStatusLayerSource.includes('topOffset={providerHealthTopOffset}'), 'the program warning uses the measured floating-notice offset without double-counting safe-area insets')
  assert.ok(chatStatusLayerSource.includes('chat.programErrorTitle'), 'the program warning has application-owned localized copy')
  assert.ok(programErrorBannerSource.includes('chat.programErrorDismissAccessibilityLabel'), 'the program warning dismiss action has application-owned accessibility copy')
  assert.equal(fs.existsSync(path.join(root, 'src/components/chat/ModeErrorBanner.tsx')), false, 'the mode-named error banner stays deleted')

  for (const locale of ['en.json', 'ja.json', 'zh-CN.json']) {
    const source = read(`src/i18n/resources/${locale}`)
    assert.ok(source.includes('programErrorTitle'), `${locale} exposes the program error title`)
    assert.ok(source.includes('programErrorDismissAccessibilityLabel'), `${locale} exposes the program error dismiss label`)
    assert.equal(/conversationErrorTitle|conversationErrorDismissAccessibilityLabel/.test(source), false, `${locale} removes the retired conversation warning copy`)
    assert.equal(/modeErrorTitle|modeErrorDismissAccessibilityLabel/.test(source), false, `${locale} does not restore mode-scoped error copy`)
  }

  console.log('Chat and program error contract tests passed')
}

if (require.main === module) run()

module.exports = { run }
