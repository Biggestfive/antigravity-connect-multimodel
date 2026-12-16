# Antigravity Connect MultiModel

**中文** | [English](./README.en.md)

> **决策-执行多模型编排插件（Antigravity Plugin + MCP Server + MCP Apps UI）**
>
> Antigravity 主对话模型负责架构规划、任务拆解、代码审计与验收；本地 MCP Server 负责调度 DeepSeek Harness（`dsh headless`）与多平台连接器（WorkBuddy / 千问办公 QwenWork / Trae / 豆包 / DeepSeek 官方等），既支持**单兵编码**，也支持**跨通道多模型并发子代理**。
>
> v1.7.0 起，插件在**未安装 DSH 桌面端或源码仓库**的机器上也可独立运行：随包集成 `@deepseek-ai/dsh`，此时凭据落在 `${PLUGIN_DATA}/dsh-home`；本机已安装 DSH 桌面端时，则自动复用桌面配置与账号池。

## 核心特性

- **多通道统一调度（配置驱动）**：通过 `routes/channels.json` 统一注册通道、优先级与模型清单，默认优先消耗非官方/免费额度，避免误耗官方 API 余额。
- **跨通道多模型并发子代理（`deepseek_parallel`）**：一次调用并发拉起最多 8 个不同通道/不同模型的子代理分治不同模块（后端、前端、测试、文档），支持独占可写路径约束（`allowPaths`）与**跨子代理文件冲突自动检测**。
- **后台多阶段流水线（`multimodel_pipeline`）**：把 1–12 个阶段（`single` / `parallel` / `verify`）串成一条链，用 `{{prev.final}}` / `{{prev.changed}}` / `{{stages.<id>.*}}` 把上一阶段结果传给下一阶段，实现"编码 → 审核 → 修复 → 宿主侧复验"自动衔接；`async: true` 后台跑完一次性汇报，配合 `multimodel_jobs` 跟踪。
- **Worker 看门狗与熔断**：`stallTimeoutMs` 检测静默空转并快速归入通道冷却 + `autoFallback` 切路；`softDeadlineMs` / `graceExtensionMs` 提供软截止与活跃宽限；`maxToolCalls` 限制单任务工具调用预算；超时先发 SIGINT 让 worker 输出改动恢复报告，再回收进程树。
- **宿主侧自检闭环（Host Verifier）**：`verifyCmd` / `verifyTimeoutMs` / `autoFixRounds`（0–3）在**宿主进程**运行测试命令，规避 worker 沙箱 `spawn EPERM`，失败时自动回灌返工修复并写入验证明细。
- **无 DSH 独立运行，跨平台**：Worker 桥与路由同步改为跨平台 Node.js 运行器 `scripts/dsh-worker.mjs` / `scripts/sync-routes.mjs`（保留同名 `.ps1` 兼容），Windows / macOS / Linux 行为一致；未检测到 DSH 桌面端时，会在 `${PLUGIN_DATA}/dsh-home` 按需初始化独立凭据目录，PAT / API Key 及其 `.env` 均写入此处，不再因缺少 `~/.dsh` 而失败。检测到桌面端时无缝复用其配置、登录态与账号池。
- **异步派单，突破 3 分钟超时**：`deepseek_code` 与 `deepseek_parallel` 支持 `async: true`，立即返回 `jobId`；随后用 `multimodel_jobs` 的 `wait`（默认 120s、最长 150s，可多次分段等待）/ `status` / `result` / `cancel` 跟踪或中止，彻底绕开宿主单次 MCP 调用 180s 的超时限制，长任务可稳定跑满 worker 默认的 10 分钟预算。
- **402 / 429 自动容错切路**：worker 首轮 `toolCalls === 0` 时遇积分不足（402）、限流（429）或 502/503，按 `fallback` 顺序或 `autoFallback: true`（默认开启）自动切换等价模型的其它通道重试；一旦已产生工具调用或文件改动即停止切路。自动切路只在非官方、`autoEligible` 的通道之间进行，绝不会把官方付费通道当作隐式兜底。
- **第三方 API 接入与自动扫描**：支持 OpenAI Chat（`openai-completions`）、OpenAI Responses（`openai-responses`）、Anthropic Messages（`anthropic-messages`）与 Google Gemini（`google-generative-ai`）四种协议；填入 Base URL 与 Key 后自动扫描 `/models` 候选模型，可逐模型启用/停用并调节上下文窗口与思考强度。服务端强校验：**只有用户已启用的模型才能被派单**。
- **多通道账号与额度能力**：支持 WorkBuddy 浏览器 OAuth 登录、千问办公 QwenWork Device Flow / PAT 多账号池、Trae 本机客户端同步与去重、豆包桌面会话，并提供每日自动签到与额度不足自动切号。
- **三角色编排预设（规划 / 执行 / 审核复核）**：通过对话工具 `multimodel_orchestration` 或侧边栏预设卡片，为规划（planner）、编码执行（executor）、审核复核（reviewer）三个阶段绑定默认模型，内置「自主架构（auto）」「旗舰均衡」「极速省积分」「全栈前端」「零积分免费」五套预设，也可完全交给主模型动态编排。预设仅作为默认绑定，`deepseek_code` / `deepseek_parallel` 不会隐式套用，需由主模型显式传入 `route` / `model`。
- **模块化 5-Tab 可视化面板（`multimodel_panel`）**：面板已拆分为 `resources/panel/` 模块目录（`shell.html` + `styles.css` + `js/01..08-*.js`），由 `src/ui/panel-loader.mjs` 按显式注册顺序装配为一个自包含 HTML 文档；包含以下视图：
  - **派单**：通道与模型胶囊、三角色预设、上下文窗口与思考强度覆盖，支持在对话中派单或在面板内直接执行。
  - **实时任务**：运行中任务的进度、耗时与状态追踪，一键中止（回收整个进程树）。
  - **额度与消耗**：WorkBuddy、千问办公（cn/intl）、Trae、豆包与官方余额的实时汇总及消耗增量统计。
  - **模型与账号**：全通道模型目录逐模型开关与参数调节、第三方 API 接入，以及千问办公 PAT / DeepSeek API Key 免桌面端登录。
  - **连接器**：本地版本与 npm 最新版比对、一键升级并自动重新同步路由。
- **工程护栏**：动态协商未来 MCP 协议版本、未展开 `${PLUGIN_*}` 自动回退、Windows 进程树超时回收（`taskkill /T /F`）、精准 Git 改动检测、日志与备份自动轮转。

## 架构概览

```text
Antigravity (主模型：规划 / 审计 / 验收)  <--->  MCP Apps 侧边栏面板 (resources/panel/ 模块化装配)
                     │
                     │ JSON-RPC (stdio / postMessage)
                     ▼
             MCP Server (server.mjs，仅保留调度与编排；核心子系统已抽离至 src/)
   ├─ 派单与编排   deepseek_code · deepseek_parallel · multimodel_orchestration
   ├─ 任务与额度   multimodel_jobs · deepseek_quota · deepseek_accounts
   └─ 路由与面板   deepseek_models · deepseek_sync_routes · deepseek_manage_models
                   · deepseek_connectors · multimodel_panel
                     │
                     │  路由 overlay：routes/<route>.yml
                     │  （scripts/sync-routes.mjs 生成/修正，兼容同名 .ps1）
                     ▼
   跨平台 Worker 桥 (scripts/dsh-worker.mjs，兼容 scripts/dsh-worker.ps1)
                     │  --profile headless --patch <route>.yml --json
                     ▼
      DSH CLI（随包内置 @deepseek-ai/dsh，或外部 DSH_ROOT）
                     │
        ┌────────────┴─────────────┐
        ▼                          ▼
  官方 / 连接器通道           第三方 API 通道
  WorkBuddy · QwenWork        OpenAI Chat / Responses
  Trae · Doubao · DeepSeek    Anthropic Messages · Gemini
```

路由同步由 `scripts/sync-routes.mjs` 负责：有桌面端时从 `cordis.patch.yml` 拷贝连接器配置并重写为绝对 `file:///` 路径；无桌面端时直接在插件自带 `node_modules` 中定位连接器包，生成或修正 `routes/<route>.yml`，并保留 `- insert:` 结构与文件头尾。

`server.mjs` 保留调度与编排，核心子系统已抽离为独立模块：看门狗与宿主验证器（`src/worker/watchdog.mjs`、`src/worker/verifier.mjs`）、流水线与任务持久化（`src/jobs/pipeline-runner.mjs`、`src/jobs/job-store.mjs`）、配额与模型管理（`src/quota/`、`src/routes/model-manager.mjs`）、账号与连接器认证（`src/accounts/connector-auth.mjs`）、第三方 API 扫描（`src/custom-api/scanner.mjs`）、并发作用域守卫（`src/parallel/scope-guard.mjs`）与 MCP Schema（`src/mcp/tools-schema.mjs`）。面板由 `resources/panel/` 模块化目录承载，`src/ui/panel-loader.mjs` 按显式注册边界装配为完整 HTML。

## 快速安装

### 前置条件

- Node.js >= 20（推荐 24+）
- 已安装 [Antigravity](https://antigravity.google)
- 无需预装 DeepSeek Harness：`npm install` 会一并安装 `@deepseek-ai/dsh` 与各连接器（位于 `optionalDependencies`）

### 无 DSH 全新环境（独立模式）

```powershell
git clone https://github.com/Biggestfive/antigravity-connect-multimodel.git
cd antigravity-connect-multimodel
.\scripts\install.ps1
```

`install.ps1` 不再强制要求 `-DshRoot` / `-DesktopHome`：未传入时按默认路径探测，缺少 `~/.dsh` 即进入独立模式，完成插件复制、生成 `mcp_config.json`、安装依赖，并以 standalone 模式同步生成 `routes/<route>.yml`。独立凭据目录 `${PLUGIN_DATA}/dsh-home` 会在首次写入凭据或派单时按需创建。

安装完成后重启 Antigravity（或在 MCP Servers 设置中刷新），即可在侧边栏 `+` 菜单和左侧插件栏打开 **MultiModel** 面板。此时可通过以下任一方式开箱即用，无需桌面端：

- **千问办公 PAT**：在「模型与账号」填入个人访问令牌（`deepseek_accounts` 的 `qwenwork_pat`），凭据写入独立凭据目录（无桌面端时为 `${PLUGIN_DATA}/dsh-home`）。
- **DeepSeek API Key**：在「模型与账号」填入 Key（`deepseek_accounts` 的 `add_apikey`），写入 `<DSH_HOME>/.env`，并出现在 `apikey` 通道。
- **第三方 OpenAI / Anthropic / Gemini API**：新增自定义通道，填 Base URL 与 Key，扫描 `/models` 后勾选启用即可派单。

### 已有 DSH 桌面端（协同模式）

```powershell
.\scripts\install.ps1 -DshRoot "<deepseek-harness 源码路径>" -DesktopHome "<DSH home 目录>"
```

若桌面端使用默认的 `~/.dsh`，直接运行 `.\scripts\install.ps1` 即可自动探测。桌面端已有的登录态、账号池与连接器会被复用；随后可用 `deepseek_sync_routes({ discover: true })` 或面板「同步桌面配置」发现并登记新安装的 `dsh-connect-*` 连接器。

### 其它平台

安装脚本为 PowerShell 实现（Windows 一键）；macOS / Linux 上执行 `npm install` 后，将 `server.mjs` 以 stdio MCP Server 注册到 Antigravity 即可（`command` / `args` / `env` 可参考 `mcp_config.json`）。Worker 与路由同步均为纯 Node.js 实现，不依赖 PowerShell。

## 扩展新通道（零改代码）

- **DSH 桌面新连接器插件**：安装并登录后，在侧边栏点击「同步桌面配置」（调用 `deepseek_sync_routes({ discover: true })`）即可自动发现、登记到 `routes/channels.json` 并生成路由文件。
- **第三方 API 通道**：在面板「模型与账号」中填写 Base URL、Key 与协议，自动扫描并勾选模型后，后端会写入 `channels.json`、生成 `routes/<route>.yml` 并保存 Key；删除通道会同步移除 `channels.json` 条目与对应路由文件。
- **手工注册**：在 `routes/channels.json` 新增一条配置并放置对应的 `routes/<route>.yml` 即可生效。

## 测试

```powershell
npm test                  # 基础冒烟：MCP 握手、工具注册、资源读取、dry-run 派单
npm run test:v17          # v1.7.0 回归：异步派单与 job 分段等待/中止、402/429/503 容错、- insert: 路由同步、参数宽容度、.ps1 UTF-8 BOM
npm run test:standalone   # 无 DSH 独立运行：standalone 同步、dsh-home 凭据、add_apikey、worker dry-run
npm run test:custom-api   # 四种第三方协议扫描、逐模型启用校验、通道删除清理
npm run test:parallel     # 并行子代理路径守卫：跨子代理写路径冲突检测、越界写拦截与临时 worktree 清理
npm run test:quota        # 额度服务：数值提取、消耗增量计算与额度采样器
npm run test:accounts     # 账号登录：WorkBuddy OAuth、Trae 本机同步去重、QwenWork Device Flow 多账号池与每日签到
npm run test:watchdog     # Worker 看门狗：静默空转熔断、软截止/活跃宽限、SIGINT 收尾、工具调用预算
npm run test:verifier     # 宿主侧自检闭环：verifyCmd/autoFixRounds、失败回灌返工、沙箱 EPERM 如实上报
npm run test:pipeline     # 多阶段流水线：1–12 阶段串联、模板占位符传递、async 后台汇报
npm run test:panel        # 面板装配：resources/panel/ 模块化加载与 INLINE 占位符替换
npm run test:v19          # v1.9 MCP 端到端接线：pipeline / watchdog / verifier / panel-loader 全链路
```

测试默认使用本地 mock 与临时目录，不消耗真实模型额度；连接器检查会访问 npm registry 获取最新版本号。

## 致谢与上游项目来源

本项目由 **Biggestfive (1405337460@qq.com)** 开发与维护。其编排与运行时能力构建在以下真实存在的上游开源项目与连接器仓库之上，谨此向各上游项目的作者与贡献者致谢：

| 上游项目 | 仓库地址 | 作者 | 在本项目中的作用 |
| --- | --- | --- | --- |
| DeepSeek Harness（`@deepseek-ai/dsh`、`@deepseek-ai/dsh-llm-pi-ai`） | <https://github.com/deepseek-ai/deepseek-harness> | deepseek-ai | 提供核心无头 Agent 运行时与多协议模型适配器底座 |
| dsh-connect-workbuddy | <https://github.com/dingminhua/dsh-connect-workbuddy> | dingminhua | 提供 WorkBuddy 多账号池接入与积分额度查询 |
| dsh-connect-trae | <https://github.com/dingminhua/dsh-connect-trae> | dingminhua | 提供 Trae 渠道接入能力 |
| dsh-qwenwork-connect | <https://github.com/AlaIchhe/dsh-qwenwork-connect> | AaIchhe | 提供千问办公（QwenWork）连接器、PAT 登录与多站额度接口 |
| dsh-connect-doubao | <https://github.com/Wahwayhale/dsh-connect-doubao> | Wahwayhale | 提供豆包（Doubao）会话接入与额度探针 |

上表中的连接器仓库即本插件 `optionalDependencies` 所引用的包，其上游地址经核实后如实列出，未作修改或编造。

## 参与贡献

欢迎提交 Issue 或 Pull Request！详情请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## License

[MIT](./LICENSE)
