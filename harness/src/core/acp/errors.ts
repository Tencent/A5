import { RequestError } from '@agentclientprotocol/sdk';
import {
  truncateCauseChain,
  type A5Error,
} from '@a5/sdk';

/** All A5 business errors share one JSON-RPC integer code. */
export const A5_JSON_RPC_ERROR_CODE = -32100;

export function toA5RequestError(error: A5Error): RequestError {
  const a5Error = truncateCauseChain(error);
  return new RequestError(
    A5_JSON_RPC_ERROR_CODE,
    a5Error.message,
    a5Error,
  );
}
