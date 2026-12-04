# desktop-link v1 实现合同

线协议的唯一来源为 [protocol/desktop_link.proto](protocol/desktop_link.proto)。设计来源为 v3.5；实现及说明全部保存在此可版本管理目录，不依赖本机被忽略的设计资料。

## 信任与持久化

手机 Native Core 和 Windows Bridge 各自持有 Noise 身份与 SQLCipher 密钥。Windows 用当前用户 DPAPI，Android 用 Keystore AES-GCM 包装记录并置于 `noBackupFilesDir`。数据库存在而包装记录丢失时拒绝创建新密钥或写库。TypeScript 只接收经本地 Rust 连接所有者认证、验证和入库后的显示数据。

配对使用 Noise XXpsk 与双端 SAS 确认；日常连接固定双方身份使用 Noise IK。版本、schema fingerprint、方向、递增序号和明文大小均校验。严格 Protobuf 校验拒绝未知字段、重复 singular/oneof、未知枚举、非规范 varint/字段顺序、非法 packed 数值、错误 UTF-8 和截断。任何解码成功结果仍需通过封闭操作语义校验。身份错误、AEAD 篡改和重放关闭连接，业务游标及权威状态不因此推进。

控制库 `control.db` 采用 WAL/FULL；事件库 `events.db` 采用 WAL/NORMAL。控制状态、账本和 journal 的回执修订在同一事务提交，提交后才能发送 durable ACK。事件库可按显式维护操作重建：先将控制库中的历史完整性置为 false 并持久化，再清事件缓存；不删除命令、授权、草稿或执行回执。正文回收只允许已结束消息，保留元数据、长度与摘要，显示 `content_available=false`；活动内容超额时拒绝，不静默截断。

推进控制快照的实时事件与快照一同进入控制库恢复记录，事件库持久写入后清除记录。恢复只补写连续的缺失事件，不重复推进控制状态或修订；事件库仍落后于已提交的控制记录时，读取会话不证明历史完整。显式重建事件缓存同时移除待补写记录。

## 七种写操作和权限

`RemoteCommand` 是封闭联合：CreateSession、SendMessage、SteerTurn、InterruptTurn、ResolveApproval、AnswerQuestion、SetModelOption。目标为创建 scope 或已有 session 的联合；携带项目/能力修订、runtime epoch、会话修订。业务命令 ID、完整语义摘要和目标摘要由 Rust 生成，运行时 JSON 不参与手机 wire payload。

权限编号：1 read、2 create、3 write、4 approve、5 stop、6 reconcile_unknown、7 set_model。配对、项目授权与 Agent 配置须在电脑确认，手机不能调用本地管理 IPC。内部离线入口只接受显式 `offline_test` 的签名 fixture Profile；另有互斥的显式 `conformance_test` 模式，仅供固定 EXE／schema 的 Codex 真实验收。默认入口仍拒绝真实产品，候选 Profile 不能由目录加载而自动变成可写 Agent；验收模式不赋予产品兼容通过状态。

创建租约按 scope/Profile 排他，会话租约按 session 排他。租约 proof 与 generation 仅由 Native/Core 管理；renew 用序列与请求 ID 防止重放延长。双手机竞争不产生隐式抢占。Bridge 重启保留 tombstone，旧 proof、旧 acquire/renew 请求不能复活。独立停止权限不依赖当前写租约。

会话 Actor 普通队列 32、停止队列 4；手机 Native 也有独立停止入口。Bridge admission 在提交 accepted 前预留实际队列容量。停止严格匹配原轮次，审批匹配原请求 ID/修订/摘要及有效期，回答匹配字段 schema；未知字段、失效控制项和旧修订不能推进账本。

## 防重、barrier 和恢复

手机先事务写 outbox，再发送；draft→outbox 在同一事务完成。带首条草稿的 create 只创建空会话并保留草稿，绑定成功后仍须重新确认模型/会话，再单独发送。

同 `(device, pairing epoch, command ID)` 的相同摘要重投返回原回执；不同摘要返回冲突。Bridge 在向 Adapter 交付前持久化 dispatch barrier 与 attempt ID；跨过后只接受该 attempt 的证据。无法证明上游是否应用时记录 `unknown`、冻结相关写入，不能自动再次派发。

重启时，未跨 barrier 的 accepted 命令可明确拒绝；跨 barrier 的不明命令转 unknown；终态不倒退。断开或丢失终态回执可按原 ID/摘要查询恢复。配对 final receipt 丢失时，原生持久化的 provisional candidate 可用同一身份/epoch 重新 IK 核对，不能重新授予权限。

unknown 核对必须绑定原 command/target digest 与 blocker ID，按独立权限审计。核对结果不等于新的执行回执，不自动重发，也不把死亡上游变回可继续执行的会话。

手机在首次提交核对前持久化独立 resolution ID 和原始绑定；断线或重开后只重试该审计请求，返回同一审计回执。已提交的选择不能用另一个决定覆盖。Bridge 提交或重读核对结果时推送当前会话快照；死亡上游的最后一个 blocker 解除后，会话保持 closed、模型保持 unavailable，原 unknown 执行回执不改写。

## 模型控制

模型目录来自固定 Profile 的可归属证据，使用 opaque option ID、catalog revision、model revision 绑定。上游会话 setter 需回读确认确实应用；本地下一轮 override 必须是运行时原生参数，不能通过重启进程或新建会话模拟切换。

setter admission 为自己预留新模型修订和 pending command；其 barrier 校验自己的预留值。setter 与 send 不能相互越过；来源配置更新、模型依赖选项变化或无法确认 setter 结果时刷新、要求重确认或冻结。

每次 send 在 barrier 固定 `active_turn_model_binding`，记录修订、选择摘要与显示选项。后续会话设置变更不会改写该轮绑定。`active_turn_model_report` 单独记录上游实际模型报告，缺省为 not reported；不把请求设置推断为实际使用模型。实际报告必须绑定当前轮次、有来源证据摘要且通过大小约束；不会反向更改请求绑定和会话选择。首批夹具不证明任何真实产品具有实际模型报告接口。

## 读视图与路径

目录、模型、会话、历史、正文和 pending controls 分页。游标绑定读取设备、授权修订、查询与固定视图；跨设备、过期、重启或摘要不符不能继续使用。正文采用 UTF-8 字节偏移；固定历史视图不随增量输出改变，不能将新输出拼入旧页的内容摘要。

直连与 Relay 转发同一种 Noise 加密帧。切路径断开旧连接，重新握手，再按命令 ID/摘要和事件游标恢复。Relay 不接收 Agent 权限，不解密正文，不保存正文，也不在对端离线时排队。

本地 Relay 限制总连接 64、同账户 8、等待 route 32，10 秒配对截止，每方向 4 MiB/s，单次慢写 5 秒截止，空闲读取 60 秒截止。ticket 使用 Ed25519 签名并绑定账户、route、设备、pairing epoch、side、短期限和一次性 nonce。测试发行器仅供回环开发，不能替代生产账户认证或 ticket 发行服务。

## 当前明确限制

真实产品 L2/M1、固定上游 schema 和运行环境、授权/认证许可、WSL2、已有外部会话 attach/resume、中端 Android 真机性能、相机扫描、跨网慢消费者/断网长稳、公网 Relay、生产 issuer、安装签名及升级回滚均有独立后续验收门槛。本批内部夹具通过不解除这些门槛。
