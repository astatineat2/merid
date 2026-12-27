# 经纬 · Merid 常见问题排查

先在安装目录运行 `npm run doctor -- --offline` 和 `npm run setup -- --check`（支持 `--json` 输出，退出码 `0` 正常、`1` 漂移、`2` 配置或检查错误）。前者检查本地环境，后者核对注册、配置 JSON 及可比对的文件副本。两者都不需要模型推理；如需联网检查新版本请运行 `npm run update -- --check`。提交问题时只附脱敏后的版本、平台和复现步骤，不附真实会话、完整路径、配置文件或启动链接。

## Node 或 Git 不满足要求

`node --version` 应显示 `v24.x`，`git --version` 应能正常返回。切换 Node 后重开终端和宿主；图形宿主可能仍继承旧的 PATH。Windows 上若 PowerShell 限制了脚本入口，可用 `npm.cmd run setup`。运行发行包无需全局安装前端依赖。只有从源码重建时才需在 `hosts/mcp-app` 下执行 `npm ci`，再从根目录运行 `npm run build:app`。

## 缺少 CLI 或 DSH MCP Manager

- 在启动宿主的环境逐一检查 `claude --version`、`codex --version`、`dsh --version`，只需处理要使用的工具。确认对应账号已在原工具中登录。Codex 通道 A 还需要 `codex app-server --help` 可用。
- DSH 的 MCP 注册与无界面执行是两件事。缺管理器时先核实第三方插件来源，再按宿主运行 `dsh plugin --profile desktop add @wingsky-1/dsh-mcp-manager`（Web 改为 `--profile web`），然后重新预览 `npm run setup -- --host dsh`。无界面执行另查 `dsh --profile headless --help`。
- `dsh-float` 不在 `all` 内。先初始化相应配置，再退出 DSH 后安装。桌面配置需要 DSH Desktop 自带的启动器；仓库路径有空格或特殊字符时会被标为 `blocked` 跳过（不阻断其他宿主），请改用 `npm run console` 独立工作台或移至无空格路径。
- 如果 MCP 能调用但宿主没有内嵌面板，先试 `npm run console`。若 Codex 只有本地插件源码包，不能据此判断已在 marketplace 安装或启用。

## 路径漂移与受管安装

1. 在出现问题的宿主调用 `agent_orchestrate(action="health")`，对照「工具健康 → 当前运行环境与目录」与 `<stateHome>/installation.json`。默认状态目录是 `~/.local/state/agent-orchestrator`。核对 `MERID_CONFIG_DIR`（兼容 `WARP_CONFIG_DIR`）、安装模式及版本，不要在业务项目中另装一份。
2. 用 `npm run setup -- --host claude,codex` 等命令预览实际要迁移的宿主。失效旧路径可统一迁移；确认旧目录不是暂时离线的磁盘。写入前已有文件会保留 `.warp-bak-*` 备份，备份可能含敏感信息。
3. 遇到受管运行区或仍有效的独立安装，默认取消。确需切换才在交互终端核对新旧目录并输入「迁移」。这会改写所选宿主注册和安装登记，不会更新旧运行区代码。未选宿主可能仍指向旧目录。非交互 `--yes` 不代替确认。
4. 其他内容冲突不会自动覆盖。用 `npm run setup:hosts -- --host claude` 单独预览并检查差异；不要为绕过保护而删除登记。重启相关 MCP，再运行 `npm run setup -- --check` 和 `health`。若版本仍旧，检查是否有常驻的旧进程。

## Git 钩子或流水线被阻止

在**目标仓库**执行 `git config --show-origin --path --get core.hooksPath`。若无配置，用 `git rev-parse --git-path hooks` 找默认目录。交付流水线需要 Merid 的 `commit-msg` 包装钩子与一致的配置、账本。安装向导不会改写全局钩子。

优先使用默认 Git 钩子目录；自定义 `core.hooksPath` 须为实现者工作树之外的可信绝对路径。相对路径、指向工作树内部的链接、过深或过大的钩子目录会阻塞。先查目录归属与链接目标，不要关闭校验或修改所有仓库的全局设置。若报缺少实现或审查证据，核对已确认的路由、批次、暂存树和原始回执。

### 测试停在 blocked

先运行 `npm run pipeline -- status <运行编号>`，查看实际测试命令、工作树和未暂存文件。项目绑定的 `testCommand` 优先于 `--test`。测试以当前用户权限执行，可能运行代理刚改过的脚本和依赖。确认可信后才执行 `npm run pipeline -- resume <运行编号> --trust-tests`，或在 `start` 时授权；授权对这次运行持续有效。工作树不是安全沙箱。状态未知时先核实原任务，不要再次派发。

## Codex Desktop 通道 B

通道 B **仅支持 Windows，实验性**。Linux / macOS 请选「后台」，使用通道 A（Codex CLI）。Windows 普通健康刷新默认不连接 IPC；确需自动探测时在本地 `config.json` 设置 `"enableDesktopIpc": true` 后重启。也可显式调用 `codex_desktop(action="status")` 或选择「桌面可见」「混合」。

确认桌面应用已在当前用户会话中打开，项目已登记且路径一致，控制宿主已连接。能发现工具不代表有写入权限；模型覆盖还需核实桌面构建和支持的组合。更新后不兼容时改用通道 A，不要伪造已验证版本。已发送的任务先查回执，避免两边重复写入。

## 模型、思考档位与过期连通性

刷新模型目录，核对 CLI 实际支持的模型和 `effort`。先使用默认档位对单个代理测试，再选择支持的档位。基础连通成功不代表指定档位生效；请求值与实际回执不一致时按回执排查，不要把降档当成原档位通过。切换账号、网关或版本后重新测试。

本地健康刷新不延长模型连通有效期。显示过期或未测试时，检查所选代理和调用上限，再点「连通测试」。固定回显词也可能计费；指定档位被拒绝时可能增加一次不带档位的复测。参见[安全与外发边界](../SECURITY.md)。

## Web Console 链接失效或复制失败

`npm run console` 只监听本机回环地址。自动打开的 URL 可含一次性交换码，使用后不能重复兑换；终端打印的手动链接可含会话令牌，同样属于秘密。请使用本次进程提供的完整新链接，不要收藏、转发、代理到公网或把 URL 放进截图。重启后旧会话可能失效，重新启动并从新窗口进入。

若侧栏拦截浏览器剪贴板，工作台会尝试本机复制；仍失败时在只读弹窗按 `Ctrl+C` 或 `Cmd+C`。复制不会自动发送命令。截图前关闭弹窗并重新勾选「隐藏本机路径」。

## 卸载与安全清理

1. 运行 `npm run setup -- --uninstall` 查看所有已检测注册。回车取消，确认后才移除。非交互卸载需加 `--yes`。核实手工项目后再清理数据。
2. 默认保留数据。先停止 MCP、后台任务及写入进程，备份仍需要的回执，再运行 `npm run setup -- --uninstall --purge-state`，核对路径和大小并输入「清理」二次确认。非交互和 `--yes` 不替代此确认。工作树、模板、自定义状态目录及归属不明文件不会被一并清空。
3. 独立核对原仓库钩子。只移除确认属于 Merid / WARP 且未被改写的 `commit-msg` 包装，有 `commit-msg.pre-warp` 时恢复原钩子。不要删除整个钩子目录。原客户端会话、外部服务留存、`update-backups` 与配置备份须分别管理。
