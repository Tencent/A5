import type { SourceContract } from '@a5/sdk';
import type { AciSourceDefinition, AciSourceOptions } from './definition.js';
import { LOCALFS_SOURCE_DEFINITION } from './localfs/source.js';
import { WEBPAGE_SOURCE_DEFINITION } from './webpage/source.js';

export type AciSourceFactory = (workspaceRoot: string, options?: AciSourceOptions) => SourceContract;

export const ACI_SOURCE_DEFINITIONS: readonly AciSourceDefinition[] = [
  LOCALFS_SOURCE_DEFINITION,
  WEBPAGE_SOURCE_DEFINITION,
];

export const ACI_SOURCE_FACTORIES: readonly AciSourceFactory[] =
  ACI_SOURCE_DEFINITIONS.map((definition) => (
    (workspaceRoot, options) => definition.create(workspaceRoot, options) as SourceContract
  ));

export function createAciSources(workspaceRoot: string, options?: AciSourceOptions): SourceContract[] {
  return ACI_SOURCE_FACTORIES.map((factory) => factory(workspaceRoot, options));
}

export * from './definition.js';
export * from './localfs/source.js';
export * from './webpage/source.js';
