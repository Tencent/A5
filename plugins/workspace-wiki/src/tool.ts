import type { ToolDefinition } from '@a5/sdk';
import { defineTool } from '@a5/sdk/runtime';
import { withWikiGitSignal } from './git.js';
import { withWikiPublicationOperation } from './publication.js';

/** Agent tools share the cancellation propagation used by Wiki commands. */
export function defineWikiTool<TArgs, TResult>(
  definition: ToolDefinition<TArgs, TResult>,
): ToolDefinition<TArgs, TResult> {
  const handler = definition.handler;
  if (!handler) return defineTool(definition);
  return defineTool({
    ...definition,
    handler: (args, ctx) => withWikiGitSignal(ctx.abort, () => withWikiPublicationOperation(async () => {
      ctx.abort?.throwIfAborted();
      const result = await handler(args, ctx);
      ctx.abort?.throwIfAborted();
      return result;
    })),
  });
}
