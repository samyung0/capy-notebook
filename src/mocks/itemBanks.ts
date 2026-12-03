import { HttpResponse, http } from 'msw';
import type {
  AssignmentFormReq,
  ItemBank,
  ItemBankPrivacy,
  ItemBankQuestion,
  ItemBankRole,
  ItemBankShare,
  ItemBankShareRole,
  Material,
  MaterialAuthor,
  PlanTier,
  Workspace,
} from '@/api/types';
import { PLAN_LIMITS } from '@/features/billing/planLimits';
import type { Question } from '@/features/questions/types';
import { addMockGradedQuiz } from './assignments';
import { biologyQuizQuestions } from './biologyQuiz';

/** Item banks (todo-question-banks.md), as the gateway keeps them: each has
 * an owner; its owner shares it with workspaces, whose owner and editors may
 * view or edit it, and by link, whose holders may view it. The caller's own
 * are `owner: 'me'`; three of others' reach them through Biology 101 (a link
 * bank of theirs only once its link is redeemed). */
interface MockBank {
  description: string;
  id: string;
  isDefault: boolean;
  name: string;
  /** 'me' for the caller's own. */
  owner: 'me' | MaterialAuthor;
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

/** `count` of the Biology quiz's questions, round again past its end, each
 * with fresh ids, its topics dropped and tags of its own. */
function seeded(bank: string, count: number): ItemBankQuestion[] {
  return Array.from({ length: count }, (_, i) => {
    const { topicIds: _topics, ...question } = structuredClone(
      biologyQuizQuestions[i % biologyQuizQuestions.length]
    );
    return {
      createdAt: at(24 * (i + 1)),
      id: `bq_${bank}_${i}`,
      question: { ...question, id: `q_${bank}_${i}` },
      tags: seedTags[i % seedTags.length],
      updatedAt: at(24 * (i + 1)),
    };
  });
}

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
    owner: { name: 'Ms Lee' },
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
    owner: { name: 'Ms Lee' },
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
    owner: { name: 'Mr Wong' },
    privacy: 'link',
    questions: seeded('bk_science', 12),
    shares: [{ role: 'viewer', workspaceId: 'ws_bio' }],
    updatedAt: at(24 * 9),
  },
];
let made = 0;
/** Banks whose link the caller redeemed: viewers while the bank is `link`. */
const grants = new Set<string>();

/** /api/share/redeem: a link bank's token records the caller's grant. */
export function redeemMockBank(id: string) {
  const bank = banks.find((row) => row.id === id && row.privacy === 'link');
  if (bank && bank.owner !== 'me') grants.add(bank.id);
  return !!bank;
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
    'iconId' | 'id' | 'isOwner' | 'name' | 'role'
  >[],
  me: MaterialAuthor,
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
  const roleOf = (bank: MockBank): ItemBankRole | undefined => {
    if (bank.owner === 'me') return 'owner';
    const roles: ItemBankRole[] = bank.shares
      .filter((share) => staff(share.workspaceId))
      .map((share) => share.role);
    if (bank.privacy === 'link' && grants.has(bank.id)) roles.push('viewer');
    return roles.sort((a, b) => rank[b] - rank[a])[0];
  };
  const view = (bank: MockBank, workspaceId?: string): ItemBank => {
    const role = roleOf(bank) ?? 'viewer';
    const owner = role === 'owner';
    return {
      count: bank.questions.length,
      description: bank.description,
      id: bank.id,
      isDefault: bank.isDefault,
      name: bank.name,
      owner: bank.owner === 'me' ? me : bank.owner,
      privacy: bank.privacy,
      role,
      // Its owner's only.
      ...(owner && bank.privacy === 'link'
        ? { sharePath: `/open/${bank.id}.mock` }
        : {}),
      shares: owner
        ? bank.shares.flatMap((share): ItemBankShare[] => {
            const ws = workspaces().find((row) => row.id === share.workspaceId);
            return ws
              ? [
                  {
                    iconId: ws.iconId,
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
      .filter((bank) => roleOf(bank))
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
      const body = (await request.json()) as {
        description?: string;
        name?: string;
        privacy?: ItemBankPrivacy;
      };
      if (body.name !== undefined && bank.isDefault)
        return unprocessable('the default bank cannot be renamed or deleted');
      if (body.name !== undefined) bank.name = body.name;
      if (body.description !== undefined) bank.description = body.description;
      if (body.privacy) bank.privacy = body.privacy;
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
        return HttpResponse.json(view(copy), { status: 201 });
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
      const matching = bank.questions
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
    http.get('/api/item-banks/:bankId/tags', ({ params }) => {
      const { bank, error } = find(params.bankId);
      if (error) return error;
      const tags = [...new Set(bank.questions.flatMap((item) => item.tags))];
      return HttpResponse.json({ tags: tags.sort() });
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
        return HttpResponse.json(item, { status: 201 });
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
        return HttpResponse.json({ count: picked.length });
      }
    ),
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
        return HttpResponse.json(quiz, { status: 201 });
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
        return HttpResponse.json({ questions });
      }
    ),
  ];
};
