import { type ComponentProps, type ReactNode, useContext, useRef } from 'react';
import {
  ColumnResize,
  Sizing,
  useColumnSizing,
} from '@/components/ui/shadcn-table/ColumnSizing';
import {
  TableContainer,
  useTableScroll,
} from '@/components/ui/shadcn-table/TableContainer';
import { cn } from '@/lib/cn';
import { FrostedSurface } from '@/theme/theme';
import {
  ariaSort,
  type ColumnSort,
  SortHeader,
  sortDirection,
} from './SortHeader';

type ListTableProps = Pick<
  ComponentProps<'table'>,
  'aria-label' | 'children' | 'className'
> & {
  /** Stable across languages and accounts. Omitted for loading placeholders. */
  tableId?: string;
  sticky?: boolean;
};

export function ListTable(props: ListTableProps) {
  return (
    <TableContainer>
      <SizedTable key={props.tableId} {...props} />
    </TableContainer>
  );
}

function SizedTable({
  children,
  className,
  tableId,
  sticky = true,
  ...props
}: ListTableProps) {
  const ref = useRef<HTMLTableElement>(null);
  const frosted = useContext(FrostedSurface);
  useTableScroll(ref, sticky, frosted);
  const { table, widths } = useColumnSizing(ref, tableId);
  return (
    <Sizing.Provider value={table}>
      <table
        {...props}
        className={cn(
          'group/table w-full border-separate border-spacing-0 text-left text-sm',
          sticky &&
            '[&>thead]:sticky [&>thead]:top-0 [&>thead]:z-20 [&>thead]:bg-surface frosted:[&>thead]:bg-transparent frosted:[&>thead]:backdrop-blur-xl',
          className,
          widths && 'min-w-0 table-fixed'
        )}
        data-sized={widths ? true : undefined}
        ref={ref}
        style={
          widths ? { width: widths.reduce((sum, w) => sum + w, 0) } : undefined
        }
      >
        {widths && (
          <colgroup>
            {widths.map((width, i) => (
              <col key={i} style={{ width }} />
            ))}
          </colgroup>
        )}
        {children}
      </table>
    </Sizing.Provider>
  );
}

/** A header cell; with `sort` its label sorts the table (History's header). */
export function Th<S extends string>({
  children,
  className,
  sort,
  below,
}: {
  below?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** `fit`: the label stays whole, widening its column, where the column's
   * cells alone would cut it. */
  sort?: { fit?: boolean; sorting: ColumnSort<S>; value: S };
}) {
  return (
    <th
      aria-label={typeof children === 'string' ? children : undefined}
      aria-sort={
        sort ? ariaSort(sortDirection(sort.sorting, sort.value)) : undefined
      }
      className={cn(
        // The final resize handle sits inside the table edge.
        'group/heading t-meta relative whitespace-nowrap border-divider border-b px-3 py-1.5 text-left align-bottom font-semibold text-fg-muted first:pl-0',
        !children && 'last:pr-0',
        className
      )}
      scope="col"
    >
      {sort && typeof children === 'string' ? (
        <SortHeader
          fit={sort.fit}
          label={children}
          sorting={sort.sorting}
          value={sort.value}
        />
      ) : (
        children && (
          <div className="group-data-sized/table:truncate">{children}</div>
        )
      )}
      {below}
      {typeof children === 'string' && children && (
        <ColumnResize label={children} />
      )}
    </th>
  );
}

export function Td({
  children,
  className,
  colSpan,
  muted,
  onClick,
}: {
  children?: ReactNode;
  className?: string;
  colSpan?: number;
  muted?: boolean;
  onClick?: ComponentProps<'td'>['onClick'];
}) {
  return (
    <td
      className={cn(
        // 36px rows (Epo 2026-11-13).
        'h-9 truncate border-divider border-b px-3 first:pl-0 last:pr-0',
        muted && 'font-semibold text-fg-muted',
        className
      )}
      colSpan={colSpan}
      onClick={onClick}
    >
      {children}
    </td>
  );
}
