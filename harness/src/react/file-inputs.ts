// Explicit user file input, shared by ordinary prompts and steering.
import * as path from 'node:path';
import type { ToolResult } from '@a5/sdk';
import type { Session, UserInputSnapshot } from '../core/session/index.js';
import { readFile } from './tools/builtin/read.js';
import { maybeArchive } from './tool-archive/archive.js';
import { prefixedId } from '../shared/ids.js';
import { FILE_INPUT_INVALID_METADATA, renderFileInputsPrompt } from '../prompts.js';
import { acceptReadSnapshot } from './tools/builtin/file-mutation.js';

type FileInput = NonNullable<UserInputSnapshot['file_inputs']>[number];

export async function prepareFileInputs(input: {
  session: Session;
  text: string;
  context?: unknown;
  abort?: AbortSignal;
  logError: (error: unknown, fields?: Record<string, unknown>) => Promise<void>;
}): Promise<{ text: string; fileInputs: FileInput[] }> {
  const context = input.context as { attachments?: unknown } | undefined;
  if (!Array.isArray(context?.attachments) || context.attachments.length === 0) {
    return { text: input.text, fileInputs: [] };
  }
  const fileInputs: FileInput[] = [];
  for (const value of context.attachments) {
    input.abort?.throwIfAborted();
    if (!value || typeof value !== 'object') throw new Error(FILE_INPUT_INVALID_METADATA);
    const attachment = value as { path?: unknown; mode?: unknown; size?: unknown; revision?: unknown };
    if (typeof attachment.path !== 'string' || attachment.path.includes('\0') || !Number.isSafeInteger(attachment.size) || (attachment.size as number) < 0 ||
        typeof attachment.revision !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(attachment.revision) ||
        (attachment.mode !== undefined && attachment.mode !== 'temporary') ||
        (attachment.mode === 'temporary' ? !path.isAbsolute(attachment.path) :
          path.isAbsolute(attachment.path) || attachment.path.includes('\\') ||
          attachment.path.split('/').some(segment => !segment || segment === '.' || segment === '..') || attachment.path.startsWith('.a5/'))) {
      throw new Error(FILE_INPUT_INVALID_METADATA);
    }
    const resolved = path.resolve(input.session.workspace.root, attachment.path);
    let readSnapshot: FileInput['read_snapshot'];
    let originalErrorLogged = false;
    let result: ToolResult = await readFile({
      path: attachment.path,
      expected_file: { size: attachment.size as number, revision: attachment.revision },
    }, {
      session: input.session,
      abort: input.abort,
    }, {
      recordSnapshot: false,
      onTextRead: (path) => { readSnapshot = { path, revision: attachment.revision as string }; },
      onReadError: async (error) => {
        await input.logError(error, { operation: 'file_input_read', path: resolved });
        originalErrorLogged = true;
      },
    });
    input.abort?.throwIfAborted();
    if (result.type === 'error' && !originalErrorLogged) {
      await input.logError(result.error, { operation: 'file_input_read', path: resolved });
    }
    result = await maybeArchive({ session: input.session, toolName: 'read', toolUseId: prefixedId('file-input'), result });
    input.abort?.throwIfAborted();
    fileInputs.push({ path: resolved, result, ...(readSnapshot ? { read_snapshot: readSnapshot } : {}) });
  }
  return { text: renderFileInputsPrompt(input.text, fileInputs), fileInputs };
}

export function acceptFileInputSnapshots(session: Session, inputs: readonly FileInput[]): void {
  for (const input of inputs) {
    if (input.read_snapshot) acceptReadSnapshot(session, input.read_snapshot.path, input.read_snapshot.revision);
  }
}
