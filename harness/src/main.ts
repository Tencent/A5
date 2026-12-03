#!/usr/bin/env node
// A5 harness daemon entry point.

import { startDaemon } from './core/daemon/lifecycle.js';
import {
  packageRootFromMain,
  resolveProductVersion,
} from './core/runtime/version.js';

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    throw new Error(
      'a5 no longer accepts subcommands; run it without arguments to start the daemon',
    );
  }

  const agentVersion = resolveProductVersion(
    packageRootFromMain(import.meta.url),
  );
  const handle = await startDaemon({ agentVersion });
  const llm = handle.services.config?.llm;
  if (llm) {
    console.log(`[a5 daemon] LLM: ${llm.model} via ${llm.endpoint}`);
  } else {
    console.warn(
      `[a5 daemon] bootstrap mode (${handle.services.configReadiness.state}); ` +
        'configure ~/.config/a5/config.json before starting Agent work',
    );
  }
  console.log(
    `[a5 daemon] listening on ${handle.discovery.endpoint} (pid=${handle.discovery.pid})`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
