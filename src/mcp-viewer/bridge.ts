/** A view's side of MCP Apps (spec 2026-01-26): JSON-RPC 2.0 over postMessage with the
 * host's frame. Written out instead of the official SDK (@modelcontextprotocol/ext-apps),
 * which brings the MCP client, core and zod (540 KB minified) for the few messages the
 * canvas viewer sends and takes. */

export const PROTOCOL_VERSION = '2026-01-26';

/** What the host says about itself; the viewer reads only these. */
export type HostContext = {
  locale?: string;
  styles?: { variables?: Record<string, string | undefined> };
  theme?: 'dark' | 'light';
};

/** An MCP CallToolResult, as far as the viewer reads one. */
export type ToolResult = {
  _meta?: Record<string, unknown>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

type Message = {
  error?: { code?: number; message?: string };
  id?: number | string;
  jsonrpc?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
};

/** Connects to the host: `ui/initialize`, then `ui/notifications/initialized` once its
 * context is applied. `context` gets the first context and each change after it (a
 * partial one, to merge); `result` each tool result the host sends. */
export function connectHost(
  on: {
    context: (context: HostContext) => void;
    result: (result: ToolResult) => void;
  },
  host: Pick<Window, 'postMessage'> = window.parent,
  frame: Pick<Window, 'addEventListener'> = window
) {
  let next = 1;
  const pending = new Map<
    Message['id'],
    { reject: (error: Error) => void; resolve: (result: unknown) => void }
  >();
  const post = (message: Message) =>
    host.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const request = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const id = next++;
      pending.set(id, { reject, resolve });
      post({ id, method, params });
    });

  frame.addEventListener('message', (event) => {
    if (event.source !== host) return;
    const message = event.data as Message | null;
    if (message?.jsonrpc !== '2.0') return;
    const { error, id, method, params } = message;
    if (!method) {
      const waiting = pending.get(id);
      pending.delete(id);
      if (error) waiting?.reject(new Error(error.message ?? 'Host error'));
      else waiting?.resolve(message.result);
      return;
    }
    if (id !== undefined) {
      // The host asks before it unmounts the view, and may ping; nothing else is ours.
      if (method === 'ui/resource-teardown' || method === 'ping')
        post({ id, result: {} });
      else post({ error: { code: -32_601, message: 'Method not found' }, id });
      return;
    }
    if (method === 'ui/notifications/tool-result')
      on.result((params ?? {}) as ToolResult);
    else if (method === 'ui/notifications/host-context-changed')
      on.context((params ?? {}) as HostContext);
  });

  const ready = request('ui/initialize', {
    appCapabilities: {},
    appInfo: { name: 'capy-canvas', version: '1' },
    protocolVersion: PROTOCOL_VERSION,
  }).then((result) => {
    on.context(
      ((result as { hostContext?: HostContext }).hostContext ??
        {}) as HostContext
    );
    post({ method: 'ui/notifications/initialized' });
  });

  return {
    /** Calls one of the server's tools, an app-only one included. */
    callTool: (name: string, args: Record<string, unknown>) =>
      ready.then(
        () =>
          request('tools/call', {
            arguments: args,
            name,
          }) as Promise<ToolResult>
      ),
    /** Asks the host to open `url` in a browser; it may ask the person first. */
    openLink: (url: string) => request('ui/open-link', { url }),
    ready,
    /** The page's size changed: the host fits its frame to it. */
    sizeChanged: (width: number, height: number) =>
      post({
        method: 'ui/notifications/size-changed',
        params: { height, width },
      }),
  };
}
