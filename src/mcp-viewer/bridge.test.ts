import { expect, it } from 'vitest';
import { connectHost, type HostContext, type ToolResult } from './bridge';

/** A host frame that records what the view posts and delivers what it sends. */
function connected() {
  const sent: unknown[] = [];
  const host = { postMessage: (message: unknown) => sent.push(message) };
  let deliver: (event: { data: unknown; source: unknown }) => void = () =>
    undefined;
  const frame = {
    addEventListener: (_type: string, listener: typeof deliver) => {
      deliver = listener;
    },
  } as unknown as Pick<Window, 'addEventListener'>;
  const contexts: HostContext[] = [];
  const results: ToolResult[] = [];
  const bridge = connectHost(
    {
      context: (context) => contexts.push(context),
      result: (result) => results.push(result),
    },
    host,
    frame
  );
  const receive = (message: object) =>
    deliver({ data: { jsonrpc: '2.0', ...message }, source: host });
  return { bridge, contexts, receive, results, sent };
}

it('initializes, takes the host context, then passes tool results on', async () => {
  const { bridge, contexts, receive, results, sent } = connected();
  expect(sent).toEqual([
    {
      id: 1,
      jsonrpc: '2.0',
      method: 'ui/initialize',
      params: {
        appCapabilities: {},
        appInfo: { name: 'capy-canvas', version: '1' },
        protocolVersion: '2026-01-26',
      },
    },
  ]);
  receive({ id: 1, result: { hostContext: { theme: 'dark' } } });
  await bridge.ready;
  expect(contexts).toEqual([{ theme: 'dark' }]);
  expect(sent[1]).toEqual({
    jsonrpc: '2.0',
    method: 'ui/notifications/initialized',
  });
  receive({
    method: 'ui/notifications/tool-result',
    params: { structuredContent: { file_id: 'cv_1' } },
  });
  receive({
    method: 'ui/notifications/host-context-changed',
    params: { theme: 'light' },
  });
  expect(results).toEqual([{ structuredContent: { file_id: 'cv_1' } }]);
  expect(contexts.at(-1)).toEqual({ theme: 'light' });
});

it('calls a tool through the host, opens links and answers teardown', async () => {
  const { bridge, receive, sent } = connected();
  receive({ id: 1, result: { hostContext: {} } });
  await bridge.ready;
  const view = bridge.callTool('view_canvas', { file_id: 'cv_1' });
  await new Promise((resolve) => setTimeout(resolve));
  expect(sent.at(-1)).toEqual({
    id: 2,
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { arguments: { file_id: 'cv_1' }, name: 'view_canvas' },
  });
  // view_canvas's board comes in the result's _meta, beside a one-line note.
  const answer = {
    _meta: { 'capy/viewer': { state: 'AA==', title: 'Triangles' } },
    structuredContent: { note: 'The canvas viewer draws this canvas.' },
  };
  receive({ id: 2, result: answer });
  await expect(view).resolves.toEqual(answer);

  const open = bridge.openLink('https://capynotebook.com/c/1');
  expect(sent.at(-1)).toEqual({
    id: 3,
    jsonrpc: '2.0',
    method: 'ui/open-link',
    params: { url: 'https://capynotebook.com/c/1' },
  });
  receive({ id: 3, result: {} });
  await expect(open).resolves.toEqual({});

  receive({ id: 'td', method: 'ui/resource-teardown', params: {} });
  expect(sent.at(-1)).toEqual({ id: 'td', jsonrpc: '2.0', result: {} });
});
