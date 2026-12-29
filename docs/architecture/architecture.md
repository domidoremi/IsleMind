# IsleMind Architecture

**Status:** Active architectural source of truth.

[Documentation index](../README.md) · [Module public API](./module-public-api.md). This document owns durable rules, thresholds and unresolved architectural decisions.

**Platform:** Expo SDK, React Native, Expo Router, strict TypeScript, and Bun.

The [update-delivery boundary](#17-update-delivery) owns cumulative release notes,
quiet-time consent, installed identity, and the staged OTA/publishing scope.

**Product runtime:** Chat is the conversational and durable assistant execution entry. Documents is a supporting user-owned editor with explicitly requested, ephemeral model proposals, not another agent/task/effect mode. Obsolete product-mode metadata may be decoded only inside an owner-private migration reader and cannot select navigation, permission, or reply behavior. Agent workflows and Tavern workspaces are active domain capabilities inside Chat, not alternate product modes.

## 1. Objective

The architecture keeps product behavior inside explicit ownership boundaries without imposing framework ceremony on local helpers.

> A capability should be added inside one owning module, through an existing public API or one justified boundary contract, without editing unrelated stores, screens, or provider branches.

The target system must be:

- easy to change inside clear ownership boundaries;
- strict at untrusted, persistent, permission, and side-effect boundaries;
- simple inside a boundary, without ports or schemas for local helpers;
- recoverable and diagnosable for durable work;
- responsive on representative Android devices;
- explicit about temporary compatibility code and its deletion condition.

## 2. Non-Goals

- Replacing Expo, React Native, Expo Router, TypeScript, or Zustand without demonstrated product or engineering benefits that justify migration. Existing choices may be reconsidered when requirements or evidence change.
- Applying layered architecture to every UI helper.
- Creating a general event bus, service locator, decorator container, or permanent legacy facade.
- Adding a contract file when an inferred local type or direct function call is sufficient.
- Preserving removed writers, formats, routes, or names without executable compatibility evidence.
- Weakening permission, validation, cancellation, recovery, or network trust controls to reduce file count.

## 3. Target Shape

```mermaid
flowchart TB
  P["Presentation"] --> M["Module public APIs"]
  M --> D["Domain and application policy"]
  M --> O["Typed side-effect ports"]
  A["Platform adapters"] --> O
  B["Bootstrap composition"] --> P
  B --> M
  B --> A
```

```text
src/
  bootstrap/        composition, startup, restoration
  core/             shared pure contracts, IDs, errors, schemas
  modules/          business ownership
  platform/         reusable storage, native, network, telemetry effects
  presentation/     routes, screens, feature controllers, design system
```

Internal folders such as `domain/`, `application/`, `ports/`, and `adapters/` are created only when they contain meaningful separation. Empty-layer ceremony is forbidden.

## 4. Module Ownership

| Module | Owns | Excludes |
| --- | --- | --- |
| `conversations` | Conversation lifecycle, messages, drafts, projections | Provider protocol, tool execution, raw storage |
| `desktop-link` | Paired desktop identity, Bridge capability snapshots, remote draft/outbox application policy, remote command status and recovery policy | Local Chat journals, provider billing, transport/security adapters, concrete SQLite/Bridge effects, screen state |
| `documents` | User-owned editable Markdown, immutable captured origin, revision/review policy and persistence | Knowledge indexing, independent source authority, provider transport, tools/durable task execution |
| `workspaces` | Chat workspace authority, revision, review, writeback | Conversation persistence, provider protocol, task execution |
| `assistant-runtime` | Run lifecycle, streaming, cancellation, journals, recovery orchestration | Screen state, provider serialization, concrete storage |
| `providers` | Catalog, credentials policy, capability, routing, normalized stream, health and fallback | Chat UI, task policy, RAG policy |
| `knowledge` | Documents, memories, indexing, retrieval, citations, context candidates | Chat rendering, provider wire formats |
| `tasks` | Durable task state, permission, confirmation, idempotency, artifacts, task journal | Provider and Android implementations |
| `integrations` | Tool manifests and MCP, built-in, web, workspace, and Android protocol adapters | Permission decisions and task lifecycle |
| `data-management` | Portable export, import, reset, cancellation admission, refresh policy | Native picker/sharing, raw repositories, secrets |
| `settings` | Preferences and configuration use cases | Credential secret implementation |
| `diagnostics` | Redacted health, timeline, recovery, and performance projections | Secret or raw provider-payload retention |

The exact allowed entry points are listed in [module public API](./module-public-api.md).

## 5. Dependency Rules

1. New business behavior belongs in `src/modules/<owner>/`.
2. Shared pure primitives belong in `src/core/`; reusable effects belong in `src/platform/`.
3. `bootstrap/` is the only composition root and the only layer that creates concrete adapters.
4. Cross-module imports use only `@/modules/<owner>`. Deep and relative cross-module imports are forbidden.
5. Domain code imports only its own domain and `core`.
6. Application code does not import React, Expo, Zustand, HTTP, SQLite, or concrete adapters.
7. Presentation consumes module public APIs. It does not become persistence or execution authority.
8. Zustand stores hold UI projections and transient interaction state, not the sole durable copy of user work.
9. `src/services/` is compatibility-only. A retained service requires a target owner and deletion condition.
10. Value and type import cycles fail CI.

## 6. Contract Budget

Contracts exist only when at least one condition is true:

- data crosses a module, process, native, network, or persistence boundary;
- an untrusted input requires runtime validation;
- a durable record requires versioning or recovery semantics;
- an adapter must be substitutable in focused tests.

Contracts do not exist merely to rename a local object, mirror an implementation, preserve a deleted symbol, or create a one-consumer interface. Local helpers use direct calls and inferred types. Cross-module aliases and compatibility re-exports are deleted after consumers move.

Each public contract has one owner. The owner exports it from `index.ts`; consumers never import owner-private folders.

## 7. Runtime Model

```text
Conversation -> AssistantRun -> ContextSnapshot -> ProviderGateway
  -> StreamEvent sequence -> optional ToolExecution / TaskExecution
  -> RunJournal / TaskJournal -> durable records -> UI projection
```

| Contract | Responsibility |
| --- | --- |
| `AssistantRun` | Identity, state, timing, cancellation, terminal result |
| `ContextSnapshot` | Immutable attributable context |
| `ChatRequest` / `StreamEvent` | Provider-neutral request and stream |
| `ToolDefinition` / `ToolRequest` / `ToolResult` | Integration-neutral tool protocol |
| `RunEvent` | Ordered redacted run lifecycle |
| `TaskCommand` / `TaskEvent` | Durable side-effect and long-running work lifecycle |
| `Result<T, ErrorCode>` | Typed cross-boundary success or failure |

### Execution and context

- All I/O accepts `AbortSignal`. The runtime coordinates timeouts, retry admission, cancellation, cleanup and terminal projection; screens do not duplicate this authority.
- Streaming HTTP separates the header deadline from the open request lifetime. Expo's `AbortSignal.any` composes timeout and caller signals; clearing the header timer must leave caller cancellation attached without aborting siblings. The executor also cancels its acquired reader to settle pending reads, with idempotent cleanup. Reader cancellation alone need not close a blocked Android native socket. Normal terminal EOF retains its 50-ms native close grace.
- Provider protocols enter one Providers-owned gateway. Provider-native and MCP continuations preserve cancellation, task identity, terminal receipts, usage, trace and replay semantics.
- Provider HTTP requests never automatically follow redirects: both buffered and streaming calls use Expo fetch so the policy is enforceable on native as well as Web. Manual quota-query callers may inspect the original 3xx; credentials and prompt bodies must not be forwarded. Configure the final API URL directly if an endpoint redirects. `test:provider-transport-security` exercises loopback redirects, deadlines and cancellation without live credentials.
- Current Claude 5 request controls follow the [migration guide](https://platform.claude.com/docs/en/about-claude/models/migration-guide) and [structured-output contract](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) (checked 2026-09-22). Opus/Sonnet 5 use adaptive thinking, preserve `xhigh`, and map explicit `none` to `thinking.type=disabled`; Fable/Mythos remain always-on. Official Claude 5 JSON output uses `output_config.format` merged with effort, not a forced synthetic tool (rejected by Fable 5.1). It requires an explicit JSON schema; schema-free `json_object` fails locally. Older Claude and compatible proxies retain their existing tool-schema mapping. Catalog metadata and wire-level tests must change together; documentation checks are not live API certification.
- Claude Opus/Sonnet 4.6 offer `low`, `medium`, `high`, `max` and thinking-off, not `xhigh`, per the [effort contract](https://platform.claude.com/docs/en/build-with-claude/effort). The [Sonnet 4.6 model page](https://platform.claude.com/docs/en/models/sonnet-4-6/overview) specifies 128K synchronous output (checked 2026-09-23); the 300K batch-only beta is not a Chat limit. Default output remains 8192. Older saved `xhigh` values retain their existing `max` wire mapping rather than sending an unsupported value.
- Model availability evidence is not provider health, credential status, policy or network status. Unknown availability does not block execution or grant capabilities. Operational errors preserve trusted model state; retirement requires classified scoped lifecycle evidence, never a generic 404/410 or catalog omission. Existing failover policy ranks candidates before the existing candidate cap, with complete credential/protocol/endpoint route identity when resolved. The out-of-band actual execution target contract cannot itself commit a stream or become a second persisted Conversation preference.
- Each wire attempt awaits actual-target reporting before dispatch, including hidden executor fallback and WebSocket/HTTP paths. Observer failure is not a provider health failure or a retry opportunity. The runtime adapter forwards the target out-of-band and binds continuation state to its actual provider/upstream model. Hydrated credential provenance is explicit and removed alongside keys before provider metadata persistence; it is never reconstructed by comparing secrets.
- Conversation preference is the existing providerId/model/providerModelMode triple. Reading legacy unbound history never assigns a provider; full-save and first-reply barriers still govern dispatch. Explicit selections are manual and remember the versioned global pair in Settings, while inherited setup and temporary execution routing do not update that global memory. No cross-store atomicity is claimed. Conversations migration 3 preserves existing values and message bytes; snapshot v3 retains old readers, and portable payload v2 retains v1 import without changing the backup envelope.
- Settings owns at most 128 model favorites in its existing record, keyed by exact connection/requested-model IDs rather than labels or upstream targets. IDs retain case/Unicode code points and the existing 200-code-point validation bound. Explicit deletion prunes a connection's favorites; catalog omission alone preserves the preference. Current portable settings writers include an explicit empty collection so selective restore can clear it; legacy absence preserves the target. The Chat picker renders 24 models per page, shares local availability reads by upstream target in batches of four, and discards obsolete configuration/page results. These are host-verified work bounds, not native latency or resource certification; existing selection/dispatch policies and the serialized settings save prerequisite remain authoritative.
- Context assembly freezes attributable conversation, memory, knowledge, attachment and approved tool inputs before dispatch. Retrieval policy remains independent of provider wire formats.
- The Chat context inspector projects the latest captured plan without changing its time, connection, model, budget or source identities when current configuration changes. Source expansion pages captured metadata only. Provider input counters are separate diagnostics and require one exactly matching successful Chat attempt; absent or ambiguous attribution remains unknown.
- Draft context preview reads committed Composer state within the mounted workspace and reuses local planning/packing with runtime events disabled. Loaded messages, system instructions and draft text are its declared scope; retrieval, tool declarations and attachment bodies are determined at dispatch. Preview does not acquire sources, persist a run, modify settings or execute a tool/provider.

Saved model routing plans extend conversation preferences with a versioned reference snapshot. Core owns the pure schema; Settings owns editable templates; Providers admits only the chosen primary or exact configured backup; Conversations persists the selected copy. Editing a template does not retarget existing conversations. Diagnostics retains host-only plan attribution through source-bound continuation without granting another fallback.

### Agent task execution

**决策：聊天、助手任务和子任务共用一个执行内核。** 页面可以发出命令、观察执行和展示证据，不能自行恢复工作、授予工具权限或判定设备操作已生效。

例如，用户选取会议纪要，请助手整理截止日期，途中补充“只保留我负责的事项”。即使该助手平时能写文件，这次也只向所选模型发送任务和确认过的资料，不调用设备工具。离开页面再回来，用户可以核对文档标题和待处理的补充指令数量。只有用户主动保存，结果才进入文档库。若要创建日历事件，用户另开允许工具的任务；打开日历编辑页与日历中已存在该事件是两种不同的结果。

[Eta](https://github.com/Mangi-11/Eta) 提出的问题是移动助手如何使用个人资料和设备能力；[DSH Go](https://github.com/ccch1mneyyy/dsh-go) 提出的问题是长任务如何在移动端被观察和干预。IsleMind 以**单次执行**为授权单位。接入更多设备或执行环境时，仍要能回答四个问题：发出了哪一版资料、谁能做什么、从哪里继续、实际发生了什么。

```mermaid
flowchart LR
  D[本机提醒] -->|到期后手动载入| F[任务草稿]
  F -->|助手修订与可选文档修订| S[执行范围与输入核对]
  S -->|收窄的定义和请求| H[Assistant Runtime]
  C[聊天] -->|回复与补充| H
  H <-->|日志与检查点| DB[(SQLite)]
  H --> M[已绑定的模型]
  H -->|普通任务按策略准入| T[Tasks 工具会话]
  T --> E[操作回执]
  DB --> V[任务详情]
  E --> V
  V -->|用户主动保存| A[新文档]
```

#### 一次启动的四个约束

1. **先核对版本，再读取正文。** [启动端口](../../src/bootstrap/agentTaskRuntime.ts) 要求助手 ID 与预览修订号相符。选择器只把文档 ID、修订号、标题交给草稿。启动时从 Documents 重新读取已保存版本，变更、删除、空白或超过 48,000 字符均拒绝发送。输入指令限 32,000 字符。核对之后以捕获的内容为准；恢复时不读取新版替换旧版。
2. **权限只能收窄。** [纯策略](../../src/modules/assistant-runtime/application/agentTaskScope.ts) 同时用于预览和启动。普通任务仍受助手允许列表、模型能力证据、当前工具策略和确认约束；预览数量不是授权。显式“仅分析”或选择文档都把执行定义改为 `text_only`，清空工具、知识库和委派列表，子任务上限归零。启动和恢复不绑定工具会话或子助手解析器。独立评审与单助手要求冲突时阻止启动，不跳过评审、不把资料转给另一模型。
3. **请求与来源分离。** 任务使用新指令、助手说明和绑定技能的提示内容，不自动带入来源会话的旧消息或检索知识库。技能不能扩大权限。已选正文按引文格式进入根请求一次；[上下文清单](../../src/modules/knowledge/application/contextSnapshotAssembler.ts) 只保存带版本前缀的文档 ID 与修订号组合摘要、标题，不把附件当成模型引用。清单 ID 有长度上限，不能直接拼接两个最长 512 字符的标识。详情按会话和快照读取当时的标题。
4. **冻结实际执行范围。** Harness 保存收窄后的定义与请求，模型路由必须符合绑定；不修改助手模板。普通任务的子任务仅一层、同时至多 2 个、总计至多 6 个，使用父子权限交集、只读会话和根预算。恢复时重建允许的会话，不能因为模板后来扩权而增加权限。

仅分析限制的是应用执行能力。所选模型仍会收到全文，运行检查点也会保留可恢复的请求；这不是离线模式或零留存承诺。任务不通过压缩当前文档来强行适配小模型，仍需通过模型上下文和预算检查。

#### 控制命令按状态生效

| 用户操作 | 执行条件与结果 |
| --- | --- |
| 补充 | 聊天按当前会话、回复和活动流定位同一运行。输入框仅在无附件的普通回复、运行时可接收时提供此入口。运行中的根任务或可恢复的暂停任务可写入补充。确认等待、取消、精确摘要恢复、外部托管首轮等不接收。 |
| 排队 / 打断 | 排队是下一条独立消息，打断走原停止流程。补充失败保留草稿，不切换成另一种操作。 |
| 继续 | 用户选择的是特定暂停点。详情传递日志序号；组合层读取和内核准入都复核。若已出现另一暂停、指令或状态，旧命令不能继续新状态。审批仍需原确认标识。 |
| 载入提醒 | [Tasks](../../src/modules/tasks/application/agentTaskPlans.ts) 只保存来源、文字、到期时间和周期等提醒数据。前台显示到期或错过；手动载入空草稿后再启动。重复提醒按本地日历推进，不补执行，不保存授权或文档。 |

[内核](../../src/modules/assistant-runtime/runtime.ts) 在写日志前为并发补充分配不同 ID 并预留队列容量（每条至多 8,000 字符，同时待处理至多 64 条）。只有提交到检查点才返回接收成功。模型回合结束时先关闭接收窗口、等待已接受的写入，再决定是否继续；下一轮将补充并入请求和清空队列放在同一次检查点写入中。接收成功不等于模型已执行，也无法撤回已经发出的外部操作。

#### 运行进度与外部结果分别判断

- [历史列表](../../src/modules/assistant-runtime/adapters/sqliteAssistantRunStore.ts) 先按来源和状态筛选，再按创建时间与 ID 倒序取 50 条及一条翻页探针。文本只搜索本页摘要，不读取完整请求来实现全局搜索。查看详情和通知跳转均不触发执行。
- 运行时先持久化操作可能已经发出的状态，再进入工具；确定回执与后续请求一起保存。执行中的操作不显示故障警告。中断后若效果未知，要求人工核实，不自动重放。任务成功只表示执行结束，不能替代外部系统证明。
- [展示层](../../src/presentation/features/agents/agentRunPresentation.ts) 依据具体工具标识区分打开系统页面、已请求和实际回执。日历、待办、设置、安装器的页面交接及闹钟请求都不推断用户已完成操作；文件读写查看单独的效果记录。设备工具页只展示平台和当前策略，不代替系统授权。

#### 可重复验证与扩展边界

| 反例 | 应当观察到的行为 | 回归入口 |
| --- | --- | --- |
| 预览后替换助手或文档 | 不启动，不开启后台；评审冲突时甚至不读取文档 | [启动组合](../../src/bootstrap/agentTaskRuntime.test.ts) |
| 暂停后重开数据库，补充指令，再用旧界面恢复 | 旧序号失败；新序号只发送一次，仍没有工具 | [SQLite 生命周期](../../src/modules/assistant-runtime/adapters/sqliteHarnessLifecycle.test.ts) |
| 两条补充同时提交、较早暂停任务被大量成功记录挤出首页 | 指令顺序与 ID 可核对；状态筛选仍能找到旧任务 | 同上 |
| 输入比当前回复晚、草稿提交被拒绝 | 不误投新回复、不丢草稿 | [聊天控制](../../src/components/chat/chatStreamingIntentActions.test.ts)、[输入框](../../src/components/chat/Composer.draftSubmission.test.tsx) |
| 日历页面已打开，另有文件写入回执 | 交接与写入分开呈现 | [任务界面](../../src/presentation/features/agents/AgentTasksScreen.test.tsx) |

扩展设备工具时应先定义需要哪些权限、确认后可观察到什么、怎样核对未决结果。只有能取得权威的写入或查询回执，才新增“已生效”状态。后台无人值守调度、远程执行端和直接系统写入不属于当前能力；它们需要单独的授权失效、结果核对和设备验收设计。

### Conversation drafts and export

- **Continue in new chat** copies a terminal message prefix into an independent in-memory draft, not an AssistantRun fork. Conversations owns transcript/configuration copying; the Chat store selects drafts; presentation confirms and navigates. New message identities preserve text, terminal status, captured provider/model and citations, but exclude execution traces, pending confirmations, run/lifecycle identities and generation costs. Workspace/command bindings and conversation-scoped memory remain with the source. A sending/streaming message in the prefix blocks copying; later source work is neither stopped nor replayed.
- Creating/editing a draft neither saves it nor starts work. The first-reply persistence barrier saves the prefix and new turn before dispatch; attachment retention still applies. Selecting a saved conversation discards unsent drafts. Only a focused deep-link screen may select a conversation. Branch navigation preserves the Chat return intent; hidden screens must not discard the active draft.
- Markdown export is a presentation-owned snapshot, not a Conversation, TaskArtifact or saved document. Ordinary Copy remains unchanged. Export preserves per-message source order, literal/redacted titles, source kind and eligible explicit HTTP(S) links under the source-URL policy; it excludes source-body fetching, excerpts, sourceUri, document/chunk IDs, headings and execution traces. Source numbers are not verified answer bindings, and global Markdown definitions must not rebind another message's references.
- Source-bearing export requires disclosure/confirmation before clipboard or file effects. Clipboard failure cannot report success; unavailable/failed sharing reports clipboard-only success only after a successful copy. Sharing is not proof of an external save; temporary-file cleanup is best effort. The Expo Clipboard Web fallback must propagate the legacy copy command's Boolean result.
- Task artifacts are execution evidence/URIs; context artifacts are session-local; workspace review owns Tavern snapshots/private memory. The native workspace-file port has bounded namespaced CAS/receipt semantics, not a general document library or portable-document inclusion. Export grants no indexing, retention or writeback authority.

### Knowledge retrieval and model admission

- Knowledge owns lexical/vector fusion before local reranking. Raw negative BM25 remains SQLite-attributable; normalized relevance is higher-is-better. With vector candidates, shared and single-modality hits use 62% vector / 38% lexical weighting; a missing modality contributes zero. A wholly unavailable vector channel uses the FTS fallback scale. Scoring must preserve model-space identity, permission and source scope.
- BERT/WordPiece honors the catalogued cleaning, Chinese boundaries, accent/case normalization, literal specials, continuation prefix and word-length limits under `onnx-pipeline-v3`. Vector compatibility requires source and full model/preprocessing identity, not dimension alone. Keep incompatible valid vectors stored without comparison or relabelling; reindex from canonical text. Lexical/hash fallback cannot destroy a valid vector. An explicitly requested indexing model cannot be replaced by a catalogue fallback; read-only query fallback grants no write authority.
- Opt-in multilingual MiniLM uses the focused XLM-R Unigram tokenizer, `onnx-unigram-v1` and a 128-token limit. Precompiled charsmap, grapheme/scalar normalization, whitespace/Metaspace, literal specials and Float64 Viterbi follow the pinned Hugging Face Rust reference, not generic NFKC. `unicode-segmenter/grapheme` supplies boundaries; compact vocabulary lookup avoids an object trie or general SentencePiece interpreter.
- Multilingual MiniLM remains **EXPERIMENTAL / OPT-IN**. Cold admission has an unchanged ≤5,000 ms target, excluding download; first native embedding is a separate measurement. Automatic fallback never verifies or selects experimental models, even if downloaded or bundled; it uses a verified standard model or no local model. Explicit model-and-source selection is required.
- Tokenizer bounds are 32,768 raw / 65,536 normalized UTF-16 units, 262,144 vocabulary entries and 32 scalars per piece. Built-in JSON parsing processes at most 4,096 vocabulary entries per batch; normalization/Viterbi yield during long inputs. Malformed, unsupported or oversized input rejects rather than approximates. Preprocessing completes before native session allocation. One cancelled caller cannot poison shared initialization; retirement invalidates pending encoding admission. Native inference is not preemptible: late cancellation discards results and releases tensors/sessions only after settlement.
- `EmbeddingProvider.available({ signal })` is asynchronous admission, not a metadata getter. Query/index factories and direct embed admission propagate cancellation through catalogue/file verification. Cancellation rejects rather than becoming unavailable, fallback or diagnostic failure; a cancelled resolution cannot populate the successful-descriptor cache. Descriptor, shared tokenizer/session and result-cache lifetimes are separate. An outer abort race cannot replace cancellation of verification; no cross-provider trust cache or integrity bypass may hide admission cost.
- Android app-private file integrity streams full SHA-256 through `MessageDigest` using the ReactPackage/config-plugin boundary, not the JS/UI thread. Per-operation digest/cancellation identity, two workers, eight queued requests and 256 KiB buffers bound work. Canonical files/cache paths, opened regular-file size and complete byte count are checked; descriptors close before settlement. The adapter rechecks cancellation and digest/length. No file bytes cross the bridge, native failure cannot silently downgrade, and stat/mtime is not a trust cache. The bounded one-MiB Expo/JS fallback serves missing native support or other URI/platform paths. Admission, staged installation and cached APK verification share this adapter without new permissions.
- Android ONNX registration and binary selection are separate build obligations. `react-native.config.js` admits ORT's ReactPackage; the postinstall patch pins the native AAR to the installed JS version and selects exact CMake headers/libraries, never `latest.integration` or a stale cached runtime. Release fingerprints include both inputs. Package metadata is not proof of the loaded native version; inspect `OrtApi.version` for native evidence.
- Catalogue presence, functional availability and tokenizer fidelity are not production resource-budget or answer-quality certification. Explicit local evaluation, default model/assets and production admission are separate decisions. Performance or cancellation claims require evidence at the affected platform boundary.

### Source inspection and provider passages

- Knowledge's `KnowledgeLocalSourceReader`, lazily bound by `app/source.tsx`, owns read-only source verification; presentation never instantiates storage. Document and ordered retained chunks are read in one transaction. Memory requires its exact ID and local-user or requesting-conversation scope. Missing and out-of-scope are indistinguishable; an explicitly missing citation cannot fall back to another. Captured excerpts differ from saved text: local citations lack a canonical-source revision hash, so timestamps cannot establish revision equality. Only exact chunk identity identifies a retained cited section. Focus/identity changes cancel obsolete reads. No original-file reconstruction, extra retention, automatic URI fetch or retrieval/replay authority follows; safe HTTP(S) opening is explicit.
- Captured-source actions are bounded, title-based and do not read bodies when rendered/expanded. Selection passes exact conversation/message/citation identity, never an origin-URL override. The shared selector rejects missing, blank or duplicate citation IDs, including legacy default resolution. Memoization observes conversation identity and immutable citation-array updates. Lists can contain uncited retrieval or supplemental material; order, chunk indices and `[1]`/`[S1]` do not establish claim support. Titles are literal; captured references and verified support remain distinct.
- Providers owns request-scoped Google `generateContent` grounding collection. It selects the text parser's candidate, preserves cumulative raw chunk slots including unsupported entries, and never flattens part-local UTF-8 byte ranges into Chat offsets. JSON, buffered SSE and live SSE bind only exact retained passage text present in the final visible answer after thinking/tool-text filtering. Shared SSE framing supports optional spacing, multiline fields and EOF metadata. An unreadable grounding gap or changing candidate index invalidates the association map; title-only sources supply no stable association identity. The contract adds no inline markers, factuality verdict or Interactions API assumptions.
- Optional `providerSupport` uses core's validated `islemind.provider-citation-support.v1`: one Google snapshot, exact raw-UTF-8 answer SHA-256 and bounded provider-reported text/part/byte ranges. Bounds are 128 raw slots, 64 declarations, 16 source indices per declaration and 32,768 combined passage characters across sources; per source, 16 passages, 2,048 characters each and 8,192 combined. Answers over 262,144 characters retain no associations. Invalid, missing or over-budget evidence stays unknown; quotations are never clipped. Compute the answer digest lazily once per collection.
- Duplicate URLs merge same-answer passages. Continuations merge support only when other captured citation fields match, replacing with a later valid snapshot rather than accumulating history. Never rehash surviving old support onto new answer text. Conversations retains optional metadata in full-message JSON; legacy citations remain valid. The UI validates persisted/imported metadata, displays selectable literal passages with incomplete/not-fact-checked notices, and warns on answer mismatch. This is neither a source-content hash/body copy nor read/effect authority, automatic model input or certified inline binding.
- Web source preview is an immediate localized unsupported state: idle background, no skeleton/Refresh and no WebView shim initialization or mount. Safe original-link actions use the URL guard and Linking; rejected capability/opening attempts show failure feedback. No proxy, iframe, automatic fetch or new permission substitutes for missing preview support. Native preview retains loading, failure/retry and same-host/no-HTTPS-downgrade navigation.
- A reader attempt's React key comprises conversation ID, message ID, resolved citation ID, safe URL and explicit Refresh counter. Context/target changes or Refresh remount the reader; loading/failure state and callbacks belong to that instance, including A → B → A. The parent background uses the same reset identity. Title, excerpt, answer and provider-metadata changes alone do not restart previews. Component lifetime isolation does not establish native network teardown or source revision equality.

### Work-artifact protocol

- Work-artifact auditing structurally transforms supplied `content`; it neither generates the draft nor verifies semantics. Optional `sourceMessageId` is annotation, not lookup or role. Citation inputs accept supported string labels/reference objects; numeric indices reject at catalog admission. Parser and formatter share canonical section labels for localized roundtrips. Ordered action text does not become evidence by naming sources or decisions.
- For colon-labelled fields, heading length/classification applies to the label, not its body. Bare numbered headings require a complete canonical label, not a numbered inline item; explicit Markdown headings retain broader aliases. Same-version pure replay reconstructs arguments, not a versioned archive of the original derived artifact.
- Provider-native declarations preserve canonical JSON Schema. Google uses `FunctionDeclaration.parametersJsonSchema`, not the mutually exclusive typed OpenAPI-subset `parameters`, so array-valued `type` unions retain their meaning. Providers owns wire envelopes; catalog admission remains authoritative.
- Model-facing audit receipts are advisory: retain structural quality, outcome, counts and template diagnostics without turning opt-in human follow-up text into a new model task. Missing template categories are not automatically user requirements or missing facts. Feedback stays scoped to the requested deliverable, sources, constraints and recorded statuses; human follow-up and bounded trace metadata remain separate.
- Tool success, populated sections, workflow `acceptanceChecks` and source-use prompts do not certify task completion, claim support or authorization. Human-reviewed document revision remains separately controlled by the revision-fenced Documents owner. Evidence tooling is not a shipping inference runtime or an additional acceptance authority.

## 8. Permission And Trust

Task permission has one decision owner; this is not a claim that every direct interactive workflow has an established mapping to Tasks:

- Tasks decides permission, confirmation, limit, idempotency, and durable task admission.
- Integrations describes manifest risk and output boundaries and implements protocols; it cannot grant execution.
- Bootstrap binds only admitted capabilities to concrete ports.
- Presentation requests an action and renders the decision; it does not authorize.
- Historical product-mode data is audit or migration input only and cannot affect a decision.

Untrusted manifests, persisted rows, native results, tool arguments, URLs, paths, and network responses are validated and bounded. Unknown, malformed, stale, or incomplete authority fails closed.

Static metadata with no user-state access may run without a durable task only when it is explicitly classified as pure and still observes cancellation. **Reads of user data, mutations, external effects, and long-running work require task admission.** This retains the broad normative requirement; it is not a claim that implementation satisfies it. Model/tool-triggered operations are an unambiguously covered subset, not a replacement scope. How the separately documented direct interactive workflows satisfy this requirement is **not established**, as recorded below. This inventory neither narrows the rule nor creates exceptions nor verifies an authorization bypass. Existing checks must not be removed on the strength of this matrix.

Native and web capabilities are advertised only when every required concrete port is bound. A manifest alone never proves runtime availability.

Provider continuation serialization preserves protocol identity rather than matching tool names. Anthropic SSE thinking/signature deltas are assembled by response-local block index; complete signed, omitted-text and redacted blocks remain separate, and internal indexes are removed before completion/wire output. OpenAI Responses parallel calls match stable item/call IDs, with name-only repair limited to unambiguous legacy items. Gemini GenerateContent echoes a returned `FunctionCall.id` on its matching `FunctionResponse`, retaining thought signatures on their original function-call parts; locally synthesized IDs are not sent as server IDs. DeepSeek Flash/V4 exposes `low`, `high`, `max` plus thinking-off; saved `medium`/`xhigh` map to `high`. Available assistant `reasoning_content` is replayed even without a tool call on that message, as required when tools are enabled. These rules operate on admitted provider/model-bound continuation state, not diagnostic traces or permission to replay interrupted effects.

Rich and Plain completion bridges share `bootstrap/providerContinuationReplay.ts`. Signed thinking (including empty-text blocks), signatures, ciphertext and reasoning whitespace remain exact; display/log truncation is not applied to replay. Both bridges validate against the existing Core request bounds before emitting continuation or tool events. Oversized blocks, summaries, signatures or lists fail explicitly instead of silently sending a truncated prefix. Journals still retain only redacted lifecycle metadata; this does not expand persistent storage or authorize replay after restart.

Protocol references (checked 2026-09-23): [Anthropic thinking](https://platform.claude.com/docs/en/build-with-claude/thinking), [OpenAI reasoning context](https://developers.openai.com/api/docs/guides/reasoning#keeping-reasoning-items-in-context), [Gemini function IDs](https://ai.google.dev/api/generate-content#FunctionCall), [Gemini thought signatures](https://ai.google.dev/gemini-api/docs/thought-signatures), [DeepSeek thinking](https://api-docs.deepseek.com/guides/thinking_mode/).

Network adapters enforce public HTTPS, bounded redirects, bytes and time, structured parsing, and cancellation. A locally admitted native crawl does not fall through to a vendor after a local trust or fetch failure. Workspace paths stay inside durable namespaces with revision and idempotency checks.

<a id="policy-boundary-matrix"></a>
### Policy-boundary matrix

This matrix distinguishes required admission from existing caller checkpoints. A UI gesture, manifest, saved citation, provider response or successful write is not by itself authorization. “Unresolved” below means the broad task rule and the documented caller contract have not been reconciled by a policy decision; it must not be read as a task exemption. Module responsibilities appear in §4 and the public API; they do not assign organizational approval authority.

| Operation class / caller | Documented authorization or admission checkpoint | Policy-boundary owner | Task relationship and limit | Contract source |
| --- | --- | --- | --- | --- |
| Explicitly pure static metadata, no user-state access | Explicit pure classification; cancellation retained | Tasks admission; Integrations capability description | Only the already documented pure class may omit a durable task | §8 above; Public API: Model Operation Boundary |
| Model/tool-triggered reads, mutations, external effects, long-running operations | Permission, confirmation where required, limits and idempotency before admitted execution; concrete port required | Tasks decides; Integrations describes/executes; Assistant Runtime coordinates | Task admission required; manifests and model text cannot grant it | §7–8; Public API: Model Operation Boundary |
| Direct user Chat reply | Successful hydration/recovery and first-reply save barrier; Providers credential/access/capability/routing checks and exact fallback consent | Assistant Runtime, Conversations and Providers, each within its boundary | Tool/effect requests still require Tasks. Mapping of an ordinary interactive provider request to the broad long-running rule is unresolved | §7, §9; Public API: Current Product Contract |
| Interactive local-source inspection | Explicit exact reference; Knowledge rechecks current source/memory scope; missing and out-of-scope are indistinguishable | Knowledge read policy; Presentation only requests | Read-only caller contract is documented; broad task-rule mapping unresolved. It is not a model/tool read capability | §7 Source inspection; Public API: KnowledgeLocalSourceReader |
| Direct document Save/delete; adoption of a proposal | Explicit user action; opaque revision comparison; adoption changes only an unsaved draft, Save separately acknowledges retention | Documents | Revision validation does not itself grant permission; broad mutation-rule mapping unresolved | §9 Editable documents; Public API: Documents |
| Explicit document revision/model proposal | Chosen provider/model and destination; current source revalidation; credential/access/privacy/session policy; tools/search disabled | Documents review policy; Knowledge read scope; Providers dispatch policy | Ephemeral proposal, not a durable run or tool executor. Network dispatch is still an effect; broad task-rule mapping unresolved | §9 Editable documents; Public API: DocumentRevisionPort |
| Copy/export/share or explicit original-link opening | Source-bearing export disclosure/confirmation; explicit safe-URL activation; report failed clipboard/open effects honestly | Presentation export/action boundary; Knowledge source scope; platform adapter trust checks | No automatic source fetch or external-save acknowledgement. Broad external-effect rule mapping unresolved | §7 Conversation drafts and export / Source inspection; Public API: preview contract |
| Portable import/reset/recovery | Owner-coordinated plan, cancellation admission, strict decode and source/target snapshot fences | Data Management; each affected record owner | The snapshot documents these checkpoints, not a general task-admission exception or blanket deletion permission | §9; Public API: Data Management and Durable Recovery Boundary |
| Developer device collection / install / data deletion | Explicit authorization for the exact target, operation, package and affected data before device-scoped work; artifact checks are separate | Tooling caller must obtain authority; organizational policy approver Unknown | Device selection/default serial/physical connection is not consent. Runtime Tasks applicability is not established for developer tooling | §13; §13 verification requirements |

**Unresolved policy:** no recorded decision establishes how direct interactive operations satisfy the broad task-admission requirement. The current document-revision path validates source scope and the chosen target before calling its generation dependency; it does not admit a durable task. Existing callers are evidence of implementation, not an approved exception. An identified policy authority must decide the mapping before any change to these authorization boundaries.

## 9. Persistence And Recovery

Each durable record has one owning module, one repository port, strict decode validation and an explicit migration policy.

Providers owns `provider_model_scopes`, `provider_model_current` and `provider_model_observations` in the existing SQLite database (migration scope `provider-model-availability`, v1). Scope epochs fence configuration/credential invalidation; operation ordering is allocated before network work and seeded by SQL aggregates on restart. Conditional transactional writes make observations idempotent and prevent an older refresh from replacing newer model evidence. Operational failures do not advance decisive model-state ordering. Model history is SQL-filtered, aggregated and cursor-paged using timestamp/ID order plus an insertion high-water; retention deletes bounded batches without deleting current lifecycle proof. No history is hydrated at startup, no network runs in a transaction, and no worker/lease/snapshot subsystem or alternate database is introduced. Query/write/cleanup and normalized observation-byte budgets are explicit composition inputs, requiring calibration on the intended Android target rather than inference from host timings; calibration requires build-bound measurements on the intended target.

Chat admission evaluates the stored preference on each independent turn. Providers resolves eligibility through its existing credential, access, capability, health and failover authorities; unknown availability does not grant capabilities. Same-provider fallback can remain automatic; cross-provider fallback defaults to ephemeral, exact-candidate confirmation and re-reads configuration, credentials, policy and scope afterward. The admission result carries a request-local identity/epoch fence and whether the single fallback budget was consumed. Assistant Runtime saves the preference through the unchanged first-reply full-save barrier, then plans Rich/Plain requests against an ephemeral execution view. The existing executor remains the sole route-fallback executor and runs the full admission pipeline for its selected fallback, without replaying route-bound continuation state or switching after output. Plain Chat does not install the generic gateway's second fallback loop.

Secure-credential mutations fence the same scopes before verified writes/rollback; metadata configuration changes and portable restoration use that fence as well. Discovery, existing non-generating probes and actual Chat attempts feed classified evidence, never response bodies or credentials. Startup opens no history query. The availability profile retains 7 days/500 observations, pages 50 rows (100 maximum), and writes/cleans 8 rows per batch. Each normalized observation is limited to 8 KiB UTF-8; existing identifier and evidence allowlists still apply. Cleanup advances one bounded batch after a commit; age eligibility does not introduce a startup sweep or background worker. Discovery coverage and current lifecycle proof are not pruned with history.

Global proxy changes use the same epoch fence before new settings become dispatchable or durably saved. Failed invalidation prevents later settings snapshots from persisting the unsafe configuration until retry succeeds. The availability details route supplies only the bound public query/action port and explicit page budget to Presentation. It retains one SQL-filtered page, rejects stale filter results and separates offline/credential overlays from model availability. Selector previews remain credential-automatic: a negative scope cannot hide another available or unobserved credential alternative. Known blocked choices use the same availability predicate as runtime admission, which still revalidates every other policy before dispatch.

Discovery completeness requires a valid envelope, known coverage, exhausted documented pagination and no truncation ambiguity; operation scope and epoch must still match at commit. Capped credential/catalog projections are not completeness evidence. Native OpenAI/Anthropic access listings may establish scoped unavailability, never retirement; compatible/custom, Google-filtered, GitHub catalog and MiMo listings remain conservative. Offline, DNS/TLS, timeout, authentication, rate limits and provider outages only record operational observations. Missing models and empty catalogs do not fail credential/provider health. A listed catalog-only model may prove probe reachability while access remains unknown; neither probe nor availability grants capability support. One configured operation deadline covers discovery bodies and all pages, with caller cancellation retained after headers. No arbitrary refresh deadline or catalog ceiling is added.

### Storage and startup boundaries

- SQLite transactions use each provider's initialized private connection through the shared per-database operation queue, preventing unrelated adapter calls from joining asynchronous transactions. Native and Web use `withTransactionAsync`; the native exclusive helper creates another connection without inherited foreign-key settings. Transactions are required, never replaced by non-transactional writes. Failed connection initialization closes before retry.
- Native durability requires WAL with `synchronous=FULL`; verify effective settings on the target rather than inferring them from PRAGMA submission. Effect/journal receipts cannot trade per-commit synchronization for cache speed. The queue is process-local: SQLite governs external connections, while actual durability depends on the native filesystem/VFS and device.
- Web uses a dedicated SQLite worker and OPFS access-handle pool, not the native durability boundary. Preserve pathname/flag/digest headers and record effective journal/synchronization settings rather than assuming native WAL. Failed reads or hydration are not authoritative empty stores. Preserve pre-failure records/files; clearing, reseeding or replaying work cannot substitute for explaining a discontinuity.
- The Expo SQLite Web patch shares one initialization promise per worker and publishes only the complete SQLite API/persistent VFS/memory VFS tuple. Concurrent requests await that attempt. Failed pool acquisition drains pending opens and closes acquired handles; later failures close acquired VFS resources before clearing that exact promise, retaining the original error. Retry cannot reuse partially initialized state. Exclusive OPFS access requires other tabs to release handles; worker-close notification alone does not prove immediate release. This is initialization recovery, not multi-tab write coordination or run/task replay. Retire the patch only with equivalent upstream atomic initialization and cleanup.
- Chat hydration is a required startup prerequisite. Bootstrap drains initial Chat/settings loads, but rejected Chat loading blocks startup/Retry before recovery or Chat admission; settings remain optional. The Chat store coalesces one pending hydration attempt and releases it on settlement. Rejection settles `isLoading` without clearing records, drafts, selection, history cursor or unrelated errors. Coalescing is not a transactional refresh or a fence for arbitrary concurrent local mutations; successful normalization, paging, selection and background hydration retain their policies.
- Knowledge secondary-index invalidation is transactional with canonical chunk replacement/deletion and cache-provenance changes. Async commits must match captured sources; provider jobs also require exact current attempt identity. Cancellation/late completion cannot recreate removed jobs or overwrite newer ones. Cached text must match canonical content/provenance before reuse or persistence. Indexing cannot authorize provider replay.

| Data | Authority |
| --- | --- |
| Conversations and messages | Conversations repository |
| Editable documents and captured origin | Documents repository (`saved_documents`, `saved-documents/v1`) |
| Runs and run journal | Assistant Runtime repository |
| Tasks, task journal, artifacts | Tasks repository |
| Knowledge and memory | Knowledge repositories |
| Settings | Settings persistence |
| Provider metadata and credentials | Providers policy plus secure storage |
| Workspace revisions and receipts | Workspaces repository |

Secrets never enter portable payloads, ordinary logs, telemetry or UI state. Data Management and bootstrap coordinate export, import and reset through owners, not direct storage scans.

### Editable documents and source-backed revision

- Documents is a user-owned library, not another Chat/agent mode or durable task/effect entry. A blank draft or terminal nonempty assistant answer may seed an unsaved document; only explicit successful Save acknowledges retention. Editing does not rewrite Chat, and deleting Chat does not delete the document. Immutable optional origin captures answer, terminal status and bounded reference metadata/excerpts, never execution traces, source-body backups, permission or live source authority. Stopped/failed origin stays stopped/failed. Editing and valid reference structure do not certify content. Preview neither fetches images nor opens links; Copy excludes origin. No automatic indexing, model dispatch or execution occurs.
- The adapter uses the queued SQLite provider. Drafts detach/validate before persistence; save/delete compare opaque revisions to prevent stale overwrites or resurrection. Imported provenance requires primitive status/type strings, not coercible values. Atomic snapshot replacement accepts only recorded source/target states; idempotent rollback refuses newer-writer drift. Conflicted editors retain local drafts until explicit reload/discard or Save a copy; UI drafts are not durable acknowledgements.
- Saved-document v2 retains optional review context. The owner-private reader losslessly normalizes v1 rows/backups without eager rewriting; writers emit v2 so older binaries reject unsupported retained evidence instead of silently dropping it. The schema uses the existing table and migration ledger.
- `DocumentRevisionPort` owns bounded review/proposal policy; bootstrap binds live Chat lookup, Knowledge's read-only owner and the provider runtime. Captured references alone authorize no reads. Each explicit read rechecks the exact live terminal message/origin/citation, Knowledge scope and canonical ready source identity. Memory must be active, non-sensitive, unexpired and correctly scoped. The user inspects and separately includes retained text; selected snapshots are re-read/compared before dispatch. Changed sources require refresh/reselection, not silent byte substitution. Overlapping sections are not original-file or historical-version reconstruction.
- The user selects provider/model and sees destination/proxy before sending only title/body, instruction and selected source text, excluding captured origin and full Chat. Reject over 24,000 total input characters, 2,000 instruction characters or 12 distinct sources; apply the existing context estimator without silent truncation. Credential/access/privacy/session policy applies. `allowFallback: false` excludes provider/model/credential fallback, not same-target transport/protocol handling. Empty `fallbackProviders` alone does not redefine default fallback policy. Tools, search and remote compaction are disabled; partial, failed, cancelled or tool-call completion is not an accepted proposal.
- Proposals are complete Markdown bodies, ephemeral and explicitly unverified, never durable runs, replay instructions or success acknowledgements. Background/focus loss cancels reads/generation; late results are ignored. Draft, route or saved-object changes invalidate proposals. Acceptance rechecks durable revision and changes only the unsaved draft; separate Save owns persistence, conflicts and immutable origin. Exact edit applicability or human adoption does not certify source fidelity, instruction compliance or correction. Source labels describe request selection order, not original Chat citation positions or verified claim support.

### Retained review context and portable documents

- Ordinary acceptance retains no new source copy. A separately disclosed **Accept with review context** action attaches one detached accepted title/body, acceptance time and exact selected source text/identity/update-time/order to the unsaved draft. Revision-fenced Save commits body and context together. Bounds are 12 distinct sources, 24,000 combined source-title/text characters and a 24,000-character accepted body; no unbounded review history.
- Explicit replacement replaces prior review, not immutable Chat origin. Manual or ordinary AI edits preserve retained review and visibly distinguish changed title/body without reattributing sources. Removal requires confirmation and subsequent Save. Omitted repository `save.reviewContext` preserves context; `null` removes it.
- Optional retained copies remain inspectable after source/Chat deletion and travel in backups. They are unverified user-owned content, not live Knowledge, historical-file reconstruction, retrieval/effect authority or proof of correct citation. They are not automatically sent on later revisions, indexed, fetched, opened as links or included in Copy text.
- Portable `savedDocuments` is distinct from Knowledge's `context.documents`. The documents category participates in full/selective backups and reset. Bootstrap's seven-participant recovery envelope accepts the five- and six-participant envelopes. Selective import merges against the current participant snapshot; explicit full snapshots replace the collection, while legacy absence preserves it. Each imported record receives a fresh opaque revision to fence open editors. Backups include captured text/excerpts; body-only Copy does not.

### Durable formats and migrations

- Product and new `AssistantRun` rows are Chat-only. Conversations use SQLite and the active-conversation record; workspaces use native SQLite or browser v2 storage. Portable recovery uses its canonical envelope key and the native large-value blob store where required. Unsupported writers and removed formats are not restored to satisfy stale fixtures.
- Migration identity is `(scope, version)`, not display name. Knowledge records own `knowledge/v3` and later migrations; replay snapshots own `knowledge-rag-replay/v1`. Only a legacy `knowledge/v3` marker named `knowledge-rag-replay-snapshots` admits canonical base repair under `knowledge-records-repair/v3`, before FTS v4. Preserve that marker and replay rows. Healthy databases must not rerun v3 conversion or rewrite explicit memory scopes; reconstruction is idempotent and uses no second migration ledger/public recovery API.
- Native SQLite checkpointing must reject obsolete WAL salt after acquiring read-lock 0, before copying frames or advancing backfill. `patches/expo-sqlite@57.0.3.patch` supplies the focused WAL-reset backport for vendored SQLite 3.50.3, not a full-version upgrade. Bun `patchedDependencies`, package/lock/patch and `expo.autolinking.android.buildFromSource: ["expo-sqlite"]` must agree so a prebuilt AAR cannot bypass patched C source. Release fingerprints include the patch; Expo symbols, schemas and transaction/recovery policy retain their contracts. Retire the backport/source-build requirement only when a compatible shipped artifact demonstrably provides the fix and no other requirement needs the override; a version string is insufficient.
- Web remote-compaction continuation uses the real Expo SQLite/OPFS adapter, not the no-op fallback. Atomic writes share the per-database queue; identity includes conversation, provider, model and response, preventing cross-scope replacement. Reuse requires a valid completed strategy/capability envelope and bounded fragment identities. Corrupt/legacy-incompatible states are not reused; failed writes preserve the prior acknowledged state. Reads/writes emit allowlisted `context.compact.decided` storage diagnostics on failure, and Settings always exposes the browser-local/private-mode limitation. Remote compaction success is separate from persistence success. Browser eviction/clearing is not recoverable application durability.

<a id="version-namespaces"></a>
### Version namespaces and compatibility

Versions below identify different contracts already described in §7/§9 and [the public API](./module-public-api.md). Equality of numeric suffixes implies no relationship. A migration marker, serialized record, snapshot and outer envelope must never be relabelled to make their numbers agree. Participant counts, opaque revisions, app versions and build codes are not schema versions. Reader/writer compatibility is owned by each format, not by shared version numbering.

| Namespace | Documented version / identity | Meaning and supported boundary |
| --- | --- | --- |
| SQLite migration ledger | `(scope, version)`; Conversations 3; `provider-model-availability` v1; `saved-documents/v1`; Assistant Runtime 10/11 | Owner-scoped database evolution, not the serialized object version. Assistant Runtime 10 adds the response-message lookup; 11 adds route details. |
| Knowledge migration scopes | `knowledge/v3`, FTS v4; `knowledge-rag-replay/v1`; narrow `knowledge-records-repair/v3` | Distinct scoped histories; only the named legacy marker admits repair. No cross-scope version comparison. |
| Saved-document serialized row / portable record | v2 writer; owner-private v1 reader | Optional review context survives lossless decode; older binaries reject v2 rather than strip evidence. Table migration identity remains separate. |
| Conversation snapshot | `islemind.conversation-snapshot.v3`; v2/v1/unversioned readers | Snapshot encoding of a Conversation, not migration 3 or the whole backup. |
| Portable payload | Writer 2; reader 1/2 | Data Management's inner data format; unsupported versions cannot begin import. |
| Backup / recovery envelope | Backup wrapper 2; bootstrap accepts the documented five-/six-/seven-participant envelopes | The participant count is not a new envelope version. No additional transport version is established by these counts. |
| AssistantRun serialized schema | v4 | Validated captured request/handoff and durable evidence; not migration 4 or replay permission. |
| In-flight run snapshot/segments | Predecessor-checked v2 header; barrier materializes ordinary v1 snapshot | Storage reconstruction format, not AssistantRun schema v4. Unsupported/incomplete rows are decode-only/no-replay. |
| Browser workspace storage | v2 | Workspaces-local format, not the portable payload or backup envelope. Additional compatibility guarantees are not documented here. |
| Versioned metadata | `islemind.global-model-preference.v1`, `islemind.assistant-run-route-details.v1`, `islemind.message-protocol.v1`, `islemind.provider-citation-support.v1` | Independently validated preference, route, message and citation contracts. Missing historical metadata stays unknown; no inferred authority. |
| Model/preprocessing identity | `onnx-pipeline-v3`, `onnx-unigram-v1` | Embedding-space compatibility, not DB migrations. Equal dimensions or version suffixes cannot authorize relabelling vectors. |
| Release source snapshot | Versioned source-input and APK binding in `scripts/release-freshness-contract.js` | §13 owns the contract; the executable reader owns accepted versions. Missing, unsupported or mismatched bindings fail closed. |
| External protocol / transport negotiation | [the dated MCP review](../technology-radar.md#4-mcp-evolution-and-legacy-retirement--observe) names `2026-07-28` and retained `2025-03-26` compatibility | Protocol dates are neither app versions nor local payload/envelope versions. Constant agreement is not protocol conformance or current server acceptance. |

<a id="data-lifecycle"></a>
### Data lifecycle and deletion reference

Each data category follows its owning module’s contract. **Unknown** means the reviewed documentation supplies no retention duration, deletion cascade or protection guarantee. It is not permission for indefinite retention and not a promise of secure erasure.

| Data category | Storage / authority | Retention and deletion semantics documented here | Independent copies and user-visible consequence |
| --- | --- | --- | --- |
| Conversations/messages and drafts | Conversations repository in SQLite; UI drafts/projections are separate | Only acknowledged saves are durable. Unsent branch drafts can be discarded by saved-conversation selection. General saved-history retention duration and deletion cascades: Unknown. | A branch is independent. Deleting source Chat does not delete saved Documents, their origin/review copies, exports or provider copies. |
| Editable documents, captured origin and review context | Documents repository, `saved_documents`; unsaved editor state is not retention | Explicit Save and revision-fenced delete. Review-context removal requires confirmation and Save; omitted context preserves it, `null` removes it. Retention duration: Unknown. | Origin and explicitly retained review text can outlive Chat/Knowledge. Backups include these copies; ordinary Copy is body-only. Source deletion is not deletion of these copies. |
| Knowledge documents/chunks, indexes, jobs and query caches | Knowledge repositories and derivative indexes | Canonical replacement/deletion invalidates dependent vectors/jobs/cache in the same transaction; late work may not recreate removed state. General retention: Unknown. | Saved Documents, captured citations, exports, summaries and provider copies are not this index. Canonical deletion is not universal semantic forgetting. |
| Reviewed memories | Knowledge repositories; exact user/conversation scope | Active/non-sensitive/unexpired scope gates documented reads; correction, expiry and deletion are distinct. Global retention duration: Unknown. | Deleting a memory cannot establish deletion from prior messages, summaries, retained review text, exports or later re-extraction. |
| Runs, task journals, task artifacts and workspace receipts | Assistant Runtime, Tasks and Workspaces repositories | Durable acknowledgement, cancellation and replay fences apply. A general journal/artifact purge schedule and URI-target erasure guarantee are Unknown. | An artifact URI is not proof its bytes are still available; evidence is not effect/replay authority. Workspace files are not the saved-document library. |
| Session context artifacts and model proposals | Session-local context; ephemeral Documents proposals | Context artifacts are bounded/evictable, not restart-durable; proposals are invalidated/cancelled by documented lifecycle changes. | A pointer does not guarantee recovery. Explicit document retention is a separate copy and action. |
| Provider model observations and lifecycle proof | Providers' SQLite tables | The §9 availability profile bounds observation age/count and batches; pruning history does not prune current lifecycle proof. | Diagnostics and availability records contain allowlisted evidence, not response bodies or credentials. |
| Settings, provider metadata and credentials | Settings/Providers persistence; secrets through secure-storage owner | Credential/config changes fence availability scope. General preferences/credential retention, browser secret protection and key-loss recovery: Unknown in this snapshot. | Secrets must not enter portable payloads, ordinary logs, telemetry or UI state. Secure credential storage is not whole-database encryption. |
| Remote-compaction continuation | Native owner storage or Web SQLite/OPFS, scope-bound to conversation/provider/model/response | Atomic replacement and validation; corrupt/incompatible state is not reused. Browser storage removal cannot be repaired by replaying provider work. Retention duration: Unknown. | Successful remote compaction and acknowledged local persistence are separate; this is not provider-side deletion. |
| Exports, backups and temporary sharing files | User-selected clipboard/file destinations; Data Management payload/envelope; temporary sharing file | Export disclosure and owner-coordinated reset/import; temporary cleanup is best effort. Removal of external exports/backups and their retention: Unknown. | Resetting local categories cannot promise erasure of separately retained clipboard/files, device/OS backups or recipient copies. Sharing does not prove an external save. |
| External provider / service copies | Outside local owner storage | Provider retention, caches, logging, deletion and license/consent decisions require separate evidence; Unknown here. | Local-first storage does not mean offline generation or that local deletion erases remote copies. |

**Protection boundary:** app-private storage, credential protection, redacted diagnostics, atomic writes and hardware durability are different properties. No whole-DB encryption, secure erase, cross-provider deletion or legal clearance is established by this inventory. The historical concerns and still-missing decisions are tracked in [the privacy/licensing decisions](../technology-radar.md#privacy-licensing-disposition). Do not implement new retention/deletion behavior merely to fill an Unknown cell.

<a id="recovery-matrix"></a>
### Recovery and compatibility matrix

| Failure / transition | Durable versus unsaved state | Documented retry / recovery boundary | Actions that must not be replayed / limits |
| --- | --- | --- | --- |
| Startup or Chat hydration read failure | Failed read is not an authoritative empty database; retain existing records, selection and drafts | Block Chat admission; existing startup Retry after prerequisites; settings failure remains optional | Do not clear/reseed or dispatch Chat past a failed required read |
| Interrupted stream/write or process death | Generated/buffered/queued text is not durability-acknowledged text; terminal run and message projection are separate commits | Reconcile journals and project authoritative output with live/cancelled-state rechecks and awaited persistence | No blind provider/tool replay; unmatched continuations are new-turn-only |
| Unknown write/cleanup/commit effect | Neither success nor absence of an external effect may be inferred | Fence for explicit retry, repair or quarantine; re-read durable disposition where supported | Do not repeat an uncertain external effect or overwrite a recovered winner |
| Interrupted cancellation/task confirmation | Only acknowledged cancellation is durable authority; queued tasks stay queued | Recover cancellation before interrupted disposition; interrupted confirmation expires | Expired confirmation is not renewed consent; unknown in-flight effects fail interrupted without replay |
| Document save/delete or stale revision conflict | Preserve local unsaved text, do not treat it as saved | Revision-fenced Save/delete; explicit Reload/discard or Save a copy | No stale overwrite, resurrection or automatic adoption of an old proposal |
| Portable import conflict / interrupted replacement | Only recorded source/target snapshots admit atomic replacement; fresh imported revisions fence editors | Owner-coordinated recovery; rollback refuses newer-writer drift; legacy absence preserves the collection | No direct storage scan, silent merge over a newer writer or replay of imported effects |
| Browser storage loss / unavailable OPFS | In-memory projections and persistence grants do not establish readable acknowledged rows | Preserve available pre-failure evidence; release competing handles before initialization Retry; independent backup restoration is a distinct user action | Do not call clearing/reseeding/replaying a durability recovery; lost bytes are not established recoverable |
| Unsaved branch/editor or failed sharing | Draft/adopted proposal/clipboard/file-share state is not an acknowledged saved record | First-reply save barrier or explicit document Save; report actual clipboard/share outcome | Do not claim external retention from successful UI navigation or share invocation |
| Unsupported versions / malformed rows | Unknown future metadata stays unknown, not rewritten into a known version | Apply only the documented owner-private readers in the version matrix; reject unsupported import before mutation | Decode-only historical run evidence never grants replay; older document readers must not strip v2 context |
| Missing/corrupt compaction continuation | Remote success does not establish a reusable local continuation | Validate scoped completed envelope; failed writes preserve previous acknowledgement; safe fallback only within existing caller policy | No cross-conversation/provider/model reuse or automatic replay of prior remote work |

These rules describe required/documented behavior, not newly executed failure campaigns. Platform evidence and remaining gaps are linked from the [qualification reference](#qualification-reference).

### Run journals, barriers and recovery

`AssistantRun` schema v4 persists the exact captured handoff atomically with `run.created` as strictly validated durable evidence only; it does not grant recovery authority.

- Actual targets arrive through the awaited out-of-band Providers observer, not stream events or preferred Conversation values. Assistant Runtime migration 11 adds nullable versioned route details to existing runs. Attempt selection is journaled before dispatch; retained text/tool-call output atomically selects the run's producing provider/model/details. A later empty attempt cannot relabel earlier output. Rich and Plain project only provider/model and versioned protocol onto messages, never credential or configuration identity. Legacy missing details remain unknown; unknown future metadata is rejected without rewriting it. The immutable original request remains hash-validated even when the actual producing route differs.
- Rich and Plain Chat store the same final canonical `ChatRequest`, versioned capability revision, stable request hash and bounded context receipt. The legacy redacted activity-request shape is decode-only, with no runtime/public writer. Rich text, citation, tool-call, usage and bounded trace-lifecycle markers are journaled as `stream.event` before terminal completion; trace content/metadata remain excluded. Diagnostic evidence is not replay authority.
- In-flight visible output uses ordered JSON delta segments behind a predecessor-checked v2 header. Selection, cancellation, effect and terminal barriers atomically materialize the ordinary v1 snapshot and clear segments. Coalescing is bounded to 256 events / 1 MiB; overflow aborts activity rather than dropping evidence. Distinguish generated, buffered, queued, persisted, durability-acknowledged and terminal state; acknowledged durable output must not be lost.
- Nested Rich provider turns persist bounded started/completed continuation identities. Restart attaches unmatched identities to interrupted failure with `resume: new-turn-only`, terminalizes safely and never replays provider requests or tool effects. Unsupported/incomplete rows are terminal decode-only no-replay inputs. Recovery does not infer effect authority unless an awaited durable final-output/success barrier exists.
- Recovery never assumes an external effect occurred. Unknown cleanup/commit state is fenced for explicit retry, repair or quarantine. Concurrent callers are idempotent: stale terminal writes re-read durable disposition without replaying or overwriting already recovered runs. Genuine read/write failures stay retryable failures, not fabricated success.
- Acknowledged `cancellationRequestedAt` survives process death and terminalizes run/task recovery as cancelled, not interrupted/failed. Queued tasks remain queued; interrupted confirmation expires; unknown in-flight effects fail interrupted without replay. Competing writes re-read durable terminal disposition.
- The provider callback bridge rejects pre-cancelled dispatch and fences text, trace, citation and completion callbacks after cancellation or transport termination. Already accepted buffers are flushed; aborted/failed dispatch releases its matching active stream without clearing a newer reply. Presentation send promises must reject unaccepted sends (including a newly acquired conversation lock), so Composer restores rather than clears the unsent draft.
- Startup requires Chat hydration, then run recovery, workflow checkpoint reconciliation, workspace receipt reconciliation and task recovery before Chat admission. Hydration or run/task recovery failure blocks through startup Retry. Active registries are runtime-instance-local, not cross-instance liveness oracles. Later recovery cannot compensate for failed projection loading; AppState background/resume notifications cannot guarantee execution or a final flush before OS process death.
- Terminal run persistence and message projection are separate commits. Succeeded runs are absent from `listRecoverable`; orphan reconstruction also needs Assistant Runtime's read-only `getLatestForResponseMessage(conversationId, responseMessageId)`, bounded by the response-message index (migration v10). Bootstrap exposes the binding; presentation neither opens SQLite nor resumes effects. After awaits, recheck live/cancelled/terminal state, project authoritative output only onto orphaned sending/streaming placeholders, and await message persistence. Missing owners use orphan cancellation; unavailable owner reads do not. Cancelled messages cannot be reinterpreted as successes.

## 10. Presentation And Mobile Quality

### Settings editing and offline help

Scene plans use Core's pure versioned data contracts and Settings' existing record/save queue, bounded to 50 templates. Only optional model/routing references, skill variables, prompt, resource choices, context threshold and declaration mode are saved. Omitted fields keep the target conversation's value; explicit resource empty lists mean none; context/declaration null restores global inheritance. Credentials, global switches, permission decisions, historical messages and run state are excluded. Applied routes and configuration are independent copies; last-applied provenance is never a live association.

Conversations owns skill composition, preference projection, semantic revision comparison and lock-protected application. Its generation-preference normalizer reconciles legacy finite values with the store's hydrated representation before canonical compare-and-set. The existing persistence queue rereads the durable record after prior saves/deletes and copies only scene configuration into it, preserving canonical messages and metadata. A new scene target is an unsent draft and stays out of history until the original first-send save barrier. Pre-commit cancellation rejects; a durable committed result is published even if cancellation arrives after the save.

The optional `islemind.conversation-resource-scope.v1` record gives tools and knowledge independent selected/none scopes. Legacy empty arrays without this record keep their existing unrestricted meaning. Integrations narrows the frozen, admitted formal operation catalog and MCP context; none admits no formal tool session. Knowledge uses exact IDs, resolving unique exact legacy titles locally, and none excludes knowledge retrieval and formal RAG. Unknown or ambiguous selected references never broaden a scope. Later explicit skill/resource edits update existing scope markers. Provider built-in search and memory retain their own context preferences.

Bootstrap's scene preview port reads local owner catalogs and model access metadata, with no credential hydration, remote discovery, provider probe or execution. Core's `snapshotPlainData` recursively freezes the preview; an internal WeakMap binds the exact reviewed object and patch. Application rechecks template/environment/reference fingerprints, conversation revision, busy state and canonical persistence before publishing. The shared scene workspace owns drafts, three editor sections, target selection, visible before/after values and conflict/retry feedback; it introduces no storage or execution authority. Five themes retain the same controlled editor subtree.

- `settingsRegistry.ts` owns navigation IDs, categories, aliases and help topics, not defaults or user data. Old settings routes remain valid. Search is isolated from Store subscribers and debounced; results do not mount editors.
- `SettingsEditBoundary` coordinates explicit navigation, native removal/back and Web unload. A busy save blocks departure. Confirmed discard clears parent-owned drafts even if a route remains mounted. Drafts never enter Store, URL, logs or persistent caches; process-death recovery is not promised.
- API, MCP, Skill and advanced text fields explicitly save. `SettingsFieldSession` retains governance text drafts outside conditional sections. Check the current committed value before applying a draft, use the existing persistence queue, and announce Saved only after it completes. Failed writes retain input; committed memory and durable storage are distinct, and secure-store multi-key writes are not transactional.
- Usage pricing edits are local sessions too: sheet dismissal and route departure share the draft boundary, while explicit Cancel discards. Failed saves retain input; busy saves disable edits and duplicate submission. Existing overrides carry a source revision, compared and written within the existing SQLite transaction so a restored or concurrently edited price is not overwritten by a stale draft. This adds no schema migration and does not change billing or rate validation.
- Provider batch imports retain their attempt identity in the editor until persistence finishes. A retry after publication only flushes current configuration, never reimports or restores a stale snapshot; the UI explains that closing does not undo already applied data. Failed provider metadata writes remain retryable in the existing queue, with newer snapshots taking precedence. Discard invalidates pending clipboard/file reads and clears the local credential text.
- Reversible preferences use field-scoped undo revisions. Later edits, including value changes away and back, must not be overwritten. Permissions, imports and deletion have no generic undo. Sliders preview locally and commit on release, not each frame.
- The contextual guide is a full-screen reading layer owned by its editor. Opening it dismisses the keyboard without submitting forms. Closing restores the activating button, not input focus or an outer wrapper: capture the press event's `currentTarget` during dispatch. Web uses that control's focus; Android's `AndroidAccessibilityFocus` bridge waits for its native window to regain focus before requesting accessibility focus, without opening an IME. Reopening, owner unmount, native detachment and bridge invalidation cancel pending restoration. This requires a rebuilt native host; older hosts fall back to React Native's accessibility event and do not establish reliable Android modal return focus. `/help` and `/help/[slug]` reuse the reader independently. Markdown under `docs/user-guide` is the single source; see the documentation index for fingerprint review and CI generation rules.
- Field location waits for page focus, transition and measured layout, including native appearance for an initial route at stack index zero. Anchor restoration and search use the same content-height readiness check, preventing scroll clamping against the previous layout. Request identity, layout revision, leaving, unmounting or user dragging invalidates stale callbacks. Font/width changes use a visible anchor and relative offset; unchanged layouts are not forcibly restored. Native focus, keyboard, large-text and performance claims require platform evidence, not typechecking alone.
- Settings page frames reveal the currently focused native input using its measured window bounds and the current keyboard frame. Theme, viewport and content reflow recheck visibility; Android reserves scroll space while the keyboard is visible. Dragging, losing input/page focus, a newer layout or unmounting rejects pending measurements. This is presentation scroll behavior and does not submit, restore or persist a draft.
- Shared workspace choices use roving `tabIndex` only on Web. React Native maps `tabIndex=-1` to a nonfocusable view and removes Android's accessibility click action; enabled native tabs and radio choices must retain their native focus and click semantics. Disabled choices still block changes.
- Android dynamic-font retention requires both `plugins/android-font-scale` and the pinned React Native 0.86.3 patch. The Activity handles `fontScale`, updates DeviceInfo/display metrics and remeasures the existing Fabric root even behind a full-screen guide; it does not remount editors or serialize drafts. The backport of [React Native #57246](https://github.com/facebook/react-native/pull/57246) invalidates measurable Yoga nodes on every layout commit, with font-only root invalidation as well. Manifest/Activity handling alone leaves stale text measurements and must not be used without the C++ fix.
- Preference columns use measured content width divided by the current font scale, not window width: safe areas, parent max-width and padding reduce the actual space available. Until the first layout they stay in one column, without remounting draft owners. A 200% landscape clipping regression was reproduced and fixed on the isolated arm64 QA package on M2007J3SC (Android 31).
- Isolated Android 35 x86_64 testing covers foreground and background/resume 100% ↔ 200% changes while a guide is open, matching cold-start label dimensions. Authorized Android 31 arm64 testing additionally covers dynamic guide text resizing, drafts across guide open/close, rotation and same-process background return, and a closed IME on return. TalkBack 12 keyboard navigation returned visible accessibility focus to Help after closing the guide; full touch gestures and TTS were not certified. These tests do not establish process-death, multi-OEM, sustained background/power or iOS behavior. `LayoutMetrics` changes ABI: rebuild RN and its native consumers, never pair patched headers with an old native host. The plugin selects Android source builds and disables iOS precompiled RN/Expo modules for the same ABI reason; iOS compilation/runtime still requires macOS validation. See [native build requirements](../release/google-play.md#动态字号修复的原生构建要求).

Presentation owns routing, screens, feature controllers, localization binding, and reusable visual components. Domain and application layers emit stable codes and parameters, not translated strings.

The design system owns semantic typography, color, spacing, radius, border, shadow, icon, control, feedback, loading, empty, and error primitives. Feature screens do not create parallel token systems.

Animal Island UI is supplied by the sibling `animal-island-ui-rn` workspace (`../animal-island-ui`, branch `rn`), not an app-owned RN port. The fork owns generic rendering, assets and native fixes; IsleMind owns settings, semantic role projection, localization and business adapters. Metro shares host runtimes and watches the fork source. See [UI integration](../../src/components/ui/isle/README.md) for installation and CI/EAS boundaries. Release freshness snapshots include the fork sources.

Explicit appearance selections use `useThemeSelection` and the fork's root `ThemeTransitionProvider`: a browser snapshot ripple or native-driver cover/reveal keeps the live application tree mounted. Rapid family/mode/accent requests preserve each mutation in order; selecting the current value is a no-op. The existing settings store remains the persistence authority. Hydration, system appearance changes and programmatic settings actions stay immediate, and the OS reduced-motion preference bypasses the reveal. The web token bridge commits in a layout effect so snapshots contain the matching CSS and React theme. Appearance cards reserve stable spacing/borders; the web selection hook restores the initiating control's viewport position after themed header changes without moving focus. Individual theme-specific input adapters may replace their internal native node, but their controlled draft remains outside the adapter. Transitions must not reset drafts or navigation.

`SettingsThemeAccentControl` owns local editing and contrast-adjusted preview rendering, so typing does not update settings or rerender the full settings page. Its draft and last applied custom color survive foldout closure within the page session, but are not persisted. Preset selections never overwrite a manually edited draft; the custom radio recalls its displayed, previously applied color rather than applying an unseen draft. Apply/Enter validates and normalizes the color; blur only validates. Success is shown only when the settings value confirms application. Validation is associated with the input, and compact layouts stack the input and action with a stable feedback area. These are application-level settings semantics; input/button rendering and theme transition effects continue to come from the shared RN fork when Animal Island is selected.

Settings radio layouts use the fork's unstyled `RadioGroup` across all five themes. On Web it owns a single Tab entry, wrapping arrow navigation, Space activation on release, Home/End, disabled-option skipping and RTL direction. It activates existing press handlers rather than writing checked state, so fast keyboard selections still use the same theme-transition and persistence path. Nested editors keep their input keys. Native radio nodes remain independently accessible; Web keyboard tests are not evidence of native screen-reader behavior.

Mobile behavior must cover:

- safe areas, gesture regions, keyboard avoidance, and restoration after navigation;
- 44 dp or larger touch targets and accessible labels, roles, values, and focus;
- light, dark, reduced-motion, and no-motion modes;
- loading, empty, error, offline, cancellation, success, and retry states;
- long and localized text without overlap;
- virtualized long lists and stable layout dimensions.

Animation communicates state or spatial continuity, completes quickly, respects reduced motion, and never delays a control, error, cancellation, or durable effect.

Native stack, main-pager navigation and bounded control/overlay interactions follow the system motion preference across all themes. Android starts conservatively until the accessibility query resolves; continuous scenic decoration retains its separate conservative/lifecycle budget. Settings catalog changes mount readable incoming content without waiting for an exit animation. Closing a system detail or changing catalogs resets its scroll offset and cancels pending reveal callbacks; reselecting the current tab or returning to the retained Settings page preserves its position. The animated settings scroll tree must not use native clipped-subview removal.

`useThemeMotion` resolves semantic roles (`page`, `section`, `accent`, `overlay`, `scenic`) from `themeMotion.ts`, with memoized frames and easing. Use it for state changes rather than adding per-screen timers or replaying entrances when text/streaming data updates. `IsleMotionFrame` defaults page/section/overlay content to a readable first frame (opacity at least 0.65); use the same `readable` option for custom critical-content containers. Reduced motion removes entrance translation/scale and staggering, using a short opacity change; no-motion starts settled. Stateful knobs/chevrons snap under reduced motion. Native-stack transitions use platform presets and platform-controlled timing, not a simulated JS page replacement.

Motion dependencies point inward: `themeMotion.ts` owns `MotionIntensity`, declarative profiles and the pure frame resolver; `useMotionPreference` adapts platform accessibility, and `useThemeMotion` adds the Reanimated easing implementation and React memoization. Theme modules must not import application hooks, even for types; the theme audit checks this boundary. The hook retains a type-only compatibility export, but internal consumers import the contract from its theme owner. Base durations have one authority, `THEME_MOTION_DURATIONS`: `page` uses `page`, `section`/`overlay`/`scenic` use `panel`, and `accent` uses `emphasis`. Profiles retain geometry, curve identity and bounded staggering, not copied duration numbers. Native stack and JS page motion read the same page token. Continuous ambient cycle periods and physical spring parameters describe different effects and are not base transition durations. Do not create new registries or engines to tune an individual screen.

| Theme | Interaction vocabulary |
| --- | --- |
| Minimal | Short cubic easing, restrained press opacity, focus-rule reveal, quiet page fade |
| Monet | Sinusoidal easing, soft wash/edge focus, gentle lifted sections and sheets |
| Material 3 | Emphasized easing, indicator expansion, shared-axis sections, native horizontal navigation |
| Liquid Glass | Fluid easing, bounded press/switch spring, rim focus, lifted overlays |
| Animal Island UI | Fork-owned playful controls and appearance reveal; app-owned navigation/feedback uses the island profile |

Inputs animate their decorative layers, not their editable native node. Press effects reset when disabled or interrupted by an accessibility preference change. Dropdowns remove their options immediately on close/disable so exiting controls cannot accept stale actions. Dialog confirmations, errors, toast actions and sheet dismissal never wait for animation completion. Keep one page-level transition owner: do not wrap every native-stack screen or virtualized/streaming row in another keyed entrance. New effects must preserve focus, drafts, scroll restoration, touch targets and hidden-page lifecycle boundaries; do not enable unbounded background loops simply to make navigation feel animated.

Liquid Glass uses a shared material renderer in `src/components/ui/isle/GlassSurface.tsx`. Each `IsleScreen` owns one full-screen environmental backdrop target; headers, composers and navigation are siblings of that target, not its descendants. Never put application content or a `BlurView` inside the target: Android targeted blur can otherwise sample itself recursively. A surface owns one clipped blur, tint and rounded optical rim; nested glass reuses the parent material instead of adding another blur pass. The optical geometry follows measured layout, avoiding stale Android SVG percentage bounds when the composer expands. Retained inactive pages disable their blur passes without remounting content. Content frames and the native composer input stay transparent, without Android elevation or inset rectangular highlight layers; keyboard focus highlights the outer curved rim. Message bodies retain their readable content treatment.

The fluid environment uses one analytic GPU liquid-lens pass (`LiquidGlassScene` / `liquidGlassRenderer`): merging contours change thickness and surface normals, driving environmental refraction, Fresnel reflection and edge caustics together. Native `expo-gl` submits frames on the Reanimated UI runtime; Web uses the same shader in WebGL. The decorative framebuffer has a 960-physical-pixel longest-edge budget, scaled back to the full window; text, glass rims and blur targets retain native resolution. It follows each display VSync without a 30/60 FPS application cap. Actual performance depends on the device and must be measured, not inferred from scheduling. Motion/intensity preferences remain authoritative, typing stays restrained, reduced motion/static mode draws a still surface, app inactivity pauses the clock, and hidden routes release GPU resources without remounting content. Three bounded transform-only SVG light layers remain the startup/failure/unavailable-GPU fallback (Android soft-field raster budget: 1024 physical pixels). Only Liquid Glass opts into Android's actual system motion preference after the native query; other families retain their conservative default. Android API 31+ uses the environmental blur target, Web uses supported backdrop filtering, and iOS uses `expo-blur`. Reduced-transparency/high-contrast preferences use a readable solid material. Native binaries need a rebuild for `expo-gl`; older binaries retain the fallback. This is procedural environmental optical approximation, not a fluid simulation, screen-content refraction or native iOS Liquid Glass.

Android's `android-display-refresh` config plugin owns a temporary high-refresh window hint and VSync composition callback while visible Liquid Glass is animating. It chooses the fastest supported mode at the current physical resolution, without writing device settings or overriding another feature's explicit mode. The composition callback keeps asynchronous `TextureView` buffer arrival from leaving the root traversal at half cadence; it does not advance the shader clock or repeat animation phases. `useDisplayRefreshRate` shares this ownership across overlapping routes and bridges short route handovers. Static/reduced motion, reduced transparency, app pause and teardown release the hint and callback, restoring the prior window preference. Existing binaries without the module remain compatible but require rebuilding to gain this scheduling fix. OS refresh limits and power/thermal policy still take precedence. Native GL submits with `endFrameEXP` only, since that operation already flushes and presents the command batch.

For Android performance validation, distinguish application rendering from frame presentation. Perfetto's app FrameTimeline slice ends at GPU completion or buffer submission, not on-screen presentation; correlate its display-frame token with SurfaceFlinger's actual timeline when measuring presentation. `Buffer Stuffing` can add latency while motion remains smooth, so neither discard it nor equate it with missed rendering deadlines. Compare warm release builds, static backgrounds and a non-glass theme without changing device refresh settings. Treat unresolved `gfxinfo` completion timestamps (`9223372036854775807`) as unavailable measurements, not real multi-second stalls or passing samples. Frame timing alone does not establish touch-to-display latency. See the [FrameTimeline semantics](https://perfetto.dev/docs/data-sources/frametimeline).

Narrow composers use an explicit input/control-row stack, not percentage-width flex wrapping: the controls must contribute their full height to native Yoga measurement and remain above the IME. The keyed input parent stays mounted across wide/narrow and focus changes to preserve drafts and selection.

<a id="platform-acceptance"></a>
### Platform and design acceptance reference

Composer size state is independent of focus: automatic Compact/Review transitions use 4/2-line hysteresis and Review/Large transitions use 8/5 lines; blur and keyboard dismissal preserve long-draft size. Manual expansion/collapse and invalid transient measurements follow the [size-state contract tests](../../src/components/chat/composerLongDraftState.test.ts). Model, input and send controls must remain independently usable without losing draft, selection or focus. Interaction surfaces and active blur passes are different counts. Host state tests do not establish native layout, IME synchronization or platform acceptance.

When the actual composer width is below 420dp, the draft occupies a full row and model/tool/send controls wrap below it instead of compressing the text column. The input parent stays mounted across resizing and focus changes; stacked controls are included in the Large editor's height budget. Wide canvases retain inline controls. Geometry tests cover both arrangements; browser layout checks do not establish native IME behavior.

- Web source preview uses a terminal unsupported notice with explicit safe-link activation; no automatic WebView, iframe or proxy. Native preview attempts are identity-scoped so obsolete callbacks cannot affect another source.
- Glass qualification requires matched content, position, tint and logical dimensions for no-tint, tint-only and blur-plus-tint controls. Tint alone reduces edge variance: under constant-alpha linear blending, Laplacian variance scales by `(1 - alpha)^2`. A lower variance does not establish convolution blur.
- Measure full-frame and isolated blur-pass cost separately. Test actual narrower logical widths, font scaling, IME, scrolling, tables, fenced code, images and light/dark themes. Changing pixel dimensions and density together may increase logical width.
- API <31 fallback, native blur causality/cost and the full Composer interaction criteria remain unqualified. The old debug-session captures and measurement script are unavailable; their reported timings and visual claims cannot serve as acceptance evidence. Fresh controlled device measurements are required.

## 11. Performance

- Startup composes only essential runtime paths.
- Low-frequency settings, diagnostics, native bridges, and heavy feature panels load on demand.
- Lists use virtualization, stable keys, selector-based subscriptions, and bounded stream buffers.
- Parsing, indexing, import, and model preparation use cancellable jobs with visible queue state.
- Large artifacts are referenced by URI and metadata, never retained as base64 in view state or persistent JSON.
- Network requests are cached or coalesced only when identity, freshness, cancellation, and error semantics remain explicit.

Hybrid knowledge retrieval enumerates the selected corpus before applying its best-vector candidate limit; a recency window must not silently make older compatible vectors unreachable. Query-vector source discovery uses the same scope. Keyset pages bound transferred rows and retained candidates, yield for interaction/cancellation, and keep model work outside transactions. Fresh results and cached evidence are checked against canonical source identity. This is exact candidate search for a stable corpus, not ANN or a transaction-wide snapshot across concurrent edits; device latency and memory still require measurement.

Debug-client Metro timings and memory are diagnostic evidence only. Release or profile builds on named devices establish production budgets.

## 12. Change Method

Architectural changes proceed in bounded, independently buildable slices:

1. Identify the live authority, owner, public boundary, persistence effect, and any required compatibility reader.
2. Add or reuse the smallest target API and focused behavior test.
3. Compose concrete effects in bootstrap.
4. Move one caller path and verify cancellation, recovery, permission, and error behavior.
5. Delete the old path, alias, source assertion, and redundant prose after replacement coverage passes.
6. Keep only durable architectural rules here; retain implementation history in Git and generated evidence outside the repository.

`docs/architecture/` contains exactly `architecture.md` and `module-public-api.md`: durable rules and allowed entry points. The [documentation index](../README.md) links design constraints and technology decisions. Keep one authoritative source for each rule. Update current documentation when behavior changes; keep generated reports, machine-local paths and one-time work logs outside the repository. Runtime integrity digests and versioned evidence contracts remain mandatory where defined.

## 13. Verification

Every slice runs the smallest relevant checks first, then the boundary it changes:

- strict TypeScript;
- focused owner behavior and compatibility tests;
- public API, dependency direction, deep-import, strict two-file documentation and value/type cycle audits;
- persistence and migration fixtures when durable data changes;
- cancellation, permission, idempotency, redaction and recovery fixtures when effects change;
- real-device Android evidence when native behavior or mobile presentation changes.

Host tests establish host behavior, not native integration. Web rendering does not certify native WebView mounting, event ordering, network teardown or OS opening. Synthetic provider fixtures and wire-schema checks do not prove live provider acceptance, semantic completion or answer quality. Intercepted external-opening calls establish arguments/user activation, not real navigation or popup-blocker success. Native assertions identify exact runtime, build, ABI, device, workload and any synthetic or controlled seams; debug-emulator process-death persistence is not signed-release, ARM64/OEM, low-memory-killer, Doze, physical-flash, power-loss or other-platform evidence. WAL/FULL configuration is distinct from hardware durability, and the application queue is not universal native connection/checkpoint exclusion. Missing native evidence leaves its release gate unsatisfied; never reduce synchronization to obtain a pass.

Web filesystem/restart evidence uses an explicitly disposable persistent browser profile, never a user profile. Nonpersistent contexts are isolation/failure controls, not on-disk retention evidence. Record profile/context, origin/storage-key identity, effective journal settings and actual document/worker isolation headers. Profile persistence, Storage API persistence grants, readable durable rows and in-memory projections prove different things. Inspect existing app tabs for OPFS contention before opening another. Distinguish copied application storage from full-profile equivalence, controlled reload/restart from abrupt death, and Web results from native durability. Preserve unresolved failures instead of extrapolating later successes into release readiness.

Private Chromium contexts can lose idle OPFS files independently of application code. SQLite transactions cannot guarantee browser-owned origin retention. Polling files to keep a browser control alive is not a durability fix or a valid untouched-idle test; private-context retention remains unqualified.

The reusable [Web storage collector](../../scripts/qualify-web-storage.js) runs against a local development Metro Web server using `--url`, an absolute Chromium executable via `--browser`, and a new external output directory via `--out`. It creates its own persistent profile and blocks external requests. The default idle interval is 30 minutes; `--idle-ms` changes that scope and must be reported. Use the named `checks` in `results.json` for counts, and inspect `passed`, `errors` and any failure before interpreting a run. An incomplete report is not a pass. Share the raw report with its build/environment context; do not copy hand-counted totals into permanent documentation or distribute browser profiles.

Native evidence collection requires an explicitly scoped, authorized target. Connected devices, inventory order or a default serial do not confer authorization. Verify target resolution before invocation; missing or ambiguous target authority blocks device mutations rather than permitting fallback to another device. Tooling must be checked against this rule before use.

Current-APK installation admits a readable nonempty artifact, matching checksum, consistent configuration and matching source-input snapshot before uninstall or install, including keep-data replacement. Installation consumes an owned staged copy; receipts bind to its admitted bytes and the original artifact identity/time, not a reread mutable build path or fresh copy timestamp. Cleanup runs on success/failure without hiding the original error. These host checks do not authorize deletion, attest a trusted source-to-binary build, prove native compatibility or make package-manager installation transactional.

Release source snapshots are versioned and bind the writer's observed APK SHA-256 and positive byte count to the captured source inputs. Installer, smoke and QA validators compare that binding with captured artifact evidence; a copied status flag, filename or timestamp is not identity. Legacy, missing, unsupported, unreadable or mismatched bindings cannot qualify as current or be upgraded by a reader. Source-input changes remain blocking independently of byte identity. Writers reject unreadable/changing artifacts and publish through an exclusive same-directory temporary file/rename; failures preserve the preceding snapshot and surface cleanup errors. A coherent local receipt is not signed/reproducible-build or power-loss durability evidence.

Build-scoped local receipts retain literal prepared-variant inputs separately from the exact final-workspace inputs used for freshness. Only catalog/format-validated model-bundle generation and restoration may differ between those sets; generated source and its timestamp remain content-checked in each. Content/path observations surround compilation attempts, retries, copying, validation and publication; a retry cannot silently adopt changed inputs. Copied artifact identity is captured before restoration and checked before publication. Default release-bundle restoration runs after failures too, without hiding the original error; failed qualification cannot reach optional installation.

Boundary observations are not compilation isolation: transient edit/revert races, complete generated-native/model-binary coverage and trusted source-to-binary attestation require separate evidence. A post-build snapshot invocation alone supplies observation evidence, not a build-window or per-variant claim.

Source-marker tests are temporary. Remove them only when behavior, type, dependency or device coverage protects the invariant more reliably; do not weaken a gate to obtain a passing result.

### Isolated availability qualification

`scripts/build-native-availability-apk.js` builds a fresh disposable source/native copy outside the repository. It does not copy the working Android tree or production signing material. A dedicated debug-signed `qualification` build type retains optimized bundled Hermes with developer support disabled; production `release` remains unchanged. The default `com.islemind.stage9` profile has no INTERNET permission. Explicit `--network` selects the separate `com.islemind.stage9.network` identity and INTERNET grant. Both profiles have separate components/schemes, no shared UID and backup disabled. Qualification requires actual APK identity, debuggability and test-certificate checks.

`scripts/collect-native-availability-evidence.js` requires an explicit ADB executable/serial and an explicitly authorized target within its supported guard. A previous collection does not authorize further device operations. APK inspection precedes opt-in installation. The original `com.islemind.app` is never installed, launched, stopped or cleared. Strict C4 collection still requires unchanged original private-file hashes; inability to read production storage is a blocker, never an empty successful snapshot.

`--mode qualification` is a separate storage-probe scope for hosts whose production app denies `run-as`. It checks production public package/APK identity, inspects the actual isolated private database, and verifies SQLite data and integrity across a test-app process restart without reseeding. `validate-native-availability-evidence.js --qualification` emits a scoped probe verdict; production private preservation remains `not-inspected` and full C4 remains `not-certified`. Probe receipts cannot replace strict C4 measurements or preservation evidence. Network permission is a qualification capability, not authorization for paid/provider requests.

`--mode lifecycle` requires an already installed, hash-matching qualification APK. It boots the actual ExpoRoot and application persistence owners, verifies acknowledged conversation/document/continuation data through background/foreground and process force-stop/relaunch, and checks interrupted/cancelled run recovery and terminal-journal idempotency across three more starts. WAL/FULL/foreign-key and integrity assertions remain mandatory. Keep results with the exact build and environment used. Admission timing hooks are applied only to the disposable provider source; SDK exports and production code are never monkey-patched.

C4's UI first-page p95 limit is **≤500 ms**. A later favorable repetition cannot erase a retained failure without a prospectively documented aggregation rule. Latency and original-data preservation are independent requirements. Never weaken a legitimate production-storage access boundary to obtain a receipt.

Qualification uses static in-process discovery/probe fixtures and the actual SQLite adapter, runtime, screen and bootstrap. The isolated fixture disables automatic update checks through the ordinary settings owner before full-app startup; retaining the missing INTERNET permission prevents native HTTP dispatch. Query/aggregate timing is native SQLite plus the awaited bridge/queue, not desktop SQLite. Render timing includes a real screen commit and two native frame callbacks. Hermes memory comes from JSI instrumentation; Android FrameMetrics/gfxinfo and JS frame intervals are separate measurements. Raw timings retain cold samples, outliers and OS-invalid frame-duration sentinels; thresholds must not be relaxed after collection.

Run calibration, bounded-profile confirmation, full-app empty/populated startup, interrupted transactions/batches, actual background/foreground transitions, repeated restart, maximum-identifier payload and independent age-retention cases. `scripts/validate-native-availability-evidence.js` checks the complete receipts together with host gates and original-data preservation. Generated evidence belongs under `test-evidence/qa/provider-model-availability-android/`, not in this two-file architecture directory.

The availability profile in §9 bounds write batches for queue headroom and requires virtualized current summaries as well as history. The weekly age window remains an operational-history policy, to be validated independently of the count ceiling; timings alone cannot determine a useful number of days. Large catalogs still have proportional processing/storage cost, and SQLite file high-water pages need not shrink after pruning. A local qualification scope cannot certify signed-production, other-OEM/API/ABI, 16-KiB-page, LMK/Doze, physical power-loss, live-provider acceptance or answer quality without that evidence.

<a id="qualification-reference"></a>
### Qualification and release reference

These gates define required evidence, not a release decision. Private-context OPFS loss has been reproduced without application code and remains a browser-platform limitation, not qualified retention. C4 latency qualification and production private-data preservation are independent; isolated Android lifecycle tests do not establish production-signed or cross-OEM behavior. Historical reports do not certify the current source version.

| Gate | Definition / requirement | Sampling and evidence required | Boundary / missing method |
| --- | --- | --- | --- |
| Multilingual cold admission (E2) | ≤5,000 ms, fresh provider/resources, verified files, download excluded; first embedding is separate | Preserve all named admission samples and environment/build/phase context; compare representative intended scope before qualification | A single-device target pass is not model-quality or global product qualification. Cross-device population, percentile and aggregation rule are not established for a general rollout. |
| C4 availability latency and preservation | Native availability qualification in the isolated harness; UI first-page p95 ≤500 ms **and** complete local matrix/production-preservation obligations | SQL/query/aggregate, write/cleanup, startup, rendered page, scrolling, memory, interruption, restart, bounds and age-retention evidence through the documented collector/validator; original private-file evidence required for strict C4 | The [collector](../../scripts/collect-native-availability-evidence.js) records its protocol; the [validator](../../scripts/validate-native-availability-evidence.js) requires the shared acceptance policy and complete, unchanged APK/private-file/directory evidence. Empty snapshots and report-defined relaxed budgets cannot pass. Freeze the method before collection. A storage probe is not full C4. |
| E4 interruption / recovery | Acknowledged durable output, cancellation, no repeated effects, terminal ordering, idempotent recovery and startup admission on the intended platform | Named app/build/environment; background/resume, process death/restart, unknown effects, migration/restore interruption and applicable integration failures | Debug/emulator or isolated qualification scope does not cover production signing, cross-OEM, LMK/Doze, disk-full or hardware power loss. No representative sample count is established here. |
| Web persistence / compaction | Readable acknowledged state and validated scoped continuation; failed reads cannot become empty success | Named origin/storage key, profile type, worker/lifecycle/settings and relevant reload/exit/failure controls when known; preserve failing cases | A passing persistent profile cannot qualify a failing private context. Root cause, durability beyond scope and unknown environment fields stay Unknown. |
| Build / artifact provenance | Exact package/version/ABI, bounded source-input/artifact binding and relevant alignment checks | Build and artifact receipts from admitted inputs; exact identity where recorded | Build success is not signing, installation, runtime behavior or a trusted reproducible-build attestation. |
| Signing / installation / runtime | Real release credentials and matching signed artifact; separately authorized target and install/data policy; runtime evidence for that exact candidate | Distinct signing, install and execution receipts; never substitute debug signing or unsafe production-data reads | No credential material in evidence. Permission to build or a target serial is not permission to install/delete/release. |
| Privacy / security / licensing and release decision | Documented dispositions for applicable data/protection/distribution concerns; actual organizational release decision | [Privacy/licensing decisions](../technology-radar.md#privacy-licensing-disposition), identified decision authority and explicit documentary decision | Neither zero advisories nor this reference grants legal clearance, accepted risk, qualification or approval. Applicable gate inventory/decision authority is not fully established for an intended release. |

For every future gate decision, fix thresholds, cohort, repetitions, exclusions, aggregation and failure treatment before collection. Record exact commands, environment, build identity, outputs and limitations only when known. Retain cold samples, failed attempts, outliers and sentinel interpretation. A missing method or inaccessible preservation evidence cannot be replaced with a favorable repetition. Organizational approval is an independent documented decision, never an interpretation of test names or an automatic consequence of qualification.

## 14. Completion Criteria

The architecture remains healthy when:

1. the source tree and executable dependency gates agree;
2. domain and application code are free of framework and concrete-adapter imports;
3. providers, tools, Android, storage, and telemetry cross owned ports;
4. durable runs and tasks support cancellation, recovery, redacted diagnosis, and safe retry;
5. new providers, tools, retrieval strategies, and screens do not require unrelated module edits;
6. representative release-device budgets and product workflows pass;
7. migrated service facades, duplicate contracts, dead feature flags, and stale architecture assertions are deleted.

## 15. Open Decisions

| Decision | Required evidence |
| --- | --- |
| Hosted gateway, accounts, sync, billing | Product, privacy, and operating-cost requirements |
| Durable trace retention | Privacy policy and measured storage budget |
| Release performance budgets | Named release/profile builds on representative Android devices |
| EAS, OTA, and native-plugin policy | Upgrade, rollback, signing, and release-channel evidence |
| Direct interactive operations versus the broad task-admission rule | Explicit policy mapping and review of the [boundary matrix](#policy-boundary-matrix); no exemption inferred from existing callers |
| Privacy, deletion/retention and intended distribution licensing | Current threat/retention decisions, applicable UI/model license review and documented disposition; see [Privacy/licensing decisions](../technology-radar.md#privacy-licensing-disposition) |

No open decision blocks local module ownership, strict boundaries, or deletion of proven dead compatibility code.

## 16. Agent Harness

IsleMind is an on-device Agent platform, not a provider UI with tool callbacks:

| Layer | Owner | Authority |
| --- | --- | --- |
| LLM decision and reasoning | Providers gateway | Propose the next operation or final answer from context and receipts; no device authority |
| Harness scheduling and constraints | Assistant Runtime | Freeze scope, validate calls, enforce permissions/budgets, checkpoint, await approval and manage cancellation/recovery |
| On-device execution | Tasks plus platform/native adapters | Dispatch admitted capabilities, record effects and return receipts within OS and application boundaries |

The loop is **LLM → Harness → Tasks/local capability → receipt → LLM**, repeated
until a final answer, explicit wait or stop. Remote LLMs and enabled network tools
remain network operations; on-device execution is not an offline-LLM guarantee.
Native and tagged operation protocols use the same catalog/authorization boundary.
Optional automatic tool declarations use a summary of the already frozen, scoped
catalog and a reserved pure-metadata discovery declaration. Integrations transforms
that snapshot only; it cannot read live catalogs, user data or capability ports.
Discovery still consumes a Harness step and awaits the existing durable activity
checkpoint. The 64 real-operation bound and catalog revision exclude this virtual
declaration. Complete schemas are published for the next request, retaining their
original operation IDs; the request's exact declaration page narrows admission.
Discovery cannot widen the current output batch. Existing request, confirmation
and batch checkpoints preserve publication on pause/restart, with no new store.
Settings defaults to full definitions; character diagnostics describe the captured
first request and do not alter text estimates or claim provider token savings.
Tagged receipts invite the next permitted decision rather than forcing an answer
after the first tool. Receipt text is data, not new instructions or authorization.

The session awaits an operation activity checkpoint before dispatch; failed persistence
or cancellation prevents dispatch. This is an additive payload on `run.checkpointed`,
not another executor or journal schema. Chat projects this checkpoint and the durable
receipt to one activity keyed by run/step/call, updating that row on approval/result.
An overall successful answer cannot overwrite a failed, rejected, cancelled or waiting
tool. Tasks cancellation stops the loop even without a caller AbortSignal. A positive
adapter flag cannot override a non-success Tasks state. Input/output summaries are
bounded and redacted; display summaries exclude private reasoning/protocol blocks.

Task detail uses that same receipt projection. Its read-only facade queries the
latest state of each run/step/call in SQLite before paging by the stable first
sequence (20 activities per page). Completing an older action cannot move it to
another page or leave an obsolete running state on a history page. The view does
not load the full stream journal. Token events update the output snapshot without
triggering budget/source reads; metadata refreshes are serialized and coalesced.
Failed activity reads are explicit, not an empty successful history. Unsettled
activities remain incomplete/uncertain rather than inheriting overall success.
Confirmation previews allowlist the operation and bounded arguments, redact
secrets, show queue position, and exclude provider signatures/replay/tokens. An
unavailable complete preview disables approval, not refusal; approval still sends
the exact rendered continuation token and digest.
The Tasks binding re-verifies the actual tool, copied arguments, owning run,
permission ceiling and confirmation state, including after asynchronous admission.
A valid attestation attached to a different request does not grant that request authority.

Native model turns can propose up to eight calls. The Harness schedules them in
order, one dispatch per durable boundary, rather than parallelizing operations
whose dependencies or effects are unknown. Each completed receipt and the exact
remaining queue are committed together before the next call. The existing
single-operation admission runtime still checks catalog/schema revisions, argument
digests, Tasks idempotency and confirmation for each call. Failure or declined
approval produces separate not-executed receipts for the remaining calls, then
returns the whole result group to the LLM for a new decision. Every write keeps its
own exact confirmation; approving one call does not approve the queue.

`ModelOperationBatch` snapshots call arguments, provider replay data and receipts;
its cursor is the receipt count and is bound to the run, starting step, frozen
catalog and original request hash. The hash detects drift, not authorization.
Static calls/replay data have a 128 KiB serialized budget, with reserved space for
eight 4,800-character receipts in a 512 KiB queue. A pending-confirmation envelope
can additionally contain its exact current call (bounded to 1 MiB). Context and run
budgets still apply. Completed native groups are replayed as one assistant call
group plus matching tool results, without duplicating signed reasoning.

A safe pause between calls resumes the unexecuted tail from SQLite before making
another model request. An interrupted dispatch remains reconciliation-required;
a failed receipt commit never starts the next call. Recovery requires a fresh,
batch-aware scoped session; old readers reject the extended checkpoint instead of
silently dropping queued work. Sessions serialize overlapping invocations so their
continuation/confirmation state cannot leak into another run. Tagged single-call
turns retain their existing protocol and use the same per-operation boundary.

The application-scoped `applicationAssistantRuntime` owns new Chat, Rich continuation,
workflow and Agent execution. Provider adapters supply model events; the Harness owns
the loop and durable lifecycle; Tasks remains the authority for concrete effects.
The native service is a resource host, not another executor or a second Hermes runtime.
No arbitrary plugin code or mandatory backend is introduced.

### Local workspace execution and tool feedback

The built-in `list_files` and `search_files` tools discover only the app-owned
SQLite `workspace/` namespace; they do not enumerate device paths, credentials or
Knowledge imports. They are advertised only with a concrete query port and pass
the same durable Tasks admission as reads. Queries are scope-filtered, literal and
case-sensitive (no regex/SQL patterns), with at most 20 files, a 320-code-point
first-match excerpt and a 3,600-character complete JSON page. `nextAfterPath` is a
binary-order keyset cursor, not a snapshot: changes behind a cursor require a fresh
listing. Filtering/excerpt extraction stays in SQLite rather than loading every
file across the native bridge. Discovery metadata is not content-integrity proof;
`read_file` still verifies the stored content before returning it.

`read_file` returns exact path/revision metadata before file content. `edit_file`
returns the actual previous/new revisions and applied/replayed status. The Harness
feeds bounded text/resource blocks back to the LLM even when a human-readable
summary is present; a success summary alone cannot support the next decision.
Binary payloads and private adapter metadata are not serialized into this context,
and truncation is explicit. Edits still require exact confirmation, CAS and durable
idempotency. These are virtual workspace files, not arbitrary native filesystem
access; Web remains unadvertised until its durable workspace port is available.

Tasks reserves a live invocation before asynchronous admission. Cancellation
persists a terminal barrier without waiting for an uncooperative executor, while
retaining that executor's live slot until settlement. Repeated cancellation waits
for the same write, and failed cancellation persistence can be retried. Late
artifacts/results cannot overwrite cancellation. A terminal write that already
entered the serialized persistence boundary wins a later cancel request and is
reported as its actual state. This is not OS-level preemption or rollback of an
effect already performed; cross-runtime dispatch remains fenced by SQLite journal
sequence, not by an in-memory liveness claim.

### Android SAF execution boundary

`src/platform/native/androidFileOperations.ts` requires native file contract v1;
older hosts do not advertise file scan/apply tools and never fall back to an
uncancellable Expo write. Rebuild the native host to enable this contract. The
directory picker remains a separate visible, user-controlled authorization step.
The bridge retains its old method signatures, but routes their I/O through the
same implementation rather than maintaining an unrestricted legacy executor.

`AndroidSafFileOperations` runs outside the RN bridge on one process-wide worker
with eight queue slots, including across bridge reloads. Requests have a 60-second
deadline (native bounds: 1–120 seconds, including queue time). Queries carry a
`CancellationSignal`, traversal is limited to 1,000 entries / depth six and 5,000
queried rows per invocation; copies use a 64 KiB buffer and a 64 MiB byte ceiling.
Scan response text is additionally capped at 256 Ki UTF-16 units across fields,
with 4,096-unit URI/ID, 255-unit name and 200-unit MIME limits. Oversized provider
fields fail with `response_limit`, not a successful or silently incomplete scan;
this bounds retained bridge output, not memory already allocated by the provider.
Each mutation rechecks persisted read/write SAF grants and document membership in
the selected tree. Unsupported membership checks fail closed. These checks do not
replace Harness confirmation or create new system permissions.

Cancellation is cooperative, not rollback or guaranteed provider preemption. A
blocked provider retains its worker slot until it returns. A receipt separates
`succeeded/failed/cancelled` from `none/applied/partial/uncertain` effects, preserving
the last provider-confirmed destination URI, completed steps and confirmed copied bytes. A failing
write may have written additional bytes; a failed rename may invalidate that last
URI. Copies are not silently deleted, and a move followed by a failed rename is
not reported as an unchanged source. Bridge loss after dispatch is uncertain,
never proof of no effect. The existing durable dispatch fence remains necessary;
these native receipts are not a durable native replay journal.

Apply/undo batches accept at most 32 manifests and keep at most two compact native
receipts per manifest, including implicitly created destination directories.
Receipt accumulation stops subsequent I/O after 24,000 serialized characters;
the last completed receipt is retained. The receipt list precedes secondary
bounded display details, and conflicts remain skipped, not successful changes.
Only native status/effects—not an overall answer—support completion claims.

`scripts/android-file-operations-tests.js` checks plugin generation. Its `--jvm`
mode compiles all plugin Kotlin against existing Android/React Android classes and
runs the actual queue/copy regression fixture. Set
`ISLEMIND_KOTLIN_COMPILER_CLASSPATH` to the installed compiler and runtime jars,
`ISLEMIND_ANDROID_COMPILE_CLASSPATH` to SDK `android.jar` plus React Android
`classes.jar`, and use the qualified Android JDK. This exercises JVM scheduling and
stream behavior, not SAF providers, Android lifecycle or OEM cancellation; those
still require an authorized isolated Android integration run.

### Definitions, delegation and authorization

- Agent definitions are strict, revisioned records with instructions, model/capability
  binding, tool/knowledge scopes, Skills, delegates, review policy and budgets. Runs
  freeze the definition. JSON mode alone does not qualify a model for action output.
- Imported definitions configure neither endpoints nor credentials and grant no
  authority. They are included in the Settings backup category; restored capability
  revisions are unverified. Concurrent edits conflict rather than being overwritten.
- Delegation is depth one, at most two concurrent children and six children per root;
  reviewers consume the same quota. The actual child's authority intersects the
  parent's frozen effective catalog, schema and knowledge scope, including when the
  child selects a different model. Independent children use host-vetted local reads,
  not a remote tool's self-declared safety annotation.
- Ordinary chat does not add a review request. Research/artifact review is opt-in,
  read-only and bounded to two reviews/reworks. A final revised answer is not a promise
  of a third review. Child results and review JSON never grant permissions.
- Writes require exact pending-operation confirmation, bound to run, catalog,
  parameters and continuation digest. Visibility of a plan is not approval. Notification
  navigation never approves or resumes a run. Documents still require explicit save.

### Budgets, context and interruption

The default shared root budget is 24 actual model attempts, 48 tool executions,
120,000 cumulative tokens and 30 active minutes (overlapping children count once;
human waiting does not count). Attempt IDs atomically reserve and settle SQLite
records. Repeated cumulative usage replaces a record rather than adding it; complete
usage replaces estimates, partial usage retains outstanding reservation, and cancelled
or failed requests are not free. A provider's final total cannot be smaller than its
reported input plus output for admission purposes; cache/reasoning subsets are not
added again. This lower bound also applies to reopened SQLite root/child budgets.
Unknown prices stay unknown and cannot satisfy an
amount cap. These are dispatch limits, not an exact billing ceiling or remote rollback.

Before restart recovery writes new events, stale active-time intervals close at the
last durable journal timestamp across the root and its children. Offline time is not
charged. The unobserved interval between the last checkpoint and process death cannot
be measured exactly; request/tool reservations remain charged. Reconciliation also
covers a terminal or waiting run whose status committed before its budget update,
is repeatable, and skips roots with live invocations or resumption in progress.

Context packing remains at 70%. The final assembled wire envelope, including tools,
system instructions, protocol fields, media and normalized output/reasoning reserves,
must fit within 85% of the selected model window. Actual usage calibrates estimates by
provider/model/protocol; the 15% margin is not a mathematical error bound. Automatic
compression being off does not disable this gate. The user's current Agent task is
never truncated merely to admit a smaller model.

The wire request must have a reliable positive output cap, or a catalogued/provider-
reported maximum that actually bounds the model output. `outputTokenLimit` retains
that maximum and its provenance separately from display defaults. Discovery of a
model ID alone, or an old remote record without limit evidence, cannot turn an
inferred family/application default into a reliable bound. Governed Chat/Rich requests
mark their non-user cap as internal policy so serializers retain it. Fallback and parameter rectification
repeat the same final check. A controller permits at most one local-capacity repair
and one server-overflow repair, sharing those limits across transports and fallback;
only plain old history is locally summarized, without an unaccounted model call.
Unknown media accounting, an oversized envelope or an irreducible request fails
closed rather than dropping the current task or lowering the safety margin.
The final-request adapter has image bounds and a deliberately narrow inline audio
estimate: listed Google Gemini models, `audio/wav`, signed 16-bit PCM mono/stereo,
at most 8 MiB and five minutes. It validates canonical Base64, RIFF/chunk lengths,
sample/byte rates and frame alignment on the actual wire payload, without decoding
or allocating a binary copy. Duration is derived from frames, never caller metadata.
Only padding/JUNK chunks may accompany one format and one data chunk; compressed,
extended, truncated or ambiguous containers and remote references remain rejected.
The documented 32 tokens/second rule is rounded up with a framing allowance, then
joins text and output reservations in the existing final gate and root-attempt ledger.
This is a conservative admission estimate, not a bill or a new audio-picker/codec
feature. Actual model tokenization, native performance and broader audio formats
remain unverified. PDF still needs a reliable adapter measurement and fails closed.
The 2026-09-27 correction closes a serialization mismatch: Google `inline_data`,
OpenAI Chat `file` and Perplexity `file_url` previously escaped media detection.
Regression tests now exercise real attachment writers for those protocols, Responses
and Anthropic, and verify unmeasured PDFs stop before HTTP transport/accounting or
compression. WebSocket object envelopes use the same gate. Media payload strings
remain subject to conservative serialized-size, depth and node limits; only their
known binary/URL fields skip text token estimation, not arbitrary metadata or tool
arguments. Importer cancellation tests at the extraction port do not qualify PDF
transport or lift the measurement restriction.

Until their adapters carry root attempt reservations, pre-run application-model
summaries are downgraded to local structured packing (`harness_admission_required`),
and model-operation/pre-run/FLARE retrieval uses FTS, not hidden provider embeddings
or agentic-index inference. This is a deliberate capability restriction, not a claim
that those independent model paths already participate in the shared ledger.

Application-wide local-heavy admission is bounded, fair and cancellable. Managed text
has an 8 MiB admission budget; this is not a measurement of Hermes heap or native
tensors. Invocation accounting also covers captured requests, frozen snapshots,
checkpoints, output, raw stream/tool/activity events and receipts with their serialized
copies. Output accounting is incremental and immutable snapshot measurements are
cached; it does not rescan the entire output on each token. Wire-attempt copies and
response reserves are retained until transport
settlement, including cancellation. JSON is bounded before cloning/parsing; fragmented
response bodies are coalesced rather than retaining one buffer per packet. Cache-only
trims do not cancel active inference; critical pressure retires resources and prevents
new dispatch. In-flight native sessions release only after completion. No explicit GC
is used, and no system memory-recovery callback is assumed.

Active invocations retain control headroom. An existing inactive run's pause/cancel
can reserve stop-only text while critical pressure blocks new work; steering, resume
and fresh execution cannot use this path. Stop-only reservations still obey the
same 8 MiB total. If that total is already occupied and a cold control requires a
full snapshot, persistence can fail explicitly and be retried after release; the UI
must not claim a successful cancellation. No quota bypass or indefinite credit for
every historical paused run is introduced.

The SQLite engine keeps WAL/FULL and short same-file serialized transactions. An
external-effect intent is committed before dispatch, the Tasks receipt before Harness
advancement. An interrupted/uncertain effect is not automatically retried. SQLite,
files and remote services do not share an exactly-once transaction. Legacy v1/v2 runs
remain read-only; new v3/v4 runs cannot be interpreted by old readers. A new run from
an old conversation does not inherit its approval.

For a rollback build, set `ISLEMIND_AGENT_HARNESS_ENABLED=0` before bundling. This
closes new Chat/Rich/Agent run admission before persistence/dispatch; it does not
delete data, rewrite engine versions or activate the legacy executor. Invalid values
fail configuration. Existing records remain readable in the compatible build.

### Android and maintenance

Background execution requires per-run foreground opt-in. The dedicated `dataSync`
service uses 15-second leases with 5-second renewal and native generation/start/token
fencing. Waiting releases CPU leases independently of uninterruptible-operation
cleanup. Acquisition and renewal require both a live invocation/subtree scope and
a durable running projection; a stale `running` row alone cannot renew a lease.
React Native suspends ordinary JS timers when the Activity pauses, even while a
WakeLock is held. A native lease therefore also owns a no-work `HeadlessJsTaskContext`
scope in the existing React context so renewal and bounded execution timers remain
eligible in the background. This is not a `HeadlessJsTaskService`, another Harness,
or a restart entry point. The JS task cannot acquire/renew resources or replay work;
native last-lease release, expiry and bridge invalidation finish the scheduler scope
without awaiting JS cleanup. No scheduler scope is restored after process death.
This eligibility is not sufficient on OEMs that suspend `Choreographer` itself.
Execution timers (lease renewal, budget deadlines, provider/tool timeouts and backoff,
stream projection and tokenizer cooperative yields) use `core/executionTimers`: the ordinary foreground
clock races a bounded native Handler deadline, with one-shot, idempotent disposal.
The native adapter mirrors at most 128 pending callbacks (native hard cap 256),
and posts deadlines only while its bridge owns an unexpired lease. Last-lease
release removes all posted deadlines; bridge invalidation also clears their records.
Neither registering a timer nor firing it acquires or renews a lease. A renewed
lease still requires the Harness's live invocation and durable running state.
There is no frame-ticking loop, global JS timer replacement or private RN API patch;
ordinary UI timers and arbitrary third-party timers retain RN's limitations.
A native binary without the deadline-mirror contract cannot enable background mode.
Pause, cancellation, abort and persistence failure revoke that invocation's CPU
authority, while uninterruptible work retains its separate text/local-work quota
until it settles. A child stop propagates to its root without awaiting that cleanup;
unrelated roots keep their scopes. Old disposers cannot revoke a new invocation.
A definitive Tasks receipt from the paused invocation's matching in-flight operation
may settle its recovery checkpoint without changing the pause or dispatching again;
ordinary late output and post-cancellation receipts cannot resume it.
The one still-owned in-flight operation may append a matching bounded receipt
after cancellation, preserving its actual status/output. This evidence-only write
does not change the terminal status, completion time, output, queue cursor or
uncertainty fence. A failed receipt commit leaves that fence intact. Stopping the
model-operation loop no longer substitutes generic cancellation text for a result
already returned by its executor; constructing a safe paused continuation does
not call the model.

Android apply/undo now also uses a Tasks-owned, invocation-scoped effect recorder.
Every mutation (including implicit mkdir) awaits an atomic `task.effect-started`
commit before native dispatch, then a `task.effect-settled` commit before the next
mutation. At most 64 effects are admitted per invocation, one in flight at a time;
each allowlisted intent/receipt is bounded to 16 KiB. Duplicate IDs, malformed or
unpaired receipts, missing settlements and failed commits fence further dispatch.
Closing the invocation drains queued evidence writes and revokes old callbacks.
A still-owned receipt may commit after cancellation without changing the task's
terminal state or completion time. Native success that crossed an abort retains
its actual status; conflict skips remain not-executed, not success. A skipped
mutation stops dependent operations. No automatic rollback or replay is implied.

The Tasks SQLite adapter pages these effects by stable task/intent sequence (20
per page), separately from model text and tool metadata. Missing final evidence
on a stopped task is uncertain, never successful or proof of no change. Agent
detail subscribes to committed Tasks updates, including receipts arriving after
Harness cancellation; read errors are explicit. A compact effect-count summary
precedes model-visible output and survives idempotent task lookups, while full
source/destination URIs, confirmed bytes and steps remain in the local ledger.
Failed evidence persistence cannot inherit an adapter's successful observation.
Host Jest and real SQLite reopen/fault tests exercise these boundaries; Web
rendering checks cover partial/unknown/skipped/read-error states and liquid-glass
materials. They do not substitute for Android provider and process-lifecycle
qualification, or make SQLite and SAF an exactly-once distributed transaction.

An authorized offline, separate-package probe on M2007J3SC / Android API 31
executed the original Kotlin SAF adapter and bounded executor against a private
test DocumentsProvider in a separate process. It exercised persisted-grant checks
and revocation, tree-member rejection, mkdir/copy/move/rename, conflict skips,
unknown-size copy limits, cooperative cancellation with retained partial files,
scan depth/entry/row limits, queue capacity/deadlines, and grant/file retention
across force-stop/restart. Copy limits are ceilings, not promises to fill the last
buffer: confirmed bytes matched the retained file and did not exceed 64 MiB.
This is ART/ContentResolver evidence using same-UID test-provider grants, **not**
system picker consent, a production DocumentsProvider, the React Native bridge,
OEM background survival, or full production-app/Tasks lifecycle certification.
The disposable test package was removed after evidence collection; no production
application or user files were used by the probe.
Notification identity and immutable explicit PendingIntent are retained
through `STOP_FOREGROUND_DETACH`; a stale stop cannot dispose a new start. This reduces
the app-created notification gap, not OEM process-kill risk. `UI_HIDDEN` is cache-only;
[Android 14+ does not deliver all running-memory warnings](https://developer.android.com/reference/android/content/ComponentCallbacks2).

Wait/terminal transitions request coalesced, transaction-external WAL maintenance,
without waiting for disk work before releasing leases. The minimum normal interval is
30 seconds. [PASSIVE](https://www.sqlite.org/c3ref/wal_checkpoint_v2.html) may leave frames
pending: pressure uses `(logFrames - checkpointedFrames) * pageSize`, with 16 MiB warning
and 64 MiB new-work blocking, not the physical WAL length. No lock retry loop, blocking
checkpoint escalation or WAL deletion is performed. Web storage is not assumed to be WAL.

### Qualification boundary

Host SQLite tests, transport/permission fault schedules, native-template compilation
and rendered web UI are separate evidence classes. They do not establish Android
notification click races, OEM survival, Android 15 service deadlines, lock-screen
power, startup p95, sustained Hermes memory or a real-model research/write workflow.
Use isolated application data and an explicitly authorized provider/cost cap for those
checks. Do not describe Phase 1–5 as qualified solely because static and unit checks pass.

## 17. Update Delivery

Status: Phase 1 prompting/consent, Phase 2 offline catalog/planning contracts and
Phase 3 APK-path V1 checks/preparation/idle handoff are implemented and
host-regression validated. The signed catalog is not connected to live
discovery, downloads or activation. Host
validation is not Android qualification or publication approval. Date: 2026-10-28.

### Ownership

- `src/core/appVersion.ts` owns version parsing and comparison. Existing shortened
  versions and prerelease rules remain unchanged.
- `src/core/cumulativeReleaseNotes.ts` owns the delivered range, release identity,
  language selection, categories, counts, and source-preserving presentation data.
- `src/core/appUpdateIdle.ts` owns the pure activity projection and quiet deadline.
- `src/presentation/app-shell/appUpdateActivity.ts` is the app-root-owned singleton.
  It carries ephemeral busy scopes, not tasks, permissions, or installed versions.
- `src/components/updates/GlobalApkUpdatePrompt.tsx` offers eligible automatic
  confirmations. `useApkUpdatePrompt.tsx` shares consent with manual checks.
- `apkUpdateTarget.ts` freezes the artifact and notes before confirmation.
  `apkUpdateDeliveryCoordinator.ts` owns one preparation and target-bound approval
  at the mounted root. The older combined coordinator is not the live UI owner.
- `apkUpdateDeliverySession.ts` projects that owner's ephemeral state and routes
  UI commands; it is not another task or installation registry.
- `useAutomaticApkUpdateInstall.ts` adapts preparation, idle handoff and notification
  ports. Delayed feedback cannot overwrite a newer stage. Settings and automatic
  confirmations share this owner across routes.
- `src/core/apkAutomaticDownloadPolicy.ts` qualifies the explicit Wi-Fi policy.
  `useAutomaticApkUpdatePreparation.ts` observes network/settings/foreground events
  only for enabled available targets; it never supplies installation approval.
- `src/modules/settings/updateReminders.ts` remains the durable reminder-policy
  owner. Manual/automatic ownership remains in `apkUpdateInteraction.ts`.
- `src/platform/native/githubReleaseChannel.ts` owns bounded GitHub transport.
  `androidApkUpdates.ts` remains the APK effect boundary: preparation, an
  authenticated in-memory capability, final integrity revalidation, disposal and
  the guarded Android installer handoff.
- `src/core/appUpdateCheckScheduler.ts` owns one foreground check deadline/request.
  `useScheduledApkUpdateCheck.ts` binds hydration, cache-cleanup, network, channel
  and successful-check persistence to that pure scheduler.
- `src/core/updateCatalog.ts` owns the bounded V1 catalog and canonical encoding.
  `signedUpdateCatalog.ts` owns pinned-trust verification and metadata evidence.
- Settings' `loadUpdateCatalogTools` is the lazy public entry for verification,
  compatible artifact selection, explicit change inclusion and checkpoint CAS.
  Its private `updateCatalogSelection.ts` performs no installation effects.
- `scripts/release-plan.js` binds read-only Git observations to
  `release-plan-contract.js`. `updates/release-policy.json` owns the planning policy;
  `updates/changes/*.json` are pending records, not historical release notes.
- `scripts/verify-update-catalog.js` is a local-file verifier using Node's
  Ed25519 primitive. There is no active application cryptographic adapter,
  production trust file, checkpoint store or catalog endpoint.

No generic event bus, second run registry, model-driven idle detector, or new
installation engine is introduced.

### Complete Cumulative Notes

Select the range `(actually installed, selected artifact]`. Build codes
distinguish equal-version rebuilds and add lower/upper artifact fences. Source
version bounds still apply even when source-only releases keep a build code
unchanged: do not advertise a future source version just because its code equals
the selected APK's code, or drop an intermediate source-only change just because
its code equals the installed code. Sort changes newest-first by source version
and then build, with stable source tie-breaking.

Count real distinct release records, not the difference between version numbers.
Forty releases can contain fifty changes. The first and last labels belong to the
actual fetched records; missing intermediate integers are not invented releases.

GitHub release IDs identify records; legacy payloads use the tagged source or a
canonical version/build fallback. Exact repeated transport snapshots are removed.
Identical changes in different releases and repeated bullets in one release stay
visible. Conflicting snapshots stay visible and make completeness false.

Select the requested Chinese, English, or Japanese details block before parsing.
Known headings map to features, improvements, fixes, and privacy. Nested list
details and code remain attached to their top-level change. Unclassified text and
publication notices remain in a separate category. Each change retains its source
version and release identity.

Empty notes still count as a fetched release and produce an incomplete-history
warning. Missing target records, unknown completeness, metadata failures, response
limits, timeouts, and conflicting records cannot be called complete. A missing
translation uses a deterministic available-language fallback with an explicit
notice. Do not clip source prose or substitute generated highlights. Long
categories materialize in explicit fifty-change render batches with a remaining
count and show-more action. Counts use the complete catalog, not rendered rows;
all remaining changes stay accessible without nesting a virtual list in the
dialog's ScrollView.

Issue links remain explicit HTTP(S) actions; credential-bearing and script URLs
are not executable links. No remote images or embedded HTML are fetched/executed.
The shell does not eagerly load another Markdown renderer.

Legacy line-derived change IDs are stable inside the frozen source snapshot,
not permanent identities across edited GitHub bodies or translations. The V1
structured catalog supplies durable change IDs; the legacy live reader is not
silently migrated to it.

### Quiet-Time Policy

Automatic prompting requires known foreground state, no blockers, eligible
hydrated preferences, no pending dialog, and a continuous five-second quiet
period. A deadline rechecks the live state before claiming confirmation.

Activity comes from root gestures/navigation, keyboard events, input focus,
composer drafts/sending/voice, settings drafts and operations, document editing
and revision proposals, native overlays, active streams, and actual invocation
scopes. Ending a blocker starts fresh quiet time. Held/multi-touch gestures cannot
expire into a prompt; cancellation/background transition releases their scopes.

The execution host exposes only aggregate invocation activity. Persisted running
status alone is not execution activity or CPU authority. Waiting and cleanup
scopes keep their actual invocation lifetime; observers cannot change it.

Android window blur is a blocker, not an AppState background transition: an
app-owned modal must not immediately cancel itself. Real background transitions
abort unapproved automatic confirmations without saving an ignore. Returning to
the foreground permits a fresh quiet-time attempt.

The browser bridge additionally observes visibility, window/input focus, keyboard,
pointer, and wheel events. APK availability remains Android/distribution-gated.

There is at most one idle deadline per pending offer and no polling loop. A
refused manual/automatic claim waits for another activity event. Equivalent
artifact objects or refreshed notes do not reset quiet time; the latest notes are
frozen when the dialog opens, not substituted while it is being read.

Five seconds of inactivity is a heuristic, not proof that the user is not reading.
The policy cannot infer attention or every external/OEM overlay. Upstream controls
that keep private modal state need a verified activity signal before future Web
OTA prompting relies on them. Native notification-drawer, hardware-keyboard,
accessibility, OEM window-focus, and lifecycle behavior still need device evidence.

### Consent And Installation

The shared prompt returns the frozen approved artifact, not a boolean granting
permission to use a later `latest` value. The dialog records explicit consent
synchronously before its promise settles. Reminder changes or newly discovered
targets cannot revoke or replace that already-approved artifact.

Manual checks abort unapproved queued/displayed automatic confirmations without
recording an ignore. Explicit ignores and never-remind preferences remain
persisted; manual checks remain available. Teardown or automatic interruption
is not an explicit ignore.

Preparation and installation approval are separate. Optional default-off download
cannot open an installer. Enabling it explicitly accepts connected, reachable
Wi-Fi while foreground and the configured app proxy is off. Wi-Fi is not proof
of unmetered networking: Expo does not reliably expose metering, and the three
language consent names hotspot, VPN and system-routing charges. Unknown
connectivity/type/reachability/proxy state fails closed. Loss of this policy
cancels only unapproved preparation; it does not revoke a user-approved target.

The one root coordinator rejects conflicting targets and freezes version/build,
asset URL/hash/size/source and notes. Consent received during automatic preparation
promotes only the identical target. Confirmed manual delivery survives route
changes, while an unapproved confirmation is aborted on route/channel replacement.
Cancelling review is not an ignore; cancelling a pending update does not
implicitly ignore its version or alter the installed baseline.

Verified preparation releases its own busy scope before idle waiting. Handoff
needs known foreground state, no activity blockers, five seconds of quiet and
dialogs explicitly known absent. Read-only cumulative notes remain available
while waiting and pause handoff as a dialog, without a consent or delivery command.
Neither waiting nor preparation stops Agent work or restarts a gateway.

Native preparation is pinned to an official HTTPS GitHub release, required
SHA-256/size and a unique cache filename. A frozen capability authenticated through
a private WeakMap cannot be recreated from a URI or cloned metadata. Bytes are
reverified before handoff; cancellation, capability revocation and the live idle
guard are rechecked after content-URI conversion and the opening-progress callback.
Missing guards defer rather than install. Restart/cache loss requires a new
preparation; no durable capability or installed receipt is inferred.

Cancellation retains the active operation fence until native settlement and
suppresses stale progress/busy results. Cancelling and final-validation state stay
visible in Settings until the irreversible handoff begins. Notification requests
carry an owner and revision; deferred progress cannot replace waiting or terminal
feedback. Prepared/waiting feedback stops the earlier transfer foreground service.
The optional banner does not suppress integrity-error notices, consent or the
Settings pending state. Notification visibility is not background scheduling
authority or proof of a reliable unattended transfer.

The native boundary still validates distribution, tag/app/manifest identity,
supported assets, file size, full SHA-256, cancellation, cache cleanup, and the
single-installer lock. Notes and consent do not bypass these checks. Google Play
builds cannot acquire external APK installation authority.

Opening the system installer is handoff, not upgrade success. Neither it,
download completion, ignore, backgrounding, nor reading notes advances the
installed baseline.

### Source Releases Versus Installable Releases

Both channels query actual published GitHub release records, not a source-tag
feed or the stable-only latest endpoint. Stable excludes preview publications;
every-release includes qualified published previews. Draft/unpublished/source-only
records cannot qualify. Tagged app metadata still decides which native APK is
newer and compatible, rather than advertising every source change as installable.

Discovery is not qualification: the selected candidate still needs its tagged
manifest, matching release assets, ABI/variant selection, and integrity metadata.
Malformed qualification does not silently fall back to an unverified package.

The shared release API transport allows at most ten pages of one hundred records,
four parallel metadata requests, bounded response bodies, and a fifteen-second
catalog/history budget. Fallback discovery and qualification also share an
additional fifteen-second deadline. Incomplete APK discovery fails closed;
optional note-history failure does not invalidate an already-qualified APK.

Source-only intermediate changes can be included when a later qualified artifact
contains their source range. Changes after the selected artifact cannot appear
as delivered. The current live reader assumes the repository's monotonic tagged
build metadata; the offline V1 catalog instead records source inclusion explicitly.

### Signed Catalog And Offline Verification

The V1 catalog retains distinct release, change and artifact records. Artifacts
name exact `includedReleaseIds` and `changeIds`, including releases with no
changes. Applied release/change receipts determine what remains to display;
version subtraction, missing integers and text similarity are not delivery
evidence. Each change retains its source commit, category, platforms and
localized text. Source records and artifact membership must cross-reference
exactly; future, out-of-platform and native-only OTA changes are rejected.

`islemind.update-catalog.v1`, `islemind.signed-update-catalog.v1` and
`islemind.update-catalog-checkpoint.v1` are separate contracts. The restricted
project canonical JSON format accepts only bounded plain data, valid Unicode and
safe integers. It is not a claim to implement all of RFC 8785. Missing/unknown
fields, duplicate IDs or JSON fields, ambiguous encodings, unsafe numbers,
accessors, class instances and malformed references fail closed. The byte budget
is 1 MiB, structural depth 24, and node budget 100,000; collections have additional
bounds. File-based CLIs reject malformed UTF-8 rather than hash replacement text.

Ed25519 signs `islemind.signed-update-catalog.v1\nKEY_ID\nCANONICAL_PAYLOAD`.
Public keys are 32-byte lowercase hex and signatures are 64-byte lowercase hex.
The catalog cannot supply its own trust: externally pinned key identity,
repository, channel, key validity/revocation, catalog validity and minimum
sequence are checked. Catalog lifetime is at most seven days. Verification has
a five-second default deadline, a ten-second maximum and cancellation cleanup.
Live adapters must provide the current-clock callback to recheck validity after
asynchronous verification; artifact selection always requires a current `nowMs`.

Checkpoints are monotonic within a repository/channel namespace. Lower sequence
is replay; the same sequence with different payload SHA-256 is equivocation.
The same sequence and digest may be accepted idempotently. Key/channel changes
do not silently migrate checkpoint state. Verification returns frozen,
private-identity-authenticated `VerifiedUpdateCatalog` evidence; decoding,
copying or casting another object cannot manufacture it. Settings proposes a
compare-and-set checkpoint write so a stale concurrent response cannot replace
a newer accepted checkpoint. The external store owns persistence and cancellation
semantics; this phase provides no production store.

APK candidates use actual native build code, ABI preference and variant.
OTA candidates require explicit opt-in, matching runtime fingerprint, native
build bounds and a newer independent OTA sequence. Both require a pinned
artifact origin and non-quarantined status. Stable catalogs reject prereleases.
Google Play distribution obtains neither external APK nor OTA authority.
Candidates and verified metadata are not file-integrity, consent, activation or
installed-version receipts.

The Node verifier reads explicitly named local catalog/trust/checkpoint files
and emits a proposed checkpoint. It never downloads, writes the checkpoint,
records an update as applied, or creates production keys. Its shared TypeScript
loader executes only the fixed source-contract whitelist, never catalog data,
and installs no process-wide compiler/alias hook.

### Source-Bound Release Planning

Plans choose `skip`, `accumulate`, `native-candidate`, `ota-candidate` or `blocked`.
Every result has `executionAllowed: false` and `publicationApproved: false`;
candidate build flags describe required qualification, not permission to execute.
Documentation/tests and explicitly declared no-delivery internal changes may
skip publication. Routine deliverable changes remain pending impact review,
regardless of count or age. Review scope, user impact, importance and validation
before selecting delivery. Mark a relevant unpublished record `important` when a
single change or accumulated batch warrants delivery, or `security` for an actual
security impact. A candidate includes all pending deliverable IDs without changing
other routine records. It never bypasses trust, required checks or user consent.

The plan binds pending stable-ID records, exact changed paths, immutable source
commit/tree, paired UI revision, native-input fingerprint and the independently
owned publication state. Renames retain both old and new paths. Unknown runtime
paths, missing records, undeclared native changes, edited published IDs, unknown
publication state or an unqualified OTA runtime cannot authorize delivery.
Offline user-guide source is runtime content, not a docs-only exemption.
Standalone validation-script and version-only edits have bounded runtime
projections. Unknown scripts and installation/packaging hooks remain native
inputs; literal script dependencies are retained, and dynamic script selection
retains all script definitions. Unknown manifest fields remain conservatively
significant. An input fingerprint is not proof of a hermetic native build or an
OTA-compatible binary; actual runtime/artifact qualification remains separate.

The CLI accepts only full commit IDs and uses read-only Git argument arrays,
bounded output/deadlines and `GIT_OPTIONAL_LOCKS=0`, clearing ambient Git directory
and index overrides. Canonical router names (`[id]`, route groups and
`+native-intent`) and versioned `@` patch names are valid, not shell expansions.
Traversal, control/shell characters, symlink/submodule tree entries and workspace
reads escaping the real root are rejected. Immutable planning rechecks source
and paired-UI state before returning. Explicit `--worktree` captures raw-byte
observations but is always a blocked preview; it never silently substitutes
mutable files for an immutable plan. Before this work is committed, use that
explicit preview rather than expecting new policy files to exist in HEAD.

`architecture-gates.yml` runs the contracts and the read-only planner on PR/manual
dispatch with `contents: read`, full source history and no persisted checkout
credentials. It has no privileged PR trigger or new build/publish job. The
separate APK workflow defaults to signed candidate artifacts; uploading them to
an existing Release requires its explicit `publish_release` input. Light validation, source-push approval,
artifact packaging and publication remain independent gates. No production
publication state is inferred from version labels or created by the planner.

### Runtime Delivery Workflow: Next Acceptance Scope

The requested runtime flow is:

`scheduled check -> channel-qualified discovery -> optional download -> verified preparation -> wait for quiescence -> approved activation -> startup acknowledgement`.

At the end of Phase 2 these settings were not exposed and the live APK path used
its existing 24-hour startup check and combined download/installer handoff.
The following requirements govern Phase 3; its implementation status is
recorded separately below rather than implying that all adapters are complete:

| Concern | Required policy |
| --- | --- |
| Check frequency | Automatic checks can be disabled; select 30 minutes, 1 hour, 6 hours or 24 hours. Use one deadline, single-flight requests, bounded backoff and server retry timing. Resume missed work on foreground/network recovery; do not promise precise background mobile scheduling. |
| Channel | Stable receives only stable eligible published artifacts. Every-release includes eligible stable and preview publications, never drafts, quarantined artifacts or every source commit. Keep independent trust/checkpoints per channel; the every-release reader must not depend solely on GitHub's stable-only `releases/latest` endpoint. |
| Preparation | Automatic download is independent and off by default. Metered/unknown network or proxy conditions require an explicit policy or manual approval. Preserve the selected artifact identity, SHA-256, size, source and runtime requirements. |
| Download source | Official GitHub is the default; mirrors are optional transports with pinned origin/redirect policy. A mirror cannot supply trust, rewrite the selected artifact, bypass checksum/signature verification or silently change source after approval. |
| Activation | Downloading does not approve installation/restart. Manual confirmation is the default; waiting for idle and automatic activation require explicit opt-in. Preparation, pending activation, activation attempt and acknowledged applied state are separate. |
| User controls | Show cumulative notes and prepared/pending state. The top-bar reminder is configurable independently of checking/download and never hides integrity failures. Cancel revokes pending activation without marking installed or implicitly ignoring a version. An immediate action stays bound to its captured artifact and cannot silently interrupt active Agent work. |

UI quiet time is not gateway quiescence. Restart-capable targets must acquire an
exclusive, revision-fenced admission/drain lease from the existing execution
owner: active requests, tool/effect work and unsafe writes must drain, and no new
request may enter between the empty check and activation. Unknown activity fails
closed. Waiting does not cancel running work; lease acquisition/recheck failure
reopens admission and reports the pending update rather than restarting anyway.
No second run registry or restart engine is introduced in this phase.

APK installation is a user-confirmed operating-system handoff, not a generic
gateway restart. OTA/gateway/web adapters need their own compatible activation
and recovery evidence. Keep distinct applied-native, applied-OTA and
read-changelog receipts. Persist applied state only after the new compatible
runtime starts and acknowledges its identity; preparation, restart intent and
remote success are insufficient. Interrupted activation must retain the last
known-good runtime, with bounded startup recovery and explicit rollback policy.

Future agent iteration requires explicit objectives, budget, permitted
repositories, stop conditions and review/PR policy, with no production secrets
by default. A model may draft a plan; deterministic gates decide admissibility.
Packaging caches, immutable artifact binding, protected publication environments,
least-privilege credentials and separate source-push approval remain mandatory.
Building less often does not mean skipping validation or promising native hot
patches. `hotUpdateMode` remains disabled; no live endpoint, OTA runtime, hosted
service, signing key, automatic commit/push or publication job is enabled here.

### Evidence Boundary

Phase 3 Milestone 1 adds configurable 30-minute/1-hour/6-hour/24-hour foreground
checks and stable/every-eligible-release selection. Both channels discover
published GitHub release records, exclude drafts and unqualified APKs, and
validate previews against their tagged native metadata. No signed-catalog
transport or checkpoint owner is enabled by this legacy GitHub reader.

`useScheduledApkUpdateCheck` is admitted only after successful settings hydration
and staged-file cleanup. Its scheduler owns one deadline and one active request,
records successful checks under the selected channel, discards stale channel
responses, and respects bounded exponential/server retry delays. Unknown
connectivity and background state defer work; foreground/network events resume
overdue checks. This is not exact background mobile scheduling.

The defaults remain stable, 24 hours, manual installation and automatic download
off. Milestone 1 passes 159 focused host tests. Milestone 2's shared runtime passes
161 tests across ten focused suites, including exact production quiet timing,
network-policy races, prepared review/read-only notes, cancellation while
revalidating, conflicting approval, root lifetime and deferred notifications.
Type checking and dependency/boundary/module/architecture/Settings gates pass.
Final Phase 3 acceptance passes 25 focused suites / 406 tests, 336 full serial
Jest suites / 4,163 tests and 94 real SQLite tests. A reproduced manual-consent
race is covered: synchronous approval survives a panel change before the
confirmation promise settles, without substituting later asset metadata.

Three stable-ID Phase 3 change records cover check policy, verified preparation
and idle consent. The read-only worktree release preview has no missing change
coverage and remains blocked on mutable source and missing publication state:
execution/publication authority stays false and no build is requested.
On 2026-10-28 the mobile-layout source contracts were aligned with the existing
alias-to-root handoff and paused-activity precedence without changing runtime
behavior. Thirteen test fixtures now explicitly name native input doubles
`MockPressable`; the production UI naming gate is unchanged. Two route-handoff
lifecycle cases cover deferred Home mounting and root-composer retention.
Both mobile-layout modes and UI naming pass, as do 13 affected suites / 382 tests,
336 full serial Jest suites / 4,165 tests, 94 real SQLite tests, type checking and
dependency/boundary/module/architecture gates. These are host-only results, not
native navigation/layout or release-artifact qualification.

The first implementation includes pure range/count/language tests, rendered
forty-release/fifty-change UI tests, native-activity bridge tests, prompt/manual
ownership tests, real reminder persistence composition, frozen-target tests,
coordinator cancellation/teardown tests, and delayed-notification fault schedules.
Phase 2 adds real Ed25519 known-vector checks, tampering/expiry/replay fault
schedules, strict schema/UTF-8/budget checks, artifact compatibility and concurrent
checkpoint acceptance, deterministic planning, disposable Git-tree/dirty-preview
fixtures and read-only CI contract checks. These are host/offline evidence only.

Host tests and architecture gates do not establish Android installation, actual
window-focus ordering, scrolling performance on large histories, sustained Hermes
memory, startup p95, OTA recovery, or release readiness of a new artifact.
Keep those qualifications separate. Source/build versions and release metadata
are unchanged by this work.
