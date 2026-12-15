# 贡献指南 / Contributing Guide

感谢你对 **Antigravity Connect MultiModel** 的兴趣与支持！欢迎通过 Issue、Discussion 或 Pull Request 参与共建。

---

## 快速上手本地开发

1. **Fork 并克隆仓库**

   ```powershell
   git clone https://github.com/Biggestfive/antigravity-connect-multimodel.git
   cd antigravity-connect-multimodel
   npm install
   ```

2. **链接到本地 Antigravity 插件目录**

   ```powershell
   .\scripts\install.ps1 -DshRoot "<你的 deepseek-harness 路径>" -DesktopHome "<你的 DSH home 目录>"
   ```

3. **运行冒烟测试**

   ```powershell
   npm test
   ```

---

## 目录说明

- `server.mjs` — MCP Server 入口与全部工具实现（JSON-RPC over stdio）
- `resources/panel.html` — MCP Apps 可视化侧边栏 / 全页面板
- `routes/` — 通道注册表（`channels.json`）与内置官方路由模板（`apikey.yml` / `account.yml`）
- `scripts/` — PowerShell Worker 桥接、桌面路由同步、安装脚本与冒烟测试
- `skills/antigravity-connect-multimodel/SKILL.md` — Antigravity Skill 编排说明
- `plugin.json` / `mcp_config.json` — 插件清单与 MCP 配置

---

## 提交规范

- **分支**：请从 `main` 拉取特性分支（如 `feat/add-xxx`、`fix/xxx`、`docs/xxx`）。
- **Commit 信息**：推荐使用 [Conventional Commits](https://www.conventionalcommits.org/) 风格：
  - `feat:` 新功能或新通道适配
  - `fix:` Bug 修复
  - `docs:` 文档与说明更新
  - `refactor:` 代码重构
  - `chore:` 构建、脚本与杂项
- **安全与隐私（重要）**：
  - 切勿提交本机生成的 `routes/workbuddy.yml`、`routes/trae.yml`、`routes/doubao.yml`、`routes/qwenwork.yml` 或任何包含个人路径、API Key、登录令牌的文件。
  - 提交前请确认 `git diff` 干净且不包含敏感信息。

---

## 提 PR 前的自检清单

- [ ] 修改聚焦单一主题，无无关改动
- [ ] 已验证 MCP Server 可正常启动并响应 `initialize` / `tools/list` / `resources/read`
- [ ] 若改动 UI（`resources/panel.html`），已在 Antigravity 侧边栏实测交互
- [ ] 若新增工具或配置项，已同步更新 `README.md` 与 `README.en.md`

---

## Contributing (English Summary)

1. Fork this repository and create a branch from `main`.
2. Run `npm install` and verify your changes locally (`npm test` / manual check in Antigravity).
3. Never commit local machine route overlays, personal paths, API keys, or auth tokens.
4. Open a Pull Request with a clear description of the change and verification steps.
