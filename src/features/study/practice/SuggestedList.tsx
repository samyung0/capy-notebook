import type { ReviewSuggestion } from '@/api/types';
import { Icon } from '@/components/ui/Icon';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { REVIEW_MODE, reviewReason } from '../reviewText';
import { groupLabel } from './practiceText';
import { ReadingCapy } from './ReadingCapy';

export function SuggestedList({
  list,
  onStart,
}: {
  list: ReviewSuggestion[];
  onStart: (s: ReviewSuggestion) => void;
}) {
  return (
    <section className="@container">
      <h2 className="t-subtitle mb-3 font-bold">{m.learning_suggested()}</h2>
      <ul>
        {list.map((suggestion, i) => {
          const featured = i === 0;
          const mode = REVIEW_MODE[suggestion.mode];
          return (
            <li key={`${suggestion.group}:${suggestion.topicId ?? ''}`}>
              <button
                className={cn(
                  'flex w-full cursor-pointer items-center gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-action-accent',
                  featured
                    ? 'rounded-card bg-action-accent/10 @[460px]:px-6 px-4 @[460px]:py-5 py-4 hover:bg-action-accent/15'
                    : 'border-divider border-b py-3 hover:bg-surface-hover-bg'
                )}
                onClick={() => onStart(suggestion)}
                type="button"
              >
                <span className="flex min-w-0 flex-1 flex-col items-start">
                  <span
                    className={cn(
                      't-meta inline-flex items-center gap-1.5 font-semibold',
                      featured ? 'text-tint-accent-1-fg' : mode.className
                    )}
                  >
                    <Icon name={mode.icon} size={15} />
                    {mode.label()}
                  </span>
                  <span
                    className={cn(
                      'wrap-anywhere line-clamp-2',
                      featured
                        ? 'mt-2 font-bold @[460px]:text-xl text-lg leading-tight'
                        : 'mt-1 font-semibold'
                    )}
                  >
                    {groupLabel(suggestion.group, suggestion.topicName)}
                  </span>
                  <span className="t-meta mt-1 text-fg-secondary">
                    {reviewReason(suggestion)}
                  </span>
                  {featured && (
                    <span className="mt-4 inline-flex items-center gap-1.5 rounded-button bg-tint-accent-1-fg px-3 py-1.5 font-semibold text-sm text-surface">
                      <Icon name="play" size={15} />
                      {m.practice_practise()}
                    </span>
                  )}
                </span>
                {featured ? (
                  <ReadingCapy className="@[460px]:w-[36%] w-[30%] max-w-48 shrink-0 text-action-accent" />
                ) : (
                  <Icon
                    className="mr-2 text-tint-accent-1-fg"
                    name="play"
                    size={18}
                  />
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
