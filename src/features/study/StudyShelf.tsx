import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import type { LearningWorkspace } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { getLocale, m } from '@/i18n';
import { cn } from '@/lib/cn';
import type { BookStyle, ShelfDay } from './studyWeek';

function SleepingCapy() {
  return (
    <svg
      aria-hidden
      className="relative z-1 -mb-px h-auto w-full max-w-[80px] overflow-visible"
      viewBox="0 0 91 54"
    >
      <path
        d="M13 42q-9-27 18-28Q46 1 65 13q15 9 13 31l-5 6H17z"
        fill="#bd7b4c"
        stroke="#70422b"
        strokeWidth="2"
      />
      <path
        d="M15 21q-2-14 8-10 6 3 3 9m19-5q0-11 8-8 7 4 0 12"
        fill="#9d5939"
        stroke="#70422b"
        strokeWidth="2"
      />
      <path d="M9 37q0-20 21-20 23-2 27 18l-3 13H17q-8 0-8-11" fill="#db9b65" />
      <ellipse cx="18" cy="39" fill="#935739" rx="15" ry="10" />
      <ellipse cx="10" cy="36" fill="#402820" rx="2.3" ry="1.7" />
      <path
        d="M26 28q4 4 9 0m-23 14q3 2 6 0"
        fill="none"
        stroke="#412820"
        strokeLinecap="round"
        strokeWidth="2.4"
      />
      <ellipse cx="38" cy="36" fill="#ef947a" rx="5" ry="2.6" />
      <path
        d="M28 48q3-7 12-4l6 5q-1 5-16 2zm33 1q5-9 12-5l3 6z"
        fill="#e1a06a"
        stroke="#774932"
        strokeWidth="1.5"
      />
      <circle cx="38" cy="10" fill="#ffa431" r="8" />
      <path d="M37 3q6-6 11-1-6 5-11 1" fill="#67a764" />
    </svg>
  );
}

function BookSpine({ style, index }: { style?: BookStyle; index: number }) {
  if (!style) return null;
  return (
    <span
      aria-hidden
      className="relative block h-3.5 w-[78%] max-w-16 shrink-0 overflow-hidden rounded-[4px] shadow-[inset_0_-3px_0_#0001,inset_0_2px_1px_#fff4] sm:h-4"
      style={{
        backgroundColor: style.color,
        transform: [
          'none',
          'translateX(5%) scaleX(.91)',
          'translateX(-5%) scaleX(.84)',
          'translateX(2%) scaleX(.93)',
        ][index % 4],
      }}
    >
      {style.spine === 1 ? (
        <>
          <span className="absolute inset-y-[3px] right-0 left-[10%] rounded-l-sm bg-[#fff4dc] shadow-[inset_0_-4px_0_#efe0c3]" />
          <span className="absolute top-[3px] right-1/4 h-2.5 w-1.5 bg-[#ad493a] [clip-path:polygon(0_0,100%_0,100%_100%,50%_75%,0_100%)]" />
        </>
      ) : (
        <>
          <span
            className={cn(
              'absolute inset-y-0 left-[12%] w-[12%] border-white/65',
              style.spine === 0 ? 'border-x-2' : 'border-l-4'
            )}
          />
          <span
            className={cn(
              'absolute top-[43%] right-[14%] h-0.5 w-[42%] rounded-full bg-white/65',
              style.spine === 2 && 'shadow-[0_3px_0_#fff9]'
            )}
          />
        </>
      )}
    </span>
  );
}
const sessions = (count: number) =>
  count === 1 ? m.learning_week_one() : m.learning_week_many({ count });

export function StudyShelf({
  days,
  workspaces,
  styles,
  selected,
  onWorkspace,
  dayKey,
  onDay,
}: {
  days: ShelfDay[];
  workspaces: LearningWorkspace[];
  styles: Map<string, BookStyle>;
  selected?: string;
  onWorkspace: (id?: string) => void;
  dayKey?: string;
  onDay: (date?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const active = days.filter((d) => d.books.length);
  const total = active.reduce((sum, d) => sum + d.books.length, 0);
  const peak = Math.max(...days.map((d) => d.books.length));
  const peakDay = [...days].reverse().find((d) => d.books.length === peak);
  const weekday = new Intl.DateTimeFormat(getLocale(), { weekday: 'short' });
  const date = new Intl.DateTimeFormat(getLocale(), {
    day: 'numeric',
    month: 'short',
  });
  const visible = expanded ? workspaces : workspaces.slice(0, 5);
  return (
    <section aria-label={m.learning_activity()} className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="t-subtitle font-bold">{m.learning_week()}</h2>
        <span className="t-meta text-fg-muted">
          {date.formatRange(days[0].date, days[6].date)}
        </span>
      </div>
      <p aria-live="polite" className="t-meta mt-1 text-fg-secondary">
        {total > 0
          ? [
              sessions(total),
              active.length > 1 &&
                m.learning_week_days({ count: active.length }),
            ]
              .filter(Boolean)
              .join(' ') +
            ' · ' +
            m.learning_week_key()
          : m.learning_week_empty()}
      </p>
      <div className="mt-2 grid grid-cols-7">
        {days.map(({ date: at, books }, i) => {
          const key = at.toDateString();
          const pressed = key === dayKey;
          return (
            <button
              aria-label={`${date.format(at)} · ${sessions(books.length)}`}
              aria-pressed={pressed}
              className={cn(
                'flex min-w-0 cursor-pointer flex-col items-center rounded-button pb-1 hover:bg-fg/4',
                pressed && 'bg-fg/5'
              )}
              key={key}
              onClick={() => onDay(pressed ? undefined : key)}
              type="button"
            >
              <span className="flex h-[127px] w-full flex-col-reverse items-center border-divider border-b-2 sm:h-[150px]">
                {books.length ? (
                  books
                    .slice(-5)
                    .map((book, index) => (
                      <BookSpine
                        index={index}
                        key={`${book.workspaceId}-${book.at}-${index}`}
                        style={styles.get(book.workspaceId)}
                      />
                    ))
                ) : (
                  <span className="mb-2 h-0.5 w-4 bg-divider" />
                )}
                {books.length > 5 && (
                  <span className="text-fg-muted text-xs">
                    +{books.length - 5}
                  </span>
                )}
                {at === peakDay?.date && <SleepingCapy />}
              </span>
              <span className="mt-2 text-fg-muted text-xs">
                {weekday.format(at)}
              </span>
              <span
                className={cn(
                  'mt-1 grid size-6 place-items-center rounded-[4px] font-semibold text-sm',
                  i === 6 && 'bg-action text-action-fg',
                  pressed && 'ring-2 ring-action-accent ring-offset-1'
                )}
              >
                {at.getDate()}
              </span>
            </button>
          );
        })}
      </div>
      <div className="mt-2 -ml-1.5 flex flex-wrap gap-1">
        {visible.map((ws) => (
          <button
            aria-pressed={selected === ws.workspaceId}
            className={cn(
              'flex min-h-8 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-button px-1.5 font-semibold text-[13px] hover:bg-fg/5',
              selected === ws.workspaceId && 'bg-fg/6'
            )}
            key={ws.workspaceId}
            onClick={() =>
              onWorkspace(
                selected === ws.workspaceId ? undefined : ws.workspaceId
              )
            }
            type="button"
          >
            <span
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: styles.get(ws.workspaceId)?.color }}
            />
            <span className="truncate">{ws.name}</span>
            {ws.isClass && (
              <span className="t-meta text-fg-muted">
                {m.workspace_kind_class()}
              </span>
            )}
            {selected === ws.workspaceId && <Icon name="x" size={14} />}
          </button>
        ))}
        {workspaces.length > 5 && (
          <Button
            onClick={() => {
              if (
                expanded &&
                selected &&
                !workspaces
                  .slice(0, 5)
                  .some((ws) => ws.workspaceId === selected)
              )
                onWorkspace();
              setExpanded(!expanded);
            }}
            size="sm"
            variant="ghost-hover"
          >
            {expanded
              ? m.learning_less()
              : m.learning_more_workspaces({ count: workspaces.length - 5 })}
          </Button>
        )}
      </div>
    </section>
  );
}

export function StudyDay({
  day,
  workspaces,
  styles,
  onClose,
}: {
  day: ShelfDay;
  workspaces: LearningWorkspace[];
  styles: Map<string, BookStyle>;
  onClose: () => void;
}) {
  return (
    <section aria-live="polite" className="min-w-0">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="t-subtitle font-bold">
          {day.date.toLocaleDateString(getLocale(), {
            day: 'numeric',
            month: 'short',
            weekday: 'long',
          })}
        </h2>
        <Button
          aria-label={m.action_close()}
          onClick={onClose}
          size="xs"
          variant="ghost-hover"
        >
          <Icon name="x" size={18} />
        </Button>
      </div>
      {!day.books.length && (
        <p className="t-meta text-fg-muted">{m.learning_day_empty()}</p>
      )}
      {workspaces.map((ws) => {
        const books = day.books.filter((b) => b.workspaceId === ws.workspaceId);
        if (!books.length) return null;
        const details = (
          [
            ['quiz', m.editor_quiz()],
            ['flashcards', m.editor_flashcards()],
            ['revision', m.history_revision()],
          ] as const
        ).flatMap(([kind, label]) => {
          const count = books.filter((b) => b.kind === kind).length;
          return count ? [`${label} × ${count}`] : [];
        });
        return (
          <Link
            className="flex items-center gap-3 border-divider border-t py-3 hover:bg-surface-hover-bg"
            key={ws.workspaceId}
            search={{ tab: 'history', workspace: ws.workspaceId }}
            to="/learning"
          >
            <span
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: styles.get(ws.workspaceId)?.color }}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold">{ws.name}</span>
              <span className="t-meta text-fg-secondary">
                {details.join(' · ')}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 text-fg-secondary text-sm">
              {m.learning_view_history()}{' '}
              <Icon name="navigationForward" size={16} />
            </span>
          </Link>
        );
      })}
    </section>
  );
}
