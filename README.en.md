# Antigravity Connect MultiModel

[中文](./README.md) | **English**

> **Decision-Execution Multi-Model Orchestration Plugin (Antigravity Plugin + MCP Server + MCP Apps UI)**
>
> The primary Antigravity chat model handles architecture planning, task breakdown, code auditing, and acceptance; a local MCP Server dispatches DeepSeek Harness (`dsh headless`) and multi-platform connectors (WorkBuddy / QwenWork / Trae / Doubao / DeepSeek Official, etc.) — supporting both **solo coding** and **cross-channel multi-model parallel subagents**.
>
> Since v1.7.0 the plugin also runs on machines with **no DSH desktop app and no DSH source checkout**: `@deepseek-ai/dsh` is bundled, and credentials go to `${PLUGIN_DATA}/dsh-home`. When a DSH desktop install is present, its configuration and account pool are reused automatically.

## Key Features

- **Unified Multi-Channel Routing (config-driven)**: Register channels, priorities, and model catalogs centrally in `routes/channels.json`. Non-official / free quotas are consumed first by default, so official API balance is not spent by accident.
- **Cross-Channel Parallel Subagents (`deepseek_parallel`)**: Launch up to 8 concurrent subagents across different channels and models in a single call, splitting work by module (backend, frontend, tests, docs), with exclusive writable path constraints (`allowPaths`) and **automatic cross-subagent file conflict detection**.
- **Background Multi-Stage Pipeline (`multimodel_pipeline`)**: Chain 1–12 stages (`single` / `parallel` / `verify`) into one pipeline, passing results forward with `{{prev.final}}` / `{{prev.changed}}` / `{{stages.<id>.*}}` so "code → review → fix → host-side re-verify" links up automatically. With `async: true` it runs in the background and reports once when finished, tracked via `multimodel_jobs`.
- **Worker Watchdog & Circuit Breaker**: `stallTimeoutMs` detects silent stalling and quickly parks the channel for cooldown plus `autoFallback` switching; `softDeadlineMs` / `graceExtensionMs` provide a soft deadline with an activity grace window; `maxToolCalls` caps a single task's tool-call budget. On timeout it sends SIGINT first so the worker can emit a change-recovery report, then reclaims the process tree.
- **Host-Side Self-Verification Loop (Host Verifier)**: `verifyCmd` / `verifyTimeoutMs` / `autoFixRounds` (0–3) run test commands in the **host process**, avoiding the worker sandbox's `spawn EPERM`; on failure the output is fed back for automatic rework and verification details are recorded in the report.
- **Standalone, Cross-Platform Operation without DSH**: The worker bridge and route sync are cross-platform Node.js runners (`scripts/dsh-worker.mjs` / `scripts/sync-routes.mjs`), with same-named `.ps1` wrappers kept for compatibility, so Windows / macOS / Linux behave identically. When no DSH desktop install is found, a standalone credential directory is initialized on demand at `${PLUGIN_DATA}/dsh-home`, where PATs, API keys, and their `.env` are written — no more failures from a missing `~/.dsh`. When a desktop install is detected, its config, login state, and account pool are reused seamlessly.
- **Async Dispatch beyond the 3-Minute Timeout**: `deepseek_code` and `deepseek_parallel` accept `async: true` and return a `jobId` immediately. Track or stop the job with `multimodel_jobs`: `wait` (120s by default, 150s max, repeatable in segments) / `status` / `result` / `cancel`. This sidesteps the host's 180s per-call MCP timeout, so long tasks can use the worker's full 10-minute budget.
- **Automatic 402 / 429 Failover**: If the worker's first turn ends with `toolCalls === 0` and hits insufficient credits (402), rate limiting (429), or 502/503, it retries the equivalent model on another channel following `fallback` order or `autoFallback: true` (on by default). Failover stops as soon as tool calls or file changes have occurred. Switching only happens between non-official, `autoEligible` channels — official paid channels are never used as an implicit fallback.
- **Third-Party API Onboarding with Model Scanning**: Supports four protocols — OpenAI Chat (`openai-completions`), OpenAI Responses (`openai-responses`), Anthropic Messages (`anthropic-messages`), and Google Gemini (`google-generative-ai`). After entering a Base URL and key, candidate models are scanned from `/models`; each model can be enabled or disabled individually, with context window and reasoning effort adjustable. The server enforces it strictly: **only models the user has enabled can be dispatched**.
- **Multi-Channel Accounts & Quota Capabilities**: Supports WorkBuddy browser OAuth sign-in, QwenWork Device Flow / PAT multi-account pool, Trae local client sync with de-duplication, and Doubao desktop sessions, plus daily automatic check-in and automatic account switching when quota runs low.
- **Three-Role Orchestration Presets (plan / execute / review)**: Via the `multimodel_orchestration` tool or the sidebar preset cards, bind default models to the planner, executor, and reviewer stages. Five built-in presets — "Autonomous Architecture (auto)", "Flagship Balanced", "Fast & Credit-Saving", "Full-Stack Frontend", and "Zero-Credit Free" — or let the primary model orchestrate dynamically. Presets only define default bindings: `deepseek_code` / `deepseek_parallel` never apply them implicitly, so the primary model must pass `route` / `model` explicitly.
- **Modular 5-Tab Visual Panel (`multimodel_panel`)**: the panel is split into a `resources/panel/` module directory (`shell.html` + `styles.css` + `js/01..08-*.js`), assembled by `src/ui/panel-loader.mjs` in an explicit registration order into one self-contained HTML document. It includes these views:
  - **Dispatch**: Channel and model pills, three-role presets, context window and reasoning effort overrides — dispatch from the conversation or run directly inside the panel.
  - **Live Tasks**: Progress, elapsed time, and status for running tasks, with one-click abort (reclaims the whole process tree).
  - **Quota & Usage**: Live aggregation for WorkBuddy, QwenWork (cn/intl), Trae, Doubao, and official balance, plus usage delta statistics.
  - **Models & Accounts**: Per-model toggles and parameter tuning across every channel catalog, third-party API onboarding, and desktop-free sign-in with a QwenWork PAT or DeepSeek API key.
  - **Connectors**: Compare the local version against the latest npm release, upgrade in one click, and re-sync routes automatically.
- **Engineering Guardrails**: Dynamic negotiation of future MCP protocol versions, automatic fallback for unexpanded `${PLUGIN_*}` variables, Windows process-tree timeout cleanup (`taskkill /T /F`), accurate Git change detection, and automatic log and backup rotation.

## Architecture Overview

```text
Antigravity (Primary Model: Plan / Audit / Verify)  <--->  MCP Apps Sidebar Panel (assembled from resources/panel/)
                     │
                     │ JSON-RPC (stdio / postMessage)
                     ▼
             MCP Server (server.mjs, dispatch/orchestration only; core subsystems extracted to src/)
   ├─ Dispatch & orchestration  deepseek_code · deepseek_parallel · multimodel_orchestration
   ├─ Jobs & quota              multimodel_jobs · deepseek_quota · deepseek_accounts
   └─ Routing & panel           deepseek_models · deepseek_sync_routes · deepseek_manage_models
                                · deepseek_connectors · multimodel_panel
                     │
                     │  Route overlay: routes/<route>.yml
                     │  (generated/repaired by scripts/sync-routes.mjs, same-named .ps1 kept)
                     ▼
   Cross-Platform Worker Bridge (scripts/dsh-worker.mjs, scripts/dsh-worker.ps1 kept)
                     │  --profile headless --patch <route>.yml --json
                     ▼
     DSH CLI (bundled @deepseek-ai/dsh, or external DSH_ROOT)
                     │
       ┌─────────────┴──────────────┐
       ▼                            ▼
  Official / Connector          Third-Party API
  WorkBuddy · QwenWork          OpenAI Chat / Responses
  Trae · Doubao · DeepSeek      Anthropic Messages · Gemini
```

Route sync is handled by `scripts/sync-routes.mjs`: with a desktop install it copies connector configuration from `cordis.patch.yml` and rewrites paths to absolute `file:///` form; without one it locates connector packages directly in the plugin's bundled `node_modules` and generates or repairs `routes/<route>.yml`, preserving the `- insert:` structure and the file header and footer.

`server.mjs` keeps only dispatch and orchestration; the core subsystems are extracted into standalone modules: watchdog and host verifier (`src/worker/watchdog.mjs`, `src/worker/verifier.mjs`), pipeline runner and job store (`src/jobs/pipeline-runner.mjs`, `src/jobs/job-store.mjs`), quota and model management (`src/quota/`, `src/routes/model-manager.mjs`), account and connector authentication (`src/accounts/connector-auth.mjs`), third-party API scanning (`src/custom-api/scanner.mjs`), parallel scope guard (`src/parallel/scope-guard.mjs`), and MCP schema (`src/mcp/tools-schema.mjs`). The panel lives in the modular `resources/panel/` directory, assembled into a complete HTML document by `src/ui/panel-loader.mjs` with explicit registration boundaries.

## Quick Start

### Prerequisites

- Node.js >= 20 (24+ recommended)
- [Antigravity](https://antigravity.google) installed
- No pre-installed DeepSeek Harness required: `npm install` also installs `@deepseek-ai/dsh` and the connectors (listed under `optionalDependencies`)

### Fresh Environment without DSH (Standalone Mode)

```powershell
git clone https://github.com/Biggestfive/antigravity-connect-multimodel.git
cd antigravity-connect-multimodel
.\scripts\install.ps1
```

`install.ps1` no longer requires `-DshRoot` / `-DesktopHome`: when omitted, default paths are probed, a missing `~/.dsh` selects standalone mode, and the script copies the plugin, generates `mcp_config.json`, installs dependencies, and syncs `routes/<route>.yml` in standalone mode. The standalone credential directory `${PLUGIN_DATA}/dsh-home` is created on demand the first time credentials are written or a task is dispatched.

After installation, restart Antigravity (or refresh MCP Servers in settings) and open the **MultiModel** panel from the sidebar `+` menu or the plugin bar. Any of the following works out of the box, no desktop app needed:

- **QwenWork PAT**: enter a personal access token under "Models & Accounts" (`qwenwork_pat` in `deepseek_accounts`); the credential is written to the standalone credential directory (or `${PLUGIN_DATA}/dsh-home` without a desktop app).
- **DeepSeek API Key**: enter a key under "Models & Accounts" (`add_apikey` in `deepseek_accounts`); it is written to `<DSH_HOME>/.env` and appears under the `apikey` channel.
- **Third-Party OpenAI / Anthropic / Gemini APIs**: add a custom channel, enter the Base URL and key, scan `/models`, enable the models you want, and dispatch.

### Existing DSH Desktop Install (Cooperative Mode)

```powershell
.\scripts\install.ps1 -DshRoot "<path-to-deepseek-harness>" -DesktopHome "<path-to-dsh-home>"
```

If the desktop app uses the default `~/.dsh`, simply run `.\scripts\install.ps1` and it is detected automatically. Existing login state, account pool, and connectors are reused; afterwards, run `deepseek_sync_routes({ discover: true })` or use "Sync Desktop Config" in the panel to discover and register newly installed `dsh-connect-*` connectors.

### Other Platforms

The install script is PowerShell-based (one-click on Windows); on macOS / Linux, run `npm install` and register `server.mjs` as a stdio MCP server in Antigravity (`command` / `args` / `env` as in `mcp_config.json`). The worker and route sync are pure Node.js and do not depend on PowerShell.

## Extending Channels (Zero Code Changes)

- **New DSH desktop connector plugins**: install and sign in, then click "Sync Desktop Config" in the sidebar (calls `deepseek_sync_routes({ discover: true })`) to auto-discover, register into `routes/channels.json`, and generate route files.
- **Third-party API channels**: in the panel's "Models & Accounts", enter the Base URL, key, and protocol; after scanning and selecting models, the backend writes `channels.json`, generates `routes/<route>.yml`, and stores the key. Deleting a channel removes both its `channels.json` entry and its route file.
- **Manual registration**: add an entry to `routes/channels.json` and place the corresponding `routes/<route>.yml` — that is all it takes.

## Test Suites

```powershell
npm test                  # Basic smoke: MCP handshake, tool registration, resource reads, dry-run dispatch
npm run test:v17          # v1.7.0 regression: async dispatch and job segmented wait/abort, 402/429/503 failover, "- insert:" route sync, argument tolerance, .ps1 UTF-8 BOM
npm run test:standalone   # Standalone operation without DSH: standalone sync, dsh-home credentials, add_apikey, worker dry-run
npm run test:custom-api   # Four third-party protocols scanning, per-model enable guard, channel deletion cleanup
npm run test:parallel     # Parallel subagent path guard: cross-subagent write conflict detection, out-of-scope write blocking, temp worktree cleanup
npm run test:quota        # Quota service: number extraction, usage delta calculation, quota sampler
npm run test:accounts     # Account sign-in: WorkBuddy OAuth, Trae local sync de-duplication, QwenWork Device Flow multi-account pool, daily check-in
npm run test:watchdog     # Worker watchdog: stall-circuit breaking, soft deadline/activity grace, SIGINT recovery, tool-call budget
npm run test:verifier     # Host verification loop: verifyCmd/autoFixRounds, failure feedback rework, honest sandbox EPERM reporting
npm run test:pipeline     # Multi-stage pipeline: 1–12 stages, template placeholders, async background reporting
npm run test:panel        # Panel assembly: resources/panel/ modular loading and INLINE placeholder replacement
npm run test:v19          # v1.9 MCP end-to-end wiring: pipeline / watchdog / verifier / panel-loader full chain
```

Tests use local mocks and temporary directories by default and consume no real model quota; the connector check queries the npm registry for the latest version.

## Acknowledgments & Upstream Projects

This project is developed and maintained by **Biggestfive (1405337460@qq.com)**. Its orchestration and runtime capabilities are built on the following real upstream open-source projects and connector repositories; the authors and contributors of each are gratefully acknowledged below:

| Upstream Project | Repository | Author | Role in This Project |
| --- | --- | --- | --- |
| DeepSeek Harness (`@deepseek-ai/dsh`, `@deepseek-ai/dsh-llm-pi-ai`) | <https://github.com/deepseek-ai/deepseek-harness> | deepseek-ai | Provides the core headless Agent runtime and multi-protocol model adapter foundation |
| dsh-connect-workbuddy | <https://github.com/dingminhua/dsh-connect-workbuddy> | dingminhua | Provides WorkBuddy multi-account pool access and credit/quota querying |
| dsh-connect-trae | <https://github.com/dingminhua/dsh-connect-trae> | dingminhua | Provides Trae channel integration |
| dsh-qwenwork-connect | <https://github.com/AlaIchhe/dsh-qwenwork-connect> | AaIchhe | Provides the QwenWork connector, PAT login, and multi-site quota endpoints |
| dsh-connect-doubao | <https://github.com/Wahwayhale/dsh-connect-doubao> | Wahwayhale | Provides Doubao session access and quota probing |

The connector repositories listed above are exactly the packages referenced in this plugin's `optionalDependencies`; their upstream URLs are listed as verified and were not modified or fabricated.

## Contributing

Issues and Pull Requests are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for details.

## License

[MIT](./LICENSE)
