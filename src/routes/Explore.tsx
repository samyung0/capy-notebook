import { useState } from 'react';
import { exploreQueryQMax } from '@/api/gen/validatorLimits';
import { useExplore } from '@/api/hooks';
import type { ExploreCounts, ExploreKind, ExploreSort } from '@/api/types';
import { CollectionGrid } from '@/components/app/CollectionGrid';
import { ErrorState } from '@/components/app/ErrorState';
import { ListEnd } from '@/components/app/ListEnd';
import { ListToolbar, type SortOption } from '@/components/app/ListToolbar';
import { PageBody, PageHeader, PagePanel } from '@/components/app/layout';
import { QueryPausedState } from '@/components/app/QueryPausedState';
import { SearchInput } from '@/components/ui/SearchInput';
import { Tabs } from '@/components/ui/Tabs';
import {
  ExploreCard,
  ExploreSkeletonGrid,
} from '@/features/explore/ExploreCard';
import {
  exploreParams,
  startsOrClears,
} from '@/features/explore/exploreParams';
import { AccountStatusButton } from '@/features/workspace/WorkspaceHealth';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { waitsForConnection } from '@/lib/online';
import { useDebounced } from '@/lib/useDebounced';
import { useLoadingReveal } from '@/lib/useLoadingReveal';

const TABS: { label: () => string; value: ExploreKind }[] = [
  { label: m.explore_tab_all, value: 'all' },
  { label: m.explore_tab_workspaces, value: 'workspace' },
  { label: m.explore_tab_banks, value: 'bank' },
  { label: m.explore_tab_quizzes, value: 'quiz' },
  { label: m.explore_tab_flashcards, value: 'flashcards' },
];

const countOf = (counts: ExploreCounts, kind: ExploreKind) =>
  kind === 'all' ? counts.all : counts[kind];

/**
 * Explore (Epo 2026-12-03, the Gallery mock): one search over everything
 * accounts make public, Tabs by kind with each kind's hits while searching,
 * an order (Newest, Recently updated, A–Z; Best match while searching), and
 * one grid of cards that open their items in the app. No Filter yet: subject
 * and level wait for the data.
 */
export default function Explore() {
  const [kind, setKind] = useState<ExploreKind>('all');
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim());
  // The sort menu's pick; none is Best match while searching, else Newest.
  const [pick, setPick] = useState<ExploreSort>();
  const params = exploreParams(kind, q, pick);
  const {
    data,
    error,
    fetchNextPage,
    fetchStatus,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isFetchNextPageError,
    isPending,
    refetch,
  } = useExplore(params);
  const revealRef = useLoadingReveal(isPending);
  const items = data?.pages.flatMap((page) => page.items) ?? [];
  // Every kind's hits for the query, held while another tab loads.
  const [counted, setCounted] = useState<{
    counts: ExploreCounts;
    q: string;
  }>();
  const pageCounts = data?.pages[0]?.counts;
  if (q && pageCounts && counted?.counts !== pageCounts)
    setCounted({ counts: pageCounts, q });
  const counts = q && counted?.q === q ? counted.counts : undefined;

  const type = (next: string) => {
    if (startsOrClears(query, next)) setPick(undefined);
    setQuery(next);
  };
  const sorts: SortOption<ExploreSort>[] = [
    ...(q
      ? [
          {
            icon: 'search' as const,
            label: m.explore_sort_match(),
            value: 'match' as const,
          },
        ]
      : []),
    { icon: 'clock', label: m.explore_sort_newest(), value: 'newest' },
    { icon: 'refresh', label: m.explore_sort_updated(), value: 'updated' },
    { icon: 'pencil', label: m.explore_sort_name(), value: 'name' },
  ];

  return (
    <PagePanel
      header={
        <PageHeader actions={<AccountStatusButton />} title={m.nav_explore()} />
      }
    >
      <div className="page-px pt-1 pb-2">
        <SearchInput
          actionCallback={() => type('')}
          // Shown while there is something to clear.
          actionClassName="hidden group-has-[input:not(:placeholder-shown)]/search:inline-flex"
          actionIcon="x"
          actionLabel={m.action_clear_search()}
          aria-label={m.explore_search()}
          leftIcon="search"
          maxLength={exploreQueryQMax}
          onChange={(event) => type(event.target.value)}
          placeholder={m.explore_search()}
          value={query}
          wrapperClassName="h-11.5 gap-2 rounded-card pl-4 text-base"
        />
      </div>
      <div className="page-tabs-px">
        <Tabs
          onChange={(value) => setKind(value as ExploreKind)}
          tabs={TABS.map((tab) => ({
            label: counts ? (
              <span className="flex items-baseline gap-1.5">
                {tab.label()}
                <span className="t-meta font-medium text-fg-muted">
                  {countOf(counts, tab.value).toLocaleString()}
                </span>
              </span>
            ) : (
              tab.label()
            ),
            value: tab.value,
          }))}
          value={kind}
        />
      </div>
      <ListToolbar
        sortMenu={{
          ascending: false,
          // The API orders each one way only.
          onSortChange: (sort) => setPick(sort),
          sort: params.sort,
          sorts,
        }}
      />
      <PageBody belowToolbar>
        {waitsForConnection(fetchStatus, data) ? (
          <QueryPausedState />
        ) : isPending ? (
          <ExploreSkeletonGrid count={8} />
        ) : isError ? (
          <ErrorState
            className="h-auto py-20"
            errorId={unexpectedErrorId(error)}
            onRetry={() => void refetch()}
            title={m.explore_load_failed()}
            variant="panel"
          />
        ) : items.length === 0 ? (
          <p className="py-10 text-center text-fg-muted">
            {q ? m.common_no_matches() : m.common_nothing_yet()}
          </p>
        ) : (
          <div className="flex flex-col gap-3" ref={revealRef}>
            <CollectionGrid>
              {items.map((item) => (
                <ExploreCard
                  item={item}
                  key={`${item.kind}:${item.id}`}
                  match={q.toLocaleLowerCase() || undefined}
                />
              ))}
            </CollectionGrid>
            <ListEnd
              fetchNextPage={fetchNextPage}
              hasNextPage={hasNextPage}
              isFetchingNextPage={isFetchingNextPage}
              isFetchNextPageError={isFetchNextPageError}
            />
          </div>
        )}
      </PageBody>
    </PagePanel>
  );
}
