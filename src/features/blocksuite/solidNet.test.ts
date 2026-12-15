import { expect, it } from 'vitest';
import { fromPreset } from '@/features/solid/construction';
import { DEFAULT_TURN, VIEWS } from '@/features/solid/figure';
import { netOrigins, type Vec } from '@/features/solid/mesh';
import { advanceNet, beginNet, pinNetEdge, setNetBase } from './solidNet';

function net() {
  const pyramid = fromPreset([{ h: 6, id: 'p', kind: 'pyramid', w: 5 }]);
  if (!pyramid) throw new Error('missing pyramid');
  return beginNet(pyramid, [...'ABCDV'], DEFAULT_TURN);
}

it('pairs cut edges by original corners, keeping their orientation and the pinned pair through playback', () => {
  const op = net();
  const sheet = op.preview;
  const ids = netOrigins(sheet.faces, op.closed.faces);
  if (!ids) throw new Error('missing source corners');
  expect(op.seams).toHaveLength(4);
  const screen = sheet.vertices.map(([x, y]): Vec => [20 * x, 20 * y]);
  for (const [first, other] of op.seams) {
    expect(first.map((i) => ids[i])).toEqual(other.map((i) => ids[i]));
    const [[x, y], [u, v]] = first.map((i) => screen[i]);
    expect(pinNetEdge(op, screen, [(x + u) / 2, (y + v) / 2])).toBe(true);
    expect(op.pinned).toEqual([first, other]);
  }
  const selected = op.pinned;
  op.playback = { from: 100, started: 0 };
  expect(advanceNet(op, 1600)).toBe(true);
  expect(op.open).toBe(50);
  expect(op.pinned).toBe(selected);
  setNetBase(op, 1);
  expect(op.playback).toBeUndefined();
  expect(op.pinned).toBeUndefined();
});

it('plays both ways and remembers the apex letter after reopening an unlabelled net', () => {
  const op = net();
  const fresh = beginNet(op.preview, [...'ABCDEFGH'], VIEWS.front);
  expect(fresh.labels).toEqual([...'ABCDV']);
  fresh.originalLetters = true;
  fresh.playback = { from: 100, started: 0 };
  advanceNet(fresh, 3200);
  expect(fresh.open).toBe(0);
  expect(fresh.playback).toBeUndefined();
  fresh.playback = { from: 0, started: 3200 };
  advanceNet(fresh, 6500);
  expect(fresh.preview.net).toMatchObject({
    labels: [...'ABCDV'],
    open: 100,
    showLabels: true,
  });
  expect(fresh.playback).toBeUndefined();
});
