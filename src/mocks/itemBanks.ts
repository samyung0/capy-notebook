import { HttpResponse, http } from 'msw';
import type {
  AssignmentFormReq,
  CoverConfig,
  ExploreAuthor,
  ExploreItem,
  ItemBank,
  ItemBankPrivacy,
  ItemBankQuestion,
  ItemBankRole,
  ItemBankShare,
  ItemBankShareRole,
  Material,
  PlanTier,
  UpdateItemBankReq,
  Workspace,
} from '@/api/types';
import { PLAN_LIMITS } from '@/features/billing/planLimits';
import type { Question } from '@/features/questions/types';
import { learnerView } from './answerKeys';
import { addMockGradedQuiz } from './assignments';
import { biologyQuizQuestions } from './biologyQuiz';
import { coverWrite, demoImageCover } from './covers';
import {
  exploreAuthors,
  heartQuestions,
  mitosisQuestions,
  physicsQuestions,
  quadraticQuestions,
} from './publicMaterials';

/** Item banks (todo-question-banks.md), as the gateway keeps them: each has
 * an owner; its owner shares it with workspaces, whose owner and editors may
 * view or edit it, by link, whose holders may view it, and publicly, which
 * lists it on Explore for anyone to view. The caller's own are `owner: 'me'`;
 * three of others' reach them through Biology 101 (a link bank of theirs only
 * once its link is redeemed), and five public ones only through Explore. */
interface MockBank {
  /** Its card cover as reads answer it (signedCover). */
  cover?: CoverConfig;
  description: string;
  id: string;
  isDefault: boolean;
  name: string;
  /** 'me' for the caller's own. */
  owner: 'me' | ExploreAuthor;
  privacy: ItemBankPrivacy;
  questions: ItemBankQuestion[];
  shares: { role: ItemBankShareRole; workspaceId: string }[];
  updatedAt: string;
}

const at = (hoursAgo: number) =>
  new Date(Date.now() - hoursAgo * 3_600_000).toISOString();

const seedTags = [
  ['respiration', 'organelles'],
  ['osmosis', 'practical'],
  ['cells', 'membranes'],
  ['membranes'],
  ['osmosis'],
  ['quadratics'],
  ['reading'],
  ['cells'],
];
/** Public banks' topics, as a teacher tags a unit. */
const transportTags = [
  ['osmosis', 'diffusion'],
  ['water potential'],
  ['osmosis'],
  ['active transport'],
  ['diffusion', 'surface area'],
  ['osmosis', 'practical'],
];

const quadTags = [['quadratics'], ['discriminant'], ['roots']];
const heartTags = [['heart', 'diagrams'], ['heart'], ['circulation']];
const plantTags = [
  ['photosynthesis', 'limiting factors'],
  ['light intensity'],
  ['photosynthesis'],
  ['carbon dioxide'],
];

/** `count` of the pool's questions (the Biology quiz's by default), round
 * again past its end, each with fresh ids, its topics dropped and tags of its
 * own; the first is the newest. */
function seeded(
  bank: string,
  count: number,
  tags = seedTags,
  /** The pool question it starts from, so banks lead with different ones. */
  start = 0,
  pool: Question[] = biologyQuizQuestions
): ItemBankQuestion[] {
  return Array.from({ length: count }, (_, i) => {
    const { topicIds: _topics, ...question } = structuredClone(
      pool[(start + i) % pool.length]
    );
    return {
      createdAt: at(24 * (i + 1)),
      id: `bq_${bank}_${i}`,
      question: { ...question, id: `q_${bank}_${i}` },
      tags: tags[i % tags.length],
      updatedAt: at(24 * (i + 1)),
    };
  });
}

/** Biology 101's chemistry teacher. */
const LEE: ExploreAuthor = { id: 'u_lee', name: 'Ms Lee' };

const banks: MockBank[] = [
  {
    description: '',
    id: 'bk_me',
    isDefault: true,
    name: '',
    owner: 'me',
    privacy: 'private',
    questions: seeded('bk_me', 6),
    shares: [],
    updatedAt: at(2),
  },
  {
    description:
      'Cell structure, membranes and transport for Biology 101.\nEvery question has a full mark scheme.',
    id: 'bk_cells',
    isDefault: false,
    name: 'Biology — cells',
    owner: 'me',
    privacy: 'private',
    questions: seeded('bk_cells', 14),
    shares: [{ role: 'editor', workspaceId: 'ws_bio' }],
    updatedAt: at(26),
  },
  {
    description: '',
    id: 'bk_hkdse',
    isDefault: false,
    name: 'HKDSE practice',
    owner: 'me',
    privacy: 'link',
    questions: seeded('bk_hkdse', 5),
    shares: [],
    updatedAt: at(24 * 5),
  },
  {
    description: 'Shared by the chemistry team.',
    id: 'bk_chem10',
    isDefault: false,
    name: 'Year 10 Chemistry',
    owner: LEE,
    privacy: 'private',
    questions: seeded('bk_chem10', 9),
    shares: [{ role: 'editor', workspaceId: 'ws_bio' }],
    updatedAt: at(24 * 6),
  },
  {
    // Another person's default bank: it reads "Ms Lee’s bank".
    description: '',
    id: 'bk_lee',
    isDefault: true,
    name: '',
    owner: LEE,
    privacy: 'private',
    questions: seeded('bk_lee', 4),
    shares: [{ role: 'viewer', workspaceId: 'ws_bio' }],
    updatedAt: at(24 * 8),
  },
  {
    description: '',
    id: 'bk_science',
    isDefault: false,
    name: 'Science department',
    owner: { id: 'u_wong', name: 'Mr Wong' },
    privacy: 'link',
    questions: seeded('bk_science', 12),
    shares: [{ role: 'viewer', workspaceId: 'ws_bio' }],
    updatedAt: at(24 * 9),
  },
  {
    // The caller's own on Explore: a gaps question leads it.
    description: 'Short checks on aerobic and anaerobic respiration.',
    id: 'bk_resp',
    isDefault: false,
    name: 'Respiration check-ins',
    owner: 'me',
    privacy: 'public',
    questions: seeded('bk_resp', 7, seedTags, 10),
    shares: [],
    updatedAt: at(30),
  },
  // Others' public banks, reached only through Explore (Epo 2026-12-03): a
  // default bank, named ones with and without a description, one question
  // to 120, each led by another kind of question.
  {
    // A graph and a single choice.
    description:
      'Diffusion, osmosis and active transport, with every required practical. Marked to the AQA scheme.',
    id: 'bk_pub_osmosis',
    isDefault: false,
    name: 'GCSE Biology: Osmosis & Diffusion',
    owner: exploreAuthors.lee,
    privacy: 'public',
    questions: seeded('bk_pub_osmosis', 16, transportTags, 6),
    shares: [],
    updatedAt: at(4),
  },
  {
    cover: { color: '#1b9e6f', pattern: 'waves', style: 'abstract' },
    // A chart over a multi-part open question.
    description: 'Light, carbon dioxide and temperature as limiting factors.',
    id: 'bk_pub_plants',
    isDefault: false,
    name: 'IGCSE Biology: Photosynthesis and its limiting factors',
    owner: exploreAuthors.lee,
    privacy: 'public',
    questions: seeded('bk_pub_plants', 11, plantTags, 9),
    shares: [],
    updatedAt: at(24 * 3),
  },
  {
    // A short answer under a stem with LaTeX units.
    description: 'Water potential calculations and their practicals.',
    id: 'bk_pub_water',
    isDefault: false,
    name: 'A-level Biology: Water potential',
    owner: exploreAuthors.okafor,
    privacy: 'public',
    questions: seeded('bk_pub_water', 9, transportTags, 3),
    shares: [],
    updatedAt: at(24 * 2),
  },
  {
    // A default bank made public: it reads "Ms Okafor’s bank". Multi-select.
    description: '',
    id: 'bk_pub_okafor',
    isDefault: true,
    name: '',
    owner: exploreAuthors.okafor,
    privacy: 'public',
    questions: seeded('bk_pub_okafor', 5, seedTags, 2),
    shares: [],
    updatedAt: at(24 * 11),
  },
  {
    cover: demoImageCover('cells', '#7c1d3f', 0.5, 0.4),
    // An image: one diagram, three questions.
    description: 'Chambers, valves and vessels from one labelled diagram.',
    id: 'bk_pub_heart',
    isDefault: false,
    name: 'The human heart: labelled diagrams',
    owner: exploreAuthors.okafor,
    privacy: 'public',
    questions: seeded('bk_pub_heart', 3, heartTags, 0, heartQuestions),
    shares: [],
    updatedAt: at(9),
  },
  {
    cover: { color: '#c48a00', pattern: 'squares', style: 'geo' },
    // Matching, and 120 questions.
    description: 'Cell structure and function for AP Biology Unit 2.',
    id: 'bk_pub_ap',
    isDefault: false,
    name: 'AP Biology Unit 2: Cell structure and function',
    owner: exploreAuthors.prep,
    privacy: 'public',
    questions: seeded('bk_pub_ap', 120, seedTags, 5),
    shares: [],
    updatedAt: at(24 * 7),
  },
  {
    cover: { color: '#7866cf', kind: 'math', style: 'symbols' },
    // LaTeX, and no description.
    description: '',
    id: 'bk_pub_quad',
    isDefault: false,
    name: 'HKDSE Maths: Quadratics and the discriminant',
    owner: exploreAuthors.chan,
    privacy: 'public',
    questions: seeded('bk_pub_quad', 5, quadTags, 1, quadraticQuestions),
    shares: [],
    updatedAt: at(24 * 15),
  },
  {
    // True or false, two questions.
    description: 'Quick checks on sound and light.',
    id: 'bk_pub_tf',
    isDefault: false,
    name: 'Physics myths: true or false?',
    owner: exploreAuthors.nguyen,
    privacy: 'public',
    questions: seeded(
      'bk_pub_tf',
      2,
      [['sound'], ['light']],
      0,
      physicsQuestions
    ),
    shares: [],
    updatedAt: at(1),
  },
  {
    // Ordering, one question, no description.
    description: '',
    id: 'bk_pub_mitosis',
    isDefault: false,
    name: 'Mitosis in order',
    owner: exploreAuthors.rivera,
    privacy: 'public',
    questions: seeded('bk_pub_mitosis', 1, [['mitosis']], 0, mitosisQuestions),
    shares: [],
    updatedAt: at(24 * 20),
  },
];
let made = 0;
/** Banks whose link the caller redeemed: viewers while the bank is `link`. */
const grants = new Set<string>();

/** /api/share/redeem: a link or public bank's token opens it; a link
 * bank's records the caller's grant. */
export function redeemMockBank(id: string) {
  const bank = banks.find((row) => row.id === id && row.privacy !== 'private');
  if (bank && bank.owner !== 'me' && bank.privacy === 'link')
    grants.add(bank.id);
  return !!bank;
}

/** Explore's public banks: each one's count and newest question,
 * answer-free (store/explore.go). */
export function exploreMockBanks(me: ExploreAuthor): ExploreItem[] {
  return banks
    .filter((bank) => bank.privacy === 'public')
    .map((bank) => {
      const newest = [...bank.questions].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt)
      );
      return {
        author: bank.owner === 'me' ? me : bank.owner,
        ...(bank.cover ? { cover: bank.cover } : {}),
        createdAt: newest.at(-1)?.createdAt ?? bank.updatedAt,
        description: bank.description,
        id: bank.id,
        isDefault: bank.isDefault,
        kind: 'bank',
        name: bank.name,
        questionCount: bank.questions.length,
        updatedAt: bank.updatedAt,
        ...(newest[0] ? { question: learnerView(newest[0].question) } : {}),
      };
    });
}

/** The server's share cap (store/item_banks.go); banks and questions are
 * capped by plan (PLAN_LIMITS). */
const SHARES_PER_BANK = 20;

/** The words a bank question's Search reads: its text and answers. */
const searchText = (question: Question) =>
  JSON.stringify([
    question.stem,
    question.groups,
    question.parts,
  ]).toLowerCase();

const rank: Record<ItemBankRole, number> = { editor: 2, owner: 3, viewer: 1 };

export const itemBankHandlers = (
  workspaces: () => Pick<
    Workspace,
    'iconId' | 'iconImageUrl' | 'id' | 'isOwner' | 'name' | 'role'
  >[],
  me: ExploreAuthor,
  /** A quiz material in the workspace holding these questions. */
  makeQuiz: (quiz: {
    hidden: boolean;
    questions: Question[];
    title: string;
    workspaceId: string;
  }) => Material,
  /** A quiz material's workspace ('' for none); undefined when not found. */
  quizWorkspace: (quizId: string) => string | undefined,
  /** The caller's plan, which caps their banks and their banks' questions. */
  planTier: () => PlanTier
) => {
  const staff = (workspaceId: string) => {
    const ws = workspaces().find((row) => row.id === workspaceId);
    return !!ws && (ws.isOwner || ws.role === 'editor');
  };
  /** What the caller may do with the bank: its owner, the best role of a
   * workspace they staff, a link's view; undefined past its reach. */
  const sharedRole = (bank: MockBank): ItemBankRole | undefined => {
    if (bank.owner === 'me') return 'owner';
    const roles: ItemBankRole[] = bank.shares
      .filter((share) => staff(share.workspaceId))
      .map((share) => share.role);
    if (bank.privacy !== 'private' && grants.has(bank.id)) roles.push('viewer');
    return roles.sort((a, b) => rank[b] - rank[a])[0];
  };
  /** A public bank also admits everyone else as a viewer. */
  const roleOf = (bank: MockBank): ItemBankRole | undefined =>
    sharedRole(bank) ?? (bank.privacy === 'public' ? 'viewer' : undefined);
  /** Reached only because it is public: left out of the bank list. */
  const publicOnly = (bank: MockBank) => !sharedRole(bank) && !!roleOf(bank);
  const view = (bank: MockBank, workspaceId?: string): ItemBank => {
    const role = roleOf(bank) ?? 'viewer';
    const owner = role === 'owner';
    return {
      count: bank.questions.length,
      ...(bank.cover ? { cover: bank.cover } : {}),
      description: bank.description,
      id: bank.id,
      isDefault: bank.isDefault,
      name: bank.name,
      owner: bank.owner === 'me' ? me : bank.owner,
      privacy: bank.privacy,
      publicOnly: publicOnly(bank),
      role,
      // Its owner's only.
      ...(owner && bank.privacy !== 'private'
        ? { sharePath: `/open/${bank.id}.mock` }
        : {}),
      shares: owner
        ? bank.shares.flatMap((share): ItemBankShare[] => {
            const ws = workspaces().find((row) => row.id === share.workspaceId);
            return ws
              ? [
                  {
                    iconId: ws.iconId,
                    iconImageUrl: ws.iconImageUrl,
                    name: ws.name,
                    role: share.role,
                    workspaceId: ws.id,
                  },
                ]
              : [];
          })
        : [],
      updatedAt: bank.updatedAt,
      ...(workspaceId
        ? {
            workspaceRole: bank.shares.find(
              (share) => share.workspaceId === workspaceId
            )?.role,
          }
        : {}),
    };
  };
  const notFound = () =>
    HttpResponse.json({ detail: 'not found', status: 404 }, { status: 404 });
  const forbidden = () =>
    HttpResponse.json({ detail: 'forbidden', status: 403 }, { status: 403 });
  const unprocessable = (detail: string) =>
    HttpResponse.json({ detail, status: 422 }, { status: 422 });
  /** A cap the server answers 409 with its code. */
  const capped = (code: string) =>
    HttpResponse.json({ code, message: code }, { status: 409 });
  const ownedFull = () =>
    banks.filter((bank) => bank.owner === 'me').length >=
    PLAN_LIMITS[planTier()].itemBanksPerUser;
  /** A bank's question cap, by its owner's plan: the caller's for their own,
   * Pro for the mock teachers'. */
  const questionCap = (bank: MockBank) =>
    PLAN_LIMITS[bank.owner === 'me' ? planTier() : 'pro'].questionsPerItemBank;
  /** The bank by its path id, when the caller reaches it at `least`. */
  const find = (id: unknown, least: ItemBankRole = 'viewer') => {
    const bank = banks.find((row) => row.id === id);
    const role = bank && roleOf(bank);
    if (!bank || !role) return { error: notFound() };
    if (rank[role] < rank[least]) return { error: forbidden() };
    return { bank };
  };
  const touch = (bank: MockBank) => {
    bank.updatedAt = new Date().toISOString();
  };
  /** A bank question as a fresh copy: new ids, its tags kept. */
  const fresh = (item: ItemBankQuestion): ItemBankQuestion => {
    made += 1;
    const now = new Date().toISOString();
    const question = structuredClone(item.question);
    question.id = crypto.randomUUID();
    for (const part of question.parts) part.id = crypto.randomUUID();
    return {
      createdAt: now,
      id: `bq_new_${made}`,
      question,
      tags: [...item.tags],
      updatedAt: now,
    };
  };
  /** Picked questions copied for a quiz, fresh ids, in the order picked;
   * undefined when one isn't in the bank. */
  const quizCopies = (bank: MockBank, ids: string[]) => {
    const picked = ids.map((id) => bank.questions.find((row) => row.id === id));
    if (picked.some((item) => !item)) return;
    return picked.map((item) => fresh(item as ItemBankQuestion).question);
  };
  const newBank = (name: string, description: string): MockBank => {
    made += 1;
    const bank: MockBank = {
      description,
      id: `bk_new_${made}`,
      isDefault: false,
      name,
      owner: 'me',
      privacy: 'private',
      questions: [],
      shares: [],
      updatedAt: new Date().toISOString(),
    };
    banks.push(bank);
    return bank;
  };
  /** My bank, then the caller's own A–Z, then the others A–Z, as the
   * server orders them. */
  const listed = () =>
    banks
      .filter((bank) => roleOf(bank) && !publicOnly(bank))
      .sort(
        (a, b) =>
          Number(b.isDefault && b.owner === 'me') -
            Number(a.isDefault && a.owner === 'me') ||
          Number(b.owner === 'me') - Number(a.owner === 'me') ||
          a.name.localeCompare(b.name)
      );

  return [
    http.get('/api/item-banks', () =>
      HttpResponse.json({ items: listed().map((bank) => view(bank)) })
    ),
    http.post('/api/item-banks', async ({ request }) => {
      const body = (await request.json()) as {
        description: string;
        name: string;
        workspaceId?: string;
      };
      if (ownedFull()) return capped('item_bank_limit');
      const bank = newBank(body.name.trim(), body.description);
      if (body.workspaceId)
        bank.shares.push({ role: 'editor', workspaceId: body.workspaceId });
      return HttpResponse.json(view(bank), { status: 201 });
    }),
    http.get('/api/workspaces/:id/item-banks', ({ params }) => {
      const workspaceId = String(params.id);
      if (!staff(workspaceId)) return notFound();
      return HttpResponse.json({
        items: banks
          .filter((bank) =>
            bank.shares.some((share) => share.workspaceId === workspaceId)
          )
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((bank) => view(bank, workspaceId)),
      });
    }),
    http.get('/api/item-banks/:bankId', ({ params }) => {
      const { bank, error } = find(params.bankId);
      return error ?? HttpResponse.json(view(bank));
    }),
    http.patch('/api/item-banks/:bankId', async ({ params, request }) => {
      const { bank, error } = find(params.bankId, 'owner');
      if (error) return error;
      const body = (await request.json()) as UpdateItemBankReq;
      if (body.name !== undefined && bank.isDefault)
        return unprocessable('the default bank cannot be renamed or deleted');
      if (body.name !== undefined) bank.name = body.name;
      if (body.description !== undefined) bank.description = body.description;
      if (body.privacy) bank.privacy = body.privacy;
      bank.cover = coverWrite(body, bank.cover);
      // Back to private, its link stops admitting anyone.
      if (bank.privacy === 'private') grants.delete(bank.id);
      touch(bank);
      return HttpResponse.json(view(bank));
    }),
    http.delete('/api/item-banks/:bankId', ({ params }) => {
      const { bank, error } = find(params.bankId, 'owner');
      if (error) return error;
      if (bank.isDefault)
        return unprocessable('the default bank cannot be renamed or deleted');
      banks.splice(banks.indexOf(bank), 1);
      grants.delete(bank.id);
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(
      '/api/item-banks/:bankId/duplicate',
      async ({ params, request }) => {
        const { bank, error } = find(params.bankId);
        if (error) return error;
        const { name } = (await request.json()) as { name?: string };
        if (ownedFull()) return capped('item_bank_limit');
        // The copy is the caller's: their plan's cap, refused whole.
        if (
          bank.questions.length > PLAN_LIMITS[planTier()].questionsPerItemBank
        )
          return capped('bank_question_limit');
        // As the server's duplicateBankName: another's default is theirs.
        const source = bank.isDefault
          ? bank.owner === 'me'
            ? 'My bank'
            : `${bank.owner.name}’s bank`
          : bank.name;
        const copy = newBank(
          name || `${source} copy`.slice(0, 80).trim(),
          bank.description
        );
        copy.questions = bank.questions.map(fresh);
        // Its cover too, an image one over its own copy (store/covers.go).
        copy.cover = bank.cover;
        return HttpResponse.json(
          { ...view(copy), droppedAssets: [] },
          { status: 201 }
        );
      }
    ),
    http.put(
      '/api/item-banks/:bankId/shares/:workspaceId',
      async ({ params, request }) => {
        const { bank, error } = find(params.bankId, 'owner');
        if (error) return error;
        const workspaceId = String(params.workspaceId);
        if (!staff(workspaceId)) return notFound();
        const { role } = (await request.json()) as { role: ItemBankShareRole };
        const share = bank.shares.find(
          (row) => row.workspaceId === workspaceId
        );
        if (share) share.role = role;
        else if (bank.shares.length >= SHARES_PER_BANK)
          return capped('item_bank_share_limit');
        else bank.shares.push({ role, workspaceId });
        return HttpResponse.json(view(bank));
      }
    ),
    http.delete('/api/item-banks/:bankId/shares/:workspaceId', ({ params }) => {
      const { bank, error } = find(params.bankId, 'owner');
      if (error) return error;
      bank.shares = bank.shares.filter(
        (row) => row.workspaceId !== params.workspaceId
      );
      return new HttpResponse(null, { status: 204 });
    }),
    http.get('/api/item-banks/:bankId/questions', ({ params, request }) => {
      const { bank, error } = find(params.bankId);
      if (error) return error;
      const search = new URL(request.url).searchParams;
      const q = search.get('q')?.toLowerCase() ?? '';
      const tags = search.get('tags')?.split(',').filter(Boolean) ?? [];
      const ascending = search.get('ascending') === 'true';
      // Numbered newest first, whatever the search, tags or order.
      const matching = [...bank.questions]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((item, i) => ({ ...item, number: i + 1 }))
        .filter((item) => !q || searchText(item.question).includes(q))
        .filter(
          (item) => !tags.length || item.tags.some((t) => tags.includes(t))
        )
        .sort((a, b) =>
          ascending
            ? a.createdAt.localeCompare(b.createdAt)
            : b.createdAt.localeCompare(a.createdAt)
        );
      const start = Number(search.get('cursor') || 0);
      const limit = Number(search.get('limit') || 50);
      const end = start + limit;
      return HttpResponse.json({
        items: matching.slice(start, end),
        total: matching.length,
        ...(end < matching.length ? { nextCursor: String(end) } : {}),
      });
    }),
    // Each tag A–Z with how many of its questions hold it.
    http.get('/api/item-banks/:bankId/tags', ({ params }) => {
      const { bank, error } = find(params.bankId);
      if (error) return error;
      const counts = new Map<string, number>();
      for (const item of bank.questions)
        for (const tag of new Set(item.tags))
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
      return HttpResponse.json({
        tags: [...counts]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, count]) => ({ count, name })),
      });
    }),
    http.post(
      '/api/item-banks/:bankId/questions',
      async ({ params, request }) => {
        const { bank, error } = find(params.bankId, 'editor');
        if (error) return error;
        const { question, tags } = (await request.json()) as {
          question: Question;
          tags: string[];
        };
        if (bank.questions.length >= questionCap(bank))
          return capped('bank_question_limit');
        made += 1;
        const now = new Date().toISOString();
        const item: ItemBankQuestion = {
          createdAt: now,
          id: `bq_new_${made}`,
          question,
          tags,
          updatedAt: now,
        };
        bank.questions.unshift(item);
        touch(bank);
        return HttpResponse.json(
          { ...item, droppedAssets: [] },
          { status: 201 }
        );
      }
    ),
    http.put(
      '/api/item-banks/:bankId/questions/:id',
      async ({ params, request }) => {
        const { bank, error } = find(params.bankId, 'editor');
        if (error) return error;
        const item = bank.questions.find((row) => row.id === params.id);
        if (!item) return notFound();
        const { question, tags } = (await request.json()) as {
          question: Question;
          tags: string[];
        };
        Object.assign(item, {
          question,
          tags,
          updatedAt: new Date().toISOString(),
        });
        touch(bank);
        return HttpResponse.json(item);
      }
    ),
    http.delete('/api/item-banks/:bankId/questions/:id', ({ params }) => {
      const { bank, error } = find(params.bankId, 'editor');
      if (error) return error;
      const index = bank.questions.findIndex((row) => row.id === params.id);
      if (index < 0) return notFound();
      bank.questions.splice(index, 1);
      touch(bank);
      return new HttpResponse(null, { status: 204 });
    }),
    // Copy to bank and Move to bank: fresh copies in the target, newest first.
    http.post(
      '/api/item-banks/:bankId/questions/copy',
      async ({ params, request }) => {
        const body = (await request.json()) as {
          move?: boolean;
          questionIds: string[];
          targetBankId: string;
        };
        const source = find(params.bankId, body.move ? 'editor' : 'viewer');
        if (source.error) return source.error;
        if (body.targetBankId === source.bank.id)
          return unprocessable('pick another bank to copy into');
        const target = find(body.targetBankId, 'editor');
        if (target.error) return target.error;
        const picked = source.bank.questions.filter((item) =>
          body.questionIds.includes(item.id)
        );
        if (
          target.bank.questions.length + picked.length >
          questionCap(target.bank)
        )
          return capped('bank_question_limit');
        target.bank.questions.unshift(...picked.map(fresh));
        touch(target.bank);
        if (body.move) {
          source.bank.questions = source.bank.questions.filter(
            (item) => !body.questionIds.includes(item.id)
          );
          touch(source.bank);
        }
        return HttpResponse.json({ count: picked.length, droppedAssets: [] });
      }
    ),
    // New graded quiz's Next: every mock question can be copied.
    http.post('/api/item-banks/:bankId/quizzes/check', ({ params }) => {
      const { error } = find(params.bankId);
      return error ?? HttpResponse.json({ droppedAssets: [] });
    }),
    // From the bank: a new quiz of copies, in the order picked.
    http.post(
      '/api/item-banks/:bankId/quizzes',
      async ({ params, request }) => {
        const { bank, error } = find(params.bankId);
        if (error) return error;
        const body = (await request.json()) as {
          gradedQuiz?: AssignmentFormReq;
          questionIds: string[];
          title: string;
          workspaceId: string;
        };
        const questions = quizCopies(bank, body.questionIds);
        if (!questions) return notFound();
        const quiz = makeQuiz({
          hidden: true,
          questions,
          title: body.title,
          workspaceId: body.workspaceId,
        });
        if (body.gradedQuiz)
          quiz.assignmentId = addMockGradedQuiz(
            body.workspaceId,
            body.gradedQuiz,
            quiz.id
          );
        return HttpResponse.json(
          { ...quiz, droppedAssets: [] },
          { status: 201 }
        );
      }
    ),
    // The quiz editor's From the bank: the copies come back to insert.
    http.post(
      '/api/quizzes/:id/bank-questions',
      async ({ params, request }) => {
        const body = (await request.json()) as {
          bankId: string;
          questionIds: string[];
        };
        if (quizWorkspace(String(params.id)) === undefined) return notFound();
        const { bank, error } = find(body.bankId);
        if (error) return error;
        const questions = quizCopies(bank, body.questionIds);
        if (!questions) return notFound();
        return HttpResponse.json({ droppedAssets: [], questions });
      }
    ),
  ];
};
