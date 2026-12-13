import { type ReactNode, useEffect } from 'react';
import { PublicNav } from '@/components/app/PublicHeader';
import { Icon } from '@/components/ui/Icon';
import { m } from '@/i18n';
import { bindOutline } from './outline';

export type Section = { id: string; title: string; depth?: number };

function Outline({ sections }: { sections: Section[] }) {
  // Study pages hydrate. For static notes the page entry binds this instead.
  useEffect(bindOutline, []);
  const title = (
    <>
      <Icon name="tableOfContents" size={15} />
      {m.public_on_this_page()}
    </>
  );
  return (
    <nav aria-label={m.public_on_this_page()} className="reader-outline">
      <div className="reader-label hidden items-center gap-2 lg:flex">
        {title}
      </div>
      <button
        aria-controls="reader-links"
        aria-expanded="false"
        className="peer flex w-full items-center gap-2 rounded-button border border-line px-3 py-2.5 hover:bg-item-hover lg:hidden"
        type="button"
      >
        {title}
        <Icon className="ml-auto" name="chevronDown" size={16} />
      </button>
      <ol
        className="mt-2 hidden border-divider border-l peer-aria-expanded:block lg:block"
        id="reader-links"
      >
        {sections.map(({ id, title, depth = 0 }) => (
          <li key={id}>
            <a href={`#${id}`} style={{ paddingInlineStart: 12 + depth * 12 }}>
              {title}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function Reader({
  header,
  children,
  sections,
}: {
  header?: ReactNode;
  children: ReactNode;
  sections?: Section[];
}) {
  return (
    <div className="reader page-frame t-body h-dvh text-fg">
      <div className="reader-scroll h-full overflow-auto">
        <header className="border-divider border-b">
          <div className="mx-auto flex min-h-15 max-w-7xl items-center justify-between gap-3 px-4 sm:min-h-16 sm:px-8">
            <a className="font-extrabold text-base" href="/">
              Capy Notebook
            </a>
            <PublicNav />
          </div>
        </header>
        <main className="mx-auto max-w-196 pt-2 pb-12 sm:pt-8">
          {header}
          {!!sections?.length && <Outline sections={sections} />}
          <div className="reader-content min-w-0">{children}</div>
        </main>
      </div>
    </div>
  );
}
