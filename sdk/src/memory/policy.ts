import { countTokens } from '../token.js';

export function memoryPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (raw.trim() && Number.isSafeInteger(value) && value > 0) return value;
  console.warn(`[a5] invalid ${name}; using ${fallback}`);
  return fallback;
}

export function memoryUnderstandingBudget(): number {
  return memoryPositiveInt('A5_MEMORY_UNDERSTANDING_TOKEN_LIMIT', 1200);
}

export function memoryOverviewStatus(content: string, limit = memoryUnderstandingBudget()) {
  const tokens = countTokens(content);
  return {
    tokens, limit,
    trigger: Math.ceil(limit * 0.8),
    target: Math.max(0, Math.ceil(limit * 0.7) - 1),
    overLimit: tokens > limit,
    needsCompaction: tokens >= Math.ceil(limit * 0.8),
  };
}

export function isMemoryOverview(relativePath: string): boolean {
  return relativePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() === 'memory.md';
}
