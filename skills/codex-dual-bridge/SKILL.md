---
name: codex-dual-bridge
description: Orchestrate Codex (Channel A app-server & Channel B Windows desktop sessions), DSH (DeepSeek Harness headless), Claude Code CLI, and Antigravity using the shared reliability kernel, elastic 2-6 stage pipelines, 5-field handoff cards, and L1/L2/L3 trust controls. Activate whenever the user asks to delegate work across Codex, DSH, or Claude, switch pipeline presets/roles, inspect desktop sessions, or hand off tasks across hosts.
---

# Codex Dual Bridge & Multi-Agent Orchestrator

## 运行目录自省铁律

凡涉及排查、升级或修改经纬自身，第一步必须调用 `agent_orchestrate(action="health")`（离线读 `stateHome/installation.json`）读取真实 `runtime.appRoot`、`configDir`、`stateHome`，严禁猜测当前工作区就是经纬安装目录。

离线登记中的三个路径位于顶层。默认状态目录为 `~/.local/state/agent-orchestrator`；若登记缺失或路径不一致，先向用户确认。区分源码工作树与当前服务目录，未经确认不更新已安装副本。

- **Antigravity**：打开工作台直接调用 `open_console`（默认 `{}`，监控用 `{"tab":"monitor"}`），不为原生侧边栏启动 HTTP 服务。
- **Claude Code**：`UserPromptSubmit` 注入协同提示，需用户拍板时用 `AskUserQuestion`。
- **Codex / DSH**：通过 MCP 工具按本 Skill 协作；不依赖实验性 hooks，不改 DSH headless 配置。非 Antigravity 宿主从仓库根目录运行 `node scripts/console.mjs --host <claude|codex|dsh>`，打开终端给出的本地同源链接，不转发令牌。

## V3 协同护栏协议（讨论期推送 + 提交期客观卡点）

- **开工前执行路由拍板（严禁静默降级）**：
  - Antigravity 已启用长任务建议且用户未拒绝、当前消息不是 `/goal` 时，若已批准方案包含 ≥ `minBatches`（默认 3）个批次，即使本轮只说“行，Batch 0 开始”，调用 `ask_question` 弹执行路由前也必须主动把 `/goal` 连续推进合并为同题第 1 个选项，不另弹窗。用户选中后将完整 `batches` 传给 `route_decide(longRun="goal", hostKey="antigravity")`，展示返回的指令供用户发送；选择其他路线传 `longRun="skip"`。
  - 每次从讨论/规划进入写代码前（包括多批次方案拍板时），**必须**使用当前宿主的提问工具（无工具则在对话中列出）给出 1 道「执行路由」单选题，由用户决定本次路由：主控先给 `(Recommended)` 推荐与简明理由，列出各选项的**预计外部调用次数**（绝不标价格）：
    1. `formation`：按当前阵型执行（外派 `builder` 实现 + 审查代理过审）；
    2. `direct_review`：主控直修 + 提交前独立审查（`review_staged`）；
    3. `direct`：纯主控直修、不审（**仅当预计有效改动 ≤ 免审上限且不碰受保护路径时才列出**，否则隐藏）。
  - 多批次任务在总拍板时一次给出「批次路由建议表」，支持「按建议混合分配 / 全部按阵型 / 全部直修+审查 / 每批再问」，避免每批重复打扰；仅单文件 ≤ 20 行、不碰受保护路径的极小改动免弹。
  - **落盘与对账**：用户点选后，主控必须先调用 `agent_orchestrate(action="route_decide", repoPath=..., routeMode=..., batches=...)` 落盘再动手改代码；未获确认严禁私自跳过 `builder` 派活。若拍板 `formation` 却未派发 `builder`，`commit-msg` 钩子会在提交时客观拦下（仅当用户明确中途改主意，才调用 `route_decide` 更新或在提交尾段写 `Route-Changed: user`）。
- **讨论期快捷回复码（统一口令）**：
  - 用户回复 `w1`：使用已配顾问（或用户临时指定模型）以**只读模式**（`readOnly: true`）审查主控当前方案；
  - 用户回复 `w2`：执行背靠背对比，必须通过 `dispatch_agent(slot="propose", readOnly=true, conversationRef={source, id})` 由服务端直取用户原话，**禁止主控转述或夹带主控草稿**；
  - 用户回复 `w0`：调用 `agent_orchestrate(action="collab_advice", decision="w0")` 让本任务不再主动提示。
  - **推荐不等于授权**：无论 L1/L2/L3，未获用户当轮明确回复（`w1`/`w2`）或面板按钮点击，不得擅自派发讨论期顾问。
- **提交期客观审查卡点**：
  - 仓库安装 `commit-msg` 钩子后，超出免审上限（默认 80 有效行）或修改受保护核心文件 / 新增 `core/*.mjs` 时，提交会被拦下；
  - 被拦下时按提示调用 `agent_orchestrate(action="review_staged", repoPath=...)` 获取与暂存树哈希绑定的审查回执，通过后再提交；
  - **严禁主控擅自使用 `git commit --no-verify` 绕过钩子**；仅在用户明确指令跳过审查时，在提交信息末尾独立尾段添加 `Review-Waived: user`。

## V2C 泳道协作协议

- 读取工作台快照中的 `workflow`，用 `workflow_dry_run` 预演；预演不是派发授权。日常开发走主控单方案，不额外派顾问。
- 标准开发与双协同顾问分别是两路、三路独立提案。只给协同顾问原始需求与客观上下文，不传主控草稿或其他提案。主控逐条对比，写明采纳来源与舍弃原因。
- 监督顾问只在拍板前审查合成方案的盲点、可行性和新思路；主控回应并修订，再请用户拍板。默认一轮，上限三轮；首轮分歧多须向用户申请加轮。不要将监督轮次与代码审查上限混用。
- 开发时先定接口和验收标准，再按实现岗位或节点覆盖模型派活。回执不等于完成：主控读改动、写前端并独立运行测试。
- 交付按横轨启用的步骤依序执行。独立审查使用自己的代理、模型与轮数上限；遵守 `human_gate.pauses` 与每步 `askFirst`，L1/L2 默认合并、发布先问再干。同品牌、代理主控仅提醒，不改变用户选定的岗位。

## 1. Channel & Agent Routing Rules

1. **Default Route (Channel A — `codex_worker_run`)**:
   - Use for repository coding, isolated Git worktree tasks, unbiased second opinions (`mode: "ask"`), and pre-merge PR code reviews (`mode: "review"`).
   - Default to `ephemeral: false` so conversations persist neatly under the dedicated `[AGY]` sidebar group (use the configured workspace hub for reviews and an isolated project worktree for coding).
2. **Desktop Route (Channel B — `codex_desktop`)**:
   - Use whenever the user refers to an existing Codex Windows Desktop conversation ("桌面版", "那个老会话", "同步到桌面", or names a desktop project).
   - Never assume `MainWindowTitle` equals connection state; check `codex_desktop(action="status")`.
3. **A → B Promotion & Cross-Host Handoff**:
   - When promoting a Channel A thread for long-term desktop or mobile DSH continuation, invoke `codex_worker_control(action="handoff_to_desktop")` with a complete **5-field handoff card** (`goal`, `decisions_and_rejections`, `anchors`, `blockers`, `next_action`).
   - Do **not** delete any worktree marked `handedOffToDesktop: true`.
4. **Multi-Agent Slot Dispatch (`agent_orchestrate`)**:
   - Use `agent_orchestrate(action="get_pipeline")` / `update_pipeline` / `dry_run` to inspect or change the active 2–6 stage preset and `L1/L2/L3` trust level.
   - **Zero-Handoff Folding**: Consecutive stages assigned to the same agent run continuously inside one context without generating handoff cards; only cross-agent boundaries compile target prompts and publish handoff cards.
   - **Advisor / Review De-biasing**: When invoking `advisor` or `review` slots (e.g. DSH or Claude), pass the user's raw goal and objective context **without** the orchestrator's own draft or bias.
   - **Multi-Writer Ownership**: Before parallel coding (e.g. Claude frontend + Codex backend), explicitly split `owned_paths` and `forbidden_paths`; shared root config files are edited only by the single merger (current host).

---

## 2. Four Ironclad Reliability Contracts

1. **`answered` ≠ Verified Success**: Every worker receipt returns `successVerified: false`. Inspect `git diff`, run tests, and check concrete deliverables before reporting completion. Report `notExecuted`, `blocked`, `noResult`, or `needsInput` truthfully.
2. **Never Blindly Resend on `unknownSubmission`**: If a mutating call disconnects or times out, call `codex_worker_status` / `codex_desktop(action="task")` to reconcile first. Never rephrase and resend a duplicate task.
3. **Respect `workObserved` and 6-Gate Retry**: Only call `codex_desktop(action="retry")` when the user explicitly requests a retry in the current turn and no side-effecting tools ran (`workObserved === false`).
4. **Verify Observed Model**: Report `observedModel` / `observedEffort` from disk `turn_context` or JSON `modelUsage` honestly; never treat requested parameters as proof, and never silently downgrade when a requested agent/model is unavailable (`onUnavailable: "stop_and_ask"`).

---

## 3. Human-AI Interaction Discipline

1. **High-Density Decision Cards**: Whenever asking the user to approve a plan, resolve a conflict, or sign off a merge, lead with a compact structured card:
   - **Conclusion & Recommendation** (1 sentence)
   - **Trade-offs & Risk** (impact on UX/risk/time; hide low-level code details unless asked)
   - **Reversibility** (easy rollback vs irreversible)
   - **Single Clear Action** (e.g. reply `1` or `2`)
2. **User-Selected Trust Levels (`L1 / L2 / L3`)**:
   - **`L1` (Co-pilot)**: Confirm before dispatching external workers and before merging.
   - **`L2` (Cruise, default)**: Auto-run folded execution/review loops; pause at plan sign-off and final merge.
   - **`L3` (Autopilot)**: Auto-merge non-high-risk changes when all checks pass and nothing hits the Ask-First list.
   - **Always Ask-First**: deleting data, stopping services, spending external money beyond normal API usage, sending external messages/public comments, changing product direction, rotating secrets, modifying permissions, or approving desktop permission dialogs.
3. **Single-Window Command Discipline**: Keep orchestration in the active host window. Treat Codex Desktop as a live monitor / approval window; if the user switches to manual desktop control, pause automated tracking cleanly.
4. **2-Round Stop-Loss Cap**: Never let review/rework loops exceed `maxReviewRounds` (default `2`). Escalate immediately to the user with a high-density decision card.
5. **Proactive Error-to-Compound Proposal (Max 1 per Run)**:
   - Only when the current run experienced a **user rework rejection** or a **round-2 review rejection**, append **one single-line proposal** at wrap-up:
     > "本次返工属于【代码漏洞 / 风格偏好】，要不要顺手固化为【守卫测试 / 1条自定义 Prompt 规则】？（回 Y 执行，忽略跳过）"
   - Do not nag on clean runs.

6. **Host Subagent Tier Dispatch (`host` non-master lanes)**:
   - When a non-master lane (`advisor1`, `advisor2`, `builder`, or `review`) is assigned `agent: "host"`, read its compiled `subagentModel` (`pro`, `flash`, `flash_lite`, `inherit`, or mapped `opus`/`sonnet`/`haiku` on Claude Code) and pass it explicitly to the host's native subagent tool (e.g. Antigravity `invoke_subagent(Model=<subagentModel>)`) instead of ignoring the user's selected tier. Never attempt to alter the active master chat window's model via MCP.

7. **Workflow run progress (`agent_orchestrate`)**: Only after the user confirms executing the plan, call `action="workflow_run", runAction="start"` with the goal and current `conversationId`. Keep the returned `runId` and pass the same `conversationId` (or matching `scope`) on all subsequent calls. At milestones call `runAction="step"` with `runId`, `conversationId`, `nodeId`, and `stepStatus`; alongside `ask_question`, mark the waiting node `stepStatus="blocked", reason="ask_question"`. Pass `conversationId`, `runId`, and `nodeId` on `codex_worker_run` / `dispatch_agent` so adapter receipts record the actual agent, model, and result. On completion call `runAction="finish"` with `runId`, `conversationId`, final status, and summary.
