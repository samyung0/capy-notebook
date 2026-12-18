import type { FigureBlock } from './figureMap';

export function newVisualBlock(type: FigureBlock['type']): FigureBlock {
  switch (type) {
    case 'chart':
      return {
        kind: 'bar',
        labels: [''],
        series: [{ name: '', values: [null] }],
        title: '',
        type,
      };
    // A line through (0, 0) and (1, 1), which saves as it opens (Epo 2026-10-17).
    case 'plot':
      return {
        kind: 'line',
        series: [
          {
            name: '',
            points: [
              [0, 0],
              [1, 1],
            ],
          },
        ],
        title: '',
        type,
        xTitle: '',
        yTitle: '',
      };
    case 'graph':
      return {
        board: { axis: true, bbox: [-7.5, 5, 7.5, -5], grid: false },
        // A new graph starts drawing y = x (Epo 2026-10-26). It goes into
        // a room at once, so it holds no description: the figure
        // check refuses a blank one.
        elements: [
          { id: crypto.randomUUID(), latex: 'y=x', type: 'expression' },
        ],
        height: 400,
        type,
        width: 600,
      };
  }
}
