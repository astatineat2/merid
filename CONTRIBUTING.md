# Contributing to 经纬 · Merid

感谢你关注并参与经纬 · Merid（`codex-dual-bridge`）的开源共建。提交代码或 Issue 前，请先阅读以下开发与安全规范。

## 开发环境

- **Node.js 24.x** 与 **Git**（核心运行时与测试无第三方 npm 依赖）。
- 修改前端工作台源码（`hosts/mcp-app/src/*`）前，请先安装构建工具依赖：

```sh
npm ci --prefix hosts/mcp-app
```

- 在公开仓库中修改任何源码、文档或前端面板后，提交 PR 前请依次执行：

```sh
npm run stamp:public
npm run build:app
npm test
```

## 编码与安全约束

1. **禁止硬编码本机路径**：生产源码（`adapters/`、`config/`、`core/`、`hosts/`、`scripts/`、`mcp_config.json`）与公开文档不得包含任何盘符绝对路径、个人用户名、本机端口令牌或真实账号信息。CI 会在每次提交时自动执行路径与复建校验。
2. **严格 CSP 与纯 DOM 渲染**：前端工作台（`hosts/mcp-app/src/*`）打包为单文件 HTML 并带有精确脚本 SHA-256 CSP。禁止使用 `innerHTML`、外链 `<script>` 或外链 `<link>`；所有文本统一通过纯 DOM 文本节点渲染。
3. **不越权自动外发**：涉及外发真实对话摘录、模型探测或故障切换的改动，必须明示接收方、调用上限和确认门槛，并补充对应单测。
4. **隐私与脱敏**：请勿在测试夹具、截图或提交记录中附带真实 API 密钥、OAuth Token、真实会话 UUID、本机配置文件或带令牌的 Web Console URL。

## 提交与审查

- 每个 PR 聚焦单一主题，附上最小复现或对应的 `node:test` 回归测试。
- 确保 `npm test` 通过，且 `npm run stamp:public` + `npm run build:app` 后 `core/build.json`、`hosts/mcp-app/dist/console.html` 与 `hosts/web-console/dist/index.html` 与提交内容一致。
- 发现安全漏洞请不要直接开公开 Issue，请按 [SECURITY.md](SECURITY.md) 指引私下反馈。

## 许可协议

向本仓库提交贡献即表示你同意你的贡献按 [Apache-2.0](LICENSE) 协议发布。
