import { HttpResponse, http } from 'msw';
import type { EditorAssetItem } from '@/api/types';
import { fromBase64, toBase64 } from '@/features/blocksuite/base64';
import {
  type BoardJson,
  boardFromJson,
  boardToJson,
} from '@/features/blocksuite/boardJson';
import { modelAsset, splitPicture } from '@/lib/modelPicture';
import { coverEmbed, forgetCoverImage } from './covers';
import {
  cancelMockUpload,
  openMockUpload,
  takeMockUpload,
} from './directUploads';
import glycine from './fixtures/glycine.webp';

// Inline SVG so the seed needs no binary fixture or network.
const cellDiagram = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540">
<rect width="960" height="540" fill="#e9f3ee"/>
<ellipse cx="480" cy="270" rx="360" ry="210" fill="#cfe8dc" stroke="#2f7d56" stroke-width="10"/>
<circle cx="440" cy="250" r="86" fill="#b9a8ec" stroke="#5b4aa8" stroke-width="8"/>
<circle cx="420" cy="235" r="26" fill="#5b4aa8"/>
<ellipse cx="660" cy="200" rx="70" ry="34" fill="#ffcc61" stroke="#a9772a" stroke-width="6"/>
<ellipse cx="640" cy="350" rx="62" ry="30" fill="#ffcc61" stroke="#a9772a" stroke-width="6"/>
<ellipse cx="270" cy="360" rx="58" ry="28" fill="#ffcc61" stroke="#a9772a" stroke-width="6"/>
<circle cx="300" cy="190" r="14" fill="#f35a71"/><circle cx="560" cy="420" r="12" fill="#f35a71"/>
<circle cx="760" cy="280" r="12" fill="#f35a71"/>
</svg>`;

// The region under y = x² from 0 to 2, for Calculus II's area questions.
const areaFigure = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540">
<rect width="960" height="540" fill="#f4f1fb"/>
<path d="M120 460 Q 360 460 600 100 L 600 460 Z" fill="#b9a8ec" opacity="0.8"/>
<path d="M120 460 Q 360 460 600 100" fill="none" stroke="#5b4aa8" stroke-width="8"/>
<line x1="80" y1="460" x2="880" y2="460" stroke="#2b2b2b" stroke-width="5"/>
<line x1="120" y1="500" x2="120" y2="60" stroke="#2b2b2b" stroke-width="5"/>
<line x1="600" y1="452" x2="600" y2="476" stroke="#2b2b2b" stroke-width="5"/>
</svg>`;

const svgUrl = (svg: string) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

const assets: Record<
  string,
  { name: string; url: string; contentType?: string }
> = {
  asset_mock_area_figure: {
    name: 'area-under-curve.svg',
    url: svgUrl(areaFigure),
  },
  asset_mock_cell_diagram: {
    name: 'animal-cell.svg',
    url: svgUrl(cellDiagram),
  },
  asset_model_glycine: {
    contentType: 'image/webp',
    name: 'glycine.webp',
    url: glycine,
  },
};

/** A seeded picture, an SVG, served under `id`: e.g. a drawn canvas's. */
export const mockSvgAsset = (id: string, name: string, svg: string) => {
  assets[id] = { name, url: svgUrl(svg) };
};

const models = new Map<string, string>();
type MockAssetUpload = {
  model3d?: boolean;
  contentType: string;
  name: string;
  purpose: 'image' | 'audio';
  sizeBytes: number;
};

// Uploads keep their bytes as an object URL so resolve serves them back; a
// bank question's names no material.
const uploads = new Map<string, MockAssetUpload & { materialId?: string }>();

/** Board assets (base64 snapshots), served as board JSON as the server keeps
 * them in their rows: e.g. a drawing question's sample answer. */
export const mockBoardAssets = new Map<string, string>();

const boardJsonOf = (board: string) => boardToJson(fromBase64(board));

/** A material's uploaded image assets: what a canvas save may name. */
export const mockImageAssets = (materialId: string) =>
  [...uploads]
    .filter(
      ([, upload]) =>
        upload.materialId === materialId && upload.purpose === 'image'
    )
    .map(([id]) => id);

/** The viewer's images and audio (M16) as GET /api/items lists them: one in a
 * set it can open, one in a note it can no longer open, a bank question's film
 * and a cover image.
 * Deletes splice it. */
export const embeds: EditorAssetItem[] = [
  {
    assetId: 'asset_mock_cell_diagram',
    createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    lostAccess: false,
    materialId: 'dk_1',
    materialKind: 'flashcards',
    materialTitle: 'Cell organelles',
    name: 'animal-cell.svg',
    purpose: 'image',
    sizeBytes: 1240,
    workspaceId: 'ws_bio',
    workspaceName: 'Biology 101',
  },
  {
    assetId: 'asset_mock_lost_figure',
    createdAt: new Date(Date.now() - 12 * 86_400_000).toISOString(),
    lostAccess: true,
    materialKind: 'note',
    materialTitle: 'Cell division recap',
    name: 'mitosis-stages.png',
    purpose: 'image',
    sizeBytes: 482_000,
    workspaceName: 'Study group',
  },
  {
    assetId: 'f_mock_bank_film',
    bank: true,
    createdAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    lostAccess: false,
    materialKind: 'quiz',
    materialTitle: '',
    name: 'Mitosis stages.cmv',
    purpose: 'film',
    sizeBytes: 148_000,
    workspaceName: '',
  },
  coverEmbed,
];

async function mockModel(id: string) {
  if (id === 'asset_model_glycine')
    return HttpResponse.json((await import('./fixtures/glycine.json')).default);
  const model = models.get(id);
  return model
    ? HttpResponse.text(model)
    : new HttpResponse(null, { status: 404 });
}
export const editorAssetHandlers = [
  http.get('/api/mock-model/:id', ({ params }) => mockModel(String(params.id))),
  http.get('/p/:kind/:token/models/:id', ({ params }) =>
    mockModel(String(params.id))
  ),
  // Signed-out share pages load images, and a quiz's canvas boards, through
  // the site Worker's routes.
  http.get('/p/:kind/:token/boards/:assetId', ({ params }) => {
    const board = mockBoardAssets.get(String(params.assetId));
    if (board === undefined) return new HttpResponse(null, { status: 404 });
    return HttpResponse.json(boardJsonOf(board));
  }),
  http.get('/p/:kind/:token/assets/:assetId', async ({ params }) => {
    const asset = assets[String(params.assetId)];
    if (!asset) return new HttpResponse(null, { status: 404 });
    return new HttpResponse(await (await fetch(asset.url)).blob());
  }),
  // Mirrors the direct upload: the create answers a PUT to the mock bucket,
  // and the complete makes the asset from its bytes. A bank question's
  // uploads (Epo 2026-12-08) go the same way, naming no material.
  ...[
    '/api/materials/:id/editor-assets/uploads',
    '/api/item-banks/:id/question-uploads',
  ].flatMap((base) => [
    http.post(base, async ({ request }) => {
      const body = (await request.json()) as MockAssetUpload;
      return openMockUpload(body);
    }),
    http.post(`${base}/:uploadId/complete`, async ({ params }) => {
      const upload = takeMockUpload<MockAssetUpload>(String(params.uploadId));
      if (upload instanceof Response) return upload;
      const { bytes, metadata: body } = upload;
      const id = `asset_${body.model3d ? 'model' : 'mock'}_${crypto.randomUUID()}`;
      let still = bytes;
      if (body.model3d) {
        const split = await splitPicture(bytes);
        still = split.still;
        const ref = JSON.parse(split.model) as { assetId?: string };
        models.set(
          id,
          ref.assetId
            ? await (await mockModel(ref.assetId)).text()
            : split.model
        );
      }
      uploads.set(id, {
        ...body,
        materialId: base.startsWith('/api/materials')
          ? String(params.id)
          : undefined,
      });
      assets[id] = { name: body.name, url: URL.createObjectURL(still) };
      return HttpResponse.json(
        {
          assetId: id,
          completedAt: new Date().toISOString(),
          contentType: body.contentType,
          createdAt: new Date().toISOString(),
          name: body.name,
          purpose: body.purpose,
          sizeBytes: bytes.size,
          status: 'ready',
          workspaceId: '',
        },
        { status: 201 }
      );
    }),
    http.delete(`${base}/:uploadId`, ({ params }) =>
      cancelMockUpload(String(params.uploadId))
    ),
  ]),
  // A quiz's or bank question's board, posted as board JSON (Epo 2026-12-12).
  ...['/api/materials/:id/boards', '/api/item-banks/:id/question-boards'].map(
    (path) =>
      http.post(path, async ({ request }) => {
        const { board } = (await request.json()) as { board: BoardJson };
        const id = `asset_mock_${crypto.randomUUID()}`;
        const doc = toBase64(boardFromJson(board));
        mockBoardAssets.set(id, doc);
        return HttpResponse.json(
          { assetId: id, sizeBytes: JSON.stringify(board).length },
          { status: 201 }
        );
      })
  ),
  http.get('/api/editor-assets/:id/board', ({ params }) => {
    const board = mockBoardAssets.get(String(params.id));
    if (board === undefined) return new HttpResponse(null, { status: 404 });
    return HttpResponse.json(boardJsonOf(board));
  }),
  http.delete('/api/editor-assets/:id', ({ params }) => {
    const i = embeds.findIndex((item) => item.assetId === params.id);
    if (i < 0) return new HttpResponse(null, { status: 404 });
    embeds.splice(i, 1);
    forgetCoverImage(String(params.id));
    return new HttpResponse(null, { status: 204 });
  }),
  http.get('/api/editor-assets/:id/resolve', async ({ params, request }) => {
    const resolved = await resolveMockAsset(
      String(params.id),
      new URL(request.url).searchParams.get('model') === '1'
    );
    return resolved
      ? HttpResponse.json(resolved)
      : new HttpResponse(null, { status: 404 });
  }),
  http.post('/api/editor-assets/check', async ({ request }) => {
    const { ids } = (await request.json()) as { ids: string[] };
    const assets = await Promise.all(
      [...new Set(ids)].map(async (assetId) => {
        const resolved = await resolveMockAsset(assetId);
        return resolved
          ? { ...resolved, readable: true }
          : { assetId, readable: false };
      })
    );
    return HttpResponse.json({ assets });
  }),
];

/** An asset as `resolve` answers it, or null where it 404s. */
async function resolveMockAsset(id: string, model = false) {
  const board = mockBoardAssets.get(id);
  if (board !== undefined)
    return {
      assetId: id,
      contentType: 'application/json',
      name: 'board.json',
      purpose: 'board',
      sizeBytes: board.length,
    };
  const asset = assets[id];
  if (!asset) return null;
  return {
    assetId: id,
    contentType:
      uploads.get(id)?.contentType ?? asset.contentType ?? 'image/svg+xml',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    materialId: uploads.get(id)?.materialId,
    name: asset.name,
    purpose: uploads.get(id)?.purpose ?? 'image',
    sizeBytes: uploads.get(id)?.sizeBytes ?? asset.url.length,
    ...(model && modelAsset(id) && { modelUrl: '/api/mock-model/' + id }),
    url: asset.url,
  };
}
