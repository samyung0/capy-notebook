import { useNavigate, useSearch } from '@tanstack/react-router';
import { PageHeader, PagePanel } from '@/components/app/layout';
import { TabContent } from '@/components/app/tabPanel';
import { Tabs } from '@/components/ui/Tabs';
import { LearningOverviewTab } from '@/features/study/LearningOverview';
import { StudyHistory } from '@/features/study/StudyHistory';
import { m } from '@/i18n';
import type { LearningTab } from '@/lib/tabSearch';

export default function Learning() {
  const { tab = 'overview' } = useSearch({ strict: false }) as {
    tab?: LearningTab;
  };
  const navigate = useNavigate();
  return (
    <PagePanel
      header={<PageHeader className="justify-between" title={m.nav_study()} />}
    >
      <Tabs
        className="page-tabs-px"
        onChange={(next) =>
          navigate({
            replace: true,
            search: { tab: next as LearningTab },
            to: '/learning',
          })
        }
        tabs={[
          { label: m.learning_tab_overview(), value: 'overview' },
          { label: m.learning_tab_history(), value: 'history' },
        ]}
        value={tab}
      />
      {/* History lays out as Files does: toolbar right under the tabs, then
       * the table in the list's padding. */}
      {tab === 'history' ? (
        <StudyHistory />
      ) : (
        <TabContent fill>
          <LearningOverviewTab />
        </TabContent>
      )}
    </PagePanel>
  );
}
