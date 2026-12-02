import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  dismissToast,
  finishToast,
  shownToasts,
} from '@/components/ui/userToast';
import { m } from '@/i18n';

/* The slow network toast (Epo 2026-12-02): an open that outlasts its early
   socket's hold, or a JOIN the server saw past its deadline, says the
   network is slow and that the connection may reconnect. */

vi.mock('./heartbeat', () => ({ onHeartbeat: () => () => undefined }));

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send() {}
  close(code = 1005, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

const { CollabSocket } = await import('./socket');

const SLOW = 'collaboration-slow-network';
let url = 0;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('document', { visibilityState: 'visible' });
});
afterEach(() => {
  dismissToast();
  finishToast(SLOW);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('says the network is slow when an open outlasts its early socket', () => {
  CollabSocket.warm(`wss://slow-${url++}.test`);
  vi.advanceTimersByTime(8000);
  expect(shownToasts().other).toMatchObject({
    count: 1,
    id: SLOW,
    title: m.connection_slow_network(),
  });
});

it('says it once when the token then answers and the server closes the socket for joining late, and connects again', () => {
  const at = `wss://late-${url++}.test`;
  CollabSocket.warm(at);
  vi.advanceTimersByTime(8000);
  // The token answered: its URL's hold takes the same socket.
  CollabSocket.warm(at);
  FakeSocket.instances[0].close(1008, 'no room joined');
  expect(shownToasts().other).toMatchObject({
    count: 1,
    id: SLOW,
    title: m.connection_slow_network(),
  });
  vi.runOnlyPendingTimers();
  expect(FakeSocket.instances).toHaveLength(2);
});
