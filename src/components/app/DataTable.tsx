import type { ReactNode } from 'react';
import { Skeleton } from '@/components/ui/feedback';
import { TableContainer } from '@/components/ui/shadcn-table/TableContainer';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { ListTable, Td, Th } from './ListTable';
import type { ColumnSort } from './SortHeader';

export interface DataColumn<S extends string = string> {
  align?: 'right';
  /** Long names: wrap to at most two lines in a bounded width. */
  clamp?: boolean;
  /** Extra classes on the column's cells, e.g. `max-xl:hidden`. */
  className?: string;
  id: string;
  label: string;
  muted?: boolean;
  /** With the table's `sorting`, the header sorts the list by this. */
  sort?: S;
}

/** For plain lists such as History, detailed usage and invoices. */
export function DataTable<S extends string = string>({
  columns,
  rows,
  sorting,
  tableId,
}: {
  tableId?: string;
  columns: DataColumn<S>[];
  sorting?: ColumnSort<S>;
  rows: {
    key: string;
    cells: Record<string, ReactNode>;
    /** E.g. `relative` for a cell link stretched over the row. */
    className?: string;
  }[];
}) {
  return (
    <TableContainer key={tableId}>
      <ListTable tableId={tableId}>
        <thead>
          <tr>
            {columns.map((c) => (
              <Th
                className={cn(c.align === 'right' && 'text-right', c.className)}
                key={c.id}
                sort={
                  sorting && c.sort
                    ? { fit: true, sorting, value: c.sort }
                    : undefined
                }
              >
                {c.label}
              </Th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr className={row.className} key={row.key}>
              {columns.map((c) => (
                <Td
                  className={cn(
                    c.align === 'right' && 'text-right',
                    c.muted && 'text-fg-muted',
                    c.clamp &&
                      'min-w-36 max-w-56 whitespace-normal py-1 group-data-sized/table:min-w-0 group-data-sized/table:max-w-none',
                    c.className
                  )}
                  key={c.id}
                >
                  {c.clamp ? (
                    <div className="wrap-anywhere line-clamp-2">
                      {row.cells[c.id]}
                    </div>
                  ) : (
                    row.cells[c.id]
                  )}
                </Td>
              ))}
            </tr>
          ))}
        </tbody>
      </ListTable>
    </TableContainer>
  );
}

export function DataTableSkeleton({ columns }: { columns: DataColumn[] }) {
  return (
    <div aria-busy="true" aria-label={m.a11y_loading()} inert role="status">
      <DataTable
        columns={columns}
        rows={Array.from({ length: 6 }, (_, i) => ({
          cells: Object.fromEntries(
            columns.map((column) => [
              column.id,
              <Skeleton
                className={cn(
                  'h-5 w-3/4 min-w-12 animate-none',
                  column.align === 'right' && 'ml-auto'
                )}
                key={column.id}
              />,
            ])
          ),
          key: `loading-${i}`,
        }))}
      />
    </div>
  );
}
