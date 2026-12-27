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

[Latest GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest) · [Source update notes](docs/release/v1.1.419.md)

### What’s new in the source

- Branches and new chats started from a scene no longer pick up text or documents from the new chat screen. Edits made during the first send stay with the right conversation once it is saved.
- If the first message in a branch or scene chat could not be saved, choose Edit in history to recover the draft. It stays in this session only and is never resent automatically.
- Schedules refresh as soon as a task is claimed. A stale view can no longer disable a claimed one-time task, and rescheduled requests no longer show results from an earlier schedule.
- New chats and imported conversations with a matching internal ID now keep separate drafts, excerpts and queued messages. Switching chats no longer attaches a document from the other draft, and deleting the imported chat leaves the new draft intact.
- Existing schedules resume if clearing data stops before deletion. If a later cleanup step fails, plans already deleted disappear from the list.

## Documentation

See the [documentation index](docs/README.md) for architecture, public APIs, and engineering notes.

## Assets and attribution

- Isle UI is a React Native adaptation of [animal-island-ui](https://github.com/guokaigdg/animal-island-ui); upstream license is CC BY-NC 4.0.
- Local model catalog: [assets/models/catalog.json](assets/models/catalog.json)
- Model sources and attribution: [assets/models/NOTICE.md](assets/models/NOTICE.md)
- Brand sources: `assets/brand/source/`
- Runtime brand assets: `assets/brand/generated/`
