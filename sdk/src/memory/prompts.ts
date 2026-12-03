export function memoryBudgetError(tokens: number, limit: number): string {
  return `MEMORY.md contains ${tokens} estimated tokens; the limit is ${limit}. The existing file was preserved. Shorten the overview or save details in atomic memories before retrying.`;
}

export const MEMORY_STALE_OVERVIEW = 'MEMORY.md changed since it was read. Read it again before saving the revised overview.';
export const MEMORY_LIFECYCLE_CONFLICT = 'Memory changed during lifecycle maintenance; retry with its current content.';

export const MEMORY_INVALID_ARCHIVE_ID = 'Invalid memory archive id';

export const MEMORY_INVALID_LIFECYCLE_SCHEMA = 'Invalid memory lifecycle schema';

export const MEMORY_INVALID_LIFECYCLE_RECORD = 'Invalid memory lifecycle record';

export const MEMORY_DUPLICATE_ACTIVE_MEMORY_PATH = 'Duplicate active memory path';

export const MEMORY_INVALID_MAINTENANCE_STATE = 'Invalid memory maintenance state';

export const MEMORY_INVALID_READ_LEASES = 'Invalid memory read leases';

export const MEMORY_PATH_IS_NOT_A_REGULAR_FILE = 'Memory path is not a regular file';

export const MEMORY_INVALID_RECOVERY_JOURNAL = 'Invalid memory recovery journal';

export const MEMORY_INVALID_JOURNAL_SOURCE = 'Invalid memory journal source';

export const MEMORY_INVALID_ARCHIVE_TRANSITION = 'Invalid archive transition';

export const MEMORY_INVALID_RELOCATION_TRANSITION = 'Invalid memory relocation transition';

export const MEMORY_INVALID_DELETE_TRANSITION = 'Invalid memory delete transition';

export const MEMORY_INVALID_COMPACTION_RECOVERY_CANDIDATE = 'Invalid compaction recovery candidate';

export const MEMORY_MISSING_OVERVIEW_RECOVERY_COPY = 'Missing overview recovery copy';

export const MEMORY_MISSING_MEMORY_TRANSACTION_SOURCE = 'Missing memory transaction source';

export const MEMORY_ARCHIVED_MEMORY_NOT_FOUND = 'Archived memory not found';

export const MEMORY_ARCHIVED_MEMORY_INTEGRITY_MISMATCH = 'Archived memory integrity mismatch';

export const MEMORY_INVALID_MOVE = 'Invalid memory move';

export const MEMORY_INVALID_RETENTION_POLICY = 'Invalid memory retention policy';

export const MEMORY_EXPIRY_MUST_BE_FUTURE = 'Memory expiry must be in the future. Choose today or a later date and save again.';

export const MEMORY_PROTECTED_MEMORY_CANNOT_EXPIRE = 'Protected memory cannot expire';

export const MEMORY_RESTORE_TARGET_UNAVAILABLE = 'Memory restore target unavailable';

export const MEMORY_TRANSACTION_CANCELLATION_CLEANUP_FAILED = 'Cancelled memory transaction cleanup failed';
