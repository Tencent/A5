// harness/plugin-host — child process logic
// Modules:
//   main.ts (this dir's entry, forked by core/plugin-host/spawner.ts)
//   ipc/server.ts (host/* handlers)
//   ipc/client.ts (main/* requests)
//   loader/manifest.ts, loader/importer.ts (ESM dynamic import of plugin default register())
//   registry.ts (active plugins / component index)
//   hook-executor/runner.ts (single-hook execution with timeout)
//   tool-dispatcher.ts (plugin tool routing)
//   source-mux/multiplexer.ts (SourceMultiplexer: source.subscribe → main/emit_source_event)
//   runtime/define.ts, runtime/spawn.ts, runtime/als.ts
export {};
