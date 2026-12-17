import { useNavigate } from '@tanstack/react-router';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { Icon } from '@/components/ui/Icon';
import { Tabs } from '@/components/ui/Tabs';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { type StudyTab, studyLink } from '../studyRoutes';

/** A Study page's way back, above its title: a member's profile to Study,
 * a topic's questions to Study or the profile. */
export function BackLink({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      className="inline-flex items-center gap-1.5 font-semibold underline decoration-1 underline-offset-3 outline-none focus-visible:ring-2 focus-visible:ring-action"
      onClick={onClick}
      type="button"
    >
      <Icon name="navigationBack" size={16} />
      {label}
    </button>
  );
}

/** The Study pages' padding: the page gutter (`page-px`), 28px above from lg. */
export function PracticeFrame({
  children,
  className,
  ref,
}: {
  children: ReactNode;
  className?: string;
  /** The page's scroller, for a paged list's ListEnd. */
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    // One column leaves room under the page for the floating chat button.
    <div
      className={cn(
        'page-px min-h-0 flex-1 overflow-auto pt-5 pb-24 lg:pt-7 lg:pb-10',
        className
      )}
      ref={ref}
    >
      {children}
    </div>
  );
}

/** A narrow list's row, where the Study pages' tables do not fit (phones and
 * narrow panes): 56px at least, 8px above and below its lines, a divider
 * under it (Epo 2026-11-16). With `onOpen` the row is one button; without,
 * the page makes it clickable around controls of its own. */
export function ListRow({
  children,
  className,
  onOpen,
  ...props
}: ComponentProps<'li'> & { onOpen?: () => void }) {
  if (onOpen)
    return (
      <li className="border-divider border-b" {...props}>
        <button
          className={cn(
            'flex min-h-14 w-full items-center gap-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset',
            className
          )}
          onClick={onOpen}
          type="button"
        >
          {children}
        </button>
      </li>
    );
  return (
    <li
      className={cn(
        'flex min-h-14 items-center gap-3 border-divider border-b py-2',
        className
      )}
      {...props}
    >
      {children}
    </li>
  );
}

/** A narrow row's score at its end with the word that says what it is
 * ("88% overall", "74% average", "8 / 10 best"; Epo 2026-11-16): the wide
 * tables' column headers say it there. */
export function RowScore({ label, value }: { label: string; value: string }) {
  return (
    <span className="flex shrink-0 items-baseline gap-1.5">
      <span className="font-bold">{value}</span>
      <span className="t-meta text-fg-muted">{label}</span>
    </span>
  );
}

/** "Membranes and transport +4": the main topic, then how many more (an
 * assignment's, or what a quiz covers, Epo 2026-11-15). */
export function TopicsCell({
  topicIds,
  topicName,
}: {
  topicIds: string[];
  topicName: (id: string) => string | undefined;
}) {
  const [first, ...rest] = topicIds;
  return (
    <span className="flex min-w-0 max-w-55 items-center gap-1.5">
      <span className="truncate">{first ? topicName(first) : '–'}</span>
      {rest.length > 0 && (
        <span className="shrink-0 font-bold">+{rest.length}</span>
      )}
    </span>
  );
}

/** Study's tabs (Epo 2026-11-13), each `study/<tab>`: Overview (`summary`), Analysis and
 * History for whoever practises; a class's staff get Overview and Topics,
 * every member's marks, Practice and the class's Question bank (Epo
 * 2026-11-14, mock A). Inside the page's padding, laid
 * out as the account Study's tab row: the first label under the title, the
 * underline edge to edge. */
export function StudyTabs({
  staff,
  value,
  workspaceId,
}: {
  staff: boolean;
  value: StudyTab;
  workspaceId: string;
}) {
  const navigate = useNavigate();
  return (
    <Tabs
      className={cn(
        'page-bleed page-tabs-px mt-3 w-auto',
        staff && 'gap-0 sm:gap-1'
      )}
      onChange={(next) => navigate(studyLink(workspaceId, next as StudyTab))}
      tabs={[
        { label: m.learning_tab_overview(), value: 'summary' },
        ...(staff
          ? [
              { label: m.members_mastery(), value: 'topics' },
              { label: m.members_details(), value: 'details' },
              { label: m.study_panel_practice(), value: 'practice' },
              { label: m.question_ui_question_bank(), value: 'bank' },
            ]
          : [
              { label: m.study_analysis(), value: 'analysis' },
              { label: m.learning_tab_history(), value: 'history' },
            ]),
      ]}
      value={value}
    />
  );
}
