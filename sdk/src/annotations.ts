// @a5/sdk/annotations — generic hidden annotation contract.

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type Annotations = Record<string, JsonValue>;

export const MAX_ANNOTATIONS_BYTES = 8 * 1024;

const ANNOTATION_NAMESPACE_SEGMENT =
  '[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?';
const ANNOTATION_NAMESPACE_RE = new RegExp(
  `^${ANNOTATION_NAMESPACE_SEGMENT}` +
    `(?:\\.${ANNOTATION_NAMESPACE_SEGMENT})+/v[1-9][0-9]*$`,
  'i',
);

/**
 * Validate and clone hidden semantic annotations.
 *
 * The returned object is detached from caller-owned state, so a queued or
 * persisted semantic item cannot have its provenance mutated after validation.
 */
export function normalizeAnnotations(
  value: unknown,
): Annotations | undefined {
  if (value === undefined) return undefined;
  assertPlainRecord(value, 'annotations');

  const seen = new WeakSet<object>();
  validateJsonRecord(value, 'annotations', seen, true);

  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(
      `annotations must be JSON-serializable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > MAX_ANNOTATIONS_BYTES) {
    throw new RangeError(
      `annotations exceed ${MAX_ANNOTATIONS_BYTES} UTF-8 bytes (${bytes})`,
    );
  }
  return JSON.parse(serialized) as Annotations;
}

function validateJsonRecord(
  value: Record<string, unknown>,
  location: string,
  seen: WeakSet<object>,
  validateNamespaceKeys: boolean,
): void {
  enterObject(value, location, seen);
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError(`${location} contains symbol keys`);
  }
  for (const [key, child] of Object.entries(value)) {
    if (validateNamespaceKeys && !ANNOTATION_NAMESPACE_RE.test(key)) {
      throw new TypeError(
        `annotation key '${key}' must be a versioned namespace such as a5.memory/v1`,
      );
    }
    validateJsonValue(child, `${location}.${key}`, seen);
  }
  seen.delete(value);
}

function validateJsonValue(
  value: unknown,
  location: string,
  seen: WeakSet<object>,
): void {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${location} contains a non-finite number`);
    }
    return;
  }
  if (Array.isArray(value)) {
    enterObject(value, location, seen);
    if (
      Object.keys(value).some(
        (key) => !/^(0|[1-9][0-9]*)$/.test(key),
      )
    ) {
      throw new TypeError(`${location} contains non-JSON array properties`);
    }
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) {
        throw new TypeError(`${location} contains a sparse array`);
      }
      validateJsonValue(value[index], `${location}[${index}]`, seen);
    }
    seen.delete(value);
    return;
  }
  if (typeof value === 'object' && value !== null) {
    assertPlainRecord(value, location);
    validateJsonRecord(value, location, seen, false);
    return;
  }
  throw new TypeError(`${location} contains a non-JSON value`);
}

function enterObject(
  value: object,
  location: string,
  seen: WeakSet<object>,
): void {
  if (seen.has(value)) {
    throw new TypeError(`${location} contains a cycle`);
  }
  seen.add(value);
}

function assertPlainRecord(
  value: unknown,
  location: string,
): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${location} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${location} must not contain class instances`);
  }
}
