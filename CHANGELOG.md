# Changelog

本文件记录经纬 · WARP 公开版本的显著变更。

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
