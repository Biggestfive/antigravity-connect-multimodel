# Antigravity Connect MultiModel

[中文](./README.md) | **English**

> **Decision-Execution Multi-Model Orchestrator Plugin (Antigravity Plugin + MCP Server + MCP Apps UI)**
>
> The primary Antigravity model handles architecture planning, task breakdown, code auditing, and verification, while a local MCP Server dispatches coding tasks via DeepSeek Harness (`dsh headless`) and multi-platform connectors (WorkBuddy / QwenWork / Trae / Doubao / DeepSeek Official) — supporting both **single-agent coding** and **cross-channel parallel subagents**.

## Key Features

- **Config-Driven Multi-Channel Routing**: Register routes, priorities, and model catalogs centrally in `routes/channels.json`. Prioritizes free or non-official quotas by default to avoid unintentionally consuming official API balance.
- **Cross-Channel Parallel Subagents (`deepseek_parallel`)**: Launch up to 8 concurrent subagents across different routes/models to divide modules (backend, frontend, tests, docs), with exclusive writable path constraints (`allowPaths`) and **automatic cross-subagent file conflict detection**.
- **MCP Apps Visual Sidebar / Full-Page Panel (`multimodel_panel`)**:
  - **Real-Time Multi-Account Quota Dashboard**: Live quota aggregation for WorkBuddy (desktop or headless CLI), QwenWork (cn/intl), Trae (multi-account), Doubao (zero-inference direct check), and official DeepSeek balance.
  - **Headless Model Management (`deepseek_manage_models`)**: Search and toggle candidate models from `lastCatalog` directly back into local routes without opening the desktop app.
  - **One-Click Parameter Overrides**: Toggle context window overrides (temporary overlay) and `reasoningEffort` via pill buttons, persisted per `route::model`.
  - **Connector Version Check & One-Click Update (`deepseek_connectors`)**: Query the npm registry for newer connector versions and upgrade/sync in one click.
  - **Dispatch History & Rework Resume**: Persists the latest 30 dispatch records (subagent role, duration, changed files) under `${PLUGIN_DATA}` with one-click `sessionId` autofill for rework.
- **Compatibility & Engineering Guardrails**: Dynamic future MCP protocol version negotiation, automatic fallback for unexpanded `${PLUGIN_*}` variables, Windows process-tree timeout cleanup (`taskkill /T /F`), accurate Git change detection, and automatic log/backup rotation.

## Architecture Overview

```text
Antigravity (Primary Model: Plan / Audit / Verify)  <--->  MCP Apps Panel (resources/panel.html)
                          │
                          │ JSON-RPC (stdio / postMessage)
                          ▼
                  MCP Server (server.mjs)
    ┌─────────────────┼─────────────────┬──────────────────┐
    │ deepseek_models │ deepseek_quota  │ deepseek_parallel│ deepseek_connectors
    │ deepseek_code   │ manage_models   │ sync_routes      │ multimodel_panel
    └─────────────────┴─────────────────┴──────────────────┘
                          │
                          ▼
              Worker Bridge (scripts/dsh-worker.ps1)
                          │  --profile headless --patch <route>.yml --json
                          ▼
             DeepSeek Harness CLI (dsh) + Channel Connectors
          (WorkBuddy · QwenWork · Trae · Doubao · Official API)
```

## Quick Start (Windows)

### Prerequisites

- Node.js >= 20 (24+ recommended)
- [Antigravity](https://antigravity.google) installed
- Local DeepSeek Harness (`dsh` CLI) and desired connector plugins installed

### One-Line Install

```powershell
git clone https://github.com/Biggestfive/antigravity-connect-multimodel.git
cd antigravity-connect-multimodel
.\scripts\install.ps1 -DshRoot "<path-to-deepseek-harness>" -DesktopHome "<path-to-dsh-home>"
```

After installation, restart Antigravity (or refresh MCP Servers in settings) and open the **MultiModel** panel from the sidebar `+` menu or plugin bar.

## Adding New Channels (Zero Code Changes)

- **DSH Desktop Connector Plugins**: Install and sign in to a connector plugin, then click **Sync Desktop Config** in the sidebar (calls `deepseek_sync_routes({ discover: true })`) to auto-discover, register in `routes/channels.json`, and generate route files.
- **Custom API Channels**: Add an entry to `routes/channels.json` and place the corresponding `routes/<route>.yml` file.

## Smoke Test

```powershell
npm test
# or run directly:
node scripts/smoke-test.mjs
```

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a Pull Request.

## License

[MIT](./LICENSE)
