import { AsyncLocalStorage } from 'node:async_hooks';

// One invocation's signal covers Git, lock waits and source-file commits.
const wikiGitSignal = new AsyncLocalStorage<AbortSignal | undefined>();

export function currentWikiGitSignal(): AbortSignal | undefined {
  return wikiGitSignal.getStore();
}

export function withWikiGitSignal<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  return wikiGitSignal.run(signal, operation);
}
