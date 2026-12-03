// SSE protocol-quirk compatibility for anthropic-compatible gateways
//
// Some gateways deviate from the Anthropic SSE contract in ways the official
// SDK's stream parser treats as hard errors. This module holds narrowly-scoped,
// **opt-in** repairs applied by rewriting the response body stream before the
// SDK ever sees it — so `MessageStream` / the engine / the callbacks stay
// untouched and no SDK fork or patch is needed.
//
// Every repair here is off by default and enabled only via `llm.compat.*`.
// Nothing in this file runs unless a flag is set, so gateways that behave
// correctly (including the official Claude API) are byte-for-byte unaffected.

/** Byte offset just past the first SSE event terminator, or -1 if incomplete.
 *
 * Mirrors the SDK's own framing (`internal/decoders/line.js`): an event ends at
 * `\n\n`, `\r\r`, or `\r\n\r\n`. We must frame identically, otherwise a repair
 * could slice a chunk mid-event and corrupt the stream. */
function findEventEnd(buf: Uint8Array): number {
  const LF = 0x0a;
  const CR = 0x0d;
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === LF && buf[i + 1] === LF) return i + 2;
    if (buf[i] === CR && buf[i + 1] === CR) return i + 2;
    if (
      buf[i] === CR &&
      buf[i + 1] === LF &&
      i + 3 < buf.length &&
      buf[i + 2] === CR &&
      buf[i + 3] === LF
    ) {
      return i + 4;
    }
  }
  return -1;
}

/**
 * True when one raw SSE event block is a `message_start`.
 *
 * Checks the `event:` name *and* the `data:` payload's `type`, because gateways
 * are inconsistent about which they set. Like the SDK's `SSEDecoder`, all
 * `data:` fields in the event are collected and joined with `\n` before JSON
 * parsing; treating each physical line as standalone JSON would miss a repeated
 * event that the SDK itself successfully parses from multi-line data. Malformed
 * JSON is not an error here — we simply fall back to the `event:` line and let
 * the SDK report any real protocol problem downstream.
 *
 * Line splitting accepts all three SSE terminators (`\n`, `\r`, `\r\n`) to match
 * {@link findEventEnd}'s framing: a CR-only stream frames correctly but would
 * otherwise arrive here as one unsplittable line, so no `event:` / `data:`
 * prefix would ever match and the repair would silently no-op.
 */
function isMessageStartEvent(block: string): boolean {
  let event: string | null = null;
  const data: string[] = [];
  for (const line of block.split(/\r\n|[\r\n]/)) {
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    // SSE strips at most one optional leading space after `:`, not all
    // whitespace. Match the SDK exactly so both layers interpret data alike.
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    if (field === 'data') data.push(value);
  }
  // Repeated `event:` fields are last-writer-wins in the SDK decoder.
  if (event === 'message_start') return true;

  const payload = data.join('\n');
  // Cheap substring pre-check: skip JSON.parse for the vast majority of events
  // (deltas), which are the hot path on every stream.
  if (!payload.includes('message_start')) return false;
  try {
    const parsed: unknown = JSON.parse(payload);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { type?: unknown }).type === 'message_start'
    );
  } catch {
    return false;
  }
}

/**
 * Rewrite an SSE byte stream, dropping every `message_start` event after the
 * first (`llm.compat.duplicate_message_start`).
 *
 * Some non-conforming proxies emit `message_start` twice with identical content. The
 * SDK's accumulator throws `Unexpected event order, got message_start before
 * receiving "message_stop"` on the second one, killing the turn with a
 * non-retryable `model.invalid_response`.
 *
 * Only *repeated* `message_start` events are dropped — the first passes through,
 * so a stream that legitimately opens once is untouched. Every other event byte
 * is forwarded verbatim, on exact event boundaries.
 *
 * `onDrop` fires per dropped event so the caller can leave a diagnostic trail;
 * a silently-swallowed protocol event would be its own debugging hazard.
 */
export function dropDuplicateMessageStart(
  body: ReadableStream<Uint8Array>,
  onDrop?: (count: number) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = new Uint8Array(0);
  let seenMessageStart = false;
  let dropped = 0;

  /** Forward `block` unless it is a repeat `message_start`. */
  const emit = (block: Uint8Array, out: (chunk: Uint8Array) => void): void => {
    if (isMessageStartEvent(decoder.decode(block, { stream: false }))) {
      if (seenMessageStart) {
        dropped += 1;
        onDrop?.(dropped);
        return;
      }
      seenMessageStart = true;
    }
    out(block);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      // Loop until we actually enqueue something (or the stream ends): a pull
      // that only buffers a partial event, or that drops a duplicate, must not
      // return empty-handed or the consumer would stall.
      for (;;) {
        let enqueued = false;
        const out = (chunk: Uint8Array): void => {
          controller.enqueue(chunk);
          enqueued = true;
        };

        let end = findEventEnd(pending);
        while (end !== -1) {
          emit(pending.subarray(0, end), out);
          pending = pending.slice(end);
          end = findEventEnd(pending);
        }
        if (enqueued) return;

        const { done, value } = await reader.read();
        if (done) {
          // Trailing bytes without a terminator: forward as a final event so a
          // gateway that omits the last `\n\n` still delivers its payload.
          if (pending.length > 0) {
            emit(pending, out);
            pending = new Uint8Array(0);
          }
          controller.close();
          return;
        }
        if (value === undefined || value.length === 0) continue;
        const merged = new Uint8Array(pending.length + value.length);
        merged.set(pending);
        merged.set(value, pending.length);
        pending = merged;
      }
    },
    cancel(reason): Promise<void> {
      return reader.cancel(reason);
    },
  });
}

/** Resolved compat repairs for one client. */
export interface SseCompatOptions {
  /** Drop repeated `message_start` events (`llm.compat.duplicate_message_start`). */
  duplicateMessageStart?: boolean;
}

/** True when at least one repair is enabled — i.e. wrapping `fetch` is warranted. */
export function hasSseCompat(opts: SseCompatOptions): boolean {
  return opts.duplicateMessageStart === true;
}

/**
 * Wrap a `fetch` implementation so streaming responses pass through the enabled
 * SSE repairs.
 *
 * Non-SSE responses (JSON errors, non-streaming calls) and bodiless responses
 * are returned untouched. The caller must only install this when
 * {@link hasSseCompat} is true, so a fully-default config never even reaches
 * this code path.
 */
export function makeSseCompatFetch(
  opts: SseCompatOptions,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    const body = response.body;
    if (!body) return response;
    const contentType = response.headers.get('content-type') ?? '';
    // Media types are case-insensitive (RFC 9110 §8.3.1), so a gateway may
    // legitimately answer `Text/Event-Stream`. Comparing case-sensitively would
    // skip the rewrite and let the duplicate-event error through.
    if (!contentType.toLowerCase().includes('text/event-stream')) return response;

    let stream = body;
    if (opts.duplicateMessageStart === true) {
      stream = dropDuplicateMessageStart(stream, (count) => {
        // Not silent: a dropped protocol event should always leave a trace, in
        // case the gateway is genuinely misbehaving rather than merely quirky.
        if (count === 1) {
          console.warn(
            '[a5] llm.compat.duplicate_message_start: dropped a repeated message_start SSE event',
          );
        }
      });
    }

    // `Response` bodies are one-shot; rebuild the envelope around the rewritten
    // stream, preserving status + headers so SDK error handling is unchanged.
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
