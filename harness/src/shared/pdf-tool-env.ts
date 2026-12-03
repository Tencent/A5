import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * PDF reads onboarding use the same executable search.
 * Desktop-launched Apps can lack local installation directories in PATH, even
 * when Poppler is installed. Append known prefixes only for the PDF child; keep
 * inherited PATH precedence and avoid running user shell startup scripts.
 */
export function pdfToolEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.platform === 'darwin' || process.platform === 'linux') {
    // Preserve Node's Unix search default when PATH was not inherited.
    const entries = (env.PATH ?? '/usr/bin:/bin').split(':');
    const prefixes = process.platform === 'darwin'
      ? ['/opt/homebrew/bin', '/usr/local/bin']
      : ['/usr/local/bin'];
    env.PATH = [...new Set([...entries, ...prefixes, join(homedir(), '.local', 'bin')])].join(':');
  }
  return env;
}
