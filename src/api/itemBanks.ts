import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { Question } from '@/features/questions/types';
import { api, qk } from './client';
import type {
  Copied,
  CopyItemBankQuestionsReq,
  CreateItemBankReq,
  DroppedAsset,
  ItemBank,
  ItemBankPage,
  ItemBankQuestion,
  ItemBankShareRole,
  ItemBankTag,
  UpdateItemBankReq,
} from './types';

/** Item banks (todo-question-banks.md, Epo 2026-12-03): banks belong to
 * people, as Canvas's do. Every account has a default My bank; a workspace
 * reaches a bank only through a share, and a Shared link lets a signed-in
 * holder view and copy. A question goes in and comes out as a copy. */

export interface ItemBankFilter {
  /** Oldest added first. */
  ascending?: boolean;
  /** Words the question's text or answers hold. */
  q?: string;
  /** Questions holding any of these tags. */
  tags?: string[];
}

export const itemBankKeys = {
  all: ['item-banks'] as const,
  bank: (bankId: string) => ['item-banks', 'bank', bankId] as const,
  /** Every bank the caller reaches. */
  banks: () => ['item-banks', 'list'] as const,
  questions: (bankId: string, filter: ItemBankFilter) =>
    [
      'item-banks',
      'bank',
      bankId,
      'questions',
      filter.q ?? '',
      filter.tags ?? [],
      !!filter.ascending,
    ] as const,
  tags: (bankId: string) => ['item-banks', 'bank', bankId, 'tags'] as const,
  /** The banks shared with a workspace. */
  workspace: (workspaceId: string) =>
    ['item-banks', 'workspace', workspaceId] as const,
};

const bankPath = (bankId: string) =>
  `/item-banks/${encodeURIComponent(bankId)}`;

/** Every bank the caller reaches: My bank, their own A–Z, then the others. */
export const itemBanksQuery = () =>
  queryOptions({
    queryFn: ({ signal }) =>
      api
        .get<{ items: ItemBank[] }>('/item-banks', { signal })
        .then((body) => body.items),
    queryKey: itemBankKeys.banks(),
  });

export const useItemBanks = (enabled = true) =>
  useQuery({ ...itemBanksQuery(), enabled, meta: { errorBoundary: false } });

/** The banks shared with a workspace, each with what the workspace may do
 * (`workspaceRole`); for its owner and editors. */
export const workspaceItemBanksQuery = (workspaceId: string) =>
  queryOptions({
    queryFn: ({ signal }) =>
      api
        .get<{ items: ItemBank[] }>(
          `/workspaces/${encodeURIComponent(workspaceId)}/item-banks`,
          { signal }
        )
        .then((body) => body.items),
    queryKey: itemBankKeys.workspace(workspaceId),
  });

export const useWorkspaceItemBanks = (workspaceId: string) =>
  useQuery({
    ...workspaceItemBanksQuery(workspaceId),
    meta: { errorBoundary: false },
  });

export const itemBankQuery = (bankId: string) =>
  queryOptions({
    queryFn: ({ signal }) => api.get<ItemBank>(bankPath(bankId), { signal }),
    queryKey: itemBankKeys.bank(bankId),
  });

export const useItemBank = (bankId: string) =>
  useQuery({ ...itemBankQuery(bankId), meta: { errorBoundary: false } });

/** Whether the open bank, as last read, is one the caller reaches only
 * because it is public (the nav then marks Explore); reads the cache only. */
export function useBankPublicOnly(bankId: string | undefined) {
  const { data: publicOnly } = useQuery({
    ...itemBankQuery(bankId ?? ''),
    enabled: false,
    select: (bank) => bank.publicOnly,
  });
  return publicOnly === true;
}

/** A bank's questions, newest first (or oldest), a page at a time; `total`
 * counts every match. */
export const itemBankQuestionsQuery = (
  bankId: string,
  filter: ItemBankFilter = {}
) =>
  infiniteQueryOptions({
    getNextPageParam: (last: ItemBankPage) => last.nextCursor || undefined,
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => {
      const search = new URLSearchParams();
      if (filter.q) search.set('q', filter.q);
      if (filter.tags?.length) search.set('tags', filter.tags.join(','));
      if (filter.ascending) search.set('ascending', 'true');
      if (pageParam) search.set('cursor', pageParam);
      const qs = search.toString();
      return api.get<ItemBankPage>(
        `${bankPath(bankId)}/questions${qs ? `?${qs}` : ''}`,
        { signal }
      );
    },
    queryKey: itemBankKeys.questions(bankId, filter),
  });

export const useItemBankQuestions = (bankId: string, filter: ItemBankFilter) =>
  useInfiniteQuery({
    ...itemBankQuestionsQuery(bankId, filter),
    meta: { errorBoundary: false },
  });

/** Every tag the bank's questions hold, A–Z, each with how many hold it: the
 * Tags filter, the tag input, a public bank's Topics. */
export const itemBankTagsQuery = (bankId: string) =>
  queryOptions({
    meta: { errorBoundary: false },
    queryFn: ({ signal }) =>
      api
        .get<{ tags: ItemBankTag[] }>(`${bankPath(bankId)}/tags`, { signal })
        .then((body) => body.tags),
    queryKey: itemBankKeys.tags(bankId),
  });
export const useItemBankTags = (bankId: string) =>
  useQuery(itemBankTagsQuery(bankId));

/** Bank rows, counts and questions all change together: refetch them all,
 * and Explore's lists, whose cards show a public bank's name, count and newest
 * question (More from reads them too). */
const refresh = (qc: QueryClient) =>
  Promise.all([
    // The Files page lists the pictures and films questions hold.
    qc.invalidateQueries({ queryKey: qk.itemsRoot }),
    qc.invalidateQueries({ queryKey: itemBankKeys.all }),
    qc.invalidateQueries({ queryKey: qk.exploreAll }),
  ]);

/** A bank's latest state in its own query and the lists. */
const store = (qc: QueryClient, bank: ItemBank) => {
  qc.setQueryData(itemBankKeys.bank(bank.id), bank);
  void refresh(qc);
};

export function useCreateItemBank() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateItemBankReq) =>
      api.post<ItemBank>('/item-banks', body),
    onSuccess: (bank) => store(qc, bank),
  });
}

export function useUpdateItemBank() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateItemBankReq & { id: string }) =>
      api.patch<ItemBank>(bankPath(id), body),
    onSuccess: (bank) => store(qc, bank),
  });
}

export function useDeleteItemBank() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (bankId: string) => api.del<void>(bankPath(bankId)),
    onSuccess: (_, bankId) => {
      qc.removeQueries({ queryKey: itemBankKeys.bank(bankId) });
      void refresh(qc);
    },
  });
}

export function useDuplicateItemBank() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (bankId: string) =>
      api.post<ItemBank & { droppedAssets: DroppedAsset[] }>(
        `${bankPath(bankId)}/duplicate`,
        {}
      ),
    onSuccess: (bank) => store(qc, bank),
  });
}

/** Shares the bank with a workspace's owner and editors, or changes what
 * they may do. */
export function useShareItemBank() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      bankId,
      role,
      workspaceId,
    }: {
      bankId: string;
      role: ItemBankShareRole;
      workspaceId: string;
    }) =>
      api.put<ItemBank>(
        `${bankPath(bankId)}/shares/${encodeURIComponent(workspaceId)}`,
        { role }
      ),
    onSuccess: (bank) => store(qc, bank),
  });
}

export function useUnshareItemBank() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      bankId,
      workspaceId,
    }: {
      bankId: string;
      workspaceId: string;
    }) =>
      api.del<void>(
        `${bankPath(bankId)}/shares/${encodeURIComponent(workspaceId)}`
      ),
    onSuccess: () => refresh(qc),
  });
}

/** Copies picked questions into another bank, or moves them there. */
export function useCopyItemBankQuestions() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      bankId,
      ...body
    }: CopyItemBankQuestionsReq & { bankId: string }) =>
      api.post<{ count: number; droppedAssets: DroppedAsset[] }>(
        `${bankPath(bankId)}/questions/copy`,
        body
      ),
    onSuccess: () => refresh(qc),
  });
}

/** What a quiz of the picked questions, made in the workspace, would leave
 * out; refused as the copy would be when none could go. */
export function useCheckBankQuiz() {
  return useMutation({
    mutationFn: ({
      bankId,
      ...body
    }: {
      bankId: string;
      questionIds: string[];
      workspaceId: string;
    }) =>
      api.post<{ droppedAssets: DroppedAsset[] }>(
        `${bankPath(bankId)}/quizzes/check`,
        body
      ),
  });
}

/** A question saved into a bank (New question), or with `id` an edit of one,
 * or with `copied` another item's (Add to bank), which leaves out and names a
 * film a save refuses as too large. */
export interface SaveBankQuestion {
  bankId: string;
  copied?: boolean;
  id?: string;
  question: Question;
  tags: string[];
}

export const saveItemBankQuestion = ({
  bankId,
  copied,
  id,
  question,
  tags,
}: SaveBankQuestion) =>
  id
    ? api.put<Copied<ItemBankQuestion>>(
        `${bankPath(bankId)}/questions/${encodeURIComponent(id)}`,
        { question, tags }
      )
    : api.post<Copied<ItemBankQuestion>>(
        `${bankPath(bankId)}/questions${copied ? '?copied=true' : ''}`,
        { question, tags }
      );

export function useSaveItemBankQuestion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: saveItemBankQuestion,
    onSuccess: () => refresh(qc),
  });
}

/** Deletes one question; a selection's run refreshes the bank once at its
 * end (refreshItemBanks), not after each. */
export const deleteItemBankQuestion = (bankId: string, id: string) =>
  api.del<void>(`${bankPath(bankId)}/questions/${encodeURIComponent(id)}`);

export const refreshItemBanks = refresh;
