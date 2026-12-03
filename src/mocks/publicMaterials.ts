import type { Question } from '@/features/questions/types';

/** The content of Explore's public quizzes and flashcard sets (db.ts makes
 * them material rows a visitor reads), each matching its title. */

const mcq = (
  id: string,
  text: string,
  options: string[],
  correct: number,
  solution: string,
  stem?: string
): Question => ({
  id,
  labels: 'letters',
  layout: 'paper',
  parts: [
    {
      answer: { correct: [correct], options, type: 'mcq' },
      blocks: [{ text, type: 'text' }],
      id: `${id}:part`,
      marks: 1,
      solution: [{ text: solution, type: 'text' }],
    },
  ],
  stem: stem ? [{ text: stem, type: 'text' }] : [],
});

const short = (
  id: string,
  text: string,
  accepted: string,
  marks: number,
  solution: string,
  stem?: string
): Question => ({
  id,
  labels: 'letters',
  layout: 'paper',
  parts: [
    {
      answer: { accepted: [accepted], type: 'short' },
      blocks: [{ text, type: 'text' }],
      id: `${id}:part`,
      marks,
      solution: [{ text: solution, type: 'text' }],
    },
  ],
  stem: stem ? [{ text: stem, type: 'text' }] : [],
});

/** The first question leads the stored preview, which shows plain text: no
 * LaTeX in it. */
export const quadraticQuestions: Question[] = [
  mcq(
    'pq_quad_0',
    'Which of these is a quadratic function?',
    ['y = 3x + 2', 'y = x² − 4x + 1', 'y = 2ˣ', 'y = 1/x'],
    1,
    'Its highest power of $x$ is $2$.'
  ),
  short(
    'pq_quad_1',
    'Find $k$.',
    '9',
    2,
    'It touches the axis when the discriminant is zero: $36-4k=0$, so $k=9$.',
    'The graph of $y=x^2-6x+k$ touches the $x$-axis.'
  ),
  mcq(
    'pq_quad_2',
    'Which line is the axis of symmetry of $y=x^2-6x+5$?',
    ['$x=-3$', '$x=3$', '$x=5$', '$x=6$'],
    1,
    'Completing the square, $y=(x-3)^2-4$, so the axis is $x=3$.'
  ),
  short(
    'pq_quad_3',
    'Solve $x^2-5x+6=0$. Enter the larger root.',
    '3',
    1,
    '$(x-2)(x-3)=0$, so $x=2$ or $x=3$.'
  ),
  mcq(
    'pq_quad_4',
    'How many real roots does $2x^2+3x+5=0$ have?',
    ['0', '1', '2', 'Infinitely many'],
    0,
    'The discriminant is $3^2-4(2)(5)=-31<0$, so there are none.'
  ),
];

/** A flashcard's two sides. */
export interface PublicCard {
  back: string;
  front: string;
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
