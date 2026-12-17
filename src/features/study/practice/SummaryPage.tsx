import { useWorkspace } from '@/api/hooks';
import { m } from '@/i18n';
import { MembersMarks } from '../members/MembersPage';
import { AnalysisPage } from './AnalysisPage';
import { PracticePage } from './PracticePage';
import { StudyTabs } from './studyPage';
import { studyView } from './studyView';
import { TopicPage } from './TopicPage';

/** Study's Overview (`study=summary`). Whoever practises gets Practice's page
 * (their topics, every quiz; Epo 2026-11-13); a class's owner and
 * teaching assistants every member's marks. */
export function SummaryPage({
  search,
  workspaceId,
}: {
  search: {
    fromMastery?: true;
    member?: string;
    show?: 'topics' | 'details';
    section?: 'practice';
    topic?: string;
    wrong?: true;
  };
  workspaceId: string;
}) {
  const { data: ws } = useWorkspace(workspaceId);
  if (!ws) return null;
  if (!studyView(ws).manages) {
    if (search.wrong && !search.topic)
      return <AnalysisPage workspaceId={workspaceId} />;
    return search.topic ? (
      <TopicPage
        key={search.topic}
        topic={search.topic}
        workspaceId={workspaceId}
      />
    ) : (
      <PracticePage search={{}} workspaceId={workspaceId} />
    );
  }
  return (
    <MembersMarks
      header={
        <>
          <h1 className="t-page-title">{m.workspace_tab_study()}</h1>
          <StudyTabs
            staff
            value={search.show ?? 'summary'}
            workspaceId={workspaceId}
          />
        </>
      }
      member={search.member}
      questions={
        search.topic || search.wrong
          ? { fromMastery: search.fromMastery, topic: search.topic }
          : undefined
      }
      section={search.section}
      tab={search.show ?? 'overview'}
      topic={search.topic}
      workspace={ws}
    />
  );
}
