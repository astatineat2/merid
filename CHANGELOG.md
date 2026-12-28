# Changelog

本文件记录经纬 · Merid（原经纬 · WARP）公开版本的显著变更。

## [0.2.1] - 2026-12-28

新增工作台「帮助与更新」常驻入口、启动自动弹窗查新、长任务中断提醒与双路径安全更新引导。

### 新增与改进

- **启动自动弹窗查新与隐私可控（公开版专属）**：公开版工作台首次打开即在后台异步执行只读 `git ls-remote --tags` 查询官方仓库，成功缓存 24 小时、失败按 1 / 6 / 24 小时退避，绝不阻塞 MCP 串行链或 Web 写队列；多窗口通过跨进程原子锁仅弹出一次提醒；支持「24 小时后提醒」「跳过此版本」、UI 关闭开关与 `MERID_DISABLE_UPDATE_CHECK=1` 禁用；受管发布版与非公开构建严格零联网隔离。
- **全范围纯只读长任务中断提醒**：新增 `core/update-workload.mjs`，无锁无写盘聚合当前进程适配器、共享活动记录、桌面任务存储、完整工作流索引（不截断）与 `unknownSubmission` 状态；发现活跃或无法确认的长任务时顶置醒目警告，并锁定手动更新命令直至用户勾选确认；CLI `npm run update` 交互确认前同步打印长任务提醒。
- **双路径更新指引与「帮助与更新」弹窗**：工作台顶栏新增常驻「帮助与更新」入口（角标优先提示本地漂移，其次提示远端新版本），内置「路径 A：一键复制 4 阶段 AI 安全更新提示词（含自派发检查、非交互 `preview` 降级保护与禁 `--yes`）」与「路径 B：分块手动更新命令（Windows PowerShell / POSIX 路径安全转义、重启与回滚指引）」及复用模块帮助。
- **后端 4 操作与窗口权限隔离**：接入 `update_status`、`update_guide`、`update_check`、`update_preferences`，复用既有 `policy` 契约不新增顶层 MCP 工具；只读回执窗口与预览窗口严格禁止全部 4 项操作；`--purge-state` 同步纳入更新缓存与偏好清理（保留用户备份目录）。

## [0.2.0] - 2026-12-28

正式更名为 **经纬 · Merid**，新增安全可控的交互式一键更新器与安装向导原生界面引导。

### 新增与改进

- **品牌更名 `经纬 · Merid` 与零破坏双兼容**：对外文档、工作台（MCP App 侧边栏、Web 控制台、DSH 浮窗）与宿主提示统一更名为 `经纬 · Merid`；配置目录支持 `MERID_CONFIG_DIR` 优先并向后兼容 `WARP_CONFIG_DIR`（子进程双写防劫持）；Claude Code 新增 `/merid` 主命令并保留 `/warp` 兼容别名；底层协议标识、DPAPI 盐、工作区路径与旧 WARP 迁移路径保持完全兼容。
- **安全交互式一键更新（`npm run update`）**：支持 `--check` 严格只读检查、`--yes`、`--json` 与 `0/1/2` 分层退出码；仅追踪官方仓库正式 Release Tag（`vX.Y.Z`），自动映射旧 `astatineat2/warp` 地址，联网前拒绝受管安装与非 `public` 通道，更新前自动备份配置目录、禁钩子快进切换，并由全新 Node 进程运行 `setup --check --json` 校验，校验崩溃时支持安全 `reset --keep` 回滚。
- **安装向导升级**：`npm run setup -- --check --json` 新增 `0`（干净）/ `1`（漂移）/ `2`（配置或检查错误）分层退出码并校验 `config.json`；新增独立 Antigravity 环境探测；交互安装新增可选原生界面第二步引导（`dsh-float` 浮窗与 `antigravity` 侧边栏，默认 `N`）；`dsh-float` 遇空格路径改为非阻断 `blocked` 状态并加固 `realpath` 归属校验。
- **README 升级与 `v0.2.0` 脱敏新截图**：新增「发给你的 AI 帮你装」安全提示词入口、三种界面形态对比、完整改名消歧与两张 `v0.2.0` 脱敏实拍截图。

## [0.1.1] - 2026-12-27

公开仓体验与 CI 维护小版本。

### 改进

- **README 真实脱敏截图**：新增 2 张工作台脱敏实拍图（[流程彩排与岗位分工](docs/assets/workbench-dry-run.png) 与 [工具健康与当前运行环境自省](docs/assets/workbench-runtime-health.png)），默认开启「隐藏本机路径」且零隐私信息。
- **GitHub Actions 升级至 Node 24 原生 Action**：将 `.github/workflows/ci.yml` 中的 `actions/checkout` 与 `actions/setup-node` 升级至 `v6`（`node24`），消除 Node 20 运行时弃用提示。
- **公开构建戳版本自动对齐**：`scripts/stamp-public.mjs` 未显式传版本号时默认读取 `package.json` 的 `version`，保证 `npm run stamp:public` 与导出脚本自动一致。

## [0.1.0] - 2026-12-26

首个开源公开预览版（Public Preview），采用 Apache-2.0 协议发布。

### 新增能力

- **多模协同与工作台**：内置 MCP Server、Antigravity 原生侧栏面板（MCP App）与本地回环 Web 控制台（`npm run console`），支持「日常开发 / 标准开发 / 双协同顾问 / 完整研发 · 监督顾问」泳道编排、流程彩排（`workflow_dry_run`）、活动监控与五要素交接黑板。
- **跨入口独立审查与可靠内核**：统一 MCP、CLI 与长任务交付流水线的实际模型（配置模型 + `observedModel` + 品牌归一）独立审查判定；内置自愈文件锁、WAL 重做日志、跨厂商脱敏器与三类数据隐私留存治理（长期归档默认仅元数据，恢复回执与外部会话边界清晰标注）。
- **运行时自省与安装向导**：`agent_orchestrate(action="health")`、`stateHome/installation.json` 与工作台「当前运行环境与目录」面板（默认隐藏本机路径防截图泄密）组成 1 秒自省定位闭环；`npm run setup` 默认仅选已检出可用宿主，支持失效旧路径带备份迁移，并默认保护有效独立/受管安装不被静默接管。
- **前端体验与长任务路由加固**：工作台全站复制统一三层兜底（浏览器剪贴板 → 后端受控系统剪贴板 → 可全选只读弹窗）；支持三时机备用模型提醒弹窗；Antigravity 多批次计划支持在执行路由弹窗主动合并 `/goal` 选项。
- **开源合规与文档体系**：新增 [LICENSE](LICENSE)（Apache-2.0）、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)、[SECURITY.md](SECURITY.md)、[CONTRIBUTING.md](CONTRIBUTING.md)、[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) 与 GitHub Actions CI（Windows 全量测试、Linux 核心测试、盘符路径拦截与双 dist 复建一致性核验）。

### 已知边界

- **Windows 优先**：核心多模编排、Codex CLI 通道 A 与本地 Web 控制台支持 Windows / Linux / macOS；Codex Desktop 通道 B 为 **Windows 专属实验性功能**，默认关闭自动探测，需显式开启或调用。
- **公开预览承诺**：`v0.1.0` 为首个公开预览版，配置字段与实验性桌面桥接协议在 `v1.0` 前可能按反馈演进。
