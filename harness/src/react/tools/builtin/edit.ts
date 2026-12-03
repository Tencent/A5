import { type ToolResult } from '@a5/sdk';
import type { BuiltinTool } from '../types.js';
import { EDIT_TOOL } from '../../../prompts.js';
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

interface EditArgs {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

interface EditResult {
  path: string;
  replacements: number;
  bytes_written: number;
}

export const edit: BuiltinTool<EditArgs, EditResult> = {
  name: 'edit',
  ...EDIT_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    let absPath: string | undefined;
    try {
      if (
        typeof args.old_string !== 'string' ||
        typeof args.new_string !== 'string' ||
        (args.replace_all !== undefined && typeof args.replace_all !== 'boolean')
      ) {
        throw new FileMutationFailure('invalid_arguments');
      }
      absPath = resolveFileToolPath(ctx.session, args.path);
      if (args.old_string.length === 0) {
        throw new FileMutationFailure('empty_old_string');
      }
      if (args.old_string === args.new_string) {
        throw new FileMutationFailure('identical_strings');
      }

      return await withFileMutationLock(absPath, async () => {
        const target = await loadTextTargetForMutation(
          ctx.session,
          absPath!,
          false,
        );
        if (target === null) throw new FileMutationFailure('not_found');

        const occurrences = countOccurrences(target.content, args.old_string);
        if (occurrences === 0) throw new FileMutationFailure('no_match');
        if (occurrences > 1 && args.replace_all !== true) {
          throw new FileMutationFailure('multiple_matches', { occurrences });
        }

        const replacements = args.replace_all === true ? occurrences : 1;
        const next = replaceExact(
          target.content,
          args.old_string,
          args.new_string,
          args.replace_all === true,
        );
        const bytesWritten = await atomicWriteText(
          ctx.session,
          absPath!,
          next,
          target,
          ctx.abort,
        );
        const mutation = {
          session: ctx.session,
          turnId: ctx.turnId,
          absPath: absPath!,
          previous: target,
          nextContent: next,
          reportError: ctx.logError,
        };
        const annotations = await committedFileAnnotations(mutation);
        await recordFileUndoMutation(mutation);
        return {
          type: 'ok',
          ...(annotations ? { annotations } : {}),
          content: {
            path: args.path,
            replacements,
            bytes_written: bytesWritten,
          } satisfies EditResult,
        };
      }, ctx.abort);
    } catch (error) {
      if (!(error instanceof FileMutationFailure)) throw error;
      return {
        type: 'error',
        error: toFileToolError(error, {
          tool: 'edit',
          path: typeof args.path === 'string' ? args.path : '',
          ...(absPath ? { resolved: absPath } : {}),
        }),
      };
    }
  },
};

function countOccurrences(content: string, needle: string): number {
  let count = 0;
  let cursor = 0;
  while (true) {
    const index = content.indexOf(needle, cursor);
    if (index === -1) return count;
    count += 1;
    cursor = index + needle.length;
  }
}

function replaceExact(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  let cursor = 0;
  let result = '';
  while (true) {
    const index = content.indexOf(oldString, cursor);
    if (index === -1) return result + content.slice(cursor);
    result += content.slice(cursor, index) + newString;
    cursor = index + oldString.length;
    if (!replaceAll) return result + content.slice(cursor);
  }
}
