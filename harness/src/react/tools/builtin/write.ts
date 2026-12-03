import { type ToolResult } from '@a5/sdk';
import type { BuiltinTool } from '../types.js';
import { WRITE_TOOL } from '../../../prompts.js';
import {
  atomicWriteText,
  FileMutationFailure,
  loadTextTargetForMutation,
  resolveFileToolPath,
  toFileToolError,
  withFileMutationLock,
} from './file-mutation.js';
import { recordFileUndoMutation } from './file-undo.js';
import { committedFileAnnotations } from './file-reference.js';

interface WriteArgs {
  path: string;
  content: string;
}

interface WriteResult {
  path: string;
  created: boolean;
  bytes_written: number;
}

export const write: BuiltinTool<WriteArgs, WriteResult> = {
  name: 'write',
  ...WRITE_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    let absPath: string | undefined;
    try {
      if (typeof args.content !== 'string') {
        throw new FileMutationFailure('invalid_arguments');
      }
      absPath = resolveFileToolPath(ctx.session, args.path);
      return await withFileMutationLock(absPath, async () => {
        const target = await loadTextTargetForMutation(
          ctx.session,
          absPath!,
          true,
        );
        const bytesWritten = await atomicWriteText(
          ctx.session,
          absPath!,
          args.content,
          target,
          ctx.abort,
        );
        const mutation = {
          session: ctx.session,
          turnId: ctx.turnId,
          absPath: absPath!,
          previous: target,
          nextContent: args.content,
          reportError: ctx.logError,
        };
        const annotations = await committedFileAnnotations(mutation);
        await recordFileUndoMutation(mutation);
        return {
          type: 'ok',
          ...(annotations ? { annotations } : {}),
          content: {
            path: args.path,
            created: target === null,
            bytes_written: bytesWritten,
          } satisfies WriteResult,
        };
      }, ctx.abort);
    } catch (error) {
      if (!(error instanceof FileMutationFailure)) throw error;
      return {
        type: 'error',
        error: toFileToolError(error, {
          tool: 'write',
          path: typeof args.path === 'string' ? args.path : '',
          ...(absPath ? { resolved: absPath } : {}),
        }),
      };
    }
  },
};
