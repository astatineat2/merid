# Codex 桌面主控接入

## 区分可发现和可读取

`codex_desktop(action="status")` 中的 `toolsDiscovered` 只表示发现工具。
`projectAccess` 和 `historyAccess` 分别对项目清单和一条本地历史记录做读取检查。
结果为 `available`、`unavailable`、`rejected` 或 `invalid_response`。
`historyConnected` 表示历史列表可读。探测不会把项目名称、路径、消息或标题写入诊断。
`ipcConnected` 单独描述旧版传输。上述状态均不代表已取得发送授权。

## 只读核验

在受信主控内从 `hosts/desktop-host.mjs` 导入 `verifyDesktopToolTarget`，
传入当前宿主提供的工具表及 `{projectPath, projectId, threadId}`。
它只调用 `list_projects`、`list_threads`、`read_thread`。
返回值只用于定位，不能拿来登记项目、确认预览、代替实时检查或发送。

## 经确认的工作流

宿主可以嵌入 Node 运行时并实时提供当前身份时，使用以下入口。

```js
import {createDesktopToolRuntime} from './hosts/desktop-host.mjs';

const runtime = await createDesktopToolRuntime({
  configDir, config,  // 独立 stateHome
  current,            // 每次返回当前 controllerThreadId、controllerTurnId 和 tools
  authorize,          // 对每次发送检查原文、目标和工作流，明确返回 {accepted:true} 才允许
});
```

工具表中的函数按 `mcp__codex_app__<工具名>` 命名，接收参数对象，返回 MCP 工具结果。
支持结构化结果或单段 JSON 文本。除只读核验的三个工具外，仅使用创建和续聊。
宿主必须隔离工具表与身份来源。不要把运行时交给远端，也不要从文件、会话记录或请求参数构造调用身份。
当前轮次变化时需重新连接。普通 stdio 插件不会自动获得主控身份。

通过 `runtime.callTool` 预览并确认已有项目的桌面工作流，再调用绑定节点的 `codex_worker_run`。
已确认提交后自动查询一次原任务。未完成时使用 `codex_desktop` 的 `task` 操作传原
`conversationId`、`runId`、`nodeId` 和 `taskId`（返回的 `jobId`）继续查询。
结果未知时停止派发并核对原任务，不重发。收到回答仍须独立验收。

该入口没有自动注册工具。未登记的文件夹仍须在桌面项目列表中手动添加，再刷新原待办。
独立的 Claude 转交入口保留原有的新建限制。

## 如何判断主控已接入

使用新进程的 `codex_desktop(action="status")`，查看 `workflowHost.binding`。

- `unbound` 表示此客户端没有嵌入工作流主控。独立插件即便能读取历史也会显示此值。
- `unavailable` 表示连接过受信主控，当前已无法核实原会话、轮次或工具表。重新取得活动宿主后再连接。
- `live` 表示检查时主控身份和轮次一致。此时 `createTool` 和 `followUpTool` 仅表示工具存在。
  检查不调用授权回调。仍须单独检查实际读权限、项目、模型、执行限制与逐次授权。

旧进程缺少该字段时视为未知。不能把健康检查结果传给发送接口作为凭据。

## 用同一套原生工具接收转交

受信宿主可使用 `createDesktopToolRelayEndpoint({current, authorize, enforceReadOnly, config, configDir})`。
`current` 和上文格式相同。此入口沿用 `createRelayEndpoint` 的接收策略，
`authorize` 按 inbox、inspect、accept、reconcile 分别审批，和直接派活的回调参数不同。
只读请求必须由宿主通过 `enforceReadOnly` 落实隔离并明确返回 true。提示词不能代替隔离。
接收端仅支持新建。恢复时绑定新轮次并以原 relayId 查询，禁止为结果不明的请求另建会话。
没有受信宿主时保留待办，超时后由来源按原编号查询状态。

## 随活动轮次接入只读工作流

受信桌面宿主在自己持有的有序通知连接上使用 `connectDesktopController`。
参数包括宿主当前拥有的 `controllerThreadId`、`connection`、原生 `tools`、独立的
`config.stateHome` 和 `configDir`。宿主必须验证连接与主控会话的归属，切换控制者时调用
`close()`。不要接入后台工作进程、历史回放、请求参数、普通 stdio 或其他会话。

```js
const bridge = connectDesktopController({
  connection, controllerThreadId, tools, config, configDir, authorize, executeIsolated,
});
// 在宿主收到本会话 turn/started 后打开，换轮重新打开。
const session = await bridge.open();
const status = await session.callTool('codex_desktop', {action:'status'});
// 宿主停止或更换主控时解除监听。
bridge.close();
```

- 连接需要提供 on/off，按顺序传递 notification 和 disconnect。仅处理指定会话的事件。
  首次接入若已错过 turn/started，需等下轮。结束、换轮、断开或会话关闭都会撤销当前能力。
  撤销后查询 status 只返回本地的 unavailable，不再探测宿主。
- `authorize(request, context)` 对每次创建或追加分别核准目标、原文、型号、工作流和授权次数。
  只有明确返回 `{accepted:true}` 才继续。授权不能跨轮复用。
- `executeIsolated(method, args, context)` 由宿主提供。它必须在真正执行时核对当前会话与轮次，
  检查 `context.signal`，落实禁用工具与文件访问，返回原生 MCP 结果。没有这种受限通道就省略它。
  不能简单封装普通创建和追加工具充当隔离。插件没有自行限制原生对话权限的能力。
- 即使工具表提供原生写入工具，本入口也只从中取三种读取。未提供审批或受限执行函数时只读。
  `workflowHost` 的两个工具标志表示该入口存在对应回调，最终能力仍需宿主按操作核准。
- 工作流记录允许 preview、start、step、status 和 finish。预览与开始须指定 `visibility:"desktop"`。
  用 `codex_worker_run` 的 `mode:"ask"` 指定已选择桌面的开发节点。
  仅开放工作流记录、桌面控制、项目清单、状态、原任务查询和该只读派活。接收转交仍走独立入口。
  断连后无法确认发送结果时保留原任务，不重发。

安装插件不会把桌面客户端的事件自动转发给经纬。当前主控没有此类连接时保持只读。

## 主控与插件的只读对照

桌面主控可以读取项目时，在该主控内调用以下入口。只传三个读取工具的回调。
`pluginStatus` 是待对照插件此次 `codex_desktop(action="status")` 的结果，可省略。

```js
import {diagnoseDesktopTarget} from './hosts/desktop-host.mjs';

const report = await diagnoseDesktopTarget(
  tools, {projectPath, projectId, threadId}, pluginStatus
);
```

- `controller` 只报告三类读取结果和目标核验结论。先检查本地项目和历史归属，
  读取指定会话后再检查一次归属与目录身份。前一步不符时停止，未检查项为 `not_checked`。
  `unverified` 时查看 `reason`。输入错误、目录无法核准、读取失败、身份不符分别对应
  `invalid_target`、`directory_unverified`、`read_failed`、`identity_mismatch`。
  其他异常为 `verification_failed`。
- `plugin` 只采纳状态中的分类值。缺少新字段时为 `unknown`，不从旧版
  `historyConnected` 推断可读取历史。仅在对照入口里，传入的插件快照总会标为
  `snapshot_only`。直接查询插件自身时会根据本进程持有的回调逐项判断。
- 当前运行时的 `codex_desktop(action="status")` 返回 `readiness`。
  `blockers` 列出主控未绑定、读取未核实、缺审批回调或缺隔离执行器等原因。
  `dispatch` 专指受限桌面工作流。只有当前主控确实接入时才可能显示
  `requires_approval`，仍需逐次审批、核准目标和模型并强制执行限制。
  轮次已撤销时只有 `workflowHost.binding="unavailable"`，应停止派发。
- 对照结果不含目标路径、标题或对话正文，不能用于登记、授权、重试或恢复旧轮次。
  不要把任一状态快照作为回调或身份传入工作流。项目更新导致连接关闭时须由宿主重新接入。

## 回查已经绑定的桌面回显

在主控进程里导入 `hosts/desktop-audit.mjs`。宿主提供可信状态目录和当前原生只读工具，
默认从本机 Codex 会话目录读取精确轮次的型号记录。只有测试宿主使用独立的 `sessions` 目录。
不要向外部调用方开放目录选择、工具回调或会话记录来源。

```js
const result = await auditDesktopReceipt(
  {home, tools},
  {conversationId, runId, nodeId}
);
```

- 仅支持普通本地项目中已绑定的开发节点首次创建和同一父节点下的动态续聊。
  按节点读取已归档的任务编号、项目、轮次和摘要。不会调用派发、任务恢复或工作流写入接口。
  工作树复用、跨宿主来源、普通用户输入、含其他操作的开发记录均不在本入口的回显核验范围内。
- 按项目清单与历史归属定位，只读指定会话。逐页从新到旧查找，最多读 50 轮。
  目标轮次需要包含完整委派和唯一最终答复。分片、截断、无法核实的时间或缺失的模型证据均保留待核。
  核对型号后从首页重新定位同一轮次，逐字段比对两次结果。每次查找最多读 50 轮。
  读取前后复核目录、项目归属和存档绑定。多次读取没有原子快照保证。
- `receipt: "matched"` 仅表示该轮原文、答复和型号与存档一致。用 `method` 区分创建和续聊。
  `receipt: "unverified"` 表示待核，`reason` 区分请求字段、绑定、项目、历史、内容、
  型号和复核期间变化（request、binding、project、history、content、model、changed）。
  结果不包含正文、文件路径或原始错误。任何结果均为 `dispatch: "blocked"`。
- 保留原任务的验收结论和接管状态。回显匹配不能证明执行期间禁用了工具或文件访问，
  不可据此启动任务、解除接管或重发。

## 工作台查看回执

在「监控」的工作流历史中展开一条运行。已收到答复且具备任务、会话与轮次编号的桌面开发节点
提供「核验回执」。接管状态和交还操作仍由原有的控制区负责。点击核验不会触发交还或重发。
只有原生读取可用且上述核验通过时，工作台才显示本轮脱敏任务、答复、实际模型、推理强度与核验时间。
存档中的型号和摘要仅供定位。记录缺失、工具不可用或目标变动时请在桌面按原会话定位信息核对。

Web 和内嵌工作台共用只读操作 `desktop_receipt`。按工作流及节点读取已经绑定的任务，
项目路径、任务编号和轮次编号必须与界面选择一致。工具和状态目录由进程提供。
原来的 `auditDesktopReceipt` 仍只返回分类结果。工作台按需返回的文本通过现有脱敏规则过滤，
规则不能识别任意私人信息。工作台不保存核验正文，分享屏幕前请先收起详情。

## 从活动主控打开只读工作台

可信宿主在当前轮次调用 `bridge.open({receiptTargets})`，再通过返回的连接调用
`open_console`。每个目标须给出本主控的 `conversationId`、`repoPath`、`runId`、
`nodeId`、`jobId`、`threadId` 和 `turnId`。这些值和三个原生读取回调由宿主绑定，
不能通过工作台启动参数传入。独立启动的工作台不会继承这份授权。

若宿主另外提供了源自原生记录的预期工具调用，可在同一目标增加
`nativeToolCall: {id, server, tool}`。工作台在原有回执核验基础上要求目标轮次
恰有一条完整、已完成且三项都匹配的原生 MCP 调用。没有回执、轮次未完成或调用重复时
显示「证据不足」，明确读到不同的目标时显示「目标不匹配」。两种情况均不展示答复正文。
旧目标仍核验原有纯文本回执，不展示原生工具核验状态。工具入参、输出、调用 ID
和宿主匹配条件不随响应返回。此接口仅核验归属与终态，自动绑定与操作授权不在其范围内。

每次打开都有独立的本机监听端口。启动链接 60 秒内有效且只能兑换一次。受限窗口
可查看当前状态目录内的项目列表、工作树和运行历史，这部分本地信息不按目标过滤。
核验原生回执仅限指定目标。窗口不能更改配置、派发或接管。
页面关闭或刷新时会请求撤销授权，重新查看需从主控再次打开。浏览器异常退出时可能
收不到关闭通知，服务会在连续 30 分钟没有通过认证的请求后关闭，页面轮询也算请求。
主控换轮、结束或断连时立即撤销，
尚未完成的核验也不会返回正文。宿主需提供可信的轮次事件和读取回调。

## 让可信宿主只提供回执监控

在当前主控的连接收到目标轮次的开始通知之前，创建一个专用运行时。宿主提供真实连接、
此主控的原生会话 ID 和原生只读工具表。以下示例中的 `selectReceipt` 由宿主实现。

```js
const monitor = await createMcpRuntime({
  config, configDir,
  receiptController: {connection, controllerThreadId, tools, selectReceipt},
});
// 收到当前主控的 turn/started 后，由宿主请求打开监控。
await monitor.callTool('open_console', {tab: 'monitor'});
// 主控关闭时调用，立即撤销该入口下的全部窗口。
await monitor.closeConsole();
```

每次打开都调用 `selectReceipt({controllerThreadId, controllerTurnId, signal})`。
宿主应从当前轮次的授权记录中选取一个目标，返回 `{controllerTurnId, target, signal}`。
返回的轮次 ID 必须来自该授权记录。目标使用上一节的结构，`conversationId`
必须等于当前主控 ID。返回的 `signal` 是宿主控制的独立 AbortSignal，
失去此项读取权限时由宿主主动撤销。找不到授权时返回空值。宿主必须自行确认目标来源，
不能接受浏览器提交的目标、客户端自报的轮次或其他进程的轮次事件。

专用运行时仅对外提供监控窗口，不提供工作流、派发、接管或内嵌面板操作。
仍应使用独立状态目录，监控中可浏览的本地历史范围见上一节。
主控换轮、断连、撤销或 stdio 结束后，进行中的原生核验不能再交付内容。
排队中的 stdio 工具请求按首个数据片段到达时的轮次检查。
若工作台已显示回执，撤销无法收回已显示的内容。

普通 stdio 插件启动时不会自动获取桌面连接。此入口只供能够提供同一主控的真实通知
和三个原生读取回调的宿主使用。模拟通知和独立 App Server 的通知仅适用于隔离验收。
