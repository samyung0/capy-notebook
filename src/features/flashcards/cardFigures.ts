import type * as Y from 'yjs';
import { joinLastStep } from '@/features/collaboration/undo';
import { LOCAL_EDIT } from '@/features/collaboration/yText';
import * as figures from '@/features/figures/figureMap';
import { mapAt } from '@/features/figures/yMaps';
import type { FigureBinding } from '@/features/questions/figureBinding';
import { setScope } from './liveSet';

export type Face = 'front' | 'back';

// Use the existing image slot so a concurrent picture and chart insert
// resolve to one visual, even with an older offline writer.
const key = (face: Face) => (face === 'front' ? 'image' : 'backFigure');

export function insertFigure(
  doc: Y.Doc,
  id: string,
  face: Face,
  block: figures.FigureBlock
) {
  const card = setScope(doc).get(id);
  if (!card || card.get(key(face))) return;
  doc.transact(
    () => card.set(key(face), figures.newFigureMap(block)),
    LOCAL_EDIT
  );
}

/** Bind to this particular map. Undo or a peer replacing the figure closes
 * its dialog, even when the replacement has the same type. */
export function bindFigure(
  doc: Y.Doc,
  id: string,
  face: Face
): FigureBinding | null {
  const card = setScope(doc).get(id);
  const field = key(face);
  const map = mapAt(card, field);
  const type = map?.get('type');
  if (!card || !map || !figures.isFigureType(type)) return null;
  const here = () => setScope(doc).get(id) === card && card.get(field) === map;
  const read = () => (here() ? figures.readFigure(map, type) : null);
  function edit<T>(write: () => T, join = false) {
    if (!here()) return null;
    if (join) joinLastStep(doc);
    return doc.transact(write, LOCAL_EDIT);
  }
  return {
    addChartItem: (axis, index, name) =>
      edit(() => figures.addChartItem(map, axis, index, name)),
    deleteElement: (element) => edit(() => figures.deleteElement(map, element)),
    read,
    remove: () => edit(() => card.delete(field)),
    removeChartItem: (axis, item) =>
      edit(() => figures.removeChartItem(map, axis, item)),
    setBoard: (name, value) =>
      edit(() => figures.setBoardField(map, name, value)),
    setChartCell: (series, label, value) =>
      edit(() => figures.setChartCell(map, series, label, value)),
    setChartName: (item, name) =>
      edit(() => figures.setChartName(map, item, name)),
    setElement: (element, join) =>
      edit(() => figures.setElement(map, element), join),
    setFields: (fields) => edit(() => figures.setFields(map, type, fields)),
    subscribe(listener) {
      let previous = read();
      const update = () => {
        const current = read();
        if (previous !== current) {
          previous = current;
          listener();
        }
      };
      doc.on('update', update);
      return () => doc.off('update', update);
    },
  };
}
