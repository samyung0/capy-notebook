import {
  expect,
  type Locator,
  type Page,
  type Request,
  test,
} from '@playwright/test';
import { EDITOR_NOTE } from '../../src/mocks/editorSeed';
import { m } from '../i18n';
import { clickTextEnd, openEditorNote } from './helpers';

const TOKEN = /^\/api\/materials\/([^/]+)\/collaboration-token$/;
/** The quiz an embedded quiz editor edits: it joins that quiz's keys room
 * (live-items), which only an editor asks for. */
function quizEdited(request: Request) {
  const id = new URL(request.url()).pathname.match(TOKEN)?.[1];
  return id && request.postData()?.includes('"keys"') ? id : undefined;
}

/**
 * Paste through the same events a real clipboard fires. Slate handles a
 * plain-text paste on `paste` and leaves HTML to `beforeinput`. Custom types
 * such as VS Code's `vscode-editor-data` cannot go through the async clipboard
 * API, so the events carry a DataTransfer built in the page.
 */
async function paste(editor: Locator, data: Record<string, string>) {
  await editor.evaluate((element, entries) => {
    const transfer = new DataTransfer();
    for (const [type, value] of Object.entries(entries))
      transfer.setData(type, value);
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: transfer,
    });
    element.dispatchEvent(event);
    if (!event.defaultPrevented)
      element.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
          inputType: 'insertFromPaste',
        })
      );
  }, data);
}

async function openEmptyLine(page: Page) {
  const editor = await openEditorNote(
    page,
    EDITOR_NOTE.id,
    EDITOR_NOTE.thirdParagraph
  );
  await clickTextEnd(
    editor.getByText(EDITOR_NOTE.thirdParagraph, { exact: true })
  );
  await page.keyboard.press('Enter');
  return editor;
}

/** A 1x1 PNG, as a page copies a small image inline. */
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

test.describe('paste', () => {
  // Epo 2026-10-10: a pasted <img> the browser can read uploads through the
  // editor's asset path in its place in the pasted content; no URL-only
  // image node is made.
  test('uploads a pasted image the browser can read where it sat', async ({
    page,
  }) => {
    const editor = await openEmptyLine(page);

    await paste(editor, {
      'text/html': `<p>Pasted before</p><img src="${PNG_DATA_URL}"><p>Pasted after</p>`,
      'text/plain': 'Pasted before Pasted after',
    });

    const image = editor.getByRole('img', { name: 'pasted-image.png' });
    await expect(image).toBeVisible();
    const before = editor.locator('.slate-p', { hasText: /^Pasted before$/ });
    const after = editor.locator('.slate-p', { hasText: /^Pasted after$/ });
    const top = async (locator: Locator) =>
      (await locator.boundingBox())?.y ?? Number.NaN;
    expect(await top(before)).toBeLessThan(await top(image));
    expect(await top(image)).toBeLessThan(await top(after));
  });

  test('keeps one paragraph per copied <div> line', async ({ page }) => {
    const editor = await openEmptyLine(page);

    await paste(editor, {
      'text/html': '<div>Paste line one</div><div>Paste line two</div>',
      'text/plain': 'Paste line one\nPaste line two',
    });

    await expect(
      editor.locator('.slate-p', { hasText: /^Paste line one$/ })
    ).toBeVisible();
    await expect(
      editor.locator('.slate-p', { hasText: /^Paste line two$/ })
    ).toBeVisible();
  });

  test('renders markdown copied from VS Code as blocks', async ({ page }) => {
    const editor = await openEmptyLine(page);

    await paste(editor, {
      'text/html': '<div style="font-family: Consolas"><div>x</div></div>',
      'text/plain':
        '## Pasted heading\n\nRun `npm` first\n\n```mermaid\ngraph TD\n  Alpha --> Beta\n```',
      'vscode-editor-data': '{"mode":"markdown"}',
    });

    await expect(
      editor.getByRole('heading', { level: 2, name: 'Pasted heading' })
    ).toBeVisible();
    await expect(editor.locator('code', { hasText: 'npm' })).toBeVisible();
    await expect(
      editor.locator('.slate-mermaid', { hasText: 'Alpha' })
    ).toBeVisible();
  });

  // A quiz fence's body holds its answer key, and a note reaches every
  // reader: the fence becomes a quiz first, and only a block naming it
  // enters the note (live-items REVIEW5).
  test('makes a pasted markdown quiz fence a quiz before it enters the note', async ({
    page,
  }) => {
    const created: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        /^\/api\/materials\/[^/]+\/embedded$/.test(
          new URL(request.url()).pathname
        )
      )
        created.push(request.postData() ?? '');
    });
    const statement = 'A pasted salt marsh floods with the tide.';
    const fence = JSON.stringify({
      questions: [
        {
          id: 'q_pasted',
          labels: 'letters',
          layout: 'paper',
          parts: [
            {
              answer: { correct: true, type: 'boolean' },
              blocks: [{ text: statement, type: 'text' }],
              id: 'q_pasted:part:1',
              marks: 1,
              solution: [],
            },
          ],
          stem: [],
        },
      ],
    });
    const editor = await openEmptyLine(page);

    await paste(editor, {
      'text/plain': ['Before the quiz', '', '```quiz', fence, '```'].join('\n'),
    });

    // The block shows its quiz once the row exists and its rooms joined.
    await expect(editor.locator('.slate-material_ref')).toContainText(
      statement,
      { timeout: 20_000 }
    );
    await expect(
      editor.locator('.slate-p', { hasText: /^Before the quiz$/ })
    ).toBeVisible();
    expect(created).toHaveLength(1);
    expect(created[0]).toContain(statement);
  });

  test("makes a quiz block pasted from another note this note's copy", async ({
    page,
  }) => {
    const editor = await openEmptyLine(page);
    // A quiz block copied out of another note, plus one whose quiz is gone.
    const ref = (materialId: string) => ({
      children: [{ text: '' }],
      id: `block-${materialId}`,
      materialId,
      refKind: 'quiz',
      type: 'material_ref',
    });
    const fragment = await page.evaluate(
      (json) => btoa(encodeURIComponent(json)),
      JSON.stringify([ref('mat_embed_bio_note_quiz'), ref('mat_gone')])
    );
    // What Slate puts on the clipboard when copying blocks.
    await paste(editor, {
      'application/x-slate-fragment': fragment,
      'text/html': `<div data-slate-fragment="${fragment}">Quiz</div>`,
      'text/plain': 'Quiz',
    });

    // The copy opens in the block's quiz editor; the unreadable block is removed.
    await expect(
      editor
        .locator('.slate-material_ref')
        .getByRole('button', { name: m.quiz_add_question() })
    ).toBeVisible({ timeout: 20_000 });
    await expect(editor.locator('.slate-material_ref')).toHaveCount(1);
  });

  test('gives each pasted block of the same quiz its own copy', async ({
    page,
  }) => {
    const edited = new Set<string>();
    page.on('request', (request) => {
      const id = quizEdited(request);
      if (id) edited.add(id);
    });
    const editor = await openEmptyLine(page);
    const ref = (id: string) => ({
      children: [{ text: '' }],
      id,
      materialId: 'mat_embed_bio_note_quiz',
      refKind: 'quiz',
      type: 'material_ref',
    });
    const fragment = await page.evaluate(
      (json) => btoa(encodeURIComponent(json)),
      JSON.stringify([ref('block-one'), ref('block-two')])
    );
    await paste(editor, {
      'application/x-slate-fragment': fragment,
      'text/html': `<div data-slate-fragment="${fragment}">Quiz</div>`,
      'text/plain': 'Quiz',
    });

    // Each block edits its own copy: the editor reads a quiz only once the
    // block points at this note's copy, so two distinct reads, neither the
    // original. A block's editor shows once its quiz read and both room
    // tokens are back, one after another through the mock's 1 s latency.
    // A block's editor mounts near the view, and the first quiz is long: each
    // is brought into view.
    const blocks = editor.locator('.slate-material_ref');
    await expect(blocks).toHaveCount(2);
    for (const block of await blocks.all()) {
      await block.scrollIntoViewIfNeeded();
      await expect(
        block.getByRole('button', { name: m.quiz_add_question() })
      ).toBeVisible({ timeout: 20_000 });
    }
    expect(
      [...edited].filter((id) => id !== 'mat_embed_bio_note_quiz')
    ).toHaveLength(2);
  });

  // The note's own block pasted into it again (a copy within the note): the
  // same block id and the same quiz. It becomes a second block with an id of
  // its own and a quiz copy of its own (the UAT note journey's last paste).
  test('makes a quiz block pasted into its own note a second block', async ({
    page,
  }) => {
    const edited: string[] = [];
    page.on('request', (request) => {
      const id = quizEdited(request);
      if (id && !edited.includes(id)) edited.push(id);
    });
    const editor = await openEmptyLine(page);
    const pasteRef = async (materialId: string) => {
      const fragment = await page.evaluate(
        (json) => btoa(encodeURIComponent(json)),
        JSON.stringify([
          {
            children: [{ text: '' }],
            id: 'block-own',
            materialId,
            refKind: 'quiz',
            type: 'material_ref',
          },
        ])
      );
      await paste(editor, {
        'application/x-slate-fragment': fragment,
        'text/html': `<div data-slate-fragment="${fragment}">Quiz</div>`,
        'text/plain': 'Quiz',
      });
    };
    const quizzes = editor
      .locator('.slate-material_ref')
      .getByRole('button', { name: m.quiz_add_question() });

    // From another note first: the block edits the note's own copy.
    await pasteRef('mat_embed_bio_note_quiz');
    await expect(quizzes).toHaveCount(1, { timeout: 20_000 });
    await expect
      .poll(() => edited.filter((id) => id !== 'mat_embed_bio_note_quiz'))
      .toHaveLength(1);
    const own = edited.find((id) => id !== 'mat_embed_bio_note_quiz')!;

    await clickTextEnd(
      editor.getByText(EDITOR_NOTE.firstParagraph, { exact: true })
    );
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await pasteRef(own);
    // A block's editor mounts near the view, and each quiz is long: each is
    // brought into view.
    const blocks = editor.locator('.slate-material_ref');
    await expect(blocks).toHaveCount(2);
    for (const block of await blocks.all()) {
      await block.scrollIntoViewIfNeeded();
      await expect(
        block.getByRole('button', { name: m.quiz_add_question() })
      ).toBeVisible({ timeout: 20_000 });
    }
    // The second block edits a second copy, neither the original nor own.
    await expect
      .poll(() =>
        edited.filter((id) => id !== 'mat_embed_bio_note_quiz' && id !== own)
      )
      .toHaveLength(1);
  });

  // With the caret on a quiz block, pasted blocks go in right after it
  // instead of being dropped, and each pasted quiz block gets its own copy.
  test('puts blocks pasted onto a selected quiz block right after it', async ({
    page,
  }) => {
    const edited: string[] = [];
    page.on('request', (request) => {
      const id = quizEdited(request);
      if (id && !edited.includes(id)) edited.push(id);
    });
    const editor = await openEmptyLine(page);
    const pasteRefs = async (ids: string[]) => {
      const fragment = await page.evaluate(
        (json) => btoa(encodeURIComponent(json)),
        JSON.stringify(
          ids.map((id) => ({
            children: [{ text: '' }],
            id,
            materialId: 'mat_embed_bio_note_quiz',
            refKind: 'quiz',
            type: 'material_ref',
          }))
        )
      );
      await paste(editor, {
        'application/x-slate-fragment': fragment,
        'text/html': `<div data-slate-fragment="${fragment}">Quiz</div>`,
        'text/plain': 'Quiz',
      });
    };
    const blocks = editor.locator('.slate-material_ref');
    const quizzes = blocks.getByRole('button', { name: m.quiz_add_question() });
    await pasteRefs(['block-held']);
    await expect(quizzes).toHaveCount(1, { timeout: 20_000 });

    // The caret goes onto the block from the line the paste left it on. (A
    // click on the block opens its question card, Epo 2026-11-15.)
    await page.keyboard.press('ArrowUp');
    await pasteRefs(['block-one', 'block-two']);
    await expect(quizzes).toHaveCount(3, { timeout: 20_000 });
    const top = async (index: number) =>
      (await blocks.nth(index).boundingBox())!.y;
    const held = (await blocks.first().boundingBox())!.y;
    expect(await top(1)).toBeGreaterThan(held);
    expect(await top(2)).toBeGreaterThan(await top(1));
    // Three copies of the other note's quiz, one per block.
    await expect
      .poll(() => edited.filter((id) => id !== 'mat_embed_bio_note_quiz'))
      .toHaveLength(3);
  });
});

const MATRIX = {
  'text/html': String.raw`<mjx-container class="MathJax" display="true"><mjx-math data-latex="\begin{array}{*{20}{r}}1&amp;2\\3&amp;4\end{array}"><mjx-mn data-latex="1">1</mjx-mn></mjx-math></mjx-container><br class="Apple-interchange-newline">`,
  'text/plain': '1 2 3 4',
};

test('a MathJax matrix pastes as an editable note display', async ({
  page,
}) => {
  const editor = await openEmptyLine(page);
  await paste(editor, MATRIX);
  const field = editor.locator('math-field:not([read-only])');
  await expect(field).toBeVisible({ timeout: 15_000 });
  await field.press('ControlOrMeta+A');
  await paste(field, {
    'text/html':
      '<span class="katex"><math><annotation encoding="application/x-tex">x^2</annotation></math></span>',
    'text/plain': 'x2',
  });
  await expect(field).toHaveJSProperty('value', 'x^2');
  await field.press('ControlOrMeta+A');
  await paste(field, MATRIX);
  await field.press('Enter');
  await expect(
    editor
      .locator('[data-math-preview][data-display][data-tex*="array"] .ML__base')
      .first()
  ).toBeVisible({ timeout: 15_000 });
});

test('a MathJax matrix pastes inline at an answer caret', async ({ page }) => {
  await page.goto('/share/quizzes/qz_shared.mswSignature0000');
  await expect(page.locator('html')).toHaveAttribute('data-hydrated', '', {
    timeout: 30_000,
  });
  const editor = page
    .locator('[data-question-id="q14"]')
    .getByRole('textbox', { name: m.question_ui_text_and_formulas() });
  await editor.click();
  await page.keyboard.type('Here: ');
  await paste(editor, MATRIX);
  await page.keyboard.type(' done');
  await expect(
    editor
      .locator(
        '[data-math-preview][data-tex*="array"]:not([data-display]) .ML__base'
      )
      .first()
  ).toBeVisible({ timeout: 15_000 });
  await expect(editor).toContainText('done');
});

test('a MathJax matrix pastes on the canvas', async ({ page }) => {
  await page.goto('/dev/drawing');
  const host = page.locator('.capy-board editor-host');
  await expect(host).toBeVisible({ timeout: 30_000 });
  await host.click({ position: { x: 120, y: 120 } });
  await paste(host, MATRIX);
  await expect(page.locator('affine-latex-node .katex').first()).toBeVisible({
    timeout: 15_000,
  });
});

test('a MathJax matrix pastes in a question editor', async ({ page }) => {
  await page.goto('/qb/mensuration/bank-quadratic?mode=edit');
  await expect(
    page.locator('[data-math-preview] .ML__base').first()
  ).toBeVisible({ timeout: 30_000 });
  await page
    .getByRole('button', { exact: true, name: m.question_ui_edit_question() })
    .press('Enter');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^A rectangle has area/ }).click();
  const editor = dialog.getByRole('textbox', {
    name: m.question_ui_text_and_formulas(),
  });
  await editor.press('ControlOrMeta+End');
  await paste(editor, MATRIX);
  const field = editor.locator('math-field:not([read-only])');
  await expect(field).toBeVisible({ timeout: 15_000 });
  await field.press('Enter');
  await expect(
    editor
      .locator('[data-math-preview][data-display][data-tex*="array"] .ML__base')
      .first()
  ).toBeVisible({ timeout: 15_000 });
});
