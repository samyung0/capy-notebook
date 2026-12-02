import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { m } from '@/i18n';

/* The slow network toast (Epo 2026-12-02): an open that outlasts its early
   socket's hold, or a JOIN the server saw past its deadline, says the
   network is slow and that the connection may reconnect. */

const toasts = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/userToast', () => ({ userToast: toasts }));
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

let url = 0;
const handler = () => ({
  onMessage() {},
  onResume() {},
  onSleep() {},
  onSocketClose() {},
  onSocketOpen() {},
});

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('document', { visibilityState: 'visible' });
});
afterEach(() => {
  toasts.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('says the network is slow when an open outlasts its early socket', () => {
  CollabSocket.warm(`wss://slow-${url++}.test`);
  vi.advanceTimersByTime(8000);
  expect(toasts).toHaveBeenCalledWith({
    id: 'collaboration-slow-network',
    title: m.connection_slow_network(),
  });
});

it('says the network is slow when the server saw no join in time, and connects again', () => {
  const socket = CollabSocket.for(`wss://late-${url++}.test`);
  socket.attach(handler());
  FakeSocket.instances[0].close(1008, 'no room joined');
  expect(toasts).toHaveBeenCalledTimes(1);
  vi.runOnlyPendingTimers();
  expect(FakeSocket.instances).toHaveLength(2);
});
