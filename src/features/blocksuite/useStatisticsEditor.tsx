import { lazy, Suspense, useCallback, useState } from 'react';
import type { Statistics, StatisticsKind } from './statisticsData';
export type StatisticsRequest = {
  initial: Statistics | StatisticsKind;
  onSave: (data: Statistics) => boolean;
  onCancel: () => void;
};
export type StatisticsOpener = (request: StatisticsRequest) => () => void;

const Editor = lazy(async () => ({
  default: (await import('./StatisticsEditor')).StatisticsEditor,
}));

/** Render the dialog under the same providers as the board. A board being
 * replaced may dismiss only its own draft. */
export function useStatisticsEditor() {
  const [request, setRequest] = useState<StatisticsRequest | null>(null);
  const openStatistics = useCallback<StatisticsOpener>((next) => {
    setRequest(next);
    return () => setRequest((current) => (current === next ? null : current));
  }, []);
  return {
    openStatistics,
    statisticsEditor: request && (
      <Suspense fallback={null}>
        <Editor {...request} />
      </Suspense>
    ),
  };
}
