import { readFileSync } from 'node:fs';
import { IMAGE_POLICY } from 'capy-share-render';
import { describe, expect, it, vi } from 'vitest';
import { MATERIAL_SCHEMA_VERSION } from '../../src/lib/const';
import { DEV_SHARE_LINK_SECRET, shareToken } from '../../src/lib/shareLink';
import { handleSiteRequest } from './handler';
import { SHARED_CACHE } from './public';
import { SHARE_READ_HEADER } from './shareRead';

const SHARE_TEMPLATE =
  '<html lang="en"><head><link rel="stylesheet" crossorigin href="/assets/app-1.css"><!--capy-share-head--></head><body><!--capy-share-body--></body></html>';
const env = {
  API_ORIGIN: 'https://api.example.test',
  APP_ORIGIN: 'https://app.example.test',
  ASSETS: {
    fetch: vi.fn(async (asset: Request) =>
      new URL(asset.url).pathname === '/assets/app-1.css'
        ? new Response('body{color:red}')
        : new Response(SHARE_TEMPLATE)
    ),
  },
  SHARE_LINK_SECRET: DEV_SHARE_LINK_SECRET,
};
const quiz = {
  author: { name: 'Mia' },
  id: 'mat_0123456789',
  name: 'Cell quiz',
  privacy: 'link',
  questions: [],
  updatedAt: '2026-10-04T10:00:00Z',
};
const TOKEN = await shareToken(DEV_SHARE_LINK_SECRET, 'mat_0123456789');
const SERVER_TIMING = /^api;dur=\d+, total;dur=\d+$/;
const request = (path: string, init?: RequestInit) =>
  new Request(`https://app.example.test${path}`, init);
describe('anonymous material routes', () => {
  it('stops forged, unsigned and data paths before the API', async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const path of [
      `/p/quizzes/${TOKEN.slice(0, -1)}x/assets/asset_1`,
      '/p/quizzes/mat_0123456789/assets/asset_1',
      '/p/notes/mat_0123456789/images/cover',
      // Pages render in the Worker now; there is no JSON read.
      `/p/quizzes/${TOKEN}`,
      `/p/notes/${TOKEN}`,
    ]) {
      const response = await handleSiteRequest(request(path), env, fetcher);
      expect(response.status).toBe(404);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('answers the page templates with the not-found page, routed to the Worker', async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const path of ['/share.html', '/summary.html', '/summary']) {
      const response = await handleSiteRequest(request(path), env, fetcher);
      expect(response.status).toBe(404);
    }
    expect(fetcher).not.toHaveBeenCalled();
    // Every environment sends them to the Worker, not to static assets.
    const config = readFileSync(
      new URL('../../wrangler.jsonc', import.meta.url),
      'utf8'
    );
    const lists = config.match(/"run_worker_first": \[[^\]]*\]/g) ?? [];
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) {
      for (const path of ['/share.html', '/summary.html', '/summary'])
        expect(list).toContain(`"${path}"`);
    }
  });

  it('serves the sitemap index and pages only on the production app', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('<urlset/>'));
    for (const host of ['uat', 'app']) {
      const origin = `https://${host}.capynotebook.com`;
      for (const query of ['', '?page=1']) {
        const response = await handleSiteRequest(
          new Request(origin + '/sitemap.xml' + query),
          { ...env, APP_ORIGIN: origin },
          fetcher
        );
        if (host === 'uat') {
          expect(response.status).toBe(404);
          expect(fetcher).not.toHaveBeenCalled();
        } else {
          expect(response.headers.get('Content-Type')).toContain(
            'application/xml'
          );
          expect(await response.text()).toBe('<urlset/>');
          expect(fetcher.mock.lastCall?.[0]).toBe(
            env.API_ORIGIN + '/api/public/sitemap.xml' + query
          );
        }
      }
    }
  });

  // Each read signs its visitor, so Go counts crawlers apart; a missing page
  // is cached like a page (Epo 2026-12-17).
  it('signs sitemap reads per visitor and caches a missing page', async () => {
    const origin = 'https://app.capynotebook.com';
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 404 })
    );
    const response = await handleSiteRequest(
      new Request(origin + '/sitemap.xml?page=9', {
        headers: { 'CF-Connecting-IP': '198.51.100.7' },
      }),
      { ...env, APP_ORIGIN: origin },
      fetcher
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe(SHARED_CACHE);
    const sent = new Headers(fetcher.mock.lastCall?.[1]?.headers);
    expect(sent.get(SHARE_READ_HEADER)).toContain('.198.51.100.7.');
  });

  // Production banners may be indexed; UAT's stay noindex (Epo 2026-12-17).
  it.each([
    ['app', null],
    ['uat', 'noindex, nofollow'],
  ])('serves the %s banner with robots %s', async (host, robots) => {
    const origin = `https://${host}.capynotebook.com`;
    const fetcher = vi.fn<typeof fetch>(async (input) =>
      String(input instanceof Request ? input.url : input).startsWith(
        env.API_ORIGIN
      )
        ? Response.json({
            contentType: 'image/png',
            url: 'https://bucket.example.test/cover.png',
          })
        : new Response(new Uint8Array([137, 80, 78, 71]))
    );
    const response = await handleSiteRequest(
      new Request(`${origin}/p/quizzes/${TOKEN}/images/cover`),
      { ...env, APP_ORIGIN: origin },
      fetcher
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Robots-Tag')).toBe(robots);
  });

  it('disallows all UAT crawling', async () => {
    const origin = 'https://uat.capynotebook.com';
    const response = await handleSiteRequest(
      new Request(origin + '/robots.txt'),
      { ...env, APP_ORIGIN: origin }
    );
    expect(await response.text()).toBe('User-agent: *\nDisallow: /\n');
  });

  it.each([
    ['uat', 'public', 'noindex, nofollow'],
    ['app', 'public', 'index, follow'],
    ['app', 'link', 'noindex, nofollow'],
  ])(
    'renders %s %s quiz robots and banner metadata',
    async (host, privacy, robots) => {
      const origin = `https://${host}.capynotebook.com`;
      const canonical = `${origin}/share/quizzes/${TOKEN}`;
      const response = await handleSiteRequest(
        new Request(canonical + '?lang=zh'),
        { ...env, APP_ORIGIN: origin },
        async () => Response.json({ ...quiz, hasCoverImage: true, privacy })
      );
      expect(response.headers.get('X-Robots-Tag')).toBe(
        robots === 'index, follow' ? null : robots
      );
      const html = await response.text();
      expect(html).toContain(`<meta name="robots" content="${robots}">`);
      expect(html).toContain(`<link rel="canonical" href="${canonical}">`);
      const image = `${origin}/p/quizzes/${TOKEN}/images/cover`;
      expect(html).toContain(`<meta property="og:image" content="${image}">`);
      expect(html).toContain(`<meta name="twitter:image" content="${image}">`);
      expect(html).toContain(
        '<meta name="twitter:card" content="summary_large_image">'
      );
      expect(html).toContain(`"image":"${image}"`);
    },
    20_000
  );

  it('describes flashcards with the first prompt and the card count', async () => {
    const page = await handleSiteRequest(
      request(`/share/flashcards/${TOKEN}`),
      env,
      async () =>
        Response.json({
          ...quiz,
          cards: [
            { back: 'Adenosine triphosphate', front: 'What is ATP?', id: 'c1' },
          ],
          color: 'blue',
          name: 'Cell biology',
        })
    );
    const html = await page.text();
    expect(html).toContain(
      '<title>Cell biology – Flashcards | Capy Notebook</title>'
    );
    expect(html).toContain(
      'name="description" content="Review Cell biology with one flashcard. What is ATP?"'
    );
  });

  it('renders a shared page from one API read', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(quiz));
    const first = await handleSiteRequest(
      request(`/share/quizzes/${TOKEN}`),
      env,
      fetcher
    );
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe(
      'public, s-maxage=300, max-age=0, must-revalidate'
    );
    expect(first.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(first.headers.get('Content-Security-Policy-Report-Only')).toBe(
      IMAGE_POLICY
    );
    // What the render waited on, read by bench/share-pages.
    expect(first.headers.get('Server-Timing')).toMatch(SERVER_TIMING);
    const html = await first.text();
    expect(html).toContain('<title>Cell quiz | Capy Notebook</title>');
    expect(html).toContain('Updated Oct 4, 2026');
    // The stylesheet travels in the page, so first paint waits for nothing.
    expect(html).toContain('<style>body{color:red}</style>');
    expect(html).not.toContain('<link rel="stylesheet"');
    // The full stylesheet waits behind the document and fonts.
    expect(html).toContain(
      '<link rel="preload" as="style" fetchpriority="low" crossorigin href="/assets/app-1.css" data-full-css>'
    );
    // The data the browser hydrates from, so it fetches nothing.
    expect(html).toContain('<script type="application/json" id="share-state">');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((fetcher.mock.calls[0][0] as Request).url).toBe(
      `https://api.example.test/api/public/quizzes/${TOKEN}`
    );
    // The first render imports the share renderer bundle.
  }, 20_000);

  it('streams a long note: its first blocks first, new rules before the slice using them', async () => {
    const paragraph = (i: number) => ({
      children: [{ text: `Paragraph ${i} ${'cells divide '.repeat(20)}` }],
      id: `p${i}`,
      type: 'p',
    });
    const long = {
      author: { name: 'Mia' },
      content: {
        schemaVersion: MATERIAL_SCHEMA_VERSION,
        value: [
          ...Array.from({ length: 400 }, (_, i) => paragraph(i)),
          // A block whose classes the first slice never used.
          { children: [{ text: 'Last heading' }], id: 'h', type: 'h2' },
        ],
      },
      embeds: [],
      hasCoverImage: true,
      id: 'mat_0123456789',
      name: 'Long note',
      privacy: 'link',
      updatedAt: '2026-10-04T10:00:00Z',
    };
    const response = await handleSiteRequest(
      request(`/share/notes/${TOKEN}`),
      env,
      vi.fn<typeof fetch>(async () => Response.json(long))
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(
      'public, s-maxage=300, max-age=0, must-revalidate'
    );
    const html = await response.text();
    expect(html).toContain(
      `property="og:image" content="${env.APP_ORIGIN}/p/notes/${TOKEN}/images/cover"`
    );
    const at = (text: string) => html.indexOf(text);
    expect(at('Paragraph 0 ')).toBeGreaterThan(
      at('<style>body{color:red}</style>')
    );
    expect(at('Paragraph 399 ')).toBeGreaterThan(at('Paragraph 0 '));
    // The heading's rules arrive with its slice, after the first one.
    expect(at('<style data-css-subset>')).toBeGreaterThan(at('Paragraph 0 '));
    expect(at('href="#section-1"')).toBeGreaterThan(0);
    expect(at('href="#section-1"')).toBeLessThan(at('data-block-id="p0"'));
    expect(at('id="section-1"')).toBeGreaterThan(at('<style data-css-subset>'));
    expect(html.trimEnd().endsWith('</html>')).toBe(true);
  }, 20_000);

  it('answers a private or missing item with the not-found page', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response('PRIVATE', { status: 404 })
    );
    const response = await handleSiteRequest(
      request(`/share/notes/${TOKEN}`),
      env,
      fetcher
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.text()).not.toContain('PRIVATE');
  });

  it('answers an unreadable shared note and its images with the could-not-be-loaded state, never a retry', async () => {
    // Go's 422 `material_content_unreadable`: a stored note a later rule
    // refuses (broken materials stay, Epo 2026-10-19).
    const unreadable = () =>
      vi.fn<typeof fetch>(async () =>
        Response.json(
          { errors: [{ message: 'material_content_unreadable' }] },
          { status: 422 }
        )
      );
    const page = await handleSiteRequest(
      request(`/share/notes/${TOKEN}`),
      env,
      unreadable()
    );
    expect(page.status).toBe(422);
    expect(page.headers.get('Cache-Control')).toBe('no-store');
    const html = await page.text();
    expect(html).toContain('This note could not be loaded');
    expect(html).not.toContain('Retry');
    // A shared quiz names its kind.
    const quizPage = await handleSiteRequest(
      request(`/share/quizzes/${TOKEN}`),
      env,
      unreadable()
    );
    expect(quizPage.status).toBe(422);
    expect(await quizPage.text()).toContain('This quiz could not be loaded');
    const image = unreadable();
    const asset = await handleSiteRequest(
      request(`/p/notes/${TOKEN}/assets/asset_abc`),
      env,
      image
    );
    expect(asset.status).toBe(422);
    expect(await asset.json()).toEqual({
      message: 'material_content_unreadable',
    });
    expect(image).toHaveBeenCalledTimes(1);
  });

  it.each(['quizzes', 'flashcards', 'notes'])(
    'reads a %s model through its picture permission',
    async (kind) => {
      const mock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({
            contentType: 'image/png',
            modelUrl: 'https://b2.example.test/x.json',
            url: 'https://b2.example.test/x',
          })
        )
        .mockResolvedValueOnce(Response.json({ data: 'model' }));
      const response = await handleSiteRequest(
        request(`/p/${kind}/${TOKEN}/models/asset_model_abc`),
        env,
        mock
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: 'model' });
      expect((mock.mock.calls[0][0] as Request).url).toContain(
        '/assets/asset_model_abc'
      );
      expect(mock.mock.calls[1][0]).toBe('https://b2.example.test/x.json');
    }
  );
  it.each(['quizzes', 'flashcards'])(
    'serves %s images as raster bytes only',
    async (kind) => {
      const assetPath = `/p/${kind}/${TOKEN}/assets/asset_abc`;
      const png = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({
            contentType: 'image/png',
            url: 'https://b2.example.test/x',
          })
        )
        .mockResolvedValueOnce(new Response(new Uint8Array([137, 80, 78, 71])));
      const ok = await handleSiteRequest(request(assetPath), env, png);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('Content-Type')).toBe('image/png');
      const svg = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          contentType: 'image/svg+xml',
          url: 'https://b2.example.test/x',
        })
      );
      expect(
        (await handleSiteRequest(request(assetPath), env, svg)).status
      ).toBe(503);
      expect(svg).toHaveBeenCalledTimes(1);
    }
  );

  // A shared quiz's canvases load their boards here (Epo 2026-11-23) as
  // board JSON Go answers itself (Epo 2026-12-12): a quiz's or an embedding
  // note's passes, cached as images are; a set's never reaches Go.
  it.each([
    ['quizzes', 200],
    ['notes', 200],
    ['flashcards', 404],
  ])('serves a canvas board on %s as %i', async (kind, status) => {
    const json = '{"blocks": {"page": {"sys:flavour": "affine:page"}}}';
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(json));
    const board = await handleSiteRequest(
      request(`/p/${kind}/${TOKEN}/boards/asset_board`),
      env,
      fetcher
    );
    expect(board.status).toBe(status);
    if (status !== 200) return expect(fetcher).not.toHaveBeenCalled();
    expect((fetcher.mock.calls[0][0] as Request).url).toBe(
      `https://api.example.test/api/public/${kind}/${TOKEN}/boards/asset_board`
    );
    expect(board.headers.get('Content-Type')).toBe('application/json');
    expect(board.headers.get('Cache-Control')).toBe(
      'public, s-maxage=300, max-age=0, must-revalidate'
    );
    expect(await board.text()).toBe(json);
  });

  it('redirects a shared note audio to its link, uncached; images still proxy', async () => {
    const assetPath = `/p/notes/${TOKEN}/assets/asset_abc`;
    const link = 'https://b2.example.test/tide.mp3?X-Amz-Signature=s';
    const answer = (contentType: string) =>
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ contentType, url: link }))
        .mockResolvedValueOnce(new Response(new Uint8Array([137, 80, 78, 71])));
    for (const method of ['GET', 'HEAD']) {
      const audio = answer('audio/mpeg');
      const response = await handleSiteRequest(
        request(assetPath, { method }),
        env,
        audio
      );
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(link);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.body).toBeNull();
      // Only Go's answer is read; the player fetches the audio itself.
      expect(audio).toHaveBeenCalledTimes(1);
    }
    const image = await handleSiteRequest(
      request(assetPath),
      env,
      answer('image/png')
    );
    expect(image.status).toBe(200);
    expect(image.headers.get('Cache-Control')).toBe(
      'public, s-maxage=300, max-age=0, must-revalidate'
    );
    for (const contentType of ['image/svg+xml', 'application/pdf']) {
      const refused = answer(contentType);
      expect(
        (await handleSiteRequest(request(assetPath), env, refused)).status
      ).toBe(503);
      expect(refused).toHaveBeenCalledTimes(1);
    }
    // Only notes hold audio.
    expect(
      (
        await handleSiteRequest(
          request(`/p/quizzes/${TOKEN}/assets/asset_abc`),
          env,
          answer('audio/mpeg')
        )
      ).status
    ).toBe(503);
  });
});
