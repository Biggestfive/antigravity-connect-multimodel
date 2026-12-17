# 更新日志 / Changelog

本文件记录 **Antigravity Connect MultiModel** 的重要变更。
版本遵循 [语义化版本](https://semver.org/lang/zh-CN/)，章节格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [1.10.0] - 2026-12-17

本版本聚焦**高并发架构加固、凭据安全边界与可维护性治理**：引入进程级并发闸门与统一重试总预算、跨进程同步文件锁与 YAML AST 路由编辑、Windows DPAPI 凭据加密、冷却/配额磁盘持久化、两跳同进程执行器、面板零依赖预构建，以及 Best-of-N 赛马与多角色自定义编排预设。

### 新增 Added

- **重型并发与流水线模式增强**
  - `multimodel_parallel` 新增 `mode: "race"`（Best-of-N 赛马，强制 `worktree` 隔离，首过 `verifyCmd` 即胜出并取消其余分支，默认屏蔽官方付费高倍率通道）。
  - `multimodel_pipeline` 支持 `dependsOn` / `when` DAG 条件编排、`reviewBy` 异构审校自动返工闭环、以及只读 `contractFile` 共享契约。
  - `multimodel_orchestration` 新增自定义预设保存/编辑/删除与 2026.10–12 国产新模型矩阵对齐（含 `deep-repo`、`fullstack-ui` 等）。
- **全局并发闸门与统一重试总预算（`src/worker/concurrency-gate.mjs`）**
  - 进程级 FIFO 并发闸门 `getGlobalConcurrencyGate()`（`NEON_DSH_MAX_CONCURRENCY`，默认 6，范围 1..32）防止多并发 `tools/call` 叠加打爆宿主机。
  - 统一 `createAttemptBudget({ maxTotalAttempts: 4 })`，让 `timeout-resume` 与 `auto-fix` 共享总预算上限。
- **统一原子状态落盘与跨进程文件锁（`src/state/json-store.mjs`、`src/routes/route-store.mjs`）**
  - 提供 `writeJsonAtomic` / `writeTextAtomic`（Windows `EPERM/EBUSY` 重试）、`readJsonSafe`（损坏 JSON 自动隔离备份 `.corrupt` 并告警）、`withFileLock` / `withFileLockSync`（`O_EXCL` + stale 锁回收）。
  - `health-cooldown.mjs` 与 `quota-service.mjs` 接入磁盘持久化（`<DATA_DIR>/route-health.json`、`quota-cache.json`）及配额探测 single-flight 并发去重。
- **Windows DPAPI 凭据保护（`src/accounts/secret-store.mjs`）**
  - 接入插件自有账号池与 custom-api 密钥读取，提供 `CurrentUser` 作用域加密落盘（向下兼容历史明文）及 `icacls` / `0o600` 文件 ACL 收紧。
- **两跳同进程执行器（`src/worker/inprocess-runner.mjs`）**
  - 重构 `scripts/dsh-worker.mjs` 导出 `runDshWorker()`，默认跳过中间 `node` 子进程（支持 `NEON_DSH_SPAWN_WORKER=1` 回退），并支持按 `allowPaths` 过滤 `git status`。
- **面板大文件拆分与预构建（`scripts/build-panel.mjs`）**
  - 拆分超大面板模块 `02d-dispatch-render.js` 与 `07c-connectors-list.js`；新增 `npm run build:panel` 生成 `resources/panel/dist/panel.built.html` 与 SHA-256 清单，配合 `panel-loader.mjs` `(mtimeMs, size)` 内存缓存实现 O(1) 加载。
- **领域模块抽离**：从 `server.mjs` 迁出 `src/orchestration/preset-manager.mjs`、`src/worker/failover-classifier.mjs`，并将剩余 MCP 工具全部迁入 `src/mcp/tool-router.mjs`（移除 `callHostTool` 后门）。
- **新增测试与命令**：`test:race`、`test:state`、`test:secret`、`test:route-store`、`test:inprocess`、`build:panel`；`scripts/smoke-test.mjs` 补齐自包含临时路由与占位夹具。

### 变更 Changed

- `src/worker/verifier.mjs`：拒绝逃逸 `workDir` 的 `cwd` 路径穿越、默认剥离敏感凭据环境变量（`sanitizeVerifyEnv`）、支持 `{ argv: [...] }` 参数化 `shell: false` 执行。
- `src/routes/model-manager.mjs` 与 `scripts/sync-routes.mjs`：全部路由写盘纳入 `withRoutesLockSync` / `withRoutesLock` 串行保护，并增强 `yaml.parseDocument` AST 兜底解析。
- 解除 `scripts/test-v19.mjs`、`scripts/test-arch.mjs`、`scripts/test-accounts-auth.mjs` 对 `server.mjs` 源码行号与文本切片的反向锁死；全仓核心代码裸空 `catch {}` 清零。

## [1.9.0] - 2026-12-16

本版本的主线是**让长任务真正跑得稳、跑得完、跑得可验收**：为 Worker 装上静默空转检测与收尾熔断，把测试/自检闭环搬到宿主进程以绕开 worker 沙箱，新增可串联 1–12 阶段的后台多阶段流水线，并完成面板与服务端核心子系统的模块化拆分；同时增强安装器对 peer 依赖冲突与自定义 DSH 路径的兜底，CI 接入全量离线测试套件。

### 新增 Added

- **Worker 看门狗与熔断（`src/worker/watchdog.mjs`）**
  - **静默空转快速熔断**：新增 `stallTimeoutMs`，worker 在窗口内没有任何 stdout / stderr / status-file 进度即判定为静默空转；自动归类为 `stall_timeout` 并归入通道冷却（`markFailure`），触发同 1.7.0 的 `autoFallback` 切路机制，不再把任务挂死到超时。
  - **软截止与活跃宽限**：新增 `softDeadlineMs` / `graceExtensionMs`，到达软截止时若 worker 仍处于活跃状态则按宽限窗口延长，兼顾"长时间但确实在干活"的任务与"卡死空转"的任务。
  - **单任务工具调用预算上限**：新增 `maxToolCalls`，在任务级限制 worker 的工具调用次数，超出预算即熔断并记录 `budgetExceeded`，防止失控循环消耗额度。
  - **SIGINT 优雅收尾与改动恢复**：触发 kill 时先 `child.kill('SIGINT')` 给 worker 3 秒（`WATCHDOG_KILL_GRACE_MS`）窗口输出改动恢复报告，宽限Timeout 后再 `killProcessTree` 回收进程树；报告记录 `killReason` / `killClass` / `stallDetected` / `budgetExceeded` 供审计。
- **宿主侧自检闭环 / Host Verifier（`src/worker/verifier.mjs`）**
  - 新增 `verifyCmd` / `verifyTimeoutMs` / `autoFixRounds`（0–3）参数，在**宿主进程**而非 worker 沙箱内运行 `npm test` / 自定义验证命令，规避 worker 沙箱的 `spawn EPERM` 限制。
  - 支持自动返工修复：验证失败时把失败输出回灌给执行阶段，`autoFixRounds` 控制最多 3 轮自动修复-复验循环；验证明细（命令、退出码、`stderrTail`、`passed` / `failed`）写入最终报告。
- **后台多阶段流水线工具 `multimodel_pipeline`（`src/jobs/pipeline-runner.mjs`）**
  - 支持 **1–12 个阶段**串联，阶段 `kind` 为 `single` / `parallel` / `verify`，分别委托宿主侧单兵、并发子代理与验证器实现；`stopOnFailure` 控制失败后是否继续执行。
  - **模板占位符传递**：后续阶段可通过 `{{prev.final}}` / `{{prev.changed}}` / `{{stages.<id>.*}}` 引用前序阶段结果，让"编码 → 审查 → 修复 → 复验"链自动衔接。
  - 支持 `async: true` 后台运行，立即返回 `jobId` 并注册为 `kind: 'pipeline'` 的实时任务，用 `multimodel_jobs` 的 `wait` / `status` / `result` / `cancel` 跟踪；同步调用则返回完整流水线汇总报告。非法 spec（如空 `stages`、缺少 `verifyCmd`）被明确拒绝而非静默通过。
- **架构模块化拆分**
  - **面板模块化目录 `resources/panel/`**：由 `shell.html` + `styles.css` + `js/01..08-*.js` 组成，新增 `src/ui/panel-loader.mjs` 按显式顺序装配为完整的自包含 HTML 文档，模块注册边界清晰，便于单独增改面板功能。
  - **`server.mjs` 核心子系统抽离**：新增配额服务 `src/quota/quota-service.mjs` 与 providers（`providers.mjs`）、模型管理 `src/routes/model-manager.mjs`、账号/连接器认证 `src/accounts/connector-auth.mjs`、第三方 API 扫描 `src/custom-api/scanner.mjs`、并发作用域守卫 `src/parallel/scope-guard.mjs`、job store `src/jobs/job-store.mjs` 与 MCP schema `src/mcp/tools-schema.mjs`；连接器更新与自定义 API 相关逻辑均下沉到独立模块，`server.mjs` 只保留调度与编排。

### 变更 Changed

- **安装器与 CI 增强**
  - `scripts/install.mjs` 在 `[3/4]` 步 `npm install --no-audit --no-fund` 失败（如上游连接器的 `ERESOLVE` peer 冲突）时，自动以 `--force` 重试一次以保留 peer 依赖的完整安装（**不使用** `--legacy-peer-deps`，避免跳过 `@deepseek-ai/dsh-app-boot` 必需的 peer 依赖），报告记录 `usedForceFallback: true` 并输出提示日志。
  - 未显式传 `--dsh-root` / `--desktop-home` 时，若目标目录已有 `mcp_config.json` 且 `env.NEON_DSH_ROOT` / `env.NEON_DSH_DESKTOP_HOME` 指向真实存在的目录，则优先沿用已有配置，避免覆盖开发者的自定义 DSH 路径；`--dry-run` 与 `--json` 输出保持兼容。
  - GitHub Actions CI（`.github/workflows/ci.yml`）在原有离线套件基础上接入全量测试：`test:watchdog`、`test:verifier`、`test:pipeline`、`test:panel`、`test:v19`，双平台矩阵全部覆盖。
- 新增离线测试脚本与 npm 命令：`test:watchdog`（看门狗与熔断）、`test:verifier`（宿主验证与自动返工）、`test:pipeline`（流水线阶段与占位符）、`test:panel`（面板装配与模块加载）、`test:v19`（MCP 端到端接线），全部走本地 fixture / 假连接器 / stub，不消耗真实模型额度。

### 修复 Fixed

- Worker 静默空转不再无限挂起：`stallTimeoutMs` 触发后自动归入通道冷却并切路，`maxToolCalls` 超出预算即熔断并上报。
- 宿主自检不再受 worker 沙箱 `spawn EPERM` 影响，验证命令在宿主进程执行并如实记录失败，不再"假装通过"。
- 安装器在存在自定义 `NEON_DSH_ROOT` / `NEON_DSH_DESKTOP_HOME` 的机器上重复安装不再覆盖开发者配置；`ERESOLVE` peer 冲突可通过 `--force` 自动兜底且保留 peer 依赖。

## [1.8.0] - 2026-12-16

本版本的主线是三件事：**账号侧的多账号池化与自动化**（登录、池化、切号、签到全链路免桌面端）、**并发子代理的物理隔离与额度/路由健康度模块化**，以及**面板与信息架构的收敛**（5 Tab → 3 视图）；同时补上了跨平台 GitHub Actions CI 与三套离线回归测试。

### 新增 Added

- **全通道多账号池化与自动轮换（402 / 401 自动切号）**
  - **WorkBuddy**：浏览器登录成功后，凭据写入与桌面连接器**共享的凭据库** `<DSH_HOME>/workbuddy-vault/<region>/<accountId>.json`（`region` 为 `cn` / `global`；目录 `0700`、临时文件 + rename 原子写入；`accountId` 为身份稳定哈希截取的 24 位十六进制，与上游 `writeVaultEntry` 的算法对齐，否则连接器会跳过该文件）。因此连接器扫描 vault 即得账号池、`dsh` 派单从池中选号，额度视图聚合池内**所有账号**的实时积分而非只看当前登录账号。池文件的 `rotation.{accountId,atMs}` 记录生效账号，派单遇 402 / 401 时由 `rotatePoolAccount` 跳过当前账号、已过期与无积分账号切到下一个可用账号；池中无可用账号时明确拒绝轮换而不是伪造切换。
  - **千问办公 QwenWork**：新增多账号池文件 `<DSH_HOME>/.qwenwork-pool.json`（owner-only，结构 `{ version, updatedAt, rotation: { cn, intl }, accounts: [] }`），**cn / intl 两站各自独立轮换**；再次登录同一账号就地更新，登录新账号前自动**归档**即将被覆盖的同站凭据。新增原生 **PKCE Device Flow** 浏览器登录（`qwenworkDeviceStart` / `qwenworkDevicePoll`：48 字节随机 verifier、`challenge = base64url(sha256(verifier))`，start 返回登录 URL 并拉起浏览器，poll 校验 nonce / PKCE 后落盘凭据），与原有 PAT 登录并存；派单遇积分耗尽或凭据过期由 `rotateQwenworkPoolAccount` 自动激活健康账号并持久化 `rotation[siteId]`，面板可用 `qwenwork_switch` 手动指定生效账号。
  - **Trae**：`sync_desktop` 解密并导入本机 Trae 客户端的登录态；凭据身份收敛为 **`userId`（按 `edition` 限定）** 而非 access token，同一账号刷新 token 不再被记成两个账号（历史重复文件在原子重写前先备份）。
- **每日自动签到与面板一键补签（WorkBuddy / Trae / 豆包）**：按北京日期幂等记录当日进度，状态文件分别为 `<DSH_HOME>/.workbuddy-auto-checkin.cn.json` / `.trae-auto-checkin.cn.json` / `.doubao-auto-checkin.json`；服务端启动后延迟扫描 + 心跳扫描自动补签未完成的账号，可通过 `prefs.autoCheckinEnabled` 关闭。工具侧提供 `deepseek_accounts` 的 `checkin_status` / `checkin_run` 与 `neon_dsh_state` 的 `checkinStatus` / `checkinRun`（豆包沿用 `dsh-connect-doubao` 的签到模块，需本机 Cookie 会话）；面板「设置」视图提供各通道签到徽章、自动开关与**一键全部签到**，`force` 可重签当日已完成的账号，状态读取为纯本地无网络动作。
- **`deepseek_parallel` 工作区物理隔离与越界审计（`src/parallel/scope-guard.mjs`）**：新增 `isolate: "worktree"`，为每个子代理 `git worktree add --detach` 出独立工作树（临时目录 `<tmp>/acm-wt-<id>-<rand>/tree`，旁置 `base.json` 记录 `repoDir` / `worktreeDir` / `baseCommit`），子代理在树内改动，结束后仅把落在自身 `allowPaths` 内的文件回写主仓库，再 `worktree remove --force` + `worktree prune` 清理；清理有硬护栏（拒绝把仓库根或其祖先目录当工作树删除、拒绝 `worktreeDir === repoDir`）。默认 `isolate: "shared"` 沿用智能归属判定：每个改动文件归属到声明了它的子代理，只有在多个子代理 `allowPaths` 重叠或无人声明时才上报真实冲突，无人声明却被改动的文件进入越界（`violations`）审计。
- **模块化额度服务 `src/quota/quota-service.mjs`**：额度采样与消耗聚合抽离为无外部依赖的纯函数模块（采样超时默认 5s；豆包多窗口余额按 `total - used` / `usedPercent` 折算；池扩容——充值、新增账号、自动切号——不被误记为负消耗）。`deepseek_quota` 快照向后兼容：既有字段全部保留，通道冷却信息随快照附带。
- **智能冷却前置跳过 `src/routes/health-cooldown.mjs`**：按失败原因分级熔断并在派单选路时**前置跳过**仍处冷却的候选，不再把 10 秒以上墙钟浪费在已知不可用的通道上——`credit_402` **5 分钟**（额度只能靠刷新或换号恢复）、`rate_429` / `rate_limit_429` **90 秒**、其余瞬时错误（连接重置 / 5xx / 未知）**45 秒**。支持两种粒度：带模型的失败同时 park 通道与该模型（账号级 402/429 会毒化该账号的全部模型），仅知道单模型不稳时可用 `{ scope: "model" }` 只 park 该模型、放行兄弟模型；调用成功或额度刷新即解除冷却。`selectHealthyCandidate` 重排 fallback 候选并返回被跳过项及其 `retryAfterMs` 供日志审计，`multimodel_jobs` 暴露 `routeCooldowns`。
- **GitHub Actions 跨平台 CI `.github/workflows/ci.yml`**：`ubuntu-latest` + `windows-latest` 双矩阵（Node 22、`fail-fast: false`、单 job 30 分钟超时）。步骤为先 `node --check server.mjs` 与 `src/**/*.mjs` 全量语法校验，再离线运行 `test:parallel`、`test:quota`、`test:accounts`、`test:arch`、`test:custom-api`、`test:standalone`；依赖安装用 `npm ci --omit=optional --ignore-scripts`（无 lock 时退回 `npm install --no-save`），仅 Windows 追加 `test:v17`（依赖 `powershell.exe` 校验 `.ps1` AST 与 UTF-8 BOM 约定）。权限仅 `contents: read`，`concurrency` 自动取消被新提交取代的运行。所有套件均跑在临时 fixture / 假连接器包 / stub dsh CLI 上，不消耗真实模型额度。
- **新增离线回归测试脚本**：`npm run test:parallel`（`scripts/test-parallel-guard.mjs`：归属判定、冲突与越界审计、worktree 建树/回写/清理）、`npm run test:quota`（`scripts/test-quota-service.mjs`：额度采样与消耗增量）、`npm run test:accounts`（`scripts/test-accounts-auth.mjs`：WorkBuddy vault 与 OAuth、QwenWork Device Flow 与池化轮换、Trae `userId` 去重与客户端同步、三通道签到幂等，全部走 mock fetch 与临时 DSH home）。

### 变更 Changed

- **极简 3 视图工作台**：侧边栏由 5 个 Tab 收敛为 **工作台 / 用量 / 设置**——「工作台」合并原「派单」与「实时任务」（编排预设、运行中任务与近期记录），「用量」合并原「额度与消耗」并新增顶部总积分入口与通道余额分布可视化看板，「设置」合并原「模型与账号」与「连接器」并新增每日签到区。同时按宿主线性图标风格重做图标、收紧留白与对比度，移除 AI 生成痕迹式的视觉噪声，统一积分/额度合计口径与 Claude 主题配色。
- **MCP Schema 模块抽离 `src/mcp/tools-schema.mjs`**：全部 MCP 工具的 `name` / `description` / `inputSchema` 定义从 `server.mjs` 抽离为独立模块，由 `createTools({ UI_META, ORCHESTRATION_PRESETS, orchestrationRoleSchema, CUSTOM_API_PROTOCOLS, APP_ONLY_META })` 注入动态依赖以避免循环引用，`server.mjs` 只保留调度与实现逻辑。
- **架构模块化**：job store 抽离为 `src/jobs/job-store.mjs` 并支持进程重启后恢复在跑任务；第三方 API 扫描器抽离为 `src/custom-api/scanner.mjs`；新增纯 Node.js 实现的跨平台一键安装脚本 `scripts/install.mjs`（Windows / macOS / Linux 等价复刻 `install.ps1` 的复制、生成 `mcp_config.json`、`npm install`、路由同步四步，并额外支持 `--dry-run` 与 `--json`，`install.ps1` 保留）。

### 修复 Fixed

- **Trae 账号重复计数**：身份从 token 收敛到 `userId` / `accountId`，token 刷新与重复导入不再产生多份同账号记录，额度汇总随之准确。
- **Worker 输出解析**：`scripts/dsh-worker.mjs` 改为输出紧凑单行 JSON 并对 stdout 做防御式解析，避免宿主日志混入导致的 job 结果解析失败。
- **Doubao 派单**：路由 YAML 中的标量模型 id 加引号，修复 `doubao` 等含特殊字符模型名无法派单的问题。
- **免桌面端登录链路**：补齐 `neon_dsh_state` 的登录/凭据回退动作与连接器指引步骤；Windows 外部浏览器拉起按 `Start-Process` → `rundll32` → `ui/open-link` 逐级回退；面板占位弹窗同步、复制回退修复；`callAccountsTool` 正确透传 `dsAction`，`accountsOpenBrowser` 返回 `browserOpened`；千问办公登录页改用 `qwenwork.cn` / `qwenwork.ai`。

## [1.7.0] - 2026-12-16

- 异步派单突破宿主 180s 超时：`deepseek_code` / `deepseek_parallel` 支持 `async: true` 返回 `jobId`，`multimodel_jobs` 以 `wait`（默认 120s、最长 150s、可分段）/ `status` / `result` / `cancel` 跟踪与中止。
- 402 / 429 / 503 自动容错切路：首轮 `toolCalls === 0` 时按 `fallback` 或 `autoFallback` 切等价模型的其它通道，已产生工具调用或文件改动即停止切路，官方付费通道不作为隐式兜底。
- 无 DSH 桌面端独立运行：随包内置 `@deepseek-ai/dsh`，凭据落 `${PLUGIN_DATA}/dsh-home`；Worker 桥与路由同步改为跨平台 Node.js 运行器 `scripts/dsh-worker.mjs` / `scripts/sync-routes.mjs`（保留同名 `.ps1`）。
- 第三方 API 接入：OpenAI Chat / OpenAI Responses / Anthropic Messages / Google Gemini 四种协议，自动扫描 `/models`、逐模型启用并调节上下文与思考强度，服务端强校验「仅已启用模型可派单」。
- 三角色编排预设（planner / executor / reviewer）与对话配置工具 `multimodel_orchestration`；`- insert:` 路由同步修正、并发参数宽容度、`.ps1` UTF-8 BOM 守卫。

## [1.6.0] - 2026-12-15

- 面板 5-Tab 改版；全通道模型目录与账号管理（逐模型开关、上下文窗口与思考强度）、实时任务监控（含一键中止回收进程树）、额度消耗增量统计。

## [1.5.0] - 2026-12-15

- 首个开源版本：Antigravity 插件 + MCP Server + MCP Apps 面板，多通道单兵与跨通道并发子代理派单。
