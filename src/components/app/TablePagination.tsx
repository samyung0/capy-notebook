import { Button } from '@/components/ui/Button';
import { ButtonGroup } from '@/components/ui/ButtonGroup';
import { IconButton } from '@/components/ui/IconButton';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';

/** Zero-based pages. For cursor lists only already loaded pages are jump targets. */
export function TablePagination({
  page,
  pages,
  onPage,
  range,
  hasMore,
  busy,
}: {
  page: number;
  pages: number;
  onPage: (index: number) => void;
  range?: string;
  hasMore?: boolean;
  busy?: boolean;
}) {
  const count = Math.min(5, pages);
  const start = Math.max(0, Math.min(page - 2, pages - count));
  return (
    <div className="ml-auto flex items-center gap-3">
      <span
        aria-live="polite"
        className={cn('t-meta text-fg-muted', range && 'mr-auto')}
      >
        {range ?? m.table_page_count({ page: page + 1, pages })}
      </span>
      <ButtonGroup>
        <IconButton
          disabled={busy || page === 0}
          icon="navigationBack"
          label={m.action_previous()}
          onClick={() => onPage(page - 1)}
          size="toolbar"
          type="button"
          variant="outline"
        />
        {pages > 1 &&
          Array.from({ length: count }, (_, offset) => {
            const index = start + offset;
            const current = index === page;
            return (
              <Button
                aria-current={current ? 'page' : undefined}
                aria-label={m.table_page_number({ page: index + 1 })}
                className="hidden h-(--toolbar-button) min-w-(--toolbar-button) px-2 sm:inline-flex"
                disabled={busy}
                key={index}
                onClick={() => {
                  if (!current) onPage(index);
                }}
                size="sm"
                type="button"
                variant={current ? 'dark' : 'outline'}
              >
                {index + 1}
              </Button>
            );
          })}
        <IconButton
          disabled={busy || (page + 1 >= pages && !hasMore)}
          icon="navigationForward"
          label={m.action_next()}
          onClick={() => onPage(page + 1)}
          size="toolbar"
          type="button"
          variant="outline"
        />
      </ButtonGroup>
    </div>
  );
}
