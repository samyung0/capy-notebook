import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState } from 'react';
import { tagsQuery } from '@/api/hooks';
import type { Tag, TagInput } from '@/api/types';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { TagBadge } from './Badge';
import { Icon } from './Icon';
import { IconButton } from './IconButton';
import { Popover, PopoverAnchor, PopoverContent } from './Popover';

type Option =
  | { type: 'create'; value: string }
  | { type: 'existing'; tag: Tag };

export interface TagSelectProps {
  /** Suggestions in place of the user's catalog of `kind` (an item bank's
   * tags). */
  catalog?: Tag[];
  invalid?: boolean;
  /** Tag catalog scope — 'workspace' | 'quiz' | 'card'. */
  kind?: string;
  /** When set, refuse to add tags beyond this count. */
  max?: number;
  /** Silent cap on one tag's length. */
  maxLength?: number;
  onChange: (next: TagInput[]) => void;
  placeholder?: string;
  value: TagInput[];
}

/**
 * Tag editor with reuse-aware autocomplete. Selected tags render as removable
 * chips; typing filters the user's existing catalog (loaded once via useTags,
 * filtered client-side). Picking an existing tag carries its `id` so the backend
 * reuses that catalog row (preserving its metadata); creating a new one sends
 * `{ value }` with no id.
 */
export function TagSelect({
  catalog: given,
  value,
  onChange,
  kind = 'workspace',
  max,
  maxLength,
  placeholder,
  invalid,
}: TagSelectProps) {
  const { data: owned = [] } = useQuery({
    ...tagsQuery(kind),
    enabled: !given,
    meta: { errorBoundary: false },
  });
  const catalog = given ?? owned;
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const listId = useId();

  const selected = value ?? [];
  const atMax = max != null && selected.length >= max;
  const selectedKeys = useMemo(
    () => new Set(selected.map((t) => t.value.trim().toLowerCase())),
    [selected]
  );

  const q = query.trim();
  const suggestions = useMemo(() => {
    const ql = q.toLowerCase();
    return catalog.filter(
      (t) =>
        !selectedKeys.has(t.value.toLowerCase()) &&
        (!ql || t.value.toLowerCase().includes(ql))
    );
  }, [catalog, q, selectedKeys]);

  const hasExact =
    q.length > 0 &&
    (selectedKeys.has(q.toLowerCase()) ||
      catalog.some((t) => t.value.toLowerCase() === q.toLowerCase()));
  const canCreate = q.length > 0 && !hasExact;

  const options: Option[] = [];
  if (canCreate) options.push({ type: 'create', value: q });
  for (const t of suggestions) options.push({ tag: t, type: 'existing' });

  const activeIdx = options.length ? Math.min(active, options.length - 1) : 0;
  const showList = open && !atMax && options.length > 0;

  function addTag(next: TagInput) {
    const key = next.value.trim().toLowerCase();
    if (!key || selectedKeys.has(key) || atMax) return;
    onChange([...selected, { id: next.id, value: next.value.trim() }]);
    setQuery('');
    setActive(0);
    inputRef.current?.focus();
  }

  function removeAt(i: number) {
    onChange(selected.filter((_, idx) => idx !== i));
  }

  function commit(opt: Option) {
    if (opt.type === 'create') addTag({ value: opt.value });
    else addTag({ id: opt.tag.id, value: opt.tag.value });
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    switch (e.key) {
      case 'Enter':
        e.preventDefault();
        if (showList) commit(options[activeIdx]);
        break;
      case 'ArrowDown':
        e.preventDefault();
        setOpen(true);
        setActive((a) =>
          open ? Math.max(0, Math.min(a + 1, options.length - 1)) : 0
        );
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActive((a) => Math.max(a - 1, 0));
        break;
      case 'Backspace':
        if (query === '' && selected.length) removeAt(selected.length - 1);
        break;
      case 'Escape':
        if (showList) {
          e.preventDefault();
          e.stopPropagation();
        }
        setOpen(false);
        break;
    }
  }

  return (
    <Popover onOpenChange={setOpen} open={showList}>
      <PopoverAnchor asChild>
        <div
          className={cn(
            'flex min-h-10 flex-wrap items-center gap-1.5 rounded-input border border-line bg-field px-1.5 py-1 transition-colors duration-150 focus-within:border-action-accent sm:min-h-11',
            invalid && 'motion-error-shake border-solid-error'
          )}
          onClick={() => {
            inputRef.current?.focus();
            setOpen(true);
          }}
          ref={setAnchor}
        >
          {selected.map((t, i) => (
            <TagBadge key={`${t.id ?? 'new'}:${t.value}:${i}`} value={t.value}>
              <IconButton
                aria-label={m.tag_remove({ name: t.value })}
                className="-my-px -mr-1.5 size-6 shrink-0 rounded-full p-0 text-fg-muted hover:text-fg [&>svg]:size-3.5"
                icon="x"
                onClick={(e) => {
                  e.stopPropagation();
                  removeAt(i);
                }}
                size="xs"
                type="button"
                variant="ghost"
              />
            </TagBadge>
          ))}
          {!atMax && (
            <input
              aria-activedescendant={
                showList ? `${listId}-${activeIdx}` : undefined
              }
              aria-autocomplete="list"
              aria-controls={showList ? listId : undefined}
              aria-expanded={showList}
              aria-invalid={invalid}
              aria-label={m.common_tags()}
              autoComplete="off"
              className="t-body w-0 min-w-24 flex-1 border-none bg-transparent px-2 py-1 outline-none placeholder:text-placeholder"
              maxLength={maxLength}
              onBlur={() => setOpen(false)}
              onChange={(e) => {
                setQuery(e.target.value);
                setOpen(true);
                setActive(0);
              }}
              onFocus={() => setOpen(true)}
              onKeyDown={onKeyDown}
              placeholder={
                selected.length
                  ? ''
                  : (placeholder ?? m.tag_search_placeholder())
              }
              ref={inputRef}
              role="combobox"
              value={query}
            />
          )}
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        alignWidthToTrigger
        aria-hidden={!showList || undefined}
        aria-label={m.common_tags()}
        className="max-h-(--tag-dropdown-height) overflow-auto p-1 shadow-lg!"
        // Keep the list inside the modal's allowed scroll area.
        container={anchor?.closest('[data-slot="dialog-content"]')}
        id={listId}
        inert={!showList}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (event.target instanceof Node && anchor?.contains(event.target)) {
            event.preventDefault();
          }
        }}
        onOpenAutoFocus={(event) => event.preventDefault()}
        role="listbox"
        sideOffset={6}
      >
        <ul
          // Keep focus in the input so a click commits before blur closes the list.
          onMouseDown={(e) => {
            e.preventDefault();
          }}
          role="presentation"
        >
          {options.map((opt, i) => {
            const isActive = i === activeIdx;
            const key = opt.type === 'create' ? '__create__' : opt.tag.id;
            return (
              <li key={key} role="presentation">
                <button
                  aria-selected={isActive}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm',
                    isActive
                      ? 'bg-surface-hover-bg'
                      : 'hover:bg-surface-hover-bg'
                  )}
                  id={`${listId}-${i}`}
                  onClick={() => commit(opt)}
                  onMouseEnter={() => setActive(i)}
                  role="option"
                  tabIndex={-1}
                  type="button"
                >
                  {opt.type === 'create' ? (
                    <>
                      <Icon
                        className="size-4 -translate-y-px text-fg-muted"
                        name="plus"
                      />
                      <span>
                        Create{' '}
                        <span className="font-medium">“{opt.value}”</span>
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="-translate-y-px text-fg-muted">#</span>
                      <span className="font-medium">{opt.tag.value}</span>
                    </>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
