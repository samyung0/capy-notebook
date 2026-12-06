import { HttpResponse, http } from 'msw';
import { setupServer } from 'msw/node';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { streamChat } from '@/api/chatStream';
import { files, workspaces } from './db';
import {
  getMockScenarioHandlers,
  humaCodedError,
  mockClerkApiError,
  mockScenarioOptions,
} from './scenarios';

const server = setupServer(
  http.post('*/__mock/auth/:operation', () =>
    HttpResponse.json({ error: null })
  )
);
beforeAll(() => {
  vi.stubGlobal('location', new URL('http://localhost/'));
  server.listen({ onUnhandledRequest: 'error' });
});
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => {
  server.close();
  vi.unstubAllGlobals();
});

describe('mock user scenarios', () => {
  it('keeps scenario identifiers unique and maps network scenarios to handlers', () => {
    const ids = mockScenarioOptions.map(({ id }) => id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(getMockScenarioHandlers('none')).toEqual([]);
    expect(getMockScenarioHandlers('offline')).toEqual([]);
    // Runtime-only scenarios change client state, not handlers.
    const runtimeOnly = [
      'none',
      'offline',
      'connection-reconnecting',
      'collab-chaos',
      'onboarding-get-started',
    ];
    for (const id of ids) {
      if (runtimeOnly.includes(id)) continue;
      expect(getMockScenarioHandlers(id).length).toBeGreaterThan(0);
    }
  });

  it('fails the selected auth step while allowing earlier steps and clearing the override', async () => {
    server.resetHandlers(
      http.post('*/__mock/auth/:operation', () =>
        HttpResponse.json({ error: null })
      )
    );
    server.use(...getMockScenarioHandlers('auth-code'));
    const post = (step: string) =>
      fetch(`http://localhost/__mock/auth/${step}`, { method: 'POST' }).then(
        (response) => response.json()
      );
    expect(await post('sign-up')).toEqual({ error: null });
    expect(await post('verify-code')).toEqual({
      error: mockClerkApiError('That code is incorrect or has expired.'),
    });
    server.resetHandlers();
    expect(await post('verify-code')).toEqual({ error: null });
  });

  it('uses the real upload, cloud-job and flashcard study endpoints', async () => {
    server.use(...getMockScenarioHandlers('ingest-slots'));
    const upload = await fetch(
      'http://localhost/api/workspaces/ws_1/sources/uploads',
      {
        method: 'POST',
      }
    );
    expect(upload.status).toBe(429);
    expect(await upload.json()).toMatchObject({
      errors: [{ message: 'too_many_ingest_leases' }],
    });
    server.use(...getMockScenarioHandlers('import-job-failed'));
    expect(
      await (
        await fetch(
          'http://localhost/api/workspaces/ws_1/sources/imports/job_1'
        )
      ).json()
    ).toMatchObject({
      errorCode: 'provider_file_unavailable',
      jobId: 'job_1',
      status: 'failed',
    });
    server.use(...getMockScenarioHandlers('flashcard-progress'));
    expect(
      (
        await fetch('http://localhost/api/review/ratings', {
          body: '{}',
          method: 'POST',
        })
      ).status
    ).toBe(500);
  });

  it('delivers pending-source warnings, answer blocks and undo effects through the real chat parser', async () => {
    const interceptedFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
      interceptedFetch(
        typeof input === 'string' ? new URL(input, 'http://localhost') : input,
        init
      )
    );
    const onPendingSources = vi.fn();
    const onBlockDelta = vi.fn();
    const onToolEnd = vi.fn();
    const onError = vi.fn();
    server.use(...getMockScenarioHandlers('chat-pending-sources'));
    await streamChat(
      'ws_bio',
      { text: 'Preview', workspaceOnly: false },
      { onBlockDelta, onError, onPendingSources }
    );
    expect(onPendingSources).toHaveBeenCalledWith({
      fileIds: ['f_2'],
      omitted: true,
    });
    expect(onBlockDelta).toHaveBeenCalledWith(
      'mock-answer',
      'This answer uses the previous indexed source.'
    );
    server.use(...getMockScenarioHandlers('chat-undo-refused'));
    await streamChat(
      'ws_bio',
      { text: 'Preview', workspaceOnly: false },
      { onError, onToolEnd }
    );
    expect(onToolEnd).toHaveBeenCalledWith(
      'mock_edit',
      expect.objectContaining({
        effects: [
          expect.objectContaining({
            undo: { operationId: 'mock_edit', status: 'available' },
          }),
        ],
        outcome: 'succeeded',
      })
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('builds the Huma coded envelope consumed by the API client', () => {
    expect(
      humaCodedError('storage_quota_exceeded', 'Storage is full.', {
        limitBytes: 10,
        usedBytes: 10,
      })
    ).toEqual({
      detail: 'Storage is full.',
      errors: [
        {
          message: 'storage_quota_exceeded',
          value: { limitBytes: 10, usedBytes: 10 },
        },
      ],
      status: 403,
      title: 'Forbidden',
    });
  });

  it("refuses a full viewer's content writes only where the viewer pays, leaving study progress open", async () => {
    const shared = { ...workspaces[0], id: 'ws_shared_test', isOwner: false };
    const own = files.find((row) => row.workspaceId === workspaces[0].id)!;
    workspaces.push(shared);
    files.push({ ...own, id: 'f_shared_test', workspaceId: shared.id });
    try {
      server.use(
        http.all('*/api/*', () => new HttpResponse(null, { status: 204 }))
      );
      server.use(...getMockScenarioHandlers('account-storage-full'));
      const write = (method: string, path: string) =>
        fetch(`http://localhost/api/${path}`, { body: '{}', method });
      const refused = await write('POST', `files/${own.id}/annotations`);
      expect(refused.status).toBe(403);
      expect((await refused.json()).errors[0].message).toBe(
        'storage_quota_exceeded'
      );
      expect(
        (await write('POST', 'files/f_shared_test/annotations')).status
      ).toBe(204);
      expect((await write('POST', 'review/ratings')).status).toBe(204);
    } finally {
      workspaces.splice(workspaces.indexOf(shared), 1);
      files.splice(
        files.findIndex((row) => row.id === 'f_shared_test'),
        1
      );
    }
  });
});
