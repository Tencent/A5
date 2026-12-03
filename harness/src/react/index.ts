// harness/react — ReAct Engine + Tool/Skill
// Modules:
//   engine.ts            ReAct loop driver
//   system-prompt/       assembler.ts, cap.ts (3-part assembly, no tools section)
//   tools/               registry.ts, builtin/{bash,read,edit,write,skill},
//                        plugin-proxy.ts, mcp-proxy.ts
//   permission/          runtime.ts (4-tier asking)
//   skill/               index.ts, loader.ts
//   hooks/               bridge.ts (SDK PreToolUse/PostToolUse → A5 HookBus)
//   context/             manager.ts (truncate v0; compact/drop/replace v1)
//   tool-archive/        archive.ts (maybeArchive + archived file hints)
//   error/               handler.ts (retry / fallback / escalate)
export {};
