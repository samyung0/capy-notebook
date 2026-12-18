// Let the app's stream-open reconciliation run against MSW. Only the
// transport is simulated. No Clerk, live event source or remote API.
import { defineConfig, mergeConfig } from 'vite';
import bench from '../../../editor/scripts/vite.cap.config';

export default defineConfig(async (env) => {
  if (process.env.VITE_BENCH_MSW !== 'true')
    throw new Error('Requires the MSW benchmark build');
  return mergeConfig(await bench(env), {
    plugins: [
      {
        name: 'arrival-stream',
        enforce: 'pre',
        transform(code, id) {
          if (!id.endsWith('/src/api/hooks.ts')) return;
          const start = code.indexOf('export function useEventStream(');
          const branch = code.indexOf('if (USE_MSW) {', start);
          const open =
            'await readEventStream(streamWs, handle, controller.signal,';
          if (start < 0 || branch < start || code.indexOf(open) < branch)
            throw new Error(
              'Review the stream hook before running this measurement',
            );
          return (
            code.slice(0, branch) +
            code
              .slice(branch)
              .replace('if (USE_MSW) {', 'if (false) {')
              .replace(
                open,
                'await window.__arrivalStream(streamWs, controller.signal,',
              )
          );
        },
      },
    ],
  });
});
