import { parseHTML } from 'linkedom';
import { expect, it } from 'vitest';

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useDeckCard } = await import('./deckCard');

function Deck() {
  const [shown, show] = useDeckCard('set_cells', true, 'card_1');
  return (
    <button onClick={() => show('card_3')} type="button">
      {shown}
    </button>
  );
}

const mount = async () => {
  const root = createRoot(document.getElementById('root') as never);
  await act(async () => root.render(<Deck />));
  return root;
};

it('shows the card a note deck was on when its embed comes back', async () => {
  const first = await mount();
  const button = () => document.querySelector('button');
  expect(button()?.textContent).toBe('card_1');
  await act(async () => {
    button()?.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  act(() => first.unmount());
  const again = await mount();
  expect(button()?.textContent).toBe('card_3');
  act(() => again.unmount());
});
