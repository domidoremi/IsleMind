<p align="center">
  <img src="assets/icon.png" width="120" height="120" alt="IsleMind 应用图标">
</p>

<h1 align="center">IsleMind</h1>

<p align="center">
  在 Android 上用 AI 聊天、查资料、整理文档
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文 · <a href="README.ja.md">日本語</a>
</p>

## IsleMind 是什么

IsleMind 是一款 Android AI 助手。先添加你使用的模型服务商，选好模型，就可以开始对话。

例如，在聊天里附上会议记录，问：“有哪些待办？请列出负责人和截止日期。”

对话和设置默认保存在设备上。使用在线模型时，你的问题和相关内容会发给所选服务商。AI 需要调用工具时，IsleMind 会先检查权限。需要你确认的操作会等你同意后再执行。[了解工具如何运行](docs/architecture/architecture.md#16-agent-harness)

## 主要能力

- **模型服务商管理**——配置 API Key、Base URL、协议、模型与能力开关；支持模型发现、批量导入、可用性检查、用量查询和运行诊断。
- **广泛的协议兼容**——支持 OpenAI、Anthropic、Gemini、xAI、DeepSeek、Qwen、GLM，以及 OpenAI-compatible 和 Anthropic-compatible 中转端点。
- **对话工作区**——管理多会话、流式回复、推理状态、来源引用、附件、草稿、消息操作和生成状态。
- **知识与个人上下文**——导入知识文档，维护个人记忆和对话上下文，并通过本地索引与 embedding 模型完成检索增强。
- **Agent 与任务执行**——提供步骤状态、取消与恢复、工具授权、执行证据，以及结构化工作产物的质量门槛、复制交接和继续提示。
- **工具与集成**——支持 MCP、Skills、内置工作区工具、联网检索、语音和 Android 设备能力；工具按配置与授权规则执行。
- **主题与语言**——支持浅色、深色、跟随系统和自定义强调色；界面提供简体中文、English 和日本語。
- **Android 体验**——包含安全区与键盘适配、后台状态通知、应用内更新检查、运行时诊断和故障恢复入口。

## 数据与网络边界

对话、设置、知识索引、个人上下文和服务商配置默认保存在本机。Android 通过 Expo SecureStore 保存服务商凭据；Web 通过 AsyncStorage 保存在浏览器本地存储中，存储适配层不额外加密。便携 JSON 导出不包含已保存的服务商 API Key。

以下操作会访问网络：

- AI 推理、模型发现、embedding、转录和语音服务；
- 本地模型资源下载；
- GitHub 版本检查；
- models.dev 公共模型目录的自动刷新；
- 用户启用的联网工具、MCP 服务和第三方集成。

应用在前台且在线时会自动刷新 models.dev 目录。缓存有效期为 24 小时，失败后最早 1 小时重试，请求在 20 秒后超时。请求不发送 API Key 或聊天内容；目录仅供参考，不会自动启用模型或探测服务商。

## 版本更新

[最新 GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest) · [源码更新说明](docs/release/v1.1.348.md)

### 当前源码更新亮点

- 发送失败的文字和临时附件会和原消息一起恢复，不会混入下一条草稿。
- 离开聊天页面后，待发送消息仍会阻止自动更新，直到回执、恢复或清退完成。
- 发送成功后再添加来源摘录，不会把临时附件带进新草稿。

## 文档

架构、公共 API 和技术说明见[文档索引](docs/README.md)。

## 资源与署名

- Isle UI 是 [animal-island-ui](https://github.com/guokaigdg/animal-island-ui) 的 React Native 适配实现；上游许可证为 CC BY-NC 4.0。
- 本地模型目录：[assets/models/catalog.json](assets/models/catalog.json)
- 模型来源与署名：[assets/models/NOTICE.md](assets/models/NOTICE.md)
- 品牌源文件：`assets/brand/source/`
- 运行时品牌资源：`assets/brand/generated/`
