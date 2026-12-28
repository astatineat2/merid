# 经纬 · Merid

[![CI](https://github.com/astatineat2/merid/actions/workflows/ci.yml/badge.svg)](https://github.com/astatineat2/merid/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/astatineat2/merid)](https://github.com/astatineat2/merid/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**把已经装好的 AI 开发工具接入同一个本地工作台：先看清谁负责实现、谁负责审查、哪些内容将发给外部模型，再决定是否开工。**

支持按需接入 Claude Code、Codex CLI、DSH 和 Antigravity，配置好其中一个即可开始（原名「经纬 · WARP」，自 `v0.2.0` 起正式更名为 **经纬 · Merid**，旧配置与 `/warp` 命令保持向后兼容）。

> 当前为公开预览版 **v0.2.1**，**Windows 优先**。Merid 在本地编排任务，但不提供离线推理：真正开工后，任务、代码与上下文仍会发给你所配置的外部模型服务商或网关，并由上游按各自规则计费。

[快速开始](#安装与首次启动) · [AI 代装提示词](#方式-a发给你的-ai-帮你装推荐) · [三种界面](#三种工作台界面差异) · [一键更新](#更新与卸载) · [安全与隐私](#安全与隐私) · [English Summary](#english-summary)

## 为什么还需要一个工作台

单个 AI 工具已经能写代码。当你同时使用多个工具，或希望引入另一个模型做独立审查时，常见问题往往不是“模型不会写”，而是流程失控：

| 痛点 | Merid 的做法 |
| --- | --- |
| 写代码和审代码是同一个模型，容易漏掉同类盲点 | 把实现与审查分给不同代理品牌，并结合配置模型与实际回报模型（`observedModel`）校验独立性 |
| 开工后才知道调用了谁、调了几次、停在哪一步 | 开工前先做流程彩排：列出岗位分工、基线外部调用次数与人工拍板节点 |
| 装了多个工具或多份目录，分不清当前生效的是哪一份 | 提供 `health`、工作台健康面板与 `installation.json` 一秒定位真实运行目录 |

如果你只使用一个工具，也不需要独立审查或跨会话交接，直接使用原工具通常更简单。

## 工作方式

```mermaid
flowchart LR
    A[描述任务] --> B[流程彩排<br/>不调用模型]
    B --> C{你来拍板}
    C -->|调整阵型| B
    C -->|开工| D[实现岗位]
    D -->|按配置或触发条件| E[独立审查岗位]
    E --> F[你验收结果]
```

Merid 只负责本地编排、分工与状态追踪，模型能力来自你已经配置好的工具。

### 先彩排，再派活

流程彩排仅在本地编译执行计划，**彩排本身不调用外部模型（彩排费用 ¥0）**。你可以先看清岗位分工、分步时间线、基线外部调用估算（不含重试或额外审查轮次）以及需要你拍板的节点，再决定是否开工（实际开工后按上游模型计费）。

![经纬 · Merid 流程彩排与岗位分工预览](docs/assets/merid-dry-run.png)

## 安装与首次启动

准备 **Node.js 24.x、Git**，以及至少一个已配置并登录的 Claude Code、Codex CLI、DSH 或 Antigravity。请从准备**长期保留的目录**运行（宿主注册会引用这里的路径）。

> 仓库源码树约 4.3 MiB，已包含预构建界面，运行时零第三方 npm 依赖，**正常使用无需运行 `npm install`**。整仓拉取后，安装器只注册你确认的宿主，不会为未选宿主写入配置。

### 方式 A：发给你的 AI 帮你装（推荐）

直接把下面这段提示词发给你手头的 AI 助手（Claude Code / Codex / DSH / Antigravity），让它按安全边界一步步带你安装：

````text
请帮我安装「经纬 · Merid」，官方仓库是：
https://github.com/astatineat2/merid

请严格遵守以下边界：
1. 先检查 Git 和 Node.js（需 24.x）是否满足 README 要求；缺少时告诉我，不要自行安装。
2. 先问我准备把项目长期放在哪个目录，再克隆官方仓库。目录已存在时停止，不要覆盖或删除。
3. 本项目运行时无需 npm install。不要使用 sudo，不要关闭安全检查，不要执行未经核验的远端脚本。
4. 先阅读 README.md 和 SECURITY.md，再运行 npm run setup -- --check 或只读预览。
5. 告诉我检出了哪些宿主、准备修改哪些配置，等我明确同意后再安装，不要擅自加 --yes 跳过确认。
6. 只安装我选择的宿主；DSH 浮窗（dsh-float）和 Antigravity 侧边栏（antigravity）要单独问我。
7. 不要读取、展示或上传密钥、令牌、配置备份和登录凭据；需要登录时让我自己操作。
8. 发现已有有效安装或冲突时立刻停止说明，不要强制接管。
9. 完成后再次运行 npm run setup -- --check，说明实际结果和需要重启的宿主；未验证的项目写“未验证”。
````

### 方式 B：手动命令安装

```sh
git clone https://github.com/astatineat2/merid.git
cd merid
node --version
git --version
npm run setup
```

1. **选择默认宿主**：回车默认仅选已检出的可用宿主（`claude`、`codex`、`dsh`），也可输入逗号列表。未检出时不会自动全选。
2. **可选原生界面引导**：交互模式下若检出 DSH 或 Antigravity，向导会在第二步单独询问是否选装 `dsh-float`（DSH 浮窗抽屉）或 `antigravity`（Antigravity 原生侧边栏），默认 `N`。若仓库路径含空格，`dsh-float` 会标记为 `blocked` 跳过而不阻断其他宿主。
3. **预览、写入与重启**：核对合并后的安装计划并确认写入（非交互默认只预览；执行需显式传 `--host` 和 `--yes`，且 `--yes` 不会静默接管另一处有效安装）。随后运行 `npm run check`（核对宿主注册；离线环境诊断用 `npm run doctor -- --offline`），并**重启相关宿主的 MCP 或宿主本身**。
4. **打开工作台并彩排**：
   - 宿主内入口：Claude Code 使用 `/merid`（兼容 `/warp`）；Codex、DSH 调用 `open_console`；Antigravity 可用侧边栏或 `open_console`。
   - 独立本地窗口：运行 `npm run console`（仅代表该独立进程本身）。

### 三种工作台界面差异

| 界面形态 | 适用宿主 / 场景 | 是否修改宿主界面 | 启用方式 |
| --- | --- | :---: | --- |
| **独立 Web 工作台** | 所有宿主（Codex / Claude Code / DSH / Antigravity）与大屏查看 | 否 | `npm run console` 或宿主内调用 `open_console` |
| **DSH 浮窗抽屉** | 主要在 DSH Desktop / Web 内工作 | 是（需退出 DSH 后安装并重启） | 交互向导第二步选装，或 `--host dsh-float` |
| **Antigravity 原生侧边栏** | 主要在 Antigravity 内工作 | 是（需重启加载侧栏） | 交互向导第二步选装，或 `--host antigravity` |

常用 MCP 工具入口：

| MCP 工具 / 调用方式 | 用途 |
| --- | --- |
| `open_console` | 打开工作台面板或本地控制台 |
| `agent_orchestrate(action="workflow_dry_run")` | 流程彩排（不调用外部模型） |
| `agent_orchestrate(action="health")` | 查看工具健康、实际加载目录与运行版本 |

首次打开建议先看「工具健康」并执行一次流程彩排。**连通测试会请求外部模型并可能计费**，不要把它当作离线检查。桌面通道 B 默认不自动探测；仅选择「桌面可见」或「混合」时才会请求桌面项目，后台模式不需要安装 Codex Desktop。

## 我能用它做什么

### 按已配置的工具数量

| 已有环境 | 可以做什么 | 边界与注意 |
| --- | --- | --- |
| 1 个 AI 工具 | 注册宿主、检查工具状态、配置工作流、彩排、查看历史、手工交接 | 没有第二个独立审查者；需要其他代理的步骤须调整或补齐工具 |
| 2 个异构工具 | 一个实现，一个只读审查；也可让主控直修后单独送审 | 需分别登录、可调用且满足独立性检查：**同一模型换入口、同品牌换型号、主控自审均不算完整独立审查** |
| 3 个或更多工具 | 分配顾问、实现与审查岗位，比较方案，配置备用模型 | 备用切换受连通性、权限与成本确认约束，不保证每个步骤都并行 |

### 按操作系统平台

| 能力 | Windows | Linux | macOS |
| --- | --- | --- | --- |
| 核心多模型编排 | 支持 | 支持 | 支持 |
| Codex CLI（通道 A） | 支持 | 支持 | 支持 |
| 本地 Web 工作台 | 支持 | 支持 | 支持 |
| 后台 Git 工作树与宿主工作台 | 主要支持平台 | 支持核心能力 | 支持核心能力 |
| Codex Desktop（通道 B） | 实验性，默认关闭自动探测，需兼容版本与授权 | 不支持 | 不支持 |
| GitHub Actions 云端 CI | 全量测试 + 构建复现校验 | Ubuntu `core` 核心测试 | 暂未覆盖 |

### 一秒定位：当前跑的是哪一份？

- **宿主内自省**：在目标宿主调用 `agent_orchestrate(action="health")`，查看 `runtime.appRoot`（安装目录）、`configDir`（配置目录）、`stateHome`（数据目录）和当前版本。不要用当前业务项目路径推断安装位置。
- **工作台面板**：打开「工具健康 → 当前运行环境与目录」（刷新只读；「隐藏本机路径」默认勾选，截图或提 Issue 前请保持勾选；独立 Web 窗口只代表它自己的进程）。
- **离线登记文件**：查看 `<stateHome>/installation.json`（默认在 `~/.local/state/agent-orchestrator`）。它记录上次安装位置，不证明旧进程已经重启。配置目录优先级依次为：显式参数 > `MERID_CONFIG_DIR` > `WARP_CONFIG_DIR` > 安装目录下的 `config`。

![经纬 · Merid 工具健康与当前运行环境自省面板](docs/assets/merid-runtime-health.png)
*（注：上图为开启「隐藏本机路径」的 v0.2.0 脱敏演示工作台实拍，实际运行版本与构建标识以本机 `health` 返回为准。）*

## 更新与卸载

- **工作台内自动查新与「帮助与更新」弹窗（`v0.2.1` 及以上）**：
  - 公开版工作台首次打开即在后台异步执行只读 `git ls-remote --tags` 查询 `https://github.com/astatineat2/merid.git`（成功缓存 24 小时，失败按 1 / 6 / 24 小时退避，不上传任务、配置或凭据；可在弹窗随时关闭，或设置 `MERID_DISABLE_UPDATE_CHECK=1` 禁用工作台内全部查新，详见 [SECURITY.md](SECURITY.md)）。
  - 发现新版本时，同一冷却期仅在当前活跃窗口弹出一次提醒；弹窗内置**三态长任务中断提醒**（检测到活跃或无法确认的长任务时，手动更新命令须先勾选确认解锁），并提供两条带完整操作指引的升级路径：
    1. **路径 A（交给 AI 更新）**：一键复制 4 阶段安全更新提示词（内置自派发检查、长任务核查、先 `--check` 再等确认、严禁 `--yes` 与非交互 `preview` 降级保护）。
    2. **路径 B（手动命令更新）**：拆分为「只读检查命令」与「交互更新命令」两块独立复制，附重启宿主与失败回滚说明。
  - 也可随时点击工作台顶栏 **「帮助与更新」** 查看当前版本、手动点击「立即检查」或查阅模块帮助。
- **命令行检查与一键更新（`v0.2.0` 及以上，Git 源码检出）**：
  ```sh
  npm run update -- --check   # 严格只读检查是否有新 Release Tag，不改工作树或 .git
  npm run update              # 交互确认 → 备份配置 → 仅快进到官方 Release Tag → 新进程后检
  ```
  - 更新器默认绝不静默自更新，也不自动改写宿主注册；更新前请先停止所有经纬长任务，更新后若提示宿主漂移，请确认运行 `npm run setup` 并重启相关宿主，再用 `health` 复核。配置备份保存在 `<stateHome>/update-backups/`。
  - **从 `v0.2.0` 升级到 `v0.2.1`**：直接运行 `npm run update`（或 `v0.1.x` 用户先备份配置并执行 `git pull --ff-only && npm run setup -- --check`）并重启宿主，即可获得工作台自动查新与「帮助与更新」弹窗。
  - **ZIP 发行包 / 受管安装**：ZIP 安装不支持原地更新，请重新克隆官方仓库并迁移配置；受管运行区请沿用原有受管发布流程。
- **卸载**：运行 `npm run setup -- --uninstall` 先预览卸载计划，回车取消、确认后才移除宿主注册（非交互需 `--yes`；用户自建的 `/merid` 或 `/warp` 命令不会被误删）。默认保留状态数据与工作树；需要清理状态目录时（`--purge-state` 含二次确认），请先阅读 [安全清理步骤](docs/TROUBLESHOOTING.md#卸载与安全清理)。
- **开发与验证**：日常使用无需安装前端构建依赖；在公开仓修改前端或文档后，请按顺序执行完整构建与测试闭环：
  ```sh
  npm ci --prefix hosts/mcp-app
  npm run stamp:public
  npm run build:app
  npm test
  ```

## 安全与隐私

| 本地数据 / 入口 | 实际留存与安全边界 |
| --- | --- |
| 长期归档 | 默认仅记录元数据；仅当显式设置 `archiveIncludeBody: true` 时才写入脱敏后的提示词片段（前 2000 字）、回答和错误正文 |
| 恢复回执 | 可包含状态、材料摘要、经规则脱敏的请求和可恢复的完整答复，任务结束后也可能保留；关闭长期归档不会关闭恢复回执 |
| 外部会话 | 按需读取原客户端本地日志或数据库；生成 AI 交接卡会外发所选会话摘录（默认最多调用 1 次，不自动跨代理重试），已发布的卡片另存本地 |
| 更新检查缓存与偏好 | 公开版默认打开工作台时只读 `git ls-remote` 查新（24h 缓存，可关闭或设 `MERID_DISABLE_UPDATE_CHECK=1`），仅在 `<stateHome>/update-check.json` 与 `update-preferences.json` 存标签/开关，不上传任何本地内容 |
| 更新配置备份 | `npm run update` 写盘前将 `configDir` 备份至 `<stateHome>/update-backups/`，请按敏感目录保管，确认稳定后可手动清理 |
| 本地 Web 控制台 | 仅绑定 `127.0.0.1`，校验预期 `Host`/端口与同源来源，受保护 API 使用 `Authorization: Bearer` 会话凭证；回环限制不能防御已控制本机或浏览器的恶意进程 |

工具健康刷新只读本地状态，不发任务正文。连通测试发送固定词 `WARP-OK`（可能计费），每个所选代理通常最多 1 次，指定思考档位时含复测最多 2 次，界面会标出合计上限。**这些上限不适用于实际派发**：开工后任务、代码、补丁及上下文可能发给所选模型服务商或网关，请先核对接收方、权限和费用。脱敏基于规则（best-effort），不能保证去除所有敏感信息；Git 工作树用于隔离工作副本，**不是安全沙箱**。

详见 [SECURITY.md](SECURITY.md)、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)、[CONTRIBUTING.md](CONTRIBUTING.md) 和 [常见问题排查](docs/TROUBLESHOOTING.md)。安全漏洞请按 [SECURITY.md](SECURITY.md) 私密报告，不要公开提 Issue；提交普通 Issue 前请删除完整本机路径、会话正文、凭证、控制台 URL 与 `.warp-bak-*` 备份。本项目按 [Apache-2.0](LICENSE) 发布。

**非官方第三方集成与名称消歧**：经纬 · Merid（原名经纬 · WARP）为独立开源项目，与 OpenAI / Codex、Anthropic / Claude、DeepSeek / DSH、Google / Antigravity、名称相近的 Meridian 项目、Cloudflare WARP 及 Warp 终端均无隶属关系。

## English Summary

**Merid (经纬 · Merid)** (formerly WARP) is an independent, Apache-2.0 licensed local orchestration workbench for developers who already use AI coding tools (Claude Code, Codex CLI, DSH, Antigravity — connect one or more as needed).

- **Dry run first (`agent_orchestrate(action="workflow_dry_run")`):** inspect role assignments, baseline external call estimates, and human approval gates before calling any model.
- **Independent review checks:** when configured with distinct vendor brands and verified distinct actual models (`observedModel`), separate implementation from read-only review (same model via another wrapper, same brand, or self-review does not count as full independent review).
- **Safe interactive updates & runtime self-discovery:** run `npm run update -- --check` / `npm run update` (fast-forward official release tags only, backs up config first, never silently self-updates), and inspect `agent_orchestrate(action="health")`, the workbench health panel (local paths hidden by default), or `<stateHome>/installation.json`.

**Requirements:** Node.js 24.x, Git, and at least one configured AI coding tool. No `npm install` is needed for normal use.

```sh
git clone https://github.com/astatineat2/merid.git
cd merid
npm run setup
npm run check
npm run console
```

Merid `v0.2.1` is a **Windows-first** public preview. Linux and macOS support core orchestration, Codex CLI (Channel A), and the local web console (without the experimental Windows-only Codex Desktop Channel B; macOS is not yet covered by CI). Local orchestration is not offline inference: once dispatched, prompts and code go to your configured model providers. Redaction is best-effort, and Git worktrees are not a security sandbox.

Merid is unofficial and not affiliated with OpenAI, Anthropic, DeepSeek, Google, Meridian projects, Cloudflare WARP, or Warp terminal.
