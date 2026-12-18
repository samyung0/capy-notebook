// Generator-local companion. Bundle from the repository with
// pnpm exec esbuild bench/gateway/scripts/peer.mjs --bundle --platform=node --format=esm --outfile=/tmp/peer.bundle.mjs
// Run with COLLAB_ORIGIN set to an origin allowed by the isolated stack, Node 22.19+.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { encodeStrokePoints } from '../../../src/features/blocksuite/strokePoints.ts';
import * as Y from 'yjs';
import {
  decodeFrame,
  HEARTBEAT,
  HEARTBEAT_MS,
  joinPayload,
  message,
  MessageKind as K,
  readClosed,
  Reader,
  readSync,
  readText,
  SyncKind as S,
  syncMessage,
  tokenClaims,
  tokenClientIds,
  Writer,
} from '../../../src/features/collaboration/protocol.ts';

// Each stroke is one native brush record in a single update. As in the
// compacted stroke benchmark, there is no transient cursor or pointer fanout.
const inkVisits = [];
const ink = {
  writeAttempts: 0,
  completedWrites: 0,
  edits: 0,
  acked: 0,
  ackMs: histogram(),
};
const strokeCount = 6;

function elements(doc) {
  const surface = [...doc.getMap('blocks').values()].find(
    (block) => block.get('sys:flavour') === 'affine:surface',
  );
  return surface.get('prop:elements').get('value');
}

function wave(i) {
  return encodeStrokePoints(
    Array.from({ length: 41 }, (_, j) => [2 + 2 * j, 12 + 10 * Math.sin(i + j / 4)]),
  );
}

function draw(doc, ids) {
  const records = elements(doc);
  const id = randomBytes(8).toString('hex');
  const n = records.size;
  const stroke = new Y.Map(
    Object.entries({
      type: 'brush',
      id,
      index: 'a' + n.toString(36).padStart(4, '0') + 'V',
      color: '#1c70a5',
      lineWidth: 4,
      rotate: 0,
      seed: n,
      xywh: JSON.stringify([(n % 10) * 88, Math.floor(n / 10) * 28, 84, 24]),
      points: wave(ids.length),
    }),
  );
  ids.push(id);
  doc.transact(() => records.set(id, stroke), 'local');
}

// node peer.bundle.mjs verify-ink <step>.ink < canvases.jsonl
// One JSON row per canvas with document id and its ordered Yjs updates in
// hex, starting with the stored base. Unrelated canvases can be omitted.
function verifyInk(path) {
  const visits = JSON.parse(readFileSync(path, 'utf8'));
  const pending = new Map();
  for (const { document, ids, acked } of visits) {
    if (acked !== strokeCount || ids.length !== acked) throw new Error('incomplete visit');
    if (!pending.has(document)) pending.set(document, []);
    pending.get(document).push(ids);
  }
  let saved = 0;
  const seen = new Set();
  for (const line of readFileSync(0, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const { document, updates } = JSON.parse(line);
    if (!pending.has(document)) continue;
    const doc = new Y.Doc();
    for (const update of updates) Y.applyUpdate(doc, Buffer.from(update, 'hex'));
    const records = elements(doc);
    for (const ids of pending.get(document)) {
      for (const [i, id] of ids.entries()) {
        const record = records.get(id);
        if (
          seen.has(id) ||
          record?.get('type') !== 'brush' ||
          record.get('id') !== id ||
          !Buffer.from(wave(i)).equals(record.get('points'))
        )
          throw new Error('brush mismatch: ' + id);
        seen.add(id);
        saved++;
      }
    }
    pending.delete(document);
    doc.destroy();
  }
  if (pending.size || !saved) throw new Error('missing saved ink');
  console.log(JSON.stringify({ visits: visits.length, saved }));
}
if (process.argv[2] === 'verify-ink') {
  verifyInk(process.argv[3]);
  process.exit(0);
}

const origin = process.env.COLLAB_ORIGIN;
if (!origin) throw new Error('COLLAB_ORIGIN required');
const continuous = process.env.MIXED_TYPING === 'continuous';
const channel = 1;
const markers = [];
const stats = {
  continuous,
  active: 0,
  joins: 0,
  edits: 0,
  acked: 0,
  errors: 0,
  completed: 0,
  writeAttempts: 0,
  completedWrites: 0,
  observerAttempts: 0,
  observed: 0,
  errorsByReason: Object.create(null),
  joinedByKind: Object.create(null),
};

// Millisecond buckets. Polling /stats has bounded cost even on long runs.
function histogram() {
  const bins = [];
  let count = 0,
    max = 0;
  function add(ms) {
    const bin = Math.round(ms);
    max = Math.max(max, bin);
    bins[bin] = (bins[bin] ?? 0) + 1;
    count++;
  }
  function percentile(p) {
    let left = Math.ceil(count * p);
    for (let i = 0; i <= max; i++) {
      left -= bins[i] ?? 0;
      if (left <= 0) return i;
    }
    return max;
  }
  return {
    add,
    toJSON: () => ({
      count,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max,
    }),
  };
}
const joinMs = histogram(),
  ackMs = histogram(),
  peerMs = histogram();

function fail(reason) {
  stats.errors++;
  stats.errorsByReason[reason] = (stats.errorsByReason[reason] ?? 0) + 1;
}

// Count primary classroom peers at initial sync. Exclude observer sockets,
// which use the same account as their writer.
const audience = new Map();
function joinClassroom(document, kind, actor) {
  let room = audience.get(document);
  if (!room) {
    room = { kind, people: new Set(), active: 0, peak: 0, overlaps: 0 };
    audience.set(document, room);
  }
  room.people.add(actor);
  if (room.active > 0) room.overlaps++;
  room.peak = Math.max(room.peak, ++room.active);
  return () => {
    room.active--;
  };
}
function classroomStats() {
  if (!audience.size) return undefined;
  const byKind = Object.create(null);
  for (const { kind, people, peak, overlaps } of audience.values()) {
    const counts = (byKind[kind] ??= {
      rooms: 0,
      sharedRooms: 0,
      peakTogether: 0,
      overlappingJoins: 0,
      distinctPeople: 0,
    });
    counts.rooms++;
    if (peak > 1) counts.sharedRooms++;
    counts.peakTogether = Math.max(counts.peakTogether, peak);
    counts.overlappingJoins += overlaps;
    counts.distinctPeople += people.size;
  }
  return byKind;
}

function visit(
  { url, token, observerToken, document, kind, durationMs, write, seed, actor, images, imageBytes },
  response,
) {
  const { room, schema } = tokenClaims(token);
  if (room !== `material:${document}:schema:${schema}`) throw new Error('wrong room');
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) throw new Error('duration');
  const picture =
    write &&
    kind === 'canvas' &&
    Array.isArray(images) &&
    images.length === 8 &&
    images.every((id) => typeof id === 'string' && id) &&
    Number.isSafeInteger(imageBytes);
  const drawing = !picture && write && kind === 'canvas' && process.env.MIXED_INK === '1';
  if (write && kind !== 'note' && !drawing && !picture) throw new Error('unsupported write');
  const counters = drawing ? ink : stats;
  const clientId = tokenClientIds(token).clientId;
  if (
    observerToken &&
    (!write ||
      drawing ||
      tokenClaims(observerToken).room !== room ||
      tokenClientIds(observerToken).clientId === clientId)
  )
    throw new Error('observer token');

  const sentAt = [];
  const marker = { document, seed, acked: 0 };
  const prefix = `[load-${seed}]`;
  const block = randomBytes(5).toString('hex');
  let held = false,
    done = false,
    observed = 0;
  let typing, paragraph;
  const main = connect(token, false);
  const observer = observerToken ? connect(observerToken, true) : null;
  const peers = observer ? [main, observer] : [main];
  if (observer) stats.observerAttempts++;
  if (write && !picture) {
    counters.writeAttempts++;
    if (drawing) {
      marker.ids = [];
      inkVisits.push(marker);
    } else markers.push(marker);
  }
  let deadline = setTimeout(() => finish('join-timeout'), 15000);
  response.on('close', () => finish('cancelled'));

  function finish(reason = '') {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    clearInterval(typing);
    for (const peer of peers) peer.close();
    if (reason) fail(reason);
    else {
      stats.completed++;
      if (write && !picture) counters.completedWrites++;
    }
    response.end(
      JSON.stringify({
        ok: !reason,
        joinMs: main.time,
        edits: sentAt.length,
        acked: marker.acked,
        ids: marker.ids,
        observed,
        reason,
      }),
    );
  }

  function missing() {
    if (main.acks !== sentAt.length + 1 || (observer && !observer.acks)) return 'ack-timeout';
    if (observer && observed < sentAt.length) return 'peer-timeout';
    return '';
  }

  function checkDone() {
    if (held && !missing()) finish();
  }

  function ready() {
    if (!peers.every((peer) => peer.synced)) return;
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      held = true;
      clearInterval(typing);
      deadline = setTimeout(() => finish(missing()), 5000);
      checkDone();
    }, durationMs);
    if (!write) return;
    const { doc } = main;
    doc.on('update', (update, source) => {
      if (source !== 'local') return;
      sentAt.push(performance.now());
      main.sync(S.Update, update);
      counters.edits++;
    });
    if (picture) {
      const blocks = doc.getMap('blocks');
      const surface = [...blocks.values()].find((b) => b.get('sys:flavour') === 'affine:surface');
      const children = surface?.get('sys:children');
      if (!(children instanceof Y.Array)) return finish('no-surface');
      doc.transact(() => {
        images.forEach((image, i) => {
          const id = randomBytes(8).toString('hex');
          const block = new Y.Map(
            Object.entries({
              'prop:height': 200,
              'prop:index': 'a' + i,
              'prop:rotate': 0,
              'prop:size': imageBytes,
              'prop:sourceId': image,
              'prop:width': 320,
              'prop:xywh': JSON.stringify([340 * (i % 4), 240 + 220 * Math.floor(i / 4), 320, 200]),
              'sys:children': new Y.Array(),
              'sys:flavour': 'affine:image',
              'sys:id': id,
              'sys:version': 1,
            }),
          );
          blocks.set(id, block);
          children.push([id]);
        });
      }, 'local');
      return;
    }
    if (drawing) {
      draw(doc, marker.ids);
      typing = setInterval(() => {
        draw(doc, marker.ids);
        if (marker.ids.length >= strokeCount) clearInterval(typing);
      }, 200);
      return;
    }
    const root = doc.get('content', Y.XmlText);
    const note = new Y.XmlText();
    doc.transact(() => {
      root.insertEmbed(root.length, note);
      note.setAttribute('type', 'p');
      note.setAttribute('id', block);
      note.insert(0, prefix);
    }, 'local');
    // One short burst per writer, or sustained typing for the write-heavy step.
    typing = setInterval(() => {
      doc.transact(() => note.insert(note.length, '.'), 'local');
      if (!continuous && sentAt.length >= 6) clearInterval(typing);
    }, 200);
  }

  // Count text actually visible on the second peer, even if broadcasts coalesce.
  function see(doc) {
    if (observed >= sentAt.length) return;
    paragraph ??= doc
      .get('content', Y.XmlText)
      .toDelta()
      .find(
        (op) => op.insert instanceof Y.XmlText && op.insert.getAttribute('id') === block,
      )?.insert;
    const text = paragraph?.toString();
    if (!text?.startsWith(prefix)) return;
    const now = performance.now();
    while (observed < sentAt.length && text.length >= prefix.length + observed) {
      peerMs.add(now - sentAt[observed++]);
      stats.observed++;
    }
    checkDone();
  }

  function connect(ticket, watching) {
    const doc = new Y.Doc();
    doc.clientID = tokenClientIds(ticket).clientId;
    const started = performance.now();
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    ws.binaryType = 'arraybuffer';
    stats.active++;
    const send = (type, data) => ws.send(message(channel, type, data));
    const sync = (type, body) => send(K.Sync, syncMessage(type, body));
    const peer = { doc, sync, close, acks: 0, time: 0, synced: false };
    let joined = false,
      answered = false,
      heartbeat;

    let leaveClassroom;
    function close() {
      leaveClassroom?.();
      stats.active--;
      clearInterval(heartbeat);
      if (joined && ws.readyState === WebSocket.OPEN) {
        const unsent = !watching && marker.acked < sentAt.length;
        send(
          K.Leave,
          new Writer()
            .byte(unsent ? 1 : 0)
            .varUint(doc.clientID)
            .done(),
        );
      }
      ws.close();
      doc.destroy();
    }

    function onSync(payload) {
      const { kind: step, body } = readSync(payload);
      if (step === S.Step1) {
        if (answered) return finish('resync-requested');
        answered = true;
        sync(S.Step2, Y.encodeStateAsUpdate(doc, body));
        return;
      }
      Y.applyUpdate(doc, body);
      if (watching) see(doc);
      if (step !== S.Step2 || peer.synced) return;
      if (!joined || !answered) return finish('unexpected-sync');
      peer.synced = true;
      if (actor && !watching) leaveClassroom = joinClassroom(document, kind, actor);
      peer.time = Math.round(performance.now() - started);
      joinMs.add(peer.time);
      stats.joins++;
      stats.joinedByKind[kind] = (stats.joinedByKind[kind] ?? 0) + 1;
      ready();
    }

    ws.onopen = () => {
      send(K.Join, joinPayload(room, ticket, doc.clientID, 0, randomBytes(16)));
      sync(S.Step1, Y.encodeStateVector(doc));
      heartbeat = setInterval(() => ws.send(HEARTBEAT), HEARTBEAT_MS);
    };
    ws.onerror = () => finish('socket-error');
    ws.onclose = (event) => finish('socket-close-' + event.code);
    ws.onmessage = ({ data }) => {
      if (typeof data === 'string' || done) return;
      try {
        for (const frame of decodeFrame(new Uint8Array(data))) {
          if (done || frame.channel !== channel) continue;
          const { kind: type, payload } = frame;
          if (type === K.Refused) return finish(readText(payload));
          if (type === K.Closed) {
            const close = readClosed(payload);
            return finish(close.reason || 'closed-' + close.code);
          }
          if (type === K.TokenRequest) return finish('token-refresh');
          if (type === K.Joined) {
            joined = true;
            if (!watching && write && !payload[0]) return finish('read-only');
          }
          if (type === K.Sync) onSync(payload);
          if (type === K.Ack) {
            // The first ACK covers the peer's Step2. It never counts as an edit.
            peer.acks += new Reader(payload).varUint();
            if (peer.acks > (watching ? 1 : sentAt.length + 1)) return finish('unexpected-ack');
            const now = performance.now();
            while (marker.acked < peer.acks - 1) {
              (drawing ? ink.ackMs : ackMs).add(now - sentAt[marker.acked++]);
              counters.acked++;
            }
            checkDone();
          }
        }
      } catch {
        finish('protocol-error');
      }
    };
    return peer;
  }
}

createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'GET' && req.url === '/stats')
    return res.end(
      JSON.stringify({
        ...stats,
        joinMs,
        ackMs,
        peerMs,
        ink,
        classrooms: classroomStats(),
      }),
    );
  if (req.method === 'GET' && req.url === '/ink') return res.end(JSON.stringify(inkVisits));
  if (req.method === 'GET' && req.url === '/markers') return res.end(JSON.stringify(markers));
  if (req.method !== 'POST' || req.url !== '/visit') {
    res.writeHead(404).end();
    return;
  }
  try {
    let text = '';
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 16384) throw new Error('request too large');
    }
    visit(JSON.parse(text), res);
  } catch {
    fail('invalid-request');
    res.writeHead(400).end(
      JSON.stringify({
        ok: false,
        joinMs: 0,
        edits: 0,
        acked: 0,
        reason: 'invalid-request',
      }),
    );
  }
}).listen(Number(process.env.PEER_PORT ?? 9191), '127.0.0.1');
