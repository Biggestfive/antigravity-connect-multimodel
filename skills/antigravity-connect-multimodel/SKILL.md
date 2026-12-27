---
name: antigravity-connect-multimodel
description: 多模型决策-执行编排。主模型规划/审计/验收，通过 antigravity-connect-multimodel_multimodel MCP 按 2026.10–12 国产新模型能力边界与成本梯度，调度 WorkBuddy/QwenWork/Trae/Doubao 与用户已启用的第三方 API (custom-api) 通道单兵或并发编码。写代码/改代码/修 bug/重构且用户未要求"自己改"时触发。
---

# MultiModel 2026.10–12 旗舰分工与极速编排（省 Token 版）

> **按需轻量探测**：不要每次派单都调 `deepseek_models` 拉大段 JSON；但**新会话首次派单前、选型报错或怀疑用户新增了第三方 API 时**，先调一次 `deepseek_models`，记住本机已启用的 `kind: "custom-api"` 通道与模型清单（后续直接复用，**勿在对话复述 JSON**）。
> **额度红线**：允许自主调度所有非官方通道——包括内置连接器（`workbuddy` / `qwenwork` / `trae` / `doubao`）以及用户已启用的第三方 API（`kind: "custom-api"`）；**仅官方付费通道 `apikey` / `account` 未经用户明确要求禁止动用**。未在 `deepseek_models` 启用且未在下表列出的 route/model，**严禁臆造**。

## 1. MCP 工具速查（server: `antigravity-connect-multimodel_multimodel`）

| 工具 | 用途 | 必填 / 常用参数 |
| :--- | :--- | :--- |
| `deepseek_code` | 单任务派单 | `workDir`, `task`, `route`, `model`, `thinkingEffort?`, `contextWindow?`, `sessionId?`, `timeoutMs?`, `stallTimeoutMs?`, `maxToolCalls?`, `verifyCmd?`, `autoFixRounds?`, `async?`, `fallback?`, `autoFallback?`, `dryRun?` |
| `multimodel_parallel` | 跨通道多模型并发（最多 8）；`deepseek_parallel` 为其**兼容别名** | `defaultWorkDir`, `maxConcurrency?`(默认 4), `isolate?`(`"shared"\|"worktree"`), `mode?`(`"partition"\|"race"`), `allowPaidInRace?`, `async?`, `tasks: [{id, role, route, model, allowPaths, task, thinkingEffort?, contextWindow?, stallTimeoutMs?, maxToolCalls?, verifyCmd?, autoFixRounds?, fallback?, autoFallback?}]` |
| `multimodel_pipeline` | 后台多阶段流水线（实现→验证→审核，最多 12 阶段；DAG 依赖、条件分支、异构评审） | `name?`, `defaultWorkDir?`, `stopOnFailure?`(默认 true), `async?`, `contractFile?`, `stages: [{id?, name?, kind: "single"\|"parallel"\|"verify", task?, tasks?, verifyCmd?, continueOnFailure?, dependsOn?, when?, reviewBy?, contractFile?}]`（占位符 `{{prev.final}}` / `{{prev.changed}}` / `{{stages.<id>.final}}`） |
| `multimodel_jobs` | 异步任务进度、分段等待、取结果/中止 | `action: "list"\|"status"\|"result"\|"wait"\|"cancel"`, `jobId?`, `waitMs?`(默认 120000) |
| `multimodel_orchestration` | 读/写【planner / executor / reviewer】三角色默认模型与预设 | `action: "get"\|"set"\|"apply_preset"\|"reset_auto"`, `mode?: "auto"\|"preset"\|"custom"`, `presetId?`(`auto`/`flagship-balanced`/`fast-frugal`/`fullstack-ui`/`zero-cost`), `planner?`/`executor?`/`reviewer?`: `{route, model, thinkingEffort?, contextWindow?} \| null` |
| `deepseek_quota` | 查多账号实时额度 | `force?`(默认 false，15s 缓存) |
| `deepseek_accounts` | 查看全通道账号状态或配置登录 | `action: "list"\|"add_apikey"\|"qwenwork_pat"\|"launch_login"` |
| `deepseek_models` | 查全量通道与模型元数据 | `{}`（按需调用，勿每次都调） |
| `deepseek_sync_routes` | 同步/自动发现桌面连接器 | `discover?`(默认 true), `dryRun?` |
| `deepseek_manage_models` | 免桌面端勾选启用模型 | `action: "list"\|"set"`, `route`, `enabledModelIds?` |
| `deepseek_connectors` | 检查/一键更新连接器 | `action: "check"\|"update"`, `packages?` |
| `multimodel_panel` | 打开可视化侧边栏面板 | 可选预填 `workDir`, `task`, `route`, `model`, `thinkingEffort`, `contextWindow` |

## 2. 2026.10–12 国产新模型能力边界与成本矩阵（倍率 / 上下文 / 思考档全部为本机实测）

| 模型（发布 · 定位） | 首选真实通道（倍率 / 上下文 / 档位） | 备选真实通道 | 长板 | 短板与避坑 |
| :--- | :--- | :--- | :--- | :--- |
| **DeepSeek-V4.1-Flash**（12.14 升级 1214，10.17 迭代 · 后端/终端主力） | `qwenwork/deepseek-flash`（x0.1, 1M, low/high/max） | `trae/deepseek-v4.1-flash`（x0.06, 350k, low/high/xhigh）<br>`workbuddy/deepseek-v4.1-flash`（x0.11, 1M, low/high/max） | 并行工具调用大幅压缩往返轮次，Terminal-Bench / Computer Use 极强，性价比最高 | 精细 UI 审美不如 M4；`trae` 仅 350k，长程多轮别用 |
| **Kimi-K3.2-Flash**（与 DeepSeek-Flash 同定位，能力更强） | `workbuddy/kimi-k3.2-flash`（x0.1, low/medium/high/xhigh/max, 视觉） | — | 与 `deepseek-flash` 同属低倍率日常高频主力档，但综合能力更强，且支持图片多模态与工具调用 | 无备选内置通道；超长整仓深水区仍可升级 `kimi-k3.1-pro` |
| **MiniMax M4**（12.03 · 2.74T MoE / 66B 激活 · 前端 UI + 原生多模态） | `workbuddy/minimax-m4`（x0.35, 1M, low/medium/high/xhigh/max） | `trae/minimax-m4`（x0.37, 350k）<br>`qwenwork/minimax-m4`（x0.64, 500k）<br>`trae/minimax-m4-highspeed`（x0.75, 350k，高速版） | 前端审美与工程落地、原生多模态、3D/游戏/长程编程，价格比同类旗舰低 30–70% | 极端复杂多端架构规划略逊于 K3.1 / GLM-5.4 |
| **阶跃 Step-5**（12.01 正式版 · 600B MoE / 27B 激活 · 1M） | `qwenwork/step-5`（x0.7, 1M, low/medium/high） | —（`workbuddy` 未启用 step-5，勿写） | 输出 Token 剪枝省 53%，干活利索，复杂软件工程 + 交互渲染强 | 极端长程偶发边缘细节粗糙；牌价 7元/20元 per MTok，x0.7 不算极低 |
| **智谱 GLM-5.4**（11.23 · 750B Loop Transformer 循环推演 · 原生视觉） | `qwenwork/glm-5.4`（x1.2, 1M, low/high/max） | —（`workbuddy` 未启用 glm-5.4，勿写） | Loop Transformer 反复自纠错，代码与安全审计、泛 Coding、截图视觉对齐最强 | x1.2 倍率偏高 + 高强度思考耗时长，"大炮轰蚊子"式小改别用 |
| **Qwen4-Max**（11.15 · 2.4T / 71B 激活 · 原生视觉） | `qwenwork/qwen4-max`（x1.6, 1M, low/high/max） | —（`trae` 未启用 qwen4-max，勿写） | 复杂多端架构、WebDev / DeepSWE、视觉多模态理解强（官方缓存命中 0.5元/MTok） | x1.6 倍率最高，只给核心架构攻坚，日常勿滥用 |
| **Kimi K3.1 Pro**（10.24 / 11 月初开源 · 2.8–3T MoE / 104B 激活 · 1M） | `workbuddy/kimi-k3.1-pro`（x0.97, 1M, low/high/max） | `trae/kimi-k3.1-pro`（x1.2, 350k，中小仓）<br>**避开** `qwenwork/kimi-k3.1-pro`（x2.4, 1M） | 超长整仓深水区、跨文件理解、Terminal-Bench 65.7%、3D/CAD/复杂 Agent | 输出偏长、烧额度极快（API 13元/68元 per MTok）；务必走 `workbuddy` 避开 x2.4 |
| **腾讯混元 HY4 / HY4-Flash**（11 月上中旬正式版 + 视觉 · Flash 12B 激活 · 960k） | `workbuddy/hy4flash-free`（x0 免费, 960k, high） | `workbuddy/hy4std`（x0.29, 960k, high） | Free 0 积分跑单测/试错/只读探索；Std 原生视觉 + 高性价比常规开发 | 仅支持 `high` 档思考；极端复杂推理不如 GLM-5.4 / K3.1 |
| **蚂蚁 Ling-3.1-Flash**（10 月中旬开源 · 560B MoE / 25B 激活 · 7:1 混合线性注意力 · 1M） | `qwenwork/ling-3.1-flash`（x0.1, 1M, low/medium/high/xhigh） | — | 线性注意力 KV 显存开销极低，超长文档/日志/1M 长对话与工具调用吞吐极快，x0.1 极省 | 偏纯文本/代码/终端，**无原生视觉多模态** |
| **字节豆包 2.1**（Pro / Turbo · 256k） | `doubao/5`（2.1 Pro） | `doubao/3`（2.1 Turbo） | 中文文档、方案撰写、独立中小模块；走豆包独立套餐池，不抢其他通道积分 | 256k 上限，不适合超大仓 |
| **0 积分免费主力** | `workbuddy/hy4flash-free`（x0, 960k） | `qwenwork/flash`（x0, 1M） | 0 积分做单测、类型标注、格式化、只读检索与试错 | 复杂架构与疑难 Bug 必须升级 |

### 第三方 API（`kind: "custom-api"`）自主选路规则（通用，不限通道名）

- **同等看待，自主参与选型**：任何通过 `deepseek_models` 查到的已启用 `kind: "custom-api"` 通道，只要其模型 ID 与 §2 矩阵同类或同族（包括完全同名或带版本/日期后缀，如 `deepseek-v4.1-flash-*`、`kimi-k3.2-flash`、`minimax-m4`、`glm-5.4`、`qwen4-max`、`kimi-k3.1-pro`、`ling-3.1-flash` 等），都应按所属模型家族的能力边界与 §2 同等纳入自主选型，**不要只盯着 4 个内置连接器**。
- **优先考虑分流的场景**：① 并发派单（`multimodel_parallel`）需要跨通道分散压力、避免同通道抢池/限流时；② 内置连接器近期频繁出现 `stall_timeout` / `hard_timeout` / `max_tool_calls` / 限流 / 额度不足时；③ `custom-api` 中有内置连接器未启用或版本更新的同族模型时。
- **安全边界**：`custom-api` 仍须遵守“只选用户已启用的模型”原则；新发现的未知冷门模型仅在明确匹配任务或用户点名时选用，不盲目调用非代码类模型（如 TTS / 生图 / 专用决策小模型）。

### 三档派单决策树（先判规模与成本，再选模型）

1. **T0 · 0 积分快活**（新增/补单测、类型标注、格式化、批量重命名、只读探索与日志归纳，且失败可重来）：`workbuddy/hy4flash-free`（`high`）或 `qwenwork/flash`；产物验收不过再升 T1。
2. **T1 · x0.06–0.37 日常主力**（默认档，占全部派单 ~85%）：常规后端/终端/Agent 改码 → `workbuddy/kimi-k3.2-flash`(x0.1，与 `deepseek-flash` 同定位但能力更强、支持视觉) 或 `qwenwork/deepseek-flash`(x0.1，1M 并行工具调用主力)；前端 UI 审美与多文件落地 → `workbuddy/minimax-m4`；截图/视觉对齐的常规开发 → `workbuddy/hy4std`；超长文档/日志吞吐 → `qwenwork/ling-3.1-flash`；中文文档与独立小模块 → `doubao/5`；中小仓极速省钱 → `trae/deepseek-v4.1-flash`(x0.06)。
3. **T2 · x0.7–1.6 重型攻坚**（必须先说明理由，单次任务再贵也值）：高难重构 + 安全审计 → `qwenwork/glm-5.4`(`max`)；超长整仓深水区/跨文件重构 → `workbuddy/kimi-k3.1-pro`；复杂多端架构或重度视觉理解 → `qwenwork/qwen4-max`；复杂软工 + 交互渲染/状态机 → `qwenwork/step-5`。
4. **判据**：改动 ≤2 文件且无审美/安全要求 → T0/T1；跨 3–10 文件、有 UI 或渲染 → T1（UI 用 M4）；跨仓/整仓、并发/安全/协议级 → T2。**不确定就先 T1 试一轮**，失败再升级，别一上来用 x1.6。

### 典型跨通道并发组合（`multimodel_parallel`，`partition` 分工）
- **全栈新功能**：`workbuddy/minimax-m4`（前端 UI）+ `qwenwork/deepseek-flash`（后端 API/终端）+ `qwenwork/glm-5.4`（架构与安全审计）+ `workbuddy/hy4flash-free`（单测）+ `doubao/5`（文档）。
- **高风险重构双重把关**：`qwenwork/deepseek-flash` 或 `qwenwork/step-5` 执行改造 → `qwenwork/glm-5.4`(`max`) 异构独立审计。
- **超长仓体量大活**：`workbuddy/kimi-k3.1-pro` 全局梳理与方案 → `workbuddy/minimax-m4` 落地前端 + `qwenwork/deepseek-flash` 落地后端（各带独立 `allowPaths`）。
- **防撞车**：尽量**跨不同通道**分配子代理（避免同通道抢账号池/限流）；每个子任务**必须**给互不重叠的 `allowPaths`；回收后先查 `conflicts`。`workbuddy` 积分耗尽会自动 `fallback` 到 `qwenwork`/`trae`。

### 重型武器渐进式披露（按需升级）
- 日常 **90%** 任务只用 `deepseek_code`（单任务）或 `multimodel_parallel`（默认 `partition`），**不要预先加载重型参数说明**。
- 仅命中以下三种场景时，先读 [`references/heavy-modes.md`](references/heavy-modes.md) 再派单：**① 疑难赛马**（`race` Best-of-N，必须带 `verifyCmd`，首胜即停）→ 手册「模式 1」；**② 高风险异构审校**（`reviewBy` 闭环，`REJECT` 自动带 `sessionId` 返工，最多 3 轮）→「模式 2」；**③ 多模块 DAG 串联**（`dependsOn` / `when` 拓扑并发 + 只读 `contractFile` 共享契约）→「模式 3」。
- 未命中上述场景时**不要**给 `multimodel_parallel` / `multimodel_pipeline` 加 `mode`、`dependsOn`、`when`、`reviewBy`、`contractFile` 等重型字段。

## 3. 执行闭环（严格遵守）

1. **派单**：`task` 只写核心目标、允许修改路径、自检命令与验收标准，简洁无废话；模型与 `thinkingEffort` 由 §2/§3 决策树决定，不让执行者自己挑模型。
2. **审计（必须亲自做）**：查看 `git diff` 确认无越界修改，并**亲自运行**测试/构建命令，不能只信执行者汇报。
3. **返工（最多 3 轮）**：带上次 `sessionId` 调用 `deepseek_code`，只给具体报错与期望行为；3 轮仍败则回退基线重拆或亲自改。
4. **何时不派单**：1–2 行琐碎修改、只读问答、或用户明确说"自己改"。
5. **异步防超时**：预计 >2 分钟的大型重构或并发任务，传 `async: true` 立即拿 `jobId`，再用 `multimodel_jobs { action: "wait", jobId, waitMs }` 分段等待（默认 120s），彻底绕开宿主单次 MCP 调用 3 分钟超时。
6. **402/429 自动容错**：首轮 `toolCalls === 0` 遇 402 积分不足或 429 限流时，服务端按 `fallback`（或默认 `autoFallback: true` 自动匹配其他非官方通道）无缝切路重试，主模型无需重发任务单；`toolCalls > 0` 的失败**不会**触发切换。
7. **Session 续接边界**：**仅小修返工才续接 `sessionId`**；大文件分阶段生成（前阶段已产出数百/上千行）**不要盲目续接长 `sessionId`**，应新开轻量会话只传关键接口/类名/选择器锚点，更快更省。
8. **动态调参与物理边界**：按难度传 `thinkingEffort`（文档/小改 `low`，常规 `high`，重构/审计 `max`）与 `contextWindow`（中小任务收紧到 `131072`/`262144` 提速省流）；超通道物理上限（`trae` 350k / `doubao` 256k / `workbuddy`·`qwenwork` 1M）由服务端自动钳制并告警，`thinkingEffort` 越界也会按模型元数据钳制/剥离，避免 `UNSUPPORTED_REASONING_EFFORT`。
9. **并发隔离与熔断**：高风险多文件并发可用 `deepseek_parallel` 传 `isolate: "worktree"` 独立 worktree 隔离 + 三方合并回写；长任务默认带 `stallTimeoutMs: 60000`（0 toolCalls 静默卡死自动切路），`timeoutMs >= 300000` 时服务端默认 `autoResumeOnTimeout: 1`（硬超时后已有实质改动则自动带 `sessionId` 接力 1 轮，传 `0` 关闭）。
10. **宿主自检与流水线**：沙箱 `spawn EPERM` 环境传 `verifyCmd` + `autoFixRounds`(0–3) 由宿主进程执行测试并自动返工；实现→验证→独立审核的多阶段任务优先 `multimodel_pipeline`（`async: true`）后台跑完一次性汇报，减少轮询成本。
11. **角色编排设定**：用户指定规划/执行/审核模型或预设时，调 `multimodel_orchestration`（`set` / `apply_preset`，只能选已启用模型）；为 `auto` 或未指定时，由主模型按 §2 矩阵自决，无需写死绑定。
12. **大任务拆分**：大文件/多文件重任务显式传 `timeoutMs: 900000`（15 分钟），并拆成"只读分析 + 局部锚点修改"，配合支持并行工具调用的模型（`deepseek-v4.1-flash` / `deepseek-flash`）压缩轮次。