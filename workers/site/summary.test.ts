import { readFileSync } from 'node:fs';
import { IMAGE_POLICY } from 'capy-share-render';
import { describe, expect, it, vi } from 'vitest';
import { DEV_SHARE_LINK_SECRET, sharePath } from '../../src/lib/shareLink';
import { handleSiteRequest } from './handler';

const template = readFileSync(
  new URL('../../summary.html', import.meta.url),
  'utf8'
);
const file = (name: string) => ({
  addedAt: '2026-09-01T10:00:00Z',
  name,
  sizeBytes: 2048,
});
const summary = {
  author: 'Mia',
  description: 'Lecture files',
  files: [file('Reading.pdf')],
  iconId: 'waves-03',
  materials: [],
  name: 'Biology',
  privacy: 'public',
  tags: ['Term 1'],
  topics: [{ files: [file('Cells.pdf')], name: 'Cells' }],
};
const env = {
  API_ORIGIN: 'https://api.example.test',
  APP_ORIGIN: 'https://app.example.test',
  ASSETS: { fetch: vi.fn(async () => new Response(template)) },
  SHARE_LINK_SECRET: DEV_SHARE_LINK_SECRET,
};
const SHARED = await sharePath(DEV_SHARE_LINK_SECRET, 'ws_0123456789');
const request = (path = SHARED, init?: RequestInit) =>
  new Request(`https://app.example.test${path}`, init);
const SUMMARY_ICON = /<img [^>]*class="summary-icon"[^>]*>/;
const SUMMARY_AVATAR = /<img [^>]*class="summary-avatar"[^>]*>/;
const PRIVATE_CONTENT = /PRIVATE BODY|u_secret|capy-summary-body/;
const IMAGE_SOURCES = /^img-src 'self' data: blob: /;

const upstream = (data: unknown = summary) =>
  vi.fn<typeof fetch>().mockResolvedValue(Response.json(data));
const SHARED_CACHE = 'public, s-maxage=300, max-age=0, must-revalidate';

describe('public workspace SSR', () => {
  it('renders the workspace preview and canonical without exposing other backend fields', async () => {
    const fetcher = upstream({
      ...summary,
      material: 'PRIVATE BODY',
      ownerId: 'u_secret',
    });
    const response = await handleSiteRequest(request(), env, fetcher);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(SHARED_CACHE);
    // Security regression (human deployment-runbook 2026-10-14 image
    // sources): rendered pages carry the app's image policy.
    expect(IMAGE_POLICY).toMatch(IMAGE_SOURCES);
    expect(response.headers.get('Content-Security-Policy-Report-Only')).toBe(
      IMAGE_POLICY
    );
    expect(html).toContain('<h1>Biology</h1>');
    expect(html).toContain(
      '<title>Biology – Study Workspace | Capy Notebook</title>'
    );
    expect(html).toContain('"keywords":["Term 1"]');
    expect(html).toContain('src="/icons/waves-03.svg"');
    expect(html).toContain('<p class="summary-byline">Mia</p>');
    // One header for every visitor, rendered here: no session is read, so
    // nothing shifts and the edge copy stays shared.
    expect(html).toContain('href="/sign-in"');
    expect(html).not.toContain('href="/sign-up"');
    expect(html).not.toContain('?clone=');
    expect(html).not.toContain('redirect_url');
    expect(html).toContain('data-workspace-id="ws_0123456789"');
    expect(html).not.toContain('href="/explore"');
    expect(html).toContain('Cells.pdf');
    expect(html).toContain('Reading.pdf');
    expect(html).toContain('data-file-icon="pdf"');
    expect(html).toContain('Expand all topics');
    expect(html).toContain(`https://app.example.test${SHARED}`);
    // Open carries the token once; the app presents it, then opens by id.
    expect(html).toContain(`href="/open/${SHARED.slice('/w/'.length)}"`);
    expect(html).not.toMatch(PRIVATE_CONTENT);
    const sent = fetcher.mock.calls[0][0] as Request;
    // The API takes the token, never the bare id.
    expect(sent.url).toBe(
      `https://api.example.test/api/public/workspaces/${SHARED.slice('/w/'.length)}/summary`
    );
    expect(sent.redirect).toBe('manual');
    expect(sent.headers.has('Authorization')).toBe(false);
    // The first render imports the share renderer bundle.
  }, 20_000);
  it.each(['uat', 'app'])(
    'shares the uploaded workspace banner on %s',
    async (host) => {
      const origin = `https://${host}.capynotebook.com`;
      const bindings = { ...env, APP_ORIGIN: origin };
      const response = await handleSiteRequest(
        new Request(origin + SHARED),
        bindings,
        upstream({
          ...summary,
          cover: {
            color: '#7866cf',
            imageUrl: 'https://bucket.example.test/signed',
            style: 'image',
          },
        })
      );
      const html = await response.text();
      const robots = host === 'uat' ? 'noindex, nofollow' : 'index, follow';
      expect(response.headers.get('X-Robots-Tag')).toBe(
        host === 'uat' ? robots : null
      );
      expect(html).toContain(`<meta name="robots" content="${robots}">`);
      const path = `/p/workspaces/${SHARED.slice(3)}/images/cover`;
      expect(html).toContain(
        `<meta property="og:image" content="${origin}${path}">`
      );
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({
            contentType: 'image/jpeg',
            url: 'https://bucket.example.test/signed',
          })
        )
        .mockResolvedValueOnce(new Response('banner'));
      const image = await handleSiteRequest(
        new Request(origin + path),
        bindings,
        fetcher
      );
      expect((fetcher.mock.calls[0][0] as Request).url).toBe(
        `${env.API_ORIGIN}/api/public${path.slice(2)}`
      );
      expect(image.headers.get('Content-Type')).toBe('image/jpeg');
      expect(image.headers.get('Cache-Control')).toBe(SHARED_CACHE);
      expect(await image.text()).toBe('banner');
    }
  );

  it('shows a cover, lazy thumbnail and material titles with the workspace sign-in path', async () => {
    const ref = 'b'.repeat(32);
    const response = await handleSiteRequest(
      request(),
      env,
      upstream({
        ...summary,
        cover: { color: '#7866cf', style: 'flat' },
        files: [{ ...file('Slides.pdf'), thumbnail: ref }],
        materials: [
          { content: 'PRIVATE BODY', kind: 'quiz', title: 'Transport quiz' },
          { kind: 'flashcards', title: 'Cell definitions' },
          { kind: 'quiz', title: 'Quiz 2' },
          { kind: 'quiz', title: 'Quiz 3' },
          { kind: 'quiz', title: 'Quiz 4' },
        ],
        topics: [
          {
            files: [{ ...file('Osmosis'), materialKind: 'note' }],
            name: 'Membranes',
          },
        ],
      })
    );
    const html = await response.text();
    expect(html).toContain('background-color:#7866cf');
    expect(html).not.toContain('og:image');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain(
      `/p/workspaces/${SHARED.slice(3)}/thumbnails/${ref}`
    );
    expect(html).toContain('Osmosis');
    expect(html).toContain('data-file-icon="java-enum"');
    expect(html).toContain('Quizzes <span>4</span>');
    expect(html).toContain('Transport quiz');
    expect(html).toContain('Show all');
    expect(html).toContain('Quiz 4');
    expect(html).toContain('Flashcards <span>1</span>');
    expect(html).toContain('Cell definitions');
    expect(html).not.toMatch(PRIVATE_CONTENT);
    expect(html).toContain('title="Sign in to open files and study materials"');
  });
  it('caches small workspace thumbnails behind the signed link', async () => {
    const path = `/p/workspaces/${SHARED.slice(3)}/thumbnails/${'c'.repeat(32)}`;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          contentType: 'image/webp',
          url: 'https://b2.example.test/preview',
        })
      )
      .mockResolvedValueOnce(new Response('preview'));
    expect(
      (
        await handleSiteRequest(
          request(path.replace('ws_', 'ws_other')),
          env,
          fetcher
        )
      ).status
    ).toBe(404);
    expect(fetcher).not.toHaveBeenCalled();
    const response = await handleSiteRequest(request(path), env, fetcher);
    expect(response.headers.get('Cache-Control')).toBe(SHARED_CACHE);
    expect(response.headers.get('Content-Type')).toBe('image/webp');
    expect(await response.text()).toBe('preview');
  });
  it('draws a custom workspace icon from its signed link (Epo 2026-12-14)', async () => {
    const response = await handleSiteRequest(
      request(),
      env,
      upstream({
        ...summary,
        iconImageUrl: 'https://bucket.example.test/thumbs/icon.webp?a=1&b=2',
      })
    );
    expect((await response.text()).match(SUMMARY_ICON)?.[0]).toContain(
      'src="https://bucket.example.test/thumbs/icon.webp?a=1&amp;b=2"'
    );
  });
  it('escapes text, attributes and JSON-LD without executing source HTML', async () => {
    const attack = '</script><script>alert("x")</script>';
    const response = await handleSiteRequest(
      request(),
      env,
      upstream({
        ...summary,
        author: attack,
        authorAvatarUrl: '/icons/a.svg" onerror="alert(1)',
        description: attack,
        files: [file(attack)],
        name: attack + '$&',
        tags: [attack],
      })
    );
    const html = await response.text();
    expect(html).not.toContain(attack);
    expect(html.match(SUMMARY_AVATAR)?.[0]).toContain(
      'src="/icons/a.svg&quot; onerror=&quot;alert(1)"'
    );
    expect(html).toContain('&lt;/script&gt;');
    expect(html).toContain('\\u003c/script\\u003e');
    expect(html).toContain('$&');
  });
  it('accepts Unicode rune lengths and file counts valid under the Go contract', async () => {
    const description = '🦫'.repeat(1000);
    const files = Array.from({ length: 150 }, (_, index) =>
      file(`Lecture ${index}.pdf`)
    );
    const response = await handleSiteRequest(
      request(),
      env,
      upstream({ ...summary, description, files })
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(description);
    expect(html).toContain('Lecture 149.pdf');
  });
  it('noindexes links and reads visibility again on the next request', async () => {
    const fetcher = upstream({ ...summary, privacy: 'link' });
    const response = await handleSiteRequest(request(), env, fetcher);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(await response.text()).toContain(
      '<p class="summary-byline">Mia</p>'
    );
    fetcher.mockResolvedValue(new Response(null, { status: 404 }));
    const revoked = await handleSiteRequest(request(), env, fetcher);
    expect(revoked.status).toBe(404);
    expect(revoked.headers.get('Cache-Control')).toBe('no-store');
    expect(await revoked.text()).not.toContain('Biology');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('renders identical non-disclosing 404 pages for upstream 401, 403 and 404', async () => {
    const bodies: string[] = [];
    for (const status of [401, 403, 404]) {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response('PRIVATE BODY', { status }));
      const response = await handleSiteRequest(request(), env, fetcher);
      expect(response.status).toBe(404);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
      expect(response.headers.get('Content-Security-Policy-Report-Only')).toBe(
        IMAGE_POLICY
      );
      const html = await response.text();
      expect(html).toContain('Page not found');
      expect(html).toContain('data-error-surface="page"');
      expect(html).toContain('Go back');
      expect(html).not.toContain('class="summary-meta"');
      expect(html).not.toContain('class="summary-header"');
      expect(html).not.toMatch(PRIVATE_CONTENT);
      bodies.push(html);
    }
    expect(new Set(bodies).size).toBe(1);
  });
  it('rejects unsigned and forged links before calling the API', async () => {
    const fetcher = upstream();
    const other = await sharePath(DEV_SHARE_LINK_SECRET, 'ws_other');
    const flipped = `${SHARED.slice(0, -1)}${SHARED.endsWith('A') ? 'B' : 'A'}`;
    for (const path of [
      '/w/ws_0123456789',
      flipped,
      `/w/ws_other.${SHARED.split('.')[1]}`,
      `/w/ws_0123456789.${other.split('.')[1]}`,
      '/w/not-a-workspace',
    ]) {
      const response = await handleSiteRequest(request(path), env, fetcher);
      expect(response.status).toBe(404);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects private data, redirects, oversized bodies and malformed JSON', async () => {
    for (const response of [
      Response.redirect('https://elsewhere.test', 302),
      new Response('x'.repeat(512 * 1024 + 1)),
      new Response('no JSON'),
      Response.json({ ...summary, privacy: 'private' }),
      Response.json({ ...summary, iconId: '../outside' }),
    ]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
      const result = await handleSiteRequest(request(), env, fetcher);
      expect(result.status).toBe(503);
      const html = await result.text();
      expect(html).toContain('data-error-surface="page"');
      expect(html).toContain('Retry');
      expect(result.headers.get('Cache-Control')).toBe('no-store');
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
  it('supports HEAD and serves English whatever the visitor asks for', async () => {
    const head = await handleSiteRequest(
      request(undefined, { method: 'HEAD' }),
      env,
      upstream()
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    // An error page's HEAD carries the same headers as its GET.
    const missing = await handleSiteRequest(
      request('/w/ws_0123456789', { method: 'HEAD' }),
      env,
      upstream()
    );
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('');
    expect(missing.headers.get('Content-Security-Policy-Report-Only')).toBe(
      IMAGE_POLICY
    );
    const chinese = await handleSiteRequest(
      new Request(`https://app.example.test${SHARED}?lang=zh`, {
        headers: { 'Accept-Language': 'zh-CN' },
      }),
      env,
      upstream()
    );
    expect(await chinese.text()).toContain('Open workspace');
  });
});

describe('summary edge caching', () => {
  // Workers Cache keys on the path alone, so a cacheable render must not read
  // anything from the visitor's request.
  it('renders one cacheable copy whatever the visitor sends', async () => {
    const plain = await handleSiteRequest(request(), env, upstream());
    const visitor = await handleSiteRequest(
      request(undefined, {
        headers: {
          'Accept-Language': 'zh-CN',
          Cookie: '__session=abc; capy.theme=mocha',
          'User-Agent': 'Mobile Safari',
        },
      }),
      env,
      upstream()
    );
    for (const response of [plain, visitor]) {
      expect(response.headers.get('Cache-Control')).toBe(SHARED_CACHE);
      expect(response.headers.get('Set-Cookie')).toBeNull();
      expect(response.headers.get('Vary')).toBeNull();
    }
    expect(await visitor.text()).toBe(await plain.text());
  });
});

describe('site routing and isolation', () => {
  it('404s forged /share links and unknown kinds before any API call', async () => {
    const token = (await sharePath(DEV_SHARE_LINK_SECRET, 'qz_1')).slice(3);
    const fetcher = upstream();
    for (const path of [
      // Another item's signature.
      `/share/quizzes/qz_2.${token.split('.')[1]}`,
      `/share/workspaces/${token}`,
    ]) {
      const refused = await handleSiteRequest(request(path), env, fetcher);
      expect(refused.status).toBe(404);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('streams authenticated API requests and responses without following file redirects', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('data: ready\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    );
    const result = await handleSiteRequest(
      request('/api/workspaces/ws_1/chat/stream', {
        body: 'question',
        headers: { Authorization: 'Bearer token', Cookie: 'session=value' },
        method: 'POST',
      }),
      env,
      fetcher
    );
    const sent = fetcher.mock.calls[0][0] as Request;
    expect(sent.url).toBe(
      'https://api.example.test/api/workspaces/ws_1/chat/stream'
    );
    expect(sent.headers.get('Authorization')).toBe('Bearer token');
    expect(sent.headers.get('Cookie')).toBe('session=value');
    expect(await sent.text()).toBe('question');
    expect(await result.text()).toBe('data: ready\n\n');
    fetcher.mockResolvedValue(
      Response.redirect('https://files.example.test/signed', 302)
    );
    const redirected = await handleSiteRequest(
      request('/api/legacy-redirect'),
      env,
      fetcher
    );
    expect(redirected.headers.get('Location')).toBe(
      'https://files.example.test/signed'
    );
    expect((fetcher.mock.calls[1][0] as Request).redirect).toBe('manual');
  });
  it('rejects API requests on another origin and invalid configured origins', async () => {
    const fetcher = upstream();
    expect(
      (
        await handleSiteRequest(
          new Request('https://office.example.test/api/me'),
          env,
          fetcher
        )
      ).status
    ).toBe(403);
    expect(
      (
        await handleSiteRequest(
          request(),
          { ...env, API_ORIGIN: 'https://api.example.test/other' },
          fetcher
        )
      ).status
    ).toBe(503);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
