<p align="center">
  <img src="assets/icon.png" width="120" height="120" alt="IsleMind icon">
</p>

<h1 align="center">IsleMind</h1>

<p align="center">
  A local-first, execution-controlled on-device Agent platform for Android
</p>

<p align="center">
  English · <a href="README.zh.md">简体中文</a> · <a href="README.ja.md">日本語</a>
</p>

## What IsleMind is

IsleMind is a React Native + Expo on-device Agent platform combining model providers, conversations, knowledge, memory, and governed tool execution. Conversations, settings, and provider credentials are stored locally. Configured services and automatic public model-catalog refreshes use the network within the boundaries described below.

### The Agent loop

**LLM decision → Harness scheduling and constraints → on-device execution → receipt → LLM decision.**

The LLM proposes actions; the Harness freezes context/tool scope, checks arguments, permission and budgets, and owns durable execution, confirmation, cancellation and recovery. Tasks and platform adapters execute authorized local capabilities and return attributable results. There is no unrestricted shell, permission bypass or automatic replay of uncertain effects. On-device control does not mean all LLM inference is offline: configured providers and network tools still use the network. See [architecture and execution boundaries](docs/architecture/architecture.md#16-agent-harness).

## Capabilities at a glance

- **Model provider management** – API keys, base URLs, protocols, and capability switches; discovery, bulk import, availability checks, usage queries, and runtime diagnostics.
- **Protocol compatibility** – OpenAI, Anthropic, Gemini, xAI, DeepSeek, Qwen, GLM, and OpenAI/Anthropic-compatible relays.
- **Conversation workbench** – Multi-session chat, streaming replies, reasoning state, source citations, attachments, drafts, message actions, and generation lifecycle.
- **Knowledge and context** – Import documents, manage personal memory and conversation context, run retrieval-augmented generation with local embedding models.
- **Agents and tasks** – Step state, cancel/resume, tool authorization, execution evidence; structured artifacts include quality gates, copyable handoffs, and continuation prompts.
- **Tools and integrations** – MCP, Skills, built-in workspace tools, web retrieval, speech, and Android device capabilities. Tools follow their configuration and authorization rules.
- **Themes and languages** – Minimal, Monet, Material 3, Liquid Glass, and Animal Island UI themes with light, dark, system, and custom-accent modes. The UI ships in English, Simplified Chinese, and Japanese.
- **Android experience** – Safe-area and keyboard handling, background notifications, in-app update checks, runtime diagnostics, and recovery entry points.

## Data and network boundaries

Conversations, settings, knowledge indexes, personal context, and provider configuration are stored locally by default. Android stores provider credentials through Expo SecureStore. The Web version uses AsyncStorage in browser local storage, with no additional encryption from the storage adapter. Portable JSON exports exclude stored provider API keys.

Network access is limited to:

- AI inference, model discovery, embeddings, transcription, and speech
- local-model resource downloads
- GitHub version checks
- automatic refreshes of the public models.dev model catalog
- user-enabled networking, MCP servers, and third-party integrations

The models.dev catalog refreshes automatically while the app is in the foreground and online. Cached data stays fresh for 24 hours; after a failure, the earliest retry is one hour later. Requests time out after 20 seconds and send no API keys or chat content. The catalog is reference data and does not automatically enable models or probe providers.

## Releases

| Item | Value |
|---|---|
| Current source version | `1.1.202` |
| Source Android versionCode | `327` |
| APK candidate version | `1.1.2` |
| APK candidate Android versionCode | `127` |
| APK candidate channel | Preview |

The source version may lead the APK candidate. The website and update catalog currently record the 1.1.2 preview candidate; the catalog has no published assets or publication date. Available downloads depend on the actual attachments on the [1.1.2 Release page](https://github.com/domidoremi/IsleMind/releases/tag/v1.1.2).

### What’s new in the source

- On Android, leaving a task form or feedback page asks before discarding unsaved drafts.
- In scene settings and feedback, an earlier leave confirmation no longer discards text entered later.
- Provider, model and related options are temporarily disabled while saving an agent configuration.
- If startup checks fail after you confirm a tool action, the confirmation stays available so you can retry.
- Only final task results containing text show Save as document.
- If a task cannot be loaded, follow-up drafts stay available. You can send them once loading works again.
- After you request a stop, follow-up instructions, resume and approval actions stay unavailable. Restarting the app finishes pending cancellations.
- Fixed some task activities still appearing as running after you requested a stop.
- If a reply stops after a tool runs, chat history keeps the answer you received so far.
- Chat history and search results hide internal instructions the assistant uses to assign tasks. Examples you type stay visible.
- Saving a task result as a document keeps only the visible text and references.
- Stopping a reply now leaves completed answers and newer requests intact.
- When you start a new chat from a message, the app cancels the action if the messages to copy change while you confirm.
- If a tool call is interrupted, chat history no longer shows the text introducing the tool call as an answer.
- When you stop a reply in plain chat, late text and errors no longer appear.
- If a reply in plain chat ends unexpectedly, the text you saw stays visible and the background task is marked as failed.
- After you retry, late updates from the old stream can no longer change the new reply, even after it finishes.
- If the connection drops mid-reply, both the chat and the background task now show the failure.
- A generic send error no longer replaces a reply or a specific error received as the request starts.
- If a reply pauses after the request is sent, the chat now shows it as paused.
- When you retry, the new reply no longer shows tool prompts or activity from the previous one.
- Replies that finish immediately no longer leave the chat stuck in the generating state.
- When you retry, late text from the previous reply no longer overwrites the new one.
- If a reply pauses after summarizing the chat and before sending the request, it now shows as paused instead of failed.
- Stopping a reply while it waits for tools or extra sources no longer marks it as successful.
- After you change your selection, a delayed copy action no longer copies the previous messages.
- Stopped replies no longer start memory extraction when they finish late. An earlier reply can no longer interrupt a retry.
- Deleting a chat or clearing chat history now stops its background tasks together.
- New chats now send their first message with the selected skill and model settings.
- If sending the first message fails, those settings stay in place. Switching chats keeps a newer draft safe from an older send.
- Choosing a command or reference keeps draft formatting and undo history.
- Closing the command panel hides its entry and keeps references added separately.
- If you can't edit the chat or switch models, applying a skill leaves your chat settings and draft intact.
- If a skill specifies only a provider or a model, it uses the other setting from the current chat. If the pair doesn't work together, you'll see a prompt to check the model.
- Turning off skills hides skill commands and references in the chat box. Any skill waiting to be applied is canceled.
- Leaving a chat or restoring a backup cancels any pending skill prompt. The skill won't change the chat after you leave.
- Tapping again while the default skill is saving no longer creates a duplicate. If saving fails, you can try again.
- If skills, documents or memories fail to load, reopen the chat to try again. The other lists stay available.
- If the reply you want to regenerate is removed or replaced, the prompt closes to prevent an unintended request.
- If you change your draft or attachments while waiting to edit an earlier question, IsleMind cancels the edit and keeps your new draft and chat history.
- If the skill list fails to refresh after you save a workflow, the message confirms that your workflow was saved. Reopen the chat to refresh the list again.
- Changing or clearing your message selection closes any open export or delete prompt.
- If a selected message is removed or replaced before you confirm, IsleMind cancels the deletion and keeps the remaining messages.
- Restoring a backup clears your message selection and closes the export prompt so it can't copy old messages.
- Restore also closes prompts to delete messages, save skills, regenerate replies, start branches, or approve actions. It stops loading any pending workspace preview.
- If you picked a reply before restoring a backup, the result no longer closes your current preview or shows an outdated error.
- After you restore a backup, old prompts can no longer delete a message, save a skill, or approve an action.
- Old prompts to regenerate a reply or start a branch also expire. This includes retrying an earlier reply in a new branch.
- Restoring a backup cancels earlier requests to resume a reply. You can try again without waiting for the old request to finish loading.
- Errors from earlier stop or resume requests no longer cover up the current error.
- You can stop a new reply while the previous one is still stopping. Other paused replies stay untouched.
- If you stop, retry, or regenerate a reply and then restore a backup, the earlier action no longer changes the restored reply.
- After you switch chats, errors from generating, stopping, or recovering a reply in the previous chat no longer pop up.
- You can cancel a new task while the previous cancellation is still in progress.
- After restoring a backup, you can send a new message right away, even if an earlier queued message is still loading an attachment. Errors from that earlier request no longer pop up.
- Deleting a chat now clears its queued draft.
- If you tap the model menu and then switch chats or open more tools, the menu no longer pops up afterward.
- Switching chats or applying a scene keeps earlier edits from overwriting the new system prompt. If a chat locks temporarily, pending edits wait until it unlocks to save.
- If your previous message fails to send, the cursor and selection stay in place in your new draft. You can still undo and redo edits.
- If you switch screens as you scroll to the bottom of a chat, new replies stay in view when you return. If you’re reading older messages, the app keeps your place.
- Sending a message as soon as you return to a chat no longer takes you back to the message you were reading.
- When you return to a chat, the app retries restoring your reading position if messages take a moment to appear.
- If you create or refresh a skill while the chat is loading, you can still select documents and memories without reopening the chat.
- If your selected provider or model is disabled or removed while you send the first message in a new chat, the app keeps your draft and asks you to choose again.
- After you change the device clock, the chat still follows new replies and the navigation bar highlights the reply you’re reading.
- Changing your phone’s clock no longer disrupts the progress bar while an app update downloads.
- Double-tapping a button in a page message runs the action once. When the message changes, the old button stops working.
- If you cancel a manual update or Android opens the installer, the app won’t download the same APK again when automatic downloads can resume.
- Tapping an old banner no longer cancels the next task or hides a new banner.
- Leaving update settings cancels a pending manual check. You can check again as soon as you return.
- Leaving the page closes pending prompts for automatic downloads and installation. If the downloaded update changes, the app closes the old installation prompt.
- Updating or truncating a message that no longer exists no longer writes to storage. Editing an unsent branch message follows the draft-saving rules.
- Knowledge search falls back to local vectors when provider embeddings are unavailable, even if diagnostic logging fails.
- When you reopen Workspace review, the previous list and confirmation prompt stay hidden while it loads or if loading fails.
- Leaving a chat closes its review. Switching or closing a chat in the background no longer interrupts the review on screen.
- Workspace review now shows an empty list if the conversation has no workspace or its linked workspace was deleted.
- Opening Workspace review takes fewer reads. On SQLite, the app loads only the workspace for this conversation.
- If the app cannot read all usage records or manual prices, it stops backups that include Usage. Deselect Usage to back up other data.
- Restoring a backup no longer overwrites unreadable usage records or manual prices on your device.
- If the app cannot read all local conversations, it stops backups that include conversations or Tavern workspaces and explains why. You can still back up other categories, such as documents, separately.
- The app no longer marks the first usage import from older conversations as complete after a partial read. Reopen usage statistics to retry once the conversations are readable again.
- If a restore would exceed the limit for Tavern workspaces or conversation links, the app tells you which limit applies and shows the maximum. Replacing an entry does not count it twice.
- When restoring only Tavern workspaces, the app stops if it cannot read all local conversations. This preserves existing conversation links.
- At the limit for Tavern workspaces or conversation links, the app blocks new entries of that kind. You can still open existing workspaces and change or remove links.
- When a long name for a Tavern workspace copy is already in use, the copy keeps its numeric suffix. Automatic naming also reads the workspace list fewer times.
- Batch exports of Tavern workspaces run faster by processing each snapshot only once for both privacy filtering and omission counts.
- Selective restore keeps empty local Tavern workspaces even when no conversation uses them. You can also restore conversation links to those workspaces.
- Tavern workspace exports keep the conversation filters and privacy settings selected at the start. Copies also keep the initial choice about including pending writebacks.
- If a single Tavern workspace cannot be read, exporting or copying it reports an error instead of producing an empty snapshot or copy.
- Portable backups use the categories and options for hidden memories and pending writebacks selected when the export starts. Later changes do not affect that backup.
- If a connection marked to be skipped is deleted during selective restore confirmation, the app asks you to review the restore again to avoid recreating the connection.
- Portable backups exclude temporary documents and memories created by the context self-test. Confirmed memories are still included.
- Cancelling an export while the backup is being prepared stops further processing and skips writing the file.
- The context self-test warns when recent embedding jobs have failed, even if no jobs are running.
- Temporary documents created by the self-test no longer appear in ordinary knowledge searches.
- The context self-test no longer pushes recent retrieval evaluations out of view in Settings.
- The web search self-test checks only the selected service and distinguishes missing settings from a search with no results.
- The context self-test saves and searches memories in a temporary conversation. Existing memories no longer affect the test or have their last hit times updated.
- The self-test uses the source message to remove temporary memories even when a model rephrases the text. Confirmed memories are preserved.
- The context self-test searches only its temporary document, so it no longer changes the last hit time of other documents.
- Graph, summary and ColBERT searches now apply your document selection before ranking results. Matches in other documents can no longer crowd out selected passages.
- The context self-test now leaves other documents with the same title untouched, even if indexing fails or the test is cancelled.
- If the self-test cannot read the document or memory list during cleanup, it still removes temporary items from the list it can read.
- Knowledge base searches no longer return unrelated passages or summaries solely because an entity ranks highly, a relation appears often, or a summary covers more of the document.
- New citations for summaries that span multiple passages open the full document. Single-passage summaries still link directly to the original passage.
- Long Markdown headings and identifiers no longer prevent knowledge base imports or restores from older backups. The original text stays intact.
- The knowledge graph no longer treats parts of a filtered identifier as entities or links the terms on either side of it.
- Long indexing errors no longer block the knowledge base from loading documents or creating backups. Affected documents now show that indexing failed instead of staying in extraction.
- If you delete, replace or recover a document during import, an earlier indexing task can no longer report a false success or overwrite the latest status.
- Leaving the page or hitting an unexpected error during batch provider activation now saves completed provider updates immediately and marks the job as failed instead of leaving it stuck running.
- Raising the observability export attribute limit above the default (up to 64) no longer causes diagnostic previews or export batches to report a false attribute-budget error.
- When a task pauses due to memory pressure or moving to the background while a tool is running, the completed tool result is now saved with its pause reason intact so you can resume the task afterward.
- If a pending tool confirmation fails its preflight check before resuming, the task stays awaiting confirmation and still responds to its original cancel action.
- If a work-artifact task is cancelled or fails to save its result, the tool now reports the cancellation or failure instead of showing it as completed.
- When a cancellation request was saved before the final cancelled state could be written, reviewing, confirming, or expiring the task now finishes cancelling it instead of asking for confirmation again.
- Recovery no longer marks a running task as interrupted, and you can now cancel the task from another part of the app.
- If you cancel a task before its tool starts, the tool result now shows that the task was cancelled instead of reporting a failure.
- If you leave the startup screen or retry startup, the previous attempt no longer starts further recovery steps.
- If another update is busy when you confirm installation in the automatic update prompt, the app now asks you to try again later.
- While a queued task is being cancelled, a later request can no longer start it. Repeated cancellation requests no longer conflict.
- After a manual update check finishes or you extend the check interval, pending automatic checks follow the new schedule.
- Recovery no longer pauses an assistant run while it starts. If a stop, pause, or redirect request conflicts with startup, you can retry it later.
- Cancelling a knowledge search now prevents search and embedding work that is still waiting to load from starting.
- Cancelling one advanced knowledge search no longer makes other concurrent searches fail or causes completed index initialization to repeat.
- Failed advanced retrieval in the context self-test stops the remaining parallel index tasks.
- Cancelling one hybrid knowledge search no longer makes other concurrent searches fail or causes completed index initialization to repeat.
- Failed hybrid knowledge searches and MCP discovery stop their remaining parallel requests.
- Leaving the saved Agent management page releases its busy state, and older operations no longer overwrite the page after returning.
- Leaving the scene page releases pending previews and conversation captures; returning allows a new attempt while preserving unsaved drafts and writes already in progress.
- Mem0 imports now distinguish completed saves, cancellation during writing, and storage failures correctly.
- Leaving the desktop connection screen or changing its connection no longer lets older operations overwrite the page or interfere with new operations.
- Failed Downloads exports on Android 9 and earlier clean up incomplete files and preserve existing backups with the same name.
- Backups that select documents but omit the document snapshot are rejected before preview or restore.
- MCP calls preserve valid sessions after argument errors and renegotiate invalid sessions on the next call; concurrent calls and cancelled initialization keep their negotiation state separate.
- Concurrent Tavern workspace copies preserve each copy without overwriting one another.
- Fixed recovery losing edits made immediately after first saving a document or saving a copy, before the editor adopts the saved document's ID.
- Fixed runtime diagnostics combining errors from different conversations into one repair task and opening the wrong conversation for retry.
- Fixed stale leave confirmations clearing drafts or navigating after an agent launch or content report screen lost focus.
- Fixed stale discard confirmations clearing settings drafts or navigating after the settings page lost focus.
- Fixed pending export and delete confirmations remaining valid after the saved agent management page lost focus.
- Fixed reused scene pages ignoring new capture requests or showing results from an earlier conversation. Capturing another conversation now asks before replacing an unsaved draft.
- Fixed pending scene deletion confirmations remaining valid after the scene page lost focus.
- Fixed pending MCP server deletion and knowledge or memory deletion and clearing confirmations remaining valid after their settings page lost focus.
- Fixed pending local model download, deletion and state reset confirmations remaining valid after their settings page lost focus.
- Fixed pending memory review confirmations remaining valid after their settings page lost focus.
- Fixed pending skill replacement, deletion, workflow state and template installation confirmations remaining valid after the settings page lost focus.
- Fixed pending clipboard and file skill imports continuing after their settings page lost focus.
- Fixed pending connection deletion and runtime log clearing confirmations remaining valid after their settings page lost focus.
- Fixed pending settings reset, data clearing and private Tavern export confirmations remaining valid after the system settings page lost focus.
- Fixed pending import restoration and post-import memory review confirmations remaining valid after the system settings page lost focus.
- Fixed pending conversation deletion confirmations remaining valid after leaving the history or system settings screen, or while search results refresh.
- Task drafts keep the selected assistant when a launch fails. If that assistant is unavailable, you can choose another before retrying.
- Conversation history, full-text search, and the task source picker can page through records with fractional timestamps from backups.
- Conversations renamed from search results stay visible in history, including when an older page needs to be retried.
- The Find current chat button appears when scrolling stops and the current conversation is off screen.
- Deleted documents disappear from the library even if a refresh was already in progress.
- On the web, the knowledge document reader moves keyboard focus to its title when a refresh removes the focused header control.
- Emoji and other supplementary Unicode characters stay intact when paging through task output.
- You can add an excerpt from another source while an earlier excerpt saves. If you return to the first source, the earlier save leaves your new selection intact.
- Task history search finds the same task when accented letters use equivalent Unicode forms.
- If reloading a document temporarily fails to clear its recovery record, your draft stays available and you can reload again or save a copy.
- Task history shows a requested stop as “Stopping” until it finishes, matching the task details.
- Fixed structured replies failing to start when older history changed while a new message was being saved.
- Emoji and other supplementary Unicode characters stay intact at document preview limits.
- Canceled Markdown exports clean up their cache files when cancellation happens before sharing begins.
- Concurrent assistant-run requests using one run ID cannot both pass asynchronous admission checks.
- Image attachments retain matching file bytes and MIME metadata when selected from the gallery or camera.
- Canceled or failed parallel knowledge retrieval waits for all started queries before releasing its local execution permit.
- Tasks report cancellation correctly when cancellation succeeds during initial startup loading.
- A late completion from an older task no longer removes the current activity mapping for the same message.
- A reply no longer continues starting if portable restore begins while its assistant placeholder is being saved.
- Releasing an older stream-cleanup registration no longer removes its same-key replacement.
- Reentrant background-work registration remains tracked and cancellable when an older lease is aborted.
- Completed or failed accessibility-timeout lookups now clear their unused fallback timer.
- Similar-looking relay URLs no longer expose historical DeepSeek model IDs as official catalog entries.
- Portable backup imports reject conversations with blank IDs before preview or restore.
- Portable backup imports reject providers with blank IDs before preview or restore.
- Portable backup imports reject backups containing duplicate provider IDs before preview or restore.
- Portable backup imports reject duplicate skill or MCP server IDs before preview or restore.
- Cancelled conversation page requests stop before initiating SQLite reads.

[Full source update notes](docs/release/v1.1.202.md) · [Latest GitHub Release (1.1.46)](https://github.com/domidoremi/IsleMind/releases/tag/v1.1.46)

### APK variants

- `no-model` – Default build; no bundled local embedding model. Local full-text retrieval remains available.
- `with-model-small` – Includes the standard small local RAG embedding model; native qualification is required for the target device.
- Multilingual embeddings are **EXPERIMENTAL / OPT-IN** and do not block default candidate qualification.
- Architecture-specific and `universal-64` downloads are available only when the release actually attaches those APKs and matching `.sha256` files.

## Development environment

- [Bun 1.4.2](https://bun.sh/) for dependencies and scripts
- Node.js **24.21.0** for selected project scripts
- Eclipse Temurin **25.0.4.1+1** (mise version `temurin-25.0.4+101.0.LTS`)
- Android SDK and Platform Tools (ADB)
- Android emulator or a USB-debuggable device

`bun.lock` is the authoritative lockfile. Do not mix package managers.

Install the pinned tools with `mise install` and run commands through `mise exec --`
when the shell has not activated mise. `node scripts/android-build-toolchain.js`
verifies Node/Bun and records the exact Android JDK without reading application
credentials. Android builders prefer the project-managed JDK and reject an
unqualified `ISLEMIND_ANDROID_JAVA_HOME` override; a Java 25 major alone is not
sufficient. Run raw Gradle commands through mise as well, rather than inheriting
an unrelated `JAVA_HOME`. The build-only Expo plugin pins the Gradle 9.3.1
distribution checksum again after native regeneration.

## Get the source

```bash
git clone https://github.com/domidoremi/IsleMind.git
cd IsleMind
node scripts/prepare-animal-island-ui.js
bun install --frozen-lockfile
bun run doctor
```

The RN theme fork must be a sibling directory. `bun install` links it and builds its declarations; fix reusable theme components in that fork, not in IsleMind. See [UI integration](src/components/ui/isle/README.md) for ownership and CI/EAS setup.

The preparation script pins the saved UI revision paired with these sources by default. An optional `ANIMAL_ISLAND_UI_REF` override must be a full compatible commit SHA, not a moving branch. Preparation checks HEAD and source cleanliness without resetting existing work. If overriding the pin for GitHub jobs, configure the same value separately for EAS; an unset variable uses the checked-in default in both. See [release prerequisites](docs/release/google-play.md#配套构建输入与并发边界) for final-source validation requirements.

## Run on Android

Start Metro:

```bash
bun run start --localhost
```

Connect a device and launch:

```bash
adb devices
adb reverse tcp:8081 tcp:8081
bun run android --device <device-name> --no-bundler
```

## Repository structure

```text
app/               Expo Router routes and entry points
src/core/          Shared pure types, protocols, and base contracts
src/modules/       Business modules and public APIs
src/platform/      Storage, network, and native platform adapters
src/bootstrap/     Dependency wiring and runtime composition root
src/presentation/  Presentation controllers and use-case bridges
src/components/    React Native UI components
scripts/           Tests, audits, diagnostics, and local release scripts
plugins/           In-repo Expo and Android native plugins
docs/              Architecture, public APIs, and technology decisions
```

The [documentation index](docs/README.md) links the architecture, module public APIs,
qualification requirements and technology decisions.

## Validation commands

```bash
bun run test --runInBand
bun run type-check
bun run test:architecture-boundary
bun run test:architecture-contract
bun run test:walking-skeleton
bun run test:task-runtime
bun run test:provider-intelligence
bun run test:product-mobile-layout
bun run test:release-readiness-compatibility
```

`bun run test` runs the native SQLite repository suites under Bun, then the
React Native/unit suites under Jest. `bun run test:sqlite` runs just the real
SQLite boundary. Direct `jest` and `test:watch` cover only the Jest partition;
use the combined command for the complete unit suite. No SQLite assertions are
replaced with mocks or skipped in the combined run.

### Static website

`website/` is the complete static artifact; it does not require an Expo export or a site build. Asset paths are relative so the site works under `/IsleMind/`. `.github/workflows/website-pages.yml` uploads that directory, including `.nojekyll`.

For an authorized deployment, set **Settings → Pages → Source → GitHub Actions**, then manually run **Deploy Website**. The workflow has no push/tag trigger and does not build or publish APKs. Committing the workflow alone does not enable Pages or repair the live 404. Release metadata identifies the source qualification version, not an available binary.

### Isolated availability qualification

Model-availability history uses Android-calibrated 7-day/500-record retention,
50-row pages (100 maximum), 8-row write/cleanup batches and an 8 KiB normalized
observation budget. Current lifecycle evidence and discovery catalog coverage are
not capped by history retention. Both current/history rows are virtualized.

For authorized M2007J3SC qualification, use
`scripts/build-native-availability-apk.js --stage <new-outside-repository-directory>`.
It regenerates native files without copying the working Android project or production
signing material, then builds the debug-signed `qualification` variant with optimized
bundled Hermes and no developer-server dependency. Production `release` is unchanged.
Only the qualification build pins CMake to `RelWithDebInfo`, matching the release
React Native dependencies while keeping the test app inspectable with `run-as`.

The default package is `com.islemind.stage9`, without INTERNET permission. `--network`
builds `com.islemind.stage9.network` with INTERNET for explicitly authorized networking
qualification; pass the same flag to the collector. Neither profile grants permission
to send provider credentials, make paid requests or mutate the production app.

On an installed non-debuggable production app, use
`scripts/collect-native-availability-evidence.js --mode qualification --serial SERIAL --adb <resolved-adb> --apk <qualification-apk> --out <evidence-root> --isolated-install-authorized`.
Add `--update-test-package` only to authorize replacement of an existing test package.
This mode writes and reads a fresh fixture database, hashes the actual private test
file, restarts only the test app and verifies the same SQLite rows and integrity.
`scripts/validate-native-availability-evidence.js <evidence-root> --qualification`
validates that probe. Its scoped verdict explicitly leaves production private-file
preservation and full C4 **not certified**; public package/APK identity is still checked.

The strict offline C4 path retains `inspect`, `install`, and the `calibration`, `bounds`,
`startup`, `recovery`, `final` (with `--profile`) and `retention` suites. Its verifier
without `--qualification` still requires complete native, preservation and host
receipts. A release package that denies `run-as` remains blocked for private-file
preservation; qualification never changes its debuggability. See the
[architecture qualification contract](docs/architecture/architecture.md#isolated-availability-qualification).
Generated receipts belong under `test-evidence/qa/provider-model-availability-android/`.
They do not certify another device or a production-signed release.

After the isolated APK is installed, `--mode lifecycle` (with the same explicit serial,
ADB, APK and output arguments) exercises the real ExpoRoot/bootstrap, conversation,
document and continuation persistence, background/foreground, process recreation,
interrupted/cancelled runs and idempotent recovery. It never launches or modifies
`com.islemind.app`. Admission profiling instruments only the disposable source copy.

### Web persistence qualification

Remote-compaction continuation now uses real SQLite/OPFS persistence, with atomic
replacement, scope isolation and validation before reuse. Storage failure preserves
acknowledged state and reports a safe fallback; Settings displays the browser-local
limitation even with runtime logging disabled. Use a persistent browser profile:
private-mode/evicted/cleared origin storage cannot provide durable retention.

Against a current local Metro app, run
`node scripts/qualify-web-storage.js --url http://127.0.0.1:18110 --browser <absolute-chrome-executable> --out <new-evidence-directory>`.
The default idle interval is 30 minutes; `--idle-ms 0` is a transition-only check.
The script verifies actual application writes, raw OPFS hashes, reload/browser exit,
renderer crash, exclusive-tab retry, corrupt-state fallback and failed-write recovery.
It blocks external requests and never reuses or overwrites an existing evidence directory.
Private Chrome 153.0.8010.50 contexts reproduced idle OPFS loss without any application
code; untouched files disappeared across the browser's ten-minute idle boundary while
persistent-profile and periodically inspected controls retained them. The earlier
observed control therefore did not establish untouched-idle retention. The standalone
`scripts/reproduce-chromium-opfs-idle.js` preserves this regression experiment; polling
storage is not a durability fix. Use a persistent profile and backups. Neither a scoped
persistent-profile pass nor export/rendering qualifies private-mode retention.

### Local unsigned release packaging

When production signing secrets are unavailable, explicitly use
`node scripts/build-local-android-apk.js --release --unsigned --variant no-model --release-arch arm64-v8a`.
This keeps the real production package/version and non-debuggable release behavior;
it does not substitute a debug certificate, install the APK or publish anything.
For the current source version, the output is `dist-apk/IsleMind-1.1.202-android-release-unsigned-no-model-arm64-v8a.apk`
with `.sha256` and `.source-snapshot.json` sidecars. Signed release qualification still
requires legitimate production signing and exact-artifact installation/runtime checks.

### Current APK device targeting

`test:current-apk-smoke` force-stops and launches the installed app; it is not a host-only
test. Use it only on an explicitly authorized target. `QA_DEVICE_SERIAL` must name exactly
one connected device in the ready `device` state. Only an **unset** value defaults to
`emulator-5554`; blank, whitespace/control-containing, missing, unready or duplicate targets
fail without device commands. Inventory order never selects a replacement, and subsequent
ADB operations remain pinned with `-s` if the target disconnects.

Target selection does not prove APK freshness or device authorization. Existing installed
APK/provenance, launch and 16 KB checks still apply. The release-readiness compatibility
suite exercises targeting with fake ADB and in-memory receipts, without touching devices.

`release:install-current-apk` shares the exact ready-target rule. It accepts one
`--device SERIAL` or `--device=SERIAL`, which takes precedence over `QA_DEVICE_SERIAL`,
and optional `--keep-data`. Empty, malformed, repeated or unsupported arguments fail
before ADB; an invalid CLI target never falls back to the environment or default.
Without CLI/environment selection, only `emulator-5554` is eligible, never the first device.

**The installer uninstalls the existing app by default, deleting its app-local data.**
Use this clean path only with explicit data-deletion authorization on the selected target.
`--keep-data` skips uninstall and uses `adb install -r`; it does not prove a clean install.
Neither targeting nor artifact preflight authorizes deletion.

Both installer modes require a readable, nonempty regular APK, a matching single-digest
`.sha256` sidecar, consistent app/package version configuration, and a readable
`.source-snapshot.json` whose APK digest/byte count and source inputs match the admitted
artifact and current tree. Missing, unreadable or stale evidence fails before uninstall/install;
a recent APK timestamp alone is insufficient. Smoke and QA provenance enforce the same binding.

Source snapshots use `islemind.release-source-snapshot.v1`. Local builds also emit a
`build` record with schema `islemind.release-build-source-capture.v1`: `build.inputs` are the
literal prepared-variant inputs, while top-level `inputs` are the exact final workspace used
for freshness comparison. Only the catalog/format-validated model-bundle generation and
restoration may differ between those sets. Generated source, including its timestamp, is
checked in both; it is not exempt from freshness. Release builds restore `no-model`, while
debug builds retain their selected bundle as before.

Content/path checks surround Gradle attempts (including failures/retries), output copying,
validation and publication. Copied APK identity is captured before restoration and rechecked
before publication. Source changes cannot become a fresh retry baseline. Restoration still
runs after build failures, and combined failures preserve both causes. Signing validation
precedes sidecar publication; failed qualification cannot reach optional installation.

Legacy/unversioned snapshots and cached receipts without a matching binary binding cannot
qualify as current; rebuild from the intended sources and recollect evidence. The standalone
snapshot writer, including the current CI invocation, remains compatible but supplies only
post-build observations, not this local build-window record. Do not regenerate a snapshot
over an old/unqualified APK merely to pass a gate. Snapshot publication uses an exclusive
temporary file and same-directory rename; failures do not replace a preceding snapshot with
partial evidence.

Installation consumes an independently staged temporary copy, not the mutable build path.
Hashing uses a bounded 1 MiB buffer; receipts retain the admitted digest and original
artifact identity/time. Cleanup runs on success and failure, with cleanup errors surfaced.
This is checksum/source-input preflight, not APK manifest/signature/16 KB validation,
trusted source-to-binary build attestation, or transactional Android installation. The binding
identifies observed bytes, not a trusted/reproducible build. Local build checks observe the
enumerated inputs at boundaries; they do not isolate compilation from transient edit/revert
races or cover every generated native file/model binary. A later package-manager failure can
still follow authorized clean deletion; abrupt host termination can leave a temporary copy.
It does not protect against same-user tampering with that copy.
Do not assume other collectors share these targeting or argument-validation policies.

Focused host-only provenance checks (no ADB or QA evidence writes):

```bash
node scripts/release-readiness-compatibility-tests.js
node scripts/qa-coverage-audit.js --self-test=release-provenance
node scripts/provider-intelligence-tests.js --focus=release-contracts
```

## Assets and attribution

- Isle UI is a React Native adaptation of [animal-island-ui](https://github.com/guokaigdg/animal-island-ui); upstream license is CC BY-NC 4.0.
- Local model catalog: [assets/models/catalog.json](assets/models/catalog.json)
- Model sources and attribution: [assets/models/NOTICE.md](assets/models/NOTICE.md)
- Brand sources: `assets/brand/source/`
- Runtime brand assets: `assets/brand/generated/`
