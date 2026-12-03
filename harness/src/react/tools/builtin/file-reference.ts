import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { FILE_CHANGES_ANNOTATION, isWorkspaceFilePath, type Annotations } from '@a5/sdk';
import type { Session } from '../../../core/session/index.js';
import type { ExistingTextTarget } from './file-mutation.js';

/** Called under the mutation lock, only after atomicWriteText commits. */
export async function committedFileAnnotations(input: {
  session: Session;
  absPath: string;
  previous: ExistingTextTarget | null;
  nextContent: string;
  reportError: (error: unknown, fields: Record<string, unknown>) => Promise<void>;
}): Promise<Annotations | undefined> {
  if (input.previous?.content === input.nextContent) return undefined;
  try {
    const [root, target] = await Promise.all([
      fs.realpath(input.session.workspace.root), fs.realpath(input.absPath),
    ]);
    const relative = path.relative(root, target).split(path.sep).join('/');
    if (!isWorkspaceFilePath(relative) || relative === '.a5' || relative.startsWith('.a5/')) return undefined;
    return { [FILE_CHANGES_ANNOTATION]: [{
      path: relative, operation: input.previous === null ? 'created' : 'modified',
    }] };
  } catch (error) {
    await input.reportError(error, { operation: 'file_reference.capture', path: input.absPath });
    return undefined;
  }
}
