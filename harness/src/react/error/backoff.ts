// Keep the historical harness import path while all packages share one policy.
export { computeBackoffDelay } from '@a5/sdk';
export type { BackoffParams } from '@a5/sdk';

/** 解析 Retry-After 头（秒数或 HTTP-date）→ 毫秒；解析失败返回 null。 */
export function parseRetryAfterMs(headers: unknown, now: number = Date.now()): number | null {
  let v: string | null = null;
  if (headers && typeof (headers as Headers).get === 'function') {
    v = (headers as Headers).get('retry-after');
  } else if (headers && typeof headers === 'object') {
    v = (headers as Record<string, string>)['retry-after'] ?? null;
  }
  if (!v) return null;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(v);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return null;
}
