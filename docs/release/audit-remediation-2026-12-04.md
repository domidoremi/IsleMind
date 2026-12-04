# 审查问题修复与验证 — 2026-12-04

目标：在保留现有工作区改动的前提下，修复本轮审查确认的 3 项 P1 和 7 项 P2；保留凭据归属、操作授权和副作用去重的必要边界，用聚焦行为测试验证实际故障，再执行当前环境可完成的工程检查。

本轮没有重置、提交或推送工作区，没有在主目录安装依赖、运行真实数据迁移或调用供应商 API。依赖安装、原生生成和编译检查在工作区之外的副本进行，使用空凭据配置、公开包源和独立缓存；JavaScript 安装关闭生命周期脚本。

## 修复范围

| 级别 | 已确认问题 | 实现与行为 |
| --- | --- | --- |
| P1 | 凭据存储键清洗发生碰撞，主凭据与组凭据命名空间可重叠 | `providerCredentialStorage.ts` 使用 v2 独立命名空间和固定宽度 UTF-16 编码。运行时不回读旧键；一次迁移仅接收能证明归属的导入前库存。 |
| P1 | 未知远程 MCP 工具被默认视为只读 | `mcpProtocol.ts` 将未知远程工具视为 `read-write`，破坏性特征只能提升权限要求；适配器与执行准入一致要求确认。 |
| P1 | 默认 Android prebuild 无条件要求内部桌面 native 库 | `app.config.js` 默认关闭桌面插件；`ISLEMIND_DESKTOP_LINK_ENABLED=1` 才启用。启用时先检查两个 ABI，运行时同时检查构建标志。 |
| P2 | 模型替换首次备份失败时，回滚可能删除原安装 | `localModelArtifactInstaller.ts` 分别记录完成的备份和安装步骤；恢复不沿用取消信号，恢复失败保留备份，提交后的清理失败不移除新模型。 |
| P2 | 授权和任务去重使用 32 位摘要 | `stableIdentityDigest` 使用已有 SHA-256 和受限的稳定序列化。授权、确认、续接和新任务键采用版本化摘要；旧键只用于检查历史副作用，不授予执行或重放权限。 |
| P2 | JSON Schema 把存在的 null 当作缺失 | `toolInputSchema.ts` 分离属性存在性与值校验；显式 null 接受 type/enum 校验，可空必填字段可以通过。 |
| P2 | Assistant Runtime 两个类型文件形成循环，阻断 CI gate | 将现有 `AssistantSummaryRecoveryBinding` 定义放到其所属的 checkpoint 类型文件，并保留原公共导出；不引入新抽象层。 |
| P2 | 依赖安全例外已到期 | 实际查询当前公告并执行固定 Bun 版本的在线审计，兼容升级可修版本，重新验证仍需保留的源码补丁；撤回和已解决公告退出活动例外。 |
| P2 | 桌面 outbox 最近 100 条窗口隐藏旧命令和待处理命令 | schema 4 在事务中回填设备、配对代次和状态索引；Retry/Status 精确按 ID 与配对查询，View 返回当前配对全部未完成命令和最近 100 条终态历史。 |
| P2 | Ping/Pong 可延长未鉴权连接占用时间 | frame 读取和 Pong 写入共享绝对期限；Noise→Hello/admission 整体 30 秒；人工 SAS 确认单独沿用 offer 的 120 秒到期时间，手机端旧 110 秒上限已移除。 |

## 保留的安全和兼容性边界

- 旧凭据键无法证明归属时，不自动分配给新的 ID。包含 `_`、`.`、有损清洗、保留键或碰撞的旧身份可能需要重新输入凭据；旧加密值保留。不同的已有 v2 凭据优先。
- 导入前库存和安全侧车来源通过现有恢复日志校验。无法证明旧日志凭据归属时，保留日志与 pending 状态，停止自动恢复，需人工核对；不会把未知来源复制到新键。
- 旧确认令牌失效；新确认绑定运行、操作和完整参数。旧 FNV 任务记录保留，发现可能已执行的旧任务时要求先检查历史副作用；不会自动迁移成可重放授权。
- 远程工具的名称、描述和 `readOnlyHint` 不能授予免确认权限。宿主显式信任的只读能力仍可走既有只读通路。
- 内部桌面功能默认关闭。启用构建仍需外部生成的两个 ABI native 库；关闭时残留 native module 也不能绕过运行时构建标志。
- schema 4 保留原 command、digest 和 receipt 字节；升级后的数据目录不能由旧内部版本直接打开。实际用户数据库未打开或升级。

## 依赖复审

可兼容升级如下，锁文件按官方 registry 的依赖和 integrity 元数据更新，保留其他锁定条目：

| 包 | 本轮升级 |
| --- | --- |
| glob | 13.0.6 → 13.0.7，官方修复 cancellation 公告 |
| cross-spawn | 7.0.6 → 7.1.0 |
| fast-xml-parser | 5.11.1 → 5.12.1，及该版本要求的四个子依赖 |
| node-forge | 1.4.2 → 1.4.4 |
| terser | 5.51.2 → 5.51.3 |
| ws | 7.5.13 → 7.5.14；8.21.3 → 8.23.0 |

2026-12-04 使用项目固定的 **Bun 1.4.2** 执行真实 registry 审计：复审规则通过，结果为 `reviewed-exceptions-remain`，仍有 **4 项公告/版本匹配**。这不代表没有漏洞。活动例外限定到精确版本、锁定消费者、补丁 SHA-256、无直接 app/src 生产导入的静态范围，复审/到期时间为 **2026-12-11 00:00 Asia/Tokyo**。

| 活动公告 | 范围和缓解 | 明确限制 |
| --- | --- | --- |
| [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) | Zod 3.25.76 v3 CJS/ESM：限制无效诊断、受约束数组和异步数组并行量 | 不覆盖 v4、所有集合和任意 schema 的总 CPU/内存。Expo CLI 仍要求 v3；不能直接强制覆盖为 v4。 |
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) | minimatch 10.2.6：保留上游预处理预算补丁 | 版本仍处于公告范围；3.1.5 不在该公告范围，仍保留在消费者库存。 |
| [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) | glob 13.0.7：回植 14.0.6 的 Ignore brace 预算和传递逻辑 | 超预算遵循上游匹配语义，可能省略候选，不是显式校验错误。 |
| [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) | minimatch 10.2.6：回植 11.0.8 的前导 `#`/`!` 字面量转义 | 不代表所有 glob 表达式安全；Windows noext 无法表示该 `!` 字面量时安全地不匹配。 |

glob 的 public `main`/`module`/`exports` 指向同版本官方 raw 实现，使用已回植的外部 minimatch，避免重新生成大段嵌入代码。直接按绝对路径加载物理残留的 `index.min.js` 不在本轮验证范围。

[deepmerge 公告](https://github.com/advisories/GHSA-gcqx-w48m-w2h4)已于 11 月 16 日撤回，[原 node-forge 公告](https://github.com/advisories/GHSA-86w9-cpqp-85rv)已于 12 月 1 日撤回；分别记录撤回状态，未续期为活动例外。deepmerge 现有行为补丁保留。历史复审和旧到期记录保留；供应商 API 文档与顶层供应商维护期限没有伪装成已重新验证。

完整的公告来源、实际扫描结果、锁文件与补丁指纹见 [dependency-security-review-2026-12-04.json](../../scripts/fixtures/dependency-security-review-2026-12-04.json)。

## 验证记录

| 检查 | 结果 |
| --- | --- |
| 凭据隔离、可信旧日志恢复、失败重试、模型替换与取消回滚 | Node 行为测试 29/29 通过 |
| 桌面默认/显式构建准入、ABI 输入和实际 SQL 查询窗口 | Node 行为测试 5/5 通过，SQL 在内存 SQLite 执行 |
| MCP 实际适配器确认、null schema、已知 FNV 碰撞、宿主所有权、新会话确认恢复、七种旧任务状态禁止自动重放 | 固定 Bun 1.4.2 执行通过；未操作实际应用数据 |
| deepmerge、Zod 四入口、glob/minimatch public/raw CJS/ESM、Ignore 预算和转义 | 24 包隔离安装成功；聚焦 Node 测试 3/3 通过，独立 backport 脚本通过 |
| 两个 brace-expansion 分支 | 1.1.21 / 5.0.12 普通与畸形输入均在独立进程 128 MiB / 5 秒预算内通过 |
| 包含类型边的依赖循环 gate | 1,968 文件，8,586 边，0 循环，通过 |
| 模块边界与架构 collector | 1,233 文件 / 0 问题；14/14 检查通过 |
| 完整 JavaScript 依赖安装 | 外部副本固定 Bun 1.4.2，`install --ignore-scripts --frozen-lockfile` 重试成功；安装器复制不全的 React Native 仅从相同版本、相同 patch tag 的缓存补全 |
| 完整 TypeScript 检查 | 隔离依赖副本 `tsc --noEmit --pretty false` 通过 |
| 聚焦 Jest | 9 套 / 207 个用例通过：凭据与导入恢复、模型安装、任务、会话操作、MCP 和桌面 native adapter |
| advisory/ledger 测试 | 相关子集 28/28 通过；另 39 项按检查范围未执行 |
| 现有兼容性回归 | 完整 dependency security、credential governance、MCP compatibility、Bun task-runtime、toolchain compatibility 脚本均通过 |
| 默认 Expo Android prebuild | 外部干净副本 `prebuild --platform android --no-install` 通过，无桌面开关和 JNI 输入；只生成项目，没有构建 APK |
| Rust 格式 | 修改的 Rust 文件 `rustfmt --check` 通过 |
| Rust 编译和测试 | 两次外部尝试均在 native 依赖构建阶段失败；最终阻碍为现有 Git Perl 缺少 OpenSSL 所需 `Locale/Maketext/Simple.pm`，项目 Rust 测试未进入编译或执行 |
| 语法和空白检查 | 15 个 JavaScript 文件、CI YAML、4 个 JSON 解析通过；本轮涉及路径的 `git diff --check` 通过 |

已把聚焦测试接入 `package.json` 和 `architecture-gates.yml`：`test:credential-model-recovery`、`test:runtime-security-regressions`、`test:dependency-mitigations`、`test:desktop-build-admission`。远程 CI 尚未执行。

检查结束时，主目录和验收副本的 2,299 个源码/脚本/插件/补丁/生成文件及 10 个根配置没有漂移；`package.json`、`bun.lock` 与全部 9 个补丁文件的指纹一致。主目录及 UI 兄弟目录均未创建 `node_modules`。

首次完整依赖安装发生 React Native 缓存复制错误；安装器重试成功后仍缺文件，曾导致一批环境性 TypeScript 错误。仅在外部副本补齐同版本、同 patch tag 的缓存文件并核对 4,576 个文件后，完整类型检查通过。没有换用其他版本或改写锁文件来绕过检查。

聚焦回归还修正了三处旧测试假设：缺失的 provider ID 不会触发密钥读取；旧远程缓存的 `read-only` 必须归一为 `read-write`；幂等重复请求必须保留相同 `runId`。这些调整保留了生产权限与恢复边界，并增加了零读取、零写入或真实归属断言。

## 外部验证边界

本轮没有验证真实供应商计费调用、真实 MCP 服务、设备权限交互、Android APK/签名发布、手机与桌面跨设备配对或生产观测。默认关闭插件的测试不等于启用桌面功能的 native 构建认证；内存 SQL 测试不等于 SQLCipher 迁移和 Prost 回填的原生执行。当前结果不能作为正式发布合格声明。

Rust 新增行为测试共 10 项，包括 schema 2/3 事务迁移、旧字节保留与回滚、outbox 窗口、控制帧/Pong 超时、连接 slot 释放、跨 Noise/Hello admission 预算，以及 31 秒和 111 秒后的人工配对确认。本轮完成静态复核与格式检查，但没有把这些测试计为通过。第二次编译已使用短临时目录和本机现有 Perl，仍在 OpenSSL 配置阶段缺少 Perl 模块；没有安装系统工具或降低 SQLCipher 加密构建要求。应在具备完整原生工具链的 CI 执行 core/bridge 测试后再验证真实桌面链路。

全量 Provider 维护套件、供应商 API 文档复审和远程 CI 未执行；其原有维护日期与外部认证状态保留，不纳入本轮安全例外复审的通过声明。
