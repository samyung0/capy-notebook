// Runs each page scenario in a fresh browser context: load to network idle,
// 60 s with no input, about 60 s of typical use. Writes one JSON per scenario.
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  chromium,
  devices,
  initScript,
  networkIdle,
  record,
  sleep,
} from './core.mjs';

const base = process.env.BASE ?? 'http://127.0.0.1:4630';
const outDir = process.env.OUT ?? 'results';
const IDLE_MS = Number(process.env.IDLE_MS ?? 60_000);
mkdirSync(outDir, { recursive: true });

const misses = [];
async function click(page, locator, label) {
  try {
    await locator.first().click({ timeout: 4000 });
    return true;
  } catch {
    misses.push(label);
    return false;
  }
}
const byRole = (page, role, name) => page.getByRole(role, { name });
async function wheel(page, dy, times, pause = 700) {
  const vp = page.viewportSize();
  await page.mouse.move(vp.width * 0.6, vp.height * 0.55);
  for (let i = 0; i < times; i++) {
    await page.mouse.wheel(0, dy);
    await sleep(pause);
  }
}
const refocus = (page) => page.evaluate(() => window.__refocus());
async function typeSlowly(page, text, cpm = 200) {
  const per = Math.round(60_000 / cpm);
  for (const ch of text) {
    await page.keyboard.type(ch);
    await sleep(per);
  }
}
const SENTENCES =
  'Osmosis moves water across a membrane toward the side with more solute. ' +
  'Active transport uses energy from ATP to move ions against their gradient. ' +
  'Facilitated diffusion needs channel proteins but no energy at all. ';

async function editorAtEnd(page) {
  const ed = page.locator('main [contenteditable="true"]').first();
  await ed.waitFor({ timeout: 15_000 });
  await ed.click({ timeout: 5000 });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
  await page.keyboard.press('Enter');
}

const scenarios = {
  'ws-files': {
    url: '/workspaces/ws_bio?view=files',
    async use(page) {
      await wheel(page, 400, 4);
      await click(page, byRole(page, 'link', 'Cell structure.pdf'), 'open pdf');
      await sleep(6000);
      await page.keyboard.press('Escape');
      await click(page, byRole(page, 'button', 'Files'), 'rail files');
      await sleep(3000);
      await click(page, byRole(page, 'link', 'Lecture notes — the cell'), 'open note');
      await sleep(6000);
      await click(page, byRole(page, 'button', 'Dashboard'), 'rail dashboard');
      await sleep(5000);
      await click(page, byRole(page, 'button', 'Files'), 'rail files 2');
      await sleep(4000);
      await click(page, byRole(page, 'link', 'Organelles cheatsheet.md'), 'open md');
      await sleep(6000);
      await click(page, byRole(page, 'button', /Membranes & transport/), 'collapse topic');
      await sleep(3000);
      await refocus(page);
      await sleep(5000);
      await click(page, byRole(page, 'link', 'Cell biology mindmap'), 'open mindmap');
      await sleep(8000);
    },
  },
  'ws-chat': {
    url: '/workspaces/ws_bio?view=chat',
    async use(page) {
      await click(page, byRole(page, 'button', 'What is a cell?'), 'open conversation');
      await sleep(6000);
      await click(page, byRole(page, 'button', 'New chat'), 'new chat');
      await sleep(2000);
      const box = page.getByRole('textbox', { name: /Ask/ }).first();
      if (await click(page, box, 'chat box')) {
        await typeSlowly(page, 'Explain osmosis in two sentences', 400);
        await page.keyboard.press('Enter');
        await sleep(15_000);
        await box.click({ timeout: 3000 }).catch(() => undefined);
        await typeSlowly(page, 'Now give me a quiz question about it', 400);
        await page.keyboard.press('Enter');
        await sleep(15_000);
      }
      await click(page, byRole(page, 'button', 'Exam plan for the cell unit'), 'open conversation 2');
      await sleep(6000);
      await refocus(page);
      await sleep(4000);
    },
  },
  study: {
    url: '/workspaces/ws_bio/study/practice',
    async use(page) {
      for (const tab of ['Summary', 'Topics', 'Question bank', 'History', 'Practice']) {
        await click(page, page.getByRole('tab', { name: new RegExp(`^${tab}`) }), `tab ${tab}`);
        await sleep(4000);
        await wheel(page, 500, 3, 600);
      }
      await refocus(page);
      await sleep(4000);
      await click(page, byRole(page, 'button', 'Dashboard'), 'rail dashboard');
      await sleep(4000);
      await click(page, byRole(page, 'button', 'Study'), 'rail study');
      await sleep(8000);
    },
  },
  learning: {
    url: '/learning',
    async use(page) {
      await wheel(page, 500, 4);
      await click(page, page.getByRole('tab', { name: 'History' }), 'tab history');
      await sleep(3000);
      await wheel(page, 800, 12, 900);
      await click(page, page.getByRole('tab', { name: 'Question bank' }), 'tab bank');
      await sleep(5000);
      await click(page, page.getByRole('tab', { name: 'Overview' }), 'tab overview');
      await sleep(4000);
      await click(page, byRole(page, 'button', 'See all'), 'see all');
      await sleep(5000);
      await page.goBack().catch(() => undefined);
      await sleep(4000);
      await refocus(page);
      await sleep(6000);
    },
  },
  todo: {
    url: '/todo',
    async use(page) {
      await wheel(page, 500, 6);
      await click(page, byRole(page, 'button', 'Return the lab coats'), 'open task');
      await sleep(4000);
      await page.keyboard.press('Escape');
      await sleep(2000);
      await click(page, page.getByRole('tab', { name: 'Done' }), 'tab done');
      await sleep(5000);
      await wheel(page, 500, 4);
      await click(page, page.getByRole('tab', { name: /^To do/ }), 'tab todo');
      await sleep(4000);
      await click(page, byRole(page, 'button', 'Biology 101 11 open'), 'collapse group');
      await sleep(2000);
      await click(page, byRole(page, 'button', 'Photosynthesis quiz'), 'open quiz item');
      await sleep(6000);
      await page.keyboard.press('Escape');
      await click(page, byRole(page, 'link', /^To do/), 'sidebar todo');
      await sleep(4000);
      await refocus(page);
      await sleep(6000);
    },
  },
  'assign-staff': {
    url: '/workspaces/ws_bio/assignments?assignment=as_osmosis',
    async use(page) {
      for (const tab of ['Responses', 'Grading', 'Settings', 'Questions', 'Grading']) {
        await click(page, page.getByRole('tab', { name: tab }), `tab ${tab}`);
        await sleep(4000);
        await wheel(page, 400, 2, 500);
      }
      for (let i = 0; i < 4; i++) {
        const row = page.locator('main [role="row"], main li button').nth(i + 1);
        await click(page, row, `submission ${i}`);
        await sleep(3500);
      }
      await click(page, page.getByRole('link', { name: 'Assignments' }), 'back to list');
      await sleep(4000);
      await click(page, page.getByRole('button', { name: /Past paper 2025 P1/ }).or(page.getByText('Past paper 2025 P1')), 'open paper');
      await sleep(6000);
      await refocus(page);
      await sleep(4000);
    },
  },
  'assign-learner': {
    url: '/workspaces/ws_phys/assignments',
    async use(page) {
      await click(page, page.getByText("Forces and Newton's laws quiz"), 'open quiz assignment');
      await sleep(5000);
      await click(page, page.getByRole('button', { name: /^(Start|Continue|Begin|Resume)/ }).or(page.getByRole('link', { name: /^(Start|Continue|Begin|Resume)/ })), 'start attempt');
      await sleep(6000);
      for (let i = 0; i < 6; i++) {
        await click(page, page.locator('main [role="radio"], main input[type="radio"], main [role="option"]').nth(i % 3), `answer ${i}`);
        await sleep(2500);
        await click(page, page.getByRole('button', { name: /^(Next|Check)/ }), `next ${i}`);
        await sleep(3000);
      }
      await page.goBack().catch(() => undefined);
      await sleep(4000);
      await click(page, page.getByText('Pendulum lab report'), 'open lab report');
      await sleep(6000);
      await refocus(page);
      await sleep(4000);
    },
  },
  bank: {
    url: '/qb',
    async use(page) {
      await click(page, byRole(page, 'button', /^Quadratic equations/), 'topic');
      await sleep(5000);
      for (let i = 0; i < 6; i++) {
        await click(page, page.locator('main a[href*="/qb/"]').nth(i), `question ${i}`);
        await sleep(4000);
      }
      await click(page, byRole(page, 'button', /^Probability/), 'topic 2');
      await sleep(5000);
      await wheel(page, 600, 6);
      await click(page, byRole(page, 'button', /^Kinematics/), 'topic 3');
      await sleep(6000);
      await refocus(page);
      await sleep(4000);
    },
  },
  note: {
    url: '/workspaces/ws_bio?material=mat_note_bio_transport',
    async use(page) {
      await editorAtEnd(page).catch(() => misses.push('editor'));
      const end = Date.now() + 30_000;
      let i = 0;
      while (Date.now() < end) {
        await page.keyboard.type(SENTENCES[i % SENTENCES.length]);
        i++;
        await sleep(300);
      }
      await wheel(page, -600, 5);
      await refocus(page);
      await sleep(5000);
      await click(page, byRole(page, 'link', 'Lecture notes — the cell'), 'open other note');
      await sleep(8000);
      await click(page, byRole(page, 'link', 'Membranes and transport').or(byRole(page, 'link', /transport/i)), 'back to note');
      await sleep(8000);
    },
  },
  canvas: {
    url: '/canvas',
    async use(page) {
      const vp = page.viewportSize();
      await page.mouse.click(vp.width * 0.5, vp.height * 0.5);
      await page.keyboard.press('p');
      const end = Date.now() + 30_000;
      let k = 0;
      while (Date.now() < end) {
        const x = 300 + ((k * 97) % 700);
        const y = 200 + ((k * 53) % 450);
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (let s = 0; s < 20; s++) {
          await page.mouse.move(x + s * 6, y + Math.sin(s / 3) * 25);
          await sleep(16);
        }
        await page.mouse.up();
        k++;
        await sleep(900);
      }
      await page.keyboard.press('Escape');
      await page.keyboard.press('n');
      await page.mouse.click(900, 300);
      await sleep(500);
      await typeSlowly(page, 'Membranes', 300);
      await page.keyboard.press('Escape');
      await sleep(2000);
      await wheel(page, 300, 5, 400);
      await refocus(page);
      await sleep(8000);
    },
  },
  pdf: {
    url: '/workspaces/ws_bio?file=f_1',
    async use(page) {
      await wheel(page, 700, 15, 1200);
      await wheel(page, -700, 5, 800);
      await click(page, byRole(page, 'button', /Zoom in/i), 'zoom in');
      await sleep(3000);
      const text = page.locator('.textLayer span').first();
      try {
        await text.dblclick({ timeout: 4000 });
        await sleep(1500);
        await click(page, byRole(page, 'button', /Highlight/i), 'highlight');
      } catch {
        misses.push('pdf text');
      }
      await sleep(5000);
      await click(page, byRole(page, 'link', 'Mendelian genetics.pdf'), 'open pdf 2');
      await sleep(10_000);
      await refocus(page);
      await sleep(6000);
    },
  },
  office: {
    url: '/workspaces/ws_bio?file=bio-office-docx',
    async use(page) {
      await wheel(page, 600, 10, 1200);
      await click(page, byRole(page, 'button', /^Edit/), 'edit');
      await sleep(8000);
      await click(page, byRole(page, 'link', 'lecture.pptx').or(byRole(page, 'link', /pptx/)), 'open pptx');
      await sleep(10_000);
      await refocus(page);
      await sleep(10_000);
    },
  },
  files: {
    url: '/files',
    async use(page) {
      await click(page, byRole(page, 'button', 'List view'), 'list view');
      await sleep(2000);
      await wheel(page, 1200, 15, 1000);
      await click(page, byRole(page, 'button', /^Sort:/), 'sort menu');
      await sleep(800);
      await click(page, page.getByRole('menuitemradio', { name: /Name/ }).or(page.getByRole('menuitem', { name: /Name/ })).or(page.getByRole('option', { name: /Name/ })), 'sort by name');
      await sleep(4000);
      await wheel(page, 1200, 8, 900);
      await click(page, page.getByRole('tab', { name: 'Canvas' }), 'tab canvas');
      await sleep(5000);
      await click(page, page.getByRole('tab', { name: 'Files' }), 'tab files');
      await sleep(4000);
      await refocus(page);
      await sleep(6000);
    },
  },
  trash: {
    url: '/files?tab=trash',
    async use(page) {
      await wheel(page, 1200, 12, 1000);
      await click(page, byRole(page, 'button', 'Open menu'), 'item menu');
      await sleep(800);
      await click(page, page.getByRole('menuitem', { name: /Restore/ }), 'restore');
      await sleep(5000);
      await click(page, page.getByRole('tab', { name: 'Files' }), 'tab files');
      await sleep(5000);
      await click(page, page.getByRole('tab', { name: 'Trash' }), 'tab trash');
      await sleep(5000);
      await refocus(page);
      await sleep(8000);
    },
  },
  settings: {
    url: '/settings',
    async use(page) {
      for (const tab of ['Customizations', 'Study', 'Notifications', 'LLM', 'Danger', 'Account', 'Notifications']) {
        await click(page, page.getByRole('tab', { name: tab }), `tab ${tab}`);
        await sleep(4500);
      }
      await click(page, byRole(page, 'link', 'Billing & usage'), 'billing');
      await sleep(8000);
      await refocus(page);
      await sleep(6000);
    },
  },
  'account-chat': {
    url: '/chat',
    async use(page) {
      await click(page, byRole(page, 'button', 'What should I read this month?'), 'open conversation');
      await sleep(6000);
      await click(page, byRole(page, 'button', 'New chat'), 'new chat');
      await sleep(2000);
      const box = page.getByRole('textbox', { name: /Ask/ }).first();
      if (await click(page, box, 'chat box')) {
        await typeSlowly(page, 'Plan my revision for this week', 400);
        await page.keyboard.press('Enter');
        await sleep(15_000);
        await box.click({ timeout: 3000 }).catch(() => undefined);
        await typeSlowly(page, 'Which topic should I start with?', 400);
        await page.keyboard.press('Enter');
        await sleep(15_000);
      }
      await refocus(page);
      await sleep(6000);
    },
  },
};

/** Bank practice: answer and check a question every few seconds. */
scenarios['bank-practice'] = {
  url: '/qb/practice/bank-practice-5',
  async use(page) {
    const checks = page.getByRole('button', { name: 'Check', exact: true });
    const end = Date.now() + 60_000;
    for (let i = 0; Date.now() < end && i < 20; i++) {
      const box = page.getByRole('textbox', { name: 'Your answer' }).nth(i);
      if (await box.count()) {
        await box.click({ timeout: 3000 }).catch(() => misses.push(`box ${i}`));
        await page.keyboard.type(String(12 + i), { delay: 120 });
      }
      await click(page, checks.nth(i), `check ${i}`);
      await sleep(4000);
    }
  },
};

/** A fast user: five pages inside a minute, through the app's own links. */
scenarios.hopper = {
  url: '/',
  idle: false,
  async use(page) {
    const steps = [
      () => click(page, byRole(page, 'link', /^Biology 101/), 'workspace'),
      () => click(page, byRole(page, 'button', 'Study'), 'rail study'),
      () => click(page, byRole(page, 'button', /Assignments$/), 'rail assignments'),
      () => click(page, byRole(page, 'link', 'Workspaces'), 'back to workspaces'),
      () => click(page, byRole(page, 'link', /^To do/), 'todo'),
      () => click(page, byRole(page, 'link', 'Study'), 'learning'),
      () => click(page, byRole(page, 'link', 'Files'), 'files'),
      () => click(page, byRole(page, 'link', 'Agent'), 'account chat'),
      () => click(page, byRole(page, 'link', 'Workspaces'), 'workspaces'),
      () => click(page, byRole(page, 'link', /^Calculus II/), 'workspace 2'),
      () => click(page, byRole(page, 'button', 'Files'), 'rail files'),
      () => click(page, byRole(page, 'link', 'Workspaces'), 'workspaces 2'),
      () => click(page, byRole(page, 'link', /^World History/), 'workspace 3'),
    ];
    for (const step of steps) {
      await step();
      await sleep(4500);
    }
  },
};

/** Note AI on (Settings), then 30 s of typing in a note: ghost text. */
scenarios['note-ai'] = {
  url: '/settings?tab=llm',
  idle: false,
  async use(page) {
    await click(page, page.getByRole('switch'), 'note ai switch');
    await sleep(2500);
    await click(page, byRole(page, 'link', 'Workspaces'), 'workspaces');
    await sleep(3000);
    await click(page, byRole(page, 'link', /^Biology 101/), 'workspace');
    await sleep(4000);
    await click(page, byRole(page, 'link', 'Lecture notes — the cell'), 'note');
    await sleep(6000);
    await editorAtEnd(page).catch(() => misses.push('editor'));
    // A word, then a short pause (0.9 s) before the next: ghost text asks
    // 500 ms after a space when no keystroke follows; unbroken typing asks
    // only at its pauses.
    const words = SENTENCES.split(' ').filter(Boolean);
    const end = Date.now() + 60_000;
    let i = 0;
    while (Date.now() < end) {
      await page.keyboard.type(`${words[i % words.length]} `, { delay: 120 });
      await sleep(900);
      i++;
    }
  },
};

/** Reloads with the persisted query cache, as a returning tab does. */
scenarios['warm-reload'] = {
  url: '/workspaces/ws_bio',
  idle: false,
  async use(page) {
    for (let i = 0; i < 3; i++) {
      await page.reload();
      await sleep(15_000);
    }
  },
};

const only = process.argv.slice(2);
const names = only.length ? only : Object.keys(scenarios);
const browser = await chromium.launch();
for (const name of names) {
  const sc = scenarios[name];
  misses.length = 0;
  const context = await browser.newContext({
    ...devices['Desktop Chrome'],
    viewport: { height: 900, width: 1440 },
  });
  await context.addInitScript(initScript);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 160)));
  const t0 = Date.now();
  const rec = record(page, t0);
  const marks = {};
  await page.goto(base + sc.url);
  const loadMs = await networkIdle(rec, 3500, 45_000);
  marks.loadEnd = Date.now() - t0;
  if (sc.idle !== false) {
    rec.state.phase = 'idle';
    await sleep(IDLE_MS);
    marks.idleEnd = Date.now() - t0;
  }
  rec.state.phase = 'use';
  try {
    await sc.use(page);
  } catch (e) {
    errors.push(`use: ${String(e).slice(0, 160)}`);
  }
  await networkIdle(rec, 2500, 20_000);
  marks.useEnd = Date.now() - t0;
  const stream = (await page.evaluate(() => window.__stream).catch(() => [])).map((s) => ({
    at: s.at - t0,
    matched: s.matched,
    requested: s.requested - t0,
    ws: s.ws,
  }));
  writeFileSync(
    `${outDir}/${name}.json`,
    JSON.stringify({ errors, loadMs, marks, misses: [...misses], name, rows: rec.rows, stream, url: sc.url }, null, 1)
  );
  console.log(name, 'requests', rec.rows.length, 'stream connects', stream.length, 'misses', misses.join('; '), errors.length ? `errors ${errors.length}` : '');
  await context.close();
}
await browser.close();
