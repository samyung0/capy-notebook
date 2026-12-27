// CI and deploy configuration rules (security regressions: CI hardening):
// third-party actions pinned by commit, a limited token per workflow, no token
// left in git config after checkout, no expression expanded inside a run
// script, secrets only on the steps that use them and each by name, a
// vulnerability job per ecosystem on every push and daily, an image scan, no
// workers.dev or preview URL for any Worker, and no browser recording in the
// public artifacts of the signed-in UAT suite.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);
const read = (relative) => readFileSync(path.join(root, relative), 'utf8');
const list = (relative) => readdirSync(path.join(root, relative));

const workflowFiles = list('.github/workflows').map(
  (name) => `.github/workflows/${name}`
);
const actionFiles = list('.github/actions').map(
  (name) => `.github/actions/${name}/action.yml`
);
const workflows = workflowFiles.map((file) => [file, parse(read(file))]);
// Every step of every workflow job and composite action, with where it is.
const steps = [
  ...workflows.flatMap(([file, workflow]) =>
    Object.entries(workflow.jobs).flatMap(([name, job]) =>
      (job.steps ?? []).map((step) => [`${file}: ${name}`, step])
    )
  ),
  ...actionFiles.flatMap((file) =>
    parse(read(file)).runs.steps.map((step) => [file, step])
  ),
];

const USES = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/;
const PINNED = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const RELEASE_COMMENT = /^\s+# \S+$/;
// `secrets.X`, `secrets[...]` and `toJSON(secrets)`.
const SECRET = /\bsecrets\b/;
// Steps that run third-party or fork code: installs and the fork's build.
const INSTALL =
  /\b(pnpm install|npm (ci|install)|bun install|uv sync|pip install|playwright install|e2e:install|office:prepare)\b/;
const EXPRESSION = '${{';
const AUDITS = [
  /^cargo deny check advisories$/,
  /govulncheck@v[\d.]+ -format json/,
  /^pnpm audit --prod$/,
  /pip-audit==[\d.]+ /,
];
const WRANGLER_FILE = /^wrangler.*\.jsonc$/;
// The wrangler files comment only on whole lines.
const LINE_COMMENT = /^\s*\/\/.*$/gm;
// Expression function names are case-insensitive.
const ALL_SECRETS = /toJSON\s*\(\s*secrets\s*\)/i;

test('every third-party action is pinned to a commit with its release in a comment', () => {
  for (const file of [...workflowFiles, ...actionFiles]) {
    for (const line of read(file).split('\n')) {
      const match = line.match(USES);
      if (!match || match[1].startsWith('./')) continue;
      assert.match(match[1], PINNED, `${file}: ${line.trim()}`);
      assert.match(match[2], RELEASE_COMMENT, `${file}: ${line.trim()}`);
    }
  }
});

test('no checkout leaves the token in git config', () => {
  for (const [where, step] of steps) {
    if (!step.uses?.startsWith('actions/checkout@')) continue;
    assert.equal(step.with?.['persist-credentials'], false, where);
  }
});

test('run scripts take expressions through env, never expanded in the script', () => {
  for (const [where, step] of steps) {
    assert(
      !step.run?.includes(EXPRESSION),
      `${where}: ${step.name ?? step.run}`
    );
  }
});

test('Dependabot bumps the pinned actions, the composite ones included', () => {
  const { updates } = parse(read('.github/dependabot.yml'));
  const actions = updates.find(
    (update) => update['package-ecosystem'] === 'github-actions'
  );
  assert.deepEqual(actions.directories, ['/', '/.github/actions/*']);
});

test('every job runs with a declared token scope', () => {
  for (const [file, workflow] of workflows) {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      assert(workflow.permissions || job.permissions, `${file}: ${name}`);
    }
  }
});

test('secrets sit on the steps that use them, never on a workflow, a job, an install or an action', () => {
  for (const [file, workflow] of workflows) {
    assert(!SECRET.test(JSON.stringify(workflow.env ?? {})), file);
    for (const [name, job] of Object.entries(workflow.jobs)) {
      assert(!SECRET.test(JSON.stringify(job.env ?? {})), `${file}: ${name}`);
      for (const step of job.steps ?? []) {
        if (!step.uses && !INSTALL.test(step.run ?? '')) continue;
        const exposed = JSON.stringify([step.env ?? {}, step.with ?? {}]);
        assert(
          !SECRET.test(exposed),
          `${file}: ${name}: ${step.name ?? step.uses ?? step.run}`
        );
      }
    }
  }
});

// GitHub holds a run whose workflow serializes the whole secrets context
// until someone approves it, and that step would see every secret.
test('no file under .github passes every secret with toJSON(secrets)', () => {
  const files = readdirSync(path.join(root, '.github'), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  for (const file of files) {
    assert.doesNotMatch(
      readFileSync(file, 'utf8'),
      ALL_SECRETS,
      path.relative(root, file)
    );
  }
});

test('the SPA build job renders only the build values; the deploy job renders the rest', () => {
  const { jobs } = parse(read('.github/workflows/deploy-environment.yml'));
  const renders = (job) =>
    job.steps
      .map((step) => step.run ?? '')
      .filter((run) => run.startsWith('python3 scripts/env/config.py render'))
      .map((run) => run.split(' ')[2]);
  assert.deepEqual(renders(jobs.build), ['render-build']);
  assert.deepEqual(renders(jobs.deploy), ['render']);
});

// The jobs that build and push the deploy images: the job's own token pushes,
// so nothing in them names a secret, and their build arguments are these
// public values only (security regression: no secrets in images or build args).
const IMAGE_JOBS = [
  ['.github/workflows/deploy-environment.yml', 'images', ['RELEASE_SHA']],
  [
    '.github/workflows/deploy-ops.yml',
    'image',
    [
      'VITE_CLERK_PUBLISHABLE_KEY',
      'VITE_SENTRY_DSN',
      'VITE_APP_ENV',
      'VITE_RELEASE_SHA',
    ],
  ],
];
const MATRIX_BUILD_ARGS = `${EXPRESSION} matrix.build-args }}`;

test('the image jobs name no secret and pass only allow-listed build arguments', () => {
  for (const [file, name, allowed] of IMAGE_JOBS) {
    const job = parse(read(file)).jobs[name];
    const where = `${file}: ${name}`;
    assert(!SECRET.test(JSON.stringify(job)), where);
    const lines = [
      ...(job.strategy?.matrix?.include ?? []).map(
        (entry) => entry['build-args'] ?? ''
      ),
      ...job.steps.map((step) => step.with?.['build-args'] ?? ''),
    ]
      .flatMap((value) => value.split('\n'))
      .map((line) => line.trim())
      .filter((line) => line && line !== MATRIX_BUILD_ARGS);
    assert(lines.length > 0, where);
    for (const line of lines) {
      assert(allowed.includes(line.split('=')[0]), `${where}: ${line}`);
    }
  }
});

// The app host's SSH key and pinned host key sit only on the step that writes
// them, and the Access service token only on the step that connects; each of
// the two deploy jobs has both steps (security regression: the deploy key
// works only through Access, each step holds its own secrets).
const APP_HOST_STEP =
  /^scripts\/deploy\/app-host-release\.sh (configure|deploy)\b/;
const APP_HOST_SECRETS = {
  configure: ['APP_HOST_KNOWN_HOSTS', 'APP_HOST_SSH_PRIVATE_KEY'],
  deploy: ['APP_HOST_ACCESS_CLIENT_ID', 'APP_HOST_ACCESS_CLIENT_SECRET'],
};

test('the app host SSH secrets sit only on their own SSH step', () => {
  let found = 0;
  for (const [where, step] of steps) {
    const named = [
      ...JSON.stringify(step.env ?? {}).matchAll(/\bsecrets\.(\w+)/g),
    ].map((match) => match[1]);
    const mode = step.run?.match(APP_HOST_STEP)?.[1];
    if (mode) {
      found += 1;
      assert.deepEqual(named.sort(), APP_HOST_SECRETS[mode], where);
    } else {
      assert(!named.some((name) => name.startsWith('APP_HOST_')), where);
    }
  }
  assert.equal(found, 4);
});

// The host runs a compose file only when it hashes to the anchor image's
// label, and each image by digest; production runs the digests UAT ran
// (security regression, review H1/M2).
const COMPOSE_LABEL =
  /^org\.capynotebook\.compose\.sha256=\$\{\{ steps\.compose\.outputs\.sha256 \}\}$/m;

test('the deploy images carry their compose hash and production runs the digests UAT ran', () => {
  for (const [file, name] of IMAGE_JOBS) {
    const build = parse(read(file)).jobs[name].steps.find((step) =>
      step.uses?.startsWith('docker/build-push-action@')
    );
    assert.match(build.with.labels, COMPOSE_LABEL, file);
  }
  const promotion = parse(read('.github/workflows/promote-production.yml'));
  assert.equal(
    promotion.jobs.deploy_production.with.image_digests,
    `${EXPRESSION} needs.restage_uat.outputs.image_digests }}`
  );
});

// Deploy Ops checks the revision is on main before its image builds, and the
// job holding the deploy secrets reads nothing but code and packages
// (security regression, review L2/L3).
const ON_MAIN = /git merge-base --is-ancestor "\$revision" origin\/main/;
const OPS_CLERK_ARG = /^ARG VITE_CLERK_PUBLISHABLE_KEY$/m;
const OPS_CLERK_ENV =
  /^ENV VITE_CLERK_PUBLISHABLE_KEY=\$VITE_CLERK_PUBLISHABLE_KEY$/m;

test('Deploy Ops checks the revision before building and its deploy job reads only code and packages', () => {
  const { jobs } = parse(read('.github/workflows/deploy-ops.yml'));
  const resolve = jobs.resolve_revision.steps.find(
    (step) => step.id === 'resolve'
  );
  assert.match(resolve.run, ON_MAIN);
  assert.equal(jobs.image.needs, 'resolve_revision');
  assert.deepEqual(jobs.deploy.permissions, {
    contents: 'read',
    packages: 'read',
  });
});

test('the Ops server image keeps the Clerk key its content security policy names Clerk from', () => {
  const dockerfile = read('ops/Dockerfile');
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
  assert.match(runtime, OPS_CLERK_ARG);
  assert.match(runtime, OPS_CLERK_ENV);
});

test('CI fails on known vulnerabilities in the Rust, Go, pnpm and Python dependencies, on every push and daily', () => {
  const audit = parse(read('.github/workflows/audit.yml'));
  assert.deepEqual(
    ['push', 'pull_request', 'schedule'].filter(
      (event) => !(event in audit.on)
    ),
    []
  );
  const jobs = Object.values(audit.jobs).filter(
    (job) => !job['continue-on-error']
  );
  const runs = (selected) =>
    selected
      .flatMap((job) => job.steps)
      .filter((step) => !step['continue-on-error'])
      .map((step) => step.run ?? '');
  // The ecosystem audits run on every event, not only the schedule.
  const everyEvent = runs(jobs.filter((job) => job.if === undefined));
  for (const command of AUDITS) {
    assert(
      everyEvent.some((run) => command.test(run)),
      String(command)
    );
  }
  assert(
    runs(jobs).some((run) => run.includes('scripts/ci/trivy-image.sh')),
    'image scan'
  );
});

test('no Worker publishes a workers.dev or preview URL, with or without --env', () => {
  for (const file of list('.').filter((name) => WRANGLER_FILE.test(name))) {
    const config = JSON.parse(read(file).replace(LINE_COMMENT, ''));
    const targets = [
      ['top level', config],
      ...Object.entries(config.env ?? {}),
    ];
    for (const [name, target] of targets) {
      assert.equal(target.workers_dev, false, `${file} ${name}`);
      assert.equal(target.preview_urls, false, `${file} ${name}`);
    }
  }
});

test('the signed-in UAT suite records nothing in CI, whose artifacts are public', () => {
  const config = read('e2e/uat/playwright.uat.config.ts');
  for (const recording of ['screenshot', 'trace', 'video']) {
    assert.match(
      config,
      new RegExp(`^ +${recording}: process\\.env\\.CI \\? 'off' : `, 'm'),
      recording
    );
  }
});

// The suites run from the deployed revision, so the upload steps, which come
// from main, must keep recordings out whatever that revision's config does.
test('the UAT quality uploads leave recordings out', () => {
  const { jobs } = parse(read('.github/workflows/uat-quality.yml'));
  const uploaded = (job) =>
    jobs[job].steps
      .filter((step) => step.uses?.startsWith('actions/upload-artifact@'))
      .map((step) => step.with.path.trim().split('\n'));
  assert.deepEqual(uploaded('authenticated_browser'), [
    [
      'e2e/uat/report/index.html',
      'e2e/uat/report/data/*.md',
      'e2e/uat/test-results/**/error-context.md',
    ],
  ]);
  const run = `e2e/uat/journey-runs/${EXPRESSION} env.UAT_RUN_ID }}/`;
  assert.deepEqual(uploaded('critical_paths'), [[run, `!${run}**/*.zip`]]);
});
