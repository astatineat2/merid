# 经纬 · Merid 开发规范

- 使用 Node.js 24 和 ESM。运行时只使用 Node 内置模块；前端构建依赖仅安装到 `hosts/mcp-app`。
- 排查已安装服务先调用 `agent_orchestrate(action="health")`，核对 `runtime`。离线时读取状态目录中的 `installation.json`。不要把当前项目当作安装目录。
- 本地配置由 `MERID_CONFIG_DIR`（兼容 `WARP_CONFIG_DIR`）或安装目录的 `config` 提供。不要提交账号、凭证、真实会话、绝对路径或本地状态。
- 修改源码后运行 `npm run stamp:public`，再运行 `npm ci --prefix hosts/mcp-app`、`npm run build:app`。提交同步更新的构建戳和两份 dist，不要手改产物。
- Windows 执行 `npm test`；Linux 执行 `node --test test/core/*.test.mjs`。测试使用临时目录，不能修改真实宿主注册。
- 安装前预览计划；修改已安装宿主、发布或推送前须获得用户确认。
