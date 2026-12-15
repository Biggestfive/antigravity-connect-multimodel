# Antigravity Connect MultiModel

**中文** | [English](./README.en.md)

> **决策-执行多模型编排插件（Antigravity Plugin + MCP Server + MCP Apps UI）**
>
> 由 Antigravity 主对话模型负责架构规划、任务拆解、代码审计与验收；通过本地 MCP Server 调度 DeepSeek Harness（`dsh headless`）与多平台连接器（WorkBuddy / QwenWork / Trae / Doubao / DeepSeek 官方等），支持**单兵编码**与**跨通道多模型并发子代理**。

## 核心特性

- **多通道统一调度（配置驱动）**：通过 `routes/channels.json` 统一注册通道、优先级与模型清单，默认优先消耗非官方/免费额度，避免误耗官方 API 余额。
- **跨通道多模型并发子代理（`deepseek_parallel`）**：一次调用并发拉起最多 8 个不同通道/不同模型的子代理分治不同模块（后端、前端、测试、文档），支持独占可写路径约束（`allowPaths`）与**跨子代理文件冲突自动检测**。
- **MCP Apps 可视化侧边栏 / 全页面板（`multimodel_panel`）**：
  - **多账号池实时额度看板**：WorkBuddy（桌面实时 / 免桌面 CLI 直连）、QwenWork（cn/intl 双站汇总）、Trae（多号并发汇总）、豆包（零推理消耗直连）与官方余额。
  - **免桌面端管理模型（`deepseek_manage_models`）**：直接搜索并勾选 `lastCatalog` 全量候选模型写回本地路由。
  - **一键参数覆盖**：胶囊按钮平铺切换上下文窗口（临时 overlay）与思考强度（`reasoningEffort`），按 `route::model` 持久化。
  - **连接器版本检查与一键更新（`deepseek_connectors`）**：直连 npm registry 检查最新版并一键升级同步。
  - **派单历史与返工续接**：最近 30 条派单记录（含子代理角色、耗时、改动数）持久化于 `${PLUGIN_DATA}`，一键填入 `sessionId` 返工。
- **跨版本兼容与工程护栏**：动态协商未来 MCP 协议版本、未展开 `${PLUGIN_*}` 自动回退、Windows 进程树超时回收（`taskkill /T /F`）、精准 Git 改动检测、日志与备份自动轮转。

## 架构概览

```text
Antigravity (主模型规划 / 审计 / 验收)  <--->  MCP Apps 侧边栏面板 (resources/panel.html)
                     │
                     │ JSON-RPC (stdio / postMessage)
                     ▼
             MCP Server (server.mjs)
   ┌─────────────────┼─────────────────┬──────────────────┐
   │ deepseek_models │ deepseek_quota  │ deepseek_parallel│ deepseek_connectors
   │ deepseek_code   │ manage_models   │ sync_routes      │ multimodel_panel
   └─────────────────┴─────────────────┴──────────────────┘
                     │
                     ▼
         Worker Bridge (scripts/dsh-worker.ps1)
                     │  --profile headless --patch <route>.yml --json
                     ▼
        DeepSeek Harness CLI (dsh) + 多通道连接器插件
     (WorkBuddy · QwenWork · Trae · Doubao · Official API)
```

## 快速安装（Windows）

### 前置条件
- Node.js >= 20（推荐 24+）
- 已安装 [Antigravity](https://antigravity.google)
- 已本地构建或安装 DeepSeek Harness（`dsh` CLI）及所需连接器插件

### 一键安装

```powershell
git clone https://github.com/Biggestfive/antigravity-connect-multimodel.git
cd antigravity-connect-multimodel
.\scripts\install.ps1 -DshRoot "<你的 deepseek-harness 路径>" -DesktopHome "<你的 DSH home 目录>"
```

安装完成后重启 Antigravity（或在 MCP Servers 设置中刷新），即可在侧边栏 `+` 菜单和左侧插件栏打开 **MultiModel** 面板。

## 扩展新通道（零改代码）

- **DSH 桌面新连接器插件**：安装并登录后，在侧边栏点击「同步桌面配置」（调用 `deepseek_sync_routes({ discover: true })`）即可自动发现、登记到 `routes/channels.json` 并生成路由文件。
- **自定义 API 通道**：在 `routes/channels.json` 新增一条配置并放置对应的 `routes/<route>.yml` 即可生效。

## 自检

```powershell
npm test
# 或直接运行：
node scripts/smoke-test.mjs
```

## 参与贡献

欢迎提交 Issue 或 Pull Request！详情请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## License

[MIT](./LICENSE)
