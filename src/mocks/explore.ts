import { HttpResponse, http } from 'msw';
import type {
  ExploreAuthor,
  ExploreCounts,
  ExploreItem,
  ExploreItemKind,
} from '@/api/types';
import { materialCover } from './covers';
import {
  materialPreview,
  materials,
  publicMaterialAuthors,
  publicWorkspaceExtras,
  publicWorkspaces,
} from './db';

/** GET /api/explore as the gateway answers it (store/explore.go): every
 * public workspace, bank, quiz and flashcard set, one kind or all; `q`
 * matches names case-folded or within a few typos (`typos`), with every
 * kind's hit count; newest, last updated, A–Z or best match; one author's;
 * offset pages for a cursor. Unlike the server it keeps every typo'd hit, not
 * only while fewer than three of its kind are closer. */

const workspaceItems = (): ExploreItem[] =>
  publicWorkspaces.map((ws) => ({
    author: publicWorkspaceExtras[ws.id].author,
    createdAt: ws.createdAt,
    description: ws.description,
    fileCount: ws.fileCount,
    iconId: ws.iconId,
    id: ws.id,
    kind: 'workspace',
    name: ws.name,
    tags: ws.tags.map((tag) => tag.value),
    updatedAt: publicWorkspaceExtras[ws.id].updatedAt,
    ...(ws.cover ? { cover: ws.cover } : {}),
  }));

/** Explore's public quizzes and sets, others' and the caller's own
 * standalone ones: their material rows, with the stored preview Files draws,
 * its count and their cover. */
const materialItems = (me: ExploreAuthor): ExploreItem[] =>
  materials.flatMap((mt): ExploreItem[] => {
    const author =
      publicMaterialAuthors[mt.id] ??
      (mt.isOwner && mt.privacy === 'public' && !mt.workspaceId
        ? me
        : undefined);
    const preview = materialPreview(mt);
    if (
      !(author && preview && (mt.kind === 'quiz' || mt.kind === 'flashcards'))
    )
      return [];
    return [
      {
        author,
        createdAt: mt.createdAt,
        description: mt.description,
        id: mt.id,
        kind: mt.kind,
        name: mt.title,
        preview,
        tags: mt.tags?.map((tag) => tag.value),
        updatedAt: mt.updatedAt,
        ...materialCover(mt.id),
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

/** Edits between two words (Levenshtein). */
function distance(a: string, b: string) {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row[j] = Math.min(
        previous[j] + 1,
        row[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    previous = row;
  }
  return previous[b.length];
}

const words = (value: string) => value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The edits `name` needs to hold every word of `q`, as the server's
 * search_typos: a word the name holds costs none; else its nearest name word
 * (or that word's start) may be off by one edit from 5 letters, two from 9;
 * undefined when a word is further off. */
function typos(name: string, q: string) {
  let sum = 0;
  for (const word of words(q)) {
    const allowed = word.length >= 9 ? 2 : word.length >= 5 ? 1 : 0;
    const off = name.includes(word)
      ? 0
      : Math.min(
          ...words(name).map((w) =>
            Math.min(distance(w, word), distance(w.slice(0, word.length), word))
          )
        );
    if (off > allowed) return;
    sum += off;
  }
  return sum;
}

const unprocessable = (detail: string) =>
  HttpResponse.json({ detail, status: 422 }, { status: 422 });

export const exploreHandlers = (
  me: () => ExploreAuthor,
  banks: (me: ExploreAuthor) => ExploreItem[]
) => [
  http.get('/api/explore', ({ request }) => {
    const search = new URL(request.url).searchParams;
    const kind = search.get('kind');
    if (!kind) return unprocessable('kind is required');
    const q = (search.get('q') ?? '').trim().toLowerCase();
    const sort = search.get('sort') ?? 'newest';
    if (sort === 'match' && !q) return unprocessable('match needs q');
    const author = search.get('author');
    const every = [
      ...workspaceItems(),
      ...banks(me()),
      ...materialItems(me()),
    ].filter((item) => !author || item.author.id === author);
    const matchesTag = (item: ExploreItem) =>
      item.tags?.some((tag) => tag.toLowerCase().includes(q)) ?? false;
    const hits = q
      ? every.filter(
          (item) => matchesTag(item) || typos(searchName(item), q) !== undefined
        )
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
        // Best match: the query as typed, then fewer typos, then newest.
        if (sort === 'match') {
          const asTyped =
            Number(matchesTag(b) || searchName(b).includes(q)) -
            Number(matchesTag(a) || searchName(a).includes(q));
          const closer =
            (typos(searchName(a), q) ?? 0) - (typos(searchName(b), q) ?? 0);
          if (asTyped || closer) return asTyped || closer;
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
