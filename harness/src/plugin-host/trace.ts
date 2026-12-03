import {
  childOf,
  currentTrace,
  type TraceContext,
} from '../core/logging/tracer.js';
import { shortId } from '../shared/ids.js';

/**
 * Create a downstream IPC/log span without severing the active request trace.
 * Plugin callbacks run inside pluginHost's `withTrace`, while lifecycle work
 * outside a request falls back to a fresh standalone trace.
  */
export function currentChildTrace(): TraceContext {
  const parent = currentTrace();
  return parent
    ? childOf(parent)
    : { trace_id: shortId(), span_id: shortId() };
}
