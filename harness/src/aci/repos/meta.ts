// meta table — schema_version + per-source last_seq watermarks.

import type { DatabaseSync } from 'node:sqlite';

const LAST_SEQ_PREFIX = 'last_seq_';

export class MetaRepo {
  constructor(private readonly db: DatabaseSync) {}

  get(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  set(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  getSeq(sourceType: string): number | null {
    const v = this.get(LAST_SEQ_PREFIX + sourceType);
    if (v === null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  setSeq(sourceType: string, seq: number): void {
    this.set(LAST_SEQ_PREFIX + sourceType, String(seq));
  }
}
