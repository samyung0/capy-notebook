// Material-memory peer client (2026-12-11 run). Speaks capy-sync 1
// (collaboration-rs/crates/server/src/protocol.rs) over Node's WebSocket and
// writes each kind of material room the way its editor does, so run.py can
// read the collaboration server's memory per kind. yjs is the only
// dependency; run.py's host bundles it in (esbuild, see run.py).
//
//   node client.mjs hold <room,room,...> <sockets-per-room> <read|write>
//   node client.mjs note <room> <paragraphs> <node-cap>
//   node client.mjs cards <room> <cards> <front-chars> <back-chars>
//   node client.mjs type <room> <chars>
//   node client.mjs board <room> <strokes> <shapes-every> <state-cap>
//
// hold: every socket joins its room and reads the whole state (step 1 with
//   an empty state vector), then waits for a line on stdin and leaves.
// note: types paragraphs into a Plate note as slate-yjs sends them: an
//   embedded XmlText with its type and id, one character a transaction, a
//   bold mark over every tenth word; a new tab (client id) every 100
//   paragraphs; stops at `paragraphs` or once the note holds `node-cap`
//   Plate nodes (elements plus leaves).
// cards: adds cards to a flashcard set (a map of order, front and back) and
//   types each side a character a transaction; a new tab every 100 cards.
// type: types characters at the end of the first Y.Text the room's
//   document holds (a quiz's part, a card's front), one a transaction.
// board: draws pen strokes on a canvas as the editor writes one (the element
//   with its first point, then its points and box at half and at all 41
//   points), with a labelled shape every `shapes-every` strokes (0: none); a
//   new tab every 1,000 strokes; stops at `strokes` or past `state-cap`
//   bytes of the board's state.
//
// Every writing mode asks for a checkpoint at the end, prints `built`, waits
// for a line on stdin (run.py reads the server meanwhile) and then leaves.
// Environment: COLLAB_URL, COLLAB_ORIGIN, COLLABORATION_SECRET, PROTOCOL,
// USER_ID. Events go to stdout as JSON lines.
import { createHmac, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import * as Y from 'yjs';
import { docToBoardJson } from '../../../../src/features/blocksuite/boardJson.ts';

const K = {
  Join: 0, Joined: 1, Refused: 2, Leave: 3, Closed: 4, Sync: 5, Ack: 6,
  Awareness: 7, QueryAwareness: 8, Stateless: 9, TokenRequest: 10, Token: 11,
};
const STEP1 = 0, STEP2 = 1, UPDATE = 2;
const HEARTBEAT_MS = 20_000;

const env = (name) => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
};
const now = () => Date.now();
const emit = (event, fields = {}) =>
  process.stdout.write(`${JSON.stringify({ event, t: now(), ...fields })}\n`);

const lines = createInterface({ input: process.stdin });
const waiting = [];
lines.on('line', () => waiting.shift()?.());
const proceed = () => new Promise((resolve) => waiting.push(resolve));

// ---------------------------------------------------------------- encoding

function varUint(value) {
  const out = [];
  let rest = value;
  while (rest > 0x7f) {
    out.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  out.push(rest);
  return Uint8Array.from(out);
}
const varBytes = (bytes) => Buffer.concat([varUint(bytes.length), bytes]);
const varString = (text) => varBytes(Buffer.from(text, 'utf8'));

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.at = 0;
  }
  varUint() {
    let value = 0, scale = 1;
    for (;;) {
      const byte = this.bytes[this.at++];
      if (byte === undefined) throw new Error('truncated');
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 0x80;
    }
  }
  varBytes() {
    const len = this.varUint();
    const out = this.bytes.subarray(this.at, this.at + len);
    this.at += len;
    return out;
  }
  string() {
    return Buffer.from(this.varBytes()).toString('utf8');
  }
  get left() {
    return this.bytes.length - this.at;
  }
}

const message = (channel, kind, payload) =>
  Buffer.concat([varUint(channel), Uint8Array.of(kind), varBytes(payload)]);
const syncPayload = (type, body) => Buffer.concat([varUint(type), varBytes(body)]);

// ------------------------------------------------------------------ tokens

/** A room token as the Go API mints one (HS256, `clientId` claim). */
function mintToken(room, clientId, access) {
  const t = Math.floor(now() / 1000);
  const claims = {
    access,
    aud: 'capy-collaboration',
    clientId,
    exp: t + 4 * 3600,
    iat: t,
    iss: 'capy-api',
    jti: `mm_${randomBytes(8).toString('hex')}`,
    name: 'Memory peer',
    room,
    schema: Number(room.split(':').at(-1)),
    sub: env('USER_ID'),
  };
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}`;
  const signature = createHmac('sha256', env('COLLABORATION_SECRET')).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}

const freshClient = () => {
  for (;;) {
    const id = randomBytes(4).readUInt32BE(0) >>> 1;
    if (id > 1) return id;
  }
};

// ------------------------------------------------------------------ socket

/** One WebSocket with its channels, as one browser tab's socket. */
class Socket {
  constructor() {
    this.channels = new Map();
    this.next = 1;
    this.errors = [];
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(env('COLLAB_URL'), { headers: { Origin: env('COLLAB_ORIGIN') } });
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        this.beat = setInterval(() => ws.readyState === 1 && ws.send('heartbeat'), HEARTBEAT_MS);
        resolve();
      };
      ws.onerror = (event) => reject(new Error(`socket error: ${event.message ?? 'unknown'}`));
      ws.onclose = (event) => {
        clearInterval(this.beat);
        this.closed = true;
        for (const ch of this.channels.values())
          if (!ch.leaving) ch.fail?.(new Error(`socket closed ${event.code} ${event.reason}`));
      };
      ws.onmessage = (event) => {
        if (typeof event.data === 'string') return;
        this.onFrame(new Uint8Array(event.data));
      };
      this.ws = ws;
    });
  }

  send(channel, kind, payload) {
    this.ws.send(message(channel, kind, payload));
  }

  onFrame(frame) {
    const r = new Reader(frame);
    while (r.left > 0) {
      const channel = r.varUint();
      const kind = r.bytes[r.at++];
      const payload = r.varBytes();
      const ch = this.channels.get(channel);
      if (ch) this.onMessage(ch, kind, payload);
    }
  }

  onMessage(ch, kind, payload) {
    switch (kind) {
      case K.Joined:
        ch.writable = payload[0] === 1;
        ch.onJoined?.();
        break;
      case K.Refused: {
        const reason = new Reader(payload).string();
        this.errors.push({ room: ch.room, kind: 'refused', reason });
        ch.fail?.(new Error(`refused: ${reason}`));
        break;
      }
      case K.Closed: {
        const r = new Reader(payload);
        const code = r.varUint();
        const reason = r.string();
        if (!ch.leaving) {
          this.errors.push({ room: ch.room, kind: 'closed', code, reason });
          ch.fail?.(new Error(`closed: ${code} ${reason}`));
        }
        break;
      }
      case K.Sync: {
        const r = new Reader(payload);
        const type = r.varUint();
        const body = r.varBytes();
        if (type === STEP2) ch.onStep2?.(body);
        else if (type === UPDATE) ch.onUpdate?.(body);
        else if (type === STEP1 && ch.answerStep1) {
          // The server's step 1 after JOINED: a writer answers it with what
          // it holds that the room lacks (nothing new here).
          this.send(ch.id, K.Sync, syncPayload(STEP2, Y.encodeStateAsUpdate(ch.doc, body)));
        }
        break;
      }
      case K.Ack:
        ch.acked += new Reader(payload).varUint();
        ch.onAck?.();
        break;
      case K.Stateless: {
        let value;
        try {
          value = JSON.parse(new Reader(payload).string());
        } catch {
          value = { type: 'unparsed' };
        }
        ch.onStateless?.(value);
        break;
      }
      case K.TokenRequest:
        this.send(ch.id, K.Token, varString(mintToken(ch.room, ch.client, ch.access)));
        break;
      default:
        break;
    }
  }

  /** A JOIN under `client`, as a tab's RoomProvider sends it. */
  join(room, client, access) {
    const id = this.next++;
    const ch = { id, room, client, access, sent: 0, acked: 0, leaving: false };
    this.channels.set(id, ch);
    const payload = Buffer.concat([
      varString(room),
      varString(mintToken(room, client, access)),
      varUint(Number(env('PROTOCOL'))),
      varUint(client),
      varUint(0), // a new session holding no stored version
      varUint(0), // no embed parent
      varBytes(randomBytes(16)),
    ]);
    const started = now();
    return new Promise((resolve, reject) => {
      ch.onJoined = () => {
        ch.joinMs = now() - started;
        ch.fail = (error) => {
          ch.failed = error;
        };
        resolve(ch);
      };
      ch.fail = reject;
      this.send(id, K.Join, payload);
    });
  }

  /** The room's whole state: step 1 with an empty state vector. */
  step1(ch) {
    return new Promise((resolve, reject) => {
      ch.onStep2 = (body) => {
        ch.onStep2 = null;
        resolve(body);
      };
      const previous = ch.fail;
      ch.fail = (error) => {
        previous?.(error);
        reject(error);
      };
      this.send(ch.id, K.Sync, syncPayload(STEP1, Uint8Array.of(0)));
    });
  }

  update(ch, bytes) {
    ch.sent += 1;
    this.send(ch.id, K.Sync, syncPayload(UPDATE, bytes));
  }

  untilAcked(ch, timeoutMs = 300_000) {
    if (ch.acked >= ch.sent) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${ch.room}: ${ch.acked}/${ch.sent} acked after ${timeoutMs} ms`)),
        timeoutMs
      );
      ch.onAck = () => {
        if (ch.acked >= ch.sent) {
          clearTimeout(timer);
          ch.onAck = null;
          resolve();
        }
      };
      ch.fail = (error) => {
        clearTimeout(timer);
        reject(error);
      };
    });
  }

  leave(ch) {
    ch.leaving = true;
    this.send(ch.id, K.Leave, Buffer.concat([Uint8Array.of(0), varUint(ch.client)]));
  }

  checkpoint(ch, timeoutMs = 300_000) {
    const id = `mm-${randomBytes(6).toString('hex')}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no checkpoint receipt in ${timeoutMs} ms`)), timeoutMs);
      ch.onStateless = (value) => {
        if (value.type === 'checkpoint-persisted' && value.checkpointIds?.includes(id)) {
          clearTimeout(timer);
          ch.onStateless = null;
          resolve();
        }
      };
      ch.fail = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      this.send(ch.id, K.Stateless, varString(JSON.stringify({ type: 'checkpoint-request', id })));
    });
  }

  close() {
    this.ws.close(1000);
  }

  /** Waits while the socket's send buffer is above `limit` bytes. */
  async drain(limit = 4 << 20) {
    while (this.ws.bufferedAmount > limit) await new Promise((r) => setTimeout(r, 2));
  }
}

// ----------------------------------------------------------------- writers

/** A writing tab: its own channel and client id over one document, which
 * sends each local transaction as one update (with a window of unanswered
 * updates, as the room's acknowledgements allow). */
class Writer {
  constructor(socket, room, doc) {
    this.socket = socket;
    this.room = room;
    this.doc = doc;
    this.window = Number(process.env.WINDOW ?? 512);
    this.sentBytes = 0;
    this.updates = 0;
    this.tabs = 0;
    this.pending = [];
    doc.on('update', (update, origin) => {
      if (origin === 'remote') return;
      this.pending.push(update);
    });
  }

  /** A new tab: a fresh client id on a channel of its own. */
  async tab() {
    if (this.ch) {
      await this.flush();
      await this.socket.untilAcked(this.ch);
      this.socket.leave(this.ch);
    }
    const client = freshClient();
    this.doc.clientID = client;
    this.ch = await this.socket.join(this.room, client, 'write');
    this.ch.doc = this.doc;
    this.ch.answerStep1 = true;
    this.ch.onUpdate = (body) => Y.applyUpdate(this.doc, body, 'remote');
    this.tabs += 1;
  }

  async flush() {
    while (this.pending.length) {
      const update = this.pending.shift();
      while (this.ch.sent - this.ch.acked >= this.window) await new Promise((r) => setTimeout(r, 1));
      await this.socket.drain();
      if (this.socket.errors.length) throw new Error(JSON.stringify(this.socket.errors.slice(0, 3)));
      this.socket.update(this.ch, update);
      this.sentBytes += update.length;
      this.updates += 1;
    }
  }

  async finish() {
    await this.flush();
    await this.socket.untilAcked(this.ch);
    const asked = now();
    await this.socket.checkpoint(this.ch);
    return now() - asked;
  }
}

/** Joins `room` as a writer and loads its whole state into a fresh document. */
async function writerFor(room) {
  const socket = new Socket();
  await socket.open();
  const doc = new Y.Doc({ gc: true });
  const writer = new Writer(socket, room, doc);
  await writer.tab();
  const state = await socket.step1(writer.ch);
  Y.applyUpdate(doc, state, 'remote');
  return { socket, doc, writer, startBytes: state.length };
}

async function finishWriting(kind, room, socket, doc, writer, started, extra) {
  const checkpointMs = await writer.finish();
  const stateBytes = Y.encodeStateAsUpdate(doc).length;
  emit('built', {
    kind, room, updates: writer.updates, sentBytes: writer.sentBytes, tabs: writer.tabs,
    stateBytes, ms: now() - started, checkpointMs, errors: socket.errors.slice(0, 5), ...extra,
  });
  await proceed();
  socket.leave(writer.ch);
  await new Promise((r) => setTimeout(r, 300));
  socket.close();
  emit('left');
}

const WORDS = [
  'Light', 'reactions', 'in', 'the', 'thylakoid', 'make', 'ATP', 'and', 'NADPH',
  'Calvin', 'cycle', 'needs', 'carbon', 'fixation', 'enzyme', 'rubisco',
];
let seed = 0x2545f491;
const rand = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0x1_0000_0000;
};
const pick = (list) => list[Math.floor(rand() * list.length)];
const blockId = () => randomBytes(5).toString('hex');

/** Plate nodes a slate-yjs block holds: the element and its leaves. */
function nodesOf(root) {
  let nodes = 0;
  for (const op of root.toDelta()) {
    if (op.insert instanceof Y.XmlText) nodes += 1 + Math.max(1, op.insert.toDelta().length);
  }
  return nodes;
}

async function note(room, paragraphs, nodeCap) {
  const { socket, doc, writer } = await writerFor(room);
  const root = doc.get('content', Y.XmlText);
  let nodes = nodesOf(root);
  const started = now();
  let typed = 0, made = 0;
  for (; made < paragraphs && nodes < nodeCap; made += 1) {
    if (made > 0 && made % 100 === 0) await writer.tab();
    let para;
    doc.transact(() => {
      para = new Y.XmlText();
      root.insertEmbed(root.length, para);
      para.setAttribute('type', 'p');
      para.setAttribute('id', blockId());
    });
    let len = 0, word = 0, leaves = 1;
    while (len < 300) {
      const w = pick(WORDS);
      const start = len;
      for (const c of `${w} `) {
        doc.transact(() => para.insert(len, c));
        len += 1;
        typed += 1;
      }
      word += 1;
      if (word % 10 === 0) {
        doc.transact(() => para.format(start, w.length, { bold: true }));
        leaves += 2;
      }
      if (writer.pending.length >= 256) await writer.flush();
    }
    nodes += 1 + leaves;
    await writer.flush();
    if (made % 50 === 49) emit('progress', { paragraphs: made + 1, nodes, ms: now() - started });
  }
  await finishWriting('note', room, socket, doc, writer, started, { paragraphs: made, nodes, typed });
}

/** An order key after every card's: `b` and two base-62 digits. */
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const orderKey = (n) => `b${DIGITS[Math.floor(n / 62) % 62]}${DIGITS[n % 62]}`;

async function cards(room, count, frontChars, backChars) {
  const { socket, doc, writer } = await writerFor(room);
  const root = doc.getMap('cards');
  const started = now();
  let typed = 0;
  const typeInto = async (text, chars) => {
    let len = 0;
    while (len < chars) {
      for (const c of `${pick(WORDS)} `) {
        if (len >= chars) break;
        doc.transact(() => text.insert(len, c));
        len += 1;
        typed += 1;
      }
      if (writer.pending.length >= 256) await writer.flush();
    }
  };
  for (let n = 0; n < count; n += 1) {
    if (n > 0 && n % 100 === 0) await writer.tab();
    let card;
    doc.transact(() => {
      card = new Y.Map();
      card.set('order', orderKey(n));
      card.set('front', new Y.Text());
      card.set('back', new Y.Text());
      root.set(`card_mm_${blockId()}`, card);
    });
    await typeInto(card.get('front'), frontChars);
    await typeInto(card.get('back'), backChars);
    await writer.flush();
  }
  await finishWriting('cards', room, socket, doc, writer, started, { cards: count, typed });
}

/** The first Y.Text under the document's root maps, depth first. */
function firstText(doc) {
  const walk = (type) => {
    if (type instanceof Y.Text && !(type instanceof Y.XmlText)) return type;
    if (type instanceof Y.Map) {
      for (const value of type.values()) {
        const found = value instanceof Y.AbstractType ? walk(value) : null;
        if (found) return found;
      }
    }
    if (type instanceof Y.Array) {
      for (const value of type.toArray()) {
        const found = value instanceof Y.AbstractType ? walk(value) : null;
        if (found) return found;
      }
    }
    return null;
  };
  for (const [name] of doc.share) {
    const found = walk(doc.getMap(name));
    if (found) return found;
  }
  return null;
}

/** A Plate note's last paragraph (an embedded XmlText of `content`). */
function lastParagraph(doc) {
  if (!doc.share.has('content')) return null;
  const blocks = doc.get('content', Y.XmlText).toDelta().filter((op) => op.insert instanceof Y.XmlText);
  return blocks.at(-1)?.insert ?? null;
}

async function typeText(room, chars) {
  const { socket, doc, writer } = await writerFor(room);
  const text = lastParagraph(doc) ?? firstText(doc);
  if (!text) throw new Error(`${room}: no Y.Text to type into`);
  const started = now();
  let len = text.length;
  for (let i = 0; i < chars; i += 1) {
    doc.transact(() => text.insert(len, i % 6 === 5 ? ' ' : 'x'));
    len += 1;
    if (writer.pending.length >= 256) await writer.flush();
  }
  await finishWriting('type', room, socket, doc, writer, started, { typed: chars });
}

// ------------------------------------------------------------------ boards

/** A stroke's points as the board stores them (strokePoints.ts): a 4-byte
 * header, then x, y as little-endian Float32s, relative to the stroke's box. */
function strokeBytes(points, ox, oy) {
  const bytes = new Uint8Array(4 + points.length * 8);
  bytes[0] = 2;
  const view = new DataView(bytes.buffer);
  points.forEach(([x, y], i) => {
    view.setFloat32(4 + i * 8, x - ox, true);
    view.setFloat32(8 + i * 8, y - oy, true);
  });
  return bytes;
}

/** A fractional index after `n` others, as the board's `index` field. */
const elementIndex = (n) => `a${DIGITS[Math.floor(n / 3844) % 62]}${DIGITS[Math.floor(n / 62) % 62]}${DIGITS[n % 62]}`;

function boxOf(points) {
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return [x, y, Math.max(...xs) - x + 1, Math.max(...ys) - y + 1];
}

async function board(room, strokes, shapesEvery, stateCap) {
  const { socket, doc, writer } = await writerFor(room);
  const blocks = doc.getMap('blocks');
  const surface = [...blocks.values()].find((block) => block.get('sys:flavour') === 'affine:surface');
  const elements = surface.get('prop:elements').get('value');
  const started = now();
  let drawn = 0, shapes = 0, n = elements.size;
  const stateBytes = () => Y.encodeStateAsUpdate(doc).length;
  const strokePause = Number(process.env.STROKE_PAUSE_MS ?? 0);
  for (; drawn < strokes; drawn += 1) {
    if (drawn > 0 && drawn % 1000 === 0) await writer.tab();
    // A stroke of 41 points, x whole and y fractional, as the pen sends them.
    const x0 = Math.floor(rand() * 4000), y0 = rand() * 3000;
    const points = [];
    let x = x0, y = y0;
    for (let i = 0; i < 41; i += 1) {
      points.push([x, y]);
      x += Math.round(rand() * 12 - 4);
      y += rand() * 8 - 3;
    }
    const id = randomBytes(5).toString('hex');
    let element;
    doc.transact(() => {
      element = new Y.Map();
      const first = points.slice(0, 1);
      const box = boxOf(first);
      element.set('type', 'brush');
      element.set('id', id);
      element.set('index', elementIndex(n++));
      element.set('seed', Math.floor(rand() * 2 ** 31));
      element.set('rotate', 0);
      element.set('color', '#1c70a5');
      element.set('lineWidth', 4);
      element.set('xywh', JSON.stringify(box));
      element.set('points', strokeBytes(first, box[0], box[1]));
      elements.set(id, element);
    });
    for (const upto of [21, 41]) {
      const part = points.slice(0, upto);
      const box = boxOf(part);
      doc.transact(() => element.set('points', strokeBytes(part, box[0], box[1])));
      doc.transact(() => element.set('xywh', JSON.stringify(box)));
    }
    if (shapesEvery > 0 && drawn % shapesEvery === shapesEvery - 1) {
      const sid = randomBytes(5).toString('hex');
      doc.transact(() => {
        const shape = new Y.Map();
        shape.set('type', 'shape');
        shape.set('id', sid);
        shape.set('index', elementIndex(n++));
        shape.set('shapeType', 'rect');
        shape.set('xywh', JSON.stringify([x0, y0, 160, 90]));
        shape.set('rotate', 0);
        shape.set('strokeWidth', 4);
        shape.set('strokeColor', '#1c70a5');
        shape.set('fillColor', '#ffffff');
        shape.set('filled', true);
        shape.set('seed', Math.floor(rand() * 2 ** 31));
        const label = new Y.Text();
        shape.set('text', label);
        elements.set(sid, shape);
        label.insert(0, `${pick(WORDS)} ${pick(WORDS)}`);
      });
      shapes += 1;
    }
    await writer.flush();
    // STROKE_PAUSE_MS paces the drawing (a person draws a stroke at a time).
    if (strokePause) await new Promise((r) => setTimeout(r, strokePause));
    // Checked every 50 strokes (about 32 KB) so a board stops below the
    // server's board limit instead of overshooting it.
    if (drawn % 50 === 49) {
      const bytes = stateBytes();
      if (drawn % 250 === 249) emit('progress', { strokes: drawn + 1, shapes, stateBytes: bytes, ms: now() - started });
      if (bytes >= stateCap) {
        drawn += 1;
        break;
      }
    }
  }
  await finishWriting('board', room, socket, doc, writer, started, { strokes: drawn, shapes });
}

// ------------------------------------------------------------------- hold

async function hold(rooms, perRoom, access) {
  const started = now();
  const held = [];
  await Promise.all(
    rooms.flatMap((room) =>
      Array.from({ length: perRoom }, async () => {
        const socket = new Socket();
        await socket.open();
        const ch = await socket.join(room, freshClient(), access);
        const state = await socket.step1(ch);
        held.push({ socket, ch, bytes: state.length, joinMs: ch.joinMs, readyMs: now() - started });
      })
    )
  );
  const bytes = held.map((h) => h.bytes);
  emit('held', {
    rooms: rooms.length, sockets: held.length, access,
    stateBytes: bytes.reduce((a, b) => a + b, 0),
    largest: Math.max(...bytes), readyMs: Math.max(...held.map((h) => h.readyMs)),
    errors: held.flatMap((h) => h.socket.errors).slice(0, 5),
  });
  await proceed();
  for (const h of held) h.socket.leave(h.ch);
  await new Promise((r) => setTimeout(r, 300));
  for (const h of held) h.socket.close();
  emit('left');
}

// ------------------------------------------------------------------- dump

/** A room's whole state (a board's base part arrives as an update before
 * step 2), printed as board JSON for the question picture route. */
async function dump(room) {
  const socket = new Socket();
  await socket.open();
  const ch = await socket.join(room, freshClient(), 'read');
  const doc = new Y.Doc({ gc: true });
  ch.onUpdate = (body) => Y.applyUpdate(doc, body, 'remote');
  Y.applyUpdate(doc, await socket.step1(ch), 'remote');
  await new Promise((r) => setTimeout(r, 1000));
  const state = Y.encodeStateAsUpdate(doc);
  emit('dumped', { stateBytes: state.length, board: docToBoardJson(doc) });
  await proceed();
  socket.leave(ch);
  await new Promise((r) => setTimeout(r, 300));
  socket.close();
  emit('left');
}

// ------------------------------------------------------------------- main

const [mode, ...args] = process.argv.slice(2);
const main = {
  hold: () => hold(args[0].split(','), Number(args[1]), args[2]),
  note: () => note(args[0], Number(args[1]), Number(args[2])),
  cards: () => cards(args[0], Number(args[1]), Number(args[2]), Number(args[3])),
  type: () => typeText(args[0], Number(args[1])),
  board: () => board(args[0], Number(args[1]), Number(args[2]), Number(args[3])),
  dump: () => dump(args[0]),
}[mode];
if (!main) {
  console.error('usage: client.mjs hold|note|cards|type|board|dump ...');
  process.exit(2);
}
main()
  .then(() => process.exit(0))
  .catch((error) => {
    emit('error', { message: String(error?.stack ?? error) });
    process.exit(1);
  });
