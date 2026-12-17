import { DRAWING_BOARD_MAX } from '../../src/api/limits.generated';
import { verifiedShareToken } from '../../src/lib/shareLink';
import {
  SHARE_READ_HEADER,
  shareReadHeader,
  visitorAddress,
} from './shareRead';

/**
 * Images of shared standalone quizzes, flashcard sets and notes, a shared
 * note's audio, and a quiz's canvas boards as board JSON (a shared quiz's, or
 * one a shared note embeds), for signed-out visitors (the pages themselves render in
 * handler.ts). Every route verifies the share token first, so forged links
 * never reach the API. Images are cached by Workers Cache for five minutes,
 * like the pages; Go verifies the token again and reads privacy live. Audio
 * redirects, uncached, to the short-lived bucket link Go signs, which the
 * player reads in ranges (Epo 2026-10-15). A check posts straight to
 * `/api/public/.../grade`: a Worker subrequest reaches the API without the
 * visitor's IP, which the rate limit keys on.
 *
 *   GET /p/{quizzes|flashcards|notes}/{token}/assets/{assetId} → image bytes
 *   GET /p/{quizzes|flashcards|notes}/{token}/models/{assetId} → model JSON on demand
 *   GET /p/notes/{token}/assets/{assetId} → 302 to the audio's link
 *   GET /p/{kind}/{token}/images/cover → current uploaded banner
 *   GET /p/workspaces/{token}/thumbnails/{ref} → a small WebP
 *   GET /p/{quizzes|notes}/{token}/boards/{assetId} → a board's board JSON
 */

const COVER_ROUTE =
  /^\/p\/(workspaces|quizzes|flashcards|notes)\/([^/]+)\/(images)\/(cover)$/;
const ROUTE =
  /^\/p\/(quizzes|flashcards|notes)\/([^/]+)\/(assets|boards|models)\/(asset_[A-Za-z0-9_-]{1,64})$/;
const THUMBNAIL_ROUTE =
  /^\/p\/(workspaces)\/(ws_[\w-]+\.[\w-]+)\/(thumbnails)\/([a-f0-9]{32})$/;
/** Workers Cache (wrangler.jsonc) keeps a shared render for five minutes and
 * answers repeats without running the Worker; browsers revalidate every time,
 * so an unshared item disappears once the cached copy expires. */
export const SHARED_CACHE = 'public, s-maxage=300, max-age=0, must-revalidate';
const JSON_LIMIT = 64 * 1024;
const ASSET_LIMIT = 20 * 1024 * 1024;
// A board as Go answers it: the compact board JSON it stored (Postgres `json`
// keeps it as sent, at most DRAWING_BOARD_MAX) and its encoder's newline.
const BOARD_LIMIT = DRAWING_BOARD_MAX + 1;
// The editor asset image types (server/internal/httpapi/editor_assets.go):
// never SVG, so nothing served here can script, and never AVIF.
const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
// The audio types a note's asset may have (server/internal/httpapi/editor_assets.go).
const AUDIO_TYPES = new Set([
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'audio/flac',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
]);

const respond = (
  body: BodyInit | null,
  status: number,
  extra: Record<string, string> = {}
) =>
  new Response(body, {
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      ...extra,
    },
    status,
  });
const MESSAGES: Record<number, string> = {
  404: 'not found',
  422: 'material_content_unreadable',
};
const error = (status: number) =>
  respond(
    JSON.stringify({ message: MESSAGES[status] ?? 'unavailable' }),
    status,
    {
      'Content-Type': 'application/json',
    }
  );

async function bounded(
  body: ReadableStream<Uint8Array> | null,
  limit: number
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new RangeError('Body too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** `production`: the production app on its own origin, whose share banners
 * search engines may index (Epo 2026-12-17). */
export async function handlePublicRequest(
  request: Request,
  apiOrigin: string,
  secret: string,
  fetcher: typeof fetch,
  production: boolean
): Promise<Response> {
  const url = new URL(request.url);
  const match =
    url.pathname.match(ROUTE) ??
    url.pathname.match(THUMBNAIL_ROUTE) ??
    url.pathname.match(COVER_ROUTE);
  if (!match) return error(404);
  const [, kind, token, route, assetId] = match;
  // A drawn canvas's or sample answer's board, a quiz's (boardAsset.ts).
  const board = route === 'boards';
  if (board && kind === 'flashcards') return error(404);
  if (!(await verifiedShareToken(secret, token))) return error(404);

  if (request.method !== 'GET' && request.method !== 'HEAD')
    return respond(null, 405, { Allow: 'GET, HEAD' });
  const head = (response: Response) =>
    request.method === 'HEAD' ? new Response(null, response) : response;
  const path = `/api/public/${kind}/${token}/${route === 'models' ? 'assets' : route}/${assetId}`;
  const upstream = await fetcher(
    new Request(`${apiOrigin}${path}`, {
      headers: {
        Accept: 'application/json',
        [SHARE_READ_HEADER]: await shareReadHeader(
          secret,
          visitorAddress(request),
          path
        ),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })
  );
  if ([401, 403, 404].includes(upstream.status)) {
    await upstream.body?.cancel();
    return error(404);
  }
  // The shared note's stored content is unreadable (422
  // `material_content_unreadable`): final, not an outage to retry.
  if (upstream.status === 422) {
    await upstream.body?.cancel();
    return error(422);
  }
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return error(503);
  }
  // Go answers the board itself, JSON the page parses and never renders.
  if (board)
    return head(
      respond(await bounded(upstream.body, BOARD_LIMIT), 200, {
        'Cache-Control': SHARED_CACHE,
        'Content-Type': 'application/json',
      })
    );
  const asset = JSON.parse(
    new TextDecoder().decode(await bounded(upstream.body, JSON_LIMIT))
  ) as { contentType?: unknown; url?: unknown; modelUrl?: unknown };
  if (route === 'models') {
    if (typeof asset.modelUrl !== 'string') return error(404);
    const model = await fetcher(asset.modelUrl, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!model.ok) {
      await model.body?.cancel();
      return error(503);
    }
    return head(
      respond(await bounded(model.body, 256 * 1024), 200, {
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json',
      })
    );
  }
  if (typeof asset.url !== 'string' || typeof asset.contentType !== 'string')
    return error(503);
  if (
    route === 'assets' &&
    kind === 'notes' &&
    AUDIO_TYPES.has(asset.contentType)
  )
    return respond(null, 302, { Location: asset.url });
  const thumbnail = route === 'thumbnails';
  if (
    thumbnail
      ? asset.contentType !== 'image/webp'
      : !IMAGE_TYPES.has(asset.contentType)
  )
    return error(503);
  const image = await fetcher(asset.url, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!image.ok) {
    await image.body?.cancel();
    return error(503);
  }
  const response = respond(
    await bounded(image.body, thumbnail ? 128 * 1024 : ASSET_LIMIT),
    200,
    {
      'Cache-Control': SHARED_CACHE,
      'Content-Type': asset.contentType,
    }
  );
  if (production && route === 'images') response.headers.delete('X-Robots-Tag');
  return head(response);
}
