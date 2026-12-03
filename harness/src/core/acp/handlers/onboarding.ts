// Pre-activation workspace review and transient model discovery.
import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { HarnessServices } from '../../services.js';
import { IngestionIgnoreRules, expandA5IgnoreSource } from '../../../shared/ingestion-ignore.js';
import { envPositiveInt } from '../../../shared/env.js';
import { createFileMutationTempPath } from '../../../shared/file-mutation-temp.js';
import { pdfToolEnv } from '../../../shared/pdf-tool-env.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function rootPath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Choose a workspace folder.');
  return path.resolve(value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);
}
async function inactive(services: HarnessServices, root: string) {
  for (const ws of await services.workspaces.listRegistered()) {
    if (ws.state !== 'active') continue;
    const existing = await fs.realpath(ws.root).catch(() => ws.root);
    if (root === existing || root.startsWith(existing + path.sep) || existing.startsWith(root + path.sep)) {
      throw new Error('This folder overlaps an active workspace. Choose a separate folder to review before analysis.');
    }
  }
}
async function ignoreSource(root: string): Promise<string> {
  const file = path.join(root, '.a5ignore');
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('.a5ignore must be a regular file.');
    if (stat.size > 1024 * 1024) throw new Error('.a5ignore is too large to review.');
    return await fs.readFile(file, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
}
export async function inspectWorkspace(services: HarnessServices, params: Record<string, unknown>) {
  const requested = rootPath(params['root']);
  if (params['create'] === true) {
    const current = await fs.realpath(requested).catch(error => { if (error.code === 'ENOENT') return requested; throw error; });
    await inactive(services, current);
  }
  if (params['create'] === true) await fs.mkdir(requested, { recursive: true });
  const root = await fs.realpath(requested);
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Choose a directory.');
  await inactive(services, root);
  const identity = await fs.stat(root);
  const source = await ignoreSource(root);
  const rules = new IngestionIgnoreRules(expandA5IgnoreSource(source));
  const entries: { path: string; kind: 'file' | 'directory'; size: number; modified: number }[] = [];
  const limit = envPositiveInt('A5_OOBE_WORKSPACE_ENTRY_LIMIT') ?? 10000;
  const deadline = Date.now() + (envPositiveInt('A5_OOBE_WORKSPACE_SCAN_TIMEOUT_MS') ?? 30000);
  let visited = 0;
  const nonempty = (await fs.readdir(root)).some(name => name !== '.a5ignore');
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw new Error('Workspace review timed out. Choose a smaller folder.');
  };
  async function walk(relative: string) {
    checkDeadline();
    const directory = path.join(root, relative);
    const dirIdentity = await fs.lstat(directory);
    if (!dirIdentity.isDirectory() || dirIdentity.isSymbolicLink() || await fs.realpath(directory) !== directory) throw new Error('The folder changed during review. Review it again.');
    const children = await fs.readdir(directory, { withFileTypes: true });
    for (const child of children) {
      checkDeadline();
      if (++visited > limit) throw new Error('This folder is too large to review. Choose a smaller folder.');
      const name = relative ? `${relative}/${child.name}` : child.name;
      if (name.includes('\\') || name.includes('\n') || name.includes('\r')) throw new Error('A file name cannot be represented safely in .a5ignore. Choose another folder.');
      const file = path.join(root, name);
      if (child.isDirectory()) {
        if (rules.shouldSkipDirectory(name)) continue;
        const start = entries.length;
        await walk(name);
        if (entries.length > start) entries.push({ path: name, kind: 'directory', size: 0, modified: 0 });
      } else if (child.isFile()) {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || await fs.realpath(file) !== file) throw new Error('The folder changed during review. Review it again.');
        if ((await rules.judgeFile(root, { relativePath: name, size: stat.size })).skip) continue;
        entries.push({ path: name, kind: 'file', size: stat.size, modified: stat.mtimeMs });
      }
    }
  }
  await walk('');
  if (await fs.realpath(requested) !== root) throw new Error('The workspace folder changed during review. Review it again.');
  entries.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const revision = hash(JSON.stringify({ root, dev: identity.dev, ino: identity.ino, source, entries, nonempty }));
  checkDeadline();
  return { root, requested_root: requested, entries, revision, nonempty, default_root: path.join(os.homedir(), 'Documents', 'a5-workspace') };
}
function exactRule(relative: string, directory: boolean) {
  return '/' + relative.replace(/[\\*?\[\]#! \t]/g, '\\$&') + (directory ? '/' : '');
}
export async function commitWorkspaceReview(services: HarnessServices, params: Record<string, unknown>) {
  const snapshot = await inspectWorkspace(services, { root: params['root'] });
  if (snapshot.revision !== params['revision']) throw new Error('The folder or ignore rules changed. Review the contents again.');
  if (!Array.isArray(params['excluded']) || params['excluded'].length > snapshot.entries.length) throw new Error('Invalid exclusions.');
  const selected = new Set(params['excluded']);
  const entries = snapshot.entries.filter((entry) => selected.has(entry.path));
  if (entries.length !== selected.size) throw new Error('An excluded path is not part of this review.');
  if (entries.length) {
    const source = await ignoreSource(snapshot.root);
    const file = path.join(snapshot.root, '.a5ignore');
    const temporary = createFileMutationTempPath(file);
    const body = source + (source.endsWith('\n') || !source ? '' : '\n') + '\n# Excluded during A5 setup\n' + entries.map((entry) => exactRule(entry.path, entry.kind === 'directory')).join('\n') + '\n';
    try {
      const handle = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
      const current = await inspectWorkspace(services, { root: snapshot.root });
      if (current.revision !== snapshot.revision) throw new Error('The folder changed before saving. Review it again.');
      await fs.rename(temporary, file);
    } finally { await fs.rm(temporary, { force: true }); }
  }
  return { ok: true, root: snapshot.root };
}
export function modelsUrl(endpoint: string): string {
  const url = new URL(endpoint);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Enter a valid API base URL without credentials, query or fragment.');
  let pathname = url.pathname.replace(/\/+$/, '').replace(/\/(messages|chat\/completions)$/, '');
  if (!pathname.endsWith('/v1')) pathname += '/v1';
  url.pathname = pathname + '/models';
  return url.href;
}
export async function discoverModels(params: Record<string, unknown>) {
  const url = modelsUrl(String(params['endpoint'] ?? ''));
  const key = params['api_key'];
  if (typeof key !== 'string' || !key.trim() || /[\x00-\x1f\x7f-\uffff]/.test(key)) throw new Error('Enter an API key first.');
  const timeout = envPositiveInt('A5_OOBE_MODEL_LIST_TIMEOUT_MS') ?? 10000;
  const maxBytes = envPositiveInt('A5_OOBE_MODEL_LIST_MAX_BYTES') ?? 2097152;
  const limit = envPositiveInt('A5_OOBE_MODEL_LIST_LIMIT') ?? 1000;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (params['auth_mode'] === 'api_key') { headers['x-api-key'] = key; headers['anthropic-version'] = '2023-06-01'; }
  else headers['Authorization'] = `Bearer ${key}`;
  const signal = AbortSignal.timeout(timeout);
  let response: Response;
  try { response = await fetch(url, { headers, signal, redirect: 'error' }); } catch { throw new Error('Could not retrieve models. Enter a model manually or retry.'); }
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Model list returned HTTP ${response.status}. Enter a model manually or retry.`); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('The model list was empty.');
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) { signal.throwIfAborted(); const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.byteLength; if (bytes > maxBytes) throw new Error('The model list is too large. Enter a model manually.'); chunks.push(chunk.value); }
  } finally { await reader.cancel().catch(() => {}); }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('The model list could not be read. Enter a model manually.'); }
  const data = (value as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error('This provider does not support model discovery. Enter a model manually.');
  const models = [...new Set(data.flatMap((entry) => typeof entry?.id === 'string' && entry.id.length <= 256 ? [entry.id] : []))].sort();
  if (!models.length || models.length > limit) throw new Error('No usable model list was returned. Enter a model manually.');
  return { models };
}
export async function capabilities() {
  const pdf = await new Promise<boolean>((resolve) => {
    const child = spawn('pdftotext', ['-v'], { stdio: 'ignore', env: pdfToolEnv() });
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 3000);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('close', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
  return { pdf, platform: process.platform, default_root: path.join(os.homedir(), 'Documents', 'a5-workspace') };
}
