import { EMBED_CATALOG } from '@/api/embeds.generated';
import {
  filmNode,
  htmlEmbedNode,
  mermaidNode,
} from '@/features/materials/document';
import type { TableViewElement } from '@/features/notes/tableView/model';
import type { Question, QuestionAnswer } from '@/features/questions/types';
import { biologyQuizQuestions, surfaceAreaGraph } from '../biologyQuiz';
import glycine from '../fixtures/glycine.json';
import {
  NEAR_LIMIT_CAPTION,
  nearLimitCards,
  nearLimitChart,
  nearLimitFlowchart,
  nearLimitGraph,
  nearLimitHtml,
  nearLimitPlot,
  nearLimitQuestions,
} from '../nearLimits';
import {
  bullet,
  callout,
  codeBlock,
  columns,
  embeddedFlashcards,
  embeddedQuiz,
  equation,
  figure,
  heading,
  hr,
  image,
  inlineEquation,
  link,
  mention,
  numbered,
  p,
  quote,
  type SeedNote,
  table,
  text,
  toc,
  todo,
  youtube,
} from './helpers';

/** A one-part question with a short worked solution. */
function cellQuestion(
  id: string,
  prompt: string,
  answer: QuestionAnswer,
  solution: string
): Question {
  return {
    id,
    labels: 'letters',
    layout: 'paper',
    parts: [
      {
        answer,
        blocks: [{ text: prompt, type: 'text' }],
        id: `${id}:part`,
        marks: 1,
        solution: [{ text: solution, type: 'text' }],
      },
    ],
    stem: [],
  };
}

/** Biology 101 — showcase headings, marks, lists, callouts, media, study blocks. */
/** The table view mock's "Revision tracker" (Epo 2026-11-12, artboard Main):
 * typed columns, a Table view sorted by its review date and a Kanban. */
function revisionTracker(id: string): TableViewElement {
  const row = (
    rowId: string,
    topic: string,
    status: string,
    mark: number | undefined,
    review: string,
    done: boolean
  ) => ({
    c_done: done,
    c_review: review,
    c_status: status,
    c_title: topic,
    ...(mark === undefined ? {} : { c_mark: mark }),
    id: rowId,
  });
  return {
    block: {
      columns: [
        { id: 'c_title', kind: 'title', name: 'Topic' },
        {
          id: 'c_status',
          kind: 'select',
          name: 'Status',
          options: [
            { color: 'gray', id: 'o_1', name: 'Not yet' },
            { color: 'orange', id: 'o_2', name: 'Revising' },
            { color: 'green', id: 'o_3', name: 'Done' },
          ],
        },
        { id: 'c_mark', kind: 'number', name: 'Mark' },
        { id: 'c_review', kind: 'date', name: 'Review on' },
        { id: 'c_done', kind: 'checkbox', name: 'Done' },
      ],
      rows: [
        row('r_1', 'Krebs cycle', 'o_2', 6, '2026-11-10', false),
        row('r_2', 'Glycolysis', 'o_3', 9, '2026-11-12', true),
        row(
          'r_3',
          'Electron transport chain',
          'o_1',
          undefined,
          '2026-11-09',
          false
        ),
        row('r_4', 'Anaerobic pathways', 'o_2', 7, '2026-11-14', false),
      ],
      title: 'Revision tracker',
      views: [
        {
          id: 'v_1',
          kind: 'table',
          name: 'Table',
          sort: { columnId: 'c_review', dir: 'asc' },
        },
        { groupBy: 'c_status', id: 'v_2', kind: 'kanban', name: 'Kanban' },
      ],
    },
    children: [{ text: '' }],
    id,
    type: 'table_view',
  };
}

export const bioNotes: SeedNote[] = [
  {
    daysAgo: 0,
    id: 'mat_note_1',
    title: 'Lecture notes — the cell',
    topicId: 'ch_1',
    value: [
      heading(1, 'Lecture notes — the cell'),
      toc(),
      p([
        text('The '),
        text('cell', { bold: true }),
        text(
          ' is the basic unit of life. Today we covered structure, transport, and energy — see '
        ),
        link(
          'Khan Academy: cells',
          'https://www.khanacademy.org/science/biology'
        ),
        text(' for a refresher. Ping '),
        mention('Kate Malone'),
        text(' if your lab group still needs a partner.'),
      ]),
      callout(
        [
          text('Exam tip: '),
          text('mitochondria', { highlight: true }),
          text(
            ' come up on nearly every quiz — know ATP yield and where the Krebs cycle happens.'
          ),
        ],
        'warning'
      ),
      heading(2, 'Prokaryotes vs eukaryotes'),
      bullet('Prokaryotes lack a membrane-bound nucleus'),
      bullet('Eukaryotes have organelles (nucleus, mitochondria, ER, Golgi)'),
      bullet([
        text('Both have '),
        text('ribosomes', { italic: true }),
        text(' for protein synthesis'),
      ]),
      quote(
        'Remember: mitochondria is the powerhouse of the cell — but also an endosymbiont with its own DNA.'
      ),
      embeddedQuiz('mat_note_1', 'mat_embed_bio_note_cell_types', {
        questions: [
          cellQuestion(
            'cell_types_1',
            'Which of these is found in prokaryotic cells?',
            {
              correct: [2],
              options: [
                'Nucleus',
                'Mitochondria',
                'Ribosomes',
                'Golgi apparatus',
              ],
              type: 'mcq',
            },
            'Ribosomes are in every cell. The other three are membrane-bound organelles, which only eukaryotes have.'
          ),
          cellQuestion(
            'cell_types_2',
            'Bacteria are eukaryotes.',
            { correct: false, type: 'boolean' },
            'False. Bacteria are prokaryotes: their DNA sits in the cytoplasm, not in a nucleus.'
          ),
          cellQuestion(
            'cell_types_3',
            'Mitochondria carry their own (1) ______, a clue that they were once free-living bacteria.',
            { accepted: [['DNA']], type: 'gaps' },
            'This is the endosymbiont theory: mitochondria also divide on their own and have bacteria-like ribosomes.'
          ),
        ],
      }),
      heading(2, 'What to revise'),
      revisionTracker('tv_bio_note_1'),
      p(
        'Glycolysis happens in the cytoplasm; the rest happen in the mitochondria.'
      ),
      heading(2, 'Lab checklist'),
      todo('Sketch a labeled eukaryotic cell', true),
      todo('Compare osmosis vs diffusion in the worksheet'),
      todo('Watch the membrane transport clip below'),
      youtube('URUJD5NEXC8'),
      hr(),
      heading(2, 'Organelle overview'),
      table(
        ['Organelle', 'Function', 'Analogy'],
        [
          ['Nucleus', 'Stores DNA; controls the cell', 'City hall'],
          ['Mitochondria', 'ATP via respiration', 'Power plant'],
          ['Ribosome', 'Protein synthesis', 'Factory'],
          ['Golgi', 'Packaging & shipping', 'Post office'],
        ]
      ),
      embeddedFlashcards('mat_note_1', 'mat_embed_bio_note_organelles', [
        {
          back: 'Stores DNA and controls the cell',
          front: 'Nucleus',
          id: 'fc_bio_organelle_1',
        },
        {
          back: 'Makes ATP through aerobic respiration',
          front: 'Mitochondria',
          id: 'fc_bio_organelle_2',
        },
        {
          back: 'Builds proteins from mRNA',
          front: 'Ribosome',
          id: 'fc_bio_organelle_3',
        },
        {
          back: 'Modifies, packages and ships proteins',
          front: 'Golgi apparatus',
          id: 'fc_bio_organelle_4',
        },
      ]),
      heading(3, 'Quick model'),
      mermaidNode(
        'flowchart LR\n  DNA --> Transcription\n  Transcription --> mRNA\n  mRNA --> Translation\n  Translation --> Protein',
        'Central dogma at a glance',
        'mermaid_bio_central'
      ),
      heading(3, 'Interactive films'),
      { ...filmNode('f_bio_film_trefoil'), width: '85%' },
      {
        ...filmNode('f_bio_film_live_fractals'),
        hideControls: true,
        transparent: true,
        width: '85%',
      },
      { ...filmNode('f_bio_film_shapes_video'), width: '75%' },
      heading(2, 'Self-check'),
      embeddedQuiz('mat_note_1', 'mat_embed_bio_note_quiz', {
        questions: structuredClone(biologyQuizQuestions),
      }),
      embeddedFlashcards('mat_note_1', 'mat_embed_bio_note_cards', [
        {
          back: 'Diffusion of water across a semi-permeable membrane',
          front: 'What is osmosis?',
          id: 'fc_bio_note_1',
        },
        {
          back: 'Phospholipid bilayer with embedded proteins',
          front: 'What is the basic structure of the cell membrane?',
          id: 'fc_bio_note_2',
        },
      ]),
    ],
    workspaceId: 'ws_bio',
    workspaceName: 'Biology 101',
  },
  {
    daysAgo: 2,
    id: 'mat_note_bio_transport',
    title: 'Membranes & transport cheatsheet',
    topicId: 'ch_2',
    value: [
      heading(1, 'Membranes & transport'),
      p([
        text('Focus: how materials cross the '),
        text('phospholipid bilayer', { underline: true }),
        text('.'),
      ]),
      columns(
        ['50%', '50%'],
        [
          p([
            text('Passive', { bold: true, color: '#15803d' }),
            text(' — no ATP. Diffusion, osmosis, facilitated diffusion.'),
          ]),
          p([
            text('Active', { bold: true, color: '#b91c1c' }),
            text(' — requires ATP. Pumps, endocytosis, exocytosis.'),
          ]),
        ]
      ),
      callout(
        'Hypotonic → water in (cell swells). Hypertonic → water out (cell shrinks).',
        'info'
      ),
      heading(2, 'Practice prompts'),
      numbered('Explain why distilled water can lyse animal cells'),
      numbered('Contrast channel proteins vs carrier proteins'),
      numbered([
        text('Derive why '),
        text('ΔG', { code: true }),
        text(' for passive transport is favorable down a gradient'),
      ]),
      codeBlock(
        [
          '# Pseudo-rate for simple diffusion',
          'flux ≈ P * A * (C_out - C_in)',
          '# P = permeability, A = surface area',
        ],
        'python'
      ),
      p([
        text('Crossed-out from last draft: '),
        text('“protein pumps never use ATP”', { strikethrough: true }),
        text(' — that was wrong.'),
      ]),
    ],
    workspaceId: 'ws_bio',
    workspaceName: 'Biology 101',
  },
  {
    daysAgo: 0,
    id: 'mat_note_bio_feature_matrix',
    title: 'Editor feature matrix (all blocks)',
    topicId: null,
    value: [
      heading(1, 'Editor feature matrix'),
      toc(),
      p(
        'This note intentionally exercises every Plate feature except uploaded audio and file nodes.'
      ),

      heading(2, 'Headings'),
      heading(3, 'Heading 3'),
      heading(4, 'Heading 4'),
      heading(5, 'Heading 5'),
      heading(6, 'Heading 6'),

      heading(2, 'Text marks & styles'),
      p([
        text('plain · '),
        text('bold', { bold: true }),
        text(' · '),
        text('italic', { italic: true }),
        text(' · '),
        text('underline', { underline: true }),
        text(' · '),
        text('strike', { strikethrough: true }),
        text(' · '),
        text('inline code', { code: true }),
        text(' · '),
        text('Ctrl', { kbd: true }),
        text('+'),
        text('B', { kbd: true }),
        text(' · '),
        text('highlight', { highlight: true }),
        text(' · H'),
        text('2', { subscript: true }),
        text('O · E=mc'),
        text('2', { superscript: true }),
      ]),
      p([
        text('colored', { color: '#dc2626' }),
        text(' · '),
        text('tinted', { backgroundColor: '#6d28d9', color: '#ede9fe' }),
        text(' · '),
        text('larger', { fontSize: '24px' }),
        text(' · '),
        text('serif sample', { fontFamily: 'Georgia, serif' }),
      ]),
      p([
        text('Inline link: '),
        link(
          'OpenStax Biology',
          'https://openstax.org/details/books/biology-2e'
        ),
        text(' · mention '),
        mention('Kate Malone'),
        text(' · inline math '),
        inlineEquation('\\Delta G = \\Delta H - T\\Delta S'),
        text('.'),
      ]),

      heading(2, 'Alignment'),
      p('Left-aligned paragraph (default).', { align: 'left' }),
      p('Center-aligned paragraph.', { align: 'center' }),
      p('Right-aligned paragraph.', { align: 'right' }),
      p(
        'Justify-aligned paragraph: membranes separate compartments so gradients can do work across the bilayer.',
        { align: 'justify' }
      ),

      heading(2, 'Lists'),
      bullet('Bulleted item — organelles'),
      bullet('Bulleted item — membranes'),
      numbered('Numbered step — isolate the variable'),
      numbered('Numbered step — apply the model'),
      todo('Todo checked — skim the matrix', true),
      todo('Todo open — try each toolbar control'),

      heading(2, 'Quote & divider'),
      quote(
        '“Nothing in biology makes sense except in the light of evolution.” — Theodosius Dobzhansky'
      ),
      hr(),

      heading(2, 'Callout variants'),
      callout('Info callout — background reading is linked above.', 'info'),
      callout('Tip callout — sketch the particles before explaining.', 'tip'),
      callout(
        'Success callout — you covered every non-media block.',
        'success'
      ),
      callout('Warning callout — osmolarity units trip people up.', 'warning'),
      callout(
        'Danger callout — do not confuse lysis with crenation.',
        'danger'
      ),

      heading(2, 'Code block'),
      codeBlock(
        [
          'from dataclasses import dataclass',
          '',
          '# Rough aerobic yield per glucose molecule',
          'ATP_PER_GLUCOSE = 30',
          '',
          '@dataclass',
          'class Cell:',
          '    name: str',
          '    aerobic: bool = True',
          '',
          '    def atp_yield(self, glucose_mol: float) -> float:',
          '        """Rough aerobic yield (~30-32 ATP / glucose)."""',
          '        if not self.aerobic:',
          '            return glucose_mol * 2',
          '        return max(0.0, glucose_mol * ATP_PER_GLUCOSE)',
          '',
          'print(Cell("muscle").atp_yield(1.5), len([None, False]))',
        ],
        'python'
      ),

      heading(2, 'Table'),
      table(
        ['Process', 'Location', 'ATP net'],
        [
          ['Glycolysis', 'Cytosol', '2'],
          ['Krebs cycle', 'Mitochondrial matrix', '2'],
          ['ETC / oxidative phosphorylation', 'Inner membrane', '~28'],
        ]
      ),

      heading(2, 'Table view'),
      revisionTracker('tv_bio_feature_matrix'),

      heading(2, 'Columns'),
      columns(
        ['50%', '50%'],
        [
          p([text('Two-column left', { bold: true }), text(' — structure.')]),
          p([text('Two-column right', { bold: true }), text(' — function.')]),
        ]
      ),
      columns(
        ['33.333%', '33.333%', '33.334%'],
        ['Prokaryote', 'Eukaryote animal', 'Eukaryote plant']
      ),
      columns(
        ['66.667%', '33.333%'],
        [
          p('Wide column: endosymbiotic origin of mitochondria.'),
          p('Narrow: DNA circular.'),
        ]
      ),

      heading(2, 'Block equation'),
      equation(
        '\\mathrm{C_6H_{12}O_6} + 6\\,\\mathrm{O_2} \\rightarrow 6\\,\\mathrm{CO_2} + 6\\,\\mathrm{H_2O} + \\text{ATP}'
      ),

      heading(2, 'Image'),
      image(
        'asset_mock_cell_diagram',
        'animal-cell.svg',
        'Animal cell: nucleus, mitochondria and ribosomes'
      ),

      heading(2, '3D molecule'),
      {
        ...image('asset_mock_glycine', 'glycine.webp', 'Glycine (C₂H₅NO₂)'),
        contentType: 'image/webp',
        model3d: JSON.stringify(glycine),
      },

      heading(2, 'YouTube embed'),
      youtube('URUJD5NEXC8'),

      heading(2, 'Mermaid diagram'),
      mermaidNode(
        'flowchart TB\n  Glucose --> Glycolysis\n  Glycolysis --> Pyruvate\n  Pyruvate --> Krebs\n  Krebs --> ETC\n  ETC --> ATP',
        'Respiration overview',
        'mermaid_bio_feature_matrix'
      ),

      heading(2, 'Chart'),
      figure('chart_bio_feature_matrix', {
        kind: 'bar',
        labels: ['Glycolysis', 'Krebs cycle', 'Oxidative phosphorylation'],
        series: [{ name: 'Net ATP', values: [2, 2, 28] }],
        title: 'ATP yield per glucose by stage (ATP)',
        type: 'chart',
        yTitle: 'ATP per glucose',
      }),

      heading(2, 'Graph'),
      figure('graph_bio_feature_matrix', structuredClone(surfaceAreaGraph)),

      heading(2, 'Interactive HTML embed'),
      htmlEmbedNode(
        [
          '<label for="c">Outside solute concentration (mM): <output id="v">300</output></label>',
          '<input id="c" type="range" min="100" max="500" step="10" value="300" style="width:100%">',
          '<p id="r">Isotonic: no net water movement.</p>',
          '<script>',
          "const c = document.getElementById('c');",
          'c.oninput = () => {',
          '  const x = Number(c.value);',
          "  document.getElementById('v').textContent = x;",
          "  document.getElementById('r').textContent =",
          "    x < 290 ? 'Hypotonic: water enters, the cell swells and may lyse.'",
          "    : x > 310 ? 'Hypertonic: water leaves, the cell shrinks (crenation).'",
          "    : 'Isotonic: no net water movement.';",
          '};',
          '</script>',
        ].join('\n'),
        'Osmosis slider',
        'html_bio_feature_matrix'
      ),

      heading(2, 'Quiz block'),
      embeddedQuiz('mat_note_bio_feature_matrix', 'mat_embed_bio_matrix_quiz', {
        questions: structuredClone(biologyQuizQuestions),
      }),

      heading(2, 'Flashcards block'),
      embeddedFlashcards(
        'mat_note_bio_feature_matrix',
        'mat_embed_bio_matrix_cards',
        [
          {
            back: 'Adenosine triphosphate — cellular energy currency',
            front: 'What does ATP stand for?',
            id: 'fc_bio_matrix_1',
          },
          {
            back: 'Diffusion of water across a semi-permeable membrane',
            front: 'Define osmosis',
            id: 'fc_bio_matrix_2',
          },
        ]
      ),

      p([
        text('End of matrix. Media uploads ('),
        text('audio', { code: true }),
        text(' / '),
        text('file', { code: true }),
        text(') are omitted on purpose.'),
      ]),
    ],
    workspaceId: 'ws_bio',
    workspaceName: 'Biology 101',
  },
  // The starter note a new workspace will get from the template workspace
  // (human/miscellaneous.md 2026-10-26), seeded here until that exists.
  {
    daysAgo: 1,
    id: 'mat_note_bio_welcome',
    title: 'Welcome to Capy Notebook',
    topicId: null,
    // As the server's starter note: its name is its title, not a heading.
    value: [
      p(
        'This is a note: write in it like any document, and add study blocks that turn what you read into practice.'
      ),
      heading(2, 'What a note can hold'),
      bullet([
        text('Text, lists, tables, equations and diagrams from the '),
        text('+', { kbd: true }),
        text(' menu'),
      ]),
      bullet([
        text('Quizzes and flashcards from the '),
        text('Study', { bold: true }),
        text(' button in the toolbar'),
      ]),
      bullet('Comments for your study group, right next to the text'),
      callout(
        'Try it: answer the quiz below, then flip the cards. Everything you get wrong comes back in your next review.',
        'info'
      ),
      heading(2, 'Try a quiz'),
      embeddedQuiz('mat_note_bio_welcome', 'mat_embed_bio_welcome_quiz', {
        questions: [
          cellQuestion(
            'welcome_1',
            'Which way of revising helps you remember the most a week later?',
            {
              correct: [2],
              options: [
                'Rereading your notes',
                'Highlighting key sentences',
                'Testing yourself without looking',
                'Copying the summary out again',
              ],
              type: 'mcq',
            },
            'Recalling an answer from memory (retrieval practice) strengthens it far more than reading it again.'
          ),
          cellQuestion(
            'welcome_2',
            'Spreading reviews over several days works better than one long session the night before.',
            { correct: true, type: 'boolean' },
            'True. This is the spacing effect: each review after a gap makes the memory last longer.'
          ),
          cellQuestion(
            'welcome_3',
            'Explaining an idea in your own words, as if (1) ______ someone, shows you what you have not understood yet.',
            { accepted: [['teaching', 'to teach']], type: 'gaps' },
            'Teaching it, even to an imaginary student, makes the gaps in your understanding obvious.'
          ),
        ],
      }),
      heading(2, 'Flip some cards'),
      embeddedFlashcards(
        'mat_note_bio_welcome',
        'mat_embed_bio_welcome_cards',
        [
          {
            back: 'Recalling information from memory instead of rereading it',
            front: 'Retrieval practice',
            id: 'fc_bio_welcome_1',
          },
          {
            back: 'Reviewing over spaced-out days so each memory lasts longer',
            front: 'Spaced repetition',
            id: 'fc_bio_welcome_2',
          },
          {
            back: 'Mixing different topics in one session instead of one at a time',
            front: 'Interleaving',
            id: 'fc_bio_welcome_3',
          },
        ]
      ),
    ],
    workspaceId: 'ws_bio',
    workspaceName: 'Biology 101',
  },
];

/* Every embed at its limits (mocks/nearLimits.ts), together and one per file.
 * db.ts seeds these with the dedicated diagram, mindmap, quiz and set. */
export const bioNearLimitNotes: Pick<SeedNote, 'id' | 'title' | 'value'>[] = [
  nearLimitNote('mat_note_bio_near_limits', 'Near-limit embeds', [
    heading(2, 'Mermaid diagram'),
    mermaidNode(nearLimitFlowchart(), NEAR_LIMIT_CAPTION, 'mermaid_bio_near'),
    heading(2, 'Chart'),
    figure('chart_bio_near', nearLimitChart()),
    heading(2, 'Plot'),
    figure('plot_bio_near', nearLimitPlot()),
    heading(2, 'Graph'),
    figure('graph_bio_near', nearLimitGraph()),
    heading(2, 'Interactive HTML embed'),
    htmlEmbedNode(nearLimitHtml(), NEAR_LIMIT_CAPTION, 'html_bio_near'),
    heading(2, 'Quiz block'),
    embeddedQuiz('mat_note_bio_near_limits', 'mat_embed_bio_near_quiz', {
      questions: nearLimitQuestions('near_note'),
    }),
    heading(2, 'Flashcards block'),
    embeddedFlashcards(
      'mat_note_bio_near_limits',
      'mat_embed_bio_near_cards',
      nearLimitCards('fc_near_note')
    ),
  ]),
  nearLimitNote('mat_note_bio_near_chart', 'Near-limit chart', [
    figure('chart_bio_near_file', nearLimitChart()),
  ]),
  nearLimitNote('mat_note_bio_near_plot', 'Near-limit plot', [
    figure('plot_bio_near_file', nearLimitPlot()),
  ]),
  nearLimitNote('mat_note_bio_near_graph', 'Near-limit graph', [
    figure('graph_bio_near_file', nearLimitGraph()),
  ]),
  // HTML_EMBED_MAX_COUNT blocks, each just under the byte cap.
  nearLimitNote(
    'mat_note_bio_near_html',
    'Near-limit interactive blocks',
    Array.from({ length: EMBED_CATALOG.limits.HTML_EMBED_MAX_COUNT }, (_, i) =>
      htmlEmbedNode(nearLimitHtml(i), NEAR_LIMIT_CAPTION, `html_bio_near_${i}`)
    )
  ),
];

function nearLimitNote(id: string, title: string, value: SeedNote['value']) {
  return { id, title, value: [heading(1, title), ...value] };
}
