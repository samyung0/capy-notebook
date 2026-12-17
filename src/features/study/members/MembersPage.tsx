import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { useMembersProgress, useWorkspace } from '@/api/hooks';
import type { MemberProgress, Workspace } from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { ListTable, Td, Th } from '@/components/app/ListTable';
import type { ColumnSort } from '@/components/app/SortHeader';
import { SkeletonList } from '@/components/ui/feedback';
import { TableContainer } from '@/components/ui/shadcn-table/TableContainer';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { useLoadingReveal } from '@/lib/useLoadingReveal';
import { percentText } from '../assignments/assignmentText';
import { PracticeFrame } from '../practice/studyPage';
import { TopicQuestionsPage } from '../practice/TopicQuestions';
import type { StudySearch } from '../studyRoutes';
import { studyLink } from '../studyRoutes';
import { ClassDetails } from './ClassDetails';
import { Legend, LevelStrip, Mastery } from './Mastery';
import { MemberName } from './MemberName';
import { MemberProfilePage } from './MemberProfile';
import { MembersRoster } from './MembersRoster';
import {
  classTopics,
  type MembersSort,
  type MembersTab,
  proficient,
  sortMembers,
} from './membersRows';

/** Members (its own page on the rail since Epo 2026-11-11): the people, with
 * sharing and invitations (`MembersRoster`). A class's owner and teaching
 * assistants manage them there; their marks are on Study (Epo 2026-11-13).
 * A visitor who is no member has no Members (`studyView`). A member's full
 * storage is no longer flagged: assignment uploads charge the assignment's
 * maker (Epo 2026-12-07). */
export function MembersPage({ workspaceId }: { workspaceId: string }) {
  const { data: ws } = useWorkspace(workspaceId);
  if (!ws) return null;
  return <MembersRoster workspace={ws} />;
}

export function MembersMarks({
  header,
  member,
  questions,
  tab,
  section,
  topic,
  workspace,
}: {
  header: ReactNode;
  member?: string;
  /** Beside `member`: a topic's questions (`topic`), else Frequently wrong's. */
  questions?: { topic?: string; fromMastery?: true };
  section?: StudySearch['section'];
  topic?: string;
  tab: MembersTab;
  workspace: Workspace;
}) {
  if (member && questions)
    return (
      <TopicQuestionsPage
        fromMastery={questions.fromMastery}
        key={`${member}/${questions.topic ?? 'wrong'}`}
        memberId={member}
        show={tab === 'topics' ? 'topics' : undefined}
        topic={questions.topic}
        workspaceId={workspace.id}
      />
    );
  if (member)
    return (
      <MemberProfilePage
        key={member}
        memberId={member}
        show={tab === 'topics' ? 'topics' : undefined}
        workspaceId={workspace.id}
      />
    );
  return (
    <MembersList
      header={header}
      key={tab}
      section={section}
      tab={tab}
      topic={topic}
      workspace={workspace}
    />
  );
}

function MembersList({
  header,
  tab,
  section,
  topic,
  workspace,
}: {
  header: ReactNode;
  section?: StudySearch['section'];
  topic?: string;
  tab: MembersTab;
  workspace: Workspace;
}) {
  const workspaceId = workspace.id;
  const navigate = useNavigate();
  const { data, error, isError, isPending, refetch } = useMembersProgress(
    workspaceId,
    { errorBoundary: false }
  );
  const revealRef = useLoadingReveal(isPending);
  const [order, setOrder] = useState<{
    ascending: boolean;
    sort: MembersSort;
  }>({ ascending: true, sort: 'name' });
  const sorting: ColumnSort<MembersSort> = {
    ascending: order.ascending,
    ascendingFirst: ['name'],
    onSortChange: (sort, ascending) => setOrder({ ascending, sort }),
    sort: order.sort,
  };
  const members = data?.members ?? [];

  const shown = sortMembers(members, order.sort, order.ascending);
  const topics = classTopics(members, data?.topics ?? []);
  const open = (member: MemberProgress) =>
    navigate(
      studyLink(workspaceId, tab === 'topics' ? 'topics' : 'summary', {
        member: member.userId,
      })
    );
  return (
    <PracticeFrame className="@container">
      {header}
      {isPending ? (
        <SkeletonList className="mt-4" count={6} rowHeight={40} />
      ) : isError ? (
        <ErrorState
          className="h-auto py-20"
          errorId={unexpectedErrorId(error)}
          onRetry={() => void refetch()}
          title={m.members_load_failed()}
          variant="panel"
        />
      ) : data.members.length === 0 ? (
        <p className="t-meta mt-6 text-fg-muted">{m.members_empty()}</p>
      ) : (
        <div className="mt-4" ref={revealRef}>
          {tab === 'details' ? (
            <ClassDetails
              focus={topic}
              key={topic}
              members={members}
              onOpen={open}
              section={section}
              topics={topics}
              workspaceId={workspaceId}
            />
          ) : tab === 'topics' ? (
            <Mastery
              focus={topic}
              members={shown}
              onOpen={open}
              sorting={sorting}
              topics={topics}
              workspaceId={workspaceId}
            />
          ) : (
            <Overview
              members={shown}
              onOpen={open}
              sorting={sorting}
              topics={topics}
            />
          )}
        </div>
      )}
    </PracticeFrame>
  );
}

function Overview({
  members,
  sorting,
  onOpen,
  topics,
}: {
  members: MemberProgress[];
  sorting: ColumnSort<MembersSort>;
  onOpen: (member: MemberProgress) => void;
  topics: ReturnType<typeof classTopics>;
}) {
  return (
    <>
      {!!topics.length && (
        <div className="mb-3">
          <Legend />
        </div>
      )}
      <TableContainer>
        <ListTable tableId="classOverview">
          <thead>
            <tr>
              <Th sort={{ sorting, value: 'name' }}>
                {m.members_col_member()}
              </Th>
              <Th sort={{ fit: true, sorting, value: 'assignments' }}>
                {m.study_panel_assignments()}
              </Th>
              <Th sort={{ fit: true, sorting, value: 'practice' }}>
                {m.members_col_practice()}
              </Th>
              <Th sort={{ sorting, value: 'mastery' }}>
                {m.members_mastery()}
              </Th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr
                className="cursor-pointer hover:bg-fg/5"
                key={member.userId}
                onClick={() => onOpen(member)}
              >
                <Td className="min-w-32 max-w-44 py-2 group-data-sized/table:min-w-0">
                  <MemberName member={member} onOpen={() => onOpen(member)} />
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1">
                    <AssignmentsCell member={member} />
                  </div>
                </Td>
                <Td>
                  {member.practiceWeek === 1
                    ? m.practice_questions_one()
                    : m.practice_questions({ count: member.practiceWeek })}
                </Td>
                <Td className="min-w-40 group-data-sized/table:min-w-0">
                  {topics.length ? (
                    <div className="flex max-w-64 flex-col gap-1 py-2">
                      <LevelStrip
                        labels={topics.map(
                          (c) =>
                            c.byMember.get(member.userId)?.label ??
                            'not_started'
                        )}
                      />
                      <span className="text-fg-muted text-xs">
                        {m.members_proficient_count({
                          count: proficient(member),
                        })}
                      </span>
                    </div>
                  ) : (
                    '–'
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </ListTable>
      </TableContainer>
    </>
  );
}

/** "76% · 3 of 4 done", then "2 missing". */
function AssignmentsCell({ member }: { member: MemberProgress }) {
  if (member.assigned === 0)
    return <span className="font-semibold text-fg-muted">–</span>;
  return (
    <>
      <span>
        {member.overall !== undefined && (
          <span className="font-bold">{percentText(member.overall)} </span>
        )}
        <span className="font-semibold text-fg-muted">
          {member.overall !== undefined && '· '}
          {m.assignment_done_of({
            done: member.done,
            total: member.assigned,
          })}
        </span>
      </span>
      {member.missing > 0 && (
        <span className="t-meta inline-flex h-5.5 items-center rounded-md bg-tint-error px-1.75 font-semibold text-tint-error-fg">
          {m.members_missing({ count: member.missing })}
        </span>
      )}
    </>
  );
}
