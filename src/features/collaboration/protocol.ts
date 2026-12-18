/**
 * capy-sync 1, the collaboration server's wire protocol
 * (collaboration-rs/crates/server/src/protocol.rs): `varuint channel`,
 * `u8 type`, `varuint length`, `payload`, several messages per WebSocket
 * frame. SYNC and AWARENESS carry y-sync v1 and y-protocols awareness
 * messages unchanged.
 */

export const MessageKind = {
  Ack: 6,
  Awareness: 7,
  Closed: 4,
  Join: 0,
  Joined: 1,
  Leave: 3,
  QueryAwareness: 8,
  Refused: 2,
  Stateless: 9,
  Sync: 5,
  Token: 11,
  TokenRequest: 10,
} as const;
export type MessageKind = (typeof MessageKind)[keyof typeof MessageKind];

/** y-sync v1 message types inside SYNC, and a piece (`pieceMessage`). */
export const SyncKind = { Piece: 3, Step1: 0, Step2: 1, Update: 2 } as const;

/**
 * The socket's heartbeat (protocol 41): a text frame of exactly this, sent
 * every `HEARTBEAT_MS` while the socket is open (`heartbeat.ts`; `HEARTBEAT`
 * and `HEARTBEAT_MS` in protocol.rs, a test keeps them equal). The server's
 * silent window and a group's slack hold at least two. It shows the tab's
 * code runs, which the browser's automatic pongs do not: a long frame to the
 * tab holds back the server's pings and the acknowledgement a group's rest
 * waits for, so the heartbeats keep the socket open and a group waiting on
 * its first piece's acknowledgement alive (up to its limit).
 */
export const HEARTBEAT = 'heartbeat';
export const HEARTBEAT_MS = 20_000;

export interface Message {
  channel: number;
  kind: number;
  payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A growable byte buffer with lib0 varuint and varstring writers. */
export class Writer {
  private bytes: Uint8Array<ArrayBuffer> = new Uint8Array(64);
  private length = 0;

  private reserve(extra: number) {
    if (this.length + extra <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < this.length + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.bytes.subarray(0, this.length));
    this.bytes = next;
  }

  varUint(value: number) {
    this.reserve(10);
    let rest = value;
    while (rest > 0x7f) {
      this.bytes[this.length++] = (rest % 0x80) | 0x80;
      rest = Math.floor(rest / 0x80);
    }
    this.bytes[this.length++] = rest;
    return this;
  }

  byte(value: number) {
    this.reserve(1);
    this.bytes[this.length++] = value;
    return this;
  }

  raw(value: Uint8Array) {
    this.reserve(value.length);
    this.bytes.set(value, this.length);
    this.length += value.length;
    return this;
  }

  varBytes(value: Uint8Array) {
    return this.varUint(value.length).raw(value);
  }

  varString(value: string) {
    return this.varBytes(encoder.encode(value));
  }

  done(): Uint8Array<ArrayBuffer> {
    return this.bytes.slice(0, this.length);
  }
}

/** Reads lib0 varuints and varstrings from a buffer. */
export class Reader {
  at = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get done() {
    return this.at >= this.bytes.length;
  }

  varUint(): number {
    let value = 0;
    let factor = 1;
    for (;;) {
      if (this.at >= this.bytes.length) throw new Error('truncated message');
      const byte = this.bytes[this.at++];
      value += (byte & 0x7f) * factor;
      if (byte < 0x80) return value;
      factor *= 0x80;
      if (factor > 2 ** 56) throw new Error('malformed varuint');
    }
  }

  byte(): number {
    if (this.at >= this.bytes.length) throw new Error('truncated message');
    return this.bytes[this.at++];
  }

  varBytes(): Uint8Array {
    const length = this.varUint();
    if (this.at + length > this.bytes.length)
      throw new Error('truncated message');
    const value = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return value;
  }

  varString(): string {
    return decoder.decode(this.varBytes());
  }
}

export function encodeMessage(
  writer: Writer,
  channel: number,
  kind: MessageKind,
  payload: Uint8Array
) {
  writer.varUint(channel).byte(kind).varBytes(payload);
}

export function message(
  channel: number,
  kind: MessageKind,
  payload: Uint8Array = new Uint8Array()
) {
  const writer = new Writer();
  encodeMessage(writer, channel, kind, payload);
  return writer.done();
}

export function decodeFrame(frame: Uint8Array): Message[] {
  const reader = new Reader(frame);
  const messages: Message[] = [];
  while (!reader.done) {
    const channel = reader.varUint();
    const kind = reader.byte();
    messages.push({ channel, kind, payload: reader.varBytes() });
  }
  return messages;
}

export const text = (value: string) => new Writer().varString(value).done();
export const readText = (payload: Uint8Array) =>
  new Reader(payload).varString();

export const syncMessage = (kind: number, body: Uint8Array) =>
  new Writer().varUint(kind).varBytes(body).done();

export function readSync(payload: Uint8Array) {
  const reader = new Reader(payload);
  const kind = reader.varUint();
  return { body: reader.varBytes(), kind };
}

/** A SYNC payload carrying piece `index` of the `count` a step 2 or update
 * was cut in (`splitUpdate`): the room keeps a group's pieces and admits
 * them as one update after the last, or none of them (`sync::PIECE` in
 * collaboration-rs/crates/server/src/protocol.rs). */
export function pieceMessage(
  kind: typeof SyncKind.Step2 | typeof SyncKind.Update,
  index: number,
  count: number,
  piece: Uint8Array
) {
  const head = new Writer().varUint(kind).varUint(index).varUint(count).done();
  return new Writer()
    .varUint(SyncKind.Piece)
    .varUint(head.length + piece.length)
    .raw(head)
    .raw(piece)
    .done();
}

/**
 * The client protocol this build speaks, sent on every JOIN and draft send.
 * The collaboration server refuses a client below its room family's minimum
 * or above its own number (`collaboration-outdated`); its `CLIENT_PROTOCOL`
 * in protocol.rs is the same number (a test keeps them equal). When to bump:
 * openwiki/frontend/plate-editor.md "Client protocol".
 */
// 59 gives each flashcard face one picture or film (`image`, `backImage`).
export const CLIENT_PROTOCOL = 59;

/** A JOIN's payload: the room, the token, the client protocol, the Y.Doc's
 * client id (Q213), the stored version it holds (in-place collection, 0 when
 * new), an embed's note channel (Epo 2026-10-20; 0 outside a note: channels
 * count from 1), then the editing session's id (Q472, 16 bytes). */
export function joinPayload(
  room: string,
  token: string,
  clientId: number,
  version: number,
  sessionId: Uint8Array,
  note?: number
) {
  return new Writer()
    .varString(room)
    .varString(token)
    .varUint(CLIENT_PROTOCOL)
    .varUint(clientId)
    .varUint(version)
    .varUint(note ?? 0)
    .varBytes(sessionId)
    .done();
}

const isClientId = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= 0xff_ff_ff_ff;

/** The Yjs client ids a collaboration token offers, which Go mints fresh
 * per token: the session's (`clientId`, Q213) and, on a DOCX write token,
 * its editor's resident layout worker's (`workerClientId`, Q219). A token
 * without a valid id is refused here: the server would refuse its JOIN
 * anyway. */
export function tokenClientIds(token: string): {
  clientId: number;
  workerClientId?: number;
} {
  const { clientId, workerClientId } = tokenClaims(token);
  if (
    !isClientId(clientId) ||
    !(workerClientId === undefined || isClientId(workerClientId))
  )
    throw new Error('The collaboration token offers no client id');
  return { clientId, workerClientId };
}

/** A room token's claims, unchecked (its signature is the server's to
 * check); none for what is not a token the API minted. */
export function tokenClaims(token: string): Record<string, unknown> {
  try {
    const payload = (token.split('.')[1] ?? '')
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    const claims: unknown = JSON.parse(atob(payload));
    return claims && typeof claims === 'object'
      ? (claims as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export const closedPayload = (code: number, reason: string) =>
  new Writer().varUint(code).varString(reason).done();

export function readClosed(payload: Uint8Array) {
  const reader = new Reader(payload);
  return { code: reader.varUint(), reason: reader.varString() };
}
