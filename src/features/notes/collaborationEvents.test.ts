import { expect, it } from 'vitest';
import { parseCollaborationEvent } from './collaborationEvents';

const parse = (event: object) => parseCollaborationEvent(JSON.stringify(event));

// Edits under a client id the room did not assign are refused with their
// own code (Epo 2026-10-24).
it('reads a refusal of edits under an unassigned client id', () => {
  const room = 'material:m:schema:1';
  expect(
    parse({
      code: 'unassigned',
      materialId: 'm',
      room,
      type: 'document-rejected',
    })
  ).toEqual({
    code: 'unassigned',
    materialId: 'm',
    metrics: null,
    room,
    type: 'document-rejected',
  });
});

// A room holding a block this version cannot edit says so, and the editor
// shows why it opened read-only (decision 5, Epo 2026-10-13).
it('reads why a room is read-only, when it says', () => {
  const room = 'material:m:schema:1';
  expect(
    parse({ code: 'unsupported_block', room, type: 'room-read-only' })
  ).toEqual({ code: 'unsupported_block', room, type: 'room-read-only' });
  expect(parse({ room, type: 'room-read-only' })).toEqual({
    room,
    type: 'room-read-only',
  });
  expect(parse({ code: 'other', room, type: 'room-read-only' })).toEqual({
    room,
    type: 'room-read-only',
  });
});

// What a paste made and left out (Epo 2026-12-23): film files for the lists of
// files, and the films and pictures only the paster hears of.
it('reads what a paste added and left out', () => {
  const kept = { assetIds: ['asset_1'], materialIds: [] };
  expect(parse({ ...kept, type: 'children-ready' })).toEqual({
    ...kept,
    filesAdded: false,
    type: 'children-ready',
  });
  expect(
    parse({ ...kept, filesAdded: true, type: 'children-ready' })
  ).toMatchObject({ filesAdded: true });
  const left = {
    droppedAssets: [{ assetId: 'f_1', questionId: '' }],
    type: 'children-left-out',
  };
  expect(parse(left)).toEqual(left);
  expect(parse({ type: 'children-left-out' })).toBeNull();
});
