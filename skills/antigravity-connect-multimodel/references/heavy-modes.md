# 重型武器手册（L2 · 按需读取）

> 仅当命中「疑难赛马 / 高风险异构审校 / 多模块 DAG 串联」时加载本文件；日常任务直接按 `SKILL.md` 用 `deepseek_code` / `multimodel_parallel`，不要预先读这份手册。
> 通用红线不变：优先非官方通道（`workbuddy` / `qwenwork` / `trae` / `doubao`），非用户明确要求禁止动用 `apikey` / `account` 官方付费额度。

## 模式 1：赛马模式（`race` Best-of-N）

- **何时触发**：同一份工作有多种可行解法且**有客观验收标准**（修 flaky Bug、性能优化、让测试转绿、核心重构），可用 2–4 个不同通道/模型同时试。
- **硬护栏（服务端强制）**：
  - **必须提供 `verifyCmd`**（顶层或 `tasks[i]` 均可）作为客观裁判，否则直接拒绝；
  - **强制 `worktree` 隔离**，**首胜即停**：先通过 `verifyCmd` 的分支胜出并回写工作区，其余分支立即取消、改动全部丢弃；
  - 默认**仅限免费/低倍率非官方通道**：`apikey` / `account` 与 `creditMultiplier > 1` 的模型会被拒，必须显式传 `allowPaidInRace: true` 才放开（等于同意为 N 路并发付费）；
  - **不适用**：需要所有子任务都产出的分工型并发（用默认 `partition`），或只能靠主观审美的任务。
- **最小调用模板**：
  ```json
  {
    "tool": "multimodel_parallel",
    "arguments": {
      "defaultWorkDir": "E:/repo",
      "mode": "race",
      "maxConcurrency": 2,
      "verifyCmd": "npm test",
      "tasks": [
        { "id": "a", "role": "候选 A", "route": "workbuddy", "model": "hy4flash-free", "task": "修复 flaky 测试，改动限于 src/" },
        { "id": "b", "role": "候选 B", "route": "trae", "model": "deepseek-v4.1-flash", "task": "修复 flaky 测试，改动限于 src/" }
      ]
    }
  }
  ```

## 模式 2：审校闭环模式（`reviewBy` Evaluator-Optimizer）

- **何时触发**：高风险改动需要「执行者 + 异构强模型评审者」双把关并**自动返工**（安全/并发/边界修复、大型重构）。评审者务必换通道或换模型，同模型自评等于没评。
- **硬护栏 / 协议**：
  - `kind: "single"` 阶段写完并**通过自身 `verifyCmd`** 后，才派评审者读取改动 diff 与任务目标；
  - 评审者必须输出严格 JSON `{"verdict":"PASS"|"REJECT","issues":["..."]}`；
  - `PASS` → 阶段通过；`REJECT` 且执行者有 `sessionId` 且未达轮次 → **自动带同一 `sessionId`** 把 `issues` 喂回原执行者返工并重跑 `verifyCmd`；
  - `maxRounds` 默认 1、上限 3；轮次耗尽仍 `REJECT` 则阶段失败，`error` 带问题清单，结果字段 `review: { verdict, rounds, issues }`；
  - 评审输出无法解析为 JSON 时降级放行并在 `warnings` 留痕。
- **最小调用模板**：
  ```json
  {
    "tool": "multimodel_pipeline",
    "arguments": {
      "name": "high-risk-fix",
      "defaultWorkDir": "E:/repo",
      "async": true,
      "stages": [
        {
          "id": "impl",
          "kind": "single",
          "task": "修复并发边界问题并补齐单测",
          "route": "qwenwork",
          "model": "deepseek-flash",
          "thinkingEffort": "max",
          "verifyCmd": "npm test",
          "autoFixRounds": 2,
          "reviewBy": { "route": "qwenwork", "model": "glm-5.4", "thinkingEffort": "max", "maxRounds": 3 }
        }
      ]
    }
  }
  ```

## 模式 3：多模块流水线模式（`DAG + contractFile`）

- **何时触发**：跨前后端 / 多模块大型需求，需要拆解 → 多分支并发实现 → 汇合验收。
- **硬护栏 / 协议**：
  - 不写 `dependsOn` 时按数组顺序线性执行；任一阶段声明 `dependsOn` 即进入 DAG：依赖全部结束的阶段**同波次并发**，等齐再推进；省略 `dependsOn` = 依赖上一个阶段，显式 `[]` = 从第一波立即开始；
  - `dependsOn` 引用不存在的 id 或成环，服务端直接抛清晰错误；
  - `when`（默认 `on_success`）：`on_success` 前驱全成功才跑；`on_failure` 仅前驱有失败时跑（回滚/清理/失败报告）；`always` 无条件跑；前驱被跳过时非 `always` 一并跳过；
  - DAG 模式下不再全局短路，某分支失败只让 `when: on_success` 后继跳过，独立分支继续跑；
  - `contractFile`（顶层默认，阶段级可覆盖）是相对 `workDir` 或绝对路径的**只读共享契约**：派单 prompt 顶部自动注入 `[共享契约 / Shared Contract (Read-Only)]`，要求先读并只读遵循、禁止修改；`kind: "parallel"` 阶段每个子任务都会注入，`allowPaths` 未包含契约文件的子任务会收到越界警告；该阶段必须用 `task`（或任务文件内自行写明先读契约）。
- **最小调用模板**：
  ```json
  {
    "tool": "multimodel_pipeline",
    "arguments": {
      "name": "fullstack-feature",
      "defaultWorkDir": "E:/repo",
      "async": true,
      "contractFile": "docs/api-contract.md",
      "stages": [
        { "id": "plan", "kind": "single", "task": "只读遵循 docs/api-contract.md，拆解任务并确认前后端分工", "route": "qwenwork", "model": "glm-5.4", "thinkingEffort": "high" },
        { "id": "api", "kind": "single", "task": "按只读契约实现后端", "dependsOn": ["plan"], "route": "qwenwork", "model": "deepseek-flash", "allowPaths": ["server/", "docs/api-contract.md"] },
        { "id": "ui", "kind": "single", "task": "按只读契约实现前端", "dependsOn": ["plan"], "route": "workbuddy", "model": "minimax-m4", "allowPaths": ["web/", "docs/api-contract.md"] },
        { "id": "e2e", "kind": "verify", "task": "端到端验收", "verifyCmd": "npm test", "dependsOn": ["api", "ui"] },
        { "id": "rollback", "kind": "verify", "task": "失败清理与报告", "verifyCmd": "node scripts/report-failure.mjs", "dependsOn": ["e2e"], "when": "on_failure" }
      ]
    }
  }
  ```
