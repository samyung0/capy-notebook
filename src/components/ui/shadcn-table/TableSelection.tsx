import {
  createCoreRowModel,
  rowSelectionFeature,
  tableFeatures,
  useTable,
} from '@tanstack/react-table';
import type { MouseEvent } from 'react';
import { cn } from '@/lib/cn';
import { Checkbox, type CheckboxProps } from '../Checkbox';

const features = tableFeatures({
  coreRowModel: createCoreRowModel(),
  rowSelectionFeature,
});

// Selection follows the displayed order, including the stacked phone layout.
// Folded rows still belong to Select all, but not to a Shift-click range.
export function useTableSelection<T extends object>(
  rows: T[],
  keyOf: (row: T) => string,
  visible: (row: T) => boolean
) {
  const table = useTable(
    {
      columns: [],
      data: rows,
      enableMultiRowSelection: (row) => visible(row.original),
      features,
      getRowId: keyOf,
    },
    (state) => state.rowSelection
  );
  const isSelected = (row: T) => !!table.state[keyOf(row)];
  return {
    clear: () => table.resetRowSelection(),
    isSelected,
    picked: rows.filter(isSelected),
    selectAll: () => table.toggleAllRowsSelected(true),
    // As in shadcn-table's getST_RowSelectionHandler, forward Shift through
    // the button checkbox to TanStack's native range handler.
    toggle: (row: T, checked: boolean, event: MouseEvent<HTMLButtonElement>) =>
      table.getRow(keyOf(row)).getToggleSelectedHandler()({
        shiftKey: event.shiftKey,
        target: { checked },
      }),
  };
}

export function TableCheckbox({
  checked,
  indeterminate,
  ...props
}: Pick<
  CheckboxProps,
  'aria-label' | 'checked' | 'indeterminate' | 'onChange'
>) {
  return (
    <Checkbox
      {...props}
      checked={checked}
      className={cn(
        'relative select-none rounded-[4px] after:absolute after:-inset-1 pointer-coarse:after:-inset-2',
        !checked && !indeterminate && 'bg-transparent hover:border-fg-muted'
      )}
      indeterminate={indeterminate}
      size={16}
    />
  );
}
