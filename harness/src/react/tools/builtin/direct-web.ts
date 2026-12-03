import { DIRECT_WEB_ERRORS, directWebHttpError } from '../../../prompts.js';
// Bounded zero-key HTTP reader; no rendered-page claims.
import { envPositiveInt } from '../../../shared/env.js';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { resolveWebFetchTimeoutMs } from './web_http.js';

function unsafe(address: string): boolean {
  const h = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.includes(':')) {
    if (h.startsWith('::ffff:')) {
      const suffix = h.slice(7);
      if (suffix.includes('.')) return unsafe(suffix);
      const words = suffix.split(':');
      if (words.length === 2) {
        const high = parseInt(words[0]!, 16), low = parseInt(words[1]!, 16);
        return unsafe([high >> 8, high & 255, low >> 8, low & 255].join('.'));
      }
      return true;
    }
    return h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') || /^fe[89ab]/.test(h) || h.startsWith('ff');
  }
  const [a, b] = h.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a! >= 224 || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
}
async function directTarget(value: string, signal?: AbortSignal) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error(DIRECT_WEB_ERRORS.url);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error(DIRECT_WEB_ERRORS.private);
  const resolution = isIP(host) ? Promise.resolve([{ address: host }]) : lookup(host, { all: true });
  let onAbort: (() => void) | undefined;
  const addresses = signal ? await Promise.race([resolution, new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  })]).finally(() => { if (onAbort) signal.removeEventListener('abort', onAbort); }) : await resolution;
  if (!addresses.length || addresses.some(({ address }) => unsafe(address))) throw new Error(DIRECT_WEB_ERRORS.private);
  return { url, address: addresses[0]!.address };
}
export async function validateDirectUrl(value: string) { return (await directTarget(value)).url; }
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function htmlText(html: string): string {
  return html.replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[^]*?-->/g, '').replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (raw, entity: string) => {
      if (entity.startsWith('#')) { const n = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw; }
      return entities[entity.toLowerCase()] ?? raw;
    }).replace(/[\t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
export async function readDirectWeb(value: string, format: string, abort?: AbortSignal) {
  const timeout = AbortSignal.timeout(resolveWebFetchTimeoutMs());
  const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
  const maxBytes = envPositiveInt('A5_WEB_DIRECT_MAX_BYTES') ?? 2097152;
  let target = await directTarget(value, signal);
  let url = target.url;
  for (let redirects = 0; redirects <= 3; redirects++) {
    signal.throwIfAborted();
    // Pin the validated DNS answer for the actual socket, preventing rebinding
    // between validation and the request. TLS still verifies the URL hostname.
    const response = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: string }>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).request(url, {
        signal,
        headers: { Accept: 'text/html, text/plain;q=0.9', 'User-Agent': 'A5/1.0' },
        lookup: (_host, options, callback) => {
          const address = target.address, family = isIP(address);
          if (options.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        },
      }, incoming => {
        const status = incoming.statusCode ?? 0;
        if (status < 200 || status >= 300) { incoming.destroy(); resolve({ status, headers: incoming.headers, raw: '' }); return; }
        const type = incoming.headers['content-type'] ?? '';
        if (!/text\/|application\/(json|xhtml\+xml)/i.test(type)) { incoming.destroy(); reject(new Error(DIRECT_WEB_ERRORS.type)); return; }
        const chunks: Buffer[] = []; let bytes = 0;
        incoming.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxBytes) { incoming.destroy(new Error(DIRECT_WEB_ERRORS.size)); return; }
          chunks.push(Buffer.from(chunk));
        });
        incoming.on('error', reject);
        incoming.on('end', () => resolve({ status, headers: incoming.headers, raw: Buffer.concat(chunks).toString('utf8') }));
      });
      request.on('error', reject); request.end();
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.location;
      if (!location || redirects === 3) throw new Error(DIRECT_WEB_ERRORS.redirects);
      target = await directTarget(new URL(location, url).href, signal); url = target.url; continue;
    }
    if (response.status < 200 || response.status >= 300) throw new Error(directWebHttpError(response.status));
    const type = response.headers['content-type'] ?? '';
    const raw = response.raw;
    const html = /html/i.test(type);
    const content = html && format !== 'html' ? htmlText(raw) : raw;
    if (!content.trim()) throw new Error(DIRECT_WEB_ERRORS.empty);
    const title = html ? htmlText(/<title\b[^>]*>([^]*?)<\/title>/i.exec(raw)?.[1] ?? '') : '';
    return { content, ...(title ? { title } : {}) };
  }
  throw new Error(DIRECT_WEB_ERRORS.failed);
}
