import { type ComponentProps, type ReactNode, useState } from 'react';
import { DropdownMenuSeparator } from '@/components/ui/DropdownMenu';
import { BlockMenuItem, TableHandle } from '@/features/notes/blockMenu';
import { EditorIcon } from '@/features/notes/EditorIcon';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';

/** Question tables and chart data share the edge controls. Each editor
 * owns its cells and writes (draft text versus live, id-keyed values). */
export function TableGrid({
  children,
  onAddColumn,
  onAddRow,
  fill,
}: {
  children: (hoveredColumn: number | null) => ReactNode;
  onAddColumn?: () => void;
  onAddRow?: () => void;
  fill?: boolean;
}) {
  const [hoveredColumn, setHoveredColumn] = useState<number | null>(null);
  return (
    <div className="overflow-x-auto pt-2 pr-5 pb-5">
      <div
        className={cn('group/table relative w-fit', fill && 'min-w-full')}
        onMouseLeave={() => setHoveredColumn(null)}
        onMouseOver={(event) => {
          const column = (event.target as Element).closest<HTMLElement>(
            '[data-table-column]'
          )?.dataset.tableColumn;
          if (column != null) setHoveredColumn(Number(column));
        }}
      >
        <table className={cn('border-collapse text-sm', fill && 'w-full')}>
          {children(hoveredColumn)}
        </table>
        {onAddColumn && <AddBar axis="column" onClick={onAddColumn} />}
        {onAddRow && <AddBar axis="row" onClick={onAddRow} />}
      </div>
    </div>
  );
}

function AddBar({
  axis,
  onClick,
}: {
  axis: 'row' | 'column';
  onClick: () => void;
}) {
  const label =
    axis === 'row' ? m.editor_insert_row_after() : m.editor_insert_col_after();
  return (
    <button
      aria-label={label}
      className={cn(
        'absolute flex items-center justify-center rounded-(--radius-toolbar-button) bg-surface-hover-bg text-fg-muted opacity-0 pointer-coarse:opacity-100 outline-none transition-opacity hover:text-fg focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-action group-focus-within/table:opacity-100 group-hover/table:opacity-100',
        axis === 'row'
          ? 'top-full right-0 left-2 mt-0.5 h-4'
          : 'top-0 bottom-0 left-full ml-1 w-4'
      )}
      onClick={onClick}
      title={label}
      type="button"
    >
      <EditorIcon className="size-3.5" name="plus" />
    </button>
  );
}

export function GridHandle({
  axis,
  index,
  hovered,
  handleProps,
  onInsert,
  onDelete,
}: {
  axis: 'row' | 'column';
  index: number;
  hovered?: boolean;
  handleProps?: ComponentProps<'button'>;
  onInsert?: (at: number) => void;
  onDelete?: () => void;
}) {
  const row = axis === 'row';
  return (
    <TableHandle
      className={cn(
        'pointer-coarse:opacity-100',
        row
          ? 'top-1/2 left-0 h-7 w-4 -translate-y-1/2 group-focus-within/row:opacity-100 group-hover/row:opacity-100'
          : '-top-2 left-1/2 h-4 w-7 -translate-x-1/2 group-focus-within/table:opacity-100',
        handleProps?.draggable && 'cursor-grab active:cursor-grabbing',
        hovered && 'opacity-100'
      )}
      handleProps={handleProps}
      icon={row ? 'moreVertical' : 'moreHorizontal'}
      label={row ? m.editor_row() : m.editor_column()}
      side={row ? 'right' : 'bottom'}
    >
      <BlockMenuItem
        disabled={!onInsert}
        icon={row ? 'arrowUp' : 'arrowLeft'}
        label={
          row ? m.editor_insert_row_before() : m.editor_insert_col_before()
        }
        onSelect={() => onInsert?.(index)}
      />
      <BlockMenuItem
        disabled={!onInsert}
        icon={row ? 'arrowDown' : 'arrowRight'}
        label={row ? m.editor_insert_row_after() : m.editor_insert_col_after()}
        onSelect={() => onInsert?.(index + 1)}
      />
      <DropdownMenuSeparator />
      <BlockMenuItem
        disabled={!onDelete}
        icon="trash"
        label={row ? m.editor_delete_row() : m.editor_delete_col()}
        onSelect={() => onDelete?.()}
      />
    </TableHandle>
  );
}
