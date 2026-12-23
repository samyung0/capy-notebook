import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { issueFor, LABEL, type SentryEvent, sign } from './index';

const secret = 'sentry-client-secret';
const bindings = {
  GITHUB_REPO: 'samyung0/capy-notebook',
  GITHUB_TOKEN: 'github-token',
  SENTRY_CLIENT_SECRET: secret,
};

const event: SentryEvent = {
  culprit: 'notes.save',
  exception: {
    values: [
      {
        stacktrace: {
          frames: [
            { filename: 'node_modules/lib.js', function: 'lib', lineno: 1 },
            {
              filename: 'src/notes/save.ts',
              function: 'save',
              in_app: true,
              lineno: 42,
            },
          ],
        },
        type: 'TypeError',
        value: 'x is undefined, ask @someone',
      },
    ],
  },
  issue_id: '1117540176',
  level: 'error',
  tags: [['environment', 'uat']],
  title: 'TypeError: x is undefined',
  web_url: 'https://stable-studio.sentry.io/issues/1117540176/events/abc/',
};

// The Worker hands its GitHub calls to waitUntil only after it has read the
// body, so await the response before the pending work.
function hook(body: string, signature: string, resource = 'event_alert') {
  const pending: Promise<unknown>[] = [];
  const response = worker.fetch(
    new Request('https://sentry-autofix.capynotebook.com/', {
      body,
      headers: {
        'Sentry-Hook-Resource': resource,
        'Sentry-Hook-Signature': signature,
      },
      method: 'POST',
    }),
    bindings,
    { waitUntil: (promise) => pending.push(promise) }
  );
  return { pending, response };
}

function github(open: { body: string; number: number }[] = []) {
  const calls: { body?: string; method: string; url: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      calls.push({ body: init.body as string | undefined, method, url });
      let result: unknown = open;
      if (method === 'POST') result = { number: 7 };
      return Promise.resolve(Response.json(result));
    })
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('Sentry autofix hook', () => {
  it('opens a labelled issue for a signed alert', async () => {
    const calls = github();
    const body = JSON.stringify({ action: 'triggered', data: { event } });
    const { pending, response } = hook(body, await sign(body, secret));
    expect((await response).status).toBe(202);
    await Promise.all(pending);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET https://api.github.com/repos/samyung0/capy-notebook/issues?state=open&labels=${LABEL}&per_page=100`,
      'POST https://api.github.com/repos/samyung0/capy-notebook/issues',
      'POST https://api.github.com/repos/samyung0/capy-notebook/issues/7/labels',
    ]);
    const created = JSON.parse(calls[1].body ?? '{}');
    expect(created.title).toBe('TypeError: x is undefined');
    expect(created.labels).toBeUndefined();
    expect(created.body).toContain('at save (src/notes/save.ts:42)');
    expect(created.body).not.toContain('node_modules/lib.js');
    expect(created.body).not.toContain('@someone');
    expect(created.body).toContain(event.web_url);
    expect(JSON.parse(calls[2].body ?? '{}')).toEqual({ labels: [LABEL] });
  });

  it('adds nothing while the Sentry issue already has an open issue', async () => {
    const { marker } = issueFor(event);
    const calls = github([{ body: `text\n${marker}`, number: 3 }]);
    const body = JSON.stringify({ data: { event } });
    const { pending, response } = hook(body, await sign(body, secret));
    expect((await response).status).toBe(202);
    await Promise.all(pending);
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('refuses a request without a valid signature', async () => {
    const calls = github();
    const body = JSON.stringify({ data: { event } });
    expect((await hook(body, 'deadbeef').response).status).toBe(401);
    expect((await hook(body, '').response).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('acknowledges other resources without opening an issue', async () => {
    const calls = github();
    const body = JSON.stringify({ action: 'created' });
    const { pending, response } = hook(
      body,
      await sign(body, secret),
      'installation'
    );
    expect((await response).status).toBe(204);
    expect(pending).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('links only to Sentry', () => {
    const { body } = issueFor({ ...event, web_url: 'https://evil.example/' });
    expect(body).not.toContain('evil.example');
  });
});
