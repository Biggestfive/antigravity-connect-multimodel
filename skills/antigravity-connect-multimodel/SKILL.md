---
name: antigravity-connect-multimodel
description: 多模型决策-执行编排。主模型规划/审计/验收，通过 antigravity-connect-multimodel_multimodel MCP 调度 WorkBuddy/QwenWork/Trae/Doubao 编码。写代码/改代码/修 bug/重构且用户未要求“自己改”时触发。
---

# MultiModel 极速编排指南（省 Token 版）

> **零探测原则**：直接用下方速查表派单，**不要每次先调 `deepseek_models` 拉大段 JSON**（仅当用户问可用模型、选型报错或需换冷门模型时再查）。打开面板后勿在对话复述 JSON。

## 1. MCP 工具速查（server: `antigravity-connect-multimodel_multimodel`）

| 工具 | 用途 | 必填 / 常用参数 |
| :--- | :--- | :--- |
| `deepseek_code` | 单任务派单 | `workDir`, `task`, `route`, `model`, `thinkingEffort?`, `contextWindow?`, `sessionId?`, `timeoutMs?`, `dryRun?` |
| `deepseek_parallel` | 跨通道多模型并发（最多 8） | `defaultWorkDir`, `maxConcurrency?`(默认 4), `tasks: [{id, role, route, model, allowPaths, task, thinkingEffort?, contextWindow?}]` |
| `deepseek_quota` | 查多账号实时额度 | `force?`(默认 false，15s 缓存) |
| `deepseek_models` | 查全量通道与模型元数据 | `{}`（按需调用，勿每次都调） |
| `deepseek_sync_routes` | 同步/自动发现桌面连接器 | `discover?`(默认 true), `dryRun?` |
| `deepseek_manage_models` | 免桌面端勾选启用模型 | `action: "list"|"set"`, `route`, `enabledModelIds?` |
| `deepseek_connectors` | 检查/一键更新连接器 | `action: "check"|"update"`, `packages?` |
| `multimodel_panel` | 打开可视化侧边栏面板 | 可选预填 `workDir`, `task`, `route`, `model`, `thinkingEffort`, `contextWindow` |

## 2. 默认通道与模型速查（直选免查）

- **红线**：优先用非官方通道（`workbuddy` / `qwenwork` / `trae` / `doubao`）；**非用户明确要求，禁止使用 `apikey` / `account` 官方付费额度**。
- **简单/单测/文档（免费）**：`route: "workbuddy"`, `model: "hy4flash-free"`（仅支持 `high`）或 `route: "qwenwork"`, `model: "flash"`（支持 `low/medium/high/xhigh`）。
- **主力编码/重构（高性价比）**：`route: "qwenwork"`, `model: "deepseek-v4-pro"`（x0.2，支持 `low/high/max`，上下文 `200000/400000/1000000`）或 `qwenwork/deepseek-flash`（x0.1）、`workbuddy/deepseek-v4.1-flash`。
- **并发分治/避限流**：用 `deepseek_parallel` 跨通道混跑（如 `workbuddy` + `qwenwork` + `trae/minimax-m4` + `doubao/5`），**每个子任务必须指定互不重叠的 `allowPaths`**，回收后先检查 `conflicts`。

## 3. 执行闭环（严格遵守）

1. **派单**：`task` 只写核心目标、允许修改路径、自检命令与验收标准，简洁无废话。
2. **审计（必须亲自做）**：查看 `git diff` 确认无越界修改，并亲自运行测试/构建命令，不能只信执行者汇报。
3. **返工（最多 3 轮）**：带上次 `sessionId` 调用 `deepseek_code`，只给具体报错与期望行为；3 轮仍败则回退基线重拆或亲自改。
4. **何时不派单**：1–2 行琐碎修改、只读问答、或用户明确说“自己改”。
