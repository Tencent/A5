// Lenient runtime environment parsing. Runtime knobs should never make the
// daemon fail to start because of a typo; invalid values warn and fall back.

export { envPositiveInt } from '@a5/sdk';

/** Like envPositiveInt, but accepts zero for "disabled/immediate" controls. */
export function envNonNegativeInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    console.warn(`[a5] ignoring ${name}: expected a non-negative integer`);
    return undefined;
  }
  return n;
}

/** Parse an integer with a safety floor; invalid/undersized values fall back. */
export function envIntAtLeast(
  name: string,
  minimum: number,
): number | undefined {
  const value = envNonNegativeInt(name);
  if (value === undefined) return undefined;
  if (value < minimum) {
    console.warn(`[a5] ignoring ${name}: expected an integer >= ${minimum}`);
    return undefined;
  }
  return value;
}

export function envBool(name: string): boolean | undefined {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return undefined;
  if (raw === '1' || raw === 'true' || raw === 'yes') return true;
  if (raw === '0' || raw === 'false' || raw === 'no') return false;
  console.warn(`[a5] ignoring ${name}: expected true/false/1/0/yes/no`);
  return undefined;
}
