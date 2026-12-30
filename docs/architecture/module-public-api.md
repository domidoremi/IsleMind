# Module Public API Manifest

[Documentation index](../README.md) · [Architecture](./architecture.md). Architecture owns [policy boundaries](./architecture.md#policy-boundary-matrix), [version namespaces](./architecture.md#version-namespaces) and [qualification requirements](./architecture.md#qualification-reference).

This document defines the allowed cross-module entry points. The executable symbol list is each owner's `src/modules/<owner>/index.ts`; duplicating every exported symbol here caused drift and is intentionally avoided.

Consumers import only `@/modules/<owner>`. A module's `domain/`, `application/`, `ports/`, `adapters/`, and `testing/` folders are private. `bootstrap/` may bind concrete adapters but still consumes module entry points rather than deep imports.

## Public Entry Points

| Entry point | Owner | Public responsibility |
| --- | --- | --- |
| `@/modules/assistant-runtime` | Assistant Runtime | Chat run lifecycle, streaming, journals, cancellation, context orchestration, and recovery |
| `@/modules/conversations` | Conversations | Conversation/message lifecycle, Chat reply entry, drafts, and persistence contracts |
| `@/modules/data-management` | Data Management | Portable export/import/reset plans and recovery participants |
| `@/modules/desktop-link` | Desktop Link | Desktop Bridge identities, capability snapshots, remote draft/outbox contracts and policy, remote command status, and no-replay recovery policy |
| `@/modules/diagnostics` | Diagnostics | Redacted runtime events, sink policy, bounded previews, and diagnostic projections |
| `@/modules/documents` | Documents | Editable saved Markdown, immutable captured origin, scoped review/proposal policy, strict portable decoding and revision-fenced repository |
| `@/modules/integrations` | Integrations | MCP, built-in, Android, web, and model-operation contracts |
| `@/modules/knowledge` | Knowledge | Documents, retrieval, memory, RAG, citations, and knowledge persistence contracts |
| `@/modules/providers` | Providers | Provider identity, credentials policy, routing, request shaping, streaming, health, usage, and model access |
| `@/modules/settings` | Settings | Settings persistence and configuration use cases |
| `@/modules/tasks` | Tasks | Chat workflow state, permission decisions, confirmations, artifacts, checkpoints, and task journals |
| `@/modules/workspaces` | Workspaces | Chat workspace authority, review/writeback, persistence, and portable workspace recovery |

## Current Product Contract

- [Agent task execution](./architecture.md#agent-task-execution): Assistant Runtime owns `AgentTaskLaunch` and `resolveAgentTaskScope`. The launcher submits a reviewed assistant revision and optionally one saved document identity, never a tool grant or document body. Bootstrap binds the narrowed definition and verifies the exact pause sequence on resume. Knowledge's `capturedAttachments` describes sources already present in the request; it supplies neither additional model text nor citations. Tasks owns local reminder occurrences; loading one can fill an empty draft, never dispatch it.
- Assistant Runtime run summaries accept an optional nonempty status selection applied before cursor pagination. Live steering availability is observational: a successful `steer` acknowledges a persisted instruction, not a new chat message, an approval or a guarantee of completion.
- Exact conversation navigation uses the bound Conversations record reader through Store's `ensureLoaded(id, signal)`. It waits for preceding record mutations, projects only the addressed record into memory without changing pagination or writing history, and rejects canceled/stale reads after deletion. The focused route owns selection and distinguishes loading, failed reads with retry, and absence; hidden routes cannot select late results.
- `ConversationHistoryPins` reads up to 20 lightweight rows separately from the first chronological page. Pins are local to a conversation ID and creation time (SQLite migration 9); they do not change the browse cursor, active selection, search revision or portable snapshot. Pin writes share the record queue without invalidating transcript reads. Portable replacement hides nonmatching pins and prunes them only after commit so rollback can restore them.
- Conversations exposes scoped record removal separately as `ConversationRecordRemoval.remove(id)`; Bootstrap binds it to `ConversationStorePersistencePort.deleteRecord`. The existing mutation queue orders saves, removals, replacements and canonical scene commits. Normal/guide creation upserts only its new record, and single deletion removes only that ID's message/state/record rows in one SQLite transaction. Loaded history pages never authorize replacement of unloaded records. Unsent drafts remain in memory, earlier reads are invalidated by deletion, and persistence failures use existing error feedback with durable rollback/reload/retry. Explicit clear-all/import replacement retains its original scope.
- Core's `ProviderConnectionReferences` contains configuration identities, roles, bounded navigation items and explicit inspection coverage. Settings projects its templates/preferences; Conversations projects local preferences and exposes the narrow `ConversationProviderReferenceReader` through the existing SQLite repository. The read selects only title/model/routing metadata, excludes supplied local IDs, scans at most 2,000 saved configurations and reports remaining/unreadable rows. It does not load message records, prompts, skill variables or historical execution. Providers groups owner facts with a 25-item navigation budget; counts include all discovered objects. Bootstrap freezes the report and rejects cancellation or changed local configuration during the read. Presentation receives only the injected read port and uses the existing settings leave guard for exact template/conversation navigation.
- Connection deletion confirmation adds the report's counts and coverage while retaining the existing provider snapshot, lifecycle and durability checks. A failed reference read cannot become an empty report or open deletion confirmation. The report is a configuration snapshot, not a lock on dependent objects. Default-connection adjustment and favorite pruning remain in the original owner transaction; route/scene templates, conversation copies, last model choice and historical content retain their original identities. There is no new route execution, provider probe, credential discovery or automatic model replacement.

- Core owns pure `ScenePlan`, configuration, last-applied provenance, resource-scope and shared `ToolDeclarationMode` contracts. Settings validates at most 50 versioned scene templates in its existing record and serializes optimistic publication through the existing save queue. Failed writes restore only that collection and queue a correction; stale revisions cannot overwrite a newer template. Plans exclude credentials, global enablement, permission decisions, messages and execution state.
- Conversations owns scene preference projection, existing skill composition and typed variable resolution, configuration revision checks, locks and canonical commits. Omitted scene fields keep the current value; resource empty arrays mean explicit none; context/declaration null restores global inheritance. Routing and applied configuration are detached copies. `normalizeConversationGenerationPreferences` gives legacy finite parameter values the same meaning in store hydration and durable compare-and-set. `copyConversationScenePlanPreferences` changes only allowed configuration fields in the canonical record, preserving its historical messages and other metadata. New drafts remain unsent and use the existing first-send durability barrier.
- Optional `islemind.conversation-resource-scope.v1` distinguishes selected/none resources without changing legacy unrestricted empty lists. Integrations resolves exact IDs, qualified names or unique names and narrows the already admitted frozen operation catalog; none constructs no formal tool session or MCP context. Knowledge resolves exact IDs or unique exact titles and uses ID-only retrieval scopes; none excludes retrieval and formal RAG. Later explicit skill/resource edits update an existing scope. Provider built-in search and memory retain their separate context preferences. Scope/provenance/declaration fields round-trip through current v3 snapshots, branch copies, SQLite and portable payload readers.
- Bootstrap composes scene previews from local owner metadata and access rules, never provider probes or credential reads. Core's existing immutable snapshot freezes each preview; the exact object, template/environment/resource fingerprints and canonical conversation revision are rechecked before commit. Duplicate, stale, forged, busy, deleted or pre-commit-cancelled applications fail closed. Cancellation after durable commit publishes the committed result. Presentation injects this port into the shared Settings workspace and owns only editing, preview, feedback and navigation. Last applied is provenance, not a live template link.

- Conversation `providerId`, `model` and `providerModelMode` remain the persisted model preference. Nullable/partial legacy pairs are readable but not dispatchable; `hasConversationModelPreference` narrows a complete pair and `applyConversationModelPreference` performs explicit manual selection without changing messages. Snapshot writers use `islemind.conversation-snapshot.v3` with v2/v1/unversioned readers. SQLite Conversations migration 3 makes only the indexed preference columns nullable; deferred mirror removal preserves that schema and unresolved archives. Admission accepts an unbound Conversation but returns a bound runtime Conversation before generation. UI null handling never initializes an archive.
- Settings owns optional `lastPreferredModel` (`islemind.global-model-preference.v1`, providerId/model) in the existing settings record. Explicit Chat/setup selection updates it through the existing serialized settings save path; skill application, fallback, discovery and hydration do not. It is independent of `defaultProvider` and of the Conversation save transaction; failures are surfaced without rolling back a successful Conversation choice. Portable payload writers use version 2 and accept version 1; the backup wrapper remains version 2. Unsupported preference/payload versions cannot start an import.
- Settings owns additive `modelFavorites` in that same record: at most 128 connection-ID/requested-model-ID pairs, including routing aliases. Case and Unicode code points remain exact; display names and upstream targets are not identities. Explicit stars use the existing serialized settings save queue and surface failures for retry. Explicit connection deletion prunes its pairs; catalog omission alone does not. Current portable settings snapshots carry an explicit empty array, while an omitted legacy field preserves the target during selective restore. Favorites do not update default/Conversation preferences, credentials, enablement or historical attribution.
- Chat AI configuration projects the local Providers catalog into All/Favorites/connection scopes, with a 24-model page and connection/source grouping. Current models retain their original group. Search covers connection/model IDs, aliases, saved names and source labels. Visible upstream targets share local evidence reads in batches of four; configuration/search changes discard obsolete results. Existing selection and dispatch policies remain authoritative; browsing and stars do not start provider refresh, probe or generation.
- Assistant Runtime's `ContextCapacityView` adds optional `sources`, `sourceMessageIds` and `manifestId` from the existing durable context receipt. The pure projection explicitly selects metadata fields and copies arrays; it exposes no source bodies or read authority. Bootstrap may add a separate provider input count only for one exactly attributed successful Chat attempt. Chat's workspace-local reader feeds a local, event-free draft preview. Explicit draft preview/refresh captures selected committed Documents through the existing capture boundary; current and historical snapshots enter the request-text projection and message estimate once. Binary attachments, knowledge retrieval and tool declarations remain unmeasured. Preview metadata contains IDs, saved title/update time and sizes, not bodies; only the Composer owner may remove its exact current attachment object. Cancellation discards late reads. Preview grants no persistence, tool or provider effects. Existing view/receipt schema versions and Settings context consumers remain compatible.
- Diagnostics exposes `UsageRecordRepository.findRunAttempts(runId, providerId)` and `UsageStatisticsService.runAttempts` for exact run/connection metadata reads, bounded to 500 records with an explicit truncation flag. SQLite uses existing stored identities and indexes without a migration. Context counts remain unknown for a truncated result, malformed matching records, ambiguous successes or missing attribution; latest-per-provider lookup cannot establish run uniqueness. The reader does not import legacy messages, run retention or infer missing run IDs.
- Settings exposes offline update-catalog tools only through asynchronous `loadUpdateCatalogTools` and exported types. The public index does not eagerly export the private selector or load signature/catalog code into startup. Verification needs independently pinned repository/channel/keys and returns frozen metadata evidence; current-time artifact selection, exact change/release inclusion and compare-and-set checkpoint proposal are effect-free. Bootstrap must separately bind any future cryptographic/checkpoint/transport adapters. This API grants no download, installation, restart, OTA, applied-state or publication authority; the APK root coordinator and native effect boundary remain separate.
- Settings normalizes the foreground-check interval/channel, default-off preparation, optional progress banner and channel-bound successful-check timestamp in its existing persistence record. These preferences are independent of never-remind and installed-bound per-target ignore. The scheduled-check adapter consumes those settings only after hydration and cache cleanup; the root delivery projection owns transient preparation/approval/cancellation state, not persisted installation acknowledgement.

- Providers owns model availability evidence (`unknown`, `available`, `unavailable`, `retired`) separately from advertisement, credentials, policy and route health. Its reducer accepts classified, scoped evidence, not raw errors; generic HTTP failures never establish retirement. `ProviderExecutionTarget` and the awaited out-of-band `onExecutionTarget` request contract carry actual provider/model, adapter, opaque endpoint variant, tagged credential source and runtime attempt/scope identity. They are runtime contracts, not Conversation preference or stream events. Primary credentials and real groups named `default` have distinct identities; explicit group targeting is strict, while session-affinity preference remains soft. The legacy credential selector return shape is preserved unless source identity is requested.
- `createSqliteModelAvailabilityRepository` is a Bootstrap-only Providers adapter factory, not a Presentation API. It uses the existing database provider/queue and migration scope `provider-model-availability` v1: scope summaries, current model summaries and historical observations. Its private port requires explicit query/write budgets; no Android tuning values are inferred from host tests. Cursor pages bind SQL filters and insertion high-water; SQL aggregates and bounded cleanup do not hydrate history. Epoch-invalidated rows are effectively unknown, and deleted scopes cannot be resurrected by a late operation. Current retirement evidence survives history pruning.
- `ProviderModelDiscoveryAdapter.discoverDetailed` exposes a secret-free evidence envelope in addition to the compatible array-returning `discover`. Completeness, coverage, access authority, pagination and truncation are independent; captured scope/operation identity comes from Providers, not adapter-invented revisions. Only valid exhaustive official OpenAI/Anthropic listings can currently prove access absence, and only within the captured scope. Google preserves pre-filter IDs and page tokens but filtered metadata is catalog-only; custom/compatible, GitHub and MiMo listings do not gain absence authority. `createProviderModelAvailabilityRuntime` coordinates evidence commits and exposes a narrow `ProviderModelAvailabilityPort` for current summaries, filtered history, refresh and existing non-generating retest; repository/lifecycle/attempt methods remain composition-only. Refresh retains the existing model-list in-flight/cache authority; this coordinator creates no worker or routing loop.
- `createProviderChatResolutionRuntime` is the Providers-owned Chat admission use case, bound by Bootstrap to existing secure hydration, capability projection, access policy, health and SQLite evidence. It feeds the existing candidate builder and local router (8 candidates/1 failover); it neither dispatches nor persists preferences. Its hydrated provider result stays in trusted runtime composition. Only the secret-free `ProviderChatExecutionConstraint` (actual identity, scope epoch, consumed-fallback flag) crosses the Assistant Runtime/Plain handoff as an ephemeral fence. The full-save barrier saves the preference, while request planning uses an ephemeral execution view. The generic gateway fallback resolver remains public for non-Chat consumers; Plain Chat no longer layers it over the executor.
- Bootstrap's request-local model execution profile resolves aliases before catalogue/capability lookup, shares the existing protocol adapter selector with serialization, and projects the admission capability intersection for setup, composer and attachment controls. Serialization passes its ephemeral adapter ID to conformance, including attachment-dependent Responses routing; aliases remain requested identities while wire bodies use upstream IDs. It contains no credentials and does not mutate stored preference. Provider connection/authentication and existing model endpoint preferences remain authoritative; this is not a new persisted per-model authentication/profile system.
- Provider HTTP classification distinguishes rejected authentication, denied access, client restrictions, invalid request parameters, missing request endpoints and upstream server failures. Only explicit model-negative evidence becomes `model_unavailable`; arbitrary 404s, rate limits, timeouts and upstream channel exhaustion are insufficient. JSON classification reads error fields, not echoed request metadata. Specific codes survive the Chat error mapping, with localized guidance and redacted technical detail.
- Execution failures carry a code-only request observer before fallback. Availability resets attempt-local evidence on each target, reads Chat's typed error code, and distinguishes explicit model invalidation from operational degradation; a partial reply cannot hide a recorded failure. Historical availability remains separate from a recent-failure overlay. Header configuration checks do not imply successful generation, and another model's failed test does not contaminate the selected model. Compact labels preserve revision suffixes and are display-only; complete namespaced IDs remain routing identities and accessible text.
- `ProviderFailoverInput.confirmedRoute` and the matching local-router input represent only an exact candidate for one pending request; consent does not change policy or ignore other block reasons. Bootstrap uses `providerFailoverRouteIdentityKey` for exact consent revalidation. The same-provider-first policy pass intersects all caller restrictions and shares the existing candidate/attempt budget with the cross-provider pass. Native declarations require the same adapter; bound continuation blocks fallback unless the existing planner supplied an independent bounded transcript, which replaces continuation state on every route change. `bindProviderFallbackConfirmation` binds a Presentation handler per conversation and `requestProviderFallbackConfirmation` is used by Bootstrap. Their request contains only preference/candidate identity and cancellation; no keys or durable approvals. Missing handlers, cancellation, unmount/rebinding and stale candidates fail closed and settle pending requests.
- `ProviderCredentialMutationLifecycle` is an optional composition hook on the existing secure credential storage factory. Only provider IDs and a mutation callback cross the hook; changed secret values remain inside the credential owner. `providerModelScopeConfigurationChanged` distinguishes access-scope configuration edits from discovery/health metadata. Settings, credential restoration, import recovery and deletion use the same availability epoch fence; an ordinary startup does not invalidate evidence. No credential subsystem or revision store is added.
- Providers' `getProviderCredentials` reads the requested primary/group credentials in one admission to the existing instance-local queue and returns an immutable snapshot. Cancellation and caller-owned configuration checks run when the queued read begins and after each settled read; a failed read returns no partial snapshot. `replaceCredentials` captures its target and provider IDs before queuing, while verified before-images and rollback remain owned by execution-time storage. These are local consistency boundaries, not cross-instance/process transactions, persisted credential revisions, dispatch authorization or physical cancellation. Settings hydration retains its legacy fallback/source semantics and never changes saved defaults.
- The availability adapter requires explicit history/page/write/cleanup and normalized UTF-8 observation budgets. [Architecture §9](./architecture.md#9-persistence-and-recovery) owns their configured limits, not a device benchmark narrative in this API manifest. Oversized batches fail before writing; raw/free-form fields remain excluded. These are history/operation bounds, not catalog row/byte caps. Current lifecycle proof survives pruning.
- The chat model selector reads bounded current summaries through the bound `ProviderModelAvailabilityPort`; there is no standalone model-availability route, model catalog, or history page. Model selection uses the shared availability predicate; a retired/unavailable scope cannot suppress an available or unobserved automatic credential alternative, including the primary credential fallback. Missing evidence never grants capabilities. `scripts/NativeModelEvidenceScreen.tsx` and `scripts/useNativeModelEvidencePage.ts` are qualification-only SQL rendering fixtures, outside production routes; their measurements do not certify a production model-status page.
- Global proxy-setting changes close admission before publication and invalidate availability scopes before the existing settings queue can persist the changed or subsequent snapshots. A failed invalidation remains a failed save prerequisite until a successful retry; historical evidence remains inspectable but cannot admit execution. This uses the existing scope epoch and save queue, not a new revision or persistence authority.
- `ProviderGatewayOptions.onExecutionTarget` forwards the actual runtime target to Assistant Runtime without an ordinary event. Bootstrap's wire executor uses Providers' `reportProviderExecutionTarget` (awaited, cancellation-checked, allowlisted copy), `providerExecutionIdentityKey` (exact admission/actual identity comparison), and `resolveProviderEndpointVariant` (route family, never a URL). `ProviderExecutionTargetObserverError` is terminal for gateway fallback and is not a provider-health failure. `ProviderRuntimeChatRequest.targetCredentialGroupId` is strict, unlike session affinity. The shared `AIProvider.apiKeySource` is ephemeral secure-hydration provenance, stripped before metadata storage/export; group `source` only distinguishes synthetic primary groups from real group IDs.
- Assistant Runtime's activity `recordProviderExecutionTarget` and gateway observer journal actual attempts before dispatch. Existing run provider/model plus optional `islemind.assistant-run-route-details.v1` describe the producing route, updated with retained text/tool-call output, not a later empty attempt. `getAssistantRunMessageAttribution` is the secret-free projection used by Bootstrap and Conversations for Rich/Plain completion and recovery. Messages keep actual provider/model and only `islemind.message-protocol.v1` adapter metadata; credential source, endpoint variant and scope remain in run evidence. Missing historical attribution stays unknown, including display, branching and portable data. No receipt is copied into checkpoint/result; original request snapshots remain immutable and independently hash-validated.

- Chat is the conversational and durable assistant execution entry. Documents is a supporting editor, not another agent/task/effect mode. Removed Agent/Companion product-mode selectors, persisted metadata, decoders, routes, and labels are not public APIs.
- Documents is a supporting user-owned library, not an assistant execution mode. Its public entry owns saved-document types, terminal-message capture, validation, conflict identity, and the repository/factory consumed by bootstrap. Routes receive the bootstrapped repository; presentation does not open SQLite. Captured origin references are bounded historical metadata/excerpts, not Knowledge documents or retrieval/effect authority. Save/delete use opaque revision comparisons; portable replacement atomically fences the source/target snapshots. Data Management carries the optional `savedDocuments` collection and `documents` category without silently indexing it or clearing it when absent from a legacy backup. Imported revisions are fresh; text edits preserve origin and do not imply successful model reasoning. Current writes use saved-document v2; owner-private v1 decoding preserves old rows/backups without eager rewriting. Older binaries reject v2 rather than silently strip its optional review context.
- Documents also owns `DocumentRevisionPort` and its bounded source-review/proposal policy. Bootstrap supplies live Chat identity, Knowledge reads and the existing provider runtime; presentation receives the port through the route. Captured citations alone confer no read authority: explicit reads require matching live origin/citation and current scope, and selected current source bytes are revalidated before sending. The user explicitly chooses the model and included sources; the request omits captured origin/full Chat. This port cannot commit documents or execute tool/task effects; its explicit provider request is still network I/O subject to the documented dispatch policy, not an effect-free operation. Proposals remain transient and unverified; cancellation and stale identity checks prevent late adoption. Acceptance checks the durable revision but edits only the unsaved draft, and Save remains separately revision-fenced. Generated labels/anchors are not certified clickable citations.
- `DocumentRevisionPort.propose` returns the complete proposed Markdown body, not executable edit commands, a public edit parser or a semantic validation guarantee. Selected sources remain ephemeral unless the user separately accepts with review context and saves. Documents owns strict `DocumentReviewContext` validation: one bounded accepted title/body plus exact selected source snapshots/order and acceptance time. `DocumentRepository.save` commits optional context with the same body/revision fence; omission preserves it and `null` explicitly removes it. Original Chat origin stays immutable. Later edits retain the old association and display divergence rather than certify current text. Context copies grant no read/effect authority and are not implicitly included in future model input or Copy text; document backups include them. This does not create a durable proposal runner or change `DocumentRevisionPort`.
- Conversations exposes `createConversationBranchDraft` for the Chat store's non-destructive **Continue in new chat** action. It copies an inclusive terminal transcript prefix and AI settings into new identities, without persistence, provider requests, copied execution authority or usage cost. The existing draft/first-reply barrier remains authoritative; workspace bindings, command references and conversation-only memory are not inherited. This is a new Conversation, not run recovery or permission to replay earlier effects.
- Conversations owns the bounded `ContentReport` policy and `ContentReporting` port. Routes capture only a selected terminal visible answer; bootstrap injects build-owned recipient information and Expo's redirect-enforcing HTTP transport. Preview is local and submission requires a separate explicit user action. The adapter has no Provider credentials, model calls, persistent queue, automatic retry or execution authority. A stable report ID is reused for manual retries of the same preview; a matching bounded `received` acknowledgement proves receipt only, not review or moderation. Missing/unsafe recipient configuration disables admission. Operational acceptance and the wire contract are documented in `docs/release/google-play.md`.
- Workspaces retains current Chat workspace data and recovery behavior. Tavern is the active role-play workspace domain, not an alternate product mode.
- Provider Settings list grouping/search/filter/sort is created by `@/modules/providers` and bound in `src/bootstrap/providerSettingsList.ts`.
- Settings and Provider metadata persistence are owner-defined ports bound by bootstrap to current application records.
- Providers' streaming timeout helper keeps caller cancellation alive after headers by composing abort signals. The runtime separately owns pending-reader cleanup and the normal terminal close grace. This is an implementation repair within existing APIs, not a new timeout, transport or effect authority.
- Providers' optional `ProviderRuntimeChatRequest.allowFallback` can exclude provider/model/credential fallback candidates for explicitly single-target operations. Omission preserves existing behavior, including same-provider alternatives when `fallbackProviders` is empty. It does not change same-target protocol handling or grant credential/effect authority. Documents revision opts out through this existing runtime rather than implementing another transport.
- Core owns the pure, bounded `ModelRoutingPlan` reference schema and normalization. Settings owns saved templates; Conversations copies a selected plan into the conversation preference and preserves that snapshot through branching and portable persistence. Providers exposes `routingPlanPolicy` through its public entry and restricts resolution to the exact configured backup. Request-level restrictions may narrow the saved consent policy but cannot widen it. Runtime constraints retain capability, access, credential, cancellation and continuation checks; Diagnostics records plan identity as host-only execution attribution.
- Providers maps canonical JSON Schema to Google's `parametersJsonSchema`, without also emitting the mutually exclusive typed `parameters` field. This preserves supported union inputs rather than weakening catalog validation or narrowing all providers to one reference shape. Other native declaration envelopes and public APIs are unchanged; host shape evidence does not certify live cloud acceptance.
- Frozen compatibility evaluators live under each owner's `testing/` folder and are never exported by a module entry point.
- Presentation can consume module entries and presentation helpers. It must not instantiate concrete storage, HTTP, SQLite, Expo, or Android adapters.
- Knowledge's `KnowledgeLocalSourceReader.readLocalSource` exposes current retained document/chunk text or an exactly scoped memory for interactive source inspection. It is an abortable, read-only owner API, not historical-version storage or a model/tool execution capability. Missing and out-of-scope references both return `undefined`; bootstrap composition is supplied through the source route rather than imported by the reader.
- Chat's captured-source controls and the source route share a presentation-private exact-identity selector. Missing or ambiguous citation IDs do not select the first source or unlock an explicit URL override. Showing titles/expanding controls does not read source bodies; explicit selection still consumes the existing Knowledge reader. Captured list order and model-generated numeric/S labels are not a public citation-binding contract or proof of claim support.
- Embedded-preview support is a presentation capability, not a new source-read API. Web uses a terminal unsupported state without initializing WebView, loading chrome or preview Refresh; safe original links open only on explicit activation. The existing URL-safety boundary and Linking adapter are retained, with rejected opening attempts reported to the user. Native navigation policy and local Knowledge ownership are unchanged; no proxy, automatic fetch, schema or public-port extension is added (evolution §41).
- The private source-preview attempt is keyed by conversation/message/resolved citation, safe target URL and Refresh. Identity changes remount its local state/callback owner; non-identity metadata changes do not. This is presentation lifetime isolation, not a source revision, durable generation, cancellation acknowledgement or public execution capability. Native WebView teardown/network behavior still requires native evidence (evolution §42).
- Providers owns request-scoped citation collection and optional `ProviderCitation.providerSupport`, mirrored on `MessageCitation`. Core owns the shared pure `islemind.provider-citation-support.v1` shape, bounds, validation and exact-answer identity helpers. The current implementation captures Google `generateContent` provider-reported passages only: cumulative chunk indices preserve unsupported slots, while part-local UTF-8 bytes are metadata, never displayed-text offsets. Missing, malformed, over-budget or discontinuous maps remain unknown. Binding occurs after final text filtering and includes the undelimited SSE remainder. Existing callers may omit final answer text and receive source-only results. Other provider protocols do not gain inferred associations.
- One bounded support snapshot per captured source travels in existing Conversation message JSON; no table migration or new storage service is introduced. Same-source continuation merging requires equality of the remaining captured fields and never silently rebinds an old digest. The presentation-private passage inspector validates optional metadata, warns on changed answers, and makes no factuality, complete coverage, canonical-source revision, inline-label or read/effect guarantee. The schema permits legacy citations without the field; older-build display/retention is not certified. Documents origin capture and ordinary Copy/export contracts are not expanded to include these passages.
- Knowledge records and RAG replay snapshots have separate private migration scopes. The narrow historical replay/v3 collision repair preserves its marker and payloads and never reruns legacy scope conversion on healthy databases. Existing repository APIs and replay/effect authority are unchanged.
- Ordinary Knowledge imports opt into `saveDocument({ ... }, chunks, { reuseIdentical: true })`. The repository can return an existing source after checking its title, origin and ordered text in the write transaction. The importer reports that source's identity for readback and leaves indexing and status to its original owner. Diagnostic and restore writes retain their own IDs.
- Knowledge's `EmbeddingProvider.available` accepts optional `{ signal }`, like `embed`. Availability may perform native file verification and tokenizer admission; callers must forward their operation signal instead of only racing the returned promise. Cancelled ONNX admission rejects without being relabelled as an unavailable-model fallback. Omitting the option remains compatible with existing providers.
- Knowledge's existing candidate-fusion API owns normalized lexical/vector weighting and retains raw-score provenance. Missing vector evidence is not a higher lexical weight when both channels are active. The existing embedding provider supports the strict catalogued WordPiece (`onnx-pipeline-v3`) and focused XLM-R Unigram (`onnx-unigram-v1`) pipelines; there is no new public embedding/tokenizer API. The latter has bounded cooperative preprocessing and a 128-token limit, not arbitrary SentencePiece support. Shared initialization, cancellation and resource-retirement authority remain private to the adapter. Functional availability is not production admission approval. Experimental opt-in and automatic-fallback exclusion remain; device-scoped timing results do not grant broader qualification.
- Bootstrap's explicit-model index factory admits only the requested model ID, so a valid but different catalogue fallback cannot overwrite retained vectors during reindexing. Query fallback remains read-only and unchanged. Full embedding-space identity and canonical-source checks continue to govern persistence; equal dimensions do not imply compatibility.
- Platform's file-integrity port retains full SHA-256/length verification and abortable ownership. Optional Android acceleration is private to the concrete adapter; its bounded worker/descriptor lifecycle does not create a Knowledge API, grant filesystem/effect permission, or authorize cached trust. Missing native support keeps the existing bounded reader; failures from an available native verifier are not silently retried through that fallback.
- Integrations' work-artifact adapter exposes a structural audit of the exact supplied `content`; it neither generates a draft nor fetches text by `sourceMessageId`. That optional field is annotation and should be omitted for new drafts. Catalog admission rejects numeric citation indices while preserving string labels/reference objects. `ok`/`done` describes execution, while `qualityAudit` and `missingKinds` describe coverage. The model-facing receipt labels these diagnostics as advisory template findings, not new user requirements or missing source facts. It no longer embeds the opt-in human follow-up instruction; raw structural results and existing handoff/follow-up trace metadata are preserved. Neither grants effect authority or certifies semantic task success. Tasks retains admission/journal ownership and Conversations projects the result; no separate Judge, public API signature, or artifact execution API is introduced.
- Chat uses a completed work-artifact receipt to determine whether continuation is available. The draft comes from a validated visible reply or localized fallback text. Saved follow-up metadata does not establish where its prose came from and is not used as draft text.
- An explicitly requested generated-draft audit is not guaranteed by Chat terminal success. Structural parsing and advisory feedback do not establish source fidelity, user intent or general semantic quality, and do not authorize forcing every response through an audit.

## Durable Recovery Boundary

Agent task screens consume the presentation-owned `AgentTaskPort`, injected by
bootstrap. They do not import the concrete application runtime or create another
executor. Bootstrap and cross-module callers use the existing public module entries;
integration tests that need private Harness fixtures live with that module rather
than exposing its in-memory test store as production API.

`AssistantRunRepository.getLatestForResponseMessage(conversationId, responseMessageId)` is a read-only, conversation-scoped lookup including terminal runs, ordered by creation time with a deterministic ID tie-breaker. Its purpose is reconstruction of a disposable message after a run commit; it grants no replay/continuation authority. Bootstrap installs it through `ConversationMessageRuntime.getLatestResponseRun`, not a presentation-to-storage import or another registry. A nonterminal owner is not an orphan. Lookup failure must not become cancellation; live work and already cancelled/terminal projections are protected across asynchronous recovery.

Run/task recovery honors durably acknowledged cancellation before interrupted disposition, and competing attempts re-read the durable winner rather than overwrite it. Bootstrap gates Chat admission on successful Chat hydration followed by completed run/task recovery; a failed read uses the existing blocked/Retry surface rather than an empty-history result. Chat's existing `load` action coalesces overlapping callers and settles loading on failure while preserving the original rejection. This is private store/bootstrap coordination, not a new persistence API, replay authority or transactional refresh guarantee. Optional settings-failure behavior and successful-load semantics are unchanged. Message reconstruction awaits persistence after projection; completion of a run and completion of its UI projection are not one atomic event.

Web SQLite initialization remains infrastructure-private, not a new module or recovery API. The pinned worker patch shares one complete initialization attempt and releases acquired handles before retry after failure; it does not weaken exclusive OPFS ownership or admit Chat past a failed recovery read. Existing run/task cancellation, replay and durable-write fences are unchanged. Successful Web initialization Retry is not evidence that native run recovery or concurrent multi-tab writes are safe.

`AssistantRun` schema v4 persists the exact captured handoff atomically with `run.created` as strictly validated durable evidence only; it does not grant recovery authority. Rich and Plain Chat both store the final canonical `ChatRequest` snapshot with a versioned capability revision, stable request hash, and bounded context receipt. Legacy redacted activity-request snapshots remain readable for historical rows, but no current runtime or public input can write one. Rich text, citation, tool-call, usage, and bounded trace-lifecycle markers are additionally journaled as `stream.event` checkpoints before terminal completion; trace content and metadata are excluded. Nested Rich provider turns add bounded started/completed continuation markers; an unmatched marker is surfaced during restart recovery as an interrupted identity with `resume: new-turn-only`, and recovery never replays a provider request or tool effect. Unsupported or incomplete rows are terminal decode-only no-replay inputs. Recovery does not infer effect authority unless an awaited durable final-output/success barrier exists.

Current readers support current Chat rows and current storage formats. Owner-private decoders may read a bounded historical shape or storage key only when focused tests prove lossless migration into the current authority; removed writers, alternate runtime branches, multi-key storage, conversation caches, and the old AsyncStorage recovery-blob path are not public compatibility requirements.

## Model Operation Boundary

These are model/tool operation boundaries. Direct interactive source reads, document saves/proposals, export and provider dispatch have separately documented caller checks; their mapping to the original broad task-admission wording is unresolved in [the policy matrix](./architecture.md#policy-boundary-matrix). Do not treat that ambiguity as a new exemption, an implementation verification or a confirmed authorization bypass. `DocumentRevisionPort` cannot execute tools or commit documents, but its provider request is not “effect-free.”

- Integrations owns the immutable catalog, normalized calls, bounded receipts, schema validation, and runnable-capability admission.
- `planModelOperationDeclarations`, `discoverModelOperations` and `readModelOperationPublication` project only an already frozen, host-scoped catalog. `MODEL_OPERATION_DISCOVERY_METADATA_CLASS` explicitly classifies this as pure frozen metadata. The reserved discovery declaration is not a real catalog capability or an executor proxy; the 64-operation catalog limit and revision remain unchanged. Parameter pages retain complete schemas and original operation identities, and can only narrow admission against the current captured request.
- Search failures retain safe stage/service/category, HTTP status, retryability and bounded retry timing through the existing built-in receipt. Raw URLs, credentials and response bodies are not diagnostic fields. Valid empty results are separate from disabled/missing configuration and transport failures. On Web, built-in Bing/DuckDuckGo page scraping is rejected before dispatch because those services do not grant CORS access; users must explicitly configure a supported search service or CORS-enabled Custom endpoint. Native search/fallback is unchanged. No public proxy or implicit credential forwarding is introduced.
- Assistant Runtime owns the bounded operation loop, pending confirmation state, continuation, cancellation, and recovery.
- Discovery shares the existing step budget, cancellation and durable activity checkpoint. A result page is applied to the next model request after its batch completes, never to remaining calls from the same output. The page lives in existing request/confirmation/batch checkpoints; there is no separate discovery store. Optional `AssistantToolDeclarationReceipt` reports the captured first request's character counts separately from text/token estimates, and old context receipts remain readable.
- Settings' `normalizeSettingsToolDeclarationMode` and `normalizeSettingsToolDeclarations` keep absent legacy values compatible with the full-definition default. Saving the optional global mode affects new runs; restoring an existing request/confirmation/batch uses that request's captured declaration mode and exact frozen page, including after global full/auto changes.
- Tasks owns durable authorization, permission decisions, confirmation, and idempotency.
- Bootstrap binds concrete executors and freezes the catalog revision used by a run.
- A manifest or catalog entry does not prove that a capability is runnable; a concrete admitted port is required.

## Answer Version Boundary

Conversations owns optional answer-version metadata on existing records: an assistant
`answerVersionOf` identifies the first assistant row in the same contiguous answer
group; `Conversation.answerVersionSelections` selects a completed row. Each attempt
retains its own message, citation, model, lifecycle and diagnostics identity. Domain
projection/validation accepts structural message inputs; application mutations use
the existing Chat contract. There is no parallel answer body store or SQL table.

`selectConversationRequestMessages` projects one selected answer per group and
excludes the entire group of the response being generated. The existing snapshot
reader, Rich request assembly, context preview, estimation and memory extraction
use this projection. Raw records remain available to sources, documents, task/run
recovery, diagnostics and portable backup. Actual usage across attempts is retained.
`selectConversationDisplayMessages` keeps the selected answer visible while a new
attempt streams; stopped/failed attempts remain addressable through attempt history.

The ordinary reply-start seam optionally forwards `answerVersionOf` as exact message
identity. This is a new response request under the existing admission, persistence
and execution barriers; it grants no continuation or tool-effect authority. Append
rechecks the last answer group after asynchronous stop. Only successful completion
adopts the new version. Selecting a completed version sends no request; later sends
use that selection. Older-turn retry explicitly creates a branch instead of trimming
the source conversation. Existing run approval/recovery keeps its exact run identity.

Current readers accept older records without version metadata. Current SQLite and
portable import readers validate non-dangling, same-group references and completed
selections. The provider-neutral conversation snapshot remains v3 because its output
is still a single transcript; no SQL migration is needed. Preservation and projection
by older builds that do not know these optional raw fields are not certified.

Exact conversation/message links resolve raw retained message identity into a
presentation preview. They do not change answerVersionSelections, captured
requests or execution authority. Only the explicit version-selection command
persists a completed answer choice. Documents includes its return intent; cold
source/document entry uses the existing exact-conversation reader rather than
loading an arbitrary recent-history page.

Assistant Runtime's bounded listRuns summary optionally includes agentName from
the run's captured definition. SQLite projects only that name and ownership fields;
it does not load prompts, results or a current editable definition for list display.
Bootstrap forwards the existing createdAt/id cursor through AgentTaskPort. Search
and status filters apply only to the loaded page, retain their presentation state,
and never dispatch or reconstruct a run.

Task detail surfaces confirmation, uncertain effects and failed operation receipts
before optional metadata. Agent-owned resume/approval stays on the Agent facade;
ordinary Chat records return to their exact conversation/response owner for those
commands. Navigation grants no execution authority. Missing responseMessageId
opens only the conversation, with a closed tasks return intent for cold entry.
Completed output still saves through the existing Documents use case.

Reading restoration caches only an ID and within-message offset for the retained
route lifetime. Hidden layout measurements do not replace that anchor. New links,
conversation changes and reader gestures supersede bounded scroll correction;
there is no durable transcript cache or replay capability.

Retained Web message and history lists suspend presentation rendering while their
owner is inactive, preventing display:none measurements from replacing their
visible layout. Composer, navigation controllers and domain executions remain
outside that boundary. FlashList retains a bounded offscreen pool; a linked
answer has a separate recycling type so a temporary theme remeasurement cannot
reuse its preview as another message. Native rendering is not suspended by this
Web adaptation. History search and scroll survive route return; an explicit
current-conversation action remains the only request to reveal that row.

ProviderModelBrowseScope retains query, supplier filter and page per connection
only for the current ProviderSettingsContent lifetime. It neither persists nor
shares credentials, configuration edits or parameter drafts. Closing a detail
sheet does not reset its browsing position; changed filters reset pagination and
removed suppliers / shorter catalogs correct the presentation state. Settings'
existing dirty, busy and revision ownership remains authoritative.

Documents' `readSavedDocumentAttachment` reads the exact committed document ID,
title, body, revision and update time through its existing repository. Core's
`SavedDocumentTextSnapshot` is the shared immutable value contract. Conversations'
`captureConversationTextAttachments` captures all selected handles before message
acceptance; Bootstrap binds that read to the existing message command. Capture
failure accepts no partial turn. Each message allows six documents and a total
of 48,000 UTF-16 units; oversized input is rejected without truncation. An unsent
handle is never a valid durable attachment. Historical readers consume only the
captured message value. SQLite, branches and portable decoding validate that
value; portable decoding strips unknown snapshot fields. Existing file payload
stripping remains in its owner. This adds optional message JSON values, with no
new table, draft store or retrieval permission.

Document bodies enter requests only through Conversations' text projection:
the plain snapshot parser, Bootstrap's Rich planning composition, and its workflow
reply-resolution composition. They are quoted reference material, not execution
authority. The persisted visible user text and run/request labels retain the
user's own text; the attachment reader and Diagnostics do not fetch a live document
when revisiting a historical request.

Source excerpt formatting accepts only a user's explicit contiguous selection
from the caller's already-read source scope, bounded at 4,000 UTF-16 units. It
records exact conversation, message, citation, section and saved-source timestamp
in the source link. Presentation appends through the existing draft owner: a
single mounted composer receives the addition; a cold route uses its serialized
draft persistence. Busy, ambiguous or oversized appends fail without replacing
text. Draft hydration waits for preceding mutations. No source fetch, request or
automatic navigation accompanies append. Excerpt links navigate inside the app;
section selection is limited to the original citation's document and cannot
redirect Knowledge to another document. Missing sections and changed source
revisions are disclosed; the sent excerpt stays immutable in message content.

Conversations owns the shared 50,000 UTF-16-unit send/save/append draft limit.
Saving oversized text rejects before mutation; failed writes roll back the cached
committed value. The existing Composer recovery cache keeps failed-save text and
attachments only for the current process, clears the text fallback after a
successful save, and follows the existing reset path. Oversized text is explicitly
marked unsaved and cannot be sent; browser unload protection remains active.
This does not add durable storage or change the draft schema, 24-record bound or
30-day retention. A process-local fallback is not a promise of restart recovery.

The same fallback cache now resides beside the presentation draft-appender bridge,
so a cold source action can distinguish the saved draft from a detached newer
unsaved value. It waits for earlier durable writes, rechecks the current mounted
owner, and rejects stale/ambiguous/reset ownership without appending to an old copy.
A matching saved fallback drops only its text override, retaining attachment identity.
Reset clears detached recovery even when no Composer is mounted. Read failure can
still hydrate this session-only recovery. Async save/remove completion may clear
dirty state only for the captured owner lifetime and edit revision; accepting one
turn cannot mark a newer draft saved. Domain remove rolls back cache after storage
failure. No second recovery cache or execution owner is added.

The existing Conversations draft envelope now accepts optional `documents`
reference metadata (`id`, `documentId`, `name`), bounded to six distinct saved
selections. Legacy text records remain readable. A document-only draft is valid;
explicit removal clears its selection, and a text-only append preserves it.
Normalization whitelists reference fields and never hydrates URI, binary payload
or a send-time body from the draft record. Writes validate before committing and
loads return copied reference arrays. The existing 24-record and 30-day limits
and reset participant remain authoritative. Actual document content is resolved
by the established Documents capture boundary on preview/send, so a deleted
reference blocks send while preserving the user's question and choices.

Composer persistence compares both text and reference identity before clearing
its dirty state, including externally supplied initial selections. Temporary
images/files and historical snapshots remain process-local and keep browser
unload protection; the UI explains that they must be reselected after reopening.
The current schema has an optional metadata extension, not a separate store.

Presentation transfers only the Composer when another conversation route takes
over, using the real navigation key and prior visible conversation identity.
Utilities retain the same input; execution observers stay with the existing
workspace. The three formerly local unsent-input states (choice, queue and draft
handoff) now share one process-only UI session per conversation so Home and detail
can hand them over. The session has no execution authority, durable queue or new
storage schema. A chosen queue dispatches only on an active matching conversation,
and claims the exact object once before invoking the existing message command.
Stop waits for durable cancellation and retains the original conversation identity.
Late effects and callbacks check the captured session generation; reset or committed
record removal cannot revive an old draft. The existing record persistence bridge
notifies removal observers only after successful delete/replace, so failed storage
does not retire unsent input. Selection/queue actions cannot overwrite another
pending input. Cancellation and failure hand content back to the existing Composer
persistence owner, waiting if a newer draft occupies the editor. The handoff is
consumed after that owner receives it, preventing replay when the route remounts.
Pending choices/queues remain process-only; the UI discloses that limit and Web
unload/update guards include them. No request runs merely because a route mounts.
The app navigation reads the existing active-stream projection through
`useGlobalGenerationStatus`; it does not maintain another generation store.
Background generation appears in the navigation control and its in-flow menu or
desktop rail. Opening that status uses the current page's leave boundary and
resolves the exact conversation ID against the real stack; a later, unrelated
chat must not become its return target. The previous absolute footer is removed
so document/editor actions remain reachable. Android system notifications keep
their existing independent lifecycle and settings.
Scroll corrections are bounded, owned and
cancelled on route changes or reading interactions. The FlashList 2.0.2 adapter
uses its public native scroll ref to avoid the library's post-unmount async
scrollToEnd callback; remove this compatibility path only after an updated library
and the far-jump/unmount browser regressions establish equivalent behavior.

Bootstrap's plain-chat factory takes an explicit responseMessageId, forwarded by
the presentation controller and the guarded pause/confirmation resume composition.
Only the admitted provider stream links a logical usage request through
Conversations' existing linkMessageUsageRequest. It preserves the captured routing
receipt and uses the previous request in that response as the continuation parent.
Provider retries and fallback attempts stay within the same logical request;
configuration edits and runtime construction do not create one. Usage detail
navigation uses each record's exact conversation/message identity, never a request
ID guess or a current provider name in place of its recorded name.

Providers' `providerSettingsEndpointOrigin` is the public host/port projection
for connection-list identity and search. It excludes userinfo, path, query and
fragment values without changing the request URL or editable configuration.
Environment navigation only restores routes through the existing leave boundary.
Routing flow and scene-review components render owner-projected configuration;
they cannot infer provider health, widen fallback consent or apply a template.

## Rules

Capability configuration pages register their existing draft and busy state with `SettingsEditBoundary` through `useSettingsDraft`. `SettingsTaskWorkspace` and global navigation use that boundary's leave operation; they do not maintain another draft or grant store. `SettingsCapabilityCard` and its optional actions are presentation only. Agent definition editing continues through `AgentDefinitionManagement` with the captured revision; MCP changes keep the captured server comparison and discovery remains an explicit integrations command. Search matches MCP name and endpoint origin without indexing the private path or query. Skill workflow approval and edit invalidation remain in Tasks' public policy; the UI displays its decoded definitions, declared scope and steps without treating the display as execution authorization.

Knowledge collection reading uses `KnowledgeLocalSourceReader.readLocalSource` with the exact document ID. The app route supplies the bootstrap binding; `KnowledgeDocumentScreen` owns only an abortable, focus-scoped read projection and route-lifetime reading positions. It does not manufacture a conversation, citation, original-file copy or execution grant. Missing, failed and non-ready documents remain distinguishable, and late reads cannot replace a newer identity. `ContextAssetCard` owns presentation and the displayed-record confirmation lifecycle; Knowledge retains revision comparisons, mutations, import cancellation and readback. Memory batch approval receives the filtered record snapshot, never a count as authorization.

The browser settings leave boundary remembers its existing Navigation API entry key while dirty. Returning from a reader or help page to that exact retained entry preserves the draft without prompting. Traversal past the entry and removal of the underlying editor still use the existing draft/revision/busy checks; a matching URL alone does not bypass protection.

`useBrowserLeaveGuard` now supplies that same browser traversal mechanism to settings and content reports. It only invokes the editing owner's leave operation; it neither owns nor persists a draft. The report screen retains its single local excerpt/reason/note and immutable prepared payload. `useContentReportLeave` checks the exact draft revision, cancels pending confirmation on unmount, and abandons a sending attempt only after explicit leave consent. Late receipts from abandoned attempts cannot alter a new editing session. Reporting still uses Conversations' existing prepare/submit contract and build-owned destination configuration, independently of provider credentials and routing.

The report route reads the addressed terminal assistant reply and distinguishes a failed storage read from a missing reply. Loaded conversations are complete snapshots, so a missing message is not resurrected from older persistence. A cold return uses the original conversation/message IDs. Help uses the real Expo application stack for chapter navigation; contents and close inspect only the contiguous help session, preserving any intervening editor and its local draft. Reading positions and search remain presentation state in the retained route, without a new durable history store.

Unavailable routes and document-library recovery share Presentation's `useRouteRecovery`: it reads the existing root navigation stack, dismisses to a retained destination, and replaces a dead route when no destination exists. It does not read domain records or infer execution permission. Document first-read retry remains scoped to the original controller identity and cancellation signal; missing records, unavailable source messages and failed reads stay distinct. System-intent normalization preserves encoded query values before Expo extraction while retaining legacy shortcut destinations. Settings section registration and keyboard reveal remain local presentation concerns; an unregistered location parameter cannot suppress keyboard avoidance.

Retained motion frames translate the owner's explicit hidden state to Web `inert` so keyboard focus cannot enter the hidden page while its draft stays mounted. Native accessibility flags retain their original meaning. `AppBackdrop` is a pointer-dismissal surface alongside an explicit close/cancel action; its Web responder surface cannot become a focus-trap destination. It invokes the same owner callback and never grants destructive consent. Decorative background motion and variation timers observe both AppState and route focus; paused artwork does not stop domain executions or discard retained inputs.

Maintenance pages use `useSettingsOperation` only for their existing command lifetime, pending-confirmation signal, synchronous serialization and presentation feedback. Import cancellation is passed through `PortableDataImportOptions.signal`; the view does not invent cancellation support for an already-started export. `PortableRestoreReview` renders the owner's categories, actions and dependency warnings without creating an independent conflict policy. Reset scope is based on the actual reset participants; retained usage history is explicitly disclosed.

Portable import recovery skips raw records, conversations and knowledge when the persisted source and target are identical. A selective document restore therefore does not rebuild unselected embeddings, and rollback does not overwrite later edits to unchanged categories. Changed participants retain their existing compare/write/readback and rollback contract; recovery formats and module ownership are unchanged. Update presentation continues to subscribe to the existing root delivery session; page state never grants installation authority.

1. Add an export to the owner's `index.ts` only when another module has a real consumer.
2. Import another module only through `@/modules/<owner>`; deep imports fail the architecture gate.
3. Keep concrete adapter construction in `bootstrap/` and reusable technical effects in `platform/`.
4. Keep domain/application code free of React, Expo, Zustand, HTTP, SQLite, and concrete adapters.
5. A compatibility layer must have an owner, replacement, focused test, and deletion condition next to its implementation.
6. Do not add prose-only contracts when executable types and behavior tests already define the rule.

- Provider `enabledModels` records explicit model choices: absent preserves existing catalogs; an empty list enables none. Discovery snapshots the prior selection before merging catalog results. Model selectors, access decisions, fallback candidates, metadata and selective model backup share this state. `providerModelSelection` validates saved IDs and resolves selected aliases for execution.


Providers exposes `selectProviderProbeCredential` for connection interface detection. It respects enabled/nonempty groups, saved or draft preference and credential ordering independently of model catalogs. Explicit groups suppress legacy-primary fallback. The settings editor supplies hydrated keys combined with current draft state, passes its cancellation signal to secure reads and probing, and rejects results if either the stored configuration or current draft changes. Detection stages protocol changes; Save remains the persistence boundary.

- Interface detection constructs candidates with the same model-list routing and authentication as persisted provider configurations. Native Anthropic and Google hosts probe their native adapter first; a name hint cannot overwrite a successfully detected incompatible protocol. Results include a normalized baseUrl for the editor draft, committed only on Save. Catalog envelopes and model identifiers are validated by adapter; provider-domain patterns match URL host boundaries only. Per-candidate deadlines cover response parsing, cancellation stops fallback, and requests reject redirects. Detection never sends generation payloads.
