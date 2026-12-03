// `bash` builtin tool (table of builtins).
//
// Executes in the user's login + interactive shell. stdout and stderr
// are buffered and returned alongside the exit code; the archive layer (Phase
// 4.3) decides what to truncate.
//
// Startup files share the command's timeout and cancellation process group.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { userInfo } from 'node:os';
import { basename, isAbsolute, resolve as resolvePath } from 'node:path';
import { A5ErrorCode, type ToolResult } from '@a5/sdk';
import type { BuiltinTool } from '../types.js';
import { BASH_TOOL, renderBashExecutionError, BASH_INVALID_SHELL, BASH_CANCELLATION_FAILED } from '../../../prompts.js';
import { envPositiveInt } from '../../../shared/env.js';

interface BashArgs {
  command: string;
  /** Wall-clock cap. Default 120s; ReAct loop applies its own cap on top. */
  timeout_ms?: number;
  /** Working directory; defaults to workspace root resolved by the harness. */
  cwd?: string;
}

interface BashResult {
  stdout: string;
  stderr: string;
  exit_code: number | null;
  /** Set when the run was killed by abort or timeout. */
  signal?: NodeJS.Signals | null;
  truncated?: boolean;
}

export const DEFAULT_BASH_TIMEOUT_MS = 120_000;

export function resolveBashTimeoutMs(): number {
  return envPositiveInt('A5_BASH_TIMEOUT_MS') ?? DEFAULT_BASH_TIMEOUT_MS;
}

function resolveShell(): string {
  // SHELL is normally inherited from the user's terminal. Finder/launchd may
  // omit it, in which case libuv reads the account's configured login shell.
  const configured = process.env.SHELL || userInfo().shell || '/bin/sh';
  if (!isAbsolute(configured)) throw new Error(BASH_INVALID_SHELL);
  return configured;
}

export const bash: BuiltinTool<BashArgs, BashResult> = {
  name: 'bash',
  ...BASH_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    ctx.abort?.throwIfAborted();
    const timeoutMs = args.timeout_ms ?? resolveBashTimeoutMs();
    // Default cwd to the session's workspace root, NOT the daemon's
    // `process.cwd()`. If the model passes an explicit `args.cwd` it wins
    // (caller knows best for sub-tree commands).
    const cwd = args.cwd ?? ctx.session.workspace.root;
    let shell: string | undefined;
    try {
      const shellPath = resolveShell();
      shell = shellPath;
      // Bash resets monitor mode when it initializes an interactive shell,
      // even with +m on argv. Turn it off after its startup files as well.
      const shellName = basename(shellPath);
      const cShell = ['csh', 'tcsh'].includes(shellName);
      // Startup files may cd away. Pass the requested path through the child
      // environment, never shell source (csh has different quoting rules).
      const restoreCwd = cShell
        ? 'cd "$A5_BASH_WORKING_DIRECTORY"\nif ( $status != 0 ) exit 1\n'
        : 'cd -- "$A5_BASH_WORKING_DIRECTORY" || exit\n';
      const command = `${['bash', 'sh', 'ksh'].includes(shellName) ? 'set +m\n' : ''}${restoreCwd}${args.command}`;
      // csh/tcsh select login mode through argv[0]; -l cannot be combined
      // with -i/-c. This also reads their normal rc and.login files.
      const shellArgs = cShell ? ['-i', '-q'] : ['-l', '-i'];
      // +m is a Bourne/zsh option, not a universal shell flag (e.g. fish).
      if (['bash', 'sh', 'zsh', 'ksh'].includes(shellName)) shellArgs.push('+m');
      shellArgs.push('-c', command);
      return await new Promise<ToolResult>((resolve, reject) => {
        const child: ChildProcess = spawn(shellPath, shellArgs, {
          cwd,
          env: { ...process.env, A5_BASH_WORKING_DIRECTORY: resolvePath(cwd) },
          ...(cShell ? { argv0: `-${shellName}` } : {}),
          // A separate session prevents an interactive shell from attaching to
          // the daemon's terminal. +m disables job control so normal descendants
          // stay in this group and Stop can kill them along with the shell.
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let stopping = false;
        const killGroup = (): void => {
          if (!child.pid) return;
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        };
        const stopFailed = (error: unknown): void => {
          try { killGroup(); }
          catch (killError) { error = new AggregateError([error, killError], BASH_CANCELLATION_FAILED); }
          cleanup();
          reject(error);
        };
        const onAbort = (): void => {
          if (!child.pid || stopping) return;
          stopping = true;
          if (cShell) {
            // csh's -q keeps foreground jobs in the group, but its background
            // jobs still create groups. Take one native parent snapshot while
            // the shell is alive; no polling loop or persistent process index.
            try {
              process.kill(-child.pid, 'SIGSTOP');
              execFile('/bin/ps', ['-axo', 'pid=,ppid='], { timeout: timeoutMs }, (error, output) => {
                try {
                  if (error) throw error;
                  const parents = output.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
                  const descendants = new Set<number>([child.pid!]);
                  let added = true;
                  while (added) {
                    added = false;
                    for (const [pid, parent] of parents) {
                      if (pid && parent && descendants.has(parent) && !descendants.has(pid)) {
                        descendants.add(pid);
                        added = true;
                      }
                    }
                  }
                  killGroup();
                  for (const pid of descendants) {
                    if (pid === child.pid) continue;
                    try { process.kill(pid, 'SIGKILL'); }
                    catch (killError) { if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') throw killError; }
                  }
                } catch (stopError) {
                  stopFailed(stopError);
                }
              });
            } catch (error) {
              stopFailed(error);
            }
          } else {
            try { killGroup(); }
            catch (error) {
              cleanup();
              reject(error);
            }
          }
        };
        ctx.abort?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(onAbort, timeoutMs);
        const cleanup = (): void => {
          clearTimeout(timer);
          ctx.abort?.removeEventListener('abort', onAbort);
        };

        child.stdout!.setEncoding('utf8');
        child.stdout!.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr!.setEncoding('utf8');
        child.stderr!.on('data', (chunk) => {
          stderr += chunk;
        });

        child.once('error', (err) => {
          cleanup();
          reject(err);
        });

        child.once('close', (code, signal) => {
          cleanup();
          resolve({
            type: 'ok',
            content: {
              stdout,
              stderr,
              exit_code: code,
              signal: signal ?? null,
            } satisfies BashResult,
          });
        });
        // Abort may have arrived while resolving/spawning the shell.
        if (ctx.abort?.aborted) onAbort();
      });
    } catch (error) {
      await ctx.logError(error, { operation: 'bash.execute' });
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: false,
          message: renderBashExecutionError(error instanceof Error ? error.message : String(error)),
          details: {
            command: args.command,
            ...(shell ? { shell } : {}),
            ...(error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string'
              ? { code: (error as NodeJS.ErrnoException).code } : {}),
          },
        },
      };
    }
  },
};
