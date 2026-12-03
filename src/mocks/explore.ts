import { HttpResponse, http } from 'msw';
import type { ExploreCounts, ExploreItem, ExploreItemKind } from '@/api/types';
import {
  materialPreview,
  materials,
  publicMaterialAuthors,
  publicWorkspaceAuthors,
  publicWorkspaces,
} from './db';

/** GET /api/explore as the gateway answers it (store/explore.go): every
 * public workspace, bank, quiz and flashcard set, one kind or all; `q`
 * matches names case-folded (the server also tolerates typos), with every
 * kind's hit count; newest, last updated, A–Z or best match; one author's;
 * offset pages for a cursor. */

const workspaceItems = (): ExploreItem[] =>
  publicWorkspaces.map((ws) => ({
    author: publicWorkspaceAuthors[ws.id],
    createdAt: ws.createdAt,
    fileCount: ws.fileCount,
    iconId: ws.iconId,
    id: ws.id,
    kind: 'workspace',
    name: ws.name,
    updatedAt: ws.createdAt,
    ...(ws.cover ? { cover: ws.cover } : {}),
  }));

/** Explore's public quizzes and sets: their material rows, with the stored
 * preview Files draws and its count. */
const materialItems = (): ExploreItem[] =>
  materials.flatMap((mt): ExploreItem[] => {
    const author = publicMaterialAuthors[mt.id];
    const preview = materialPreview(mt);
    if (
      !(author && preview && (mt.kind === 'quiz' || mt.kind === 'flashcards'))
    )
      return [];
    return [
      {
        author,
        createdAt: mt.createdAt,
        id: mt.id,
        kind: mt.kind,
        name: mt.title,
        preview,
        updatedAt: mt.updatedAt,
        ...(mt.workspaceId ? { workspaceId: mt.workspaceId } : {}),
        ...(preview.kind === 'quiz'
          ? { questionCount: preview.questionCount }
          : preview.kind === 'flashcards'
            ? { cardCount: preview.cardCount }
            : {}),
      },
    ];
  });

/** The name a query matches: a default bank's is "<author>’s bank". */
const searchName = (item: ExploreItem) =>
  (item.kind === 'bank' && item.isDefault
    ? `${item.author.name}’s bank`
    : item.name
  ).toLowerCase();

const unprocessable = (detail: string) =>
  HttpResponse.json({ detail, status: 422 }, { status: 422 });

export const exploreHandlers = (banks: () => ExploreItem[]) => [
  http.get('/api/explore', ({ request }) => {
    const search = new URL(request.url).searchParams;
    const kind = search.get('kind');
    if (!kind) return unprocessable('kind is required');
    const q = (search.get('q') ?? '').trim().toLowerCase();
    const sort = search.get('sort') ?? 'newest';
    if (sort === 'match' && !q) return unprocessable('match needs q');
    const author = search.get('author');
    const every = [...workspaceItems(), ...banks(), ...materialItems()].filter(
      (item) => !author || item.author.id === author
    );
    const hits = q
      ? every.filter((item) => searchName(item).includes(q))
      : every;
    const counted = (of: ExploreItemKind) =>
      hits.filter((item) => item.kind === of).length;
    const counts: ExploreCounts = {
      all: hits.length,
      bank: counted('bank'),
      flashcards: counted('flashcards'),
      quiz: counted('quiz'),
      workspace: counted('workspace'),
    };
    const listed = hits
      .filter((item) => kind === 'all' || item.kind === kind)
      .sort((a, b) => {
        if (sort === 'name') return searchName(a).localeCompare(searchName(b));
        if (sort === 'updated') return b.updatedAt.localeCompare(a.updatedAt);
        // Best match: where the query starts in the name, then newest.
        if (sort === 'match') {
          const at = searchName(a).indexOf(q) - searchName(b).indexOf(q);
          if (at !== 0) return at;
        }
        return b.createdAt.localeCompare(a.createdAt);
      });
    const start = Number(search.get('cursor') || 0);
    const end = start + Number(search.get('limit') || 50);
    return HttpResponse.json({
      items: listed.slice(start, end),
      ...(end < listed.length ? { nextCursor: String(end) } : {}),
      ...(q ? { counts } : {}),
    });
  }),
];
