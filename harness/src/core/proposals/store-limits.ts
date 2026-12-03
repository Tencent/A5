import { envPositiveInt } from '../../shared/env.js';

const DEFAULTS = {
  recordBytes: 1024 * 1024,
  pageBytes: 4 * 1024 * 1024,
  pageRows: 100,
  mutationRows: 256,
  mutationBytes: 8 * 1024 * 1024,
  queueBytes: 8 * 1024 * 1024,
  searchTimeoutMs: 5000,
  cacheKib: 4096,
  busyMs: 50,
  checkpointPages: 1000,
  operationConcurrency: 4,
};

export function proposalStoreLimits() {
  const limits = {
    recordBytes:
      envPositiveInt('A5_PROPOSAL_STORE_RECORD_MAX_BYTES') ??
      DEFAULTS.recordBytes,
    pageBytes:
      envPositiveInt('A5_PROPOSAL_STORE_PAGE_BYTES') ?? DEFAULTS.pageBytes,
    pageRows:
      envPositiveInt('A5_PROPOSAL_STORE_PAGE_ROWS') ?? DEFAULTS.pageRows,
    mutationRows:
      envPositiveInt('A5_PROPOSAL_STORE_MUTATION_ROWS') ??
      DEFAULTS.mutationRows,
    mutationBytes:
      envPositiveInt('A5_PROPOSAL_STORE_MUTATION_BYTES') ??
      DEFAULTS.mutationBytes,
    queueBytes:
      envPositiveInt('A5_PROPOSAL_STORE_QUEUE_BYTES') ?? DEFAULTS.queueBytes,
    searchTimeoutMs:
      envPositiveInt('A5_PROPOSAL_HISTORY_SEARCH_TIMEOUT_MS') ??
      DEFAULTS.searchTimeoutMs,
    cacheKib:
      envPositiveInt('A5_PROPOSAL_SQLITE_CACHE_KIB') ?? DEFAULTS.cacheKib,
    busyMs:
      envPositiveInt('A5_PROPOSAL_SQLITE_BUSY_TIMEOUT_MS') ?? DEFAULTS.busyMs,
    operationConcurrency:
      envPositiveInt('A5_PROPOSAL_STORE_READ_CONCURRENCY') ??
      DEFAULTS.operationConcurrency,
    checkpointPages:
      envPositiveInt('A5_PROPOSAL_SQLITE_WAL_CHECKPOINT_PAGES') ??
      DEFAULTS.checkpointPages,
  };
  if (
    Object.values(limits).some((value) => !Number.isSafeInteger(value)) ||
    limits.pageBytes < limits.recordBytes * 2 + 4096 ||
    limits.mutationBytes < limits.recordBytes * 2 ||
    limits.queueBytes < limits.recordBytes + 256
  ) {
    console.warn('[a5] incompatible Proposal storage budgets; using defaults');
    return { ...DEFAULTS };
  }
  return limits;
}
