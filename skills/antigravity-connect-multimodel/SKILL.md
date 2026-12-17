---
name: antigravity-connect-multimodel
description: 多模型决策-执行编排。主模型规划/审计/验收，通过 antigravity-connect-multimodel_multimodel MCP 按模型能力边界调度 WorkBuddy/QwenWork/Trae/Doubao 最新旗舰模型单兵或并发编码。写代码/改代码/修 bug/重构且用户未要求“自己改”时触发。
---

# MultiModel 旗舰分工与极速编排指南（省 Token 版）

> **零探测原则**：直接按下方矩阵选型派单，**不要每次先调 `deepseek_models` 拉大段 JSON**（仅当用户问可用模型、选型报错或需换冷门模型时再查）。打开面板后勿在对话复述 JSON。
> **额度红线**：严格优先非官方通道（`workbuddy` / `qwenwork` / `trae` / `doubao`）；**非用户明确要求，禁止使用 `apikey` / `account` 官方付费额度**。

## 1. MCP 工具速查（server: `antigravity-connect-multimodel_multimodel`）

| 工具 | 用途 | 必填 / 常用参数 |
| :--- | :--- | :--- |
| `deepseek_code` | 单任务派单 | `workDir`, `task`, `route`, `model`, `thinkingEffort?`, `contextWindow?`, `sessionId?`, `timeoutMs?`, `stallTimeoutMs?`, `maxToolCalls?`, `verifyCmd?`, `autoFixRounds?`, `async?`, `fallback?`, `autoFallback?`, `dryRun?` |
| `multimodel_parallel` | 跨通道多模型并发（最多 8）；`deepseek_parallel` 为其**兼容别名**（参数/返回完全一致） | `defaultWorkDir`, `maxConcurrency?`(默认 4), `isolate?`(`"shared"\|"worktree"`), `mode?`(`"partition"\|"race"`), `allowPaidInRace?`, `async?`, `tasks: [{id, role, route, model, allowPaths, task, thinkingEffort?, contextWindow?, stallTimeoutMs?, maxToolCalls?, verifyCmd?, autoFixRounds?, fallback?, autoFallback?}]` |
| `multimodel_pipeline` | 后台多阶段自动流水线（实现→验证→审核，最多 12 阶段；支持 DAG 依赖、条件分支、异构评审） | `name?`, `defaultWorkDir?`, `stopOnFailure?`(默认 true), `async?`, `contractFile?`, `stages: [{id?, name?, kind: "single"\|"parallel"\|"verify", task?, tasks?, verifyCmd?, continueOnFailure?, dependsOn?, when?, reviewBy?, contractFile?, ...}]`（支持 `{{prev.final}}` / `{{prev.changed}}` / `{{stages.<id>.final}}` 占位符） |
| `multimodel_jobs` | 异步任务进度、分段等待与取结果/中止 | `action: "list"|"status"|"result"|"wait"|"cancel"`, `jobId?`, `waitMs?`(默认 120000) |
| `multimodel_orchestration` | 读/写【规划 planner / 执行 executor / 审核 reviewer】三角色默认模型与预设 | `action: "get"|"set"|"apply_preset"|"reset_auto"`, `mode?: "auto"|"preset"|"custom"`, `presetId?`(`auto`/`flagship-balanced`/`fast-frugal`/`fullstack-ui`/`zero-cost`), `planner?`/`executor?`/`reviewer?`: `{route, model, thinkingEffort?, contextWindow?} | null` |
| `deepseek_quota` | 查多账号实时额度 | `force?`(默认 false，15s 缓存) |
| `deepseek_accounts` | 查看全通道账号状态或配置登录 | `action: "list"|"add_apikey"|"qwenwork_pat"|"launch_login"` |
| `deepseek_models` | 查全量通道与模型元数据 | `{}`（按需调用，勿每次都调） |
| `deepseek_sync_routes` | 同步/自动发现桌面连接器 | `discover?`(默认 true), `dryRun?` |
| `deepseek_manage_models` | 免桌面端勾选启用模型 | `action: "list"|"set"`, `route`, `enabledModelIds?` |
| `deepseek_connectors` | 检查/一键更新连接器 | `action: "check"|"update"`, `packages?` |
| `multimodel_panel` | 打开可视化侧边栏面板 | 可选预填 `workDir`, `task`, `route`, `model`, `thinkingEffort`, `contextWindow` |

## 2. 各厂商最新旗舰模型能力边界与分工矩阵（2026.12 版）

| 角色 / 擅长场景 | 首选通道与旗舰模型（倍率 / 上下文） | 备选 / Fallback 通道 | 能力长板 | 能力边界（勿派） |
| :--- | :--- | :--- | :--- | :--- |
| **主力后端 / 终端 Agent** | `qwenwork/deepseek-flash`（x0.1, 1M, high/max） | `trae/deepseek-v4.1-flash`（x0.06, 350k）<br>`workbuddy/deepseek-v4.1-flash`（x0.11, 1M） | V4.1-Flash 1214 并行工具调用 + Terminal-Bench 61.1；长程多轮避开 `trae` 350k 与 429 | 审美敏感的精细 UI 视觉设计 |
| **前端 UI 审美与工程落地** | `workbuddy/minimax-m4`（x0.35, 1M, high/xhigh） | `trae/minimax-m4`（x0.37, 350k）<br>`qwenwork/minimax-m4`（x0.64, 500k） | 12.03 正式版，AA 47 分追平 Kimi、成本仅约 1/3，兼顾视觉审美与多文件前端落地 | 极端复杂多端架构规划 |
| **视觉多模态前端 / 复杂架构** | `workbuddy/step-5`（x0.33, 1M, high） | `trae/qwen4-max`（x0.69, 350k，视觉对齐）<br>`qwenwork/qwen4-max`（x1.6, 1M） | Step-5 12.01 正式版（Token −53%，KingBench 83.75%）；需截图/视觉多模态对齐切 Qwen4-Max | 琐碎小改（思考耗时偏长） |
| **高难重构 / 代码与安全审计** | `workbuddy/glm-5.4`（x0.69, 1M, max） | `qwenwork/glm-5.4`（x1.2, 1M）<br>`workbuddy/step-5`（x0.33, SEC-bench 强） | Loop Transformer 多轮自纠错抓并发/隐蔽 Bug 最稳；同模型 `workbuddy` 比 `qwenwork` 省 42% | 高频脚手架或纯文档生成 |
| **超长整仓深水区** | `workbuddy/kimi-k3.1-pro`（x0.97, 1M, high） | `workbuddy/minimax-m4`（x0.35, 1M）<br>`trae/kimi-k3.1-pro`（x1.2, 350k，中小仓） | 2.8T MoE + 1M 整仓跨文件理解；避开 `qwenwork` x2.4 高倍率与 `trae` 350k 截断 | 简单 CRUD 或小文件改动 |
| **游戏开发 / 3D / Unity / Godot** | `workbuddy/hy4std`（x0.29, 960k） | `workbuddy/hy4flash-free`（x0, 960k）<br>`workbuddy/minimax-m4`（x0.35） | HY4 11.15 正式版，针对 Unity/Unreal/Godot 与 3D 沙盘交互专项优化 | 通用长文生成（选 M4/Kimi） |
| **极速轻量 / 长文档高吞吐** | `trae/mimo-v2.6-flash`（x0.06, 350k） | `workbuddy/mimo-v2.6-pro`（x0.13, 1M）<br>`qwenwork/ling-3.1-flash`（x0.1, 1M） | MiMo-V2.6 UltraSpeed 极快；知识库/超长文档吞吐选 Ling-3.1-Flash | 超 350k 任务避开 `trae` |
| **中文文档 / 方案 / 独立小模块** | `doubao/5`（豆包 2.1 Pro 工作任务, high） | `doubao/3`（2.1 Turbo 专家） | 中文表达自然、结构化文档与独立中小模块快，走豆包独立套餐池 | 超大仓库上下文（256KB 上限）或高频并发 |
| **0 积分快活 / 单测 / 试错** | `workbuddy/hy4flash-free`（x0 免费, 960k, high） | `qwenwork/flash`（x0 免费, 1M, low~xhigh） | 0 积分消耗，适合补单测、类型标注、格式化与只读探索 | 复杂架构设计或疑难 Bug |

### 典型跨通道并发组合（`multimodel_parallel`）
- **全栈新功能**：`workbuddy/minimax-m4`（前端 UI 审美与工程落地） + `qwenwork/deepseek-flash`（后端 API 与终端工具） + `workbuddy/step-5`（复杂状态机/安全） + `qwenwork/flash`（单测） + `doubao/5`（文档）。
- **高风险重构 + 双重把关**：`workbuddy/step-5` 或 `qwenwork/deepseek-flash` 执行改造 → `workbuddy/glm-5.4`（`max`）独立审计边界漏洞。
- **并发防撞车**：尽量**跨不同通道**分配子代理（避免同通道争抢账号池或限流），`workbuddy` 付费积分为 0 时会自动 `fallback` 到 `qwenwork`/`trae`；**必须**为每个子任务指定互不重叠的 `allowPaths`，回收后先检查 `conflicts`。

### 重型武器渐进式披露（按需升级）
- 日常 **90%** 任务直接用 `deepseek_code`（单任务）或 `multimodel_parallel`（默认 `partition` 并发分工），不要预先加载重型参数说明。
- 仅当命中以下三种场景时，先读取 [`references/heavy-modes.md`](references/heavy-modes.md) 再按对应模式派单：
  1. **疑难赛马**（`race` Best-of-N，必须带 `verifyCmd`，首胜即停）：→ 手册「模式 1」；
  2. **高风险异构审校**（`reviewBy` 评审闭环，`REJECT` 自动带 `sessionId` 返工，最多 3 轮）：→ 手册「模式 2」；
  3. **多模块 DAG 串联**（`dependsOn` / `when` 拓扑并发 + 只读 `contractFile` 共享契约）：→ 手册「模式 3」。
- 未命中上述场景时**不要**给 `multimodel_parallel` / `multimodel_pipeline` 加 `mode`、`dependsOn`、`when`、`reviewBy`、`contractFile` 等重型字段。

## 3. 执行闭环（严格遵守）

1. **派单**：`task` 只写核心目标、允许修改路径、自检命令与验收标准，简洁无废话。
2. **审计（必须亲自做）**：查看 `git diff` 确认无越界修改，并亲自运行测试/构建命令，不能只信执行者汇报。
3. **返工（最多 3 轮）**：带上次 `sessionId` 调用 `deepseek_code`，只给具体报错与期望行为；3 轮仍败则回退基线重拆或亲自改。
4. **何时不派单**：1–2 行琐碎修改、只读问答、或用户明确说“自己改”。
5. **异步防超时**：预计耗时 >2 分钟的大型重构或并发任务，派单传 `async: true` 立即取回 `jobId`，再用 `multimodel_jobs { action: "wait", jobId }` 分段等待（默认 120s），彻底绕开宿主单次 MCP 调用 3 分钟超时。
6. **402/429 自动容错**：首轮 `toolCalls === 0` 遇 402 积分不足或 429 限流时，服务端按 `fallback`（或默认 `autoFallback: true` 自动匹配其他非官方通道）无缝切路重试，主模型无需重发任务单。
7. **Session 续接边界**：**仅小修返工才续接 `sessionId`**；大文件分阶段生成（前阶段已产出数百/上千行代码）**不要盲目续接长 `sessionId`**，应新开轻量会话并只传关键接口/类名/选择器锚点，速度更快且更省积分。
8. **角色编排设定**：用户在对话中指定规划/执行/审核模型或预设时，调 `multimodel_orchestration` 持久化（`set` / `apply_preset`，仅可选已启用模型）；若为 `auto`（或未指定），由主模型按上方能力边界矩阵自主架构分工，无需写入固定绑定。
9. **大任务超时与拆分**：大文件/多文件重任务派单时显式传 `timeoutMs: 900000`（15 分钟），避免刚改完还没汇报就被默认 10 分钟（`600s`）掐断；同时尽量拆成“只读分析 + 局部锚点修改”，并配合支持并行工具调用的模型（如 `deepseek-v4.1-flash` / `deepseek-flash`）缩短轮次。
10. **动态调参与物理边界**：主模型应按任务难度在派单时动态传入 `thinkingEffort`（简单改动/文档 `low`/`medium`，常规开发 `high`，复杂重构与安全审计 `max`）与 `contextWindow`（中小任务主动收紧如 `131072`/`262144` 提速省流；超出通道物理上限如 `trae` 350k 会由服务端自动钳制并告警）。`thinkingEffort` 超出模型支持范围时，服务端按模型元数据自动钳制/剥离并告警，避免 `UNSUPPORTED_REASONING_EFFORT`。模型能力选型始终由规划决策层结合本矩阵决定，不依赖黑盒自动降权。
11. **并发物理隔离与冷却**：高风险多文件并发重构可在 `deepseek_parallel` 传 `isolate: "worktree"` 开启独立 git worktree 隔离与三方合并回写；通道遇 402/429 后服务端自动冷却跳过，账号池优先消耗临期积分。
12. **熔断、宿主自检与后台流水线**：长任务默认带 `stallTimeoutMs: 60000`（0 toolCalls 静默卡死自动切路）与活跃宽限；`timeoutMs >= 300000`（≥5 分钟）时服务端默认启用 `autoResumeOnTimeout: 1`（硬超时后若已有实质改动则自动带 `sessionId` 接力收尾 1 轮，显式传 `0` 关闭）；需要规避沙箱 `spawn EPERM` 时传 `verifyCmd` + `autoFixRounds`（0–3）由宿主进程执行测试并自动返工；多阶段串联（实现 → 验证 → 独立审核）优先用 `multimodel_pipeline`（`async: true`）后台跑完一次性汇报，减少主模型轮询成本。
