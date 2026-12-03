# A5

**A5** stands for **A**lw**a**ys-on Pro**a**ctive **A**ssist**a**nt — a long-running, context-aware, proactive personal agent runtime.

This repository showcases the core harness implementation.

## Repository Layout

```text
.
├── harness/                 # Core daemon and runtime (@a5/harness)
│   └── src/
│       ├── main.ts          # Process entry point
│       ├── core/            # Daemon lifecycle, ACP server, workspaces, sessions, permissions, scheduler, proposals, PluginHost bridge
│       ├── react/           # ReAct loop, context pipeline, LLM clients, and built-in tools
│       ├── aci/             # Agent Context Index (node:sqlite-backed workspace context & semantic tree)
│       ├── mcp/             # MCP client manager and OAuth runtime
│       ├── skills/          # Skills discovery and loading
│       └── plugin-host/     # Isolated plugin host child process
├── sdk/                     # Shared types, hook/tool author APIs, and IPC contracts (@a5/sdk)
├── llm-adapter/             # In-process LLM protocol adapters (e.g. Anthropic SDK -> OpenAI Chat Completions)
└── plugins/                 # Five built-in plugins
    ├── memory/              # Workspace- and user-level long-term memory & lifecycle maintenance
    ├── diff-engine/         # Change summaries, real-time steering, and proposal evidence
    ├── autodream/           # Periodic memory and semantic index maintenance
    ├── workspace-wiki/      # Git-backed workspace knowledge base (Wiki)
    └── clock/               # Cross-midnight current-date context injection
```

## Core Runtime Architecture

```text
ACP Client (TCP / NDJSON)
        │
        ▼
┌────────────────────────────────────────────────────────────────────┐
│ a5 daemon (harness/src/main.ts -> core/daemon/lifecycle.ts)        │
│                                                                    │
│  ACP Server (core/acp/) ──▶ HarnessServices (core/services.ts)     │
│                               ├── Session / Run / Subagent         │
│                               ├── ReAct Engine (react/engine.ts)   │
│                               │     ├── System Prompt & Context    │
│                               │     ├── LLM Client / llm-adapter   │
│                               │     └── Builtin / MCP / Plugin Tool│
│                               ├── PermissionManager (layered rules)│
│                               ├── ACI Store (node:sqlite)          │
│                               ├── Scheduler & Proposal Engine      │
│                               └── PluginHostBridge (IPC)           │
└───────────────────────────────────────┬────────────────────────────┘
                                        │ fork + JSON-RPC IPC (per workspace)
                                        ▼
                            ┌───────────────────────┐
                            │ plugin-host process   │
                            │ memory / diff-engine  │
                            │ autodream / wiki /    │
                            │ clock                 │
                            └───────────────────────┘
```

### 1. Startup, Discovery, and Lifecycle

`harness/src/main.ts` invokes `startDaemon()` (`core/daemon/lifecycle.ts`):

1. Inspects `$XDG_CONFIG_HOME/a5/config.json` (default `~/.config/a5/config.json`, required mode `0600`):
   - Valid config: boots in `full` mode and restores previously active workspaces in the background.
   - Missing or invalid config: boots in `bootstrap` mode, exposing only configuration inspection and update endpoints.
2. Acquires a single-instance PID lock (`core/daemon/pid-lock.ts`) and initializes process-level `HarnessServices`.
3. Starts the ACP TCP server on `127.0.0.1:0` (`core/acp/server.ts`).
4. Atomically writes `~/.config/a5/harness.json` (`endpoint`, `token`, `pid`, `runtime_mode`, etc.) for client discovery.
5. Installs signal handlers and a crash guard (`core/daemon/process-guard.ts`):
   - On `SIGINT`/`SIGTERM`, freezes new admission, drains active runs within a bounded shutdown budget, closes services, and removes `harness.json` and the PID lock.
   - On uncaught fatal errors, attempts to respawn reusing the previous port and token with built-in crash-loop protection.

### 2. ACP Server Interface

`core/acp/agent.ts` serves clients over TCP NDJSON streams via `@agentclientprotocol/sdk`:

- **Standard ACP methods**: `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`.
- **A5 extension methods (`_a5/*`)**: workspace management, session history/rewriting, ACI browsing/resolution, permissions, proactive proposals, memory browsing, Wiki operations, scheduled tasks, sub-agents, and config updates.

### 3. ReAct Loop and Tool Execution

When a user prompt enters `react/engine.ts`:

1. **Prompt & context assembly**: combines the base system prompt, workspace state, skills index, and plugin contributions, then runs the context pipeline to enforce token budgets and Summary Compact.
2. **Model transport**: speaks the Anthropic Messages protocol natively; when configured with `openai_chat_completions`, `@a5/llm-adapter` translates requests and SSE streams in-process.
3. **Permissions & tool dispatch**: every tool invocation passes through the layered `PermissionManager` before routing to:
   - Built-in tools: `read`, `edit`, `write`, `bash`, `web_search`, `web_fetch`, `skill`, `request_user_input`, `scheduled_task`, `aci_*`, `subagent_*`.
   - MCP tools: loaded from `~/.a5/mcp.json` and `<workspace>/.a5/mcp.json`.
   - Plugin tools: forwarded over IPC to the workspace's `plugin-host`.
4. **Session persistence**: turns, tool calls, and annotations are persisted per workspace under `<workspace>/.a5/`.

### 4. Proactive Runtime, ACI, and Isolated Plugin Host

- **ACI (Agent Context Index)**: uses Node's built-in `node:sqlite` to maintain a per-workspace index of local files and cached web pages plus a semantic hierarchy, governed by `.a5ignore` and built-in ignore defaults.
- **Isolated Plugin Host**: for each open workspace, `PluginHostBridge` forks a dedicated `harness/dist/plugin-host/main.js` child process that runs built-in plugins and communicates with the core over JSON-RPC IPC for hooks (`HookBus`), tools, and autonomous runs.
- **Scheduler & Execution Pool**: `SchedulerService`, `ProposalEngine`, and `AgentExecutionService` coordinate scheduled tasks, sub-agents, Autodream maintenance, and proactive proposals with concurrency limits and priority lanes so background work does not block interactive turns.


![Tencent Hunyuan](hy-logo.png)