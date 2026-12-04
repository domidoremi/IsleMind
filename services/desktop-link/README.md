# IsleMind desktop-link：内部离线开发版

此目录实现 Android 原生 Core → Windows Bridge → 独立测试 Agent 的远程控制链路，以及本机盲转发 Relay。只连接 Agent 协议，不提供桌面画面、键鼠、任意终端或手机本机 Harness 执行入口。

本次源码发布仅包含实现、合同与开发工具；`reports/` 是保留在开发机的历史验收归档，不随公开源码发布。本轮未执行 Rust、Android 或 Windows 构建，也未按当前源码重新验收历史运行结果。下文提及的实测范围均属于历史记录。

真实产品通过 **0/24，核心 0/8**。冻结名单和后续门槛见 [profiles/compatibility.json](profiles/compatibility.json)：同批至少 22/24 达到 L2∧M1，且核心 8 项全部通过。测试进程的成功结果不能计入分子。Gemini、OpenCode 和 Codex 的候选 Profile 均禁用；默认运行入口拒绝加载真实产品 Profile。固定 Codex 版本仅可通过显式 `conformance_test` 内部验收模式加载。11 月 26、27 日的工程任务、控制操作、故障、UNKNOWN 核对及 Android 链路结果仅保留于本地历史归档，不计为完整兼容；清单记录历史已实测产品 1 项、部分验证的 Codex 1 项。矩阵中的 `evidence` 路径只标识这些本地归档，公开源码不提供相应附件。

### 同批计分核对

在仓库根目录运行 `python -B services/desktop-link/scripts/verify-compatibility-batch.py`。当前无经审阅批次，矩阵只可申报零项通过。脚本只读本地矩阵和审阅归档，不启动 Agent，不给历史报告补分。

经授权完成真实运行及人工审阅后，矩阵可用 `reviewedBatch: {file, sha256}` 固定 `reports/` 内的单个批次索引。索引使用 `schema: "islemind.desktop-link.reviewed-compatibility-batch.v1"`，含 `batchId`、`rosterSha256`（脚本中的冻结名单指纹）和 `receipts`。每个产品最多一条回执：`productId`、同一 `batchId`、唯一 `bridgeRunId`、`source: "real_bridge_main_app"`、实际加载的 `mainAppBuildSha256`、`bridgeBuildSha256` 和 `upstreamIdentitySha256`、`l2`、`m1`（布尔值）及 `evidence: {file, sha256}`（相对于索引目录）。`upstreamIdentitySha256` 指向确认实际运行版本的身份记录；解释型启动器也须核对入口及加载包。M1 通过还需要 `actualModelStatus: "reported"` 和归档中的实际上游模型依据。

`evidence.file` 指向 `schema: "islemind.desktop-link.reviewed-product-evidence.v1"` 的产品证据摘要。摘要须从已审阅的运行归档取得，产品、批次、Bridge 运行、来源、三个运行指纹以及 `l2`、`m1`、`actualModelStatus` 须与回执一致。历史部分报告不能直接作为通过回执的摘要，即便文件指纹正确。

只要申报 L2 或 M1，产品证据摘要还须包含 `upstreamIdentityEvidence: {file, sha256}`，路径相对于批次索引目录。`upstreamIdentitySha256`、引用的 `sha256` 和该身份 JSON 原始字节的 SHA-256 必须相同。身份记录使用 `schema: "islemind.desktop-link.upstream-identity-evidence.v1"`、`source: "independent_loaded_upstream_capture"`，包含相同的 `productId`（冻结名单 ID）、`batchId`、`bridgeRunId`、`bridgeSessionId` 和 `bridgeRuntimeEpoch`，以及实际加载的 `runtimeVersion` 和 `entrySha256`（原生可执行文件或解释执行入口的 SHA-256）。解释型启动器还须由审阅者核对实际加载包，记录其 `loadedPackageSha256`；如使用包清单摘要，归档清单并保留计算方法。

身份 JSON 是验收方在同一次授权运行中根据独立观察整理的最小记录，不是上游模型报告。审阅时将实际 Agent 进程或入口和包与 Bridge 会话、运行代次及本批记录对应；仅安装版本、候选 Profile 或 Adapter 映像均不足。核验器检查身份文件摘要、字段和归属，不证明版本或进程确实如此加载；保留供人工核对的非敏感来源依据，不归档凭据、环境变量、完整命令行或个人路径。

申报 L2 时，产品证据摘要必须包含 `executionTurnRef`（Bridge 轮次 ID）、`bridgeSessionId`、`bridgeRuntimeEpoch` 和 `engineeringTaskEvidence: {file, sha256}`。附件使用 `schema: "islemind.desktop-link.engineering-task-evidence.v1"`、`source: "independent_isolated_worktree_capture"`，产品、批次、Bridge 运行、上游指纹和执行轮次须与摘要一致。填写隔离工程中一个与任务相关的 `projectFile` 相对路径（使用 `/`），以及它的 `before`、`after` 原始文件快照引用 `{file, sha256}`。新增或删除的一侧用 `null` 表示；两侧不能同时缺失或内容相同。快照须由验收方独立采集。

工程证据附件须用 `bridgeSendReceipt: {file, sha256}` 保存主应用取得的原始 `CommandReceipt`，并用 `adapterSendDispatch`、`adapterTerminalReply` 两个 `{file, sha256}` 分别保存同一原始 Adapter IPC 轨迹的派发和终结记录单行。发送回执须为同一会话的 `SEND_MESSAGE`／`SUCCEEDED`。派发是 `direction: "to_adapter"` 的 `command`，操作为 `sendMessage`，须包含非空白、最多 48 KiB（UTF-8）的任务正文。终结是 `direction: "from_adapter"` 的 `reply`，其 `seq` 较大、结果为 `UPSTREAM_STATE` 且 `turnState` 为 `COMPLETED`。两行的命令、会话、运行代次和派发尝试 ID 须一致，派发的 `assignedTurnId` 须与终结及工程轮次一致。审阅者须确认三份记录来自本批主应用经 Bridge 的同一次派发，独立核对 Agent 写入与工程结果。原始派发行会包含任务提示，只归档经授权的隔离样本；历史缺失记录不得补造。

主应用联调时，使用启用了 `conformance-trace` 的 Windows Bridge。为本次 Bridge 进程设置 `CODEX_HOME`，通过 `serve --conformance-test --codex-home AUTHORIZED_DIRECTORY --engineering-ipc-dir ABSOLUTE_PRIVATE_DIRECTORY` 启动。`CODEX_HOME` 和 `--codex-home` 必须解析到同一个现有绝对目录，且与工作目录和配置的工程目录不重叠，否则在创建 Bridge 状态前拒绝启动。此检查不读取目录内容，验收人仍须确认运行账号、凭据与任务授权。Bridge 只记录实际写入 Adapter 的发送和匹配的完成回执，写入 `adapter-engineering-<runtimeEpoch>.jsonl`，文件仅授权当前 Windows 用户。输出目录须为已有的本地私有目录；只发送已授权的隔离任务，归档时按发送命令选择对应两行，逐字节保留。该参数独立于仅记录启动映像的 `--adapter-evidence-dir`；省略参数不采集工程 IPC。采集不会替代主应用原始发送回执或审阅，也不会自动授予分数。

在获准使用的隔离主应用调试会话中，从 Android 原生 `state` 返回的 `receipts` 提取同一 `commandId` 和 `sessionId` 的终态回执。等待主应用完成 `status` 轮询并写入 outbox，核对 `operation: 2`、`status: 5`，只保存该完整 `CommandReceipt` 对象，不导出整份应用状态、数据库或日志。Bridge 在匹配 Adapter 完成回执并提交本地账本之后，将实际提交的回执作为 `bridgeCommittedReceipt` 写入原始终结轨迹行，核验器要求其与主应用留存的终态回执逐字段相同。会话状态文字、准入回执或 Bridge 的账本副本均不能替代从主应用独立采集的终态回执。没有 `bridgeCommittedReceipt` 的旧轨迹仍保留原结果，不能据此补造证据。

工程证据附件还须包含 `independentVerification: {file, sha256}`，指向验收方对变更后工程独立运行的验证回执。回执使用 `schema: "islemind.desktop-link.independent-engineering-verification.v1"`、`source: "independent_acceptance_reviewer"`，重复同一产品、批次、Bridge 运行、上游指纹、执行轮次与 `projectFile`，填写 `beforeSha256`、`afterSha256`（对应快照缺失时显式写 `null`）、`passed: true`、整数 `exitCode: 0` 及 `output: {file, sha256}`。`output` 保留验收方采用的检查与实际运行输出，不能使用 Agent 对自身检查的转述。所有附件、快照和输出路径均相对于批次索引目录。核验器只读取归档、核对摘要和回执归属，不执行归档内容，也不认证审阅者身份。审阅者仍须核实改动确由 Agent 在该轮写入、验证独立运行且覆盖任务判据；仅有文件变化、回执声明或输出存在不足以证明 L2。

申报 M1 时，产品证据摘要必须包含用于验收的 `executionTurnRef`（Bridge 轮次 ID）、`bridgeSessionId`、`bridgeRuntimeEpoch` 和 `actualModelEvidence: {file, sha256}`。附件使用 `schema: "islemind.desktop-link.actual-model-evidence.v1"`、`source: "native_upstream_reported_model"`，须记录同一 `productId`、`batchId`、`bridgeRunId`、`upstreamIdentitySha256`、`executionTurnRef`，以及 `actualModel`、`bridgeReport: {file, sha256}` 和 `rawUpstreamReport: {file, sha256}`。路径均相对于批次索引目录。

`bridgeReport` 保存原始 Bridge `RuntimeEvents` 消息的完整合同 JSON，包含实时事件或重连回放的批次字段、每条事件的序号及控制修订号；模型摘要或会话快照不能替代该消息。该消息须对应同一会话和运行代次，且目标轮次恰有一条 `TurnModelReported`：`report.kind` 为 `MODEL`（整数 `2`），`modelDisplayId` 与 `actualModel` 相同，`sourceEvidenceDigest` 为 `rawUpstreamReport` 原始记录字节的 SHA-256。采集时由 Adapter 从实际收到的上游报告计算该摘要，验收方不得事后填写或重写 Bridge 事件。审阅者还须对照当批录制的关联记录，核实实际 Bridge 运行、原生会话和轮次，以及产品报告字段确实指执行模型。设置、请求值、`NOT_REPORTED` 和只声明目的模型的 `AUTO_ROUTE` 均不计 M1。当前尚无符合该条件的真实 `MODEL` 报告；历史记录保留原结论。只归档授权的隔离样本；含凭据或原用户资料的原始记录不得入库。

Codex 的 `model/rerouted` 只报告路由目标，`turn/start` 只请求模型，固定版 app-server 的 `turn/completed` 不含轮次级实际模型。即使归档摘要和轮次一致，核验器也会拒绝这些记录的原生 JSON 或采集轨迹，以及任何 `to_upstream` 轨迹。若未来版本为完成通知增加明确的实际模型字段，须先核对新版协议并更新规则。Codex 附件应是单条原始记录（含轨迹外层时最多 2 MiB）；通过此检查不等于证明实际模型，仍须人工核对来源。

产品证据摘要可选填 `adapterStartupEvidence: {file, sha256}`。填报时，摘要还须记录 `adapterProfileId`、`adapterSessionId` 和 `adapterRuntimeEpoch`。附件使用 `schema: "islemind.desktop-link.adapter-startup-evidence.v1"`，包含同一 `productId`、`batchId`、`bridgeRunId` 和 `source: "process_bound_adapter_image"`，记录 `adapterBuildSha256`，并以 `capture`、`createReceipt` 两项 `{file, sha256}` 引用原始启动回执及 Bridge 会话创建回执。所有附件都相对于批次索引目录。核验器检查三份文件的摘要，并确认运行、配置、会话、代次和映像一致，且同一命令成功创建该会话。预期配置路径的文件摘要不可使用；该附件不改变计分条件。

启用 `conformance-trace` 的 Windows Codex 验收程序会在隔离运行目录写入 `adapter-startup-<runtimeEpoch>.json` 原始回执。Bridge 在握手后从原子进程句柄查询映像路径，核对启动时锁定的文件标识并计算 `imageSha256`；收到归属于该会话的就绪回执后才写入。原始回执包含 Bridge 运行、配置、会话、运行代次、创建命令和派发尝试标识，不记录路径和环境变量。归档时须与同轮 IPC 和创建回执核对，再填批次附件；此回执不涵盖 Adapter 启动的上游进程或其实际模型。默认生产 Bridge 不启用采集。

审阅须核对主应用经 Bridge 运行隔离工程、Agent 自行修改和验证，以及同一会话中的历史、模型、补充指示、追问与人工审批、停止竞争、重连和原始 `unknown` 核对。脚本检查名单、来源申报、批次、摘要和计分是否一致；运行真实性及操作结果仍须由审阅者对实际证据确认。即使门槛通过，也不代表全应用验收完成。

## 目录和边界

| 路径 | 作用 |
| --- | --- |
| `protocol/desktop_link.proto` | 正式封闭合同；手机协议与 Adapter IPC 使用同一版本指纹 |
| `crates/protocol`、`generated` | Rust/TypeScript 生成、严格 wire 校验、摘要合同 |
| `crates/core` | Noise、事务、SQLCipher、命令/回执、租约、模型绑定、手机连接所有权 |
| `crates/bridge` | 每会话 Actor、执行账本、独立停止通道、配对、授权、用户 ACL IPC |
| `crates/adapter` | 独立 Host、ACP v1 与 Codex stdio 驱动；夹具仅由显式 feature 构建 |
| `crates/desktop` | Windows 托盘、按需 Tauri 设置窗口、Bridge 子树 Job Object |
| `crates/android` | 薄 JNI；不向 React 暴露密钥、SQL 连接或原始加密回执 |
| `crates/relay` | 一次性 ticket、在线双向转发、配额/限流/背压、测试发行器 |
| `android-offline` | 独立 Android 测试 APK，不加载 React、不启动手机 Harness |
| `scripts` | 构建、合同检查、Windows/Android 离线验证、性能报告 |
| `reports` | 不随公开源码发布的本地历史验收归档；原始临时状态在被忽略的 `target` |

主应用入口为 `app/desktop-agent.tsx`。生产 TypeScript 公共 API 只导出生成合同、封闭原生 intent 和显示端口。旧 TS 原型仅保留为策略回归夹具，不能赋予发送权限，也不导入旧 outbox。

## 运行和开发需要安装什么

运行 Windows 内部产物需要 Windows 11 x64 和 WebView2 Runtime。Rust、Node、Docker、Java 不属于最终电脑端运行依赖。首批使用随构建生成的独立测试进程，不需要安装真实 Agent，也不会读取 Agent 登录信息。

Android 远程功能要求 Android 9 / API 28 及以上；先提供 `arm64-v8a` 与 `x86_64`。主应用的最低系统版本继续由仓库配置管理；较旧系统的该原生功能返回不可用。本批验证使用 API 35 x86_64 模拟器，未操作连接的真机。

从源码开发需要 PowerShell 7、Docker Desktop 的 Linux 容器、仓库既有 Node/Bun 依赖、mise 管理的 JDK、Android SDK 与模拟器。Windows 产物使用固定 Linux 工具链交叉编译，再在 Windows 上实际运行测试；没有要求本机安装 MSVC。

工具链固定为 Rust 1.100.0、Prost 0.14.6、`protoc-bin-vendored` 3.2.0（`libprotoc 31.1`）、NDK r28c / 28.2.13676358、离线 APK 的 AGP 8.12.0 / Kotlin 2.1.20。Gradle 9.3.1 使用主仓库已有的 wrapper 和 SHA-256。Docker 基础镜像按 digest 固定，Debian 依赖取固定日期 snapshot，NDK 下载校验 SHA-256，Rust 使用 `Cargo.lock` 与 `--locked`。

这是可重复执行的源码构建流程，首次下载公开依赖需要网络。它不承诺 APK 签名、PE 时间戳或跨宿主工具生成物逐字节一致；发布签名与供应链发行验收属于后续门槛。

## 统一入口

从仓库根目录运行。`image` 只在首次准备容器时执行；容器限制为 4 CPU / 4 GiB，独立 Cargo 缓存和产物 volume 不接触产品凭据。

```powershell
$linkContainer = 'islemind-desktop-link-repro'
./services/desktop-link/scripts/dev.ps1 -Task image -Container $linkContainer
./services/desktop-link/scripts/dev.ps1 -Task build -Container $linkContainer
./services/desktop-link/scripts/dev.ps1 -Task test -Container $linkContainer
./services/desktop-link/scripts/dev.ps1 -Task windows-test -Container $linkContainer
./services/desktop-link/scripts/dev.ps1 -Task check -Container $linkContainer
./services/desktop-link/scripts/dev.ps1 -Task android -Container $linkContainer
```

Windows 程序输出到 `target/offline-current`，须连同 `WebView2Loader.dll` 使用。Android `.so` 输出到仓库 `plugins/android-desktop-link/jniLibs`；构建脚本检查两个 ABI 的 ELF LOAD 对齐，要求 16 KiB 页兼容。二进制不作为源码提交。

主应用的桌面连接仍属内部功能。`app.config.js` 统一控制本地、CI 和 EAS 构建准入：`ISLEMIND_DESKTOP_LINK_ENABLED` 默认 `0`，不注册桌面原生插件，也不需要本地 `.so`。原生适配器依据同一构建配置返回不可用，因此旧的生成目录中残留的注册不会开放入口。普通 Android 构建无需准备 Rust/NDK 桌面产物。

内部联调构建须先执行上面的 `-Task android`，准备 `arm64-v8a` 和 `x86_64` 两份库，然后在执行 Expo prebuild 和打包的同一环境中设置 `ISLEMIND_DESKTOP_LINK_ENABLED=1`。启用时缺少任一 ABI 将立即报错；不会生成一个声称可用而缺少 native 库的包。EAS 构建也须在其构建输入中提供这两份库（它们被源码忽略），并显式设置该变量；仓库默认 CI/EAS 配置不启用此功能。切换准入配置时使用干净的 Expo prebuild，避免沿用旧原生目录。`-Task native` 是内部显式的插件/Kotlin检查，不替代主应用构建准入。

可先运行无外部依赖、只在内存模拟生成操作和 SQLite 查询的合同测试：`node --test services/desktop-link/scripts/build-admission.test.cjs services/desktop-link/scripts/outbox-query.test.cjs`。后者验证实际 Store 查询的配对范围、精确恢复和未完成命令可见性；加密库及 Protobuf 迁移仍由 Rust 测试验证。

```powershell
$env:ANDROID_HOME = 'G:/dev/package-data/android/sdk'
$env:GRADLE_USER_HOME = 'G:/dev/package-data/gradle'
./services/desktop-link/scripts/dev.ps1 -Task apk -Container $linkContainer
./services/desktop-link/scripts/dev.ps1 -Task native -Container $linkContainer
./services/desktop-link/scripts/dev.ps1 -Task android-test -Serial emulator-5580
./services/desktop-link/scripts/dev.ps1 -Task report -Container $linkContainer
```

SDK、Gradle 缓存路径和模拟器序号应使用开发机已有配置。Android 测试脚本强制指定 `emulator-*`，不会自动选择连接的真机；仅安装 `com.islemind.desktoplink.offline`。`native` 只应用本功能的 config plugin 并编译 Kotlin，不执行全量 Expo prebuild；关闭 `.env` 自动加载。独立 APK 的源码直接复用 Keystore/JNI owner。

合同变化后运行 `-Task generate`；`-Task check` 会检查 Rust fmt、Clippy `-D warnings`、Protobuf 生成结果和两份 TS 合同的一致性，不放宽现有检查。

控制数据库从 schema 2/3 升级到 4 时，在一个事务内为 outbox 补充配对与回执状态索引；命令、摘要和回执原始字节保留，迁移不重新派发命令。迁移失败会回滚索引字段和版本号。旧版内部程序不支持 schema 4，升级后的目录不要交给旧版打开，也不要为回退清除 outbox；保留升级前的加密备份并使用匹配版本。事件缓存版本保持 2。

Noise、协议 Hello 和鉴权 bootstrap 共用 30 秒的握手截止时间，Ping/Pong 不延长该时间。配对完成网络握手后，双端 SAS 人工确认按原 offer 的绝对期限等待（创建后 120 秒），不消耗短握手预算；已建立连接的心跳和停止通道继续按其传输规则运行。

主应用侧的针对性验证：

```powershell
node --require ./scripts/offline-provider-test-guard.js ./node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/modules/desktop-link/application/desktopLinkPolicies.test.ts src/modules/desktop-link/application/remoteCommandRecoveryPolicy.test.ts src/modules/desktop-link/application/remoteDraftOutboxPolicy.test.ts src/presentation/features/desktop-link/DesktopSessionView.test.tsx
node node_modules/typescript/bin/tsc --noEmit --pretty false
node scripts/architecture-boundary-audit.js
```

## 交互式内部入口

```powershell
./services/desktop-link/scripts/dev.ps1 -Task run -RunDirectory services/desktop-link/target/my-offline-run -OpenSettings
```

使用新目录；它会生成隔离测试项目、带签名的 fixture Profile 和本机状态。托盘提供设置和退出。设置窗口负责生成配对码、核对 SAS、逐项授予项目/Agent 权限和撤销。默认仅监听 `127.0.0.1:41820`；Android 模拟器通过 `10.0.2.2:41820` 访问。自动链路脚本自行处理这个地址映射。

配对不授予项目权限。创建租约与会话租约分开；重连丢弃手机 proof，Bridge 上旧租约须到期，重启不恢复租约。停止无需写租约，但必须有独立 stop 权限和准确的轮次/会话修订。模型只能在轮次之间变更，发送绑定确认的模型修订。

ACP fixture 支持创建、发送、停止、审批、测试扩展追问和模型 setter；ACP 不声明原生 steer。Codex fixture 验证创建、发送、steer、停止和原生下一轮模型 override；其审批/追问不会标为支持。能力目录和 Bridge admission 会同时阻止不支持的操作。这些是内部协议夹具能力，不能解释为 Gemini、OpenCode 或 Codex 产品已经兼容。

## 离线验证和敏感临时状态

禁用的 Gemini `0.71.1` 候选可用 [静态预检](scripts/verify-gemini-preflight.py) 核对隔离暂存目录里的 `node.exe` 摘要和 Windows x64 PE 可执行文件头、固定入口 `node_modules/@google/gemini-cli/bundle/gemini.js` 和整个 `node_modules` 文件树。两个 SHA-256 必须来自独立审阅的暂存快照；文件树摘要先按 `/` 分隔的相对路径为每个文件计算 SHA-256，再对排序键、无空格、ASCII 转义的 JSON 对象取 SHA-256。

```powershell
python -B services/desktop-link/scripts/verify-gemini-preflight.py ABSOLUTE_STAGING_DIRECTORY --node-sha256 REVIEWED_NODE_SHA256 --node-modules-sha256 REVIEWED_NODE_MODULES_SHA256
```

预检不启动 Node 或 Gemini，不修改准入，也不计入真实兼容验收。文件头检查不证明映像能成功启动；预检也无法证明包来源、实际运行的 Node 版本、运行时真正加载的文件、目录外模块解析或预检后文件未变。

实验追问配置使用单独的 Bridge 命令。`--directory` 必须尚不存在，`--project` 必须是仓库外已存在的隔离目录。`--binaries` 指向已构建的 Adapter Host 所在目录；`--codex` 和 `--schema` 必须匹配固定的 Codex EXE 和实验 schema 哈希。

```powershell
desktop-link-bridge conformance-init-questions --directory NEW_CONFIG_DIRECTORY --binaries BINARIES_DIRECTORY --codex PINNED_CODEX_EXE --schema PINNED_EXPERIMENTAL_SCHEMA --project ISOLATED_PROJECT_DIRECTORY
```

该命令只生成并验证本地签名配置，不启动 Agent、不发送请求。标准 schema 继续使用 `conformance-init`；实验配置仍须显式启用 `conformance_test` 才能加载。

签名配置准备好后，可在预计启动 Bridge 的同一个工作目录和本地环境中做只读预检。将该进程的 `CODEX_HOME` 和 `--codex-home` 指向同一个经过授权的隔离目录：

```powershell
desktop-link-bridge conformance-preflight --config STAGED_BRIDGE_JSON --conformance-test --codex-home AUTHORIZED_DIRECTORY
```

预检复用 `serve` 的目录、签名 Profile、固定 Codex EXE 和 schema 检查。`CODEX_HOME` 只按目录路径核对，不查找账户配置；预检不会创建状态、监听端口或启动 Adapter／Agent。Adapter 仅检查配置指定的绝对文件存在；预检通过不证明实际加载身份、能力、凭据或权限，不给矩阵计分。

获授权后运行 `codex_stop_real_conformance` 时，须在 `--conformance-test` 后提供 `--codex-home AUTHORIZED_DIRECTORY`，并为该进程设置指向同一目录的 `CODEX_HOME`。运行器在创建证据目录或启动 Bridge 前确认签名配置会转发该变量，并核对两个绝对路径是否解析到同一个现有目录；不允许与工程目录或当前工作目录重叠。此检查不读取目录内容，也不能证明其他用户目录已隔离；仍须单独确认运行环境与授权。

`test-android.ps1` 自动验证双端 SAS、无隐式授权、PC 授权、创建与草稿、模型回读、事务发送、直连重连、切换 Relay 后重新 Noise 握手及历史恢复、独立停止通道、Agent 丢失后的 unknown、Keystore 重开和密钥缺失拒写。Relay 测试发行器只签发有效 120 秒的一次性票据，不保存发行私钥；票据只通过原生测试文件进入 Rust，React 只拿一次性 route handle。

每次 Android/Windows 测试使用新输出目录。JSON 结果和日志可保留为证据；QR、测试票据和本地数据库不进入版本管理。切换路径后不复用 Noise 状态，也不自动重派越过 barrier 的命令。`unknown` 需核对原始命令及实际结果；人工核对不复活死亡的上游会话。

详细合同及后续验收限制见 [CONTRACT.md](CONTRACT.md)。历史离线验收结果仅保留在本地 `reports/`；公开源码不附运行报告或二进制产物，也不代表已部署服务。
