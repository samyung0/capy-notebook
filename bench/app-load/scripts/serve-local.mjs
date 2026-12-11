// Serves a local production build under the app's own address, so two builds
// can be compared on one machine with UAT's Clerk instance and API: probe.cjs
// --resolve maps uat.capynotebook.com to this server, which answers the
// build's files (HTTP/2, brotli, the cache headers public/_headers gives) and
// forwards /api/* to the real UAT host.
//
//   node bench/app-load/scripts/serve-local.mjs <dist> [--port 8443] [--brotli 5]
//
// --brotli is the quality files are compressed with (5 is close to what
// Cloudflare serves; 11 is the most). The certificate is a throwaway made
// with openssl; Chrome runs with certificate errors ignored.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants } from 'node:zlib';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    brotli: { default: '5', type: 'string' },
    port: { default: '8443', type: 'string' },
    upstream: { default: 'https://uat.capynotebook.com', type: 'string' },
  },
});
const [dist] = positionals;
if (!dist) throw new Error('usage: serve-local.mjs <dist>');

const dir = mkdtempSync(path.join(tmpdir(), 'app-load-cert-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
  '-keyout', `${dir}/key.pem`, '-out', `${dir}/cert.pem`], { stdio: 'ignore' });

const TYPES = { '.css': 'text/css', '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.woff2': 'font/woff2' };
const COMPRESS = new Set(['.css', '.html', '.js', '.json', '.svg', '.wasm']);
const cache = new Map();
function file(rel) {
  if (cache.has(rel)) return cache.get(rel);
  const full = path.join(dist, rel);
  if (!full.startsWith(path.resolve(dist)) || !statSync(full, { throwIfNoEntry: false })?.isFile()) return null;
  const ext = path.extname(full);
  const body = readFileSync(full);
  const entry = {
    body,
    br: COMPRESS.has(ext)
      ? brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: Number(values.brotli) } })
      : null,
    type: TYPES[ext] ?? 'application/octet-stream',
  };
  cache.set(rel, entry);
  return entry;
}

const server = createSecureServer({
  allowHTTP1: true,
  cert: readFileSync(`${dir}/cert.pem`),
  key: readFileSync(`${dir}/key.pem`),
});
server.on('request', async (req, res) => {
  const url = new URL(req.url, 'https://local');
  if (url.pathname.startsWith('/api/')) {
    // Forwarded as is, streamed both ways (the event stream stays open).
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([k]) => !k.startsWith(':') && !['host', 'connection', 'accept-encoding'].includes(k))
    );
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req);
    try {
      const up = await fetch(`${values.upstream}${url.pathname}${url.search}`, { body, duplex: 'half', headers, method: req.method, redirect: 'manual' });
      const out = {};
      up.headers.forEach((v, k) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) out[k] = v;
      });
      res.writeHead(up.status, out);
      if (up.body) Readable.fromWeb(up.body).pipe(res);
      else res.end();
    } catch (error) {
      res.writeHead(502).end(String(error));
    }
    return;
  }
  const asset = url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/');
  const hit = file(url.pathname === '/' ? 'index.html' : url.pathname.slice(1)) ?? (asset ? null : file('index.html'));
  if (!hit) return res.writeHead(404, { 'cache-control': 'no-store' }).end();
  const headers = {
    'cache-control': asset ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate',
    'content-type': hit.type,
  };
  const br = hit.br && /\bbr\b/.test(req.headers['accept-encoding'] ?? '');
  if (br) headers['content-encoding'] = 'br';
  res.writeHead(200, headers).end(br ? hit.br : hit.body);
});
server.listen(Number(values.port), () => console.log(`serving ${dist} on https://localhost:${values.port}`));
