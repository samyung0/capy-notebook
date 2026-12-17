import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useStudyTopics } from '@/api/hooks';
import type { SummaryTopic } from '@/api/types';
import { InlineErrorState } from '@/components/app/ErrorState';
import { Button } from '@/components/ui/Button';
import { SkeletonList } from '@/components/ui/feedback';
import { m } from '@/i18n';

import { unexpectedErrorId } from '@/lib/errors';
import { itemCount } from '../reviewText';
import { studyLink } from '../studyRoutes';
import { LabelChip } from '../topicLabels';

import { TopicTrail } from './TopicTrail';

export function TopicsSection({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const { data, error, isError, isPending, refetch } = useStudyTopics(
    workspaceId,
    { errorBoundary: false }
  );
  const open = (topic: SummaryTopic) =>
    navigate(
      studyLink(workspaceId, 'summary', { topic: topic.topicId ?? 'others' })
    );
  if (isPending) return <SkeletonList count={4} rowHeight={44} />;
  if (isError || !data)
    return (
      <InlineErrorState
        errorId={unexpectedErrorId(error)}
        message={m.summary_error()}
        onRetry={() => void refetch()}
      />
    );
  const { topics } = data;
  if (!topics.length) return null;
  return (
    <section>
      <h2 className="t-subtitle font-bold">{m.summary_topics()}</h2>
      <ul className="mt-3 grid @[1280px]:grid-cols-4 @[720px]:grid-cols-3 grid-cols-2 gap-3">
        {(expanded ? topics : topics.slice(0, 6)).map((topic) => (
          <TopicRow
            key={topic.topicId ?? topic.group}
            onOpen={() => void open(topic)}
            topic={topic}
          />
        ))}
      </ul>
      {topics.length > 6 && !expanded && (
        <Button
          className="mt-3"
          onClick={() => setExpanded(true)}
          size="sm"
          variant="outline"
        >
          {m.list_load_more()}
        </Button>
      )}
    </section>
  );
}

/** Where Make my own practice starts: a weak topic with nothing unseen left,
 * then the weak topic with the fewest right. */
export function weakestTopicId(topics: SummaryTopic[]) {
  const weak = topics.filter((t) => t.label === 'needs_practice' && t.topicId);
  return (
    weak.find((t) => t.unattempted === 0) ??
    [...weak].sort((a, b) => a.right - b.right)[0]
  )?.topicId;
}

function TopicRow({
  onOpen,
  topic,
}: {
  onOpen: () => void;
  topic: SummaryTopic;
}) {
  return (
    <li className="min-w-0">
      <button
        className="flex h-full w-full cursor-pointer flex-col overflow-hidden rounded-card border border-line bg-surface/50 text-left outline-none hover:border-line-strong hover:bg-surface-hover-bg focus-visible:ring-2 focus-visible:ring-action"
        onClick={onOpen}
        type="button"
      >
        <div className="w-full">
          <TopicTrail topic={topic} />
        </div>
        <span className="flex w-full flex-1 flex-col justify-between gap-2 @[530px]:p-3.5 p-2.5">
          <span className="wrap-anywhere line-clamp-2 font-semibold leading-snug">
            {topic.group === 'others' ? m.topic_other_files() : topic.name}
          </span>
          <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <LabelChip label={topic.label} />
            <span className="t-meta text-fg-secondary">
              {itemCount(topic.asked + topic.unattempted)}
            </span>
          </span>
        </span>
      </button>
    </li>
  );
}
