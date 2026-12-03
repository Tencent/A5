// Compact, producer-owned file mutation references.
export const FILE_CHANGES_ANNOTATION = 'a5.files/v1';

export interface FileChange {
  path: string;
  operation: 'created' | 'modified';
}

/** A decoded, normalized identity, never a URL or an absolute path. */
export function isWorkspaceFilePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 &&
    !/[\\\u0000-\u001f\u007f]/.test(value) && !/^[a-z][a-z0-9+.-]*:/i.test(value) &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

/** Invalid wire/history metadata cannot create a clickable file entry. */
export function parseFileChanges(value: unknown): FileChange[] {
  if (!Array.isArray(value)) return [];
  const changes: FileChange[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || !isWorkspaceFilePath(item.path) ||
        (item.operation !== 'created' && item.operation !== 'modified')) return [];
    changes.push({ path: item.path, operation: item.operation });
  }
  return changes;
}
