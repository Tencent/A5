// harness/aci — ACI database + built-in sources
// Modules:
//   db/connection.ts (node:sqlite singleton, main process)
//   db/migrations/, db/schema.sql
//   repos/context.ts, mentioned.ts, semantic.ts
//   structured builtin tools + pluginHost IPC handlers
//   api/events.ts (emit workspace.aci_node.*)
//   sources/<source>/source.ts
//     NOTE: sources are exported here, started in pluginHost SourceMultiplexer
export {};
