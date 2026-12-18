import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { FullPrompt, promptSummary, questionLine } from './QuestionPrompt';
import { exampleQuestion } from './questionFixtures';
import type { ImageBlock } from './types';

const GROUP_ORDER = /Group prompt.*angles.png.*\(i\).*Subpart prompt/;

const diagram: ImageBlock = {
  height: 152,
  image: { url: '/angles.png' },
  type: 'image',
  width: 360,
};

it('finds an image-only prompt in a part and renders it without the key or worked solution', () => {
  const question = exampleQuestion('angles', {
    accepted: ['secret-key'],
    type: 'short',
  });
  question.stem = [];
  question.parts[0].blocks = [diagram];
  question.parts[0].solution = [{ text: 'secret-solution', type: 'text' }];
  expect(promptSummary(question)).toEqual({ figure: diagram, text: undefined });
  expect(questionLine(question)).toBeTruthy();
  const html = renderToStaticMarkup(<FullPrompt question={question} />);
  expect(html).toContain('/angles.png');
  expect(html).not.toContain('secret-');
});

it('reads a group before its subparts, skipping blank text and empty canvases', () => {
  const question = exampleQuestion('q', {
    accepted: ['answer'],
    type: 'short',
  });
  question.stem = [{ text: '  ', type: 'text' }, { type: 'canvas' }];
  question.groups = [
    { blocks: [{ text: 'Group prompt', type: 'text' }, diagram], id: 'a' },
  ];
  question.parts[0].group = 'a';
  question.parts[0].blocks = [{ text: 'Subpart prompt', type: 'text' }];
  expect(promptSummary(question)).toEqual({
    figure: diagram,
    text: 'Group prompt',
  });
  const html = renderToStaticMarkup(<FullPrompt question={question} />);
  expect(html).toMatch(GROUP_ORDER);
});
