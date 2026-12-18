// Generator-local companion. Bundle from the repository with
// pnpm exec esbuild bench/gateway/scripts/peer.mjs --bundle --platform=node --format=esm --outfile=/tmp/peer.bundle.mjs
// Run with COLLAB_ORIGIN set to an origin allowed by the isolated stack, Node 22.19+.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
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

function visit({ url, token, observerToken, document, kind, durationMs, write, seed }, response) {
  const { room, schema } = tokenClaims(token);
  if (room !== `material:${document}:schema:${schema}`) throw new Error('wrong room');
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) throw new Error('duration');
  if (write && kind !== 'note') throw new Error('only notes accept writes');
  const clientId = tokenClientIds(token).clientId;
  if (
    observerToken &&
    (!write ||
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
  if (write) {
    stats.writeAttempts++;
    markers.push(marker);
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
      if (write) stats.completedWrites++;
    }
    response.end(
      JSON.stringify({
        ok: !reason,
        joinMs: main.time,
        edits: sentAt.length,
        acked: marker.acked,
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
    const root = doc.get('content', Y.XmlText);
    const note = new Y.XmlText();
    doc.on('update', (update, source) => {
      if (source !== 'local') return;
      sentAt.push(performance.now());
      main.sync(S.Update, update);
      stats.edits++;
    });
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

    function close() {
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
              ackMs.add(now - sentAt[marker.acked++]);
              stats.acked++;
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
    return res.end(JSON.stringify({ ...stats, joinMs, ackMs, peerMs }));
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
    res
      .writeHead(400)
      .end(JSON.stringify({ ok: false, joinMs: 0, edits: 0, acked: 0, reason: 'invalid-request' }));
  }
}).listen(Number(process.env.PEER_PORT ?? 9191), '127.0.0.1');
