# 连接凭据读取范围

`099c82c0025eff84d53ffa46d11e232d4a331732` 已提交并推送 main，本周期为 1/5。源码版本保持 1.1.28／153，实际 APK 目录保持 1.1.2／127。

普通选择只读取目标连接的凭据；同模型路由组只读取成员，组内确认后只重读选中的连接。备用路由按指定目标读取，发送前重校验只读取实际执行连接。所有读取继续携带完整准入元数据，用于配置撤销与发送前检查。未指定路由计划的目录级故障切换保留目录范围。

旧 Web 实现已复现：12 个连接的普通选择读取 12 个凭据，三成员组经过确认读取 24 次；无关连接的凭据读取错误会阻断正常选择。改动后，正式 Web 与独立 main 候选各通过 30 组中英日场景，覆盖普通选择、同模型组、拒绝、指定备用及无关凭据错误。每侧实际核对 6 个运行模块及 source map；测试上下文和观察器均已关闭。

工作区七组 117 项、独立候选七组 116 项回归和双方类型检查通过。实际提交只包含七文件、45 行新增和 25 行删除。原工作区单独的取消断言和末尾空行均未暂存，最小候选与实际暂存差异的空白检查通过。

第 82 份既有 Android 调试源码已通过实际 Inspector 脚本、独立 Metro 响应和 52 个相关源码绑定。源码元数据为 1.1.28／153。设备上的实际用例工厂通过 4 组隔离内存场景：单连接、三成员组与确认、指定备用及选中路由重校验。元数据目录保持 12 项，凭据读取分别限制在目标范围。这些场景使用隔离内存依赖，无设备资料写入、模型请求或设备网络切换；不计为设置页 UI、原生安全存储全流程或完整页面验收。

场景后独立核对 53 张表、3,256 行、六组存储原键和字面值及原结构；原资料、六组草稿恢复、编辑器内容、完整路由、设置、前台和 70 条请求均一致。PID 为 25321，重载后编辑器为 182；源码同步期间实例发生过变化，未声称实例全程保持。Inspector、端口映射和待处理操作已清退。

提交、推送前后均重新读取远端全部 6 个工作流及 41 条历史 Actions；main push／release 没有触发事件，活动为零，运行无新增。旧越读、旧回归、首份前台恢复断言及复跑编号错误记录保留。

证据位于 `test-evidence/implementation/architecture-modernization-20261124/`：

- `credential-scope-before-web-1886.json`、`credential-scope-red-1887.json`：旧行为及回归失败。
- `credential-scope-candidate-web-1889.json`、`credential-scope-after-web-1892.json`：两侧 Web 操作与源码绑定。
- `credential-scope-candidate-jest-1888.json`、`credential-scope-working-jest-1892.json`：七组回归。
- `native-stage82-scope-loaded-1898.json`：设备实际加载源码与 52 个绑定。
- `native-credential-scope-runtime-1904.json`：四组设备运行时用例。
- `native-credential-scope-baseline-1901.json`：场景后的独立原值核对。
- `credential-git-review-1905.json`、`credential-git-verify-1905.json`：实际差异审阅、远端七文件与 Actions 核对。

31 个生产路由、55 个原型、完整环境与深层操作、恢复及高内存性能仍未全部验收；SDK 58 仍为独立候选。`fullAcceptance`、`nativeVerified`、`visualAcceptance` 和广义 `loadedRuntimeVerified` 保持 false。继续后台隐藏窗口执行，无 APK 构建／导出／安装／上传、Actions 或设备音频／TalkBack／音量操作。
