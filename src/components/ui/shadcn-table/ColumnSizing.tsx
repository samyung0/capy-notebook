// shadcn-table's ST_TableHeadCellResizeHandle and sizing features, adapted for
// keyboard use and independent widths in Capy's native tables. See THIRD-PARTY-NOTICES.md.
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
type Column = { id: string; size: number; minSize: number };
const emptyRows: never[] = [];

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
        // TanStack's drag updates contain raw widths. Clamp them before
        // writing to the native colgroup and the saved preference.
        setSizes((previous) => {
          const next = functionalUpdate(update, previous);
          const small = columns.find(({ id, minSize }) => next[id] < minSize);
          return small ? { ...next, [small.id]: small.minSize } : next;
        });
      },
      state: { columnSizing: sizes },
    },
    (state) => state.columnResizing.isResizingColumn
  );
  // Save all measured widths in pixels once the gesture is complete.
  // An edited table scrolls instead of redistributing space among siblings.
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
    const row = ref.current?.tHead?.rows[0];
    if (sized || !row || typeof ResizeObserver === 'undefined') return;
    const saved = key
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
      const next = Array.from(row.cells, (cell, i) => {
        const size = cell.getBoundingClientRect().width;
        return { id: String(i), minSize: Math.min(MIN_COLUMN, size), size };
      });
      if (saved.length && next.every((col) => col.size > 0)) {
        setSizes(
          Object.fromEntries(
            next.map(({ id, minSize }, i) => [id, Math.max(minSize, saved[i])])
          )
        );
      }
      setColumns((previous) =>
        previous.length === next.length &&
        previous.every((col, i) => col.size === next[i].size)
          ? previous
          : next
      );
    };
    const observer = new ResizeObserver(measure);
    for (const cell of row.cells) observer.observe(cell);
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
      className="group/resize absolute inset-y-0 -right-1.5 z-10 flex w-3 cursor-col-resize touch-none select-none items-center justify-center outline-none group-last/heading:right-0"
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
