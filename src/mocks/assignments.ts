import { HttpResponse, http } from 'msw';
import type {
  Assignment,
  AssignmentAnswerRow,
  AssignmentAttempt,
  AssignmentFormReq,
  AssignmentGradedQuestion,
  AssignmentList,
  AssignmentMark,
  AssignmentMemberRow,
  AssignmentPartReport,
  AssignmentQuestionReport,
  AssignmentReport,
  MarkedDrawing,
  MaterialRef,
  PaperFile,
  PaperFileReq,
  Submission,
  SubmittedPaper,
  TodoDonePage,
  TodoList,
  TodoWorkspace,
  WorkspaceActivity,
} from '@/api/types';
import { fromBase64, toBase64 } from '@/features/blocksuite/base64';
import { SAVED, withElements } from '@/features/blocksuite/boardFixture';
import {
  type BoardJson,
  boardFromJson,
  boardToJson,
} from '@/features/blocksuite/boardJson';
import { drawBoardPreview } from '@/features/blocksuite/boardPreview';
import { encodeStrokePoints } from '@/features/blocksuite/strokePoints';
import {
  createMaterialDocument,
  quizNode,
} from '@/features/materials/document';
import {
  modelMarked,
  type Question,
  type QuestionPart,
} from '@/features/questions/types';
import { isCodingSubmission } from '@/features/quizzes/coding/submission';
import {
  answerId,
  drawingParts,
  partAnswer,
} from '@/features/quizzes/drawing/canvasParts';
import type { Answers } from '@/features/quizzes/grade';
import essayDocxURL from '../../e2e/fixtures/files/basic/lesson.docx?url';
import {
  codingInputs,
  gradeClosedPart,
  learnerView,
  reviewPart,
} from './answerKeys';
import { surfaceAreaGraph } from './biologyQuiz';
import * as db from './db';
import { mockBoardAssets } from './editorAssets';
import { paperPdf } from './extraction';
import { mockWorkspaceMembers } from './workspaceMembers';

/* Assignments on mocked data: the class on the boards (W1, W3, G3, G3m, A3),
   seeded on first use. Who is asking comes from the handler set: the default
   handlers answer as the workspace's owner, and the Member scenario as a viewer
   given every "All members" assignment. Open answers wait for the owner, as on
   the server: nothing here marks them. */

type Viewer = 'owner' | 'member';
type Row = {
  id: string;
  workspaceId: string;
  /** Topics beyond its quiz's or files', to show a row with several. */
  moreTopicIds?: string[];
  kind: 'marked' | 'unmarked';
  title: string;
  quizId?: string;
  questions?: Question[];
  dueAt?: string;
  postedAt: string;
  closedAt?: string;
  /** Stamped by its first hand close; never cleared (migration 0202). */
  billedAt?: string;
  releasedAt?: string;
  /** Its quiz was saved after the last publish. */
  quizChanged?: true;
  timeLimitMin?: number;
  attempts: number;
  noLate: boolean;
  latePenaltyPct: number;
  assignAll: boolean;
  assignees: string[];
  draft: boolean;
  marking: AssignmentFormReq['marking'];
  showAnswers: AssignmentFormReq['showAnswers'];
  showGrades: AssignmentFormReq['showGrades'];
  gradesReleasedAt?: string;
  shuffle: boolean;
  allowUploads: boolean;
  /** Answered by upload only (Epo 2026-11-19). */
  uploadOnly: boolean;
  files: { fileId?: string; materialId?: string }[];
  /** A class's Assignment graded out of this many (Epo 2026-11-14). */
  points?: number;
  /** A graded quiz whose question paper is its one file (Epo 2026-11-20). */
  paperFile?: boolean;
};
type Attempt = {
  id: string;
  assignmentId: string;
  userId: string;
  startedAt: string;
  deadlineAt?: string;
  submittedAt?: string;
  autoSubmitted: boolean;
  answers: Answers;
  graded: AssignmentGradedQuestion[];
  /** Answered on paper (S5): its state and files. */
  paper?: 'upload' | 'reading' | 'read';
  paperFiles?: PaperFile[];
  /** Staff deleted its files from Submission files. */
  filesDeleted?: boolean;
};

/** A paper file's bytes, as links read them. */
const paperUrls = new Map<string, string>();
// A Word submission's PDF copy staff stored (C1), as the links' preview.
const markedCopies = new Map<string, string>();
/** As the server signs read links (`B2_LINK_TTL`, 5 minutes). */
const LINK_TTL_MS = 5 * 60_000;

/** A handwritten page, drawn: a seeded paper's one image, as a blob URL, which
 * a new tab opens as the real signed link would (a data: URL it refuses). */
let scanUrl: string | undefined;
const scan = () => {
  scanUrl ??= URL.createObjectURL(
    new Blob(
      [
        '<svg xmlns="http://www.w3.org/2000/svg" width="620" height="877"><rect width="620" height="877" fill="#f7f5ef"/>' +
          Array.from(
            { length: 24 },
            (_, i) =>
              `<line x1="30" x2="590" y1="${80 + i * 32}" y2="${80 + i * 32}" stroke="#c7d3e6"/>`
          ).join('') +
          '<g font-family="Bradley Hand, cursive" font-size="22" fill="#24306b"><text x="40" y="70">Name: Ben Lee</text><text x="40" y="134">1  B</text><text x="40" y="198">3  Water goes in by osmosis through the</text><text x="70" y="230">partially permeable membrane.</text></g></svg>',
      ],
      { type: 'image/svg+xml' }
    )
  );
  return scanUrl;
};

/** Upload file's files (the source upload with attemptId): a running paper's. */
export function addPaperFile(
  attemptId: string,
  name: string,
  kind: string,
  bytes: Blob
) {
  const attempt = attempts.get(attemptId);
  if (attempt?.paper !== 'upload' || attempt.submittedAt) return null;
  const file: PaperFile = {
    id: newId('f'),
    kind,
    marked: false,
    name,
    revision: 1,
    sizeBytes: bytes.size,
    status: 'ready',
  };
  paperUrls.set(file.id, URL.createObjectURL(bytes));
  attempt.paperFiles = [...(attempt.paperFiles ?? []), file];
  return file;
}

/** Hand-ins (S3, T2): each member's files on an unmarked assignment that
 * takes them. */
const handIns = new Map<string, Map<string, PaperFile[]>>();

const handInOf = (assignmentId: string, userId: string) =>
  handIns.get(assignmentId)?.get(userId) ?? [];
/** `${assignmentId}:${userId}` of hand-ins staff deleted. */
const deletedHandIns = new Set<string>();

const setHandIn = (
  assignmentId: string,
  userId: string,
  files: PaperFile[]
) => {
  const byUser = handIns.get(assignmentId) ?? new Map<string, PaperFile[]>();
  byUser.set(userId, files);
  handIns.set(assignmentId, byUser);
};

/** Takes the viewer's changes: taking files, not handed in, not closed. */
const handInOpen = (assignmentId: string) => {
  const row = rows.get(assignmentId);
  return (
    !!row?.allowUploads &&
    row.kind === 'unmarked' &&
    !isClosed(row) &&
    !done.get(assignmentId)?.has(db.user.id)
  );
};

/** Add files's files (the source upload with handInId). */
export function addHandInFile(
  assignmentId: string,
  name: string,
  kind: string,
  bytes: Blob
) {
  seed();
  if (!handInOpen(assignmentId)) return null;
  const file: PaperFile = {
    id: newId('f'),
    kind,
    marked: false,
    name,
    revision: 1,
    sizeBytes: bytes.size,
    status: 'ready',
  };
  paperUrls.set(file.id, URL.createObjectURL(bytes));
  setHandIn(assignmentId, db.user.id, [
    ...handInOf(assignmentId, db.user.id),
    file,
  ]);
  return file;
}

/** Drawings a Done or a practice check stored, by id: their boards. */
const mockDrawings = new Map<string, string>();
/** Each stored drawing's pictures, as Done sent them. */
const mockDrawingPictures = new Map<
  string,
  { data: string; sourceId: string }[]
>();
/** Each stored drawing's own picture, its marking image, as a link. */
const mockDrawingImages = new Map<string, string>();

/** A picture's type from the start of its base64, as the bucket would serve it. */
const pictureType = (data: string) =>
  data.startsWith('iVBOR')
    ? 'image/png'
    : data.startsWith('/9j/')
      ? 'image/jpeg'
      : data.startsWith('R0lG')
        ? 'image/gif'
        : 'image/webp';

/** Keeps a drawing as Done or a check sends it (its board as board JSON, its
 * image and pictures base64) and answers its id, the part's answer being
 * {drawing: id}. */
export function keepMockDrawing(
  partId: string,
  board: BoardJson,
  image: string,
  pictures: { data: string; sourceId: string }[] = []
) {
  const id = `dr_${partId}_${Date.now()}`;
  mockDrawings.set(id, toBase64(boardFromJson(board)));
  mockDrawingImages.set(id, `data:${pictureType(image)};base64,${image}`);
  mockDrawingPictures.set(id, pictures);
  return id;
}

/** A new assignment in a workspace, as POST makes it. */
function addRow(wsId: string, body: AssignmentFormReq) {
  const row: Row = {
    allowUploads: false,
    assignAll: true,
    assignees: [],
    attempts: 1,
    draft: body.draft,
    files: [],
    id: newId('as'),
    kind: body.kind,
    latePenaltyPct: 0,
    marking: 'ai_approve' as const,
    noLate: false,
    postedAt: new Date().toISOString(),
    quizId: body.quizId,
    showAnswers: 'closed' as const,
    showGrades: 'automatic' as const,
    shuffle: false,
    title: body.title,
    uploadOnly: false,
    workspaceId: wsId,
  };
  applyForm(row, body);
  // A graded quiz owns the quiz its dialog made.
  const quiz = db.materials.find((mt) => mt.id === row.quizId);
  if (row.kind === 'marked' && quiz) quiz.assignmentId = row.id;
  if (row.kind === 'marked' && !row.draft) freeze(row);
  rows.set(row.id, row);
  return row;
}

/** For a spec: the class's owner assigns, which the Member scenario's viewer
 * cannot (their New task is a task for themself); returns its id
 * (e2e/editor/assignment-settings.spec.ts, drawing-answer.spec.ts). */
export function assignAsMockOwner(wsId: string, body: AssignmentFormReq) {
  seed();
  return addRow(wsId, body).id;
}

/** A quiz maker's `gradedQuiz` (Epo 2026-11-16): the graded quiz made with
 * the quiz, which it owns; returns its id. */
export function addMockGradedQuiz(
  wsId: string,
  form: AssignmentFormReq,
  quizId: string
) {
  seed();
  return addRow(wsId, { ...form, kind: 'marked', quizId }).id;
}

/** A member's submitted attempt at an assignment: the Members mock's profile
 * links its rows to the attempts seeded here. */
export function submittedAttemptId(assignmentId: string, userId: string) {
  seed();
  for (const attempt of attempts.values())
    if (
      attempt.assignmentId === assignmentId &&
      attempt.userId === userId &&
      attempt.submittedAt
    )
      return attempt.id;
}

/** For a spec: hands the Member scenario's attempts at an assignment to one of
 * the class's members, so the owner's report shows them
 * (e2e/editor/drawing-answer.spec.ts). */
export function giveMockAttemptsTo(assignmentId: string, userId: string) {
  for (const attempt of attempts.values())
    if (attempt.assignmentId === assignmentId && attempt.userId === db.user.id)
      attempt.userId = userId;
}
const WS = 'ws_bio';
const ASSIGNMENT_GRACE_MS = 15_000;
const DAY = 86_400_000;

// Files › Canvas: marked practice drawings the viewer pays for, with seeded
// boards; an assignment's drawing (dr_marked_1) is on its results alone.
const wave = Array.from({ length: 60 }, (_, i) => [
  i * 8,
  120 + Math.sin(i / 5) * 60,
]);
/** Seeds a stored drawing: its board, and its picture drawn as the mocks'
 * canvases are (the app makes it at Done). */
function seedDrawing(id: string, board: string) {
  mockDrawings.set(id, board);
  const svg = drawBoardPreview(board, { height: 980, width: 1568 }, 'question');
  mockDrawingImages.set(
    id,
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  );
}
seedDrawing('dr_marked_1', SAVED);
seedDrawing(
  'dr_marked_2',
  toBase64(
    withElements({
      color: '#1c7ed6',
      lineWidth: 4,
      points: encodeStrokePoints(wave),
      type: 'brush',
      xywh: '[900,0,480,240]',
    })
  )
);
const markedDrawings: MarkedDrawing[] = [
  {
    attemptId: 'at_2',
    bytes: 54 * 1024,
    createdAt: new Date(Date.now() - DAY).toISOString(),
    id: 'dr_marked_2',
    question: 11,
    quizName: 'Genetics check-in',
    workspaceId: 'ws_bio',
    workspaceName: 'Biology 101',
  },
];
const minutes = (count: number) =>
  new Date(Date.now() + count * 60_000).toISOString();
const at = (days: number, hours = 18) => {
  const d = new Date(Date.now() + days * DAY);
  d.setHours(hours, 0, 0, 0);
  return d.toISOString();
};

const textBlock = (text: string) => [{ text, type: 'text' as const }];
const base = (id: string) => ({
  id,
  labels: 'letters' as const,
  layout: 'paper' as const,
  stem: [],
});
const mcq = (
  id: string,
  text: string,
  options: string[],
  correct: number,
  marks = 1
): Question => ({
  ...base(id),
  parts: [
    {
      answer: { correct: [correct], options, type: 'mcq' },
      blocks: textBlock(text),
      id: `${id}:a`,
      marks,
      solution: [],
    },
  ],
});
const short = (
  id: string,
  text: string,
  accepted: string[],
  marks = 2
): Question => ({
  ...base(id),
  parts: [
    {
      answer: { accepted, type: 'short' },
      blocks: textBlock(text),
      id: `${id}:a`,
      marks,
      solution: [],
    },
  ],
});
const open = (
  id: string,
  text: string,
  items: [string, number][],
  solution?: string,
  sample?: string
): Question => ({
  ...base(id),
  parts: [
    {
      answer: { accepted: sample ? [sample] : [], type: 'open' },
      blocks: textBlock(text),
      id: `${id}:a`,
      marks: items.reduce((sum, [, marks]) => sum + marks, 0),
      markscheme: items.map(([text, marks]) => ({ marks, text })),
      solution: solution ? textBlock(solution) : [],
    },
  ],
});

const part = (
  id: string,
  text: string,
  answer: QuestionPart['answer'],
  marks: number,
  solution?: string,
  markscheme?: [string, number][]
): Question => ({
  ...base(id),
  parts: [
    {
      answer,
      // A canvas part is answered on its canvas, blank here.
      blocks: [
        ...textBlock(text),
        ...(answer.type === 'canvas' ? [{ type: 'canvas' as const }] : []),
      ],
      id: `${id}:a`,
      marks,
      ...(markscheme && {
        markscheme: markscheme.map(([text, marks]) => ({ marks, text })),
      }),
      solution: solution ? textBlock(solution) : [],
    },
  ],
});

/** A drawn sample answer's board, served by the editor-asset mock. */
const SAMPLE_BOARD = 'asset_mock_sample_board';
mockBoardAssets.set(
  SAMPLE_BOARD,
  toBase64(
    withElements({
      color: '#2f7d56',
      // Over the fixture's plane (index a0).
      index: 'a1',
      lineWidth: 4,
      points: encodeStrokePoints(
        Array.from({ length: 48 }, (_, i) => [
          200 + Math.cos((i / 47) * Math.PI * 2) * 180,
          140 + Math.sin((i / 47) * Math.PI * 2) * 110,
        ])
      ),
      type: 'brush',
      xywh: '[0,0,400,280]',
    })
  )
);

/** Past paper 2025 P1: 12 questions, 40 marks, as the boards draw it, then
 * one of each other answer type (Epo 2026-11-13). */
const pastPaper = (): Question[] => [
  mcq(
    'q1',
    "Which organelle makes most of a cell's ATP?",
    ['Nucleus', 'Mitochondria', 'Ribosome', 'Golgi body'],
    1
  ),
  short(
    'q2',
    'Name the process that moves water across a membrane.',
    ['osmosis'],
    2
  ),
  open(
    'q3',
    'Explain how water enters a root hair cell from the soil.',
    [
      ['Names the partially permeable membrane', 2],
      ['Water moves from dilute to concentrated solution', 2],
      ['Uses the term water potential', 1],
      ["Links to the cell's higher solute concentration", 1],
    ],
    'Soil water is more dilute than the cell sap, so water moves into the cell by osmosis through the partially permeable membrane, down the water potential gradient.',
    "Water moves from the dilute soil water into the root hair cell by osmosis, across its partially permeable membrane, because the cell's sap has a higher solute concentration and so a lower water potential."
  ),
  short(
    'q4',
    'Describe what happens to a plant cell placed in a concentrated salt solution.',
    ['it shrinks', 'shrinks', 'plasmolysis'],
    2
  ),
  open('q5', 'Label the nucleus and the cytoplasm on a cheek cell.', [
    ['Nucleus labelled', 1],
    ['Cytoplasm labelled', 1],
  ]),
  open('q6', 'Compare diffusion and active transport.', [
    ['Diffusion goes down a gradient', 1],
    ['Active transport goes against a gradient', 1],
    ['Active transport needs energy', 1],
    ['Diffusion needs no energy', 1],
  ]),
  short(
    'q7',
    'Calculate the real width of the cell from the image and the magnification.',
    ['0.02 mm', '0.02'],
    2
  ),
  open(
    'q8',
    'Explain why a red blood cell shrinks in a concentrated salt solution.',
    [
      ['Water leaves the cell', 1],
      ['By osmosis', 1],
      ['No cell wall to keep its shape', 1],
    ]
  ),
  open('q9', 'Explain why muscle cells have many mitochondria.', [
    ['Muscles need much energy', 2],
    ['Mitochondria release energy in respiration', 2],
  ]),
  open('q10', 'Describe how to prepare a slide of onion epidermis cells.', [
    ['Peel a thin layer', 1],
    ['Place on a slide with water', 1],
    ['Add a stain', 1],
    ['Lower a cover slip', 1],
  ]),
  open(
    'q11',
    'Describe how the nucleus and the ribosomes work together to make a protein.',
    [
      ['DNA holds the code', 2],
      ['Ribosomes build the chain', 2],
    ]
  ),
  open('q12', 'Explain what the potato cylinder results show about osmosis.', [
    ['Mass rises in dilute solution', 2],
    ['Mass falls in concentrated solution', 2],
    ['No change where potentials match', 2],
  ]),
  part(
    'q13',
    'Osmosis needs energy from respiration.',
    { correct: false, type: 'boolean' },
    1,
    'Osmosis is passive: water moves down its own gradient, so the cell spends no energy on it.'
  ),
  part(
    'q14',
    'Match each organelle to its job.',
    {
      options: ['Makes proteins', 'Controls the cell', 'Releases energy'],
      pairs: [
        { left: 'Ribosome', right: 0 },
        { left: 'Nucleus', right: 1 },
        { left: 'Mitochondrion', right: 2 },
      ],
      type: 'matching',
    },
    3
  ),
  part(
    'q15',
    'Put the steps of making an onion slide in order.',
    {
      items: [
        'Peel a thin layer of epidermis',
        'Lay it flat in a drop of water',
        'Add a drop of iodine',
        'Lower a cover slip at an angle',
      ],
      type: 'ordering',
    },
    2
  ),
  part(
    'q16',
    'Water moves by (1) ___ from a (2) ___ solution to a more concentrated one.',
    {
      accepted: [['osmosis'], ['dilute', 'weak']],
      type: 'gaps',
    },
    2,
    'Osmosis moves water from where there is more of it (dilute) to where there is less (concentrated).'
  ),
  part(
    'q17',
    'Draw a plant cell and label the cell wall, the vacuole and the nucleus.',
    { sample: { board: SAMPLE_BOARD, image: SAMPLE_BOARD }, type: 'canvas' },
    3,
    'A box-shaped cell: the wall around the outside, a large central vacuole and the nucleus pushed to one side.',
    [
      ['Cell wall drawn and labelled', 1],
      ['Large vacuole drawn and labelled', 1],
      ['Nucleus drawn and labelled', 1],
    ]
  ),
  ...richQuestions(),
];

/** Questions with stems, groups, figures, tables and many parts, to see how
 * the report, Preview and results lay them out (Epo 2026-11-14). */
const CELL_FIGURE = {
  description: 'An animal cell seen under a light microscope.',
  height: 540,
  image: { assetId: 'asset_mock_cell_diagram' },
  type: 'image' as const,
  width: 960,
};
const richQuestions = (): Question[] => [
  {
    ...base('q18'),
    groups: [
      {
        blocks: [
          ...textBlock(
            'A student measured how the mass of potato cylinders changed after 30 minutes in sugar solutions.'
          ),
          {
            header: true,
            rows: [
              [
                'Sugar (mol/dm³)',
                'Start mass (g)',
                'End mass (g)',
                'Change (%)',
              ],
              ['0.0', '2.50', '2.80', '+12.0'],
              ['0.2', '2.48', '2.60', '+4.8'],
              ['0.4', '2.52', '2.47', '−2.0'],
              ['0.6', '2.50', '2.30', '−8.0'],
            ],
            type: 'table' as const,
          },
        ],
        id: 'q18:g1',
      },
      {
        blocks: [
          ...textBlock(
            'The figure shows one of the cells after the experiment.'
          ),
          CELL_FIGURE,
        ],
        id: 'q18:g2',
      },
    ],
    parts: [
      {
        answer: {
          correct: [2],
          options: [
            '0.0 mol/dm³',
            '0.2 mol/dm³',
            'Between 0.2 and 0.4 mol/dm³',
            '0.6 mol/dm³',
          ],
          type: 'mcq',
        },
        blocks: textBlock(
          'Estimate the sugar concentration with the same water potential as the potato.'
        ),
        group: 'q18:g1',
        id: 'q18:a',
        marks: 1,
        solution: textBlock(
          'The change crosses zero between 0.2 and 0.4 mol/dm³, so that is where no water moves.'
        ),
      },
      {
        answer: { accepted: ['12', '12.0'], type: 'short', unit: '%' },
        blocks: textBlock(
          'Calculate the percentage change in mass in pure water. Show your working.'
        ),
        group: 'q18:g1',
        id: 'q18:b',
        marks: 2,
        solution: [
          ...textBlock('Change = (2.80 − 2.50) ÷ 2.50 × 100'),
          ...textBlock('= 0.30 ÷ 2.50 × 100 = 12%'),
        ],
      },
      {
        answer: {
          accepted: [
            'The cylinders gained mass in dilute solutions because water moved in by osmosis, and lost mass in concentrated ones as water moved out.',
          ],
          type: 'open',
        },
        blocks: textBlock(
          'Explain the pattern in the results. Use the idea of water potential in your answer.'
        ),
        group: 'q18:g1',
        id: 'q18:c',
        marks: 4,
        markscheme: [
          { marks: 1, text: 'Gains mass in dilute solutions' },
          { marks: 1, text: 'Loses mass in concentrated solutions' },
          { marks: 1, text: 'Water moves by osmosis' },
          { marks: 1, text: 'From higher to lower water potential' },
        ],
        solution: textBlock(
          'Where the solution has a higher water potential than the cell sap, water enters by osmosis and the mass rises; where it is lower, water leaves and the mass falls.'
        ),
      },
      {
        answer: { correct: true, type: 'boolean' },
        blocks: textBlock('The cell in the figure has lost water.'),
        group: 'q18:g2',
        id: 'q18:d',
        marks: 1,
        solution: textBlock(
          'Its membrane has pulled in from the edge: it is plasmolysed.'
        ),
      },
      {
        answer: { accepted: [], type: 'open' },
        blocks: textBlock(
          'Suggest which solution this cell came from and give a reason.'
        ),
        group: 'q18:g2',
        id: 'q18:e',
        marks: 2,
        markscheme: [
          { marks: 1, text: 'Names 0.6 mol/dm³' },
          { marks: 1, text: 'Lowest water potential, so most water lost' },
        ],
        solution: [],
      },
    ],
    stem: textBlock('Osmosis in plant tissue.'),
  },
  {
    ...base('q19'),
    labels: 'numbers',
    parts: [
      {
        answer: { accepted: ['0.025'], type: 'short', unit: 'mm' },
        blocks: [
          ...textBlock('The image of the cell is 25 mm wide at ×1000.'),
          ...textBlock('Calculate the real width of the cell.'),
        ],
        id: 'q19:a',
        marks: 2,
        solution: textBlock(
          'Real size = image size ÷ magnification = 25 ÷ 1000 = 0.025 mm'
        ),
      },
      {
        answer: {
          accepted: [['nucleus'], ['cytoplasm'], ['membrane', 'cell membrane']],
          type: 'gaps',
        },
        blocks: textBlock(
          'The (1) ___ holds the genes, chemical reactions happen in the (2) ___, and the (3) ___ controls what enters the cell.'
        ),
        id: 'q19:b',
        marks: 3,
        solution: [],
      },
      {
        answer: {
          sample: { board: SAMPLE_BOARD, image: SAMPLE_BOARD },
          type: 'canvas',
        },
        blocks: [
          ...textBlock('Draw the cell as seen at ×1000 and add a scale bar.'),
          { type: 'canvas' },
        ],
        id: 'q19:c',
        marks: 3,
        markscheme: [
          { marks: 1, text: 'Clear single outline' },
          { marks: 1, text: 'Nucleus in proportion' },
          { marks: 1, text: 'Scale bar of a stated length' },
        ],
        solution: [],
      },
    ],
    stem: [
      ...textBlock(
        'A student looked at cheek cells under a light microscope and drew what they saw.'
      ),
      CELL_FIGURE,
    ],
  },
  {
    ...base('q20'),
    parts: [
      {
        answer: {
          correct: [0, 2],
          options: [
            'They have a large surface area',
            'They contain chloroplasts',
            'They have thin walls',
            'They store starch',
          ],
          type: 'mcq',
        },
        blocks: [
          ...textBlock(
            'Which two features help root hair cells take in water?'
          ),
          {
            header: true,
            rows: [
              ['Cell', 'Length (µm)', 'Surface (µm²)'],
              ['Root hair cell', '1300', '42 000'],
              ['Leaf cell', '80', '9 600'],
            ],
            type: 'table',
          },
        ],
        id: 'q20:a',
        marks: 2,
        solution: textBlock(
          'A long hair gives a large surface for osmosis, and a thin wall keeps the path short.'
        ),
      },
    ],
    stem: [],
  },
  {
    ...base('q21'),
    parts: [
      {
        answer: { accepted: [], type: 'open' },
        blocks: [
          ...textBlock(
            'Evaluate the claim that a single-celled organism does not need a transport system.'
          ),
          ...textBlock(
            'In your answer, refer to surface area, volume and diffusion distance.'
          ),
        ],
        id: 'q21:a',
        marks: 6,
        markscheme: [
          { marks: 1, text: 'Large surface area to volume ratio' },
          { marks: 1, text: 'Short diffusion distance to every part' },
          { marks: 1, text: 'Diffusion is fast enough for its needs' },
          // One row of two: a part has at most 5 (the quiz file refuses more).
          {
            marks: 2,
            text: 'Larger organisms have a smaller ratio, their inner cells too far from the surface',
          },
          {
            marks: 1,
            text: 'A judgement that the claim holds for small cells',
          },
        ],
        solution: [
          ...textBlock(
            'A single cell is small, so its surface area is large compared with its volume and nothing in it is far from the surface.'
          ),
          {
            header: true,
            rows: [
              ['Side (cm)', 'Surface (cm²)', 'Volume (cm³)', 'Ratio'],
              ['1', '6', '1', '6 : 1'],
              ['2', '24', '8', '3 : 1'],
              ['4', '96', '64', '1.5 : 1'],
            ],
            type: 'table',
          },
          ...textBlock(
            'As size grows the ratio falls, so large organisms need a transport system while a single cell does not.'
          ),
        ],
      },
    ],
    stem: [],
  },
  ...leadingBlockQuestions(),
];

/** Questions that open with something other than their text (Epo
 * 2026-11-22), for the report's rows, results and Grading: a figure, texts
 * and a chart, a chart in the part, a graph and a table, a plot. */
const leadingBlockQuestions = (): Question[] => [
  {
    ...short(
      'q22',
      'Name the structure that controls what enters and leaves the cell.',
      ['cell membrane', 'membrane'],
      1
    ),
    stem: [
      CELL_FIGURE,
      ...textBlock('The image shows an animal cell at ×400.'),
    ],
  },
  {
    ...open('q23', 'Explain the pattern in the chart.', [
      ['Fewer bubbles further from the lamp', 1],
      ['Less light, so slower photosynthesis', 1],
    ]),
    stem: [
      ...textBlock('A student measured photosynthesis in pondweed.'),
      ...textBlock(
        'They counted the bubbles a minute at four distances from a lamp.'
      ),
      {
        kind: 'bar',
        labels: ['10 cm', '20 cm', '30 cm', '40 cm'],
        series: [{ name: 'Bubbles a minute', values: [42, 25, 12, 6] }],
        title: 'Bubbles at each distance from the lamp',
        type: 'chart',
        xTitle: 'Distance from the lamp',
        yTitle: 'Bubbles a minute',
      },
    ],
  },
  {
    ...base('q24'),
    parts: [
      {
        answer: {
          correct: [2],
          options: ['100', '200', '300', '400'],
          type: 'mcq',
        },
        // The chart first in the part itself, its text after.
        blocks: [
          {
            kind: 'line',
            labels: ['0', '100', '200', '300', '400'],
            series: [
              { name: 'Low CO₂', values: [0, 3, 6, 6, 6] },
              { name: 'High CO₂', values: [0, 4, 8, 10, 10] },
            ],
            title: 'Oxygen production at two CO₂ concentrations',
            type: 'chart',
            xTitle: 'Light intensity',
            yTitle: 'Oxygen (µmol/min)',
          },
          ...textBlock(
            'At which light intensity does oxygen production stop rising with high CO₂?'
          ),
        ],
        id: 'q24:a',
        marks: 1,
        solution: [],
      },
    ],
  },
  {
    ...short(
      'q25',
      'Give the surface area to volume ratio at B.',
      ['3', '3:1'],
      1
    ),
    stem: [
      surfaceAreaGraph,
      {
        header: true,
        rows: [
          ['Point', 'Side (µm)'],
          ['A', '1'],
          ['B', '2'],
          ['C', '3'],
        ],
        type: 'table',
      },
    ],
  },
  {
    ...short(
      'q26',
      'State the optimum temperature of the enzyme.',
      ['37', '37 °C'],
      1
    ),
    stem: [
      {
        series: [
          {
            name: 'Activity',
            points: [
              [10, 8],
              [20, 22],
              [30, 41],
              [37, 50],
              [45, 24],
              [55, 3],
            ],
          },
        ],
        title: 'Enzyme activity against temperature',
        type: 'plot',
        unit: '%',
        xTitle: 'Temperature (°C)',
        yTitle: 'Activity (%)',
      },
      ...textBlock(
        'The plot shows how fast an enzyme works at each temperature.'
      ),
    ],
  },
];

const worksheet = (count: number): Question[] =>
  Array.from({ length: count }, (_, i) =>
    mcq(
      `w${i + 1}`,
      `Inheritance question ${i + 1}: which is the dominant allele?`,
      ['B', 'b'],
      0,
      2
    )
  );

const rows = new Map<string, Row>();
const attempts = new Map<string, Attempt>();
let seeded = false;
let nextId = 0;
const newId = (prefix: string) => `${prefix}_mock_${++nextId}`;

const viewers = (workspaceId: string) =>
  mockWorkspaceMembers.filter(
    (m) => m.workspaceId === workspaceId && m.role === 'viewer'
  );

function gradePaper(
  questions: Question[],
  answers: Answers
): AssignmentGradedQuestion[] {
  return questions.map((question) => ({
    ...question,
    parts: question.parts.map((part) => {
      // A canvas Done stored waits for the AI, as an open answer does; a
      // part answered in the canvas above waits on that drawing.
      if (part.answer.type === 'canvas')
        return (
          partAnswer(question, answers, part) as
            | { drawing?: string }
            | undefined
        )?.drawing
          ? { ...part, awarded: 0, pending: true }
          : {
              ...part,
              awarded: 0,
              itemAwards: (part.markscheme ?? []).map(() => 0),
            };
      if (part.answer.type !== 'open')
        return gradeClosedPart(part, answers[part.id], 'assignment');
      const text = answers[part.id];
      const items = (part.markscheme ?? []).map(() => 0);
      return typeof text === 'string' && text.trim()
        ? { ...part, awarded: 0, pending: true }
        : { ...part, awarded: 0, itemAwards: items };
    }),
  }));
}

const OPEN_ANSWER =
  'Water goes into the root hair cell by osmosis. It crosses the partially permeable membrane and then moves on towards the xylem.';

/** A member's seeded answers: `right` of the closed parts right, open parts
 * answered; each open answer marked except the `waiting` first ones. */
function seedAttempt(
  row: Row,
  userId: string,
  right: number,
  waiting: number,
  minutes: number,
  daysAgo: number
) {
  const questions = row.questions ?? [];
  const answers: Answers = {};
  let closed = 0;
  for (const question of questions)
    for (const part of question.parts) {
      if (part.answer.type === 'mcq')
        answers[part.id] = [
          closed++ < right
            ? part.answer.correct[0]
            : (part.answer.correct[0] + 1) % part.answer.options.length,
        ];
      else if (part.answer.type === 'short')
        answers[part.id] =
          closed++ < right ? part.answer.accepted[0] : 'diffusion';
      else if (part.answer.type === 'open') answers[part.id] = OPEN_ANSWER;
      // The other types: right for the stronger members.
      else if (part.answer.type === 'boolean')
        answers[part.id] =
          right >= 3 ? part.answer.correct : !part.answer.correct;
      else if (part.answer.type === 'matching') {
        const { options, pairs } = part.answer;
        const good = right >= 3;
        answers[part.id] = Object.fromEntries(
          pairs.map((pair, i) => [
            String(i),
            options[
              good || i > 0 ? pair.right : (pair.right + 1) % options.length
            ],
          ])
        );
      } else if (part.answer.type === 'ordering') {
        const items = [...part.answer.items];
        if (right < 4) items.reverse();
        answers[part.id] = items;
      } else if (part.answer.type === 'gaps')
        answers[part.id] = part.answer.accepted.map((list, i) =>
          right >= 3 || i > 0 ? list[0] : 'diffusion'
        );
      // One drawing answers the parts sharing a canvas, under the first.
      else if (
        part.answer.type === 'canvas' &&
        answerId(question, part) === part.id
      )
        answers[part.id] = { drawing: 'dr_marked_1' };
    }
  const graded = gradePaper(questions, answers);
  let waited = 0;
  graded.forEach((question, q) => {
    if (!question.parts.some((p) => p.pending)) return;
    if (waited++ < waiting) return;
    question.parts = question.parts.map((part) => {
      if (!part.pending) return part;
      const items = (part.markscheme ?? []).map((item, i) =>
        (i + q + right) % 3 === 2 ? 0 : item.marks
      );
      const { pending: _, ...rest } = part;
      return {
        ...rest,
        awarded: items.reduce((sum, v) => sum + v, 0),
        itemAwards: items,
        markedBy: db.user.id,
      };
    });
  });
  const submittedAt = at(-daysAgo, 12);
  const id = newId('at');
  attempts.set(id, {
    answers,
    assignmentId: row.id,
    autoSubmitted: false,
    graded,
    id,
    startedAt: new Date(
      Date.parse(submittedAt) - minutes * 60_000
    ).toISOString(),
    submittedAt,
    userId,
  });
  return id;
}

function seed() {
  if (seeded) return;
  seeded = true;
  const quizzes = db.materials.filter(
    (mt) => mt.workspaceId === WS && mt.kind === 'quiz' && !mt.parentMaterialId
  );
  const files = db.files.filter((f) => f.workspaceId === WS);
  // The past paper's own quiz file, holding the questions its two assignments
  // were published with (hidden, as a graded quiz's is), its first question
  // edited since: as_paper's quizChanged, so Republish has a change to send.
  const paperQuiz =
    quizzes[0] &&
    db.makeMaterial({
      ...quizzes[0],
      content: createMaterialDocument([
        quizNode(
          {
            questions: [
              mcq(
                'q1',
                "Which organelle releases most of a cell's energy?",
                ['Nucleus', 'Mitochondria', 'Ribosome', 'Golgi body'],
                1
              ),
              ...pastPaper().slice(1),
            ],
          },
          'qz_paper'
        ),
      ]),
      hidden: true,
      id: 'qz_paper',
      // Not the paper's own name, which Make a quiz from that paper takes.
      title: 'Past paper 2025 P1 quiz',
      topicId: null,
    });
  if (paperQuiz) db.materials.push(paperQuiz);
  const common = {
    allowUploads: false,
    assignAll: true,
    assignees: [],
    attempts: 1,
    draft: false,
    files: [],
    latePenaltyPct: 0,
    marking: 'ai_approve' as const,
    noLate: false,
    showAnswers: 'submitted' as const,
    showGrades: 'automatic' as const,
    shuffle: false,
    uploadOnly: false,
    workspaceId: WS,
  };
  const list: Row[] = [
    {
      ...common,
      dueAt: at(1, 23),
      files: files[0] ? [{ fileId: files[0].id }] : [],
      id: 'as_read',
      kind: 'unmarked',
      postedAt: at(-1, 9),
      title: 'Read Lecture 2 before the worksheet',
    },
    {
      ...common,
      dueAt: at(2),
      id: 'as_genetics',
      kind: 'marked',
      postedAt: at(-4, 9),
      questions: worksheet(10),
      quizId: quizzes[1]?.id,
      title: 'Genetics worksheet',
    },
    {
      ...common,
      dueAt: at(3),
      id: 'as_paper',
      kind: 'marked',
      postedAt: at(-1, 9),
      questions: pastPaper(),
      quizChanged: true,
      quizId: paperQuiz?.id,
      timeLimitMin: 60,
      title: 'Past paper 2025 P1',
    },
    // Members may hand in a paper (Epo 2026-11-08, S4/S5).
    {
      ...common,
      allowUploads: true,
      dueAt: at(4),
      id: 'as_upload',
      kind: 'marked',
      postedAt: at(-1, 10),
      questions: pastPaper(),
      quizId: paperQuiz?.id,
      timeLimitMin: 60,
      title:
        'Mock exam on paper: Paper 2 structured questions on cells, tissues and organisation',
    },
    {
      ...common,
      dueAt: at(6),
      id: 'as_inheritance',
      kind: 'marked',
      postedAt: at(0, 9),
      questions: worksheet(9),
      // Every graded quiz owns a quiz to edit (migration 0174); the seeded
      // ones borrow the workspace's.
      quizId: quizzes[1]?.id,
      title: 'Inheritance worksheet',
    },
    // A graded quiz from a file (Epo 2026-11-20): read in the viewer,
    // answered by upload, marked by hand.
    {
      ...common,
      allowUploads: true,
      dueAt: at(5),
      files: [{ fileId: 'f_1' }],
      id: 'as_paperfile',
      kind: 'marked',
      marking: 'manual',
      paperFile: true,
      postedAt: at(-1, 9),
      questions: [paperQuestion('Cell structure.pdf', 40)],
      timeLimitMin: 45,
      title: 'Cell structure test',
      uploadOnly: true,
    },
    // Members hand in files with Hand in (Epo 2026-11-08, S3/T2).
    {
      ...common,
      allowUploads: true,
      dueAt: at(3, 23),
      files: files[0] ? [{ fileId: files[0].id }] : [],
      id: 'as_lab',
      kind: 'unmarked',
      // Graded on points (Epo 2026-11-14, board Task).
      points: 20,
      postedAt: at(-1, 11),
      title: 'Osmosis lab write-up',
    },
    {
      ...common,
      files: files[1] ? [{ fileId: files[1].id }] : [],
      id: 'as_notes',
      kind: 'unmarked',
      postedAt: at(0, 9),
      title: 'Make notes on Week 2 slides',
    },
    {
      ...common,
      dueAt: at(-11),
      id: 'as_cells',
      kind: 'marked',
      noLate: true,
      postedAt: at(-18, 9),
      questions: worksheet(10),
      quizId: quizzes[2]?.id,
      releasedAt: at(-11),
      title: 'Cells check',
    },
    {
      ...common,
      dueAt: at(-2),
      id: 'as_osmosis',
      kind: 'marked',
      latePenaltyPct: 20,
      moreTopicIds: ['ch_2', 'ch_1', 'ch_3'],
      postedAt: at(-7, 9),
      questions: worksheet(10),
      quizId: quizzes[0]?.id,
      title: 'Osmosis check',
    },
    {
      ...common,
      draft: true,
      dueAt: at(9),
      id: 'as_draft',
      kind: 'marked',
      postedAt: at(0, 8),
      quizId: quizzes[0]?.id,
      title: 'Membranes quiz',
    },
    // Given to the viewer by name ("You"), so the owner's To do shows how each
    // kind of due date reads: overdue, the last hour of No late, today,
    // tomorrow, further out and none.
    ...(
      [
        ['as_me_overdue', 'unmarked', 'Return the lab coats', at(-1, 17)],
        ['as_me_soon', 'marked', 'Enzymes quick check', minutes(40)],
        ['as_me_today', 'unmarked', 'Print the field trip forms', minutes(180)],
        ['as_me_tomorrow', 'marked', 'Photosynthesis quiz', at(1, 9)],
        [
          'as_me_week',
          'unmarked',
          'Review the revision guide and write a one-page summary of chapters 3 to 5 before Friday',
          at(8, 16),
        ],
        ['as_me_far', 'marked', 'End of term paper', at(75, 9)],
        ['as_me_open', 'unmarked', 'Tidy the shared notes', undefined],
      ] as const
    ).map(
      ([id, kind, title, dueAt]): Row => ({
        ...common,
        assignAll: false,
        assignees: [db.user.id],
        dueAt,
        // Two tasks carry files, for the details dialog's list.
        files:
          id === 'as_me_week'
            ? files.slice(0, 2).map((f) => ({ fileId: f.id }))
            : id === 'as_me_today' && files[2]
              ? [{ fileId: files[2].id }]
              : [],
        id,
        kind,
        noLate: id === 'as_me_soon',
        postedAt: at(-2, 9),
        questions: kind === 'marked' ? worksheet(5) : undefined,
        timeLimitMin: id === 'as_me_tomorrow' ? 20 : undefined,
        title,
      })
    ),
    // Two more classes given to the viewer by name, so To do groups several.
    ...(
      [
        [
          'as_hist_essay',
          'ws_hist',
          'unmarked',
          'Essay: the long-term and short-term causes of the First World War, with sources',
          at(3, 9),
        ],
        [
          'as_hist_quiz',
          'ws_hist',
          'marked',
          'Cold War quiz: the Berlin Blockade, the Cuban Missile Crisis and détente',
          at(2, 13),
        ],
        ['as_hist_read', 'ws_hist', 'unmarked', 'Read chapter 4', undefined],
        [
          'as_eng_poetry',
          'ws_eng',
          'marked',
          'Poetry analysis quiz',
          minutes(300),
        ],
        [
          'as_eng_macbeth',
          'ws_eng',
          'unmarked',
          'Annotate Macbeth Act 1',
          at(5, 17),
        ],
      ] as const
    ).map(
      ([id, workspaceId, kind, title, dueAt]): Row => ({
        ...common,
        assignAll: false,
        assignees: [db.user.id],
        dueAt,
        id,
        kind,
        postedAt: at(-3, 9),
        questions: kind === 'marked' ? worksheet(6) : undefined,
        timeLimitMin: id === 'as_hist_quiz' ? 15 : undefined,
        title,
        workspaceId,
      })
    ),
    // Physics 11, the class the viewer joined as a student: work to start as
    // a member under the default handlers (Epo 2026-11-25).
    {
      ...common,
      dueAt: at(2, 18),
      id: 'as_phys_quiz',
      kind: 'marked',
      postedAt: at(-2, 9),
      questions: worksheet(8),
      timeLimitMin: 20,
      title: "Forces and Newton's laws quiz",
      workspaceId: 'ws_phys',
    },
    {
      ...common,
      allowUploads: true,
      dueAt: at(5, 18),
      id: 'as_phys_paper',
      kind: 'marked',
      postedAt: at(-1, 9),
      // A written last question waits for marks, so a student sees it being
      // graded (Epo 2026-11-25).
      questions: [
        ...worksheet(9),
        open(
          'w10',
          "Explain why a wave's speed changes as it moves into shallower water.",
          [
            ['Names the change of depth', 1],
            ['Links speed to wavelength at a fixed frequency', 1],
          ]
        ),
      ],
      timeLimitMin: 45,
      title: 'Waves test: answer here or upload your paper',
      workspaceId: 'ws_phys',
    },
    {
      ...common,
      allowUploads: true,
      dueAt: at(4, 23),
      id: 'as_phys_lab',
      kind: 'unmarked',
      points: 10,
      postedAt: at(-1, 11),
      title: 'Pendulum lab report',
      workspaceId: 'ws_phys',
    },
  ];
  for (const row of list) rows.set(row.id, row);

  const class6 = viewers(WS).map((m) => m.userId);
  const paper = rows.get('as_paper')!;
  // Ben 1 to approve, Cara and Eve none, Farah and Gus 2; Dan not yet.
  const ben = class6.find((id) => id === 'u_mock_tom')!;
  const cara = 'u_mock_diego';
  const eve = 'u_mock_hana';
  seedAttempt(paper, ben, 4, 1, 38, 1);
  seedAttempt(paper, cara, 3, 0, 47, 0);
  seedAttempt(paper, eve, 4, 0, 52, 2);
  seedAttempt(paper, 'u_mock_farah', 2, 2, 41, 0);
  seedAttempt(paper, 'u_mock_gus', 1, 2, 55, 1);
  // T3: Ben's grade failed and Farah had no credits; the rest read Not marked.
  for (const attempt of attempts.values()) {
    if (attempt.assignmentId !== paper.id) continue;
    for (const q of attempt.graded)
      for (const part of q.parts) {
        if (!part.pending) continue;
        if (attempt.userId === ben) part.aiError = 'error';
        if (attempt.userId === 'u_mock_farah') part.aiError = 'credits';
      }
  }
  // T1: Ben handed in a paper, read and waiting on its open parts.
  const upload = rows.get('as_upload')!;
  seedAttempt(upload, ben, 4, 1, 40, 1);
  for (const attempt of attempts.values()) {
    if (attempt.assignmentId !== upload.id) continue;
    attempt.paper = 'read';
    attempt.paperFiles = [
      {
        id: 'f_scan',
        kind: 'image',
        marked: false,
        name: 'Mock exam scan.jpg',
        revision: 1,
        sizeBytes: 1_900_000,
        status: 'ready',
      },
    ];
    for (const q of attempt.graded)
      for (const part of q.parts) part.pages = [1];
  }
  // Ben handed in the file's graded quiz: one mark to give, every page shown.
  const fromFile = rows.get('as_paperfile')!;
  seedAttempt(fromFile, ben, 0, 1, 38, 0);
  for (const attempt of attempts.values()) {
    if (attempt.assignmentId !== fromFile.id) continue;
    attempt.paper = 'read';
    attempt.answers = {};
    attempt.paperFiles = [
      {
        id: 'f_scan_cell',
        kind: 'image',
        marked: false,
        name: 'Cell structure answers.jpg',
        revision: 1,
        sizeBytes: 1_400_000,
        status: 'ready',
      },
    ];
    for (const q of attempt.graded)
      for (const part of q.parts) {
        part.awarded = 0;
        part.pages = [];
        part.pending = true;
      }
  }
  // The Member scenario's own, marked with a comment (mock
  // QEetGvcmf2vvkVfqcYAKLz board 6).
  const mine = attempts.get(seedAttempt(fromFile, db.user.id, 0, 0, 41, 1))!;
  mine.paper = 'read';
  mine.answers = {};
  mine.paperFiles = [
    {
      id: 'f_mine_scan',
      kind: 'image',
      marked: false,
      name: 'Cell structure answers.jpg',
      revision: 1,
      sizeBytes: 1_400_000,
      status: 'ready',
    },
    {
      id: 'f_mine_q3',
      kind: 'pdf',
      // Kate marked it (handlers' pdfAnnotations): Feedback given.
      marked: true,
      name: 'Question 3 working.pdf',
      revision: 1,
      sizeBytes: 380_000,
      status: 'ready',
    },
  ];
  // A PDF, so Kate's marks show on it.
  paperUrls.set('f_mine_q3', paperPdf('Question 3 working', 1));
  const [graded] = mine.graded;
  if (graded) {
    graded.parts = graded.parts.map((part) => ({
      ...part,
      awarded: 31.5,
      itemAwards: [31.5],
      pages: [],
      pending: false,
    }));
    graded.comment =
      'Good labelling of the organelles. In 1(b), say why the larger surface area matters: more water and mineral ions are absorbed. 3(c) mixes up the cell wall and the cell membrane.';
    graded.commentBy = 'u_mock_rivera';
    graded.commentByName = 'Ms Rivera';
  }
  const genetics = rows.get('as_genetics')!;
  for (const [i, id] of class6.entries())
    seedAttempt(genetics, id, 8 + (i % 3), 0, 20 + i, 1);
  const inheritance = rows.get('as_inheritance')!;
  for (const id of class6.slice(0, 4))
    seedAttempt(inheritance, id, 6, 0, 18, 0);
  // The Member scenario's own work (boards W3, H2b).
  seedAttempt(genetics, db.user.id, 7, 0, 22, 1);
  seedAttempt(inheritance, db.user.id, 6, 0, 19, 0);
  const cells = rows.get('as_cells')!;
  for (const id of class6.slice(0, 5)) seedAttempt(cells, id, 7, 0, 25, 12);
  seedAttempt(cells, db.user.id, 8, 0, 24, 12);
  // In on time, and late with its 20% off, the Member scenario's viewer too.
  const osmosis = rows.get('as_osmosis')!;
  for (const id of class6.slice(0, 3)) seedAttempt(osmosis, id, 8, 0, 21, 3);
  for (const id of class6.slice(3, 5)) seedAttempt(osmosis, id, 9, 0, 23, 1);
  seedAttempt(osmosis, db.user.id, 8, 0, 26, 1);

  done.set('as_read', new Map(class6.slice(0, 4).map((id) => [id, at(0, 9)])));
  done.set('as_notes', new Map(class6.slice(0, 2).map((id) => [id, at(0, 9)])));
  // T2: four of the class handed in their write-ups.
  const work = (
    id: string,
    name: string,
    kind: string,
    sizeBytes: number
  ): PaperFile => ({
    id,
    kind,
    marked: false,
    name,
    revision: 1,
    sizeBytes,
    status: 'ready',
  });
  const lab: [string, PaperFile[]][] = [
    ['u_mock_tom', [work('f_lab_ben', 'Lab write-up.pdf', 'pdf', 1_800_000)]],
    [
      'u_mock_diego',
      [
        work('f_lab_cara', 'Osmosis write-up.pdf', 'pdf', 1_800_000),
        work('f_lab_cara2', 'results-table.jpg', 'image', 900_000),
      ],
    ],
    [
      'u_mock_hana',
      [1, 2, 3].map((n) =>
        work(`f_lab_eve${n}`, `IMG_04${n}.jpg`, 'image', 1_200_000)
      ),
    ],
    ['u_mock_farah', [work('f_lab_farah', 'Osmosis lab.docx', 'doc', 60_000)]],
  ];
  // A real .docx, so staff's first open draws its PDF copy (C1).
  paperUrls.set('f_lab_farah', essayDocxURL);
  for (const [id, handed] of lab) setHandIn('as_lab', id, handed);
  // A handed-in PDF reads as one, so its pages show on the Grading tab.
  for (const [, handed] of lab)
    for (const file of handed)
      if (file.kind === 'pdf' && !paperUrls.has(file.id))
        paperUrls.set(file.id, paperPdf(file.name.replace(/\.pdf$/, ''), 2));
  done.set('as_lab', new Map(lab.map(([id]) => [id, at(0, 10)])));
  grades.set(
    'as_lab',
    new Map([
      ['u_mock_tom', 17],
      ['u_mock_diego', 14.5],
    ])
  );
}

/** Who ticked an unmarked assignment, and when. */
const done = new Map<string, Map<string, string>>();
/** Staff's grades on a graded Assignment, by member. */
const grades = new Map<string, Map<string, number>>();
/** The viewer's To do ticks that aren't the work (Epo 2026-11-10): `work` on
 * their own quiz or hand-in, `approvals` on the answers waiting for them. */
const todoChecks = new Map<string, { approvals?: string; work?: string }>();
/** Who posted in the other classes, so To do's Posted by varies. */
const POSTERS: Record<string, string> = {
  ws_eng: 'Ms Rivera',
  ws_hist: 'Mr Okafor',
  ws_phys: 'Daniel Brooks',
};
/** Rows taken off Done, by when: finished again after, they come back. */
const todoHidden = new Map<string, number>();

const pastDue = (row: Row) =>
  !!row.dueAt && Date.parse(row.dueAt) <= Date.now();

/** Closed by hand, or from its due date under No late submissions. */
const closedAtOf = (row: Row) => {
  if (
    row.noLate &&
    pastDue(row) &&
    (!row.closedAt || Date.parse(row.dueAt!) < Date.parse(row.closedAt))
  )
    return row.dueAt;
  return row.closedAt;
};

/** Billed at its due date or first hand close, whichever came first. */
const billedAtOf = (row: Row) =>
  [pastDue(row) ? row.dueAt : undefined, row.billedAt]
    .filter((at) => at !== undefined)
    .sort()[0];

/** Closed for good 30 days after its bill: Reopen is refused (Epo 2026-12-01). */
const closedForGoodOf = (row: Row) => {
  const billed = billedAtOf(row);
  return !!billed && Date.parse(billed) + 30 * 86_400_000 <= Date.now();
};

/** Either kind (Epo 2026-11-09, "same rules"). */
const isClosed = (row: Row) => !!closedAtOf(row) || closedForGoodOf(row);

const isLate = (row: Row, submittedAt?: string) =>
  !row.noLate &&
  !!submittedAt &&
  !!row.dueAt &&
  Date.parse(submittedAt) > Date.parse(row.dueAt);

const penaltyOf = (row: Row, submittedAt?: string) =>
  isLate(row, submittedAt) ? row.latePenaltyPct : 0;

const penalised = (correct: number, pct: number) =>
  Math.round(correct * (100 - pct)) / 100;

/** A member's grade on a graded Assignment, late as their tick is. */
const gradeOf = (row: Row, userId: string) => {
  const correct = grades.get(row.id)?.get(userId);
  if (row.points === undefined || correct === undefined) return;
  const pct = penaltyOf(row, done.get(row.id)?.get(userId));
  return { correct, mark: penalised(correct, pct), total: row.points };
};

const assignedTo = (row: Row, viewer: Viewer) => {
  const members = viewers(row.workspaceId).map((m) => m.userId);
  const named = row.assignees.filter(
    (id) => id === db.user.id || members.includes(id)
  );
  return [
    ...new Set([
      ...(row.assignAll ? members : []),
      ...named,
      // The Member scenario's viewer is in the class, and staff see a paper
      // they handed in.
      ...(row.assignAll &&
      (viewerIn(row.workspaceId, viewer) === 'member' ||
        submissions(row.id, db.user.id).some((a) => a.paper))
        ? [db.user.id]
        : []),
    ]),
  ];
};

/** A report row's view of the AI's waiting marks. */
const aiRow = (q: AssignmentGradedQuestion) => ({
  aiAwarded: q.parts.reduce(
    (n, p) =>
      n +
      (p.aiAwards
        ? p.aiAwards.reduce((sum, v) => sum + v, 0)
        : (p.awarded ?? 0)),
    0
  ),
  aiError: q.parts.find((p) => p.pending && !p.aiAwards && p.aiError)?.aiError,
  aiMarked: q.parts.every((p) => !p.pending || p.aiAwards),
  aiWarning: q.parts.some((p) => p.aiFlag)
    ? 'error'
    : q.parts.some((p) => p.aiComment)
      ? 'warning'
      : '',
  // The mock keeps every drawing's marking image.
});

function submissions(assignmentId: string, userId: string) {
  return [...attempts.values()]
    .filter(
      (a) =>
        a.assignmentId === assignmentId && a.userId === userId && a.submittedAt
    )
    .sort((a, b) => Date.parse(a.submittedAt!) - Date.parse(b.submittedAt!));
}

/** The submission that counts: the highest mark after any late penalty, a tie
 * to the latest (`countedAttemptOrder`). */
function counted(row: Row, userId: string) {
  const mark = (a: Attempt) =>
    penalised(totals(a.graded).correct, penaltyOf(row, a.submittedAt));
  return submissions(row.id, userId).reduce<Attempt | undefined>(
    (best, a) => (!best || mark(a) >= mark(best) ? a : best),
    undefined
  );
}

function totals(graded: AssignmentGradedQuestion[]) {
  let correct = 0;
  let total = 0;
  let waitingMarks = 0;
  let waitingAnswers = 0;
  for (const question of graded) {
    let waits = false;
    for (const part of question.parts) {
      correct += part.awarded ?? 0;
      total += part.marks;
      if (part.pending) {
        waitingMarks += part.marks;
        waits = true;
      }
    }
    if (waits) waitingAnswers++;
  }
  return { correct, total, waitingAnswers, waitingMarks };
}

/** Submits what a running attempt saved once its time is out or it closed,
 * past the grace the page's own submit has (`attemptRow.expired`). */
function sweep(row: Row) {
  const past = (at?: string) =>
    !!at && Date.now() > Date.parse(at) + ASSIGNMENT_GRACE_MS;
  for (const attempt of attempts.values()) {
    if (attempt.assignmentId !== row.id || attempt.submittedAt) continue;
    const timedOut =
      past(attempt.deadlineAt) || (row.noLate && past(row.dueAt));
    if (timedOut || past(row.closedAt))
      finish(row, attempt, attempt.answers, timedOut);
  }
}

function finish(row: Row, attempt: Attempt, answers: Answers, auto: boolean) {
  attempt.answers = answers;
  attempt.autoSubmitted = auto;
  attempt.submittedAt = new Date().toISOString();
  attempt.graded = gradePaper(row.questions ?? [], answers);
  // A paper: the mock reads it at once, every part on its first page, waiting.
  if (attempt.paper === 'upload') {
    attempt.paper = 'read';
    attempt.answers = {};
    attempt.graded = attempt.graded.map((q) => ({
      ...q,
      parts: q.parts.map((p) => ({
        ...p,
        awarded: 0,
        // A file's graded quiz is marked on every page, with no read.
        pages: row.paperFile ? [] : [1],
        pending: true,
      })),
    }));
  }
}

/** A class has staff and gives out work; a personal workspace neither. */
const isClass = (workspaceId: string) =>
  db.workspaces.find((ws) => ws.id === workspaceId)?.kind === 'class';

/** A class the viewer joined as a student (ws_phys) answers as its member
 * under either handler set. */
const viewerIn = (workspaceId: string, viewer: Viewer): Viewer =>
  db.workspaces.find((ws) => ws.id === workspaceId)?.role === 'viewer'
    ? 'member'
    : viewer;

/** Whether the viewer runs the row as its staff: a class's owner. */
const runs = (row: Row, viewer: Viewer) =>
  viewerIn(row.workspaceId, viewer) === 'owner' && isClass(row.workspaceId);

function toAssignment(row: Row, viewer: Viewer): Assignment {
  sweep(row);
  const staff = runs(row, viewer);
  const questions = row.questions ?? [];
  const marks = questions.reduce(
    (sum, q) => sum + q.parts.reduce((n, p) => n + p.marks, 0),
    0
  );
  const assigned = assignedTo(row, viewer);
  const countedRows = assigned.flatMap((id) => {
    const a = counted(row, id);
    return a ? [a] : [];
  });
  const ticked = [...(done.get(row.id)?.keys() ?? [])].filter((id) =>
    assigned.includes(id)
  );
  // As the server's NULLIF: an attempt with nothing decided has no share.
  const decided = countedRows
    .map((a) => totals(a.graded))
    .filter((d) => d.total - d.waitingMarks > 0);
  const mine = assigned.includes(db.user.id)
    ? counted(row, db.user.id)
    : undefined;
  const running = [...attempts.values()].find(
    (a) =>
      a.assignmentId === row.id && a.userId === db.user.id && !a.submittedAt
  );
  const tick = done.get(row.id)?.get(db.user.id);
  // A graded Assignment's grade stands where a quiz's counted marks do.
  const myGrade = gradeOf(row, db.user.id);
  const myTotals = mine
    ? totals(mine.graded)
    : myGrade && { ...myGrade, waitingAnswers: 0, waitingMarks: 0 };
  const myPenalty = penaltyOf(row, mine?.submittedAt ?? (myGrade && tick));
  const graded = assigned.flatMap((id) => {
    const g = gradeOf(row, id);
    return g ? [g.mark / g.total] : [];
  });
  const material = db.materials.find((mt) => mt.id === row.quizId);
  const topicIds =
    row.kind === 'marked'
      ? material?.topicId
        ? [material.topicId]
        : []
      : [
          ...new Set(
            row.files.flatMap((f) => {
              const file = db.files.find((x) => x.id === f.fileId);
              return file?.topicId ? [file.topicId] : [];
            })
          ),
        ];
  topicIds.push(
    ...(row.moreTopicIds ?? []).filter((id) => !topicIds.includes(id))
  );
  const gradesHidden = row.showGrades === 'manual' && !row.gradesReleasedAt;
  const doneCount = row.kind === 'marked' ? countedRows.length : ticked.length;
  const waitingAnswers = assigned
    .flatMap((id) => submissions(row.id, id))
    .reduce((sum, a) => sum + totals(a.graded).waitingAnswers, 0);
  // A graded Assignment's submissions with no grade yet (Epo 2026-11-26).
  const toGrade =
    row.points === undefined
      ? 0
      : ticked.filter((id) => grades.get(row.id)?.get(id) === undefined).length;
  // No mark so far (Epo 2026-11-25): none while an answer waits.
  const noMark = gradesHidden || (myTotals?.waitingAnswers ?? 0) > 0;
  return {
    allowUploads: row.allowUploads,
    attempts: row.attempts,
    closed: isClosed(row),
    closedAt: closedAtOf(row),
    closedForGood: closedForGoodOf(row),
    draft: row.draft,
    dueAt: row.dueAt,
    files: row.files.flatMap((f): Assignment['files'] => {
      const file = db.files.find((x) => x.id === f.fileId);
      const mt = db.materials.find((x) => x.id === f.materialId);
      // Where each sits: a task's files need not be its own workspace's.
      const from = (workspaceId?: string) => {
        const ws = db.workspaces.find((w) => w.id === workspaceId);
        return ws ? { workspaceId: ws.id, workspaceName: ws.name } : {};
      };
      if (file)
        return [
          {
            fileId: file.id,
            kind: file.kind,
            name: file.name,
            ...from(file.workspaceId),
          },
        ];
      if (mt)
        return [
          {
            kind: mt.kind,
            materialId: mt.id,
            name: mt.title,
            ...from(mt.workspaceId),
          },
        ];
      return [];
    }),
    gradesHidden,
    id: row.id,
    kind: row.kind,
    latePenaltyPct: row.latePenaltyPct,
    marks,
    noLate: row.noLate,
    paperFile: !!row.paperFile,
    points: row.points,
    postedAt: row.postedAt,
    postedBy: POSTERS[row.workspaceId] ?? db.user.name,
    questions: questions.length,
    timeLimitMin: row.timeLimitMin,
    title: row.title,
    topicIds,
    uploadOnly: row.uploadOnly,
    workspaceId: row.workspaceId,
    ...(staff
      ? {
          manage: {
            // Ticked off until an answer is submitted after it.
            approvalsCheckedOff: (() => {
              const at = todoChecks.get(row.id)?.approvals;
              const latest = assigned
                .flatMap((id) => submissions(row.id, id))
                .filter((a) => totals(a.graded).waitingAnswers > 0)
                .reduce(
                  (max, a) => Math.max(max, Date.parse(a.submittedAt ?? '')),
                  Number.NEGATIVE_INFINITY
                );
              return !!at && Date.parse(at) >= latest;
            })(),
            assignAll: row.assignAll,
            assigned: assigned.length,
            assignees: row.assignees,
            average:
              decided.length > 0
                ? decided.reduce(
                    (sum, d) => sum + d.correct / (d.total - d.waitingMarks),
                    0
                  ) / decided.length
                : graded.length > 0
                  ? graded.reduce((sum, share) => sum + share, 0) /
                    graded.length
                  : undefined,
            // The mocked owner made every one, so pays for its work.
            billedToMe: true,
            done: doneCount,
            // Submissions with every mark decided, past members' too.
            graded: [...attempts.values()].filter(
              (a) =>
                a.assignmentId === row.id &&
                a.submittedAt &&
                totals(a.graded).waitingAnswers === 0
            ).length,
            gradesReleasedAt: row.gradesReleasedAt,
            marking: row.marking,
            notGraded:
              row.marking === 'manual'
                ? 0
                : assigned
                    .flatMap((id) => submissions(row.id, id))
                    .reduce(
                      (sum, a) =>
                        sum +
                        a.graded.filter((q) =>
                          q.parts.some(
                            (p) =>
                              p.pending &&
                              !p.aiAwards &&
                              p.answer.type !== 'coding'
                          )
                        ).length,
                      0
                    ),
            quizChanged: row.quizChanged,
            quizId: row.quizId,
            quizTitle: material?.title,
            quizUpdatedAt: material?.updatedAt,
            showAnswers: row.showAnswers,
            showGrades: row.showGrades,
            shuffle: row.shuffle,
            toApprove: waitingAnswers,
            toGrade,
            // As the server's: held grades with every submission graded, once
            // closed or everyone it went to has submitted.
            toRelease:
              gradesHidden &&
              (row.kind === 'marked' || row.points !== undefined) &&
              doneCount > 0 &&
              waitingAnswers === 0 &&
              toGrade === 0 &&
              (isClosed(row) || doneCount >= assigned.length),
          },
        }
      : {}),
    ...(assigned.includes(db.user.id) && !row.draft
      ? {
          mine: {
            // Attempts count answers in the app; after the one paper nothing starts.
            attemptsUsed: [...attempts.values()].filter(
              (a) =>
                a.assignmentId === row.id &&
                a.userId === db.user.id &&
                a.submittedAt &&
                !a.paper
            ).length,
            checkedAt: todoChecks.get(row.id)?.work,
            checkedOff: !!todoChecks.get(row.id)?.work,
            correct: noMark ? undefined : myTotals?.correct,
            countedAttemptId: mine?.id,
            done: !!mine || !!tick,
            doneAt: mine?.submittedAt ?? tick,
            handIn:
              row.kind === 'unmarked' && row.allowUploads
                ? handInOf(row.id, db.user.id)
                : undefined,
            late: isLate(row, mine?.submittedAt ?? tick),
            latePenaltyPct: myPenalty,
            mark:
              myTotals && !noMark
                ? penalised(myTotals.correct, myPenalty)
                : undefined,
            missing:
              row.kind === 'marked' &&
              !mine &&
              !!row.dueAt &&
              Date.parse(row.dueAt) <= Date.now(),
            paperHandedIn: [...attempts.values()].some(
              (a) =>
                a.assignmentId === row.id &&
                a.userId === db.user.id &&
                a.submittedAt &&
                a.paper
            ),
            runningAttemptId: running?.id,
            total: noMark ? undefined : myTotals?.total,
            waitingAnswers: gradesHidden ? 0 : (myTotals?.waitingAnswers ?? 0),
            waitingMarks: gradesHidden ? 0 : (myTotals?.waitingMarks ?? 0),
          },
        }
      : {}),
  };
}

/** A submitted coding part no browser has run and no staff member marked. */
const codingWaits = (part: QuestionPart) =>
  part.answer.type === 'coding' && part.pending === true;

/** The member's browser still owes outputs: never for an attempt the mock
 * submitted itself when its time ran out, which stays with staff. */
const runsCode = (attempt: Attempt) =>
  !!attempt.submittedAt &&
  !attempt.autoSubmitted &&
  !attempt.paper &&
  attempt.graded.some((q) => q.parts.some(codingWaits));

function attemptView(attempt: Attempt, row: Row, viewer: Viewer) {
  const member = viewers(row.workspaceId).find(
    (m) => m.userId === attempt.userId
  );
  const name = member?.name ?? db.user.name;
  const common = {
    assignmentId: row.id,
    autoSubmitted: attempt.autoSubmitted,
    closesAt: row.noLate ? row.dueAt : undefined,
    codingWaiting: runsCode(attempt),
    deadlineAt: attempt.deadlineAt,
    filesDeleted: attempt.filesDeleted,
    id: attempt.id,
    late: isLate(row, attempt.submittedAt),
    latePenaltyPct: penaltyOf(row, attempt.submittedAt),
    now: new Date().toISOString(),
    paper: attempt.paper,
    paperFiles: attempt.paperFiles ?? [],
    removedAssetIds: [],
    startedAt: attempt.startedAt,
    title: row.title,
    userAvatarUrl: member?.avatarUrl,
    userId: attempt.userId,
    userName: name,
    workspaceId: row.workspaceId,
  };
  if (!attempt.submittedAt)
    return {
      ...common,
      answers: attempt.answers,
      correct: 0,
      gradesHidden: false,
      mark: 0,
      questions: (row.questions ?? []).map(learnerView),
      showAnswers: false,
      status: 'running' as const,
      total: 0,
      waitingAnswers: 0,
      waitingMarks: 0,
    } satisfies AssignmentAttempt;
  // Show grades Manual: a member reads their answers alone until release, and
  // until nothing waits (no mark so far, Epo 2026-11-25).
  if (
    !runs(row, viewer) &&
    ((row.showGrades === 'manual' && !row.gradesReleasedAt) ||
      totals(attempt.graded).waitingAnswers > 0)
  )
    return {
      ...common,
      answers: attempt.answers,
      correct: 0,
      gradesHidden: true,
      mark: 0,
      questions: attempt.graded.map((q) => learnerView(q as Question)),
      showAnswers: false,
      status: 'submitted' as const,
      submittedAt: attempt.submittedAt,
      total: 0,
      waitingAnswers: 0,
      waitingMarks: 0,
    } satisfies AssignmentAttempt;
  const staff = runs(row, viewer);
  const show =
    staff ||
    row.showAnswers === 'submitted' ||
    (row.showAnswers === 'closed' && !!closedAtOf(row));
  return {
    ...common,
    ...totals(attempt.graded),
    answers: attempt.answers,
    gradesHidden: false,
    mark: penalised(
      totals(attempt.graded).correct,
      penaltyOf(row, attempt.submittedAt)
    ),
    questions: attempt.graded.map((question) => {
      if (staff) return question;
      if (show) return { ...question, parts: question.parts.map(reviewPart) };
      const learner = learnerView(question);
      return {
        ...learner,
        comment: question.comment,
        commentByName: question.commentByName,
        parts: question.parts.map((part, i) => ({
          ...learner.parts[i],
          awarded: part.awarded,
          pending: part.pending,
        })),
      };
    }),
    showAnswers: show,
    status: 'submitted' as const,
    submittedAt: attempt.submittedAt,
  } satisfies AssignmentAttempt;
}

function partReport(part: QuestionPart, list: Attempt[]): AssignmentPartReport {
  const out: AssignmentPartReport = { partId: part.id };
  const gradedPart = (a: Attempt) =>
    a.graded.flatMap((q) => q.parts).find((p) => p.id === part.id);
  if (part.answer.type === 'mcq') {
    out.options = part.answer.options.map(() => 0);
    for (const a of list) {
      const chosen = a.answers[part.id];
      if (Array.isArray(chosen))
        for (const i of chosen as number[]) out.options[i] += 1;
    }
  } else if (part.answer.type === 'short') {
    const counts = new Map<string, number>();
    for (const a of list) {
      const text = a.answers[part.id];
      const graded = gradedPart(a);
      if (
        typeof text === 'string' &&
        graded &&
        (graded.awarded ?? 0) < part.marks
      )
        counts.set(
          text.trim().toLowerCase(),
          (counts.get(text.trim().toLowerCase()) ?? 0) + 1
        );
    }
    out.wrongAnswers = [...counts]
      .map(([text, count]) => ({ count, text }))
      .sort((a, b) => b.count - a.count);
  } else if (part.answer.type === 'boolean') {
    out.options = [0, 0];
    for (const a of list) {
      const chosen = a.answers[part.id];
      if (typeof chosen === 'boolean') out.options[chosen ? 0 : 1] += 1;
    }
  } else if (modelMarked(part.answer.type)) {
    out.items = (part.markscheme ?? []).map((item, i) => {
      const marked = list.flatMap((a) => {
        const graded = gradedPart(a);
        return graded && !graded.pending ? [graded] : [];
      });
      return {
        awarded: marked.filter((g) => (g.itemAwards?.[i] ?? 0) > 0).length,
        marked: marked.length,
        marks: item.marks,
        text: item.text,
      };
    });
  }
  // The part's mean mark, as the server takes it.
  const marked = list.flatMap((a) => {
    const graded = gradedPart(a);
    return graded && !graded.pending ? [graded] : [];
  });
  const awarded = marked.reduce((sum, g) => sum + (g.awarded ?? 0), 0);
  if (marked.length) out.average = awarded / marked.length;
  return out;
}

function report(row: Row, viewer: Viewer): AssignmentReport {
  sweep(row);
  const assigned = assignedTo(row, viewer);
  const roster = viewers(row.workspaceId);
  const nameOf = (id: string) =>
    roster.find((m) => m.userId === id) ?? {
      avatarUrl: db.user.avatarUrl,
      name: db.user.name,
    };
  const countedRows = assigned.flatMap((id) => {
    const a = counted(row, id);
    return a ? [a] : [];
  });
  const members: AssignmentMemberRow[] = assigned
    .map((id): AssignmentMemberRow => {
      const a = counted(row, id);
      const tick = done.get(row.id)?.get(id);
      const grade = gradeOf(row, id);
      const sum = a ? totals(a.graded) : grade;
      const pct = penaltyOf(
        row,
        a?.submittedAt ?? (row.points === undefined ? undefined : tick)
      );
      const person = nameOf(id);
      return {
        attemptId: a?.id,
        avatarUrl: person.avatarUrl,
        correct: sum?.correct,
        late: isLate(row, a?.submittedAt ?? tick),
        latePenaltyPct: pct,
        mark: sum && penalised(sum.correct, pct),
        minutes: a
          ? Math.max(
              1,
              Math.round(
                (Date.parse(a.submittedAt!) - Date.parse(a.startedAt)) / 60_000
              )
            )
          : undefined,
        missing:
          row.kind === 'marked' &&
          !a &&
          !!row.dueAt &&
          Date.parse(row.dueAt) <= Date.now(),
        name: person.name,
        running: [...attempts.values()].some(
          (x) => x.assignmentId === row.id && x.userId === id && !x.submittedAt
        ),
        submittedAt: a?.submittedAt ?? tick,
        total: sum?.total,
        userId: id,
        ...(row.kind === 'unmarked' && row.allowUploads && tick
          ? {
              files: handInOf(row.id, id),
              filesDeleted: deletedHandIns.has(`${row.id}:${id}`),
            }
          : {}),
        waitingAnswers: submissions(row.id, id).reduce(
          (n, x) => n + totals(x.graded).waitingAnswers,
          0
        ),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const answers: AssignmentAnswerRow[] = [];
  const questions: AssignmentQuestionReport[] = (row.questions ?? []).map(
    (question) => {
      const graded = countedRows.flatMap((a) => {
        const q = a.graded.find((g) => g.id === question.id);
        return q ? [{ attempt: a, q }] : [];
      });
      const score = (q: AssignmentGradedQuestion) =>
        q.parts.reduce((n, p) => n + (p.awarded ?? 0), 0);
      const marks = question.parts.reduce((n, p) => n + p.marks, 0);
      const number = (a: Attempt) =>
        submissions(row.id, a.userId).indexOf(a) + 1;
      // Every answer, so Grading lists every question (Epo 2026-11-19).
      for (const { attempt, q } of graded)
        answers.push({
          ...aiRow(q),
          attemptId: attempt.id,
          attemptNumber: number(attempt),
          awarded: score(q),
          marks,
          questionId: question.id,
          userId: attempt.userId,
          waiting: q.parts.some((p) => p.pending),
        });
      // Another submission's answer still waiting: it can still become the highest.
      for (const attempt of assigned.flatMap((id) => submissions(row.id, id))) {
        const q = attempt.graded.find((g) => g.id === question.id);
        if (q?.parts.some((p) => p.pending) && !countedRows.includes(attempt))
          answers.push({
            ...aiRow(q),
            attemptId: attempt.id,
            attemptNumber: number(attempt),
            awarded: score(q),
            marks,
            questionId: question.id,
            userId: attempt.userId,
            waiting: true,
          });
      }
      return {
        parts: question.parts.map((p) => partReport(p, countedRows)),
        question,
        submitted: graded.length,
      };
    }
  );
  // The mock reads papers at once: one waits only as a seed sets it.
  const papersToRead = [...attempts.values()].filter(
    (a) => a.assignmentId === row.id && a.paper === 'reading'
  ).length;
  return { answers, members, papersToRead, questions };
}

function applyForm(row: Row, body: AssignmentFormReq) {
  row.title = body.title;
  row.dueAt = body.dueAt ?? undefined;
  row.timeLimitMin = body.timeLimitMin ?? undefined;
  row.attempts = body.attempts;
  row.noLate = body.noLate;
  row.latePenaltyPct = body.latePenaltyPct;
  row.assignAll = body.assignAll;
  row.assignees = body.assignees;
  row.marking = body.marking;
  row.showAnswers = body.showAnswers;
  row.showGrades = body.showGrades;
  row.shuffle = body.shuffle;
  row.allowUploads = !!body.allowUploads;
  row.uploadOnly = row.kind === 'marked' && !!body.uploadOnly;
  row.points = body.points ?? undefined;
  // A file's graded quiz keeps its file, its upload and its hand marking.
  if (row.paperFile) {
    row.allowUploads = true;
    row.uploadOnly = true;
    row.marking = 'manual';
    return;
  }
  row.files = body.files.map(({ fileId, materialId }) => ({
    fileId,
    materialId,
  }));
}

/** A file's graded quiz's frozen copy (paperQuestion in the store): one open
 * part worth its marks, its one marking point the file's name. */
function paperQuestion(name: string, marks: number): Question {
  return {
    id: newId('q'),
    labels: 'letters',
    layout: 'paper',
    parts: [
      {
        answer: { accepted: [], type: 'open' },
        blocks: [],
        id: newId('p'),
        marks,
        markscheme: [{ marks, text: name }],
        solution: [],
      },
    ],
    stem: [],
  } as unknown as Question;
}

/** Edits a file's graded quiz's one part and marking point, in its copy and
 * each attempt's graded copy (rewritePaperTx in the store). */
function editPaper(
  row: Row,
  edit: (part: QuestionPart, item: { marks: number; text: string }) => void
) {
  const parts = [
    row.questions?.[0]?.parts[0],
    ...[...attempts.values()]
      .filter((a) => a.assignmentId === row.id)
      .map((a) => a.graded[0]?.parts[0]),
  ];
  for (const part of parts) {
    const item = part?.markscheme?.[0];
    if (part && item) edit(part, item);
  }
}

/** Freezes the quiz as publishing does. */
function freeze(row: Row) {
  const material = db.materials.find((mt) => mt.id === row.quizId);
  if (material) row.questions = db.quizFromMaterial(material).questions;
}

function hasCoding(questions?: Question[]) {
  return questions?.some((question) =>
    question.parts.some((part) => part.answer.type === 'coding')
  );
}

function codingQuiz(id?: string) {
  const quiz = db.materials.find((mt) => mt.id === id && mt.kind === 'quiz');
  return quiz && hasCoding(db.quizFromMaterial(quiz).questions);
}

const onlineOnly = () =>
  HttpResponse.json(
    { detail: 'coding questions require online submissions', status: 422 },
    { status: 422 }
  );

/** The Dashboard's "assigned" Activity rows. */
export function assignmentActivity(workspaceId: string): WorkspaceActivity[] {
  seed();
  return [...rows.values()]
    .filter((row) => row.workspaceId === workspaceId && !row.draft)
    .map((row) => ({
      assignmentId: row.id,
      at: row.postedAt,
      kind: 'assigned' as const,
      title: row.title,
    }));
}

/** An assignment's title, as Agent activity names it; null once gone. */
export function assignmentTitle(id: string): string | null {
  seed();
  return rows.get(id)?.title ?? null;
}

/** The titles of the published graded quizzes that show one of these files. */
export function gradedQuizzesShowing(fileIds: string[]) {
  seed();
  return [...rows.values()]
    .filter(({ draft, questions }) => {
      const shown = draft ? '' : JSON.stringify(questions ?? []);
      return fileIds.some((id) => shown.includes(`"${id}"`));
    })
    .map((row) => row.title);
}

/** An assignment's kind beside its title in Agent activity; null once gone. */
export function assignmentKind(id: string) {
  seed();
  return rows.get(id)?.kind ?? null;
}

/** GET /api/recent: a graded quiz's own quiz lists nowhere (migration 0174). */
export function recentFor(url: string) {
  const page = db.listRecent(new URL(url));
  const owned = new Set(
    db.materials.filter((mt) => mt.assignmentId).map((mt) => mt.id)
  );
  return {
    ...page,
    items: page.items.filter(
      (item) => !item.material || !owned.has(item.material.id)
    ),
  };
}

/** A workspace's rows for this viewer: a member lists no hidden one. */
export function workspaceMaterialRefs(wsId: string, viewer: Viewer) {
  const refs: MaterialRef[] = db.materials
    // A graded quiz's own quiz lists nowhere.
    .filter(
      (mt) =>
        mt.workspaceId === wsId && !mt.parentMaterialId && !mt.assignmentId
    )
    .map((mt) => ({
      createdAt: mt.createdAt,
      hidden: mt.hidden,
      id: mt.id,
      kind: mt.kind,
      maxDepth: mt.maxDepth,
      nodeCount: mt.nodeCount,
      position: mt.position,
      sizeBytes: mt.contentBytes,
      title: mt.title,
      topicId: mt.topicId,
    }))
    .filter((ref) => viewerIn(wsId, viewer) === 'owner' || !ref.hidden)
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
  return refs;
}

/** A name the app makes up takes the next number beside one the workspace
 * lists, as the server's DisambiguateMaterialTitle (Epo 2026-11-20: names
 * typed may repeat). */
export function numberedTitle(wsId: string, title: string) {
  const listed = new Set(
    workspaceMaterialRefs(wsId, 'owner').map((ref) =>
      ref.title.trim().toLowerCase()
    )
  );
  let candidate = title;
  for (let n = 2; listed.has(candidate.trim().toLowerCase()); n++)
    candidate = `${title} ${n}`;
  return candidate;
}

/** A submission's file for its marks (Epo 2026-11-25): staff's shared marks,
 * which its member reads only. Null for any other file. */
export function submissionMarkScope(fileId: string) {
  seed();
  for (const a of attempts.values())
    if (a.paperFiles?.some((f) => f.id === fileId))
      return { readOnly: a.userId === db.user.id };
  for (const byUser of handIns.values())
    for (const [userId, files] of byUser)
      if (files.some((f) => f.id === fileId))
        return { readOnly: userId === db.user.id };
  return null;
}

/** The viewer's hand-in files on the Files page (Epo 2026-11-25): only ones
 * left unhanded when their assignment closed, free and deletable; handed-in
 * work is on its assignment's page. */
export function submittedPapers(): SubmittedPaper[] {
  seed();
  const workspaceName = (id: string) =>
    db.workspaces.find((w) => w.id === id)?.name ?? '';
  const items: SubmittedPaper[] = [];
  for (const [assignmentId, byUser] of handIns) {
    const row = rows.get(assignmentId);
    if (!row) continue;
    if (done.get(assignmentId)?.has(db.user.id) || !isClosed(row)) continue;
    for (const f of byUser.get(db.user.id) ?? [])
      items.push({
        assignmentId,
        bytes: f.sizeBytes,
        createdAt: row.postedAt,
        id: f.id,
        kind: f.kind,
        name: f.name,
        quizName: row.title,
        workspaceId: row.workspaceId,
        workspaceName: workspaceName(row.workspaceId),
      });
  }
  return items;
}

/** A class's Submission files (Epo 2026-12-02, S1): submissions with
 * uploaded files, every member's for staff, the viewer's own otherwise,
 * newest assignment first, each one's newest first, with its assignment's
 * size over the filtered ones. */
function submissionList(
  workspaceId: string,
  staff: boolean
): Omit<Submission, 'assignmentBytes'>[] {
  seed();
  const roster = viewers(workspaceId);
  const nameOf = (id: string) =>
    roster.find((m) => m.userId === id)?.name ?? db.user.name;
  const size = (files: PaperFile[]) =>
    files.reduce((sum, f) => sum + f.sizeBytes, 0);
  const out: Omit<Submission, 'assignmentBytes'>[] = [];
  for (const a of attempts.values()) {
    const row = rows.get(a.assignmentId);
    const files = a.paperFiles ?? [];
    if (!row || row.workspaceId !== workspaceId || !a.submittedAt) continue;
    if (!files.length || (!staff && a.userId !== db.user.id)) continue;
    out.push({
      assignmentId: row.id,
      assignmentTitle: row.title,
      attemptId: a.id,
      files,
      graded: row.kind === 'marked' || row.points !== undefined,
      memberId: a.userId,
      memberName: nameOf(a.userId),
      sizeBytes: size(files),
      submittedAt: a.submittedAt,
    });
  }
  for (const [assignmentId, byUser] of handIns) {
    const row = rows.get(assignmentId);
    if (!row || row.workspaceId !== workspaceId) continue;
    for (const [userId, files] of byUser) {
      const at = done.get(assignmentId)?.get(userId);
      if (!at || !files.length || (!staff && userId !== db.user.id)) continue;
      out.push({
        assignmentId,
        assignmentTitle: row.title,
        files,
        graded: row.kind === 'marked' || row.points !== undefined,
        memberId: userId,
        memberName: nameOf(userId),
        sizeBytes: size(files),
        submittedAt: at,
      });
    }
  }
  return out;
}

const gone = () => new HttpResponse(null, { status: 404 });
const conflict = (code: string, detail: string) =>
  HttpResponse.json(
    { detail, errors: [{ message: code }], status: 409, title: 'Conflict' },
    { status: 409 }
  );

export const assignmentHandlers = (viewer: Viewer) => {
  const rowOf = (id: unknown) => {
    seed();
    return rows.get(String(id));
  };
  const attemptOf = (id: unknown) => {
    seed();
    const attempt = attempts.get(String(id));
    const row = attempt && rows.get(attempt.assignmentId);
    if (row) sweep(row);
    return attempt && row ? { attempt, row } : null;
  };
  return [
    http.get('/api/todo', () => {
      seed();
      const workspaces = db.workspaces
        .map((ws) => ({
          iconId: ws.iconId,
          iconImageUrl: ws.iconImageUrl,
          items: [...rows.values()]
            .filter((row) => row.workspaceId === ws.id)
            .map((row) => toAssignment(row, viewer))
            .filter(
              (a) =>
                (a.manage?.toApprove ?? 0) > 0 ||
                (a.manage?.toGrade ?? 0) > 0 ||
                (a.mine && !a.draft && !a.closedAt)
            ),
          manages: viewerIn(ws.id, viewer) === 'owner' && ws.kind === 'class',
          name: ws.name,
          workspaceId: ws.id,
        }))
        .filter((ws) => ws.items.length > 0);
      return HttpResponse.json({ workspaces } satisfies TodoList);
    }),
    // The Done tab: done, ticked off or closed, sorted, filtered and paged like
    // the server.
    http.get('/api/todo/done', ({ request }) => {
      seed();
      const search = new URL(request.url).searchParams;
      const list = (key: string) =>
        (search.get(key) ?? '').split(',').filter(Boolean);
      const kinds = list('type').map((t) =>
        t === 'quiz' ? 'marked' : 'unmarked'
      );
      const asc = search.get('dir') === 'asc';
      const at = (a: Assignment) =>
        Date.parse(a.mine?.doneAt ?? a.mine?.checkedAt ?? a.closedAt ?? '') ||
        0;
      const done = [...rows.values()]
        .map((row) => toAssignment(row, viewer))
        .filter(
          (a) =>
            a.mine &&
            !a.draft &&
            (a.mine.done || a.mine.checkedOff || a.closedAt) &&
            (kinds.length === 0 || kinds.includes(a.kind)) &&
            at(a) > (todoHidden.get(a.id) ?? -1)
        )
        .sort((a, b) => (asc ? 1 : -1) * (at(a) - at(b)));
      const offset = Number(search.get('cursor') ?? 0);
      const page = done.slice(offset, offset + 30);
      const workspaces: TodoWorkspace[] = [];
      for (const a of page) {
        let ws = workspaces.find((w) => w.workspaceId === a.workspaceId);
        if (!ws) {
          const source = db.workspaces.find((w) => w.id === a.workspaceId);
          ws = {
            iconId: source?.iconId ?? '',
            iconImageUrl: source?.iconImageUrl,
            items: [],
            manages:
              !!source &&
              viewerIn(source.id, viewer) === 'owner' &&
              source.kind === 'class',
            name: source?.name ?? '',
            workspaceId: a.workspaceId,
          };
          workspaces.push(ws);
        }
        ws.items.push(a);
      }
      return HttpResponse.json({
        nextCursor: offset + 30 < done.length ? String(offset + 30) : undefined,
        workspaces,
      } satisfies TodoDonePage);
    }),
    // Filtered and paged as the server does (Epo 2026-11-13), 50 a page.
    http.get('/api/workspaces/:id/assignments', ({ params, request }) => {
      seed();
      const url = new URL(request.url);
      const closed = url.searchParams.get('closed') === 'true';
      const done = url.searchParams.get('done') === 'true';
      const topics = (url.searchParams.get('topic') ?? '')
        .split(',')
        .filter(Boolean);
      const kind = url.searchParams.get('kind');
      // Staff's To grade: what waits on them, open or closed.
      const pending = url.searchParams.get('pending') === 'true';
      const sort = url.searchParams.get('sort');
      const ascending = url.searchParams.get('dir') !== 'desc';
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      const staff =
        viewerIn(String(params.id), viewer) === 'owner' &&
        isClass(String(params.id));
      const all = [...rows.values()]
        .filter((row) => row.workspaceId === params.id)
        .filter((row) => staff || !row.draft)
        .map((row) => toAssignment(row, viewer))
        .filter((a) => a.manage || a.mine)
        .filter((a) => closed || pending || !a.closed)
        .filter((a) => done || pending || !a.mine?.done)
        .filter(
          (a) =>
            !pending ||
            (!!a.manage &&
              (a.manage.toApprove > 0 ||
                a.manage.toGrade > 0 ||
                a.manage.toRelease))
        )
        .filter(
          (a) =>
            topics.length === 0 || a.topicIds.some((t) => topics.includes(t))
        )
        .filter((a) => !kind || a.kind === kind)
        .sort((a, b) => {
          if (a.closed !== b.closed) return a.closed ? 1 : -1;
          // A column's order, as the server's; none last either way.
          if (sort) {
            const value = (x: Assignment) =>
              sort === 'title'
                ? x.title.toLowerCase()
                : sort === 'kind'
                  ? x.kind
                  : sort === 'topic'
                    ? db.topics.find((t) => t.id === x.topicIds[0])?.name
                    : sort === 'posted'
                      ? x.postedAt
                      : x.dueAt;
            const p = value(a);
            const q = value(b);
            if (!p || !q) return p === q ? 0 : p ? -1 : 1;
            const by = p.localeCompare(q);
            return ascending ? by : -by;
          }
          if (!a.dueAt) return 1;
          if (!b.dueAt) return -1;
          return a.closed
            ? Date.parse(b.dueAt) - Date.parse(a.dueAt)
            : Date.parse(a.dueAt) - Date.parse(b.dueAt);
        });
      const PAGE = 50;
      return HttpResponse.json({
        items: all.slice(offset, offset + PAGE),
        members: staff ? viewers(String(params.id)).length : undefined,
        nextCursor:
          offset + PAGE < all.length ? String(offset + PAGE) : undefined,
      } satisfies AssignmentList);
    }),
    // Existing file: a workspace file as a graded quiz's question paper.
    http.post('/api/files/:id/graded-quiz', async ({ params, request }) => {
      const file = db.files.find((f) => f.id === params.id);
      if (!file?.workspaceId) return gone();
      const { gradedQuiz } = (await request.json()) as {
        gradedQuiz: AssignmentFormReq;
      };
      const marks = gradedQuiz.totalMarks ?? 0;
      seed();
      const row = addRow(file.workspaceId, { ...gradedQuiz, kind: 'marked' });
      row.paperFile = true;
      row.files = [{ fileId: file.id }];
      row.allowUploads = true;
      row.uploadOnly = true;
      row.marking = 'manual';
      row.questions = [paperQuestion(file.name, marks)];
      return HttpResponse.json(toAssignment(row, viewer), { status: 201 });
    }),
    // Existing quiz: a copy of a workspace quiz made into a new graded quiz.
    http.post('/api/quizzes/:id/graded-copy', async ({ params, request }) => {
      const source = db.materials.find(
        (mt) => mt.id === params.id && mt.kind === 'quiz'
      );
      if (!source) return gone();
      const { gradedQuiz } = (await request.json()) as {
        gradedQuiz: AssignmentFormReq;
      };
      if (!gradedQuiz.draft && gradedQuiz.allowUploads && codingQuiz(source.id))
        return onlineOnly();
      const copy = db.makeMaterial({
        ...source,
        assignmentId: undefined,
        content: structuredClone(source.content),
        createdAt: new Date().toISOString(),
        hidden: true,
        id: newId('qz'),
        title: gradedQuiz.title || source.title,
      });
      db.materials.unshift(copy);
      const id = addMockGradedQuiz(source.workspaceId, gradedQuiz, copy.id);
      const row = rowOf(id);
      if (!row) return gone();
      return HttpResponse.json(
        { ...toAssignment(row, viewer), droppedAssets: [] },
        { status: 201 }
      );
    }),
    http.post(
      '/api/workspaces/:id/assignments',
      async ({ params, request }) => {
        seed();
        const body = (await request.json()) as AssignmentFormReq;
        const wsId = String(params.id);
        // Only a class's staff give out work.
        if (!(viewerIn(wsId, viewer) === 'owner' && isClass(wsId)))
          return new HttpResponse(null, { status: 403 });
        if (!body.draft && body.allowUploads && codingQuiz(body.quizId))
          return onlineOnly();
        const row = addRow(wsId, body);
        return HttpResponse.json(toAssignment(row, viewer), { status: 201 });
      }
    ),
    http.get('/api/assignments/:id', ({ params }) => {
      const row = rowOf(params.id);
      if (!row) return gone();
      const out = toAssignment(row, viewer);
      return runs(row, viewer) || out.mine ? HttpResponse.json(out) : gone();
    }),
    http.put('/api/assignments/:id', async ({ params, request }) => {
      const row = rowOf(params.id);
      if (!row) return gone();
      const body = (await request.json()) as AssignmentFormReq;
      if (!row.draft && body.allowUploads && hasCoding(row.questions))
        return onlineOnly();
      // A file's graded quiz's new total: the marks given stay, none above it.
      const marks = body.totalMarks;
      if (row.paperFile && marks !== undefined) {
        const highest = Math.max(
          0,
          ...[...attempts.values()]
            .filter((a) => a.assignmentId === row.id && a.submittedAt)
            .map((a) => totals(a.graded).correct)
        );
        if (highest > marks)
          return HttpResponse.json(
            {
              detail: "the total can't go below a mark already given",
              errors: [{ message: 'total_below_mark' }],
              status: 409,
            },
            { status: 409 }
          );
        editPaper(row, (part, item) => {
          part.marks = marks;
          item.marks = marks;
        });
      }
      applyForm(row, body);
      return HttpResponse.json(toAssignment(row, viewer));
    }),
    // Change file: another workspace file as the question paper.
    http.put('/api/assignments/:id/paper-file', async ({ params, request }) => {
      const row = rowOf(params.id);
      if (!row?.paperFile) return gone();
      const { fileId } = (await request.json()) as PaperFileReq;
      const file = db.files.find(
        (f) => f.id === fileId && f.workspaceId === row.workspaceId
      );
      if (!file)
        return HttpResponse.json(
          { detail: 'a file is not in this workspace', status: 422 },
          { status: 422 }
        );
      row.files = [{ fileId }];
      editPaper(row, (_, item) => {
        item.text = file.name;
      });
      return HttpResponse.json(toAssignment(row, viewer));
    }),
    http.delete('/api/assignments/:id', ({ params }) => {
      rows.delete(String(params.id));
      for (const [id, a] of attempts)
        if (a.assignmentId === params.id) attempts.delete(id);
      return new HttpResponse(null, { status: 204 });
    }),
    http.post('/api/assignments/:id/publish', ({ params }) => {
      const row = rowOf(params.id);
      if (!row) return gone();
      if (row.allowUploads && codingQuiz(row.quizId)) return onlineOnly();
      if (row.kind === 'marked') freeze(row);
      row.draft = false;
      row.postedAt = new Date().toISOString();
      return HttpResponse.json(toAssignment(row, viewer));
    }),
    http.post('/api/assignments/:id/republish', ({ params }) => {
      const row = rowOf(params.id);
      if (!row) return gone();
      if (row.allowUploads && codingQuiz(row.quizId)) return onlineOnly();
      freeze(row);
      row.postedAt = new Date().toISOString();
      // The stream's word to whoever is taking it, as closing has it.
      if (
        [...attempts.values()].some(
          (a) => a.assignmentId === row.id && !a.submittedAt
        )
      )
        window.dispatchEvent(
          new CustomEvent('capy:mock-stream', {
            detail: { assignmentId: row.id, type: 'assignment_republished' },
          })
        );
      return HttpResponse.json(toAssignment(row, viewer));
    }),
    http.put('/api/assignments/:id/closed', async ({ params, request }) => {
      const row = rowOf(params.id);
      if (!row) return gone();
      const { closed } = (await request.json()) as { closed: boolean };
      if (!closed && closedForGoodOf(row))
        return conflict(
          'assignment_closed_for_good',
          'this assignment closed for good 30 days after its due date or close'
        );
      row.closedAt = closed ? new Date().toISOString() : undefined;
      if (closed) row.billedAt ??= row.closedAt;
      // Under Do not show nothing is released (Epo 2026-11-14).
      if (closed && row.showAnswers !== 'never')
        row.releasedAt ??= new Date().toISOString();
      // The stream's word to whoever is taking it (`publishAssignmentClosed`).
      if (
        closed &&
        [...attempts.values()].some(
          (a) => a.assignmentId === row.id && !a.submittedAt
        )
      )
        window.dispatchEvent(
          new CustomEvent('capy:mock-stream', {
            detail: { assignmentId: row.id, type: 'assignment_closed' },
          })
        );
      return HttpResponse.json(toAssignment(row, viewer));
    }),
    http.post('/api/assignments/:id/release-grades', ({ params }) => {
      const row = rowOf(params.id);
      if (!row) return gone();
      if (row.showGrades === 'manual')
        row.gradesReleasedAt ??= new Date().toISOString();
      return HttpResponse.json(toAssignment(row, viewer));
    }),
    // Staff grade a member on a graded Assignment (Epo 2026-11-14).
    http.put(
      '/api/assignments/:id/grades/:userId',
      async ({ params, request }) => {
        const row = rowOf(params.id);
        if (!row || !runs(row, viewer)) return gone();
        const { points } = (await request.json()) as { points?: number };
        if (row.points === undefined || (points ?? 0) > row.points)
          return HttpResponse.json(
            { detail: 'this assignment is not graded', status: 422 },
            { status: 422 }
          );
        const of = grades.get(row.id) ?? new Map<string, number>();
        if (points === undefined) of.delete(String(params.userId));
        else of.set(String(params.userId), points);
        grades.set(row.id, of);
        return new HttpResponse(null, { status: 204 });
      }
    ),
    http.put('/api/assignments/:id/done', async ({ params, request }) => {
      seed();
      const id = String(params.id);
      const body = (await request.json()) as { done: boolean };
      const row = rowOf(id);
      if (row && isClosed(row))
        return HttpResponse.json(
          { code: 'assignment_closed', message: 'this assignment is closed' },
          { status: 409 }
        );
      // A quiz is done when it is submitted.
      if (row?.kind === 'marked')
        return new HttpResponse(null, { status: 400 });
      if (row?.allowUploads && row.kind === 'unmarked') {
        // Hand in is final (Epo 2026-11-25).
        if (!body.done)
          return HttpResponse.json(
            {
              code: 'hand_in_final',
              message: "work you submitted can't be taken back",
            },
            { status: 409 }
          );
        if (!handInOpen(id) || !handInOf(id, db.user.id).length)
          return HttpResponse.json(
            {
              code: 'hand_in_closed',
              message: 'this assignment no longer takes your files',
            },
            { status: 409 }
          );
      }
      const ticks = done.get(id) ?? new Map<string, string>();
      if (body.done) ticks.set(db.user.id, new Date().toISOString());
      else ticks.delete(db.user.id);
      done.set(id, ticks);
      return new HttpResponse(null, { status: 204 });
    }),
    // Off the caller's Done tab; nothing else changes.
    http.post('/api/todo/done/hide', async ({ request }) => {
      seed();
      const { ids } = (await request.json()) as { ids: string[] };
      for (const id of ids) todoHidden.set(id, Date.now());
      return new HttpResponse(null, { status: 204 });
    }),
    // A To do tick that isn't the work: nothing is submitted or handed in.
    http.put('/api/assignments/:id/todo-check', async ({ params, request }) => {
      seed();
      const row = rowOf(params.id);
      if (!row) return gone();
      const body = (await request.json()) as {
        approvals?: boolean;
        checked: boolean;
      };
      const side = body.approvals ? 'approvals' : 'work';
      const ticks = todoChecks.get(row.id) ?? {};
      ticks[side] = body.checked ? new Date().toISOString() : undefined;
      todoChecks.set(row.id, ticks);
      return new HttpResponse(null, { status: 204 });
    }),
    http.post('/api/assignments/:id/start', async ({ params, request }) => {
      const { upload } = (await request.json().catch(() => ({}))) as {
        upload?: boolean;
      };
      const row = rowOf(params.id);
      if (!row) return gone();
      sweep(row);
      const running = [...attempts.values()].find(
        (a) =>
          a.assignmentId === row.id && a.userId === db.user.id && !a.submittedAt
      );
      if (running) return HttpResponse.json(attemptView(running, row, viewer));
      if (closedAtOf(row))
        return conflict('assignment_closed', 'This assignment is closed.');
      if (row.uploadOnly && !upload)
        return HttpResponse.json(
          { detail: 'this assignment takes uploads only', status: 422 },
          { status: 422 }
        );
      // The first start picks the way for good: attempts are for answers in
      // the app, and a paper is handed in once.
      const handed = [...attempts.values()].filter(
        (a) => a.assignmentId === row.id && a.userId === db.user.id
      );
      const online = handed.filter((a) => !a.paper).length;
      if (handed.some((a) => a.paper))
        return conflict(
          'paper_handed_in',
          'You have submitted your paper already.'
        );
      if (upload && online > 0)
        return conflict(
          'answered_online',
          'You answer this assignment online.'
        );
      if (!upload && online >= row.attempts)
        return conflict('assignment_no_attempts', 'No attempts are left.');
      const attempt: Attempt = {
        answers: {},
        assignmentId: row.id,
        autoSubmitted: false,
        deadlineAt: row.timeLimitMin
          ? new Date(Date.now() + row.timeLimitMin * 60_000).toISOString()
          : undefined,
        graded: [],
        id: newId('at'),
        ...(upload && row.allowUploads
          ? { paper: 'upload' as const, paperFiles: [] }
          : {}),
        startedAt: new Date().toISOString(),
        userId: db.user.id,
      };
      attempts.set(attempt.id, attempt);
      return HttpResponse.json(attemptView(attempt, row, viewer));
    }),
    // The AI's mark on every waiting part: full marks on its first point only.
    http.post('/api/assignments/:id/mark-with-ai', ({ params }) => {
      const row = rowOf(params.id);
      if (!row || !runs(row, viewer)) return gone();
      let total = 0;
      for (const attempt of attempts.values()) {
        if (attempt.assignmentId !== params.id) continue;
        for (const q of attempt.graded)
          for (const part of q.parts) {
            if (!part.pending || part.aiAwards || part.answer.type === 'coding')
              continue;
            part.aiAwards = (part.markscheme ?? []).map((item, i) =>
              i === 0 ? item.marks : 0
            );
            delete part.aiError;
            part.aiComment = 'Offered two answers for one point.';
            total++;
          }
      }
      return HttpResponse.json({ total });
    }),
    http.post(
      '/api/assignments/:id/approve-ai-marks',
      async ({ params, request }) => {
        const row = rowOf(params.id);
        if (!row || !runs(row, viewer)) return gone();
        const { questionId } = (await request.json()) as {
          questionId: string;
        };
        let approved = 0;
        for (const attempt of attempts.values()) {
          if (attempt.assignmentId !== params.id) continue;
          const q = attempt.graded.find((g) => g.id === questionId);
          if (!q?.parts.some((p) => p.pending) || !aiRow(q).aiMarked) continue;
          q.parts = q.parts.map((part) => {
            if (!part.pending) return part;
            const { pending: _, ...rest } = part;
            const items = part.aiAwards ?? [];
            return {
              ...rest,
              awarded: items.reduce((sum, v) => sum + v, 0),
              itemAwards: items,
              markedBy: db.user.id,
            };
          });
          approved++;
        }
        return HttpResponse.json({ approved });
      }
    ),
    http.get('/api/assignments/:id/report', ({ params }) => {
      const row = rowOf(params.id);
      if (!row || !runs(row, viewer)) return gone();
      return HttpResponse.json(report(row, viewer));
    }),
    http.get('/api/assignment-attempts/:id', ({ params }) => {
      const found = attemptOf(params.id);
      if (!found) return gone();
      return HttpResponse.json(attemptView(found.attempt, found.row, viewer));
    }),
    http.get('/api/assignment-attempts/:id/coding-inputs', ({ params }) => {
      const found = attemptOf(params.id);
      if (!found || found.attempt.userId !== db.user.id) return gone();
      if (!runsCode(found.attempt)) return HttpResponse.json({ parts: {} });
      // Only the parts still waiting for this browser's outputs.
      return HttpResponse.json(
        codingInputs(
          found.attempt.graded.map((q) => ({
            ...q,
            parts: q.parts.filter(codingWaits),
          })) as Question[]
        )
      );
    }),
    http.post(
      '/api/assignment-attempts/:id/coding-results',
      async ({ params, request }) => {
        const found = attemptOf(params.id);
        if (!found || found.attempt.userId !== db.user.id) return gone();
        if (!runsCode(found.attempt))
          return HttpResponse.json(
            attemptView(found.attempt, found.row, viewer)
          );
        const { outputs } = (await request.json()) as {
          outputs: Record<string, (string | null)[]>;
        };
        const { answers } = found.attempt;
        found.attempt.graded = found.attempt.graded.map((q) => ({
          ...q,
          parts: q.parts.map((part) => {
            const saved = answers[part.id];
            const sent = outputs[part.id];
            if (!sent || !codingWaits(part) || !isCodingSubmission(saved))
              return part;
            const { pending: _p, ...rest } = part;
            answers[part.id] = { outputs: sent, source: saved.source };
            return gradeClosedPart(rest, answers[part.id], 'assignment');
          }),
        }));
        return HttpResponse.json(attemptView(found.attempt, found.row, viewer));
      }
    ),
    http.put(
      '/api/assignment-attempts/:id/answers',
      async ({ params, request }) => {
        const found = attemptOf(params.id);
        if (!found) return gone();
        if (found.attempt.submittedAt)
          return conflict(
            'attempt_finished',
            'This attempt has been submitted.'
          );
        const { answers } = (await request.json()) as { answers: Answers };
        found.attempt.answers = answers;
        return new HttpResponse(null, { status: 204 });
      }
    ),
    // Done stores a drawing part's board (and image); its answer is the id.
    http.put(
      '/api/assignment-attempts/:id/drawings/:partId',
      async ({ params, request }) => {
        const found = attemptOf(params.id);
        if (!found) return gone();
        if (found.attempt.submittedAt)
          return conflict(
            'attempt_finished',
            'This attempt has been submitted.'
          );
        // As the server: only a part its drawing is stored under takes one,
        // never a later part sharing that canvas.
        const partId = String(params.partId);
        const question = found.row.questions?.find((q) =>
          q.parts.some((part) => part.id === partId)
        );
        const part = question?.parts.find((item) => item.id === partId);
        if (
          !(question && part && drawingParts(question).get(partId) === partId)
        )
          return HttpResponse.json(
            { detail: 'that part takes no drawing', status: 422 },
            { status: 422 }
          );
        const body = (await request.json()) as {
          board: BoardJson;
          image: string;
          pictures?: { data: string; sourceId: string }[];
        };
        return HttpResponse.json({
          id: keepMockDrawing(partId, body.board, body.image, body.pictures),
        });
      }
    ),
    http.delete(
      '/api/assignment-attempts/:id/drawings/:partId',
      ({ params }) => {
        const found = attemptOf(params.id);
        if (!found) return gone();
        delete found.attempt.answers[String(params.partId)];
        return new HttpResponse(null, { status: 204 });
      }
    ),
    http.get('/api/drawings', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const list = (name: string) => query.get(name)?.split(',');
      const workspaces = list('workspaces');
      const locations = list('location');
      return HttpResponse.json({
        count: markedDrawings.length,
        items: markedDrawings
          .filter(
            (d) =>
              (!workspaces || workspaces.includes(d.workspaceId ?? '')) &&
              (!locations ||
                locations.includes(d.workspaceId ? 'workspace' : 'standalone'))
          )
          .map((d) => ({ ...d, imageUrl: mockDrawingImages.get(d.id) })),
        totalBytes: markedDrawings.reduce((sum, d) => sum + d.bytes, 0),
      });
    }),
    http.delete('/api/drawings/:id', ({ params }) => {
      const i = markedDrawings.findIndex((d) => d.id === params.id);
      if (i < 0) return gone();
      markedDrawings.splice(i, 1);
      mockDrawings.delete(String(params.id));
      return HttpResponse.json({ deleted: 1 });
    }),
    http.delete('/api/drawings', () => {
      const deleted = markedDrawings.length;
      for (const d of markedDrawings.splice(0)) mockDrawings.delete(d.id);
      return HttpResponse.json({ deleted });
    }),
    // Its board as board JSON, as drawings.go keeps it in the row.
    http.get('/api/drawings/:id/board', ({ params }) => {
      const board = mockDrawings.get(String(params.id));
      if (board === undefined) return gone();
      return HttpResponse.json(boardToJson(fromBase64(board)));
    }),
    http.get('/api/drawings/:id', ({ params }) => {
      const board = mockDrawings.get(String(params.id));
      if (board === undefined) return gone();
      return HttpResponse.json({
        bytes: board.length,
        id: params.id,
        imageUrl: mockDrawingImages.get(String(params.id)),
        partId: '',
        // Each as a link, as the gateway's presigned ones are.
        pictures: (mockDrawingPictures.get(String(params.id)) ?? []).map(
          ({ data, sourceId }) => ({
            sourceId,
            url: `data:${pictureType(data)};base64,${data}`,
          })
        ),
      });
    }),
    http.delete('/api/assignment-attempts/:id/paper/:fileId', ({ params }) => {
      const found = attemptOf(params.id);
      if (found?.attempt.paper !== 'upload') return gone();
      found.attempt.paperFiles = (found.attempt.paperFiles ?? []).filter(
        (f) => f.id !== params.fileId
      );
      return new HttpResponse(null, { status: 204 });
    }),
    http.get(
      '/api/assignment-attempts/:id/paper/:fileId/links',
      ({ params }) => {
        const url = paperUrls.get(String(params.fileId)) ?? scan();
        return HttpResponse.json({
          expiresAt: new Date(Date.now() + LINK_TTL_MS).toISOString(),
          previewUrl: markedCopies.get(String(params.fileId)),
          url,
        });
      }
    ),
    http.get('/api/workspaces/:id/submission-files', ({ params, request }) => {
      const id = String(params.id);
      const url = new URL(request.url);
      const list = (key: string) =>
        (url.searchParams.get(key) ?? '').split(',').filter(Boolean);
      // A visitor of the class (no role in it) gets an empty tab, as on the
      // server.
      if (!db.workspaces.find((ws) => ws.id === id)?.role)
        return HttpResponse.json({ assignments: [], items: [] });
      const staff = viewerIn(id, viewer) === 'owner' && isClass(id);
      const all = submissionList(id, staff);
      const assignments = list('assignment');
      const members = list('member');
      const shown = all
        .filter(
          (row) => !assignments.length || assignments.includes(row.assignmentId)
        )
        .filter((row) => !members.length || members.includes(row.memberId));
      const bytes = new Map<string, number>();
      const newest = new Map<string, string>();
      for (const row of shown) {
        bytes.set(
          row.assignmentId,
          (bytes.get(row.assignmentId) ?? 0) + row.sizeBytes
        );
        if ((newest.get(row.assignmentId) ?? '') < row.submittedAt)
          newest.set(row.assignmentId, row.submittedAt);
      }
      const items = shown
        .map((row) => ({
          ...row,
          assignmentBytes: bytes.get(row.assignmentId) ?? 0,
        }))
        .sort(
          (x, y) =>
            (newest.get(y.assignmentId) ?? '').localeCompare(
              newest.get(x.assignmentId) ?? ''
            ) ||
            y.assignmentId.localeCompare(x.assignmentId) ||
            y.submittedAt.localeCompare(x.submittedAt)
        );
      const options = (pairs: [string, string][]) =>
        [...new Map(pairs)].map(([value, name]) => ({ id: value, name }));
      return HttpResponse.json({
        assignments: options(
          all.map((r) => [r.assignmentId, r.assignmentTitle])
        ),
        items,
        members: staff
          ? options(all.map((r) => [r.memberId, r.memberName]))
          : undefined,
      });
    }),
    http.delete(
      '/api/workspaces/:id/submission-files/:assignmentId/:memberId',
      ({ params }) => {
        seed();
        const assignmentId = String(params.assignmentId);
        const memberId = String(params.memberId);
        for (const a of attempts.values())
          if (
            a.assignmentId === assignmentId &&
            a.userId === memberId &&
            a.submittedAt &&
            a.paperFiles?.length
          ) {
            if (a.paper === 'reading')
              return conflict(
                'paper_reading',
                "this paper hasn't been read yet"
              );
            a.paperFiles = [];
            a.filesDeleted = true;
            return new HttpResponse(null, { status: 204 });
          }
        if (handInOf(assignmentId, memberId).length) {
          setHandIn(assignmentId, memberId, []);
          deletedHandIns.add(`${assignmentId}:${memberId}`);
          return new HttpResponse(null, { status: 204 });
        }
        return gone();
      }
    ),
    http.delete('/api/assignments/:id/hand-in/:fileId', ({ params }) => {
      const id = String(params.id);
      if (!handInOpen(id)) return gone();
      setHandIn(
        id,
        db.user.id,
        handInOf(id, db.user.id).filter((f) => f.id !== params.fileId)
      );
      return new HttpResponse(null, { status: 204 });
    }),
    http.get('/api/assignments/:id/hand-in/:fileId/links', ({ params }) =>
      HttpResponse.json({
        expiresAt: new Date(Date.now() + LINK_TTL_MS).toISOString(),
        previewUrl: markedCopies.get(String(params.fileId)),
        url: paperUrls.get(String(params.fileId)) ?? scan(),
      })
    ),
    // Staff store a Word submission's PDF copy once (C1).
    http.post('/api/files/:id/marked-copy', async ({ params, request }) => {
      const id = String(params.id);
      if (submissionMarkScope(id)?.readOnly !== false) return gone();
      if (markedCopies.has(id))
        return conflict('marked_copy_taken', 'this file already has its copy');
      markedCopies.set(id, URL.createObjectURL(await request.blob()));
      return new HttpResponse(null, { status: 204 });
    }),
    // Only a hand-in file left unhanded at the close goes (Epo 2026-11-25).
    http.delete('/api/papers/:id', ({ params }) => {
      const left = submittedPapers().find((item) => item.id === params.id);
      if (!left) return gone();
      setHandIn(
        left.assignmentId,
        db.user.id,
        handInOf(left.assignmentId, db.user.id).filter(
          (f) => f.id !== params.id
        )
      );
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(
      '/api/assignment-attempts/:id/submit',
      async ({ params, request }) => {
        const found = attemptOf(params.id);
        if (!found) return gone();
        if (!found.attempt.submittedAt) {
          const { answers } = (await request.json()) as { answers: Answers };
          finish(found.row, found.attempt, answers, false);
        }
        return HttpResponse.json(attemptView(found.attempt, found.row, viewer));
      }
    ),
    // Graded again at once: its answered AI parts take the AI's mark again,
    // waiting for approval unless the AI's marks need none.
    http.post(
      '/api/assignment-attempts/:id/regrade',
      async ({ params, request }) => {
        const found = attemptOf(params.id);
        if (!found || !runs(found.row, viewer)) return gone();
        if (found.row.marking === 'manual')
          return conflict(
            'regrade_manual',
            'this assignment is graded by hand'
          );
        const { questionId } = (await request.json()) as {
          questionId: string;
        };
        const question = found.attempt.graded.find((q) => q.id === questionId);
        if (!question) return gone();
        let regraded = 0;
        question.parts = question.parts.map((part) => {
          const value = found.attempt.answers[part.id];
          if (
            !modelMarked(part.answer.type) ||
            (typeof value === 'string' ? !value.trim() : value == null)
          )
            return part;
          regraded++;
          const {
            aiComment: _c,
            aiError: _e,
            aiFlag: _f,
            awarded: _a,
            itemAwards: _i,
            markedBy: _m,
            ...rest
          } = part;
          const items = (part.markscheme ?? []).map((item, i) =>
            i === 0 ? item.marks : 0
          );
          return found.row.marking === 'ai'
            ? {
                ...rest,
                awarded: items.reduce((sum, v) => sum + v, 0),
                itemAwards: items,
                markedBy: 'ai',
                pending: undefined,
              }
            : { ...rest, aiAwards: items, pending: true };
        });
        if (!regraded)
          return conflict(
            'nothing_to_regrade',
            'this answer has nothing for the AI to grade again'
          );
        return HttpResponse.json(attemptView(found.attempt, found.row, viewer));
      }
    ),
    http.post(
      '/api/assignment-attempts/:id/marks',
      async ({ params, request }) => {
        const found = attemptOf(params.id);
        if (!found || !runs(found.row, viewer)) return gone();
        const mark = (await request.json()) as AssignmentMark;
        const question = found.attempt.graded.find(
          (q) => q.id === mark.questionId
        );
        if (!question) return gone();
        if (mark.clearWarning)
          question.parts = question.parts.map(
            ({ aiComment: _c, aiFlag: _f, ...part }) => part
          );
        if (mark.clearWarning && !mark.parts.length)
          return HttpResponse.json(
            attemptView(found.attempt, found.row, viewer)
          );
        question.parts = question.parts.map((part) => {
          const change = mark.parts.find((p) => p.partId === part.id);
          if (!change) return part;
          const { pending: _, ...rest } = part;
          return change.items
            ? {
                ...rest,
                awarded: change.items.reduce((sum, v) => sum + v, 0),
                itemAwards: change.items,
                markedBy: db.user.id,
              }
            : { ...rest, awarded: change.mark ?? 0, markedBy: db.user.id };
        });
        question.comment = mark.comment || undefined;
        question.commentBy = mark.comment ? db.user.id : undefined;
        question.commentByName = mark.comment ? db.user.name : undefined;
        question.commentByAvatarUrl = mark.comment
          ? db.user.avatarUrl
          : undefined;
        return HttpResponse.json(attemptView(found.attempt, found.row, viewer));
      }
    ),
  ];
};
