import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Icon, type IconName } from '@/components/ui/Icon';
import { SegmentedControl } from '@/components/ui/TwoWaySwitch';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { type StudySearch, studyLink } from '../studyRoutes';
import { type ClassView, Legend, LevelStrip, Missed } from './Mastery';
import { MemberName } from './MemberName';
import { levels, topicKey, topicName } from './membersRows';

export function ClassDetails({
  focus,
  members,
  topics,
  section,
  workspaceId,
  onOpen,
}: ClassView & { focus?: string; section?: StudySearch['section'] }) {
  const navigate = useNavigate();
  return (
    <>
      <div className="mb-4 flex items-center justify-between gap-2">
        <SegmentedControl
          label={m.members_class_details()}
          onChange={(next) =>
            navigate(
              studyLink(
                workspaceId,
                'details',
                next === 'topics' ? {} : { section: next }
              )
            )
          }
          options={[
            { label: m.summary_topics(), value: 'topics' },
            { label: m.study_panel_practice(), value: 'practice' },
          ]}
          value={section ?? 'topics'}
        />
        <span className="t-meta @lg:block hidden shrink-0 text-fg-muted">
          {members.length === 1
            ? m.workspace_members_one()
            : m.workspace_members_count({ count: members.length })}
        </span>
      </div>
      <div className="grid @3xl:grid-cols-[1.08fr_1fr] items-start gap-5 text-sm">
        {section === 'practice' ? (
          <PracticeDetails members={members} onOpen={onOpen} />
        ) : (
          <TopicDetails
            focus={focus}
            members={members}
            topics={topics}
            workspaceId={workspaceId}
          />
        )}
      </div>
    </>
  );
}

function Picker({
  label,
  value,
  children,
}: {
  label: string;
  value: string;
  children: ReactNode;
}) {
  return (
    <div className="@3xl:max-h-[65dvh] max-h-[36dvh] min-w-0 overflow-auto pr-2">
      <div className="mb-1 flex items-center justify-between border-divider border-b px-2.5 pb-2 font-semibold text-fg-muted text-xs">
        <span>{label}</span>
        {value}
      </div>
      {children}
    </div>
  );
}

function Choice({
  title,
  count,
  selected,
  onSelect,
  children,
}: {
  title: ReactNode;
  count: ReactNode;
  selected: boolean;
  onSelect: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      aria-pressed={selected}
      className={cn(
        'flex w-full cursor-pointer items-center gap-2 rounded-button px-2.5 py-2 text-left hover:bg-fg/5 focus-visible:outline-offset-[-2px]',
        selected &&
          'bg-action-accent/10 text-tint-accent-1-fg hover:bg-action-accent/15'
      )}
      onClick={onSelect}
      type="button"
    >
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2 font-semibold">
          <span className="wrap-anywhere min-w-0">{title}</span>
          <span className="shrink-0 text-[13px]">{count}</span>
        </span>
        {children && <span className="mt-1.5 block">{children}</span>}
      </span>
    </button>
  );
}

function Panel({
  title,
  icon,
  subtitle,
  children,
}: {
  title: string;
  icon: IconName;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex @3xl:max-h-[65dvh] min-w-0 flex-col gap-4 @3xl:overflow-auto rounded-xl bg-fg/4 @lg:p-4 p-3 [&>*]:shrink-0">
      <div className="flex items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-action-accent/10 text-tint-accent-1-fg">
          <Icon name={icon} size={19} />
        </span>
        <div className="min-w-0">
          <h2 className="wrap-anywhere font-bold text-lg leading-tight">
            {title}
          </h2>
          {subtitle && (
            <p className="mt-0.5 text-fg-muted text-xs">{subtitle}</p>
          )}
        </div>
      </div>
      {children}
    </section>
  );
}

function Stats({ items }: { items: [string, number][] }) {
  return (
    <dl
      className={cn(
        'grid grid-cols-2 gap-y-3 rounded-button-lg border border-divider bg-surface frosted:bg-(--frost-fill) py-3 text-center',
        items.length === 4 && '@lg:grid-cols-4'
      )}
    >
      {items.map(([label, n]) => (
        <div
          className={cn(
            'flex flex-col-reverse justify-end gap-1 px-1 even:border-divider even:border-l',
            items.length === 4 && '@lg:border-divider @lg:not-first:border-l'
          )}
          key={label}
        >
          <dt className="text-fg-muted text-xs">{label}</dt>
          <dd className="font-bold text-lg">{n}</dd>
        </div>
      ))}
    </dl>
  );
}

function TopicDetails({
  focus,
  members,
  topics,
  workspaceId,
}: Pick<ClassView, 'members' | 'topics' | 'workspaceId'> & { focus?: string }) {
  const navigate = useNavigate();
  const [key, setKey] = useState(focus);
  const sorted = [...topics].sort(
    (a, b) => b.counts.needs_practice - a.counts.needs_practice
  );
  const selected = sorted.find((c) => topicKey(c.topic) === key) ?? sorted[0];
  if (!selected)
    return <p className="text-fg-muted">{m.members_no_topics()}</p>;
  const { topic, counts } = selected;
  const total = members.length;
  return (
    <>
      <div className="min-w-0">
        <Picker label={m.history_col_topic()} value={m.members_need()}>
          {sorted.map((c) => (
            <Choice
              count={m.members_of({ count: c.counts.needs_practice, total })}
              key={topicKey(c.topic)}
              onSelect={() => setKey(topicKey(c.topic))}
              selected={c === selected}
              title={topicName(c.topic)}
            >
              <LevelStrip
                labels={levels.flatMap((level) =>
                  Array.from({ length: c.counts[level] }, () => level)
                )}
              />
            </Choice>
          ))}
        </Picker>
        <Legend />
      </div>
      <Panel
        icon="topic"
        subtitle={m.members_started({
          count: total - counts.not_started,
          total,
        })}
        title={topicName(topic)}
      >
        <Stats
          items={[
            [m.topic_label_attempted(), counts.attempted],
            [m.members_need(), counts.needs_practice],
            [m.topic_label_familiar(), counts.familiar],
            [m.members_proficient(), counts.proficient + counts.mastered],
          ]}
        />
        <Missed
          key={topicKey(topic)}
          members={members}
          questions={topic.missed}
        />
        <Button
          onClick={() =>
            navigate(
              studyLink(workspaceId, 'topics', { topic: topicKey(topic) })
            )
          }
          variant="outline"
        >
          {m.members_view_mastery()}
        </Button>
      </Panel>
    </>
  );
}

function PracticeDetails({
  members,
  onOpen,
}: Pick<ClassView, 'members' | 'onOpen'>) {
  const [id, setId] = useState<string>();
  const sorted = [...members].sort((a, b) => b.practiceWeek - a.practiceWeek);
  const selected = sorted.find((member) => member.userId === id) ?? sorted[0];
  const days = selected.practiceDays;
  return (
    <>
      <Picker label={m.members_col_member()} value={m.members_questions_done()}>
        {sorted.map((member) => (
          <Choice
            count={member.practiceWeek}
            key={member.userId}
            onSelect={() => setId(member.userId)}
            selected={member === selected}
            title={<MemberName member={member} small />}
          />
        ))}
      </Picker>
      <Panel icon="schedule" subtitle={m.members_week()} title={selected.name}>
        {days && (
          <Stats
            items={[
              [m.members_questions_done(), selected.practiceWeek],
              [m.members_active_days(), days.filter((n) => n > 0).length],
            ]}
          />
        )}
        {selected.practiceWeek === 0 ? (
          <p className="text-fg-muted">{m.members_no_practice()}</p>
        ) : (
          days && (
            <div>
              <div className="flex items-end gap-1">
                {days.map((n, i) => (
                  <div
                    className="flex min-w-0 flex-1 flex-col items-center gap-1 text-xs"
                    key={m.members_day({ day: i + 1 })}
                  >
                    <span className="font-bold">{n}</span>
                    <span
                      className="w-3/5 max-w-9 rounded-t bg-action-accent/65"
                      style={{
                        height: Math.max(2, (90 * n) / Math.max(...days)),
                      }}
                    />
                    <span className="text-fg-muted">
                      {m.members_day({ day: i + 1 })}
                    </span>
                  </div>
                ))}
              </div>
              <p className="mt-3 text-fg-muted text-xs">
                {m.members_day_hint()}
              </p>
            </div>
          )
        )}
        <div className="space-y-2 border-divider border-t pt-4">
          <h3 className="font-bold">{m.members_all_topics()}</h3>
          <Stats
            items={[
              [m.members_distinct_questions(), selected.questionsAttempted],
              [m.members_total_attempts(), selected.questionAttempts],
            ]}
          />
          <p className="text-fg-muted text-xs">{m.members_all_topics_hint()}</p>
        </div>
        <Button onClick={() => onOpen(selected)} variant="outline">
          {m.members_profile()}
        </Button>
      </Panel>
    </>
  );
}
