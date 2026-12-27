import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/api/auth', () => ({
  authHeaders: async () => ({}),
  USE_MSW: false,
}));
const drawPdfPages = vi.fn();
vi.mock('@/features/files/pdfPages', async (original) => ({
  ...(await original<typeof import('@/features/files/pdfPages')>()),
  drawPdfPages,
}));

const { api } = await import('@/api/client');
const { PdfPageError } = await import('@/features/files/pdfPages');
const { turnPages } = await import('./turnPages');

afterEach(() => {
  vi.restoreAllMocks();
  drawPdfPages.mockReset();
});

const turn = { conversationId: 'c_1', messageId: 'm_1' };
const request = {
  bbox: [0, 0, 500, 500] as [number, number, number, number],
  callId: 'call_1',
  edge: 1568,
  fileId: 'f_1',
  page: 3,
};
const PAGE = '/conversations/c_1/messages/m_1/page';

function open() {
  vi.spyOn(api, 'get').mockResolvedValue({ url: 'https://files/f_1' });
  return vi.spyOn(api, 'post').mockResolvedValue(undefined);
}

it('draws the page a turn asks for, once, and sends it', async () => {
  const post = open();
  drawPdfPages.mockResolvedValue([{ jpeg: new Blob(['jpeg']) }]);
  const pages = turnPages(new AbortController().signal);
  // A reconnect replays the request.
  await Promise.all([pages.asked(turn, request), pages.asked(turn, request)]);
  expect(drawPdfPages).toHaveBeenCalledExactlyOnceWith(
    {
      box: [0, 0, 500, 500],
      edge: 1568,
      maxBytes: 1 << 20,
      pages: [3],
      source: { url: 'https://files/f_1' },
    },
    expect.anything()
  );
  expect(post).toHaveBeenCalledExactlyOnceWith(
    PAGE,
    { callId: 'call_1', jpeg: btoa('jpeg') },
    expect.anything()
  );
});

it('says at once when it cannot draw the page', async () => {
  const post = open();
  drawPdfPages.mockRejectedValue(new PdfPageError('broken', 3));
  await turnPages(new AbortController().signal).asked(turn, request);
  expect(post).toHaveBeenCalledWith(
    PAGE,
    { callId: 'call_1', jpeg: undefined },
    expect.anything()
  );
});

it.each(['download', 'sending'])(
  'draws the page again after its %s failed, once a reconnect replays it',
  async (failed) => {
    const post = open();
    drawPdfPages.mockResolvedValue([{ jpeg: new Blob(['jpeg']) }]);
    if (failed === 'sending') post.mockRejectedValueOnce(new Error('offline'));
    else drawPdfPages.mockRejectedValueOnce(new PdfPageError('offline'));
    const pages = turnPages(new AbortController().signal);
    await pages.asked(turn, request);
    // Another tab may still send it.
    expect(post).not.toHaveBeenCalledWith(
      PAGE,
      { callId: 'call_1', jpeg: undefined },
      expect.anything()
    );
    await pages.asked(turn, request);
    expect(drawPdfPages).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith(
      PAGE,
      { callId: 'call_1', jpeg: btoa('jpeg') },
      expect.anything()
    );
  }
);

it.each(['call', 'turn'])('drops the page when its %s ends', async (ends) => {
  const post = open();
  const controller = new AbortController();
  const pages = turnPages(controller.signal);
  drawPdfPages.mockImplementation(
    (_request, signal: AbortSignal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason))
      )
  );
  const asked = pages.asked(turn, request);
  await vi.waitFor(() => expect(drawPdfPages).toHaveBeenCalled());
  if (ends === 'call') pages.ended('call_1');
  else controller.abort();
  await asked;
  expect(post).not.toHaveBeenCalled();
});
