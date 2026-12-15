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
| `deepseek_code` | 单任务派单 | `workDir`, `task`, `route`, `model`, `thinkingEffort?`, `contextWindow?`, `sessionId?`, `timeoutMs?`, `async?`, `fallback?`, `autoFallback?`, `dryRun?` |
| `deepseek_parallel` | 跨通道多模型并发（最多 8） | `defaultWorkDir`, `maxConcurrency?`(默认 4), `async?`, `tasks: [{id, role, route, model, allowPaths, task, thinkingEffort?, contextWindow?, fallback?, autoFallback?}]` |
| `multimodel_jobs` | 异步任务进度、分段等待与取结果/中止 | `action: "list"|"status"|"result"|"wait"|"cancel"`, `jobId?`, `waitMs?`(默认 120000) |
| `deepseek_quota` | 查多账号实时额度 | `force?`(默认 false，15s 缓存) |
| `deepseek_accounts` | 查看全通道账号状态或配置登录 | `action: "list"|"add_apikey"|"qwenwork_pat"|"launch_login"` |
| `deepseek_models` | 查全量通道与模型元数据 | `{}`（按需调用，勿每次都调） |
| `deepseek_sync_routes` | 同步/自动发现桌面连接器 | `discover?`(默认 true), `dryRun?` |
| `deepseek_manage_models` | 免桌面端勾选启用模型 | `action: "list"|"set"`, `route`, `enabledModelIds?` |
| `deepseek_connectors` | 检查/一键更新连接器 | `action: "check"|"update"`, `packages?` |
| `multimodel_panel` | 打开可视化侧边栏面板 | 可选预填 `workDir`, `task`, `route`, `model`, `thinkingEffort`, `contextWindow` |

## 2. 各厂商最新旗舰模型能力边界与分工矩阵

| 角色 / 擅长场景 | 首选通道与旗舰模型（倍率 / 上下文） | 备选通道 | 能力长板 | 能力边界（勿派） |
| :--- | :--- | :--- | :--- | :--- |
| **主力后端 / 算法 / 疑难排错** | `workbuddy/deepseek-v4.1-flash`（x0.11, 1M, high/max） | `trae/deepseek-v4.1-flash`（x0.06）<br>`qwenwork/deepseek-flash`（x0.1, 1M） | DeepSeek 最新 Flash（DeepSWE 77.0 / Terminal-Bench 4.0 顶级）；极速低成本推理与终端 Agent 执行，优先于旧版 v4-pro | 审美敏感的精细 UI 视觉设计 |
| **前端 UI / 整仓超长上下文** | `workbuddy/kimi-k3.1-pro`（x0.97, 1M, high） | `trae/kimi-k3.1-pro`（x1.2）<br>`qwenwork/kimi-k3.1-pro`（x2.4） | 2.8T MoE + 1M+ 上下文；整仓级跨文件理解与复杂前端工程落地强 | 简单 CRUD 或小文件改动（倍率偏高） |
| **大型架构 / 复杂多文件特性** | `qwenwork/qwen4-max`（x1.6, 1M, high/max） | `trae/qwen4-max`（x0.69，目录可选） | 2.4T MoE，DeepSWE 75.7 / Vibe Code 74.0；长程规划与复杂业务状态机强 | 琐碎小改（思考冗长、耗时/倍率高） |
| **代码审计 / 安全与边界复核** | `qwenwork/glm-5.4`（x1.2, 1M, max） | `workbuddy/glm-5.4`（x0.69，目录可选） | Loop Transformer 双轮反思，KingBench 4 55.3%；抓并发/安全/隐蔽 Bug 最稳 | 高频脚手架或纯文档批量生成 |
| **前端审美方向 / 视觉方案 & 联调** | `workbuddy/minimax-m4`（x0.35, 1M, high/xhigh） | `trae/minimax-m4`（x0.37, 350k）<br>`qwenwork/minimax-m4`（x0.64, 500k） | **前端审美极佳**，擅长定 UI 视觉方向、布局/配色/动效规范及 Web 联调；具体大规模编码执行可交 DeepSeek/Kimi 落地 | 极端底层算法难题或大型纯后端工程执行 |
| **中文文档 / 方案 / 独立小模块** | `doubao/5`（豆包 2.1 Pro 工作任务, high） | `doubao/3`（2.1 Turbo 专家） | 中文表达自然、结构化文档与独立中小模块快，走豆包独立套餐池 | 超大仓库上下文（256KB body 上限）或高频并发（8s 串行节流） |
| **免费快活 / 单测 / 注释 / 格式化** | `workbuddy/hy4flash-free`（x0 免费, 960k, high） | `qwenwork/flash`（x0 免费, 1M, low~xhigh） | 0 积分消耗，适合补单测、类型标注、简单重构、配置文件与高频试错 | 复杂架构设计或跨模块疑难 Bug |

### 典型跨通道并发组合（`deepseek_parallel`）
- **全栈新功能（审美与执行分离）**：`workbuddy/minimax-m4`（定前端 UI 审美方向/视觉规范与样式原型） → `workbuddy/deepseek-v4.1-flash`（后端 API + 按视觉规范工程化落地） + `workbuddy/kimi-k3.1-pro`（复杂多文件前端集成） + `qwenwork/flash`（单元测试） + `doubao/5`（README/文档）。
- **高风险重构 + 双重把关**：`qwenwork/qwen4-max` 或 `workbuddy/deepseek-v4.1-flash` 执行改造 → `qwenwork/glm-5.4`（`max`）独立审计边界漏洞。
- **并发防撞车**：尽量**跨不同通道**分配子代理（避免同通道争抢账号池或限流），且**必须**为每个子任务指定互不重叠的 `allowPaths`，回收后先检查 `conflicts`。

## 3. 执行闭环（严格遵守）

1. **派单**：`task` 只写核心目标、允许修改路径、自检命令与验收标准，简洁无废话。
2. **审计（必须亲自做）**：查看 `git diff` 确认无越界修改，并亲自运行测试/构建命令，不能只信执行者汇报。
3. **返工（最多 3 轮）**：带上次 `sessionId` 调用 `deepseek_code`，只给具体报错与期望行为；3 轮仍败则回退基线重拆或亲自改。
4. **何时不派单**：1–2 行琐碎修改、只读问答、或用户明确说“自己改”。
5. **异步防超时**：预计耗时 >2 分钟的大型重构或并发任务，派单传 `async: true` 立即取回 `jobId`，再用 `multimodel_jobs { action: "wait", jobId }` 分段等待（默认 120s），彻底绕开宿主单次 MCP 调用 3 分钟超时。
6. **402/429 自动容错**：首轮 `toolCalls === 0` 遇 402 积分不足或 429 限流时，服务端按 `fallback`（或默认 `autoFallback: true` 自动匹配其他非官方通道）无缝切路重试，主模型无需重发任务单。
7. **Session 续接边界**：**仅小修返工才续接 `sessionId`**；大文件分阶段生成（前阶段已产出数百/上千行代码）**不要盲目续接长 `sessionId`**，应新开轻量会话并只传关键接口/类名/选择器锚点，速度更快且更省积分。
