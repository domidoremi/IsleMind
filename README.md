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
| Current source version | `1.1.255` |
| Source Android versionCode | `380` |
| APK candidate version | `1.1.2` |
| APK candidate Android versionCode | `127` |
| APK candidate channel | Preview |

The source version may lead the APK candidate. The website and update catalog currently record the 1.1.2 preview candidate; the catalog has no published assets or publication date. Available downloads depend on the actual attachments on the [1.1.2 Release page](https://github.com/domidoremi/IsleMind/releases/tag/v1.1.2).

### What’s new in the source

- Fixed manually selected desktop sessions opening after disconnecting or switching pairings, and error messages remaining after a successful open.
- Fixed requests from before a desktop session reconnects overwriting model choices, showing errors, or blocking controls. Disconnecting now stops operations that have not been submitted.
- Fixed newly created desktop sessions returning to the list or opening after disconnecting or switching pairings.

[Full update notes](docs/release/v1.1.255.md) · [Latest GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest)

### APK variants

- `no-model` – Default build; no bundled local embedding model. Local full-text retrieval remains available.
- `with-model-small` – Includes the standard small local RAG embedding model; native qualification is required for the target device.
- Multilingual embeddings are **EXPERIMENTAL / OPT-IN** and do not block default candidate qualification.
- Architecture-specific and `universal-64` downloads are available only when the release actually attaches those APKs and matching `.sha256` files.

## Development setup

Use the tool versions pinned in [mise.toml](mise.toml). Android development also needs the Android SDK, ADB, and an emulator or connected device.

`bun.lock` is the dependency lockfile. Use Bun to install dependencies.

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

More development and release checks are in the [documentation index](docs/README.md) and [release guide](docs/release/google-play.md).

## Assets and attribution

- Isle UI is a React Native adaptation of [animal-island-ui](https://github.com/guokaigdg/animal-island-ui); upstream license is CC BY-NC 4.0.
- Local model catalog: [assets/models/catalog.json](assets/models/catalog.json)
- Model sources and attribution: [assets/models/NOTICE.md](assets/models/NOTICE.md)
- Brand sources: `assets/brand/source/`
- Runtime brand assets: `assets/brand/generated/`
