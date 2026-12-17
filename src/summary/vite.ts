import fs from 'node:fs/promises';
import path from 'node:path';
import type { Plugin } from 'vite';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const MSW_SHARE_LINK =
  /^(\/share\/[a-z]+\/)([a-z]+_[A-Za-z0-9_-]+)\.mswSignature0000$/;

/** Use the deployed renderer and routing (workers/site/handler.ts) for local
 * MSW, full-stack and tunnel sessions too. */
export function summaryVitePlugin(
  apiOrigin: string,
  appOrigin: string,
  useMsw: boolean,
  shareLinkSecret: string
): Plugin {
  return {
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const pathname = req.url?.split('?')[0] ?? '';
        // MSW's share links carry a placeholder signature; sign them so the
        // Worker's own check runs (src/mocks/db.ts mockSharePath).
        const placeholder = pathname.match(MSW_SHARE_LINK);
        if (placeholder && useMsw) {
          const { shareToken } = await server.ssrLoadModule(
            '/src/lib/shareLink.ts'
          );
          res.statusCode = 302;
          res.setHeader(
            'Location',
            `${placeholder[1]}${await shareToken(shareLinkSecret, placeholder[2])}${req.url?.slice(pathname.length) ?? ''}`
          );
          return res.end();
        }
        if (
          !['/w/', '/p/', '/share/'].some((prefix) =>
            pathname.startsWith(prefix)
          )
        )
          return next();
        try {
          const { handleSiteRequest } = await server.ssrLoadModule(
            '/workers/site/handler.ts'
          );
          // Vite's CLI port and loopback host can differ from VITE_PORT.
          // The film frame's policy needs the origin actually serving the note.
          const host = req.headers.host;
          const origin =
            appOrigin.startsWith('http://') && host && LOCAL_HOST.test(host)
              ? 'http://' + host
              : appOrigin;
          const request = new Request(new URL(req.url ?? '/', origin), {
            method: req.method,
          });
          // Browser MSW cannot intercept the Worker's server-side requests;
          // answer them from the same handlers here.
          const fetchMocked: typeof fetch = async (input) => {
            const upstream =
              input instanceof Request ? input : new Request(String(input));
            const url = new URL(upstream.url);
            if (url.pathname.startsWith('/api/public/workspaces/')) {
              const { mockWorkspaceSummary, mockThumbnail } =
                await server.ssrLoadModule('/src/mocks/workspaceSummary.ts');
              const [, , , , token, route, ref] = url.pathname.split('/');
              const id = token.split('.')[0];
              if (route === 'thumbnails') {
                const thumb = mockThumbnail(id, ref);
                return thumb
                  ? Response.json({
                      contentType: 'image/webp',
                      url: new URL(thumb, origin).href,
                    })
                  : new Response(null, { status: 404 });
              }
              const summary = mockWorkspaceSummary(id);
              return summary
                ? Response.json(summary)
                : new Response(null, { status: 404 });
            }
            // The thumbnail proxy's second fetch reads a Vite fixture.
            if (typeof input === 'string' && url.origin === origin)
              return fetch(input);
            const [{ getResponse }, { handlers }] = await Promise.all([
              import('msw'),
              server.ssrLoadModule('/src/mocks/handlers.ts'),
            ]);
            return (
              (await getResponse(handlers, upstream, {
                baseUrl: url.origin,
              })) ?? new Response(null, { status: 404 })
            );
          };
          const servePage = () =>
            handleSiteRequest(
              request,
              {
                API_ORIGIN: apiOrigin,
                APP_ORIGIN: origin,
                ASSETS: {
                  // The Worker asks for summary.html or share.html, and for the
                  // stylesheets it inlines, which this dev server serves.
                  fetch: async (asset: Request) => {
                    const { pathname } = new URL(asset.url);
                    if (
                      pathname !== '/share.html' &&
                      pathname !== '/summary.html'
                    )
                      return fetch(
                        new URL(pathname, `http://${req.headers.host}`)
                      );
                    return new Response(
                      await server.transformIndexHtml(
                        pathname,
                        await fs.readFile(
                          path.resolve(server.config.root, pathname.slice(1)),
                          'utf8'
                        )
                      ),
                      {
                        headers: {
                          'Content-Type': 'text/html; charset=utf-8',
                        },
                      }
                    );
                  },
                },
                SHARE_LINK_SECRET: shareLinkSecret,
              },
              useMsw ? fetchMocked : fetch
            );
          // A fresh visitor requests server-rendered media before the
          // browser's service worker starts. Use its same /p/ fixtures here.
          const response: Response =
            useMsw &&
            pathname.startsWith('/p/') &&
            !pathname.startsWith('/p/workspaces/')
              ? await fetchMocked(request)
              : await servePage();
          res.statusCode = response.status;
          response.headers.forEach((value, key) => {
            res.setHeader(key, value);
          });
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) {
          next(error);
        }
      });
    },
    name: 'capy-workspace-summary',
  };
}
