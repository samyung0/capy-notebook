/* biome-ignore-all lint/suspicious/noMisplacedAssertion: Shared assertion helpers execute inside the UAT tests. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, type Locator, type Page } from '@playwright/test';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { showPanelView } from '../../helpers/panelView';
import { m } from '../../i18n';
import { verify } from './evidence';
import type { Actor, UatRun } from './runtime';

export const fact = 'Wetland plants absorb carbon and protect the shoreline.';
export function object(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
export function string(value: unknown): string {
  assert.equal(typeof value, 'string');
  return value as string;
}
export const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

export async function api(
  actor: Actor,
  path: string,
  method = 'GET',
  body?: unknown,
  status = 200
) {
  const response = await actor.request(path, method, body);
  assert.equal(
    response.status,
    status,
    `${method} ${path}: ${JSON.stringify(response.body)}`
  );
  return response.body;
}

export async function workspace(run: UatRun, label: string) {
  const result = object(
    await api(
      run.owner,
      '/api/workspaces',
      'POST',
      {
        name: `UAT ${label} ${randomUUID().slice(0, 8)}`,
      },
      201
    )
  );
  const id = string(result.id);
  await run.record('workspace', id, { ownerId: run.owner.id });
  const rows = await run.query('SELECT user_id FROM workspaces WHERE id=%s', [
    id,
  ]);
  assert.equal(rows[0]?.user_id, run.owner.id);
  return id;
}

/** `inviter` owns the workspace: the run's owner unless another actor's. */
export async function invite(
  run: UatRun,
  workspaceId: string,
  actor: Actor,
  role: 'editor' | 'viewer',
  inviter = run.owner
) {
  await api(
    inviter,
    `/api/workspaces/${workspaceId}/invites`,
    'POST',
    { identifier: actor.id, role },
    202
  );
  const rows = await run.poll(
    'workspace invitation',
    () =>
      run.query(
        'SELECT id FROM workspace_invites WHERE workspace_id=%s AND invited_user_id=%s',
        [workspaceId, actor.id]
      ),
    (rows) => rows.length === 1
  );
  const id = string(rows[0].id);
  await run.record('invitation', id, { actorId: actor.id, workspaceId });
  await api(actor, `/api/workspace-invites/${id}/accept`, 'POST');
  const members = await run.query(
    'SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
    [workspaceId, actor.id]
  );
  assert.equal(members[0]?.role, role);
}

/** A committed file from the named set under `e2e/fixtures/files/`. */
export async function fixture(
  name: string,
  marker: string,
  set: 'basic' | 'make-quiz' | 'rich-content' | 'toc' = 'basic'
) {
  const bytes = await readFile(
    new URL(`../../fixtures/files/${set}/${name}`, import.meta.url)
  );
  if (/\.(docx|xlsx|pptx)$/.test(name)) {
    const parts = unzipSync(bytes);
    let replacements = 0;
    for (const [key, value] of Object.entries(parts)) {
      if (!key.endsWith('.xml')) continue;
      const xml = strFromU8(value);
      if (!xml.includes('UAT_RUN_MARKER')) continue;
      parts[key] = Buffer.from(xml.replaceAll('UAT_RUN_MARKER', marker));
      replacements++;
    }
    assert(replacements > 0, `${name} has no run marker`);
    return Buffer.from(zipSync(parts));
  }
  // PDF uses identical valid committed bytes. Its journey proves ingestion or
  // reuse, not a fresh parse. Text inputs change a real source fact each run.
  return name.endsWith('.pdf')
    ? bytes
    : Buffer.from(bytes.toString().replaceAll('UAT_RUN_MARKER', marker));
}

/**
 * A US Letter PDF made per run, so no donor, parse cache or page-read cache
 * stands in for its processing. Each page is Helvetica lines (a text layer;
 * none at all for `[]`) or a full-page JPEG with no text layer, as a scan is.
 */
export function pdf(
  pages: (string[] | { jpeg: Buffer; width: number; height: number })[]
) {
  const bodies: Buffer[] = [];
  const add = (body: string | Buffer) =>
    bodies.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
  const stream = (dict: string, data: Buffer) =>
    Buffer.concat([
      Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream', 'latin1'),
    ]);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // the page tree, written once its kids are known
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids: number[] = [];
  for (const page of pages) {
    let resources: string;
    let content: string;
    if (Array.isArray(page)) {
      resources = '/Font << /F1 3 0 R >>';
      const lines = page.map(
        (line) => `(${line.replace(/[\\()]/g, '\\$&')}) Tj T*`
      );
      content = `BT /F1 11 Tf 16 TL 72 720 Td ${lines.join(' ')} ET`;
    } else {
      const image = add(
        stream(
          `/Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`,
          page.jpeg
        )
      );
      resources = `/XObject << /Im1 ${image} 0 R >>`;
      content = 'q 612 0 0 792 0 0 cm /Im1 Do Q';
    }
    const contents = add(stream('', Buffer.from(content, 'latin1')));
    kids.push(
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents ${contents} 0 R >>`
      )
    );
  }
  bodies[1] = Buffer.from(
    `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(' ')}] /Count ${kids.length} >>`,
    'latin1'
  );
  const out = [Buffer.from('%PDF-1.4\n', 'latin1')];
  let offset = out[0].length;
  const offsets = bodies.map((body, i) => {
    const object = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
      body,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    out.push(object);
    offset += object.length;
    return offset - object.length;
  });
  const xref = offsets
    .map((at) => `${String(at).padStart(10, '0')} 00000 n \n`)
    .join('');
  out.push(
    Buffer.from(
      `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`,
      'latin1'
    )
  );
  return Buffer.concat(out);
}

/** The bytes the gateway stored for a file: an Office upload's after the
 * browser compressed its pictures. */
export async function storedBytes(run: UatRun, fileId: string) {
  const stored = await run.blob(string((await fileRow(run, fileId)).blob_path));
  return Buffer.from(stored.bodyBase64, 'base64');
}

export async function fileRow(run: UatRun, fileId: string) {
  const rows = await run.query(
    `SELECT id,workspace_id,user_id,name,kind,status,indexed,index_limit,parse_mode,
    blob_path,source_sha256,size_bytes,revision,trashed_at,trash_episode_id FROM files WHERE id=%s`,
    [fileId]
  );
  assert.equal(rows.length, 1, `missing file ${fileId}`);
  return rows[0];
}

/** Opens the file, in `mode` when given (the URL's mode wins over the one the browser remembers). */
// A page's last console errors, the runtime frame's included, kept for the
// evidence a readiness timeout attaches.
const consoleErrors = new WeakMap<Page, string[]>();
function watchConsole(page: Page) {
  if (consoleErrors.has(page)) return;
  const errors: string[] = [];
  consoleErrors.set(page, errors);
  const keep = (text: string) => {
    errors.push(text.slice(0, 500));
    if (errors.length > 30) errors.shift();
  };
  page.on('console', (message) => {
    if (message.type() === 'error') keep(message.text());
  });
  page.on('pageerror', (error) => keep(`pageerror: ${error.message}`));
}

/**
 * Waits for an editor to be ready; on failure attaches what the page showed
 * (save and source status, alerts, the runtime frame's text, console errors)
 * so the gate's evidence tells a failed open from a session that never synced.
 */
export async function whenReady(
  run: UatRun,
  actor: Actor,
  name: string,
  wait: () => Promise<unknown>
) {
  try {
    await wait();
  } catch (error) {
    const { page } = actor;
    const texts = (locator: Locator) =>
      locator
        .allInnerTexts()
        .then((all) => all.map((text) => text.slice(0, 300)))
        .catch(() => []);
    await run.attach(`${name}-not-ready`, {
      alerts: await texts(page.getByRole('alert')),
      consoleErrors: consoleErrors.get(page) ?? [],
      runtimeFrame: (
        await page
          .frameLocator('iframe[src*="office-runtime"]')
          .locator('body')
          .innerText({ timeout: 2000 })
          .catch(() => '')
      ).slice(0, 1000),
      saveState: await page
        .getByTestId('editor-save-state')
        .evaluateAll((elements) =>
          elements.map((element) => ({
            label: element.getAttribute('aria-label'),
            text: element.textContent,
          }))
        )
        .catch(() => []),
      sourceStatus: await page
        .locator('[data-source-status]')
        .evaluateAll((elements) =>
          elements.map((element) => element.getAttribute('data-source-status'))
        )
        .catch(() => []),
      statuses: await texts(page.getByRole('status')),
      url: page.url(),
    });
    throw error;
  }
}

export async function openFile(
  run: UatRun,
  actor: Actor,
  workspaceId: string,
  fileId: string,
  mode?: 'view' | 'edit'
) {
  watchConsole(actor.page);
  await actor.page.goto(
    `${run.env.appUrl}/workspaces/${workspaceId}?file=${encodeURIComponent(fileId)}${mode ? `&mode=${mode}` : ''}`
  );
}

const MEDIA = /^(word|ppt|xl)\/media\//;
const sameBytes = (a?: Uint8Array, b?: Uint8Array) =>
  a !== undefined && b !== undefined && Buffer.from(a).equals(Buffer.from(b));

/** The targets of a relationships part's entries, by id. */
function relationshipTargets(xml: Uint8Array | undefined) {
  const out = new Map<string, string>();
  for (const [element] of strFromU8(xml ?? new Uint8Array()).matchAll(
    /<Relationship[\s/][^>]*>/g
  ))
    out.set(
      /\sId="([^"]*)"/.exec(element)?.[1] ?? '',
      /\sTarget="([^"]*)"/.exec(element)?.[1] ?? ''
    );
  return out;
}

/** Asserts a stored Office upload is the picked file with only its pictures
 * changed (src/lib/officeImages.ts): a non-empty ZIP holding every part
 * outside word/, ppt/ and xl/media byte-identical, except relationships,
 * content types, and, where a relationship went, the part it belonged to
 * (which showed a removed picture) and the part it targeted (a removed
 * picture's OLE object or thumbnail). */
export function picturesOnlyChanged(picked: Buffer, stored: Buffer) {
  assert(stored.length > 0);
  assert(stored.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4])));
  const before = unzipSync(picked);
  const after = unzipSync(stored);
  const edited = new Set<string>();
  for (const [rels, xml] of Object.entries(before)) {
    if (!rels.endsWith('.rels')) continue;
    const kept = relationshipTargets(after[rels]);
    const source = rels.replace(/_rels\/([^/]*)\.rels$/, '$1');
    const folder = source.slice(0, source.lastIndexOf('/') + 1);
    for (const [id, target] of relationshipTargets(xml)) {
      if (kept.has(id)) continue;
      edited.add(source);
      const parts: string[] = [];
      for (const segment of (target.startsWith('/')
        ? target
        : folder + target
      ).split('/'))
        if (segment === '..') parts.pop();
        else if (segment && segment !== '.') parts.push(segment);
      edited.add(parts.join('/'));
    }
  }
  for (const [part, bytes] of Object.entries(before)) {
    if (
      MEDIA.test(part) ||
      part.endsWith('.rels') ||
      part === '[Content_Types].xml' ||
      edited.has(part)
    )
      continue;
    assert(sameBytes(bytes, after[part]), `${part} changed in the stored file`);
  }
}

/** `uploader` uploads from its browser and pays for the file (uploader pays,
 * Sam 2026-10-18): the run's owner unless another editor of the workspace. */
export async function upload(
  run: UatRun,
  workspaceId: string,
  name: string,
  bytes: Buffer,
  storeOnly = false,
  uploader: Actor = run.owner
) {
  const page = uploader.page;
  if (storeOnly) {
    // Upload has no parse-mode choice since Epo's 2026-11-03 board T4; an
    // uploader out of AI credits uploads unprocessed, so the page is shown
    // spent credits and the file stays store-only.
    await page.route('**/api/billing', async (route) => {
      const response = await route.fetch();
      const billing = await response.json();
      await route.fulfill({
        json: {
          ...billing,
          creditSettings: { ...billing.creditSettings, autoReload: false },
          creditsPurchasedMicros: 0,
          creditsReservedMicros: 0,
          creditsUsedMicros: billing.creditsLimitMicros,
        },
        response,
      });
    });
  }
  await page.goto(`${run.env.appUrl}/workspaces/${workspaceId}`);
  await showPanelView(page, m.workspace_tab_files());
  await page
    .locator('[data-workspace-add-menu]')
    .getByRole('button', { exact: true, name: m.action_new_file_or_topic() })
    .click();
  await page
    .getByRole('menuitem', { name: m.action_upload_or_import() })
    .click();
  // The picker stays disabled until the workspace upload policy is ready.
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: m.source_upload_computer() }).click(),
  ]);
  await chooser.setFiles({
    buffer: bytes,
    mimeType: 'application/octet-stream',
    name,
  });
  if (storeOnly) {
    await expect(page.getByText(m.source_upload_no_credits())).toBeVisible();
  }
  const path = `/api/workspaces/${workspaceId}/sources/uploads`;
  // The create answers a link the bytes go to straight in the bucket, and the
  // complete creates the file (Epo 2026-12-02); its answer, or a refused
  // create's, settles the upload. From a GitHub runner a 26 MB ballast took
  // 5 s on good runs and over 30 s on others (2026-10-17/18).
  const upload = page.waitForResponse(
    (response) => {
      const { pathname } = new URL(response.url());
      return (
        response.request().method() === 'POST' &&
        ((pathname === path && response.status() !== 201) ||
          (pathname.startsWith(`${path}/`) && pathname.endsWith('/complete')))
      );
    },
    { timeout: 30_000 + Math.ceil(bytes.length / 2 ** 20) * 4000 }
  );
  // Consume the response promise even when submission fails.
  const clicked = page
    .getByRole('button', { exact: true, name: m.action_upload() })
    .click();
  const [uploaded] = await Promise.all([upload, clicked]);
  if (storeOnly) await page.unroute('**/api/billing');
  // The body is read only on a failure; the file comes from its upload
  // session. A failure's body can be gone too (the page
  // navigated away first: "Protocol error (Network.getResponseBody)"), and
  // then the status stands alone.
  if (uploaded.status() !== 201) {
    const body = await uploaded.text().catch(() => '');
    assert.fail(`upload answered ${uploaded.status()}${body && `: ${body}`}`);
  }
  const uploadRows = await run.query(
    'SELECT id,file_id FROM upload_sessions WHERE workspace_id=%s AND name=%s AND file_id IS NOT NULL ORDER BY created_at DESC LIMIT 1',
    [workspaceId, name]
  );
  const id = string(uploadRows[0]?.file_id);
  await run.record('file', id, { workspaceId });
  const uploadId = string(uploadRows[0]?.id);
  await run.record('upload', uploadId, { workspaceId });
  const row = await fileRow(run, id);
  const key = string(row.blob_path);
  // In the manifest before it is read, so a failed read cannot leave it out.
  await run.record('blob', key, { fileId: id });
  const stored = await run.blob(key);
  // The browser compresses an Office file's pictures and removes the ones
  // nothing can show before sending (Epo 2026-10-24): the stored object is
  // the reference. Other files arrive as picked.
  const office = /\.(docx|pptx|xlsx)$/i.test(name);
  await run.record('blob', key, {
    sourceSha256: office ? stored.sha256 : sha256(bytes),
  });
  if (office)
    picturesOnlyChanged(bytes, Buffer.from(stored.bodyBase64, 'base64'));
  else {
    assert.equal(stored.sha256, sha256(bytes));
    assert.equal(stored.size, bytes.length);
  }
  assert.equal(row.user_id, uploader.id);
  if (storeOnly) {
    assert.equal(row.parse_mode, 'none');
    assert.equal(row.status, 'ready');
  }
  const sessions = await run.query(
    'SELECT status,declared_size,file_id FROM upload_sessions WHERE id=%s',
    [uploadId]
  );
  assert.equal(sessions[0]?.status, 'completed');
  assert.equal(sessions[0]?.file_id, id);
  const reservedRows = await run.query(
    "SELECT count(*)::int AS pending FROM upload_sessions WHERE workspace_id=%s AND status='pending'",
    [workspaceId]
  );
  assert.equal(reservedRows[0]?.pending, 0);
  const storage = await run.query(
    'SELECT reserved_bytes,used_bytes FROM user_storage WHERE user_id=%s',
    [uploader.id]
  );
  assert.equal(Number(storage[0]?.reserved_bytes), 0);
  assert(Number(storage[0]?.used_bytes) >= stored.size);
  return id;
}

export async function indexText(run: UatRun, fileId: string) {
  const rows = await run.query(
    `SELECT c.indexed_text AS text FROM rag_chunks c JOIN rag_file_contents f ON f.content_id=c.content_id
    WHERE f.file_id=%s ORDER BY c.chunk_idx`,
    [fileId]
  );
  return rows.map((row) => string(row.text)).join('\n');
}

export async function processed(
  run: UatRun,
  fileId: string,
  expected: string[]
) {
  const row = await run.poll(
    `ingest ${fileId}`,
    () => fileRow(run, fileId),
    (row) => {
      assert.notEqual(row.status, 'failed', `file ${fileId} failed processing`);
      return row.indexed === true && row.status === 'ready';
    },
    900_000
  );
  const text = await run.poll(
    'indexed fixture facts',
    () => indexText(run, fileId),
    (text) => expected.every((item) => text.includes(item)),
    900_000
  );
  const jobs = await run.query(
    "SELECT id,status,type FROM jobs WHERE payload->>'fileId'=%s",
    [fileId]
  );
  for (const job of jobs) await run.record('job', string(job.id), { fileId });
  assert(jobs.length > 0);
  await run.poll(
    'completed file jobs',
    () =>
      run.query("SELECT status FROM jobs WHERE payload->>'fileId'=%s", [
        fileId,
      ]),
    (rows) => rows.every((row) => row.status === 'done'),
    900_000
  );
  const attempts = await run.query(
    `SELECT a.status,a.release_sha,a.environment,a.source_format,a.trace_id,a.job_id FROM ingest_job_attempts a JOIN jobs j ON j.id=a.job_id
    WHERE j.payload->>'fileId'=%s`,
    [fileId]
  );
  assert(attempts.some((attempt) => attempt.status === 'succeeded'));
  for (const attempt of attempts) {
    await run.record('trace', string(attempt.trace_id), {
      fileId,
      jobId: attempt.job_id,
    });
    assert.equal(attempt.release_sha, run.env.expectedRevision);
    assert.equal(attempt.environment, 'uat');
  }
  const contents = await run.query(
    `SELECT r.status, (SELECT count(*)::int FROM rag_chunk_vectors_2560 v JOIN rag_chunks c ON c.id=v.chunk_id WHERE c.content_id=r.id) AS vectors,
    (SELECT count(*)::int FROM rag_content_summaries s WHERE s.content_id=r.id) AS summaries
    FROM rag_contents r JOIN rag_file_contents f ON f.content_id=r.id AND f.workspace_id=r.workspace_id WHERE f.file_id=%s`,
    [fileId]
  );
  assert.equal(contents[0]?.status, 'ready');
  assert(Number(contents[0]?.vectors) > 0);
  assert(Number(contents[0]?.summaries) > 0);
  await settledSpend(run, fileId);
  await run.attach(`${fileId}-index`, { attempts, text });
  return row;
}

/** The provider sessions of one file's ingest jobs, settled. */
export function settledSpend(run: UatRun, fileId: string, noCalls = false) {
  return settledSessions(
    run,
    fileId,
    `provider_sessions p JOIN jobs j ON j.payload->>'reservationId'=p.id
    WHERE j.payload->>'fileId'=%s`,
    [fileId],
    noCalls
  );
}

/**
 * Waits until every provider session `from` selects (aliased `p`) is closed
 * with no open call; returns them oldest first. With `noCalls` each was
 * released without a provider call or receipt.
 */
export async function settledSessions(
  run: UatRun,
  label: string,
  from: string,
  params: unknown[],
  noCalls = false,
  // Chat: a timed-out rerank stays open until its receipt deadline; the
  // caller checks it with `rerankOnRow` instead of waiting.
  openRerank = false
) {
  // A timed-out provider attempt can outlive its settled parent session.
  // Ingest allows 120 s plus 5 min for its receipt, then a minutely sweep.
  const sessions = await run.poll(
    `settled provider calls ${label}`,
    () =>
      run.query(
        `SELECT DISTINCT p.id,p.status,p.settled_at,p.created_at,
    (SELECT count(*)::int FROM provider_calls c WHERE c.reservation_id=p.id AND c.status='open'${openRerank ? " AND c.kind<>'rerank'" : ''}) AS open_calls,
    (SELECT count(*)::int FROM provider_calls c WHERE c.reservation_id=p.id) AS calls,
    (SELECT count(*)::int FROM usage_events u WHERE u.reservation_id=p.id) AS receipts
    FROM ${from} ORDER BY p.created_at`,
        params
      ),
    (rows) =>
      rows.length > 0 &&
      rows.every(
        (row) =>
          (row.status === 'settled' || row.status === 'released') &&
          row.settled_at &&
          row.open_calls === 0
      ),
    8 * 60_000
  );
  assert(sessions.length > 0, `${label} must have a recorded provider session`);
  for (const session of sessions) {
    await run.record('provider-session', string(session.id), { label });
    assert(session.status === 'settled' || session.status === 'released');
    assert(session.settled_at);
    assert.equal(session.open_calls, 0);
    if (noCalls) {
      assert.equal(session.status, 'released');
      assert.equal(session.calls, 0);
      assert.equal(session.receipts, 0);
    }
  }
  await run.attach(`${label}-spend`, sessions);
  return sessions;
}

/** The credit rate a provider session's jobs pinned at enqueue
 * (`resourceRates`): UAT's rates are set by hand, so never a constant. */
export async function pinnedRate(
  run: UatRun,
  reservationId: string,
  key: 'digital_parse_page' | 'vlm_ingest_page'
) {
  const rows = await run.query(
    `SELECT DISTINCT payload->'resourceRates'->%s->>'creditMicrosPerUnit' AS micros
    FROM jobs WHERE payload->>'reservationId'=%s`,
    [key, reservationId]
  );
  assert.equal(rows.length, 1, `${key}: one pinned rate`);
  const micros = Number(rows[0].micros);
  assert(micros > 0, `${key} is free`);
  return micros;
}

/** The session's one VLM page read, scripted (UAT's INGEST_UAT_SCRIPTED_VLM):
 * applied with no provider usage, charged to the owner at the pinned rate. */
export async function scriptedPageRead(run: UatRun, reservationId: string) {
  const reads = await run.query(
    `SELECT c.status,u.actor_user_id,u.kind,u.credit_micros,u.input_tokens,u.output_tokens
    FROM provider_calls c LEFT JOIN usage_events u ON u.provider_call_id=c.id AND u.reservation_id=c.reservation_id
    WHERE c.purpose='vlm_page' AND c.reservation_id=%s`,
    [reservationId]
  );
  assert.equal(reads.length, 1, 'one VLM page read');
  const [read] = reads;
  assert.deepEqual(
    [
      read.status,
      read.actor_user_id,
      read.kind,
      Number(read.credit_micros),
      Number(read.input_tokens),
      Number(read.output_tokens),
    ],
    [
      'applied',
      run.owner.id,
      'llm',
      await pinnedRate(run, reservationId, 'vlm_ingest_page'),
      0,
      0,
    ]
  );
  return read;
}

/** No provider session or model, caption or parse usage belongs to the workspace. */
export async function noProviderCalls(run: UatRun, workspaceId: string) {
  const rows = await run.query(
    `SELECT (SELECT count(*)::int FROM provider_sessions WHERE workspace_id=%s) AS sessions,
    (SELECT count(*)::int FROM usage_events WHERE workspace_id=%s
      AND kind IN ('llm','embedding','caption','parse')) AS usage`,
    [workspaceId, workspaceId]
  );
  assert.deepEqual(rows[0], { sessions: 0, usage: 0 });
}

export async function officeParseReceipt(run: UatRun, fileId: string) {
  const row = await fileRow(run, fileId);
  // Successful ingest clears the file's diagnostic local-bundle reference.
  // The completed continuation retains the receipt for this exact source.
  const receipts = await run.query(
    `SELECT payload->'parseArtifact' AS artifact FROM jobs
    WHERE payload->>'fileId'=%s AND type='ingest' AND status='done'
      AND payload->'localSource'->>'sha256'=%s
    ORDER BY updated_at DESC LIMIT 1`,
    [fileId, row.source_sha256]
  );
  assert.equal(
    receipts.length,
    1,
    'current Office source has no parse receipt'
  );
  const receipt = object(receipts[0].artifact);
  const fingerprint = string(receipt.fingerprint);
  const version = string(receipt.version);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert(version.endsWith(`+${run.env.expectedRevision}`));
  assert.equal(receipt.key, `artifacts/${fingerprint}.zip`);
  assert.match(string(receipt.sha256), /^[a-f0-9]{64}$/);
  assert(Number(receipt.size) > 0);
  const format = string(row.name).split('.').at(-1);
  const attempts = await run.query(
    `SELECT a.source_format,a.release_sha,a.environment,a.parse_pages,a.donor_reused,
    j.payload->'processingPlan' AS plan FROM ingest_job_attempts a JOIN jobs j ON j.id=a.job_id
    WHERE j.payload->>'fileId'=%s AND a.status='succeeded' ORDER BY a.finished_at`,
    [fileId]
  );
  assert(
    attempts.some(
      (attempt) => Number(attempt.parse_pages) > 0 && !attempt.donor_reused
    ),
    'unique Office source must have a successful real parse'
  );
  for (const attempt of attempts) {
    assert.equal(attempt.source_format, format);
    assert.equal(attempt.release_sha, run.env.expectedRevision);
    assert.equal(attempt.environment, 'uat');
    const plan = object(attempt.plan);
    assert.equal(plan.version, 2);
    assert.equal(plan.format, format);
    assert.equal(plan.office, true);
  }
  const caches = await run.query(
    'SELECT object_path,kind FROM artifact_cache WHERE source_sha256=%s',
    [row.source_sha256]
  );
  assert.equal(
    caches.length,
    0,
    'Office parsing must not create a durable cache'
  );
  const bundle = await verify<{ live: boolean }>({
    key: `parse-bundles/${fingerprint}.zip`,
    operation: 'exists',
  });
  assert.equal(bundle.live, false, 'Office parsing wrote a retired bundle');
  await run.attach(`${fileId}-parse-receipt`, { attempts, receipt });
}

export async function trashRestorePurge(run: UatRun, fileId: string) {
  const before = await fileRow(run, fileId);
  const path = `/api/files/${fileId}`;
  await api(run.owner, path, 'DELETE', undefined, 204);
  const trashed = await fileRow(run, fileId);
  assert(trashed.trashed_at);
  // Whoever sees it in a Trash list still reads it there (Epo 2026-11-12).
  assert.equal((await run.owner.request(`${path}/links`)).status, 200);
  assert.equal(
    (await run.blob(string(before.blob_path))).sha256,
    before.source_sha256
  );
  await api(run.owner, `/api/trash/source_file/${fileId}/restore`, 'POST', {
    episodeId: trashed.trash_episode_id,
    requestId: randomUUID(),
  });
  assert.equal((await fileRow(run, fileId)).trashed_at, null);
  await api(run.owner, `${path}/links`);
  await api(run.owner, path, 'DELETE', undefined, 204);
  const episode = string((await fileRow(run, fileId)).trash_episode_id);
  await api(
    run.owner,
    `/api/trash/source_file/${fileId}?episodeId=${encodeURIComponent(episode)}&requestId=${randomUUID()}`,
    'DELETE'
  );
  assert.equal(
    (await run.query('SELECT id FROM files WHERE id=%s', [fileId])).length,
    0
  );
  assert.equal(
    (
      await run.query('SELECT file_id FROM source_documents WHERE file_id=%s', [
        fileId,
      ])
    ).length,
    0
  );
  assert.equal(
    (
      await run.query('SELECT file_id FROM pdf_annotations WHERE file_id=%s', [
        fileId,
      ])
    ).length,
    0
  );
  const refs = await run.query(
    'SELECT ref_count FROM blobs WHERE object_path=%s',
    [before.blob_path]
  );
  assert.equal(refs.length, 0);
  // Deletion may already have drained the outbox. Cleanup independently
  // verifies retained cache objects and eventual provider deletion.
  await run.attach(`${fileId}-purge`, {
    pending: await run.query(
      'SELECT object_path,not_before FROM pending_blob_deletions WHERE object_path=%s',
      [before.blob_path]
    ),
    source: before.blob_path,
  });
}
