#!/usr/bin/env node

const fs = require('node:fs')
const path = require('node:path')
const {
  collectThemeSystemReleaseGateReport,
} = require('./theme-release-gate-specs')

const root = path.resolve(__dirname, '..')
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8')

const checks = []

function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail })
}

function collectRepoSource(relativeDir) {
  const dir = path.join(root, relativeDir)
  if (!fs.existsSync(dir)) return ''
  let output = ''
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      output += collectRepoSource(path.join(relativeDir, entry.name))
      continue
    }
    if (!/\.(ts|tsx|js|jsx|json|css)$/.test(entry.name)) continue
    output += `\n/* ${path.relative(root, fullPath)} */\n${fs.readFileSync(fullPath, 'utf8')}\n`
  }
  return output
}

const releaseGate = collectThemeSystemReleaseGateReport({ repoRoot: root })
const colors = read('src/theme/colors.ts')
const themeTokens = read('src/theme/themeTokens.ts')
const themeHook = read('src/hooks/useAppTheme.ts')
const settingsStore = read('src/store/settingsStore.ts')
const preferencesRoute = read('app/settings/preferences.tsx')
const settingsActionContracts = read('src/modules/settings/contracts.ts')
const settingsAppearance = read('src/modules/settings/appearance.ts')
const applicationBuiltinCatalog = read('src/modules/integrations/conversationToolCatalog.ts')
const chatWorkspace = read('src/components/chat/ChatWorkspace.tsx')
const chatSetupWorkspace = read('src/components/chat/ChatSetupWorkspace.tsx')
const chatStatusBanners = read('src/components/chat/ChatStatusBanners.tsx')
const chatChromeSurfaces = read('src/components/chat/chatChromeSurfaces.ts')
const floatingChrome = read('src/components/chat/FloatingChrome.tsx')
const chatPersistentHeader = read('src/components/chat/ChatPersistentHeader.tsx')
const floatingComposer = read('src/components/chat/FloatingComposer.tsx')
const floatingComposerSurfaces = read('src/components/chat/FloatingComposerSurfaces.tsx')
const composer = read('src/components/chat/Composer.tsx')
const optionsPanel = read('src/components/chat/ChatOptionsPanel.tsx')
const conversationsScreen = read('src/components/main/ConversationsScreenContent.tsx')
const conversationRow = read('src/components/conversations/ConversationRow.tsx')
const mainPagerShell = read('src/components/main/MainPagerShell.tsx')
const themeMotion = read('src/theme/themeMotion.ts')
const motionFrame = read('src/components/ui/isle/ThemeMotion.tsx')
const settingsScreen = read('src/components/main/SettingsScreenContent.tsx')
const settingsNavigation = read('src/components/settings/SettingsNavigationContent.tsx')
const settingsAppearanceScreen = read('src/components/settings/SystemSettingsPanelContent.tsx')
const chatAiConfiguration = read('src/components/chat/ChatAiConfigurationSheet.tsx')
const chatEmptyState = read('src/components/chat/ChatEmptyState.tsx')
const chatActiveExperience = read('src/components/chat/theme-experiences/ChatActiveThemeExperience.tsx')
const chatSetupExperience = read('src/components/chat/theme-experiences/ChatSetupThemeExperience.tsx')
const chatEmptyExperience = read('src/components/chat/theme-experiences/ChatEmptyStateExperience.tsx')
const chatThemeSurfaces = read('src/components/chat/theme-surfaces/ChatThemeSurfaces.tsx')
const themeExpressionSurface = read('src/components/ui/isle/ThemeExpressionSurface.tsx')
const historyPresentation = read('src/components/main/history/HistoryPresentation.tsx')
const isleBackground = read('src/components/ui/isle/Background.tsx')
const messageBubble = read('src/components/chat/MessageBubble.tsx')
const messageTimeline = read('src/components/chat/MessageActivityTimeline.tsx')
const messageContent = read('src/components/chat/MessageContent.tsx')
const apiKeyPanel = read('src/components/settings/ApiKeyPanel.tsx')
const contextPanel = read('src/components/settings/ContextPanel.tsx')
const mcpSettings = read('src/components/settings/McpSettingsContent.tsx')
const mcpSettingsExperiences = read('src/components/settings/theme-experiences/McpSettingsExperiences.tsx')
const workspaceSurface = read('src/presentation/layout/WorkspaceSurface.tsx')
const preferenceSettings = read('src/components/settings/PreferenceSettingsContent.tsx')
const sourceRoute = read('src/presentation/features/conversations/SourceDetailScreen.tsx')
const chip = read('src/components/ui/isle/Chip.tsx')
const controls = read('src/components/ui/isle/Controls.tsx')
const panel = read('src/components/ui/isle/Panel.tsx')
const primitives = read('src/components/ui/isle/Primitives.tsx')
const dialog = read('src/components/ui/isle/Dialog.tsx')
const isleKit = read('src/components/ui/isle/IsleKit.tsx')
const appIcon = read('src/components/ui/AppIcon.tsx')
const providerSettings = read('src/components/providers/ProviderSettingsContent.tsx')
const emptyState = read('src/components/ui/isle/EmptyState.tsx')
const globalCss = read('src/global.css')
const repoSource = collectRepoSource('app') + collectRepoSource('src')

check(
  'theme release gate status is green',
  releaseGate.ok,
  releaseGate.issues.join('; ') || 'theme release gate should pass package/file checks',
)
check(
  'five canonical tokens reject retired families safely',
  /family,\s*minimal,\s*monet,\s*material,\s*liquidGlass/.test(colors)
    && !/THEME_ID_ALIASES|LegacyThemeId/.test(settingsAppearance + read('src/types/settingsContracts.ts'))
    && /normalizeThemeFamilyValue\(value\)/.test(settingsAppearance)
    && /normalizeThemeFamilyValue\(value\) \?\? DEFAULT_THEME_ID/.test(colors)
    && /DEFAULT_THEME_ID: CanonicalThemeId = 'minimal'/.test(colors),
  'Minimal, Monet, Material, Liquid Glass, and Animal Island UI must be the only runtime families; stale values fall back to Minimal',
)
check(
  'Monet control tokens keep tactile depth restrained',
  /shadowOpacity: 0\.045/.test(themeTokens)
    && /const softShadowOpacity = elevation\.shadowOpacity \* 0\.55/.test(colors)
    && /primaryShadowOpacity: elevation\.shadowOpacity/.test(colors)
    && /secondaryShadowOpacity: softShadowOpacity/.test(colors),
  'Monet controls should derive restrained depth from the canonical elevation tokens',
)
check(
  'theme families own materially different experience grammars',
  /layout: 'editorial'[\s\S]*?navigation: 'route'[\s\S]*?background: 'road'[\s\S]*?transition: 'travel'/.test(colors)
    && /layout: 'quiet'[\s\S]*?navigation: 'quiet'[\s\S]*?background: 'plain'[\s\S]*?transition: 'fade'/.test(colors)
    && /layout: 'structured'[\s\S]*?navigation: 'material'[\s\S]*?background: 'tonal'[\s\S]*?transition: 'shared-axis'/.test(colors)
    && /layout: 'layered'[\s\S]*?navigation: 'glass'[\s\S]*?background: 'glass'[\s\S]*?transition: 'fluid'/.test(colors),
  'theme families should change the product composition and motion grammar, not only primitive colors and radii',
)
check(
  'experience grammar reaches the live shell and theme previews',
  !/MainPagerExperience|ThemeNavigationDrawer|AppTopBar|shellNavigation/.test(mainPagerShell)
    && /colors\.ui\.experience\.background/.test(mainPagerShell)
    && /monet-breathe/.test(themeMotion)
    && /material-shared-axis/.test(themeMotion)
    && /glass-refraction/.test(themeMotion)
    && /experienceBackground = colors\.ui\.experience\.background/.test(isleBackground)
    && /function ThemeFamilyPreview/.test(settingsAppearanceScreen)
    && /getColors\(mode, themeId/.test(settingsAppearanceScreen)
    && /ChatActiveThemeExperience/.test(chatActiveExperience)
    && /ChatSetupThemeExperience/.test(chatSetupExperience)
    && /ChatEmptyStateExperience/.test(chatEmptyState + chatEmptyExperience)
    && /ChatAiConfigurationSheet/.test(floatingChrome)
    && /chat-ai-configuration-panel/.test(chatAiConfiguration)
    && /chat-ai-provider-connection-section/.test(optionsPanel)
    && /chat-ai-model-selection-section/.test(optionsPanel)
     && /chat-ai-reasoning-section/.test(optionsPanel)
     && /chat-composer-surface-minimal/.test(chatThemeSurfaces)
     && /chat-composer-surface-monet/.test(chatThemeSurfaces)
     && /chat-composer-surface-material/.test(chatThemeSurfaces)
     && /chat-composer-surface-liquid-glass/.test(chatThemeSurfaces)
     && /themeId: CanonicalThemeId/.test(chatThemeSurfaces),
  'navigation, static page composition, background composition, theme selection, and the chat entry should project family identity without automatic entrance motion',
)
check(
  'weak control states use semantic tokens instead of global opacity',
  /disabledForeground: string/.test(colors)
    && /placeholderForeground: string/.test(colors)
    && /disabledOpacity: number/.test(colors)
    && /disabledForeground: component\.button\.disabledForeground/.test(colors)
    && /placeholderForeground: component\.field\.placeholder/.test(colors)
    && /disabledOpacity: 1/.test(colors),
  'disabled and placeholder states should stay readable through canonical component tokens, especially in Material light mode',
)
check(
  'retired family ids fail closed during settings hydration',
  !/THEME_ID_ALIASES/.test(read('src/types/settingsContracts.ts')) && /normalizeThemeId\(rawSettings\.themeId\)/.test(settingsStore) && /themeIdMigrated/.test(settingsStore),
  'persisted retired family ids must be rewritten to Minimal instead of reviving aliases',
)
check(
  'useAppTheme keeps family booleans for high-flow consumers',
  /isMonet: canonicalThemeId === 'monet'/.test(themeHook) && /isMaterial: canonicalThemeId === 'material'/.test(themeHook) && /isLiquidGlass: canonicalThemeId === 'liquid-glass'/.test(themeHook) && /isMinimal: canonicalThemeId === 'minimal'/.test(themeHook),
  'canonical families stay explicit without a second presentation-id projection',
)
check(
  'preferences route still mounts the preference settings surface',
  /PreferenceSettingsContent/.test(preferencesRoute) && /settings\.preferences/.test(preferencesRoute),
  'the named preferences route should still resolve to the settings preference content shell',
)
check(
  'theme app actions recognize the five canonical families',
  /SETTINGS_THEME_FAMILIES = CANONICAL_THEME_IDS/.test(settingsActionContracts),
  'structured Settings actions should stay aligned with the canonical theme families',
)
check(
  'builtin tools expose canonical families only',
  /enum: \['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'\]/.test(applicationBuiltinCatalog) && !/lime-road|material-3|material3|Legacy .*migrated/.test(applicationBuiltinCatalog),
  'builtins should reject retired values at the schema boundary',
)
check(
  'chat workspace uses one theme-owned persistent header',
  /ChatPersistentHeader/.test(floatingChrome)
    && /ChatPersistentHeader/.test(chatSetupWorkspace)
    && /ChatChromeThemeSurface/.test(chatPersistentHeader)
    && /themeId=\{themeId\}/.test(chatPersistentHeader)
    && /chat-chrome-surface-minimal/.test(chatThemeSurfaces)
    && /chat-chrome-surface-monet/.test(chatThemeSurfaces)
    && /chat-chrome-surface-material/.test(chatThemeSurfaces)
    && /chat-chrome-surface-liquid-glass/.test(chatThemeSurfaces)
    && /ThemeExpressionSurface/.test(chatThemeSurfaces)
    && /const RENDERERS: Record<CanonicalThemeId, Renderer>/.test(themeExpressionSurface)
    && /props\.colors\.ui\.semantic\.chrome\.border/.test(themeExpressionSurface),
  'active and setup Chat should share persistent controls while each theme retains its own surface composition',
)
check(
  'chat quick panels and health banner use Liquid Glass chrome containers',
  /panelChromeSurface = canonicalThemeId === 'minimal'[\s\S]*?: isLiquidGlass[\s\S]*?semantic\.surface\.floating\.background/.test(floatingComposer)
    && /backgroundColor: resolveChatChromeSurface\(colors, isLiquidGlass\)/.test(chatStatusBanners)
    && /const chipSurface[\s\S]*?isLiquidGlass[\s\S]*?'transparent'/.test(floatingComposer)
    && /resolveChatChromeSurface[\s\S]*?isLiquidGlass \? design\?\.semantic\?\.surface\?\.chrome\?\.background/.test(chatChromeSurfaces),
  'quick panels and health banners should avoid heavy card styling in Liquid Glass mode',
)
 check(
   'conversation search shell and persistent controls use theme-owned chrome',
   /HistoryHeaderFrame/.test(conversationsScreen)
     && /themeId=\{canonicalThemeId\}/.test(conversationsScreen)
     && /ComposerToolButton/.test(floatingComposer)
     && /ChatChromeThemeSurface/.test(chatPersistentHeader),
  'high-frequency history and conversation controls should use theme-owned compositions',
)
check(
  'conversation rows stay list-like instead of standalone cards',
   !conversationRow.includes('<IslePanel')
     && /HistoryRowFrame/.test(conversationRow)
     && /history-row-experience-minimal/.test(historyPresentation)
     && /history-row-experience-monet/.test(historyPresentation)
     && /history-row-experience-material/.test(historyPresentation)
     && /history-row-experience-liquid-glass/.test(historyPresentation)
     && /borderBottomWidth: StyleSheet\.hairlineWidth/.test(historyPresentation),
  'conversation history rows should use theme-owned continuous/list or route/document frames',
)
check(
  'supporting Isle controls are glass-aware',
  /actionBar\.itemBackground/.test(chip) && /actionBar\.itemBorder/.test(chip) && /semantic\.surface\.overlay/.test(dialog),
  'chips and dialogs should share the same glass control language',
)
check(
  'Monet icon roles preserve neutral utility affordances',
  /delete: 'danger'/.test(appIcon)
    && !/close: 'danger'/.test(appIcon)
    && !/power: 'danger'/.test(appIcon)
    && !/stop: 'danger'/.test(appIcon)
    && !/star: 'warning'/.test(appIcon)
    && !/sun: 'warning'/.test(appIcon)
    && !/zap: 'warning'/.test(appIcon),
  'only truly destructive icons should be force-colored; neutral utility icons should keep their caller-provided contrast color',
)
check(
  'Monet icon role coloring respects explicit contrast colors',
  /function isExplicitIconColor/.test(appIcon)
    && /requestedColor === colors\.text/.test(appIcon)
    && /requestedColor === colors\.textSecondary/.test(appIcon)
    && /requestedColor === colors\.textTertiary/.test(appIcon)
    && /requestedColor === colors\.ui\.tone\.success\.foreground/.test(appIcon)
    && /if \(isExplicitIconColor\(requestedColor, colors\)\) return requestedColor/.test(appIcon)
    && /name="search-check" color=\{colors\.textTertiary\}/.test(apiKeyPanel)
    && /icon=\{foreground => <AppIcon name="reasoning" color=\{foreground\}/.test(contextPanel)
    && /icon=\{foreground => <AppIcon name="shield" color=\{foreground\}/.test(preferenceSettings)
    && /icon=\{foreground => <AppIcon name="shield" color=\{foreground\}/.test(mcpSettings)
    && /icon=\{foreground => <AppIcon name=\{enabled \? 'toggle-on' : 'toggle-off'\} color=\{foreground\}/.test(read('src/components/settings/SkillSettingsContent.tsx')),
  'inactive or explicitly semantic icons should not be recolored by Monet role defaults',
)
check(
  'default model selection stays visible and AppIcon forwards stop fill',
  /fill,\s*\n\s*style,/.test(appIcon)
    && /fill=\{fill \?\? 'none'\}/.test(appIcon)
    && /const selected = isDefault && provider\.enabled && settings\.lastPreferredModel\?\.providerId === provider\.id && settings\.lastPreferredModel\.model === model/.test(apiKeyPanel)
    && /accessibilityState=\{\{ selected, disabled: isBusy \}\}/.test(apiKeyPanel)
    && /name=\{selected \? 'check' : 'back-next'\}/.test(apiKeyPanel)
    && /name="stop"[\s\S]*fill=\{colors\.ui\.tone\.danger\.foreground\}/.test(floatingComposerSurfaces),
  'the live model list must expose its selected default; stop controls must retain caller fill at the glyph boundary',
)
check(
  'uncustomized demo controls are fork exports, not local replicas',
  ['Table', 'Time', 'Title', 'Collapse', 'Checkbox'].every((name) => isleKit.includes(name + ' as Isle' + name))
    && /from 'animal-island-ui-rn'/.test(isleKit),
  'the RN fork owns demo/control implementations; the app keeps its integration adapters',
)
check(
  'web fallback contains canonical family selectors only',
  ['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'].every((family) => globalCss.includes(`data-theme-id='${family}'`))
    && !/data-theme-id='(?:lime-road|cartoon|island|markdown|glass|material-3|material3|liquid)'/.test(globalCss),
  'web fallback should cover all canonical runtime families without retired aliases',
)
check(
  'repo source does not fake native Liquid Glass APIs',
  !/glassEffect|GlassEffectContainer|glassEffectID|buttonStyle\(\.glass|buttonStyle\(\.glassProminent/.test(repoSource),
  'RN fallback should not pretend to be the native iOS 26 API surface',
)
check(
  'repo boundary still resolves to RN fallback rather than native iOS target',
  releaseGate.nativeIosBoundary.mode === 'rn-fallback' && releaseGate.nativeIosBoundary.nativeTargetAvailable === false,
  'without repo-owned Xcode targets this implementation must stay on the RN fallback path',
)
check(
  'chat options panel stays aligned with Liquid Glass and Monet chrome tokens',
  /panelSurface = sheetMode \? sheetMaterial\.surface : isLiquidGlass \? colors\.ui\.semantic\.chrome\.background/.test(optionsPanel) && /panelChrome = sheetMode \? sheetMaterial\.chrome : isLiquidGlass \? colors\.ui\.semantic\.chrome\.toolbar : isMonet \? colors\.ui\.semantic\.surface\.muted/.test(optionsPanel) && /actionSurface = isLiquidGlass \? colors\.ui\.actionBar\.itemBackground/.test(optionsPanel) && /panelBorder = sheetMode \? sheetMaterial\.border : isMonet \? colors\.material\.stroke/.test(optionsPanel),
  'popover/sheet chrome should keep sharing the same control language',
)
check(
  'chat composer uses canonical semantic surfaces instead of legacy cards',
  /raisedSurface = colors\.ui\.liquidGlass\s*\n\s*\? colors\.design\?\.semantic\.surface\.floating\.background \?\? colors\.ui\.semantic\.chrome\.background\s*\n\s*: colors\.ui\.semantic\.surface\.base/.test(composer)
    && /chipSurface = colors\.ui\.liquidGlass \? colors\.ui\.actionBar\.itemBackground : colors\.ui\.semantic\.surface\.base/.test(composer)
    && /backgroundColor: attachmentsOpen \? colors\.ui\.actionBar\.itemActiveBackground : 'transparent'/.test(composer)
    && /backgroundColor: recording \? colors\.ui\.tone\.danger\.background : 'transparent'/.test(composer),
  'composer shell and chips should keep semantic surfaces while idle utilities stay transparent and active states remain explicit; the glass shell resolves through the translucent floating material so the inner panel never reads as a white rectangle',
)
check(
  'composer and shared controls keep weak states light but readable',
  /interactiveMaterial\?\.background \?\? colors\.ui\.input\.background/.test(floatingComposerSurfaces)
    && /activeMaterial\?\.background \?\? colors\.ui\.input\.backgroundFocused/.test(floatingComposerSurfaces)
    && /interactiveMaterial\?\.border \?\? colors\.ui\.input\.border/.test(floatingComposerSurfaces)
    && /placeholderTextColor=\{colors\.ui\.input\.placeholderForeground\}/.test(floatingComposerSurfaces)
    && /colors\.ui\.control\.disabledBackground/.test(floatingComposerSurfaces)
    && /color=\{canSend \? colors\.ui\.control\.primaryForeground : colors\.ui\.control\.disabledForeground\}/.test(floatingComposerSurfaces)
    && /disabled \? colors\.ui\.control\.disabledForeground : colors\.textSecondary/.test(floatingComposerSurfaces)
    && !/opacity: disabled \? 0\.42 : 1/.test(floatingComposerSurfaces)
    && /backgroundColor: disabled \? 'transparent'/.test(composer)
    && /activeSurface="quiet"/.test(floatingComposer)
    && /placeholderTextColor=\{input\.placeholderForeground\}/.test(isleKit)
    && /color: disabled \? input\.disabledForeground : palette\.colors\.text/.test(isleKit)
    && /opacity: disabled \? disabledStyle\.opacity : 1/.test(isleKit),
  'high-frequency composer and input controls should use semantic weak-state colors instead of blanket dimming',
)
check(
  'app-owned choice controls use semantic disabled colors; other choices are fork-owned',
  /const switchTextColor = disabled \? disabledStyle\.foreground/.test(isleKit)
    && /backgroundColor: disabled \? disabledStyle\.backgroundColor : active \? switchTokens\.trackOn : switchTokens\.trackOff/.test(isleKit)
    && /Collapse as IsleCollapse/.test(isleKit)
    && /const optionDisabled = !!option\.disabled/.test(isleKit)
    && /backgroundColor: optionDisabled \? disabledStyle\.backgroundColor : optionActive \? activeOptionBackground : 'transparent'/.test(isleKit)
    && /Checkbox as IsleCheckbox/.test(isleKit)
    && !/opacity: disabled \? 0\.55 : 1/.test(isleKit)
    && !/opacity: option\.disabled \? 0\.45 : 1/.test(isleKit)
    && !/opacity: disabled \|\| option\.disabled \? 0\.55 : 1/.test(isleKit),
  'switches, collapses, selects, and checkboxes should express disabled state through semantic chrome and text colors',
)
check(
  'message action lock uses disabled chrome without dimming the icon row',
  /backgroundColor: locked\n\s*\? colors\.ui\.control\.disabledBackground\n\s*: colors\.ui\.control\.primaryBackground/.test(messageBubble)
    && /borderColor: locked\n\s*\? colors\.ui\.control\.disabledBorder\n\s*: colors\.ui\.control\.primaryBorder/.test(messageBubble)
    && !/opacity: locked/.test(messageBubble),
  'locked confirmation actions should stay visible through semantic disabled chrome without opacity dimming',
)
check(
  'ambient loading indicators stop looping outside full motion',
  (messageBubble.match(/loop: motion === 'full'/g) ?? []).length >= 4
    && messageTimeline.includes("const shimmer = active && motion === 'full' && grammar !== 'precision'")
    && messageTimeline.includes('loop: shimmer')
    && messageTimeline.includes("'.'.repeat(motion === 'full' ? dotCount : 3)")
    && /if \(!dotsEnabled \|\| motion !== 'full'\)[\s\S]*?return[\s\S]*?setInterval/.test(messageTimeline)
    && (!/scrollToEnd\(/.test(messageBubble + messageTimeline)
      || (messageBubble + messageTimeline).includes("scrollToEnd({ animated: running && motion === 'full' })"))
    && !messageBubble.includes('function ProcessSpinner')
    && !sourceRoute.includes('MotiView')
    && !sourceRoute.includes('useMotionPreference'),
  'status shimmer, typing, cursor, source skeleton, and source loading loops must render stable reduced-motion states',
)
check(
  'shared Isle primitives keep Monet surfaces soft by default',
  /case 'raised':[\s\S]*?return colors\.ui\.semantic\.surface\.base/.test(panel)
    && /ornamented = colors\.ui\.monet && colors\.ui\.ornamented/.test(chip)
    && /const backgroundColor = colors\.ui\.monet[\s\S]*?colors\.ui\.semantic\.surface\.base/.test(controls)
    && /const playful = colors\.ui\.monet && colors\.ui\.ornamented[\s\S]*?const toggleSurface = disabled[\s\S]*?: active[\s\S]*?: colors\.ui\.liquidGlass \|\| playful[\s\S]*?'transparent'/.test(primitives)
    && /const itemBackground = danger[\s\S]*?colors\.ui\.monet[\s\S]*?colors\.ui\.semantic\.surface\.base/.test(primitives),
  'shared panels, chips, metrics, and list items should use canonical semantic surfaces in Monet mode',
)
check(
  'page-owned navigation preserves family composition without a global shell',
  /const backgroundMode: IsleBackgroundMode = colors\.ui\.experience\.background === 'plain'/.test(mainPagerShell)
    && /const pageBackgroundMode: IsleBackgroundMode = colors\.ui\.family === 'animal-island-ui' \? 'none' : backgroundMode/.test(mainPagerShell)
    && /colors\.ui\.experience\.background === 'tonal'/.test(mainPagerShell)
    && /colors\.ui\.experience\.background === 'document'/.test(mainPagerShell)
    && /colors\.ui\.experience\.background === 'glass'/.test(mainPagerShell)
     && /backgroundIntensity=\{0\.96\}/.test(mainPagerShell)
     && /colors\.ui\.experience\.background === 'plain' \? colors\.background\.canvas : 'transparent'/.test(mainPagerShell)
     && /testID=\{`theme-background-\$\{experienceBackground\}-\$\{environment\.kind\}`\}/.test(isleBackground)
     && /resolvedMode === 'none' \|\| environment\.layerCount <= 0 \|\| intensity <= 0\) return null/.test(isleBackground)
     && /if \(environment\.family === 'animal-island-ui'\) return null/.test(isleBackground)
     && /const animated = appActive/.test(isleBackground)
     && /environment\.kind === 'fluid'/.test(isleBackground)
     && /motionPreference === 'full'[\s\S]*?environment\.motion !== 'static'[\s\S]*?state === 'idle' \|\| state === 'active'/.test(isleBackground)
     && /AppState\.addEventListener\('change'/.test(isleBackground)
     && /testID=\{`chat-setup-experience-\$\{themeId\}`\}/.test(chatSetupExperience)
     && /\{chrome\}[\s\S]*?\{status\}[\s\S]*?\{content\}[\s\S]*?\{controls\}[\s\S]*?\{composer\}/.test(chatSetupExperience)
    && /HistoryHeaderFrame/.test(conversationsScreen)
    && /return <SettingsNavigationContent/.test(settingsScreen)
    && /colors\.design!\.semantic\.typography/.test(settingsNavigation)
    && /<SettingsNavigationRow/.test(settingsNavigation)
    && /<WorkspaceChoice/.test(settingsNavigation)
    && /<SettingsConnectionCard/.test(settingsNavigation)
    && !/MainPagerExperience|ThemeNavigationDrawer|AppTopBar|shellNavigation/.test(mainPagerShell)
    && !/stopOpacity/.test(mainPagerShell),
  'page headers and family-owned backgrounds should replace the retired drawer and masthead shell',
)
check(
  'message content rich cards stay secondary to plain content',
  /richCardSurface: glass \? colors\.ui\.actionBar\.itemBackground : 'transparent'/.test(messageContent)
    && /blockSurface: minimal \? 'transparent' : glass \? colors\.ui\.actionBar\.itemBackground : material \? colors\.ui\.semantic\.surface\.muted : colors\.ui\.semantic\.surface\.muted/.test(messageContent)
    && /blockRaisedSurface: minimal \|\| monet \? 'transparent' : glass \? colors\.ui\.semantic\.chrome\.background : colors\.ui\.semantic\.surface\.base/.test(messageContent)
    && /fontSize: 10\.5/.test(messageContent),
  'rich blocks should read lighter than primary message text',
)
check(
  'message content secondary blocks use muted surfaces instead of default cards',
  /tableRowBackground = isUser \? 'transparent' : assistantSurfaces\.blockSurface/.test(messageContent) && /DataSummaryPanel/.test(messageContent) && /DiagramPreviewPanel/.test(messageContent),
  'tables, summaries, and diagrams should stay visually secondary',
)
check(
   'conversation search shell stays muted in non-glass modes',
   /HistoryHeaderFrame/.test(conversationsScreen)
     && /history-header-experience-minimal/.test(historyPresentation)
     && /history-header-experience-monet/.test(historyPresentation)
     && /history-header-experience-material/.test(historyPresentation)
     && /history-header-experience-liquid-glass/.test(historyPresentation),
  'search chrome should be owned by the selected history experience rather than a single shared shell',
)
check(
  'api key settings surfaces stay on muted secondary layers',
  /backgroundColor: hideHeader \? 'transparent' : colors\.ui\.liquidGlass \? colors\.ui\.semantic\.chrome\.background : colors\.ui\.semantic\.surface\.muted/.test(apiKeyPanel)
    && /function quietControlSurface[\s\S]*?colors\.ui\.semantic\.surface\.muted/.test(apiKeyPanel)
    && /backgroundColor: colors\.ui\.liquidGlass \? colors\.ui\.actionBar\.itemBackground : colors\.ui\.semantic\.surface\.muted/.test(apiKeyPanel)
    && /colors\.ui\.liquidGlass[\s\S]*?colors\.ui\.actionBar\.itemBorder/.test(apiKeyPanel),
  'provider configuration should avoid reverting to default card surfaces for secondary settings chrome',
)
check(
  'context assets and local capability cards stay visually secondary',
  /function assetCardSurface[\s\S]*?backgroundColor: colors\.ui\.liquidGlass \? colors\.ui\.semantic\.chrome\.background : colors\.ui\.semantic\.surface\.base/.test(contextPanel) && /assetCardSurface\(colors, active \? colors\.ui\.control\.primaryBorder : colors\.ui\.tone\.warning\.border\)/.test(contextPanel) && /function secondaryActionSurface[\s\S]*?backgroundColor: colors\.ui\.liquidGlass \? colors\.ui\.actionBar\.itemBackground : colors\.ui\.semantic\.surface\.muted/.test(contextPanel),
  'knowledge, memory, and local capability cards should keep muted surfaces with semantic borders',
)
check(
  'settings foldouts stay on the canvas and theme controls use semantic surfaces',
  /const foldoutCardStyle =[^]*?backgroundColor: 'transparent',\s*borderWidth: 0/.test(settingsAppearanceScreen)
    && /radioExpression\.surface === 'atmosphere'\s*\? colors\.ui\.semantic\.surface\.base/.test(settingsAppearanceScreen)
    && /radioExpression\.surface === 'tonal'\s*\? colors\.ui\.semantic\.surface\.muted/.test(settingsAppearanceScreen)
    && /radioExpression\.surface === 'lens'\s*\? colors\.ui\.actionBar\.itemBorder/.test(settingsAppearanceScreen),
  'foldouts should retain canvas continuity while their actual fields and theme choices own semantic surfaces',
)
check(
  'provider settings chrome stays on semantic surfaces instead of heavy cards',
  /function resolveProviderChrome/.test(providerSettings)
    && /const chromeSurface = colors\.ui\.monet \? colors\.ui\.semantic\.surface\.base : colors\.ui\.liquidGlass \? colors\.ui\.semantic\.chrome\.background : colors\.ui\.semantic\.surface\.base/.test(providerSettings)
    && /const mutedSurface = colors\.ui\.monet \? colors\.ui\.semantic\.surface\.muted : colors\.ui\.liquidGlass \? colors\.ui\.actionBar\.itemBackground : colors\.ui\.semantic\.surface\.muted/.test(providerSettings)
    && /const raisedSurface = colors\.ui\.monet \? colors\.ui\.semantic\.surface\.base : colors\.ui\.liquidGlass \? colors\.ui\.semantic\.surface\.overlay : colors\.ui\.semantic\.surface\.base/.test(providerSettings)
    && /backgroundColor: chromeSurface/.test(providerSettings)
    && /shadowOpacity: 0/.test(providerSettings),
  'provider management should keep chrome/material hierarchy without falling back to decorative cards',
)
check(
  'provider activation progress keeps lightweight semantic chrome',
  /function ActivationProgressCard/.test(providerSettings)
    && /backgroundColor: chromeSurface/.test(providerSettings)
    && /borderColor: chromeBorder/.test(providerSettings)
    && /shadowOpacity: 0/.test(providerSettings),
  'activation progress chrome should stay readable and light across theme families',
)
check(
  'source reader skeleton and empty states stay on secondary surfaces',
  /const skeletonSurface = colors\.ui\.liquidGlass \? colors\.ui\.actionBar\.itemBackground : colors\.ui\.semantic\.surface\.muted/.test(sourceRoute)
    && /resolveThemeComponentExpression\(canonicalThemeId, 'emptyState'\)/.test(emptyState)
    && /shadowOpacity: glass \? 0\.16 : monet \? 0\.08 : 0/.test(emptyState),
  'loading and empty surfaces should remain quieter than live content while retaining bounded Monet and Glass depth identity',
)
check(
  'mcp settings separates quiet, route, and document server geometries while keeping restrained detail depth',
  /<WorkspaceSurface role="reading" testID=\{`mcp-server-detail-/.test(mcpSettings)
    && /minimal \? 'transparent' : colors\.ui\.semantic\.surface\.base/.test(workspaceSurface)
    && /pageSurfaceGeometry\(colors\.design!, role, radius\)/.test(workspaceSurface)
    && /const mutedSurface = colors\.ui\.liquidGlass \? colors\.ui\.actionBar\.itemBackground : colors\.ui\.semantic\.surface\.muted/.test(mcpSettings)
    && /mcp-server-catalog-minimal/.test(mcpSettingsExperiences)
    && /mcp-server-catalog-\$\{family\}/.test(mcpSettingsExperiences)
    && /family="monet"/.test(mcpSettingsExperiences)
    && /family="material"/.test(mcpSettingsExperiences)
    && /family="liquid-glass"/.test(mcpSettingsExperiences)
    && !/aspectRatio: 1/.test(mcpSettings)
    && /shadow="none"/.test(workspaceSurface)
    && !/shadowOpacity:\s*(?:0?\.\d*[1-9]|[1-9])|elevation:\s*[1-9]/.test(mcpSettings),
  'MCP should use canonical family geometry while management details keep light semantic grouping',
)

const failures = checks.filter((item) => !item.ok)
for (const item of checks) {
  console.log(`${item.ok ? 'PASS' : 'FAIL'} ${item.name}`)
  if (!item.ok) console.log(`  ${item.detail}`)
}

if (failures.length) {
  console.error(`theme QA self-test failed: ${failures.length} issue(s)`)
  process.exit(1)
}

console.log(`theme QA self-test passed: ${checks.length} checks`)
