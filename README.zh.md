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

[最新 GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest) · [源码更新说明](docs/release/v1.1.379.md)

### 当前源码更新亮点

- 选择“回复后发送”后，即使当前回复暂停或重新打开聊天，排队的消息和附件也会等到回复结束再发送。等待期间仍可取消排队，将内容退回草稿。
- 在 Android 上导出智能体定义前会提醒你，取消分享也会保留已存入“下载”的副本。导出后可确认文件是否已保存，分享失败时可直接从“下载”中找到文件。
- 在历史记录里输入或修改搜索词后立即按回车，会等待新结果再打开匹配的会话和消息，不再清空新词或跳到旧结果。
- 工作区待审核列表空间不足时，会提示本轮更改未保存，不再挤掉旧草稿。
- 批准变更会超出角色、世界设定、记忆或场景上限时，整组变更会保留待审，已有内容不会被替换。

## 文档

架构、公共 API 和技术说明见[文档索引](docs/README.md)。

## 资源与署名

- Isle UI 是 [animal-island-ui](https://github.com/guokaigdg/animal-island-ui) 的 React Native 适配实现；上游许可证为 CC BY-NC 4.0。
- 本地模型目录：[assets/models/catalog.json](assets/models/catalog.json)
- 模型来源与署名：[assets/models/NOTICE.md](assets/models/NOTICE.md)
- 品牌源文件：`assets/brand/source/`
- 运行时品牌资源：`assets/brand/generated/`
