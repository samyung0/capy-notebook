import type { ExploreAuthor } from '@/api/types';
import type {
  Question,
  QuestionAnswer,
  QuestionBlock,
} from '@/features/questions/types';
import { mockSvgAsset } from './editorAssets';
import photoAvatarUrl from './fixtures/thumbs/synthetic-photo.webp?url';

/** Explore's demo content (Epo 2026-12-03, "different kinds … with or
 * without banners"): its authors, and the questions and cards of the public
 * banks, quizzes and flashcard sets db.ts and itemBanks.ts make, each
 * matching its title. */

/** Who shares on Explore: most with a catalogue avatar, one with an uploaded
 * picture (a URL of their own), one with none (initials). */
export const exploreAuthors = {
  aiko: { avatarUrl: '/icons/avataaars-18.svg', id: 'u_aiko', name: 'Aiko S.' },
  chan: {
    avatarUrl: '/icons/notionists-02.svg',
    id: 'u_chan',
    name: 'Mr Chan',
  },
  dan: {
    avatarUrl: '/icons/avataaars-07.svg',
    id: 'u_dan',
    name: 'chem.with.dan',
  },
  history: {
    avatarUrl: '/icons/avataaars-12.svg',
    id: 'u_historyhub',
    name: 'historyhub',
  },
  lee: { avatarUrl: '/icons/avataaars-03.svg', id: 'u_mrslee', name: 'mrslee' },
  nguyen: { avatarUrl: photoAvatarUrl, id: 'u_nguyen', name: 'Linh Nguyen' },
  okafor: {
    avatarUrl: '/icons/notionists-08.svg',
    id: 'u_okafor',
    name: 'Ms Okafor',
  },
  patel: {
    avatarUrl: '/icons/notionists-05.svg',
    id: 'u_patel',
    name: 'Ms Patel',
  },
  prep: {
    avatarUrl: '/icons/sprouts-02.svg',
    id: 'u_prep',
    name: 'testprep.lab',
  },
  rivera: { id: 'u_rivera', name: 'Sofia Rivera' },
} satisfies Record<string, ExploreAuthor>;

const text = (value: string): QuestionBlock => ({ text: value, type: 'text' });

/** A one-part question: its answer, what it asks, its marks and worked
 * solution, under an optional stem. */
function ask(
  id: string,
  answer: QuestionAnswer,
  blocks: QuestionBlock[],
  solution: string,
  { marks = 1, stem = [] }: { marks?: number; stem?: QuestionBlock[] } = {}
): Question {
  return {
    id,
    labels: 'letters',
    layout: 'paper',
    parts: [
      { answer, blocks, id: `${id}:part`, marks, solution: [text(solution)] },
    ],
    stem,
  };
}

const mcq = (
  options: string[],
  ...correct: number[]
): Extract<QuestionAnswer, { type: 'mcq' }> => ({
  correct,
  options,
  type: 'mcq',
});

/** The first question leads a quiz's stored preview, which shows plain text:
 * no LaTeX in it. */
export const quadraticQuestions: Question[] = [
  ask(
    'pq_quad_0',
    mcq(['y = 3x + 2', 'y = x² − 4x + 1', 'y = 2ˣ', 'y = 1/x'], 1),
    [text('Which of these is a quadratic function?')],
    'Its highest power of $x$ is $2$.'
  ),
  ask(
    'pq_quad_1',
    { accepted: ['9'], type: 'short' },
    [text('Find $k$.')],
    'It touches the axis when the discriminant is zero: $36-4k=0$, so $k=9$.',
    {
      marks: 2,
      stem: [text('The graph of $y=x^2-6x+k$ touches the $x$-axis.')],
    }
  ),
  ask(
    'pq_quad_2',
    mcq(['$x=-3$', '$x=3$', '$x=5$', '$x=6$'], 1),
    [text('Which line is the axis of symmetry of $y=x^2-6x+5$?')],
    'Completing the square, $y=(x-3)^2-4$, so the axis is $x=3$.'
  ),
  ask(
    'pq_quad_3',
    { accepted: ['3'], type: 'short' },
    [text('Solve $x^2-5x+6=0$. Enter the larger root.')],
    '$(x-2)(x-3)=0$, so $x=2$ or $x=3$.'
  ),
  ask(
    'pq_quad_4',
    mcq(['0', '1', '2', 'Infinitely many'], 0),
    [text('How many real roots does $2x^2+3x+5=0$ have?')],
    'The discriminant is $3^2-4(2)(5)=-31<0$, so there are none.'
  ),
];

/** True or false, for a small bank. */
export const physicsQuestions: Question[] = [
  ask(
    'pq_phys_1',
    { correct: true, type: 'boolean' },
    [text('Sound travels faster in water than in air.')],
    'About 1,480 m/s in water against 343 m/s in air.'
  ),
  ask(
    'pq_phys_2',
    { correct: false, type: 'boolean' },
    [text('Light needs a medium, such as air, to travel through.')],
    'Light is an electromagnetic wave and crosses a vacuum.'
  ),
];

/** A one-question bank. */
export const mitosisQuestions: Question[] = [
  ask(
    'pq_mitosis',
    {
      items: ['Prophase', 'Metaphase', 'Anaphase', 'Telophase'],
      type: 'ordering',
    },
    [text('Put the stages of mitosis in order.')],
    'Chromosomes condense, line up at the equator, separate to the poles, then two nuclei form.'
  ),
];

const svgUrl = (svg: string) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/** A section through the heart, chambers lettered A to D. */
const heartDiagram = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540">
<rect width="960" height="540" fill="#fbf1ef"/>
<path d="M480 90 C 300 40 170 160 210 300 C 240 400 380 470 480 500 C 580 470 720 400 750 300 C 790 160 660 40 480 90 Z" fill="#f2b8b0" stroke="#a63a32" stroke-width="10"/>
<line x1="480" y1="100" x2="480" y2="490" stroke="#a63a32" stroke-width="10"/>
<line x1="230" y1="250" x2="730" y2="250" stroke="#a63a32" stroke-width="8"/>
<g font-family="sans-serif" font-size="56" font-weight="700" fill="#5a1d19" text-anchor="middle">
<text x="350" y="200">A</text><text x="610" y="200">B</text><text x="360" y="380">C</text><text x="600" y="380">D</text>
</g></svg>`;
const heartFigure: QuestionBlock = {
  description: 'A section through the human heart, chambers lettered A to D.',
  height: 540,
  image: { url: svgUrl(heartDiagram) },
  type: 'image',
  width: 960,
};

/** One diagram, three questions: a bank's image. */
export const heartQuestions: Question[] = [
  ask(
    'pq_heart_1',
    { accepted: ['Right atrium'], type: 'short' },
    [text('Name chamber A.')],
    'A receives blood from the body through the vena cava: the right atrium.',
    { stem: [heartFigure] }
  ),
  ask(
    'pq_heart_2',
    mcq(['A', 'B', 'C', 'D'], 3),
    [text('Which chamber has the thickest muscular wall?')],
    'D, the left ventricle, pumps blood all round the body.',
    { stem: [heartFigure] }
  ),
  ask(
    'pq_heart_3',
    { accepted: ['Pulmonary artery'], type: 'short' },
    [text('Name the vessel that carries blood from chamber C to the lungs.')],
    'The pulmonary artery leaves the right ventricle.',
    { stem: [heartFigure] }
  ),
];

/** A long reading passage first: a quiz whose preview runs long. */
export const glassQuestions: Question[] = [
  ask(
    'pq_glass_1',
    { correct: false, type: 'boolean' },
    [
      text(
        'Glass was first made in Mesopotamia around 3500 BCE. The earliest objects were beads and small vessels shaped around a core of clay and sand, and they were costly. Glassblowing, invented on the eastern Mediterranean coast in the first century BCE, let workshops make thin vessels quickly.'
      ),
      text('Glassblowing made glass vessels more expensive.'),
    ],
    'The passage says glassblowing let workshops make vessels quickly, which made them cheaper.'
  ),
  ask(
    'pq_glass_2',
    mcq(['Windows', 'Beads and small vessels', 'Mirrors', 'Lenses'], 1),
    [text('What were the earliest glass objects?')],
    'Beads and small vessels shaped around a core.'
  ),
  ask(
    'pq_glass_3',
    { accepted: ['Mesopotamia'], type: 'short' },
    [text('Where was glass first made?')],
    'In Mesopotamia, around 3500 BCE.'
  ),
];

/** A matching question first. */
export const warQuestions: Question[] = [
  ask(
    'pq_war_1',
    {
      options: ['1882', '1908', '1914', '1917'],
      pairs: [
        { left: 'The Triple Alliance is formed', right: 0 },
        { left: 'Austria-Hungary annexes Bosnia', right: 1 },
        { left: 'Franz Ferdinand is assassinated', right: 2 },
      ],
      type: 'matching',
    },
    [text('Match each event to the year it happened.')],
    '1882, 1908 and 1914; 1917 is left over.',
    { marks: 3 }
  ),
  ask(
    'pq_war_2',
    {
      ...mcq(
        ['Militarism', 'Alliances', 'Imperialism', 'The Treaty of Versailles'],
        0,
        1,
        2
      ),
      multiple: true,
    },
    [text('Which were long-term causes of the war? Select all that apply.')],
    'The Treaty of Versailles came after the war.',
    { marks: 2 }
  ),
  {
    id: 'pq_war_3',
    labels: 'letters',
    layout: 'paper',
    parts: [
      {
        answer: { accepted: [], type: 'open' },
        blocks: [
          text(
            'Explain how the alliance system turned a regional crisis into a European war.'
          ),
        ],
        id: 'pq_war_3:part',
        marks: 3,
        markscheme: [
          { marks: 1, text: 'Austria-Hungary declares war on Serbia.' },
          { marks: 1, text: 'Russia mobilises to support Serbia.' },
          { marks: 1, text: 'Germany and then France and Britain join in.' },
        ],
        solution: [],
      },
    ],
    stem: [],
  },
];

/** An ordering question first. */
export const titrationQuestions: Question[] = [
  ask(
    'pq_titr_1',
    {
      items: [
        'Rinse the burette with the acid',
        'Fill the burette and read the start volume',
        'Add indicator to the alkali in the flask',
        'Run in acid until the colour just changes',
        'Read the final volume and find the titre',
      ],
      type: 'ordering',
    },
    [text('Put the steps of an acid–alkali titration in order.')],
    'Rinse, fill and read, add indicator, titrate to the end point, then read again.',
    { marks: 2 }
  ),
  ask(
    'pq_titr_2',
    { accepted: ['0.125'], type: 'short', unit: 'mol/dm³' },
    [
      text(
        '$25.0\\,\\mathrm{cm^3}$ of $0.100\\,\\mathrm{mol/dm^3}$ NaOH needs $20.0\\,\\mathrm{cm^3}$ of HCl. Find the concentration of the HCl.'
      ),
    ],
    '$n=0.0250\\times0.100=2.50\\times10^{-3}$ mol, so $c=\\frac{2.50\\times10^{-3}}{0.0200}=0.125$.',
    { marks: 2 }
  ),
  ask(
    'pq_titr_3',
    { accepted: [['pink'], ['colourless', 'colorless']], type: 'gaps' },
    [text('Phenolphthalein is (1) ______ in alkali and (2) ______ in acid.')],
    'Pink in alkali, colourless in acid.',
    { marks: 2 }
  ),
];

/** A flashcard's two sides, and an image on its front. */
export interface PublicCard {
  back: string;
  front: string;
  image?: { assetId: string };
}

export const ieltsWords: PublicCard[] = [
  ['ubiquitous', 'Found everywhere'],
  ['analyse', 'Examine in detail to explain or interpret'],
  ['approach', 'A way of dealing with something'],
  ['assess', 'Judge the value, quality or extent of'],
  ['concept', 'An abstract idea'],
  ['consistent', 'Unchanging over time; in agreement'],
  ['derive', 'Obtain something from a source'],
  ['distinct', 'Clearly different; separate'],
  ['establish', 'Set up on a firm basis; show to be true'],
  ['interpret', 'Explain the meaning of'],
  ['significant', 'Large or important enough to be noticed'],
  ['vary', 'Differ in size, amount or degree'],
].map(([front, back]) => ({ back, front }));

/** Definitions on the front, the word on the back. */
export const biologyDefinitions: PublicCard[] = [
  [
    'The net movement of water molecules from a dilute solution to a more concentrated one through a partially permeable membrane',
    'Osmosis',
  ],
  [
    'The net movement of particles from where they are more concentrated to where they are less concentrated',
    'Diffusion',
  ],
  [
    'The process in which plants use light energy to make glucose from carbon dioxide and water',
    'Photosynthesis',
  ],
  [
    'Movement of substances against a concentration gradient, using energy from respiration',
    'Active transport',
  ],
  [
    'A group of cells with a similar structure and function working together',
    'Tissue',
  ],
  [
    'A biological catalyst that speeds up a reaction without being used up',
    'Enzyme',
  ],
].map(([front, back]) => ({ back, front }));

/** Maths fronts in Unicode: flashcards draw text, not LaTeX. */
export const calculusCards: PublicCard[] = [
  ['d/dx (xⁿ)', 'n·xⁿ⁻¹'],
  ['d/dx (sin x)', 'cos x'],
  ['d/dx (cos x)', '−sin x'],
  ['d/dx (eˣ)', 'eˣ'],
  ['d/dx (ln x)', '1/x'],
  ['d/dx (tan x)', 'sec² x'],
  ['∫ xⁿ dx', 'xⁿ⁺¹ ⁄ (n + 1) + C'],
  ['∫ 1/x dx', 'ln |x| + C'],
].map(([front, back]) => ({ back, front }));

const ELEMENTS =
  'H Hydrogen,He Helium,Li Lithium,Be Beryllium,B Boron,C Carbon,N Nitrogen,O Oxygen,F Fluorine,Ne Neon,Na Sodium,Mg Magnesium,Al Aluminium,Si Silicon,P Phosphorus,S Sulfur,Cl Chlorine,Ar Argon,K Potassium,Ca Calcium,Sc Scandium,Ti Titanium,V Vanadium,Cr Chromium,Mn Manganese,Fe Iron,Co Cobalt,Ni Nickel,Cu Copper,Zn Zinc,Ga Gallium,Ge Germanium,As Arsenic,Se Selenium,Br Bromine,Kr Krypton';

/** The first 36 elements: symbol, then name and atomic number. */
export const elementCards: PublicCard[] = ELEMENTS.split(',').map(
  (entry, i) => {
    const [front, name] = entry.split(' ');
    return { back: `${name}, atomic number ${i + 1}`, front };
  }
);

const KANA =
  'あa いi うu えe おo かka きki くku けke こko さsa しshi すsu せse そso たta ちchi つtsu てte とto なna にni ぬnu ねne のno はha ひhi ふfu へhe ほho まma みmi むmu めme もmo やya ゆyu よyo らra りri るru れre ろro わwa をwo んn';

/** The 46 basic hiragana and their romaji. */
export const hiraganaCards: PublicCard[] = KANA.split(' ').map((entry) => ({
  back: entry.slice(1),
  front: entry[0],
}));

/** Tricolours, drawn as the cards' front images. */
const FLAGS: [country: string, stripes: 'v' | 'h', colours: string][] = [
  ['France', 'v', '#0055a4 #ffffff #ef4135'],
  ['Italy', 'v', '#009246 #ffffff #ce2b37'],
  ['Ireland', 'v', '#169b62 #ffffff #ff883e'],
  ['Belgium', 'v', '#000000 #fdda24 #ef3340'],
  ['Germany', 'h', '#000000 #dd0000 #ffce00'],
  ['Netherlands', 'h', '#ae1c28 #ffffff #21468b'],
  ['Austria', 'h', '#c8102e #ffffff #c8102e'],
];
const flag = (stripes: 'v' | 'h', colours: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 600">${colours
    .split(' ')
    .map((fill, i) =>
      stripes === 'v'
        ? `<rect x="${i * 300}" width="300" height="600" fill="${fill}"/>`
        : `<rect y="${i * 200}" width="900" height="200" fill="${fill}"/>`
    )
    .join(
      ''
    )}<rect width="900" height="600" fill="none" stroke="#0002" stroke-width="6"/></svg>`;

/** Image-only fronts: the flag, then the country on the back. */
export const flagCards: PublicCard[] = FLAGS.map(
  ([country, stripes, colours]) => {
    const assetId = `asset_pub_flag_${country.toLowerCase()}`;
    mockSvgAsset(
      assetId,
      `${country.toLowerCase()}.svg`,
      flag(stripes, colours)
    );
    return { back: country, front: '', image: { assetId } };
  }
);
