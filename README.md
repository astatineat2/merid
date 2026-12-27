# 经纬 · WARP

把已经装好的 AI 开发工具接入同一个本地工作台。你可以先看清谁负责实现、谁负责审查、哪些内容将发给外部模型，再决定是否开工。

## English Summary

WARP is an independent, Apache-2.0 licensed orchestration workbench for developers who already use an AI coding tool. Connect local CLIs and MCP hosts, preview assignments, track runs, and hand work off for review. Windows-first; requires Node.js 24 and Git. Linux and macOS support core orchestration without the experimental Windows Codex Desktop channel.

**Quick Start:** From a permanent checkout, run `npm run setup`, review the proposed registrations, then restart the selected host and call `open_console`. For a standalone local window, run `npm run console`. Local orchestration does not mean offline inference.

## 我能用它做什么？

例如，准备给接口补一组回归测试时，先在工作台彩排流程，核对实现者、审查者和预计调用次数。确认后再派发。运行中按步骤查看状态，遇到阻塞先查原任务，换会话时用交接卡保留目标、决定和下一步。

| 已有环境 | 可以做什么 | 边界 |
| --- | --- | --- |
| 1 个 AI 工具 | 注册宿主、检查工具状态、配置工作流、彩排、查看历史、手工交接 | 没有第二个独立审查者；需要其他代理的步骤须调整或补齐工具 |
| 2 个异构工具 | 一个实现，一个只读审查；也可让主控直修后单独送审 | 需分别登录、可调用且满足独立性检查；同一底层模型换入口不算独立审查 |
| 3 个或更多工具 | 分配顾问、实现与审查岗位，比较方案，配置备用模型 | 备用切换受连通性、权限与成本确认约束，不保证每个步骤都并行 |
| Windows | 完整支持核心编排、后台工作树与宿主工作台；可选 Codex Desktop 通道 B | 通道 B 是实验性功能，需兼容的桌面版本和明确授权 |
| Linux / macOS | 核心多模编排、Codex CLI 通道 A、本地 Web 工作台 | 不含 Windows 桌面通道 B；实际可用工具取决于各 CLI 与宿主支持 |

## 安装与首次启动

准备 **Node.js 24.x、Git**，以及至少一个已配置的 Claude Code、Codex CLI、DSH 或 Antigravity。请从准备长期保留的目录运行，宿主注册会引用这里的文件。发行包包含前端产物，正常使用不用安装前端构建依赖。

```sh
node --version
git --version
npm run setup
```

1. 回车只选已检出的默认宿主。也可以输入 `claude,codex` 等逗号列表。`antigravity` 和 `dsh-float` 需要手动选；未检出时不会自动全选。
2. 核对预览，确认后再写入。`--host all` 仍指 Claude Code、Codex 和 DSH。非交互默认只预览；执行需显式传 `--host` 和 `--yes`。遇到另一处有效安装时，`--yes` 不会接管它。
3. 重启相关宿主的 MCP 或宿主本身。Claude Code 使用 `/warp`；Codex、DSH 调用 `open_console`；Antigravity 可用侧边栏或 `open_console`。也可运行 `npm run console` 打开本机 Web 工作台。

首次打开建议先看「工具健康」并彩排工作流。**连通测试会请求模型**，不要把它当作离线检查。桌面通道 B 默认不自动探测；选择「桌面可见」或「混合」才会请求桌面项目。后台模式不需要安装 Codex Desktop。

### 一秒定位：当前跑的是哪一份？

- 在目标宿主调用 `agent_orchestrate(action="health")`，看 `runtime.appRoot`（安装）、`configDir`（配置）、`stateHome`（数据）和版本。不要用当前业务项目路径推断安装位置。
- 打开「工具健康 → 当前运行环境与目录」。取消「隐藏本机路径」可查看并复制目录，截图前重新隐藏。独立 Web 窗口只代表它自己的进程。
- 离线查 `<stateHome>/installation.json`，默认在 `~/.local/state/agent-orchestrator`。它记录上次安装，不证明旧进程已经重启。配置目录优先使用显式参数，其次 `WARP_CONFIG_DIR`，再其次安装目录下的 `config`。

### 工作台截图

下图均在开启「隐藏本机路径」的脱敏演示工作台中实拍，分别展示流程彩排（不调模型、预估调用与人工确认点）和工具健康自省面板：

![经纬 · WARP 流程彩排与岗位分工预览](docs/assets/workbench-dry-run.png)

![经纬 · WARP 工具健康与当前运行环境自省面板](docs/assets/workbench-runtime-health.png)

## 更新与卸载

- **更新**：备份本地配置，在原安装目录更新到目标发行版，运行 `npm run setup -- --check`。按提示重新注册有漂移的宿主，重启后核对 `health`。检查命令本身不下载更新。受管安装请使用原有发布流程。
- **卸载**：运行 `npm run setup -- --uninstall` 查看计划，回车取消，确认才移除注册。默认保留状态和工作树。清理数据前先阅读[安全清理步骤](docs/TROUBLESHOOTING.md#卸载与安全清理)。
- **开发验证**：`npm test`；修改前端后运行 `npm ci --prefix hosts/mcp-app` 和 `npm run build:app`。公开版源码的构建戳由 `npm run stamp:public` 生成，应先更新构建戳再构建。

## 安全与隐私

| 本地数据 | 留存范围 |
| --- | --- |
| 长期归档 | 默认记录元数据。`archiveIncludeBody: true` 才写入脱敏后的提示词片段、回答和错误正文 |
| 恢复回执 | 可包含请求、材料摘要和完整答复，任务结束后也可能保留；关闭长期归档不会关闭回执 |
| 外部会话 | 按需读取原客户端日志或数据库；生成 AI 交接卡会外发所选会话摘录，已发布的卡另存本地 |

工具健康刷新不发任务正文。连通测试发送固定词 `WARP-OK`，每个所选代理通常最多 1 次，指定思考档位时含复测最多 2 次；AI 交接卡默认最多调用 1 次，不跨代理自动重试。**这些上限不适用于实际派发**：任务、代码、补丁及上下文可能发给所选模型服务商或网关。请先核对接收方、权限和费用。脱敏不能保证去除所有敏感信息，Git 工作树也不是安全沙箱。

详见 [SECURITY.md](SECURITY.md)、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和[常见问题排查](docs/TROUBLESHOOTING.md)。本项目按 [Apache-2.0](LICENSE) 发布。

**非官方第三方集成**：经纬 · WARP 与 OpenAI / Codex、Anthropic / Claude、DeepSeek / DSH、Google / Antigravity 均无官方隶属关系，不代表上述厂商，也未获其官方背书。
