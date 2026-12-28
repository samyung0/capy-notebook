import { hasToast, userToast } from '@/components/ui/userToast';
import { m } from '@/i18n';
import { Allowance, tabAllowance } from './allowance';
import { type HeartbeatClock, onHeartbeat } from './heartbeat';
import { setHeld } from './held';
import { watchIdle } from './idle';
import { decodeFrame, HEARTBEAT, type Message, MessageKind } from './protocol';
import { reconnectDelay } from './reconnectDelay';

/** One room on the socket (a RoomProvider). */
export interface ChannelHandler {
  /** Whether its tab may sleep now that it hid: a note's or an item's room
   * with nothing unsent. None says no. */
  mayHide?(): boolean;
  /** Its turn to send a group of pieces came (`groupTurn`). */
  onGroupTurn?(): void;
  onMessage(message: Message): void;
  /** The user's timeout ended: a room paused by it joins again and resyncs. */
  onResume(): void;
  /** The page went idle: the room's channel ends before the socket closes,
   * reporting no drop. */
  onSleep(): void;
  /** The socket closed: every channel on it ended. */
  onSocketClose(): void;
  /** The socket opened (again): a room that wants to be joined joins. */
  onSocketOpen(): void;
}

export type SocketStatus = 'connecting' | 'connected' | 'disconnected';

/** A socket with no room left closes after this long (a quick remount reuses it). */
const IDLE_CLOSE_MS = 5000;
/** How long `warm` holds a socket open for the room expected on it: under
 * the server's 10 s deadline for a socket that joins no room
 * (`JOIN_DEADLINE`, collaboration-rs/crates/server/src/socket.rs). */
const WARM_MS = 8000;
/** The server's close for a socket that joined no room within its deadline
 * (`JOIN_DEADLINE`, collaboration-rs/crates/server/src/socket.rs). */
const NO_ROOM_JOINED = { code: 1008, reason: 'no room joined' };

/** Says the network is slow (Epo 2026-12-02: "show like a simple toast that
 * the network is slow and reconnection may occur ... lets start here"): a
 * room's open took past `warm`'s hold with no room on the socket, so its
 * early socket goes and the room connects again once it attaches; or its JOIN
 * reached the server past the deadline, so the socket connects again now.
 * Once while it shows (one slow open can do both); none offline, which says
 * so itself, nor in a hidden tab, whose timers run late. */
function toastSlowNetwork() {
  if (typeof document === 'undefined' || document.visibilityState !== 'visible')
    return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (hasToast(SLOW_NETWORK_TOAST)) return;
  userToast({ id: SLOW_NETWORK_TOAST, title: m.connection_slow_network() });
}
const SLOW_NETWORK_TOAST = 'collaboration-slow-network';

/** The largest frame a socket may send before any of its rooms joined; the
 * server closes it on a larger one (`PRE_JOIN_MAX_FRAME`, same file). */
export const PRE_JOIN_MAX_FRAME = 16 * 1024;
/** Joins the server authenticates at once per socket; it closes the socket on
 * one more (`MAX_PENDING_JOINS`, collaboration-rs/crates/server/src/socket.rs).
 * A note with many embeds on screen queues the rest here. */
const MAX_PENDING_JOINS = 8;

/**
 * The tab's socket to one collaboration URL, shared by every room open in
 * the tab (capy-sync 1 multiplexes them by channel). It connects while a room
 * wants it and reconnects after a drop, waiting `reconnectDelay`.
 */
export class CollabSocket {
  private static readonly sockets = new Map<string, CollabSocket>();
  private static idleWatched = false;

  /** A socket of its own (a load generator's peer), not the tab's shared
   * one, pacing its updates under an allowance of its own and beating on
   * the `heartbeat` clock it is given (a Node peer has no worker). */
  static create(url: string, heartbeat: HeartbeatClock): CollabSocket {
    return new CollabSocket(url, heartbeat, new Allowance());
  }

  static for(url: string): CollabSocket {
    let socket = CollabSocket.sockets.get(url);
    if (!socket) {
      // The tab's sockets close while the page is idle (`idle.ts`).
      if (!CollabSocket.idleWatched && typeof window !== 'undefined') {
        CollabSocket.idleWatched = true;
        watchIdle({
          mayHide: () =>
            [...CollabSocket.sockets.values()].every((each) => each.mayHide()),
          sleep: () => {
            for (const each of CollabSocket.sockets.values()) each.sleep();
          },
          wake: () => {
            for (const each of CollabSocket.sockets.values()) each.wake();
          },
        });
      }
      socket = new CollabSocket(url, onHeartbeat);
      CollabSocket.sockets.set(url, socket);
    }
    return socket;
  }

  /** The URL of the tab's socket once a room has used one this page load:
   * where the next room's token points too (the server names one
   * collaboration URL). */
  static tabUrl(): string | null {
    return [...CollabSocket.sockets.keys()].at(-1) ?? null;
  }

  /** Opens the tab's socket now for a room about to join on it (its token
   * just arrived), so the join does not wait for the connection. The hold
   * ends as a room attaches (it holds the socket from then on), at the
   * returned release (the open ended), or after WARM_MS, which says the
   * network is slow while no room holds the socket (a `quiet` hold, for an
   * open that may never join, says nothing). */
  static warm(url: string, { quiet = false } = {}) {
    const socket = CollabSocket.for(url);
    const holder: ChannelHandler = {
      onMessage() {},
      onResume() {},
      onSleep() {},
      onSocketClose() {},
      onSocketOpen() {},
    };
    const release = () => {
      clearTimeout(timer);
      if (!socket.warmers.delete(holder)) return;
      socket.detach(holder);
    };
    const timer = setTimeout(() => {
      const roomless = [...socket.handlers].every((each) =>
        socket.warmers.has(each)
      );
      if (roomless && !quiet) toastSlowNetwork();
      release();
    }, WARM_MS);
    socket.warmers.set(holder, release);
    socket.attach(holder);
    return release;
  }

  status: SocketStatus = 'disconnected';
  private ws: WebSocket | null = null;
  private readonly handlers = new Set<ChannelHandler>();
  /** `warm`'s holds and their releases. */
  private readonly warmers = new Map<ChannelHandler, () => void>();
  private readonly channels = new Map<number, ChannelHandler>();
  /** Channels whose JOIN went out without an answer yet. */
  private readonly pending = new Set<number>();
  /** JOINs held while eight others wait, each with the frames behind it. */
  private queued: {
    after: readonly Uint8Array<ArrayBuffer>[];
    bytes: Uint8Array<ArrayBuffer>;
    channel: number;
  }[] = [];
  /** Frames waiting for the allowance (`reserve`), in order, each with the
   * time it may go, its channel and what it reserved (bytes; none for a free
   * frame); a frame sent behind them waits its turn. */
  private outbox: {
    at: number;
    bytes: Uint8Array<ArrayBuffer>;
    channel: number | undefined;
    charged: boolean;
    /** It went right behind its channel's JOIN (`join`'s `after`). */
    joining: boolean;
    reserved: number | null;
  }[] = [];
  /** Channels a frame sent behind their JOIN was dropped for (a timeout, a
   * dropped group) before it went: their room sends it again at JOINED
   * (`takeUnsent`). */
  private readonly unsent = new Set<number>();
  /** The room sending a group of pieces, until the room acknowledged it, and
   * the rooms waiting to send theirs, in order (`groupTurn`). */
  private turn: ChannelHandler | null = null;
  private turnWaiting: ChannelHandler[] = [];
  private draining: ReturnType<typeof setTimeout> | undefined;
  /** The user's timeout: it ends at this timer (`timeOut`). */
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private timeoutEnds = 0;
  private nextChannel = 1;
  private attempts = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  /** Stops its heartbeat, sent while it is open (`onHeartbeat`). */
  private stopHeartbeat: (() => void) | undefined;
  /** Closed while the page is idle (`sleep`): it opens again only on `wake`. */
  private asleep = false;

  readonly url: string;
  /** Its own allowance; the tab's (`tabAllowance`) when none. */
  private readonly allowance: Allowance | null;
  /** The clock its heartbeat goes by while it is open. */
  private readonly heartbeat: HeartbeatClock;

  private constructor(
    url: string,
    heartbeat: HeartbeatClock,
    allowance: Allowance | null = null
  ) {
    this.url = url;
    this.heartbeat = heartbeat;
    this.allowance = allowance;
    // Back online: the backoff starts over, so the socket opens within the
    // first attempt's random 0–1 s instead of waiting out a long wait, and a
    // network that comes back for a whole school does not bring every tab
    // back at once (Epo 2026-11-24, "Add jitter").
    if (typeof window !== 'undefined')
      window.addEventListener('online', () => {
        if (
          this.asleep ||
          this.status !== 'disconnected' ||
          this.handlers.size === 0
        )
          return;
        clearTimeout(this.retry);
        this.attempts = 0;
        this.scheduleRetry();
      });
  }

  /** A room wants the socket: it connects if it is not already. */
  attach(handler: ChannelHandler) {
    this.handlers.add(handler);
    clearTimeout(this.idle);
    this.idle = undefined;
    if (this.status === 'disconnected' && !this.retry && !this.asleep)
      this.open();
    // A room holds it now: the warm holds give way.
    if (!this.warmers.has(handler))
      for (const release of [...this.warmers.values()]) release();
  }

  /** The room no longer wants it; the last one out closes it after a while. */
  detach(handler: ChannelHandler) {
    this.handlers.delete(handler);
    for (const [channel, owner] of this.channels)
      if (owner === handler) this.channels.delete(channel);
    if (this.handlers.size > 0) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.idle = undefined;
      if (this.handlers.size === 0) this.close();
    }, IDLE_CLOSE_MS);
  }

  /**
   * The page went idle (Epo 2026-10-20): every room's channel ends without
   * a drop and the socket closes, staying closed until `wake`, so the server
   * frees the user's places with no idle timer of its own.
   */
  sleep() {
    if (this.asleep) return;
    this.asleep = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    for (const handler of [...this.handlers]) handler.onSleep();
    this.close();
  }

  private mayHide() {
    return [...this.handlers].every((handler) => handler.mayHide?.() === true);
  }

  /** Input or focus again: the socket opens and its rooms join again,
   * catching up with a step 1 as any rejoin does. */
  wake() {
    if (!this.asleep) return;
    this.asleep = false;
    if (this.handlers.size > 0 && this.status === 'disconnected') this.open();
  }

  /** A fresh channel number for a join of `handler`. */
  channel(handler: ChannelHandler): number {
    const channel = this.nextChannel++;
    this.channels.set(channel, handler);
    return channel;
  }

  release(channel: number) {
    this.channels.delete(channel);
    this.answered(channel);
  }

  /**
   * Sends a frame now, or after the frames waiting before it. A frame the
   * server charges (`charged`: SYNC, awareness; `stateless`) takes its share
   * of the user's update allowance first and waits while the allowance is
   * spent;
   * nothing overtakes it, so a checkpoint request still follows the updates
   * it covers. In a timeout a charged frame is not sent (the server would
   * drop it; the rooms resync after). A stateless one stays when its room's
   * charged frames are dropped. A JOIN (`join`) costs the server one
   * message and none of its bytes; it goes in a timeout too (the server
   * answers it with the notice). `channel`: the room's, so its waiting
   * frames can be dropped (`dropQueued`).
   */
  send(
    bytes: Uint8Array<ArrayBuffer>,
    cost: 'free' | 'charged' | 'join' | 'stateless' = 'free',
    channel?: number,
    joining = false
  ) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const charged = cost === 'charged';
    if (charged && this.timeout) {
      if (joining && channel !== undefined) this.unsent.add(channel);
      return;
    }
    const now = performance.now();
    const reserved =
      cost === 'free' ? null : cost === 'join' ? 0 : bytes.byteLength;
    const wait = reserved === null ? 0 : this.reserve(reserved);
    const at = Math.max(now + wait, this.outbox.at(-1)?.at ?? 0);
    if (at <= now && !this.outbox.length) {
      this.ws.send(bytes);
      return;
    }
    this.outbox.push({ at, bytes, channel, charged, joining, reserved });
    this.drainLater();
    this.updateHeld();
  }

  private reserve(bytes: number) {
    return (this.allowance ?? tabAllowance).reserve(bytes);
  }

  /**
   * A room's group was dropped (busy, or late; review of 43fae032a round 3,
   * finding 2): its channel's charged frames still waiting are dropped, as
   * a timeout drops them, so they neither upload for nothing nor hold back
   * every other room's frames and its own rejoin. What they reserved goes
   * back to the allowance, and the frames kept behind them reserve again in
   * order, from now.
   */
  dropQueued(channel: number) {
    const dropped = (frame: (typeof this.outbox)[number]) =>
      frame.charged && frame.channel === channel;
    if (!this.outbox.some(dropped)) return;
    this.markUnsent(this.outbox.filter(dropped));
    const allowance = this.allowance ?? tabAllowance;
    for (const frame of this.outbox)
      if (frame.reserved !== null) allowance.refund(frame.reserved);
    const now = performance.now();
    let last = now;
    this.outbox = this.outbox
      .filter((frame) => !dropped(frame))
      .map((frame) => {
        const wait = frame.reserved === null ? 0 : this.reserve(frame.reserved);
        last = Math.max(now + wait, last);
        return { ...frame, at: last };
      });
    clearTimeout(this.draining);
    this.draining = undefined;
    this.drainLater();
    this.updateHeld();
  }

  /**
   * Whether `room` may send a group of pieces now: one group at a time on a
   * socket, until the room acknowledged it (round 3, finding 4), as the
   * server holds one unfinished group per user and answers another busy.
   * Otherwise the room waits in line, and `onGroupTurn` tells it its turn
   * came.
   */
  groupTurn(room: ChannelHandler) {
    if (this.turn === null) this.turn = room;
    if (this.turn === room) return true;
    if (!this.turnWaiting.includes(room)) this.turnWaiting.push(room);
    return false;
  }

  /** The room's group was acknowledged or dropped, or it no longer waits:
   * the next room in line takes the turn. */
  endGroupTurn(room: ChannelHandler) {
    this.turnWaiting = this.turnWaiting.filter((each) => each !== room);
    if (this.turn !== room) return;
    this.turn = this.turnWaiting.shift() ?? null;
    this.turn?.onGroupTurn?.();
  }

  /**
   * The user is in a timeout for `ms` (the server said so on one of their
   * channels; Epo 2026-10-18): charged frames waiting are dropped, none goes
   * until it ends, then the allowance is full again and every room paused by
   * it joins again on this socket and resyncs (`onResume`).
   */
  timeOut(ms: number) {
    const ends = performance.now() + ms;
    if (this.timeout && ends <= this.timeoutEnds) return;
    this.timeoutEnds = ends;
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => {
      this.timeout = undefined;
      (this.allowance ?? tabAllowance).reset();
      this.updateHeld();
      for (const handler of [...this.handlers]) handler.onResume();
    }, ms);
    const now = performance.now();
    this.markUnsent(this.outbox.filter((frame) => frame.charged));
    this.outbox = this.outbox
      .filter((frame) => !frame.charged)
      .map((frame) => ({ ...frame, at: now }));
    clearTimeout(this.draining);
    this.draining = undefined;
    this.drainLater();
    this.updateHeld();
  }

  /** Dropped frames that went behind a JOIN: their rooms send them again. */
  private markUnsent(dropped: readonly (typeof this.outbox)[number][]) {
    for (const frame of dropped)
      if (frame.joining && frame.channel !== undefined)
        this.unsent.add(frame.channel);
  }

  /** Whether a frame sent behind `channel`'s JOIN was dropped before it
   * went; asking clears it. */
  takeUnsent(channel: number) {
    return this.unsent.delete(channel);
  }

  private drainLater() {
    if (this.draining || !this.outbox.length) return;
    this.draining = setTimeout(
      () => {
        this.draining = undefined;
        const now = performance.now();
        while (this.outbox.length && this.outbox[0].at <= now) {
          const { bytes } = this.outbox.shift()!;
          if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(bytes);
        }
        this.drainLater();
        this.updateHeld();
      },
      Math.max(0, this.outbox[0].at - performance.now())
    );
  }

  /** The tab holds back while frames wait or the user is in a timeout. */
  private updateHeld() {
    setHeld(this, this.outbox.length > 0 || this.timeout !== undefined);
  }

  /** The socket ended: what waited is dropped, the group turn with it, and a
   * timeout is forgotten (rooms resync on rejoin; the server tells them
   * again if it runs). Its heartbeat stops. */
  private dropOutbox() {
    this.stopHeartbeat?.();
    this.stopHeartbeat = undefined;
    clearTimeout(this.draining);
    this.draining = undefined;
    this.outbox = [];
    this.unsent.clear();
    this.turn = null;
    this.turnWaiting = [];
    clearTimeout(this.timeout);
    this.timeout = undefined;
    this.updateHeld();
  }

  /** The user is in a timeout: charged frames are not sent. */
  get timedOut() {
    return this.timeout !== undefined;
  }

  /** Sends a channel's JOIN, or holds it while eight others wait for theirs.
   * A channel whose JOIN the server answered with a timeout notice keeps its
   * place and joins again from it when the timeout ends. `after`: charged
   * frames that go right behind the JOIN (its step 1 and presence), held
   * with it, so none reaches the server ahead of it. */
  join(
    channel: number,
    bytes: Uint8Array<ArrayBuffer>,
    after: readonly Uint8Array<ArrayBuffer>[] = []
  ) {
    if (this.pending.has(channel) || this.pending.size < MAX_PENDING_JOINS) {
      this.pending.add(channel);
      this.sendJoin(channel, bytes, after);
      return;
    }
    // A later JOIN of the channel (a timeout's end) takes the held one's place.
    this.queued = this.queued.filter((join) => join.channel !== channel);
    this.queued.push({ after, bytes, channel });
  }

  private sendJoin(
    channel: number,
    bytes: Uint8Array<ArrayBuffer>,
    after: readonly Uint8Array<ArrayBuffer>[]
  ) {
    this.unsent.delete(channel);
    this.send(bytes, 'join');
    for (const frame of after) this.send(frame, 'charged', channel, true);
  }

  /** The channel's JOIN was answered or the channel ended: the next goes. */
  private answered(channel: number) {
    if (!this.pending.delete(channel)) {
      this.queued = this.queued.filter((join) => join.channel !== channel);
      return;
    }
    while (this.pending.size < MAX_PENDING_JOINS && this.queued.length) {
      const next = this.queued.shift() as (typeof this.queued)[number];
      this.pending.add(next.channel);
      this.sendJoin(next.channel, next.bytes, next.after);
    }
  }

  private forgetJoins() {
    this.pending.clear();
    this.queued = [];
  }

  private open() {
    this.status = 'connecting';
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.status = 'connected';
      this.attempts = 0;
      // Straight on the socket, past the outbox: the allowance never holds
      // it, and it shows the server this tab's code runs while a long frame
      // to it holds back the pings.
      this.stopHeartbeat = this.heartbeat(() => ws.send(HEARTBEAT));
      for (const handler of [...this.handlers]) handler.onSocketOpen();
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws || !(event.data instanceof ArrayBuffer)) return;
      let messages: Message[];
      try {
        messages = decodeFrame(new Uint8Array(event.data));
      } catch (error) {
        console.warn('Malformed collaboration frame:', error);
        ws.close();
        return;
      }
      for (const message of messages) {
        if (
          message.kind === MessageKind.Joined ||
          message.kind === MessageKind.Refused ||
          message.kind === MessageKind.Closed
        )
          this.answered(message.channel);
        this.channels.get(message.channel)?.onMessage(message);
      }
    };
    ws.onclose = ({ code, reason }) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.status = 'disconnected';
      this.channels.clear();
      this.forgetJoins();
      this.dropOutbox();
      for (const handler of [...this.handlers]) handler.onSocketClose();
      if (this.handlers.size === 0) return;
      if (code === NO_ROOM_JOINED.code && reason === NO_ROOM_JOINED.reason)
        toastSlowNetwork();
      this.scheduleRetry();
    };
  }

  private scheduleRetry() {
    const delay = reconnectDelay(this.attempts++);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (
        this.handlers.size > 0 &&
        this.status === 'disconnected' &&
        !this.asleep
      )
        this.open();
    }, delay);
  }

  private close() {
    const ws = this.ws;
    this.ws = null;
    this.status = 'disconnected';
    this.channels.clear();
    this.forgetJoins();
    this.dropOutbox();
    ws?.close();
  }
}
