import { describe, expect, it } from 'vitest';
import { filmLink, filmLinkFileId } from './filmLink';

const origin = 'https://app.test';

describe('slide film links', () => {
  it("reads both of the app's file addresses on its own origin", () => {
    expect(filmLinkFileId('https://app.test/files/f_1', origin)).toBe('f_1');
    expect(
      filmLinkFileId(
        'https://app.test/workspaces/ws_9?file=f-2&mode=edit',
        origin
      )
    ).toBe('f-2');
    expect(filmLinkFileId(filmLink('f_1', origin), origin)).toBe('f_1');
  });

  it('leaves other links as pictures', () => {
    expect(filmLinkFileId('https://other.test/files/f_1', origin)).toBeNull();
    expect(
      filmLinkFileId('https://app.test/files/f_1/edit', origin)
    ).toBeNull();
    expect(
      filmLinkFileId('https://app.test/workspaces/ws_9', origin)
    ).toBeNull();
    expect(filmLinkFileId('https://app.test/files/a%2Fb', origin)).toBeNull();
    expect(filmLinkFileId('not a url', origin)).toBeNull();
  });
});
