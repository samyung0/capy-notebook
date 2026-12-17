// Sentry autofix hook (openwiki/deployment-runbook.md §5 step 10). A Sentry
// alert whose action is the internal integration "Capy autofix" posts here;
// the Worker checks Sentry's signature, then opens a GitHub issue and labels
// it sentry-autofix, which starts .github/workflows/sentry-autofix.yml.
// Sentry's own GitHub issue action needs its Business plan, a webhook does not.
//
// The label goes on in a second call, after the issue exists, so the workflow
// sees exactly one `labeled` event per issue and no `opened` race.

export const LABEL = 'sentry-autofix';
const MARKER = 'sentry-issue';
const MAX_FRAMES = 15;
const MAX_TITLE = 200;
const ISSUE_ID = /^\d+$/;

interface HookEnv {
  /** owner/name of the repository the issues go to. */
  GITHUB_REPO: string;
  /** Fine-grained token, this repository only, Issues read and write. */
  GITHUB_TOKEN: string;
  /** The internal integration's Client Secret. */
  SENTRY_CLIENT_SECRET: string;
}

interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

interface Frame {
  filename?: string;
  function?: string;
  in_app?: boolean;
  lineno?: number;
  module?: string;
}

export interface SentryEvent {
  culprit?: string;
  exception?: {
    values?: {
      stacktrace?: { frames?: Frame[] };
      type?: string;
      value?: string;
    }[];
  };
  issue_id?: string | number;
  level?: string;
  tags?: [string, string][];
  title?: string;
  web_url?: string;
}

function hex(bytes: ArrayBuffer) {
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// Sentry signs the raw body: HMAC-SHA256 keyed by the Client Secret, as hex.
export async function sign(body: string, secret: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { hash: 'SHA-256', name: 'HMAC' },
    false,
    ['sign']
  );
  return hex(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))
  );
}

// Compares digests so the time taken reveals nothing about the signature.
async function signed(body: string, given: string | null, secret: string) {
  if (!(secret && given)) return false;
  const digest = async (value: string) =>
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
    );
  const [a, b] = await Promise.all([
    digest(given.toLowerCase()),
    digest(await sign(body, secret)),
  ]);
  let difference = 0;
  for (let i = 0; i < b.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

// Text from the event is data; keep it from closing the code fence or
// pinging anyone.
function plain(value: unknown, limit = 500) {
  return String(value ?? '')
    .replaceAll('`', "'")
    .replaceAll('@', '@\u200b')
    .slice(0, limit);
}

function sentryLink(url: unknown) {
  if (typeof url !== 'string') return '';
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    return parsed.protocol === 'https:' &&
      (host === 'sentry.io' || host.endsWith('.sentry.io'))
      ? parsed.toString()
      : '';
  } catch {
    return '';
  }
}

export function issueFor(event: SentryEvent) {
  const id = String(event.issue_id ?? '');
  const tags = new Map(event.tags ?? []);
  const exceptions = event.exception?.values ?? [];
  const lines: string[] = [];
  for (const exception of exceptions) {
    lines.push(`${plain(exception.type, 200)}: ${plain(exception.value)}`);
    const frames = (exception.stacktrace?.frames ?? []).filter((f) => f.in_app);
    for (const frame of frames.slice(-MAX_FRAMES)) {
      const name = plain(frame.function, 200) || '?';
      const where = plain(frame.filename ?? frame.module, 200);
      lines.push(`  at ${name} (${where}:${frame.lineno ?? '?'})`);
    }
  }
  const link = sentryLink(event.web_url);
  const body = [
    `Sentry issue ${id}${link ? `: ${link}` : ''}`,
    '',
    `- Level: ${plain(event.level, 20)}`,
    `- Environment: ${plain(tags.get('environment'), 50)}`,
    `- Release: ${plain(tags.get('release'), 100)}`,
    `- Culprit: ${plain(event.culprit, 300)}`,
    '',
    '```',
    ...(lines.length ? lines : ['(no exception in the event)']),
    '```',
    '',
    `<!-- ${MARKER}:${id} -->`,
  ].join('\n');
  return {
    body,
    marker: `<!-- ${MARKER}:${id} -->`,
    title: plain(event.title || `Sentry issue ${id}`, MAX_TITLE),
  };
}

async function github(env: HookEnv, path: string, init: RequestInit = {}) {
  const response = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}${path}`,
    {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': 'capy-sentry-autofix',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }
  );
  if (!response.ok) {
    throw new Error(
      `GitHub ${init.method ?? 'GET'} ${path}: ${response.status}`
    );
  }
  return response.json() as Promise<unknown>;
}

// One open GitHub issue per Sentry issue: a regression while the last fix is
// still open adds nothing.
export async function openIssue(env: HookEnv, event: SentryEvent) {
  const issue = issueFor(event);
  const open = (await github(
    env,
    `/issues?state=open&labels=${LABEL}&per_page=100`
  )) as { body?: string | null; number: number }[];
  const existing = open.find((i) => i.body?.includes(issue.marker));
  if (existing) return { created: false, number: existing.number };
  const created = (await github(env, '/issues', {
    body: JSON.stringify({ body: issue.body, title: issue.title }),
    method: 'POST',
  })) as { number: number };
  await github(env, `/issues/${created.number}/labels`, {
    body: JSON.stringify({ labels: [LABEL] }),
    method: 'POST',
  });
  return { created: true, number: created.number };
}

export default {
  async fetch(request: Request, env: HookEnv, ctx: Context) {
    if (request.method !== 'POST')
      return new Response('Method not allowed', { status: 405 });
    const body = await request.text();
    const signature = request.headers.get('Sentry-Hook-Signature');
    if (!(await signed(body, signature, env.SENTRY_CLIENT_SECRET)))
      return new Response('Bad signature', { status: 401 });
    // installation and any other resource: acknowledged, nothing to do.
    if (request.headers.get('Sentry-Hook-Resource') !== 'event_alert')
      return new Response(null, { status: 204 });
    let event: SentryEvent | undefined;
    try {
      const payload = JSON.parse(body) as { data?: { event?: SentryEvent } };
      event = payload.data?.event;
    } catch {
      return new Response('Bad JSON', { status: 400 });
    }
    if (!(event && ISSUE_ID.test(String(event.issue_id ?? ''))))
      return new Response('No issue in the event', { status: 400 });
    // Sentry waits only briefly for an answer; GitHub calls finish after it.
    ctx.waitUntil(
      openIssue(env, event).catch((error: unknown) => {
        console.error('sentry-autofix', String(error));
      })
    );
    return new Response(null, { status: 202 });
  },
};
