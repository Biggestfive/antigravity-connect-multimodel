// MCP tool definitions, kept separate from server dispatch logic.
// Dynamic schema dependencies are injected by server.mjs to avoid circular imports.
export function createTools({
  UI_META,
  ORCHESTRATION_PRESETS,
  orchestrationRoleSchema,
  CUSTOM_API_PROTOCOLS,
  APP_ONLY_META,
}) {
  // Worker watchdog / host-verification knobs. Shared by deepseek_code, deepseek_parallel (as
  // top-level defaults and per-task overrides) and multimodel_pipeline stages, so the wording and
  // the bounds can never drift apart between the three tools.
  const watchdogPropertySchemas = {
    stallTimeoutMs: {
      type: 'integer',
      minimum: 0,
      description: '0 toolCalls 静默空转熔断毫秒数：这段时间内既没有工具调用也没有任何进展就判定 worker 卡死并立即中止，归为 stall_timeout 进入通道冷却并自动故障切换（默认 60000，传 0 禁用）。',
    },
    softDeadlineMs: {
      type: 'integer',
      minimum: 0,
      description: '软截止提前量（ms）：硬超时前多久先给出「即将超时」警告，最多为 timeoutMs/3（默认 30000）。',
    },
    graceExtensionMs: {
      type: 'integer',
      minimum: 0,
      description: '活跃宽限总量（ms）：worker 仍在持续输出时，硬超时每次延后 15s，累计不超过这个值（默认 60000，0 表示不宽限）。',
    },
    maxToolCalls: {
      type: 'integer',
      minimum: 0,
      description: '单任务工具调用次数预算：达到后判定 budget_exceeded 并中止，防止 agent 死循环（默认 0 不限）。',
    },
    autoResumeOnTimeout: {
      type: 'integer',
      minimum: 0,
      maximum: 2,
      description: '硬超时自动接力轮数（0..2，默认 0 关闭）：worker 因硬超时被中止但已写出实质改动时，自动带同一 sessionId 续跑剩余收尾工作，最多 2 轮；静默空转、工具预算超限与取消不会触发。',
    },
  }
  const verifyPropertySchemas = {
    verifyCmd: {
      description: '宿主侧验证命令（在宿主进程执行，绕开 worker 沙箱的 spawn EPERM）：runHostVerification 的入参。支持字符串（走 shell）、字符串数组，或参数化命令对象 { argv: [...] } / { cmd: [...] }（数组形式走 shell:false，不经过 shell 解析）。',
      anyOf: [
        { type: 'string' },
        {
          type: 'array',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  cmd: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
                  argv: { type: 'array', items: { type: 'string' }, minItems: 1 },
                  cwd: { type: 'string' },
                  timeoutMs: { type: 'integer', minimum: 0 },
                  continueOnError: { type: 'boolean' },
                },
                additionalProperties: true,
              },
            ],
          },
          minItems: 1,
        },
        {
          type: 'object',
          properties: {
            cmd: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
            argv: { type: 'array', items: { type: 'string' }, minItems: 1 },
            cwd: { type: 'string' },
            timeoutMs: { type: 'integer', minimum: 0 },
            continueOnError: { type: 'boolean' },
          },
          additionalProperties: true,
        },
      ],
    },
    verifyTimeoutMs: {
      type: 'integer',
      minimum: 0,
      description: '单条验证命令的超时（ms，默认 120000）。',
    },
    autoFixRounds: {
      type: 'integer',
      minimum: 0,
      maximum: 3,
      description: '验证失败后自动带 sessionId 返工的最大轮数（0..3，默认 0 不返工）。',
    },
  }

  // Best-of-N knobs. Shared by the parallel tool (multimodel_parallel / its deepseek_parallel alias)
  // and by a multimodel_pipeline stage of kind='parallel', so the wording can never drift apart.
  const racePropertySchemas = {
    mode: {
      type: 'string',
      enum: ['partition', 'race'],
      description: 'partition（默认）分工切片，全部成功方为成功；race = Best-of-N 竞跑同一任务，先过 verifyCmd 的分支胜出并回写，其余取消（强制 worktree）。',
    },
    allowPaidInRace: {
      type: 'boolean',
      description: '默认 false：race 仅限非官方低倍率通道；传 true 才放开官方付费（apikey/account）与高倍率模型。',
    },
  }

  // One input schema object, two tool names: multimodel_parallel is the generic surface,
  // deepseek_parallel stays as its backward-compatible alias (same object, no duplicated JSON).
  const parallelInputSchema = {
    type: 'object',
    properties: {
      defaultWorkDir: { type: 'string', description: 'Default absolute project directory applied to tasks that omit workDir.' },
      maxConcurrency: { type: 'integer', description: 'Max concurrent subagents (1-8, default 4).' },
      async: { type: 'boolean', description: 'Start the parallel batch asynchronously and return a batch jobId immediately; fetch the result with multimodel_jobs (action=wait/result/status).' },
      isolate: {
        type: 'string',
        enum: ['shared', 'worktree'],
        description: 'Workspace isolation mode for parallel subagents: shared (default, smart allowPaths attribution) or worktree (isolated git worktree per subagent). mode=race always forces worktree.',
      },
      ...racePropertySchemas,
      // Top-level defaults for every subagent; a per-task value always wins.
      ...watchdogPropertySchemas,
      ...verifyPropertySchemas,
      tasks: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        description: 'List of subagent tasks to execute in parallel.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Short identifier, e.g. backend, frontend, tests.' },
            role: { type: 'string', description: 'Role label shown in reports/history, e.g. 后端专家 / 前端专家.' },
            workDir: { type: 'string', description: 'Project directory (falls back to defaultWorkDir).' },
            task: { type: 'string', description: 'Task brief for this subagent.' },
            taskFile: { type: 'string', description: 'Path to task file; overrides task.' },
            allowPaths: {
              type: 'array',
              items: { type: 'string' },
              description: 'Exclusive writable file/dir paths for this subagent to prevent parallel edit conflicts.',
            },
            route: { type: 'string', description: 'Channel route id from routes/channels.json (or "auto").' },
            model: { type: 'string', description: 'Model id for this subagent.' },
            thinkingEffort: { type: 'string' },
            contextWindow: { type: 'integer' },
            sessionId: { type: 'string' },
            dryRun: { type: 'boolean' },
            noContract: { type: 'boolean' },
            timeoutMs: { type: 'integer' },
            fallback: {
              type: 'array',
              description: 'Ordered fallback channels for this subagent on 402/429/5xx errors before any tool call.',
              items: {
                type: 'object',
                properties: {
                  route: { type: 'string' },
                  model: { type: 'string' },
                  thinkingEffort: { type: 'string' },
                  contextWindow: { type: 'integer' },
                },
                required: ['route'],
                additionalProperties: true,
              },
            },
            autoFallback: { type: 'boolean', description: 'Automatically switch to another non-official channel with an equivalent model on 402/429/5xx (default true).' },
            ...watchdogPropertySchemas,
            ...verifyPropertySchemas,
          },
          additionalProperties: false,
        },
      },
    },
    required: ['tasks'],
    additionalProperties: false,
  }

  return [
    {
      name: 'multimodel_panel',
      description:
        'Open the Antigravity Connect MultiModel panel: an interactive UI for picking a route and model (with multi-account quota, context window and thinking effort), managing models, checking connector updates, viewing recent dispatch history, and dispatching coding tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          workDir: { type: 'string', description: 'Optional prefilled project directory.' },
          task: { type: 'string', description: 'Optional prefilled task brief.' },
          route: { type: 'string', description: 'Optional prefilled route.' },
          model: { type: 'string', description: 'Optional prefilled model id.' },
          thinkingEffort: { type: 'string', description: 'Optional prefilled thinking effort.' },
          contextWindow: { type: 'integer', description: 'Optional prefilled context window (tokens).' },
        },
        additionalProperties: true,
      },
      _meta: UI_META,
    },
    {
      name: 'multimodel_orchestration',
      description:
        '读取或设定【规划架构 planner / 编码执行 executor / 审核复核 reviewer】三个阶段的默认模型、思考强度与上下文窗口，或切换预设（内置 flagship-balanced 旗舰均衡 / fast-frugal 极速省积分 / fullstack-ui 全栈前端 / deep-repo 整仓深水区 / zero-cost 零积分免费，以及用户自建/覆写的预设），或设为 auto 交由大模型自主编排。也可以用 save_preset 把一套角色绑定存成预设（对内置预设 id 即"覆写"，不传 presetId 即新建自建预设）、用 delete_preset 删除自建预设或把内置预设恢复默认。设定会持久化到插件数据；deepseek_code / deepseek_parallel 不会自动套用，需由主模型按这里的设定显式传 route/model。',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['get', 'set', 'apply_preset', 'reset_auto', 'save_preset', 'delete_preset'],
            description: 'get：读取当前编排与全部预设；set：写入角色绑定或模式；apply_preset：套用 presetId 预设；reset_auto：清空固定绑定交给大模型自主编排；save_preset：把 planner/executor/reviewer 绑定存成预设（presetId 命中内置即覆写，省略即新建）；delete_preset：删除自建预设或把内置预设恢复默认。',
          },
          mode: {
            type: 'string',
            enum: ['auto', 'preset', 'custom'],
            description: 'auto = 大模型自主编排（清空固定绑定）；preset = 使用 presetId 预设；custom = 使用显式角色绑定。',
          },
          presetId: {
            type: 'string',
            description: `预设 id：内置 ${ORCHESTRATION_PRESETS.map((p) => p.id).join(' / ')}，以及自定义/覆写预设 id（用 action=get 的 orchestrationPresets 查询）。save_preset 时命中内置 id 即保存为覆写记录，省略则新建 custom-<时间戳> 预设。`,
          },
          presetName: {
            type: 'string',
            description: 'save_preset 的预设显示名（新建预设必填；覆写内置预设时可省略，默认沿用原名）。',
          },
          presetDesc: {
            type: 'string',
            description: 'save_preset 的预设说明（可省略，默认沿用原说明或自动生成）。',
          },
          applyPreset: {
            type: 'boolean',
            description: 'save_preset 保存后是否同时把当前编排切换到该预设（默认 true；传 false 只保存不切换）。',
          },
          planner: orchestrationRoleSchema('规划架构 planner'),
          executor: orchestrationRoleSchema('编码执行 executor'),
          reviewer: orchestrationRoleSchema('审核复核 reviewer'),
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: 'deepseek_models',
      description:
        'List selectable DeepSeek Harness worker routes and their enabled models with metadata: credit multiplier, context window and allowed context budgets, thinking effort options, default effort. Use this before deepseek_code when you need to choose a model.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'deepseek_quota',
      description:
        'Show remaining quota: WorkBuddy credits (local pool + live endpoint), Trae credits (upstream usage API), DeepSeek official API key balance, and signed-in DeepSeek account balance. Results cached briefly; pass force=true to refresh.',
      inputSchema: {
        type: 'object',
        properties: {
          force: { type: 'boolean', description: 'Bypass the 15s cache and fetch fresh numbers.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'deepseek_sync_routes',
      description:
        'Sync all connector configs listed in routes/channels.json from DSH desktop cordis.patch.yml into local routes/*.yml. With discover=true (default), also auto-discovers newly installed dsh-connect-* desktop plugins and registers them in channels.json.',
      inputSchema: {
        type: 'object',
        properties: {
          discover: { type: 'boolean', description: 'Auto-discover new dsh-connect-* plugins in desktop cordis.patch.yml (default true).' },
          dryRun: { type: 'boolean', description: 'Preview sync/discovery without writing files.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'deepseek_code',
      description:
        'Dispatch a coding task to the DeepSeek Harness worker (dsh-worker.ps1) and return its JSON report (sessionId, final, changed files, durationMs, errors). Prefer non-official routes (e.g. workbuddy/trae or other registered connector channels); avoid apikey/account official balance unless explicitly requested by the user.',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Full task brief in markdown (or use taskFile).' },
          taskFile: { type: 'string', description: 'Path to a task file; overrides `task`.' },
          workDir: { type: 'string', description: 'Absolute path of the project directory to work in.' },
          sessionId: { type: 'string', description: 'Existing session id for follow-up / rework.' },
          route: {
            type: 'string',
            description: 'Channel route id from routes/channels.json (or "auto", default). Call deepseek_models to see available routes.',
          },
          model: { type: 'string', description: 'Model id to use, e.g. hy4flash-free (WorkBuddy, free).' },
          thinkingEffort: { type: 'string', description: 'Thinking effort for the selected model (e.g. low/medium/high/xhigh/max).' },
          contextWindow: { type: 'integer', description: 'Context window override in tokens for workbuddy/trae models.' },
          dryRun: { type: 'boolean', description: 'Only validate inputs/config, do not call a model.' },
          noContract: { type: 'boolean', description: 'Do not prepend the worker contract.' },
          timeoutMs: { type: 'integer', description: 'Worker timeout in ms (default 600000, max 7200000).' },
          async: { type: 'boolean', description: 'Start asynchronously and return a jobId immediately; fetch the result later with multimodel_jobs (action=wait/result/status).' },
          fallback: {
            type: 'array',
            description: 'Ordered fallback channels used for auto-failover on 402/429/5xx errors before any tool call.',
            items: {
              type: 'object',
              properties: {
                route: { type: 'string', description: 'Fallback channel route id.' },
                model: { type: 'string', description: 'Fallback model id.' },
                thinkingEffort: { type: 'string', description: 'Thinking effort for the fallback model.' },
                contextWindow: { type: 'integer', description: 'Context window override for the fallback channel.' },
              },
              required: ['route'],
              additionalProperties: true,
            },
          },
          autoFallback: { type: 'boolean', description: 'Automatically switch to another non-official channel with an equivalent model on 402/429/5xx before any tool call (default true).' },
          ...watchdogPropertySchemas,
          ...verifyPropertySchemas,
        },
        required: ['workDir'],
        additionalProperties: false,
      },
    },
    {
      name: 'multimodel_parallel',
      description:
        '跨通道/模型并发派单（最多 8，默认 partition 按 allowPaths 分工；mode="race" 为 Best-of-N 赛跑，先过 verifyCmd 胜出）。返回汇总结果与跨任务文件冲突检测；优先非官方通道（workbuddy/trae 等），避免 apikey/account。',
      inputSchema: parallelInputSchema,
    },
    {
      name: 'deepseek_parallel',
      description:
        'multimodel_parallel 的兼容别名（参数与返回完全一致，新代码请用 multimodel_parallel）。',
      inputSchema: parallelInputSchema,
    },
    {
      name: 'multimodel_pipeline',
      description:
        '在单个后台 job 内跑多阶段流水线：single（派 worker）/ parallel（并发批次）/ verify（宿主进程执行验证，绕开沙箱 spawn EPERM）。默认按数组顺序串行；声明 dependsOn 转 DAG 波次并发，when 控制条件分支，single 阶段可加 reviewBy 异构评审返工，contractFile 注入只读共享契约。支持 {{prev.final}} / {{stages.<id>.final}} 等占位符；async=true 立即返回 jobId，用 multimodel_jobs 跟进。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '流水线名称（默认 pipeline），写进 job 摘要与报告。' },
          defaultWorkDir: { type: 'string', description: '阶段未指定 workDir 时使用的默认项目目录。' },
          stopOnFailure: { type: 'boolean', description: '任一阶段失败后是否短路后续阶段（默认 true）。' },
          async: { type: 'boolean', description: 'true：立即返回 jobId，用 multimodel_jobs action=wait/status/result/cancel 跟进；false（默认）：同步等待全部阶段结束并返回汇总。' },
          contractFile: { type: 'string', description: '只读共享契约文件（如 docs/api-contract.md）：派单 prompt 自动注入只读遵循提示，阶段级可覆盖。' },
          stages: {
            type: 'array',
            minItems: 1,
            maxItems: 12,
            description: '阶段列表（1..12）。默认顺序线性执行；任一阶段声明 dependsOn 即转 DAG 波次并发，用 when 控制条件；支持 {{prev.final}} / {{prev.changed}} / {{prev.ok}} / {{prev.error}} / {{stages.<id>.final}} 占位符。',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '阶段 id（默认 stage-N），供 {{stages.<id>.*}} 占位符引用。' },
                name: { type: 'string', description: '阶段名（默认与 id 相同）。' },
                kind: {
                  type: 'string',
                  enum: ['single', 'parallel', 'verify'],
                  description: 'single：派一个 worker；parallel：并发派多个子任务；verify：在宿主进程执行验证命令（不派 worker，绕开沙箱 spawn EPERM）。',
                },
                workDir: { type: 'string', description: '该阶段的工作目录（默认继承 defaultWorkDir）。' },
                task: { type: 'string', description: 'kind=single 的任务描述（支持占位符）；kind=verify 时可留空。' },
                taskFile: { type: 'string', description: 'kind=single：任务文件路径（覆盖 task）。' },
                role: { type: 'string', description: 'kind=single：报告/历史里显示的角色名。' },
                tasks: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 8,
                  description: 'kind=parallel 的子任务列表：每项是任务字符串，或带 task / route / model / allowPaths 等字段的对象。',
                  items: {
                    anyOf: [
                      { type: 'string' },
                      { type: 'object', additionalProperties: true },
                    ],
                  },
                },
                maxConcurrency: { type: 'integer', description: 'kind=parallel：并发上限（1-8，默认 4）。' },
                isolate: { type: 'string', enum: ['shared', 'worktree'], description: 'kind=parallel：工作区隔离方式（默认 shared；mode=race 时强制 worktree）。' },
                ...racePropertySchemas,
                dependsOn: {
                  type: 'array',
                  maxItems: 12,
                  items: { type: 'string' },
                  description: '前置阶段 id 列表。任一阶段声明后整条流水线按 DAG 波次执行（依赖就绪即并发）；省略=依赖上一个阶段，[]=无依赖首波即跑；未知 id 或成环直接报错。',
                },
                when: {
                  type: 'string',
                  enum: ['always', 'on_success', 'on_failure'],
                  description: '条件执行（默认 on_success）：on_success 前驱全成功才跑；on_failure 仅前驱有失败时跑（清理/回滚/失败报告）；always 无条件跑。',
                },
                reviewBy: {
                  type: 'object',
                  description: 'kind=single：异构评审闭环。执行者通过 verifyCmd 后派评审者审 diff，输出 JSON {"verdict":"PASS"|"REJECT","issues":["..."]}；REJECT 自动带同一 sessionId 返工并重验，最多 maxRounds 轮；解析失败降级放行并留 warning。',
                  properties: {
                    route: { type: 'string', description: '评审者通道 route id（建议与执行者不同通道）。' },
                    model: { type: 'string', description: '评审者模型 id（勿与执行者同模型）。' },
                    thinkingEffort: { type: 'string', description: '评审者思考强度（可选）。' },
                    maxRounds: { type: 'integer', minimum: 1, maximum: 3, description: '最大评审轮数（默认 1，上限 3）。' },
                  },
                  required: ['route', 'model'],
                  additionalProperties: false,
                },
                contractFile: { type: 'string', description: '该阶段只读共享契约文件（覆盖顶层）；kind=parallel 时注入每个子任务 prompt。' },
                continueOnFailure: { type: 'boolean', description: '该阶段失败后是否仍继续后续阶段（默认 false）。' },
                route: { type: 'string', description: 'kind=single：通道 route id（或 auto）。' },
                model: { type: 'string', description: 'kind=single：模型 id。' },
                thinkingEffort: { type: 'string', description: 'kind=single：思考强度。' },
                contextWindow: { type: 'integer', description: 'kind=single：上下文窗口覆盖（tokens）。' },
                sessionId: { type: 'string', description: 'kind=single：续跑已有 session。' },
                dryRun: { type: 'boolean', description: 'kind=single：只校验配置，不调用模型。' },
                noContract: { type: 'boolean', description: 'kind=single：不追加 worker 契约。' },
                timeoutMs: { type: 'integer', description: 'kind=single：worker 硬超时（默认 600000，最大 7200000）。' },
                fallback: {
                  type: 'array',
                  description: 'kind=single：故障切换候选通道（402/429/5xx，零工具调用时生效）。',
                  items: {
                    type: 'object',
                    properties: {
                      route: { type: 'string' },
                      model: { type: 'string' },
                      thinkingEffort: { type: 'string' },
                      contextWindow: { type: 'integer' },
                    },
                    required: ['route'],
                    additionalProperties: true,
                  },
                },
                autoFallback: { type: 'boolean', description: 'kind=single：是否自动切换同模型的其他通道（默认 true）。' },
                ...watchdogPropertySchemas,
                ...verifyPropertySchemas,
              },
              required: ['kind'],
              additionalProperties: false,
            },
          },
        },
        required: ['stages'],
        additionalProperties: false,
      },
    },
    {
      name: 'deepseek_manage_models',
      description:
        'Inspect the full candidate model catalog for any connector route in routes/channels.json, change which models are selectable, or refresh the model catalog without opening the DSH desktop GUI. Routes backed by routes/<route>.yml (WorkBuddy, Trae) update enabledModelIds (plus per-model contextBudgets / thinkingEfforts); routes backed by channels.json defaultModels (QwenWork, Doubao, …) update disabledModels and per-model modelSettings in routes/channels.json (atomic write, backup kept). action=refresh refreshes the model catalog by channel type: custom-api rescans the upstream /models endpoint and merges new models (without auto-enabling them), workbuddy/trae sync the desktop route catalog, and other channels reload the local channels.json.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'set', 'refresh'],
            description: 'list: show all catalog models & enabled flags; set: update enabledModelIds; refresh: refresh the model catalog by channel type (custom-api scans upstream /models, workbuddy/trae sync the desktop route catalog, other channels reload the local channels.json).',
          },
          route: { type: 'string', description: 'Target connector route id (from routes/channels.json).' },
          enabledModelIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Required when action=set. Full list of model IDs to keep enabled for this route.',
          },
          modelSettings: { type: 'object', description: 'Optional per-model { contextWindow, thinkingEffort } overrides.' },
        },
        required: ['action', 'route'],
        additionalProperties: false,
      },
    },
    {
      name: 'deepseek_accounts',
      description:
        'Show account status for every channel (WorkBuddy pool accounts, QwenWork cn/intl signed-in accounts, Trae credential accounts, Doubao browser session, official DeepSeek API key), or configure logins: add_apikey writes DEEPSEEK_API_KEY to the .env file, qwenwork_pat signs in to QwenWork with a Personal Access Token via the connector CLI, launch_login returns the login method/command/credential path for a route. Native sign-in without the DSH desktop: oauth_start / oauth_poll run the WorkBuddy browser OAuth (start opens the sign-in page and returns loginId, poll persists the account once the user confirms), sync_desktop decrypts and imports the local Trae client login state, open_browser opens a connector login page in the default browser. Daily check-in: checkin_status reports today`s WorkBuddy / Trae / Doubao progress (Beijing day) and, with probe=true, measures it live from each connector`s own status endpoint — never the claim endpoint — returning per-account rows under probeRoutes; checkin_run claims the daily rewards for the requested channels — both are idempotent per day, so an already claimed day is reported instead of claimed twice.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add_apikey', 'qwenwork_pat', 'qwenwork_switch', 'launch_login', 'oauth_start', 'oauth_poll', 'sync_desktop', 'open_browser', 'checkin_status', 'checkin_run', 'remove_account'], description: 'list: account status for all channels (QwenWork lists every pooled account); add_apikey: store official API key; qwenwork_pat: PAT login; qwenwork_switch: make one pooled QwenWork account (siteId + accountId) the active one; launch_login: login instructions/status for one route; oauth_start: start a browser sign-in (WorkBuddy browser OAuth, or the QwenWork native device flow when route=qwenwork); oauth_poll: poll it; sync_desktop: import the local Trae client login; open_browser: open a login page; checkin_status: today`s WorkBuddy/Trae/Doubao check-in progress; checkin_run: claim today`s daily rewards now; remove_account: remove one account from a WorkBuddy/Trae/QwenWork channel (route + accountId, or userId for Trae; siteId for QwenWork).' },
          apiKey: { type: 'string', description: 'DeepSeek API key (action=add_apikey). Never echoed back in full.' },
          siteId: { type: 'string', enum: ['cn', 'intl'], description: 'QwenWork site for action=qwenwork_pat / open_browser / oauth_start with route=qwenwork (default cn).' },
          pat: { type: 'string', description: 'QwenWork Personal Access Token (action=qwenwork_pat). Never echoed back in full.' },
          accountId: { type: 'string', description: 'action=qwenwork_switch: which pooled QwenWork account of `siteId` to activate; action=remove_account: the account id to remove (the id deepseek_accounts list reports).' },
          userId: { type: 'string', description: 'action=remove_account: the Trae account userId to remove (alternative to accountId; all duplicate rows of that user are removed).' },
          route: { type: 'string', enum: ['qwenwork', 'doubao', 'workbuddy', 'trae'], description: 'Target route for action=launch_login / oauth_start (workbuddy or qwenwork) / oauth_poll (workbuddy or qwenwork) / sync_desktop (trae) / open_browser / remove_account (workbuddy, trae or qwenwork).' },
          region: { type: 'string', enum: ['cn', 'global', 'intl'], description: 'Sign-in region for action=oauth_start / oauth_poll: WorkBuddy cn / global, or the QwenWork site (cn / intl; global means intl). Default cn.' },
          loginId: { type: 'string', description: 'action=oauth_poll: the loginId returned by action=oauth_start.' },
          openBrowser: { type: 'boolean', description: 'action=oauth_start: open the sign-in page in the default browser (default true).' },
          url: { type: 'string', description: 'action=open_browser: explicit http(s) URL; omit to open the default login page of `route`.' },
          routes: {
            type: 'array',
            items: { type: 'string' },
            description: 'action=checkin_status / checkin_run: channels to look at or check in (workbuddy / trae / doubao). Omit to use every installed channel.',
          },
          force: { type: 'boolean', description: 'action=checkin_run: re-check accounts already done today (default false).' },
          probe: {
            type: 'boolean',
            description: 'action=checkin_status: measure the day LIVE instead of reading the local progress files. Each connector`s own status endpoint is queried (never its claim endpoint, so no reward is consumed), confirmed accounts are mirrored into the progress file, and the answer adds probed:true plus per-account rows under probeRoutes (workbuddy / trae call the network; doubao stays a local read). Default false = pure disk read, no network.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: 'multimodel_jobs',
      description:
        'Live monitor and result fetcher for DeepSeek Harness worker jobs started by deepseek_code / deepseek_parallel: list returns running jobs plus the last 10 finished jobs; status shows one job; result returns the final report if finished; wait waits up to waitMs (default 120000, max 150000) for completion and is safe under the 180s MCP timeout; cancel kills the worker process tree and marks the job cancelled (recursively for parallel batches).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'status', 'result', 'wait', 'cancel'], description: 'list: active + recently finished jobs; status: current state of one job; result: fetch final report (or running status); wait: block up to waitMs for completion; cancel: abort one running job by jobId.' },
          jobId: { type: 'string', description: 'Job id returned by deepseek_code / deepseek_parallel / multimodel_jobs list (required for status/result/wait/cancel).' },
          waitMs: { type: 'integer', description: 'Max wait time in ms for action=wait (default 120000, clamped 1000..150000).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: 'deepseek_connectors',
      description:
        'Check installed versions of connector plugins (WorkBuddy, QwenWork, Trae, Doubao, etc.) against npm latest, or update outdated connectors to latest and re-sync routes.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['check', 'update'], description: 'check: compare local vs npm latest; update: install latest versions and re-sync routes.' },
          packages: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional package or route names to update (when action=update). Omit to update all outdated connectors.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: 'neon_dsh_state',
      description:
        'App-only tool to read/write panel preferences and dispatch history. Also acts as the app-visible fallback for model-catalog management (manageModelsList / manageModelsSet / manageModelsRefresh) when the host has not enabled the regular deepseek_manage_models tool, and for connector checks/updates and route sync (connectorsCheck / connectorsUpdate / syncRoutes) when the host has not enabled deepseek_connectors / deepseek_sync_routes. Third-party OpenAI/Anthropic/Gemini-compatible endpoints are managed here too: customProviderList / customProviderScan (auto-discover models from /models) / customProviderSave (persist channel + enabled models + context/effort, regenerate routes/<route>.yml) / customProviderDelete. The planner/executor/reviewer orchestration record is read/written here as well (getOrchestration / saveOrchestration) so the app-only panel can manage presets. Account/credential login has an app-only fallback here too: accountsList / accountsAddApiKey / accountsQwenworkPat / accountsLaunchLogin / accountsSaveCredential (manual import of a WorkBuddy pool or Trae auth credential), plus native sign-in that needs no DSH desktop: accountsOAuthStart / accountsOAuthPoll (browser sign-in: WorkBuddy OAuth, or the QwenWork native PKCE device flow when route=qwenwork — start returns a sign-in URL and opens the browser, poll completes it and persists the account/credential), accountsSyncDesktop (decrypt and import the local Trae client`s login state), accountsOpenBrowser (open a connector login page in the default browser). removeAccount removes one account from a WorkBuddy / Trae / QwenWork channel (route + accountId, or userId for Trae; siteId for QwenWork). Daily check-in lives here as well: checkinStatus reads today`s WorkBuddy / Trae / Doubao progress from disk (no network) unless `probe: true` asks each connector`s own status endpoint for the live per-account state (the claim endpoint is never called, so nothing is consumed; `probeRoutes` carries the rows), and checkinRun claims the daily rewards for `routes` (default: every installed channel; `force` re-checks accounts already recorded done; `probe` adds the live per-account detail to its checkinStatus). API keys are stored in <DSH_HOME>/.env and only ever returned masked.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'get', 'savePrefs', 'clearHistory', 'manageModelsList', 'manageModelsSet', 'manageModelsRefresh',
              'connectorsCheck', 'connectorsUpdate', 'syncRoutes',
              'customProviderList', 'customProviderScan', 'customProviderSave', 'customProviderDelete',
              'getOrchestration', 'saveOrchestration',
              'accountsList', 'accountsAddApiKey', 'accountsQwenworkPat', 'accountsLaunchLogin', 'accountsSaveCredential',
              'qwenworkSwitchAccount', 'removeAccount',
              'accountsOAuthStart', 'accountsOAuthPoll', 'accountsSyncDesktop', 'accountsOpenBrowser',
              'checkinStatus', 'checkinRun',
            ],
          },
          prefs: { type: 'object' },
          orchestration: {
            type: 'object',
            description: 'Used by saveOrchestration: { mode?, presetId?, roles?: { planner?, executor?, reviewer? } } — 侧边栏面板读写规划/执行/审核三角色编排。',
            properties: {
              mode: { type: 'string', enum: ['auto', 'preset', 'custom'] },
              presetId: { type: 'string' },
              roles: { type: 'object' },
            },
            additionalProperties: true,
          },
          route: {
            type: 'string',
            description: 'Target route id (used by manageModelsList / manageModelsSet, by accountsLaunchLogin / accountsSaveCredential / removeAccount (workbuddy, trae or qwenwork), and by the customProvider* actions: lowercase [a-z0-9][a-z0-9_-]*, never a built-in route name).',
          },
          enabledModelIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Required when action=manageModelsSet. Full list of model IDs to keep enabled for this route.',
          },
          modelSettings: { type: 'object', description: 'Optional per-model { contextWindow, thinkingEffort } overrides.' },
          displayName: { type: 'string', description: 'customProviderSave: channel display name (defaults to the route id).' },
          api: {
            type: 'string',
            enum: [...CUSTOM_API_PROTOCOLS, 'openai', 'anthropic', 'gemini'],
            description: 'customProviderSave / customProviderScan: wire protocol of the third-party endpoint.',
          },
          baseURL: { type: 'string', description: 'customProviderSave / customProviderScan: endpoint base URL (e.g. https://host/v1).' },
          apiKey: {
            type: 'string',
            description: 'customProviderSave: third-party API key. Stored only in <DSH_HOME>/.env under apiKeyEnv; never echoed back (only apiKeyMasked). accountsAddApiKey: the DeepSeek API key to persist in <DSH_HOME>/.env, also only returned masked.',
          },
          models: {
            type: 'array',
            description: 'customProviderSave: full model list for the channel (usually the customProviderScan result). Entries may carry enabled:false to leave a model disabled.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                contextWindow: { type: 'integer' },
                maxTokens: { type: 'integer' },
                supportedEfforts: { type: 'array', items: { type: 'string' } },
                enabled: { type: 'boolean' },
              },
              required: ['id'],
              additionalProperties: true,
            },
          },
          customConfig: {
            type: 'object',
            description: 'customProviderSave: extra channel config — { modelSettings, disabledModels, models }.',
          },
          packages: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional package or route names to update (used by connectorsUpdate). Omit to update all outdated connectors.',
          },
          discover: { type: 'boolean', description: 'Used by syncRoutes: discover new connector routes while syncing (default true).' },
          dryRun: { type: 'boolean', description: 'Used by syncRoutes: report what would change without writing (default false).' },
          siteId: { type: 'string', enum: ['cn', 'intl'], description: 'Used by accountsQwenworkPat (which QwenWork site to log in), accountsOAuthStart with route=qwenwork (which site the device flow authorises), and accountsOpenBrowser (which site login page to open: cn -> www.qwenwork.cn, intl -> www.qwenwork.ai). Default cn.' },
          pat: { type: 'string', description: 'accountsQwenworkPat: QwenWork Personal Access Token. Written by the connector CLI into <DSH_HOME>/.credentials.yaml; never echoed back.' },
          accountId: {
            type: 'string',
            description: 'qwenworkSwitchAccount: which pooled QwenWork account of `siteId` to make active (the accountId deepseek_accounts / accountsList reports). The credential record, the pool rotation and the quota cache are all updated. removeAccount: the account id to remove (the id accountsList reports).',
          },
          userId: {
            type: 'string',
            description: 'removeAccount: the Trae account userId to remove (alternative to accountId; all duplicate rows of that user are removed).',
          },
          credential: {
            type: 'string',
            description: 'Optional JSON or token string for accountsSaveCredential.',
          },
          region: {
            type: 'string',
            enum: ['cn', 'global', 'intl'],
            description: 'accountsOAuthStart / accountsOAuthPoll: which WorkBuddy region the browser sign-in is issued for (default cn) — or, with route=qwenwork, which QwenWork site (cn / intl; global also means intl). A WorkBuddy token issued at one region/domain is refused by the other.',
          },
          loginId: {
            type: 'string',
            description: 'accountsOAuthPoll: the loginId returned by accountsOAuthStart.',
          },
          openBrowser: {
            type: 'boolean',
            description: 'accountsOAuthStart (and deepseek_accounts oauth_start): open the sign-in page in the default browser (default true). Pass false to hand the URL to the user instead.',
          },
          url: {
            type: 'string',
            description: 'accountsOpenBrowser: explicit http(s) URL to open. Omit to open the default login page of `route` (doubao / qwenwork / workbuddy / trae).',
          },
          routes: {
            type: 'array',
            items: { type: 'string' },
            description: 'checkinStatus / checkinRun: channels to look at or check in (workbuddy / trae / doubao). Omit to use every channel that is installed.',
          },
          force: {
            type: 'boolean',
            description: 'checkinRun: re-check accounts already recorded done today (default false — an already claimed day is not claimed again).',
          },
          probe: {
            type: 'boolean',
            description: 'checkinStatus: measure the day LIVE instead of reading the local progress files. Each connector`s own status endpoint is queried (never its claim endpoint, so no reward is consumed), confirmed accounts are mirrored into the progress file, and the answer adds probed:true plus per-account rows under probeRoutes (workbuddy / trae call the network; doubao stays a local read). checkinRun: run the same probe after claiming, so checkinStatus carries the per-account detail. Default false = no extra network call.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      _meta: APP_ONLY_META,
    },
  ]
}
