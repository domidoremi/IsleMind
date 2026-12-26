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

- **聊天和文件**——分开管理多个对话，附加文件、保存草稿，并继续未完成的工作。
- **查找需要的信息**——搜索导入的文档和个人记忆，并查看回答引用的来源。
- **选择 AI 服务**——连接服务商、选择模型，并查看模型是否可用。
- **用工具处理任务**——使用联网搜索、语音和设备工具；敏感操作会先请你确认。
- **按喜好调整**——选择浅色、深色或跟随系统，并使用中文、English 或日本語。

## 数据与网络边界

对话、设置、知识索引、个人上下文和服务商配置默认保存在你的设备上。Android 通过 Expo SecureStore 保存服务商凭据；Web 通过 AsyncStorage 保存在浏览器本地存储中，存储适配层不额外加密。便携 JSON 导出不包含已保存的服务商 API Key。

以下操作会访问网络：

- AI 推理、模型发现、embedding、转录和语音服务；
- 本地模型资源下载；
- GitHub 版本检查；
- models.dev 公共模型目录的自动刷新；
- 用户启用的联网工具、MCP 服务和第三方集成。

应用在前台且在线时会自动刷新 models.dev 目录。缓存有效期为 24 小时，失败后最早 1 小时重试，请求在 20 秒后超时。请求不发送 API Key 或聊天内容；目录仅供参考，不会自动启用模型或探测服务商。

## 版本更新

[最新 GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest) · [源码更新说明](docs/release/v1.1.396.md)

### 当前源码更新亮点

- 原文档打不开时，仍可查看和复制上次保留的草稿，或将它另存为新文档。另存失败可以重试，不会覆盖原件或其他窗口的新草稿。
- 一批定时任务中途出错时，未启动的任务可以更快恢复调度，已经启动或结果待确认的任务不会因此重复启动。
- 选择性恢复时，只有 Agent 配置或没有设置记录的备份不会再重置本机主题、字号和语言。旧备份未注明语言来源时，也会保留你是否跟随系统的选择。
- 定时任务在启动前遇到系统时钟回拨时，会等到原定时间再执行，无需再等额外的锁定时间。
- 批准角色记忆时会重新对照已保存的内容。重复或冲突的记忆会标明原因并留待处理，同一组的其他变更仍可批准。

## 文档

架构、公共 API 和技术说明见[文档索引](docs/README.md)。

## 资源与署名

- Isle UI 是 [animal-island-ui](https://github.com/guokaigdg/animal-island-ui) 的 React Native 适配实现；上游许可证为 CC BY-NC 4.0。
- 本地模型目录：[assets/models/catalog.json](assets/models/catalog.json)
- 模型来源与署名：[assets/models/NOTICE.md](assets/models/NOTICE.md)
- 品牌源文件：`assets/brand/source/`
- 运行时品牌资源：`assets/brand/generated/`
