<p align="center">
  <img src="assets/icon.png" width="120" height="120" alt="IsleMind 应用图标">
</p>

<h1 align="center">IsleMind</h1>

<p align="center">
  本地优先、执行可控的 Android 端侧 Agent 平台
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文 · <a href="README.ja.md">日本語</a>
</p>

## IsleMind 是什么

IsleMind 将模型服务商、对话、知识与记忆、Agent 任务以及工具集成集中在一个端侧 Agent 平台中。应用以 Android 为主要平台，强调本地数据所有权、明确的网络边界和可恢复的执行过程。已配置的服务与自动更新的公共模型目录会按下述边界访问网络。

### Agent 闭环

**LLM 决策 → Harness 调度与约束 → 端侧执行 → 执行回执 → LLM 再决策。**

- **LLM**：根据任务和真实执行结果选择下一步工具或给出答复，不直接拥有设备权限。
- **Harness**：冻结工具与上下文范围，校验参数、权限和预算，调度执行并持久化等待确认、取消、失败和恢复状态。
- **端侧运行时**：通过 Tasks 和平台适配器执行工作区、知识检索及已授权的 Android 能力，返回可追踪的结果；不提供无限制 Shell、权限绕过或不确定副作用的自动重放。

端侧指执行控制与数据落在设备上，不代表所有 LLM 推理离线。服务商推理和已启用的网络工具仍会访问网络。详见[架构与执行边界](docs/architecture/architecture.md#16-agent-harness)。

## 主要能力

- **模型服务商管理**——配置 API Key、Base URL、协议、模型与能力开关；支持模型发现、批量导入、可用性检查、用量查询和运行诊断。
- **广泛的协议兼容**——支持 OpenAI、Anthropic、Gemini、xAI、DeepSeek、Qwen、GLM，以及 OpenAI-compatible 和 Anthropic-compatible 中转端点。
- **对话工作区**——管理多会话、流式回复、推理状态、来源引用、附件、草稿、消息操作和生成状态。
- **知识与个人上下文**——导入知识文档，维护个人记忆和对话上下文，并通过本地索引与 embedding 模型完成检索增强。
- **Agent 与任务执行**——提供步骤状态、取消与恢复、工具授权、执行证据，以及结构化工作产物的质量门槛、复制交接和继续提示。
- **工具与集成**——支持 MCP、Skills、内置工作区工具、联网检索、语音和 Android 设备能力；工具按配置与授权规则执行。
- **主题与语言**——提供极简、莫奈、Material 3、液态玻璃和 Animal Island UI 主题，支持浅色、深色、跟随系统和自定义强调色；界面支持简体中文、English 和日本語。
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

| 项目 | 值 |
|---|---|
| 当前源码版本 | `1.1.149` |
| 源码 Android 版本码 | `274` |
| APK 候选版本 | `1.1.2` |
| APK 候选 Android 版本码 | `127` |
| APK 候选渠道 | 预览版 |

源码版本可以领先于 APK 候选版本。官网与更新清单当前记录 1.1.2 预览候选，清单尚未登记已发布资产或发布日期；可下载文件以 [1.1.2 Release 页面](https://github.com/domidoremi/IsleMind/releases/tag/v1.1.2) 的实际附件为准。

### 当前源码更新亮点

- 取消排队中的任务时，后续执行请求不会再抢先启动任务。重复取消也不会产生冲突。
- 手动检查更新完成或延长检查间隔后，尚未发出的自动检查会按新时间执行。
- 恢复流程不再误暂停正在启动的助手。此时若停止、暂停或转向请求发生冲突，可以稍后重试。
- 取消知识检索后，不再启动仍在等待加载的检索与向量查询。
- 取消一次高级知识检索不再导致其他并发检索失败，也不会重复已完成的索引初始化。
- 上下文自测中的高级检索失败后，会停止其余并行索引任务。
- 取消一次混合知识检索不再导致其他并发检索失败，也不会重复已完成的索引初始化。
- 混合知识检索或 MCP 发现失败后，会停止其余并行请求。
- 离开已保存 Agent 管理页后会释放忙碌状态，返回时旧操作不再覆盖页面。
- 离开场景页会释放等待中的预览和会话捕获，返回后可重新尝试；草稿和已开始的写入继续保留。
- Mem0 导入会正确区分已完成保存、写入期间取消和存储失败的结果。
- 离开桌面连接页或更换连接后，旧操作不会再覆盖页面或干扰新操作。
- Android 9 及以前的 Downloads 导出失败时会清理未完成文件，并保留已有同名备份。
- 选择了文档但缺少文档快照的备份，会在预览或恢复前被拒绝。
- MCP 参数错误会保留有效会话，失效会话会在下一次调用时重新协商；并发调用与取消初始化不会再混用协商状态。
- 并发复制 Tavern 工作区时，各副本会分别保留，不再互相覆盖。
- 修复文档首次保存或另存副本后，在编辑器切换到新文档前立即输入的内容可能无法恢复的问题。
- 修复运行诊断将不同会话的错误合并为同一修复任务、重试时可能打开错误会话的问题。
- 修复 Agent 启动页和内容举报页失焦后，过期的离开确认仍可能清空草稿或执行导航的问题。
- 修复设置页失焦后，过期的放弃修改确认仍可能清空草稿或执行导航的问题。
- 修复已保存 Agent 的管理页失焦后，等待中的导出和删除确认仍然有效的问题。
- 修复复用场景页面时，新的会话捕获请求被忽略、旧捕获结果覆盖当前页面的问题；新捕获会在替换未保存草稿前请求确认。
- 修复场景页失焦后，等待中的删除确认仍然有效的问题。
- 修复设置页失焦后，等待中的 MCP 服务器删除、知识与记忆删除或清空确认仍然有效的问题。
- 修复设置页失焦后，等待中的本地模型下载、删除和状态重置确认仍然有效的问题。
- 修复设置页失焦后，等待中的记忆审阅确认仍然有效的问题。
- 修复设置页失焦后，技能替换导入、删除、工作流状态和模板安装的等待中确认仍然有效的问题。
- 修复设置页失焦后，待处理的剪贴板与文件技能导入仍继续执行的问题。
- 修复设置页失焦后，等待中的连接删除和运行日志清除确认仍然有效的问题。
- 修复系统设置页失焦后，等待中的重置设置、清除数据和私密酒馆导出确认仍然有效的问题。
- 修复系统设置页失焦后，等待中的导入恢复与导入后记忆审阅确认仍然有效的问题。
- 修复离开会话历史或系统设置页、刷新搜索结果时，等待中的会话删除确认仍然有效的问题。
- 任务启动失败后，草稿保留原先选择的助手。助手不可用时，可以自行选择替代助手后重试。
- 备份中的会话更新时间含小数时，会话历史、全文搜索和任务来源选择器可以正常翻页。
- 从搜索结果重命名的会话会继续显示在历史中，即使读取更早一页失败后重试也能找到。
- 历史列表停止滚动后，如果当前会话已移出屏幕，会显示「查找当前对话」按钮。
- 文档删除后会从目录移除，即使删除时已有一次刷新在进行中。
- Web 知识库阅读页刷新时，如果当前获得焦点的页头控件被移除，键盘焦点移到阅读页标题。
- 任务输出翻页时，表情符号等补充平面的 Unicode 字符保持完整。
- 摘录写入草稿期间，可以切换到其他来源继续添加摘录。返回原来源后，本次选择会保留，即使之前的写入此时才完成。
- 用带重音的文字搜索任务历史时，等价的 Unicode 写法都能匹配同一条任务。
- 重新加载文档时，如果临时无法清除恢复记录，草稿仍然保留，可以再次加载或另存副本。
- 请求停止任务后，任务历史会显示「正在停止」直至完成，与任务详情保持一致。
- 修复新消息保存期间旧会话历史发生变化后，结构化回复仍使用过期历史而无法启动的问题。
- 文档预览到达长度上限时，表情符号等补充平面的 Unicode 字符会保持完整。
- Markdown 消息导出在开始分享前取消时，会清理已写入的缓存文件。
- 防止并发创建助手运行时，同一运行 ID 在异步准入检查中被重复放行。
- 从相册或相机选择图片时，附件文件内容与 MIME 类型保持一致。
- 并行知识检索取消或失败后，会等待已启动的查询结束，再释放本地执行许可。
- 任务在启动读取期间被成功取消后，会正确报告取消结果。
- 旧任务结束时，不会再删除同一消息当前任务的活动映射。
- 便携式恢复在助手占位消息等待写入期间开始时，回复不会继续启动。
- 旧的流清理注册结束时，不会再移除同键的新任务。
- 后台任务替换时即使旧任务同步重入注册，新租约仍会被登记并可正常取消。
- 无障碍超时查询快速完成或失败时，会清理未使用的兜底计时器。
- 含有相似 DeepSeek 域名文本的中转地址不再被当作官方服务商，也不会因此显示历史模型 ID。
- 便携备份导入会在预览或恢复前拒绝空白会话 ID。
- 便携备份导入会在预览或恢复前拒绝空白服务商 ID。
- 便携备份导入会在预览或恢复前拒绝包含重复服务商 ID 的备份。
- 便携备份导入会在预览或恢复前拒绝重复技能或 MCP 服务 ID。
- 已取消的会话分页请求会在启动 SQLite 读取前停止。

[完整源码更新说明](docs/release/v1.1.149.md) · [最新 GitHub 发布页（1.1.46）](https://github.com/domidoremi/IsleMind/releases/tag/v1.1.46)

### APK 变体

- `no-model`——默认构建，不内置本地 embedding 模型，本地全文检索仍可用。
- `with-model-small`——内置标准小型 RAG embedding 模型，需在目标设备完成原生资格验证。
- 多语言 embedding 标记为 **EXPERIMENTAL / OPT-IN（实验性／主动启用）**，不阻塞默认候选资格验证。
- 架构分包与 `universal-64` 仅在 Release 实际附带对应 APK 和 `.sha256` 时可下载。

## 开发环境

- [Bun 1.4.2](https://bun.sh/)（依赖安装与脚本运行）
- Node.js（部分项目脚本的运行时）
- JDK 25
- Android SDK
- Android Platform Tools / ADB
- Android 模拟器或启用 USB 调试的真机

`bun.lock` 是权威依赖锁文件，请勿混用其他包管理器更新依赖。

## 获取源码

```powershell
git clone https://github.com/domidoremi/IsleMind.git
cd IsleMind
node scripts/prepare-animal-island-ui.js
bun install --frozen-lockfile
bun run doctor
```

RN 主题 fork 必须与 IsleMind 位于同级目录。`bun install` 直接链接并构建其声明；通用主题组件问题在 fork 修复，不在 IsleMind 重复移植。职责边界与 CI/EAS 配置见 [UI 接入说明](src/components/ui/isle/README.md)。

准备脚本默认固定与当前源码配套、已保存的 UI 提交。可用 `ANIMAL_ISLAND_UI_REF` 覆盖，但必须是兼容的完整提交 SHA，不得使用浮动分支。脚本检查 HEAD 和源码干净状态，不重置已有工作。如果为 GitHub 工作流覆盖默认值，EAS 环境也需单独设置同一值；未设置变量时两者均使用源码中的固定值。最终源码验证要求见[发布前提](docs/release/google-play.md#配套构建输入与并发边界)。

## 运行 Android

启动 Metro：

```powershell
bun run start --localhost
```

连接 Android 设备并启动应用：

```powershell
adb devices
adb reverse tcp:8081 tcp:8081
bun run android --device <设备名称> --no-bundler
```

## 项目结构

```text
app/              Expo Router 页面与路由入口
src/core/         共享纯类型、协议与基础契约
src/modules/      业务模块及其公开 API
src/platform/     存储、网络和原生平台适配
src/bootstrap/    依赖装配与运行时组合根
src/presentation/ 展示层控制器与用例桥接
src/components/   React Native 界面组件
scripts/          测试、审计、诊断与本地发布脚本
plugins/          项目内 Expo / Android 原生插件
docs/             架构、公共 API 与技术决策
```

[文档索引](docs/README.md) 汇集架构约束、模块公共 API、验证要求与技术决策。

## 常用验证

```powershell
bun run type-check
bun run test:architecture-boundary
bun run test:architecture-contract
bun run test:walking-skeleton
bun run test:task-runtime
bun run test:provider-intelligence
bun run test:product-mobile-layout
```

## 资源与署名

- Isle UI 是 [animal-island-ui](https://github.com/guokaigdg/animal-island-ui) 的 React Native 适配实现；上游许可证为 CC BY-NC 4.0。
- 本地模型目录：[assets/models/catalog.json](assets/models/catalog.json)
- 模型来源与署名：[assets/models/NOTICE.md](assets/models/NOTICE.md)
- 品牌源文件：`assets/brand/source/`
- 运行时品牌资源：`assets/brand/generated/`
