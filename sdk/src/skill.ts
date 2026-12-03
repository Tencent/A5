// @a5/sdk/skill — (skill layer)
// Skills are markdown wrappers loaded on demand via the `skill` builtin tool.
// Manifest carries only the index entry; SKILL.md body is read at call time.

export interface SkillManifest {
  /** Globally unique skill name (no namespace required; conventions:
   *  - `deep-research` (harness)
   *  - `<source>:<skill>` (source-bound, when tools are insufficient)
   *  - `<plugin>:<skill>` (plugin-provided, v1+) */
  name: string;
  /** One-line summary for the system prompt skill index. */
  description: string;
  /** Absolute path to SKILL.md, loaded by the `skill` builtin tool. */
  path: string;
  /** `shared` is the read-only ~/.agents/skills catalogue. */
  source: 'harness' | 'shared' | 'plugin' | 'source_type';
  /** Owner plugin or source type name (e.g. `memory`, `localfs`). */
  owner?: string;
}
