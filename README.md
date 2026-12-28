<p align="center">
  <img src="assets/icon.png" width="120" height="120" alt="IsleMind icon">
</p>

<h1 align="center">IsleMind</h1>

<p align="center">
  Chat with AI, search your files, and summarize documents on Android
</p>

<p align="center">
  English · <a href="README.zh.md">简体中文</a> · <a href="README.ja.md">日本語</a>
</p>

## What IsleMind is

IsleMind is an AI assistant for Android. Add your AI provider, choose a model, and start a chat.

For example, attach your meeting notes and ask, “What are the action items? List who’s responsible for each one and when it’s due.”

Chats and settings stay on your device by default. When you use an online model, your provider receives your question and the relevant context. IsleMind checks permissions before running a tool. If an action needs your approval, it waits for you to confirm. [How tools work](docs/architecture/architecture.md#16-agent-harness)

## Capabilities at a glance

- **Chat and files** – Keep separate conversations, attach documents, save drafts, and pick up where you left off.
- **Hand off work** – Check structured artifacts against quality gates, then use copyable handoffs or continuation prompts to pick up the task.
- **Find useful information** – Search imported documents and personal notes, and view the sources behind answers.
- **Choose your AI** – Connect an AI service, pick a model, and check whether it is available.
- **Get help with tasks** – Use web search, speech, and device tools. Sensitive actions ask for your approval.
- **Make it yours** – Choose a light, dark, or system theme and use English, Simplified Chinese, or Japanese.

## Data and network boundaries

Conversations, settings, knowledge indexes, personal context, and provider configuration stay on your device by default. Android stores provider credentials through Expo SecureStore. The Web version uses AsyncStorage in browser local storage, with no additional encryption from the storage adapter. Portable JSON exports exclude stored provider API keys.

Network access is limited to:

- AI inference, model discovery, embeddings, transcription, and speech
- local-model resource downloads
- GitHub version checks
- automatic refreshes of the public models.dev model catalog
- user-enabled networking, MCP servers, and third-party integrations

The models.dev catalog refreshes automatically while the app is in the foreground and online. Cached data stays fresh for 24 hours; after a failure, the earliest retry is one hour later. Requests time out after 20 seconds and send no API keys or chat content. The catalog is reference data and does not automatically enable models or probe providers.

## Releases

[Latest GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest) · [Source update notes](docs/release/v1.1.439.md)

### What’s new in the source

- Compare changes to the title and body of a document against the saved version before saving. The original stays available for comparison if saving fails or a conflict occurs.
- The chat slash menu shows the model or connection assigned to each regular skill when multiple skills share a name.
- Chat and agents now exclude memories disabled, deleted, replaced, or expired during retrieval from answers and citations.
- If it’s unclear whether a schedule was created, checking looks up only the original record. If it’s missing, your draft and time are kept until you confirm creation again.
- When a main assistant task’s outcome is uncertain, refresh its history or details to check the original result and receipts without rerunning the task.

## Documentation

See the [documentation index](docs/README.md) for architecture, public APIs, and engineering notes.

## Assets and attribution

- Isle UI is a React Native adaptation of [animal-island-ui](https://github.com/guokaigdg/animal-island-ui); upstream license is CC BY-NC 4.0.
- Local model catalog: [assets/models/catalog.json](assets/models/catalog.json)
- Model sources and attribution: [assets/models/NOTICE.md](assets/models/NOTICE.md)
- Brand sources: `assets/brand/source/`
- Runtime brand assets: `assets/brand/generated/`
