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

- **Model provider management** – API keys, base URLs, protocols, and capability switches; discovery, bulk import, availability checks, usage queries, and runtime diagnostics.
- **Protocol compatibility** – OpenAI, Anthropic, Gemini, xAI, DeepSeek, Qwen, GLM, and OpenAI/Anthropic-compatible relays.
- **Conversation workbench** – Multi-session chat, streaming replies, reasoning state, source citations, attachments, drafts, message actions, and generation lifecycle.
- **Knowledge and context** – Import documents, manage personal memory and conversation context, run retrieval-augmented generation with local embedding models.
- **Agents and tasks** – Step state, cancel/resume, tool authorization, execution evidence; structured artifacts include quality gates, copyable handoffs, and continuation prompts.
- **Tools and integrations** – MCP, Skills, built-in workspace tools, web retrieval, speech, and Android device capabilities. Tools follow their configuration and authorization rules.
- **Themes and languages** – Choose a light, dark, or system theme and adjust the accent color. The app is available in English, Simplified Chinese, and Japanese.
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

[Latest GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest) · [Source update notes](docs/release/v1.1.348.md)

### What’s new in the source

- Failed text and temporary attachments stay with the original message when recovery is needed.
- Chat sends keep automatic updates paused until a receipt, recovery, or cleanup finishes, even after leaving the chat.
- Adding a source excerpt after a sent message keeps temporary attachments out of the new draft.

## Documentation

See the [documentation index](docs/README.md) for architecture, public APIs, and engineering notes.

## Assets and attribution

- Isle UI is a React Native adaptation of [animal-island-ui](https://github.com/guokaigdg/animal-island-ui); upstream license is CC BY-NC 4.0.
- Local model catalog: [assets/models/catalog.json](assets/models/catalog.json)
- Model sources and attribution: [assets/models/NOTICE.md](assets/models/NOTICE.md)
- Brand sources: `assets/brand/source/`
- Runtime brand assets: `assets/brand/generated/`
