import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

const MUTATION_TEMP_BASENAME =
  /^\.[^/]+\.a5-[1-9]\d*-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

export function createFileMutationTempPath(targetPath: string): string {
  const basename = `.${path.basename(targetPath)}.a5-${process.pid}-${randomUUID()}.tmp`;
  return path.join(path.dirname(targetPath), basename);
}

export function isFileMutationTempBasename(basename: string): boolean {
  return path.basename(basename) === basename && MUTATION_TEMP_BASENAME.test(basename);
}
