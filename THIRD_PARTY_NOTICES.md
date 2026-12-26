# 第三方软件声明

根项目运行时仅使用 Node.js 24 内置模块，零第三方运行时依赖。前端构建依赖仅位于 `hosts/mcp-app`，版本和许可证以 `hosts/mcp-app/package-lock.json` 和各发布包的 LICENSE 为依据。

以下五个包在 esbuild 的 MCP 产物元数据中有实际输出（`bytesInOutput > 0`），代码经打包、裁剪和压缩后内联到 `hosts/mcp-app/dist/console.html`。仅由构建工具解析而未进入产物的代码不计入此表。

| 组件及版本 | 声明许可证 |
| --- | --- |
| `@modelcontextprotocol/client@2.4.0` | Apache-2.0 |
| `@modelcontextprotocol/core@2.4.0` | Apache-2.0 |
| `@modelcontextprotocol/ext-apps@2.0.4` | MIT |
| `zod@4.6.7` | MIT |
| `pkce-challenge@5.0.2` | MIT |

独立 Web 控制台 `hosts/web-console/dist/index.html` 无 `node_modules` 打包输入。esbuild 用于构建，不随运行时代码分发。

## 许可证与归属

Apache License, Version 2.0 全文见根目录 [LICENSE](LICENSE)。MCP 三个发布包随附的许可文件均说明了从 MIT 向 Apache-2.0 的过渡：已获重新许可同意的贡献及新代码适用 Apache-2.0，未获同意的历史 MIT 贡献仍适用 MIT。此处保留其 MIT 声明；未打包项目文档。以下分别列出原包版权行，随后为共用的 MIT 许可与免责声明。

- MCP：Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.
- zod：Copyright (c) 2025 Colin McDonnell
- pkce-challenge：Copyright (c) 2019

### MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
