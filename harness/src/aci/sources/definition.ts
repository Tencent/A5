import type { SourceContract } from '@a5/sdk';

export interface AciSourceOptions {
  reportError?: (sourceType: string, error: unknown) => void;
}

export interface AciSourceDefinition<TEntity = unknown> {
  type: string;
  create(workspaceRoot: string, options?: AciSourceOptions): SourceContract<TEntity>;
}
