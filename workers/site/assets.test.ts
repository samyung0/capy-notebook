import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import assets from './assets';

type Config = {
  assets: Record<string, unknown>;
  cache?: unknown;
  env: Record<
    string,
    { assets: Record<string, unknown>; routes: { pattern: string }[] }
  >;
};
// The wrangler files comment only on whole lines.
const LINE_COMMENT = /^\s*\/\/.*$/gm;
const jsonc = (path: string): Config =>
  JSON.parse(readFileSync(path, 'utf8').replace(LINE_COMMENT, ''));
const HOST_WIDE = /\/\*$/;
const IMMUTABLE_ASSETS =
  /^\/assets\/\*\n {2}Cache-Control: public, max-age=31536000, immutable$/m;
const origin = 'https://uat.capynotebook.com';

/** The assets binding holding `files` by path. */
const binding = (files: Record<string, string>) => {
  const fetch = vi.fn(async (request: Request) => {
    const body = files[new URL(request.url).pathname];
    return new Response(body ?? null, { status: body ? 200 : 404 });
  });
  return { ASSETS: { fetch } as unknown as Fetcher & typeof fetch };
};

describe('app /assets/* route', () => {
  // bench/app-load, 2026-12-06: brotli 11 instead of the static layer's
  // on-the-fly compression.
  it('sends a script or stylesheet as its stored brotli 11 file', async () => {
    class InitRecordingResponse extends Response {
      readonly init?: ResponseInit;
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        super(body, init);
        this.init = init;
      }
    }
    vi.stubGlobal('Response', InitRecordingResponse);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    for (const [name, type, method] of [
      ['main-1.js', 'text/javascript', 'GET'],
      ['main-1.css', 'text/css', 'GET'],
      ['main-1.js', 'text/javascript', 'HEAD'],
    ]) {
      const env = binding({ [`/assets/${name}.br`]: 'brotli' });
      const response = await assets.fetch(
        new Request(`${origin}/assets/${name}?v=1`, {
          headers: { 'If-None-Match': 'W/"x"', Range: 'bytes=0-1' },
          method,
        }),
        env
      );
      expect(response.status).toBe(200);
      expect((response as InitRecordingResponse).init?.encodeBody).toBe(
        'manual'
      );
      expect(await response.text()).toBe('brotli');
      expect(Object.fromEntries(response.headers)).toMatchObject({
        'cache-control': 'public, max-age=31536000, immutable',
        'content-encoding': 'br',
        'content-type': type,
      });
      // Read whole by GET, whatever the request asked.
      const read = env.ASSETS.fetch.mock.calls[0][0];
      expect(read.url).toBe(`${origin}/assets/${name}.br`);
      expect(read.method).toBe('GET');
      expect([...read.headers.keys()]).toEqual([]);
    }
  });

  it('answers a name no file matches with an uncached 404, never the SPA page', async () => {
    for (const name of ['capy-missing-1.js', 'gone.png']) {
      const response = await assets.fetch(
        new Request(`${origin}/assets/${name}`),
        binding({})
      );
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.has('content-type')).toBe(false);
      expect(await response.text()).toBe('');
    }
  });

  it('owns /assets/* on every app host, runs for scripts, stylesheets and misses, and keeps other hits static and immutable', () => {
    const site = jsonc('wrangler.jsonc');
    const own = jsonc('wrangler.assets.jsonc');
    // A Workers Cache block would bill every static hit as a Worker request.
    expect(own.cache).toBeUndefined();
    for (const target of [own, ...Object.values(own.env)]) {
      expect(target.assets).toEqual({
        binding: 'ASSETS',
        directory: './dist',
        html_handling: 'none',
        not_found_handling: 'none',
        run_worker_first: ['/assets/*.js', '/assets/*.css'],
      });
    }
    for (const name of ['uat', 'production']) {
      expect(own.env[name].routes.map((route) => route.pattern)).toEqual(
        site.env[name].routes.map((route) =>
          route.pattern.replace(HOST_WIDE, '/assets/*')
        )
      );
    }
    expect(readFileSync('public/_headers', 'utf8')).toMatch(IMMUTABLE_ASSETS);
  });

  it('stages the hashed files and their headers, scripts and stylesheets only as brotli', () => {
    const temp = mkdtempSync(join(tmpdir(), 'capy-assets-test-'));
    onTestFinished(() => rmSync(temp, { recursive: true }));
    const source = join(temp, 'dist');
    const target = join(temp, 'output');
    mkdirSync(join(source, 'assets'), { recursive: true });
    for (const name of ['index.html', '_headers'])
      writeFileSync(join(source, name), name);
    for (const name of ['a.js', 'b.css', 'c.woff2'])
      writeFileSync(join(source, 'assets', name), name.repeat(100));
    execFileSync(process.execPath, [
      'workers/site/stageAssets.mjs',
      source,
      target,
    ]);
    expect(readdirSync(target).sort()).toEqual(['_headers', 'assets']);
    expect(readdirSync(join(target, 'assets')).sort()).toEqual([
      'a.js.br',
      'b.css.br',
      'c.woff2',
    ]);
    for (const name of ['a.js', 'b.css'])
      expect(
        brotliDecompressSync(
          readFileSync(join(target, 'assets', `${name}.br`))
        ).toString()
      ).toBe(name.repeat(100));
  });
});
