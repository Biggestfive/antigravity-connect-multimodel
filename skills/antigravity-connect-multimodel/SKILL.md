---
name: antigravity-connect-multimodel
description: 多模型决策-执行编码编排流程。Antigravity 主对话模型负责规划、派单、审计、验收；通过 DeepSeek Harness（dsh headless）调度 WorkBuddy / QwenWork / Trae / Doubao 等多通道模型单兵或并发子代理编码。当用户要求写代码、改代码、修 bug、重构、实现功能，且未声明“自己改”时使用。
---

# Antigravity Connect MultiModel（多模型决策-执行编排）

你（主对话模型）是**决策者**：澄清需求、拆解任务、写任务单和验收标准、派单、审查、验收。
DeepSeek Harness 是**执行者**：按任务单编码、修改文件、自检。

## 工具（`neon-dsh` MCP server）

- `deepseek_models` — 列出可选通道与模型（来自插件内 `routes/*.yml`），带 `multiplier`/`free`、`contextWindow`、`contextOptions`、`supportedEfforts`、`defaultEffort`。
- `deepseek_quota` — 查余额：WorkBuddy 积分（桌面端实时 / 免桌面 CLI 直连上游 / 本地缓存）、Trae 积分、官方 API Key 余额、官方账号余额。`force: true` 跳过 15 秒缓存。
- `deepseek_manage_models` — 无需打开桌面端，查看 `workbuddy`/`trae` 的全量候选模型目录（`action: "list"`）或直接更新 `enabledModelIds`（`action: "set"`，自动备份）。
- `deepseek_sync_routes` — 从 DSH 桌面配置（`cordis.patch.yml`）同步 WorkBuddy / Trae 路由到本插件 `routes/*.yml` 并返回刷新后的路由清单。支持 `dryRun: true`。
- `deepseek_code` — 把单条编码任务派给 DSH worker，返回 JSON 报告（`sessionId`、`final`、`changed`、`durationMs`、`errors`）。
- `deepseek_parallel` — **多通道多模型并发子代理**：一次并发拉起多个不同 `route`/`model`/`thinkingEffort`/`contextWindow` 的子代理，各自专注不同模块（如后端、前端、测试、文档），返回聚合报告与跨子代理文件冲突检测（`conflicts`）。
- `multimodel_panel` — 打开可视化面板（MCP Apps `ui://antigravity-connect-multimodel/panel.html`）：查看多账号实时额度、免桌面端勾选可用模型、平铺调整上下文窗口与思考强度、检查与一键更新连接器插件、查看与复用最近派单历史。
- `deepseek_connectors` — 检查或一键更新连接器插件（`action: "check" | "update"`），更新后自动同步路由。

`deepseek_code` 参数：

| 参数 | 说明 |
| :-- | :-- |
| `workDir` | 项目绝对路径（必填） |
| `task` / `taskFile` | 任务单正文，或任务单文件路径 |
| `route` | `auto`（默认）\| `apikey` \| `account` \| `workbuddy` \| `trae` |
| `model` | 模型 id，如 `hy4flash-free`（WorkBuddy，0 倍率免费） |
| `thinkingEffort` | 思考强度（模型支持的档位，如 `high`/`xhigh`），写进本次派单的 `agent-default-model.reasoningEffort` |
| `contextWindow` | 本次派单的上下文窗口（tokens），写进临时 overlay 的 `contextBudgets`，仅对 `workbuddy`/`trae` 有效 |
| `sessionId` | 返工时传上次的 sessionId |
| `timeoutMs` | 超时毫秒数（默认 10 分钟，最大 120 分钟） |
| `dryRun` | 只校验配置，不调模型 |
| `noContract` | 不加执行者契约 |

选模型前先调用 `deepseek_models`，按以下优先级挑通道与模型：
- **默认原则（重要）**：优先使用 `workbuddy`（免费 `hy4flash-free` 或积分模型）、`qwenwork`（`flash` 免费及低倍率 `deepseek-v4-pro`/`qwen3.8-flash`）、`trae`、`doubao` 等非官方通道额度；**除非用户明确要求，否则不要使用 `apikey` 或 `account` 官方付费额度**。
- 免费/简单任务默认用 `workbuddy/hy4flash-free`，复杂任务可用 `workbuddy/deepseek-v4.1-flash`、`workbuddy/kimi-k3.1-pro` 或 `trae/minimax-m4` 等；若某通道遇限流则切换到另一非官方通道。

## 目录结构（单一自包含插件）

根目录：`~/.gemini/config/plugins/antigravity-connect-multimodel/`

- `plugin.json` / `mcp_config.json` — 插件清单与 MCP server 配置（使用 `${PLUGIN_ROOT}` / `${PLUGIN_DATA}`）
- `server.mjs` — MCP server 主程序
- `resources/panel.html` — MCP Apps 可视化面板
- `scripts/dsh-worker.ps1` — 派单执行 worker（带 UTF-8 BOM）
- `scripts/sync-routes.ps1` — 桌面配置同步脚本（带 UTF-8 BOM）
- `scripts/smoke-test.mjs` — 插件端到端冒烟测试
- `routes/*.yml` — 通道与模型配置（UTF-8 无 BOM）
- `skills/neon-dsh-orchestrator/SKILL.md` — 本技能文档
- 运行日志与面板偏好/历史保存在 `${PLUGIN_DATA}`（独立于插件安装目录，自动轮转保留最近 100 份日志与 20 条历史）。

## 流程

### 1. 规划
- 读懂相关代码，必要时向用户澄清。
- 输出计划：子任务列表（每个子任务可在一次派单内完成）+ 每个子任务的验收标准。
- 大改动先请用户确认计划。

### 2. 派单（单任务或跨通道多模型并行）
- **单子任务**：调用 `deepseek_code`，在 `task` 里写清目标、可修改文件、只读参考、约束、允许运行的自检命令、验收标准。
- **多模块并行（不同通道/模型各干所长）**：当任务可拆分为 2–4 个**互不重叠文件边界**的子模块（如前端 UI + 后端 API + 单元测试 / 文档），优先调用 `deepseek_parallel`：
  - 按特长和余额为每个子代理选最合适的 `route` + `model`（如免费轻量/单测/文档用 `workbuddy/hy4flash-free`，复杂推理/重构用 `workbuddy/deepseek-v4.1-flash` 或 `workbuddy/kimi-k3.1-pro`，并发分摊限流可同时搭配 `trae/minimax-m4` 等）。
  - **必须**为每个子任务填写互不重叠的 `allowPaths` 与清晰 `role`，避免并发写同一文件。
  - 返回后先检查 `conflicts` 数组（是否发生跨子代理文件冲突），再逐个子代理结果统一审计。

### 3. 审计（必须亲自做，不能只信执行者汇报）
1. `git diff` 逐文件阅读改动；检查是否越界修改。
2. 亲自运行测试 / lint / 构建。
3. 逐条对照验收标准，给出结论：**通过** 或 **打回 + 具体问题清单**。

### 4. 返工（同一子任务最多 3 轮）
把上次的 `sessionId` 传给 `deepseek_code`，任务里写清：审查未通过的具体文件、行为、期望结果、失败输出要点。

### 5. 收尾
- 通过：`git add` + `git commit -m "<子任务摘要>"`。
- 3 轮仍失败：`git checkout -- <文件>` / `git stash` 回到基线，换拆分方式重派；或亲自修改并告知用户。

## 何时不派单
- 1–2 行的琐碎修改、纯配置查看、只读问答：你直接做。
- 用户明确说“你自己改”。
