# 旧 RN 与 rs-fl 共用的本机聊天回放

使用本分支固定的 Node 24（无需 npm/Bun 依赖）。在仓库根目录运行：

```powershell
node --test mobile/bench/replay.test.cjs
node mobile/bench/replay.cjs fixture "$env:TEMP/rsfl-m0-history.json"
node mobile/bench/replay.cjs model-profile "$env:TEMP/rsfl-m0-model-32k.json"
node mobile/bench/replay.cjs serve
```

`fixture` 和 `model-profile` 只新建文件，不覆写。前者包含中文、代码及引用摘录等 1,000 条合成消息，不含原始文档、密钥或用户设置；后者只调整模型目录。**原 `fixture` 的上下文窗口是 131,072，仅导入它不能算 32K。**

## 核对 Android 候选导出的会话能否回迁旧版

在隔离工作区导入上述标准 `fixture`，在其中唯一的合成会话发送一问、收到一答，然后通过系统选择器导出会话 JSON。把这两个本地文件路径分别赋给 `$fixture`、`$androidExport`；后三个参数应来自本轮已知问题、预期回答与实际选定的模型，不要从待验文件中抄答案。以下参数是示例：

```powershell
node mobile/bench/verify-device-return.cjs "$fixture" "$androidExport" "Reply with only the number: 52 plus 19" "71" "workbuddy/glm-5.3-flash"
```

此项使用仓库现有的旧版 JS 依赖。它只读指定的合成文件，不搜目录、不连接设备或模型、不打印正文或 ID。核验所有原消息与引用、两个独立分支、初次取消零写入、确认后再用旧版导出是否仍一致；允许工作区自带的一个空白会话。成功仅输出文件 SHA-256 和计数等摘要，失败退出非零。旧版使用生产会话与导入导出代码，存储为内存；本项不验证旧版设备、密钥库或同步。

要核对同一问题有多个回复的迁移，生成独立的合成备份 `$answerFixture`（路径须尚未存在）。先在 Android 预览后取消，确认没有新增；再确认导入，只选中这条合成会话导出为 `$answerExport`，不要往会话续写。

```powershell
node mobile/bench/verify-answer-return.cjs fixture "$answerFixture"
node mobile/bench/verify-answer-return.cjs verify "$answerExport"
```

核验四条选中问答和对应的两条引用，以及旧版取消零写、确认只新增一份、再导出后原件的七条消息和候选关系完整。

要核对 500 个合成会话分批回迁，把原始 `scope-0` 至 `scope-499` 合成输入作为第一个参数，再依次传入至少两份 Rust 实际导出的文件：

```powershell
node mobile/bench/verify-batch-return.cjs "$scopeFixture" "$firstBatch" "$secondBatch"
```

工具先核对所有批次，再用同一个旧版内存存储逐批预览、取消、确认，最后用旧版重新导出。每个合成会话及消息必须完整且只出现一次，另可包含一个空白「新对话」。即使两次导出的副本 ID 不同，也不能重复同一会话。成功只输出计数和状态。

## 真机核对同一 Agent 任务的两次审批

在仓库根目录运行 `dart mobile/test/support/workspace_replay.dart 45832`。它与宿主桥接测试共用请求检查，只在电脑的 `127.0.0.1` 监听，不调用实际模型，不写盘。独占且获准使用测试设备时，建立 `adb -s $serial reverse --no-rebind tcp:45832 tcp:45832`，不要覆盖其他映射。

1. 在新建的合成工作区使用 `http://127.0.0.1:45832/v1/workspace`，密钥填公开测试标记 `synthetic-host-fixture-only`，UA 填 `IsleMind-fixture/1.0 (Android)`。获取目录并选 `workbuddy/host-fixture`；不要替换平时使用的默认连接。
2. 新建两份资料：`Ferry Alpha` 的正文为 `Synthetic ferry Alpha departs at 08:15.`；`Ferry Beta` 的正文为 `Synthetic ferry Beta departs at 11:30.`。从「询问资料」提出 `Propose one note for each synthetic ferry reading.`，用 `Ferry` 查找并选中两份摘录，允许第一项和第二项笔记建议后主动发送。
3. 第一次出现建议时，只应收到阶段 `[2,4,6]`，资料库没有新增笔记。批准第一项后先从回执打开该笔记；再主动发送结果，核对阶段新增 `8`，第二项在同一任务内单独待批。拒绝第二项，再主动续答，得到带 `[1] [2]` 的回答。默认场景 `/stats` 应显示 `twoNoteStages:[2,4,6,8,10]` 且 `rejected:0`，冷开不增加请求、仅能打开第一项笔记。

启动夹具时加 `--batch-reads` 可在首个响应同时返回两个只读调用。此时待批第一项的阶段为 `[2,5]`，完整流程为 `[2,5,7,9]`；服务器会核对两条调用共享一条助手消息，且分别收到匹配的摘录。`--save-second` 可单独使用或与批读组合，另用一个合成工作区核对两项都批准、各自可打开回执。

本机可用 `Invoke-RestMethod 'http://127.0.0.1:45832/stats'` 核对计数。结束后停止本轮服务，仅撤销本轮确实新建的 45832 映射。本项可验证候选 UI 和请求边界，不代替实际 Magpie 模型测试。

### 真机核对补查是否只发送重新选中的摘录

启动时加 `--follow-up`。导入两份 UTF-8 文本，分别命名为 `Fixture Tide Previous` 和 `Fixture Tide Updated`；正文分别是 `Previous synthetic tide: 14:05. RSFLTIDEOLD.` 和 `Updated synthetic tide: 16:20. RSFLTIDENEW.`，每份末尾保留一个 LF 换行。夹具核对的是按标记检索得到的精确摘录（含前导空格和末尾换行），不是整份原文。

用临时问答发送 `What changed in the synthetic tide schedule?`：先搜 `RSFLTIDEOLD`，只选旧摘录。原任务应建议 `RSFLTIDENEW`。从同一原任务分别补查「只选新摘录」和「新摘录与上次已读同时选」；每次开始时不预选，预览不增加请求。`/stats` 应显示 `chat:6`、`followUpStages:{"initial":[2,4],"onlyNew":[2,4],"comparison":[2,5]}` 和 `rejected:0`；只选新资料时夹具拒绝任何旧标题或旧摘录。

### 真机核对文档重命名的本机决定

复用同一夹具连接和隔离工作区。新建四份文档：`Trade log original`、`Cargo manifest original`、`Dock roster original` 和 `Harbor dispatch original`。每份正文都填 `Synthetic inventory: 17 crates.`，换行后缩进两个空格再填 `Check again at dawn.`。

1. 以「临时问答」发起 `Suggest a better title for the synthetic trade log.`，按原标题查找并仅选中这份文档，勾选「建议重命名文档」并发送。预览应显示 `Trade log original` → `Harbor inventory`；可查看原文，此时资料库仍是原标题。
2. 点「允许本次重命名」后，从回执打开文档，核对正文不变，资料库按新标题只找到一份。另发 `Suggest a better title for the synthetic manifest.` 并只选 `Cargo manifest original`；收到建议后点「拒绝重命名」，确认原文标题和正文不变。
3. 同样发送 `Suggest a better title for the synthetic roster.`，只选 `Dock roster original`；待批时点「停止任务」。再发 `Suggest a better title for the synthetic dispatch.`，只选 `Harbor dispatch original`；看到待批卡后强停候选应用，不清数据。重开后在「Agent 任务」核对停止与中断分别保留，审批和续答不恢复，两份文档都保持原标题与正文。
4. 每次提议仅有读段前后两个请求。批准、拒绝、停止及冷开查看记录时，前后 `/stats` 的 `chat`、`rejected` 不增加。空夹具走完整流程后应为 `renameStages:[2,4,2,4,2,4,2,4]` 且 `rejected:0`。展开四条任务的「执行记录」；审批状态分别为已完成、已拒绝、已取消、已中断，只有批准项可见「写入新标题」并打开回执。

## 真机核对独立 UA 修改与路由恢复

只在获准的合成工作区使用。先确认宿主 `45834` 未监听且 `adb -s $serial reverse --list` 没有该端口；从仓库根运行 `dart mobile/test/support/routing_replay.dart 45834`，成功监听后用 `adb -s $serial reverse --no-rebind tcp:45834 tcp:45834`。宿主 `GET http://127.0.0.1:45834/stats` 只返回计数，不返回请求头、正文或凭据。以下密钥都是此夹具的公开标记，不要填真实密钥。

| 连接 | 网关地址 | 公开密钥标记 | 初始自定义 User-Agent | 保存连接时选用的模型 |
| --- | --- | --- | --- | --- |
| A | `http://127.0.0.1:45834/v1/ua-a` | `rsfl-route-a-only` | `IsleMind-UA-A/1` | `workbuddy/qa-ua` |
| B | `http://127.0.0.1:45834/v1/ua-b` | `rsfl-route-b-only` | `IsleMind-UA-B/1` | `workbuddy/qa-ua` |

1. 从「模型连接 → 高级连接选项 → 自定义 User-Agent」配置两条连接，「获取模型」→ 选定模型 →「保存连接」。不改原默认连接。用「资料与更多 → 会话路由 → 新建路由方案 → 首选模型 → 保存模板」创建 A 原模型、A 的 `workbuddy-ai/qa-route`、B 原模型三个模板，在三个独立的空白会话中分别选用。A 的两个会话各发送一次 `RSFL-QA-UA`，应分别得到 `QA-UA-A-BEFORE` 和 `QA-UA-A-ROUTE`。
2. 在 A 的「模型库」停用 `workbuddy-ai/qa-route`。回到该会话的「会话路由」，应显示「首选模型已停用」。点「管理 <方案名> → 查看此连接的模型库」，核对打开的是 A 和该精确模型 ID，再点「管理 <模型名> → 启用模型」。返回后已固定的会话版本不变，可用状态恢复；这些操作不增加聊天计数。
3. 从「模型连接 → 已保存的连接 → 管理 <地址 A> → 修改 User-Agent」先用 `IsleMind-UA-A/Missing` 点「验证并保存」。目录刻意未返回原模型，界面应报「新目录未列出此连接原先选择的模型，未保存」，`catalog.aMissing` 增加 1；两项旧目录和 UA 应仍在。再验证保存 `IsleMind-UA-A/2`，`catalog.aAfter` 增加 1，原模型仍在，但 `workbuddy-ai/qa-route` 下架。该会话路由显示「首选模型不在可用目录」，保存的方案和历史未改变；尝试发送不得增加任何聊天计数或静默换绑。
4. 在原 A 会话再次发送 `RSFL-QA-UA`，应得到 `QA-UA-A-AFTER`。夹具仅接受新 UA 和一条固定问题，收到旧历史、引用或工具参数会拒绝。再从 B 会话发送同一问题，应得到 `QA-UA-B`。四个 `chat` 计数器应各增加 1，`rejected` 不增加；这同时核对了完整路径、实际 UA、测试凭据、精确模型和上下文隔离。

### 真机核对跨连接备用的本次同意

用同一 APK 和夹具，A 保持 `IsleMind-UA-A/2`，B 保持 `IsleMind-UA-B/1`。从上述步骤收尾时继续，不重置计数；先记录 `/stats` 中的 `standby` 和 `rejected` 基线。若仅跑本节，可按表新建 A、B（A 直接填 `/2`），只用新合成会话。创建一个以 A 的 `workbuddy/qa-ua` 为首选、B 的同 ID 模型为备用的命名方案，保持「切换前每次询问」，在新会话固定此方案。

1. 发送 `RSFL-QA-STANDBY-SEED`，等首选回复 `QA-STANDBY-PRIMARY-HISTORY`。发送 `RSFL-QA-STANDBY-DECLINE`；A 只有同时收到上一轮问答才返回 503。提示出现时 `standby.declinePrimary` 比基线增加 1，`standby.b` 不变；点「不切换」后，`standby.b` 仍不变。
2. 发送 `RSFL-QA-STANDBY-APPROVE`；A 同样必须收到种子问答，`standby.approvePrimary` 增加 1。提示出现时 `standby.b` 仍不变；点「允许本次」后仅增加 1，显示 `QA-STANDBY-B-APPROVED`，发送记录可核对首选和备用的完整 API 基址。B 只接受本轮批准的问题、B 的 UA 和凭据；历史、来源、工具或拒绝的问题都会让 `rejected` 增加。
3. 整个备用流程 `standby.seed`、`standby.declinePrimary`、`standby.approvePrimary` 和 `standby.b` 各比基线增加 1，`rejected` 不变。结束后停止本轮服务，只撤销本轮确实建立的 45834 映射。

「资料问答验证成功」筛选需另外用上方资料任务回放完成真实工具协议的合成回答：只声明支持工具或普通聊天成功都不进入筛选；完成受控资料回答后才出现。上述回环均不代替真实 Magpie HTTPS。

## 新版 Android 候选：实测入口

在独占的授权测试时段使用，仅针对 `com.islemind.rsfl` 的**合成测试资料**。没有独占时段不要操作手机。`candidate.cjs` 不安装、清数据、改设置、读取聊天正文、截屏、注入按键或自动启用设备映射；下文单独说明的 `display-capture.cjs` 会录制合成画面并注入固定操作。先选定主题、画质、60/120 Hz、输入法、亮度和起始热状态；每次只改变一个条件。首次安装和已有历史的冷启分开。完整判据、轮数与阈值见[新版体验验收](../../docs/architecture/rs-fl-experience.md#候选验收预算)。

**布置同一条合成对话：**复用上文的 `fixture` 文件，通过新版的文件选择器预览并确认导入；旧版服务商与密钥不会随会话恢复。打开该合成对话，确认 1,000 条、首个可见气泡及当前主题。另开终端运行 `node mobile/bench/replay.cjs serve-candidate`。它复用原 60 秒/1,200 块节奏，只向新版公布一条满足 Rust 目录约束的文字路由 `workbuddy/rsfl-replay`。仅在获准后建立上文的单端口 USB `--no-rebind`，在新版为此合成会话选择 `http://127.0.0.1:45831/v1` 和这条路由，**密钥留空，不使用实际网关**。若当前候选不能导入、打开或继续这一历史，记阻塞，不改成空对话。每轮从独立、新导入的合成副本开始；不要删除用户记录来恢复起点。

每次只发固定问题 `RSFL-M5-replay`。候选回放只接受这个问题、合成历史及已完成的固定回放上下文，拒绝携带授权头或其他内容的请求；响应拒绝时核对会话和路由，不放宽校验。

在仓库根运行以下 PowerShell；`adb` 需在 PATH 上。设备命令都要求同一个明确序列号、当前用户和本地 ARM64 release 单 APK 的 SHA-256；每次都会核实已安装的 APK 和非调试标志，校验会读取 APK，因此属于**进程冷启而非磁盘冷缓存**。除 `prepare-cold` / `cold-proxy` 明确强停新版外，其余设备命令只作采样，不碰其他应用。不要在真实会话或活跃任务中强停。

```powershell
$env:RSFL_QA_SERIAL = Read-Host '输入获准测试的物理设备序列号'
$env:RSFL_RELEASE_SHA256 = (Get-FileHash -LiteralPath 'mobile/build/app/outputs/flutter-apk/app-arm64-v8a-release.apk' -Algorithm SHA256).Hash
node mobile/bench/candidate.cjs identify --synthetic-only
node mobile/bench/candidate.cjs cold-proxy --synthetic-only
node mobile/bench/candidate.cjs layers --synthetic-only
```

| 要测什么 | 怎么做、读哪个数 |
| --- | --- |
| 冷启到实际可读、可输入 | `cold-proxy` 的 `am start -W` 只证明 Android 冷启动了 Activity；不能把 `TotalTime` 填入 Flutter 指标。实测每次运行 `prepare-cold --synthetic-only`（只强停），用固定高帧率**外部相机**同镜记录启动手势与手机屏幕。在同一段录像标出 ①启动触发，②能认出合成对话的首帧，③对话已载入且输入框实际回显固定测试字的首帧。固定测试字的输入方式和时序；若操作者延后输入，不把反应时间归给应用。每主题 30 次；首装单列。 |
| 输入/停止可见反馈 | 每动作 30 次。外部相机同镜记录固定输入触发与首次可辨的测试字；停止记录同一定义的点击触发和首次「正在停止」或确认终态。采用同一动作边沿与真实固定拍摄帧率；不同钟、变帧率、插帧、屏幕录制没有物理触发锚点、无法区分动作或字形时标未验证。确认取消后另看正文不再增长、重开不续写，不能由光学延迟或服务器断连推定。光学测的是物理动作到可见反馈，不是 Android 事件内部耗时。 |
| 连续滚动时 Flutter 内容层的相邻呈现 | `layers` 只列新版 `SurfaceView` 候选。固定屏幕位置、持续滚动核实真正活动的是哪一层；若有不同容器只选能独立归属内容的层。运行 `node mobile/bench/candidate.cjs present --synthetic-only <层key> 60`（高刷为 `120`），见 `START` 后保持同一受控动作 60 秒。每场景至少 10 轮；输出按新呈现去重的分子/分母、p50/p95、跨度与每秒帧数，另记实际滚动距离。无法辨层、环形记录丢失或有效刷新率变化不拼接数据。输出占比仅表示**相邻呈现间隔 >1.5 周期**；静止、20 Hz 流式写字间隔和键盘空闲不适用，`deadlineMissPercent` 始终为空。 |
| 真正的期限慢帧 | 在已核实活动的候选内容层**持续更新时**运行 `node mobile/bench/candidate.cjs deadline-probe --synthetic-only <层key>`。这是只读的系统能力探针，不是 60 秒采样器。它在 [Android 12 SurfaceFlinger](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-12.0.0_r1/services/surfaceflinger/FrameTimeline/FrameTimeline.cpp) 的最近帧记录内，只认相同进程、相同层、确已呈现的内容 buffer，比较同一 token 的 Expected / Actual **Present time**。不比较 End time（渲染结束）、`--latency` 第 1 列（生产者期望）、宿主窗口、录像帧或 GPU 提交。 |
| 进程总内存 | 在千条会话上运行 `node mobile/bench/candidate.cjs memory --synthetic-only steady`（等 30 秒）或 `... memory --synthetic-only peak`（开始前备好动作，60 秒每秒一次）；同轮进出会话 20 次后再测 `steady`。仅当前用户下的新版进程集合，系统 TOTAL PSS 按 KiB/1024 汇为 MiB，进程集变动、`missedSample` 或不足 60 个峰值样本不宣称完整。与帧时间分开回放；5 轮报稳态中位、采样最大值和配对增量中位。 |

光学结果仅需帧号，不传录像或屏幕正文。`video` 从标准输入读 JSON：冷启每轮 `[启动帧,首个聊天内容帧,可输入回显帧]`，输入/停止每轮 `[触发帧,反馈帧]`，超时或崩溃填 `null` **不可删去**。每主题、动作、设备和画质单独一组。例：`'[[98,109],[235,248],null]' | node mobile/bench/candidate.cjs video input 240`。不足 30 次不出达标结论；按最近秩报 p50/p95，保留 ±1 拍摄帧的不确定区间；跨阈值就不判通过。

`deadline-probe` 使用 `ANDROID_HOME`（或 `ANDROID_SDK_ROOT`）内的 `platform-tools/adb`。`pairs-in-recent-ring` 只证明这个快照有可直接判读的配对；`partial-pairs` 会把缺预测、缺实际呈现或 0.01 ms 打印精度内无法定号的记录计入不确定范围。`no-presented-target-buffer` 先核对层是否正在动；`no-classifiable-present-pair` 常见于只有 `Token: -1`、无有效预测的 SurfaceView。缺数据不是零慢帧。快照容量有限、可能重叠或有缺口，**不能相加代替完整轮次**，字段 `deadlineMissPercent` 因此保留 `null`。要验原门槛，仍需同一轮完整内容层呈现分母、逐帧有效配对及足额轮数；取不到就标「未验证」。[Perfetto 官方](https://perfetto.dev/docs/data-sources/frametimeline)也明确排除一般 SurfaceView，不可把 Activity 的 `Actual Timeline` 当作替身。

**候选 2007 的 API 31 边界。** 已报告的千条历史滚动快照里，容器层匹配 0 条；真正的 BLAST 内容层在保留的 64 个显示帧中有 32 条已呈现 buffer，32 条均无有效预测。64 不是应用呈现分母；32 条里可比较的期限有 **0 条**，所以该机该轮期限慢帧率是「未验证」，不能写 0%，也不能判定超预算。机上未观测到的厂商接口不作假设。

- **现有公开观测不能补齐缺项。** Flutter 3.50.0 的 Android 嵌入层使用帧回调时间与刷新周期推算 `frame_target_time`，不是系统分配给这个 buffer 的预期呈现时刻。[Android 12 FrameTimeline](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-12.0.0_r1/services/surfaceflinger/FrameTimeline/FrameTimeline.cpp) 遇无效 token 不输出该 SurfaceFrame 的 Perfetto 事件；无预测的帧也不纳入 `TimeStats` 的 jank 分类。`--latency` 第一列来自[缓冲区的期望时间](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-12.0.0_r1/services/surfaceflinger/BufferLayer.cpp)，并非系统期限；[Window FrameMetrics.DEADLINE](https://developer.android.com/reference/android/view/FrameMetrics#DEADLINE) 给宿主窗口生产帧的时间预算。录屏、实际呈现 fence 和 GPU 时间即使很准确，也补不出该内容帧原本应在哪一拍呈现。
- **换机看接口，不看版本号。** 同一 release APK 在候选设备上先用 `layers` 确认活动内容层，再于持续更新时用 `deadline-probe` 找同一内容 buffer 的**事前系统目标呈现时间、实际呈现时间以及能关联两者的唯一标识**。有少量配对只证明这台设备值得继续；正式记录还需覆盖整轮、同一时钟、核对所有已呈现 buffer 的分母、无缺口或重复，并按原动作、刷新率、画质与轮数验收。Android 13+ 的[原生帧时间线 API](https://developer.android.com/ndk/reference/group/choreographer)能让生产者选择时间线；系统升级或另一个进程能读取回调，都不保证当前 APK 的 `SurfaceView` 会携带这个标识。若没有设备或只读接口能满足这些条件，就保留该项未验证，其他实测独立报告。

### 不用相机：设备事件到捕获画面

独立工具 `display-capture.cjs` 测 **Android 启动/注入请求到虚拟显示器捕获的像素**。它与光学 `video` 共用轮数、p95 与门槛，但结果不要合并；它不测手指到面板发光，不给实际显示帧率或慢帧率。只在**获准的独占测试手机和无私密内容的合成资料、桌面、通知及键盘**上运行。它读取当前控件树、录整个屏幕 7 秒、可能拍到桌面/输入法，冷启会强停候选，测试会往草稿输入一个 `x` 或点击正在回放的「停止」。不在真实会话、连接真实服务或同时运行其他任务时使用。

设置上述序列号与 release SHA，再指定同一套条件（主题/明暗、画质、固定会话与键盘、刷新率、方向都相同）。Windows 的 `adb.exe`、Node、FFprobe 和 FFmpeg 需在 PATH。仅支持提供 Winscope 原始时间轨的 Android 11+。**先试一轮并核对画面**；没有可信的时间轨、前台窗口或语义控件就停止，不关闭保护重试。

```powershell
$env:RSFL_QA_CONDITION = 'glass-light-60hz-fixture1-latin-portrait'
$trial = Join-Path $env:TEMP 'rsfl-input-trial-01'  # 必须不存在；将保留私有录像供本机复核
node mobile/bench/display-capture.cjs capture input --record-synthetic-screen $trial
ffplay -vf "drawtext=text='%{n}':x=8:y=8:fontcolor=white:box=1" (Join-Path $trial 'trial.mp4')
```

- `input`：事先点进空输入框并稳定显示英文键盘，记录注入固定 `KEYCODE_X` 到回显的首帧。重演前手动清空**这次生成的测试字**。
- `stop`：预置受控回放正在输出、草稿为空。工具检查 `WorkBuddy · rsfl-replay`，只定位候选中唯一、已启用且可点击的「停止」；没有这个控件不猜坐标。三种动作都要求能读到合成会话「回放基准：一千条合成消息」，若页眉被收起则先调整到约定的测试方向和键盘。复核录像里确实执行了停止，另验正文不再增长与冷开后状态。
- `cold`：在同一候选的合成对话、输入框空且未聚焦、键盘收起时开始。强停并确认进程不在，再发启动请求。`RSFL_COLD_PROBE_MS` 默认 700（100–2000），从请求返回到尝试点输入框并发送一次 `X`。先用独立试采选定延时，整组不变。记录**新启动后**首次可读对话及实际回显两个终点；不能把强停前旧画面、启动页、可点击控件或软键盘当回显。只证明这次探测成功的时刻，不推算更早的就绪时刻。没回显记失败，不事后调整延时补出成绩。
- 在本机按零基帧号检查前一帧没有、当前帧首次出现目标，拒绝被遮挡或无法分辨的轮次。可选 `node mobile/bench/display-capture.cjs locate $trial 12 '120,600,16,20'`：把 `12` 和区域替换为**本段**已确认的阳性帧和字形/终态控件矩形；只建议候选帧，不替你判断语义，不会直接评分。闪烁、类似图形或无稳定匹配时人工复查。

```powershell
# 每轮一行对象，cold 的 frames 是 [首个可读聊天帧, 首次可用回显帧]。不要使用示例帧号作为实测值。
$rows = @(@{dir=$trial; frames=@(12)})
ConvertTo-Json -InputObject $rows -Compress | node mobile/bench/display-capture.cjs score input
```

有录制失败的轮次也传 `{dir=...;frames=$null}`，无目录但动作已开始的失败填 `null`。两次命令前后用同设备 `/proc/uptime` 包住动作，它向下截断到 10 ms；终点取阴性与首个阳性之间的**实际逐帧时间**，不假设恒定 FPS。检查原始 MP4 中 [Winscope](https://android.googlesource.com/platform/frameworks/av/+/refs/tags/android-13.0.0_r1/cmds/screenrecord/screenrecord.cpp) 时间与解码帧数、PTS 间隔是否相符。第 30 轮后，p95 整个区间落在门槛内才判通过，两端跨线报 `uncertain-at-capture-resolution`，不能把区间中点报为达标。不同装置/版本/条件及重复轮次拒绝合并。不要将录屏下的数据用于无录屏的滚动/发热结论。

录像和 `trial.json` 只保存在你给出的本机新目录；只分享帧号和聚合数值。设备端使用本轮独有的随机目录，录制进程自行限时结束，正常退出删除精确文件；若连接中断，按错误里的确切目录检查，不运行全局 `kill` 或通配清理。宿主合成录屏回归（不连手机）：`node --test mobile/bench/display-capture.test.cjs`。

流式完整轮核对 `/bench/stats` 的 `started/completed` 各增 1 且 `last.chunks=1200`，停止轮另计。两者都还需核对可见与冷重开后的保存结果。热稳定性另按规范 30 分钟 ×3，记录首末 5 分钟、严重热状态、崩溃/ANR；系统不提供热等级或实际期限帧时说明缺项，不用电池温度或区间慢帧代填。

**无障碍须亲自操作：**在真实 IME 输入 `nihao`，未上屏时只选词，确认「你好」仅发送一次；在 200% 系统字体窄屏核对裁切和 48 dp 目标。TalkBack 逐一完成会话切换、发送/停止、引用返回、允许/拒绝，听名称、角色、终态及流式播报是否打断，检查关闭后焦点落点。极简/完整玻璃的明暗与减少动态效果、对比度、系统回退各自验收。未交付、听不到或未实际测试即标未验证；控件树、自动点击和抓帧均不代表 TalkBack 通过。仅在另获准的时段手动改变并恢复设置。

宿主回归可运行 `node --test mobile/bench/replay.test.cjs mobile/bench/candidate.test.cjs`。它使用合成计数和回环端点，不连接手机；测试通过不代表任何真机指标通过。设备工具只向终端返回本轮结果，不创建证据目录。

## 在授权的 Android 测试机复测旧 RN

1. 只在隔离 QA 包 `com.islemind.rsfl.baseline` 的「设置 → 管理 → 备份与恢复」按顺序导入两份文件，不在个人安装中操作：
   - 先导入 `rsfl-m0-history.json`。预览应含服务商、模型和一段对话；「回放基准：一千条合成消息」应有 1,000 条。**重复导入会替换同 ID 会话，包括上轮新增的消息。** 复跑首次直发前须先完成上一轮核验，再恢复此初始状态。
   - 再导入 `rsfl-m0-model-32k.json`。预览的分类应只有「可用模型」，不含「对话」；它只更新已存在的 QA 服务商。到该服务商的「高级 → 模型参数」选 `rsfl-replay`，确认只读的「上下文窗口」显示 **32,768**；不要点「获取模型」，回放服务的 `/v1/models` 仍声明 131,072。32K 配置只改模型的 `contextWindow` 与旧别名 `maxTokens`；输出上限 16,384、默认输出 12,000 不变。
2. `serve` 只监听电脑的 `127.0.0.1:45831`，手机上的同一地址默认指手机自己。若已获准使用 USB 回环且该端口未被占用，可在另一终端用 `adb -s $serial reverse --no-rebind tcp:45831 tcp:45831` 建立映射（`$serial` 为明确授权的设备）。不要覆盖旧映射、开放局域网或放宽安全策略；网络条件不满足就停止。
3. 在 QA 包为「本机回放（合成）」保存公开标记 `rsfl-local-only`，**不用个人令牌**：[旧 RN 发送路径](../../src/modules/providers/providerChatResolution.ts)要求非空凭据。重导原始历史后若页面提示「缺少 API Key」，在该测试连接上重新保存同一公开标记。确认该会话使用 `rsfl-replay`、`http://127.0.0.1:45831/v1`，关闭其他服务和自动回退。
   - **发送前：**在电脑读取 `GET http://127.0.0.1:45831/bench/stats`，记下本次尝试前的计数。后续每次重试也单独取数，前后不要重启服务。
   - **32K 首次直发：**在步骤 1 恢复出的 1,000 条历史上只发送一次 `RSFL-M0-replay`。若是在已有失败消息上更新模型配置后点「重试」，不重导历史，单列为 **32K 重试**；即使最终同为 1,002 条，也不能记作首次直发。中途停止也另计。
   - **该次结束后：**再读一次 `/bench/stats`。完整回放应见 `started`、`completed` 各增 1，`disconnected`、`busy` 不变，且 `last.completed=true`、`last.chunks=1200`；记录本轮 `last.inputMessages` 供两端比对。`started` 不变表示没有新流被接纳，不能把上一轮的 `last` 当成本轮结果。
4. 回复完成后仅结束该 QA 包的进程（不清除数据），重新启动并打开同一会话，确认仍有 1,002 条。到「备份与恢复 → 导出所选分类」只选「对话」，确认「已选择 1 项」后导出。只将提示中本次生成的 QA 文件取到电脑，**不要选原导入文件、整机备份或个人对话**。在仓库根运行（将路径换成本次实际导出文件）：

   ```powershell
   node mobile/bench/replay.cjs verify-export "$env:TEMP/rsfl-m0-qa-conversations.json"
   ```

   核验器只读指定文件，不查找附近的 JSON，不打印正文。它逐条核对原 1,000 条消息及其引用、顺序与会话绑定，核对新增问题、助手绑定和完成状态，并要求 `content` 与 `responseText` 都等于顺序正确的全部 1,200 块。成功退出码为 0，摘要为 1,000 条原消息、共 1,002 条、回复 9,600 个码点，回复 UTF-8 SHA-256 为 `af56c5e7039291c944f73bb2946447a91f82644dbbb8f6de933f4004667305c1`。缺文件、坏 JSON 或核对不符均为非零，不代表通过。
5. 结束后 Ctrl+C 停止本轮服务。只有本轮确实成功新建了上述 USB 映射时，才用 `adb -s $serial reverse --remove tcp:45831` 撤销该映射；不要清除其他端口。

**测法：**将两端接到同一服务并关闭其他服务和自动回退，从各自正常聊天页输入相同合成问题、点发送。服务通过 `POST /v1/chat/completions` 以 SSE 发送序号 0001–1200，目标每 50 毫秒一块、每块 8 个 Unicode 码点，共 60 秒，再发结束原因与 `[DONE]`。网络分包不等同于 SSE 或屏幕帧。中途点停止后不用重连补发。`GET /bench/stats` 的 `last.inputMessages` 是最近一次已接纳且已结束的流式请求中 `messages` 数组的元素数，包含实际发送的系统消息；探测或被拒绝的请求不更新它。会话仍保留 1,000 条原消息，发给模型的上下文可由场景设置限制；对比时使用相同的上下文设置并核对实际条数。服务仅记录该计数、总次数及流输出汇总（块数、用时、最大间隔和最大迟到），不记录正文、头或逐块数据；排除节奏异常的轮次。关闭、重开服务重置汇总。

**限制：**`replay.cjs` 不操作 ADB、安装 APK 或改安全配置。服务端 `completed` 只代表输出已写完，不证明手机收齐或保存；导出核验只检查保存结果，不测绘制帧和速度。自动测试也不替代真机。RN 正常聊天有持久写入；只有两端沿各自真实聊天路径执行等价读写与确认负载，才能做性能对照。
