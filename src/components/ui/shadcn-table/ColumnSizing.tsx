// shadcn-table's ST_TableHeadCellResizeHandle and sizing features, adapted for
// keyboard use and adjacent columns in Capy's native tables. See THIRD-PARTY-NOTICES.md.
import {
  type ColumnSizingState,
  columnResizingFeature,
  columnSizingFeature,
  functionalUpdate,
  tableFeatures,
  useTable,
} from '@tanstack/react-table';
import {
  createContext,
  type RefObject,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { PREF_KEYS, readPref, removePref, writePref } from '@/lib/localPrefs';

const features = tableFeatures({ columnResizingFeature, columnSizingFeature });
const MIN_COLUMN = 72;
type Column = { id: string; size: number; fixed: boolean };
const emptyRows: never[] = [];

// Redistribute only the space above the minimums. Narrow utility columns
// (checkboxes, row numbers, actions) keep their measured width.
function restoreWidths(saved: number[], columns: Column[]): ColumnSizingState {
  const minimums = columns.map(({ size, fixed }) =>
    fixed ? size : Math.min(MIN_COLUMN, size)
  );
  const spare = columns.map(({ size, fixed }, i) =>
    fixed || size < MIN_COLUMN ? 0 : Math.max(0, saved[i] - minimums[i])
  );
  const total = spare.reduce((sum, n) => sum + n, 0);
  if (!total) return {};
  const available = columns.reduce(
    (sum, col, i) => sum + col.size - minimums[i],
    0
  );
  return Object.fromEntries(
    columns.map(({ id }, i) => [
      id,
      minimums[i] + (spare[i] / total) * available,
    ])
  );
}

// Keep server-sorted rows and let the browser lay out the initial widths.
// Only the colgroup updates during a drag, even for a long list.
export function useColumnSizing(
  ref: RefObject<HTMLTableElement | null>,
  tableId?: string
) {
  const key = tableId && PREF_KEYS.tableWidths(tableId);
  const edited = useRef(false);
  const [columns, setColumns] = useState<Column[]>([]);
  const [sizes, setSizes] = useState<ColumnSizingState>({});
  const sized = Object.keys(sizes).length > 0;
  const table = useTable(
    {
      columnResizeMode: 'onChange',
      columns,
      data: emptyRows,
      features,
      onColumnSizingChange: (update) => {
        edited.current = true;
        setSizes((prev) => {
          const next = functionalUpdate(update, prev);
          const i = columns.findIndex(({ id }) => next[id] !== prev[id]);
          if (i < 0 || !columns[i + 1] || next[i] === undefined) return next;
          const left = prev[i] ?? columns[i].size;
          const right = prev[i + 1] ?? columns[i + 1].size;
          const shift = Math.max(
            Math.min(0, MIN_COLUMN - left),
            Math.min(next[i] - left, Math.max(0, right - MIN_COLUMN))
          );
          return { ...prev, [i]: left + shift, [i + 1]: right - shift };
        });
      },
      state: { columnSizing: sizes },
    },
    (state) => state.columnResizing.isResizingColumn
  );
  // Only persist completed gestures. A layout change must never overwrite
  // the user's proportions with the narrower pane's measurements.
  useLayoutEffect(() => {
    if (!key || table.state || !edited.current) return;
    edited.current = false;
    if (sized)
      writePref(
        key,
        columns.map(({ id, size }) => sizes[id] ?? size)
      );
    else removePref(key);
  }, [key, table.state, sized, columns, sizes]);

  useLayoutEffect(() => {
    const element = ref.current;
    const box = element?.parentElement;
    const row = element?.tHead?.rows[0];
    if (!box || !row || typeof ResizeObserver === 'undefined') return;
    const paneWidth = box.clientWidth;
    const saved =
      key && !sized
        ? readPref<number[]>(
            key,
            [],
            (v): v is number[] =>
              Array.isArray(v) &&
              v.length === row.cells.length &&
              v.every((n) => Number.isFinite(n) && n > 0 && n < 100_000)
          )
        : [];
    const measure = () => {
      if (sized) {
        if (box.clientWidth !== paneWidth) setSizes({});
        return;
      }
      const next = Array.from(row.cells, (cell, i) => ({
        fixed: cell.hasAttribute('data-fixed'),
        id: String(i),
        size: cell.getBoundingClientRect().width,
      }));
      if (saved.length && next.every((col) => col.size > 0)) {
        setSizes(restoreWidths(saved, next));
      }
      setColumns((previous) =>
        previous.length === next.length &&
        previous.every((col, i) => col.size === next[i].size)
          ? previous
          : next
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    if (!sized) for (const cell of row.cells) observer.observe(cell);
    measure();
    return () => observer.disconnect();
  }, [ref, sized, key]);

  return {
    table,
    widths: sized
      ? columns.map(({ id, size }) => sizes[id] ?? size)
      : undefined,
  };
}

export const Sizing = createContext<
  ReturnType<typeof useColumnSizing>['table'] | null
>(null);

export function ColumnResize({ label }: { label: string }) {
  const table = useContext(Sizing);
  const [index, setIndex] = useState(-1);
  const header = table?.getFlatHeaders()[index];
  const handler = header?.getResizeHandler();
  if (!table) return null;
  const reset = () => table.resetColumnSizing();
  return (
    <button
      aria-label={m.table_resize_column({ column: label })}
      className="group/resize absolute inset-y-0 -right-1.5 z-10 flex w-3 cursor-col-resize touch-none select-none items-center justify-center outline-none group-last/heading:hidden group-has-[+th[data-fixed]]/heading:hidden"
      onClick={(event) => {
        if (event.detail === 0) reset();
      }}
      onDoubleClick={reset}
      onKeyDown={(event) => {
        if (
          header &&
          (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
        ) {
          event.preventDefault();
          const size =
            header.getSize() + (event.key === 'ArrowLeft' ? -12 : 12);
          table.setColumnSizing((old) => ({ ...old, [header.id]: size }));
        }
      }}
      onMouseDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        handler?.(event);
      }}
      onTouchStart={handler}
      ref={(node) => {
        if (node) setIndex(node.closest('th')?.cellIndex ?? -1);
      }}
      title={m.table_resize_hint()}
      type="button"
    >
      <table.Subscribe
        selector={(state) =>
          state.columnResizing.isResizingColumn === header?.id
        }
      >
        {(active) => (
          <span
            className={cn(
              'h-4 w-px rounded-full bg-divider group-hover/resize:w-0.5 group-hover/resize:bg-action group-focus-visible/resize:w-0.5 group-focus-visible/resize:bg-action',
              active && 'w-0.5 bg-action'
            )}
          />
        )}
      </table.Subscribe>
    </button>
  );
}
