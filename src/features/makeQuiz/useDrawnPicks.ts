import { useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';
import type { FileLinks, SourceFile } from '@/api/types';
import { PdfPageError } from '@/features/files/pdfPages';
import { pdfRunPages, type SentPage } from './drawnPages';
import { pageKey, pickedPages } from './makeQuiz';

/** A file's picks the browser hasn't drawn yet. */
export const undrawnPicks = (
  fileId: string,
  selected: ReadonlySet<string>,
  drawn: ReadonlyMap<string, SentPage>
) =>
  pickedPages(selected, fileId).filter(
    (page) => !drawn.has(pageKey({ fileId, page }))
  );

/** A link this close to its end isn't started on. */
const LINK_SPARE_MS = 30_000;

/** Draws the PDFs' picks not drawn yet for the run, a file at a time. It runs
 * with the step, since a file's sheets go when a phone shows the list. A pick
 * that can't be drawn goes to `onUndrawn`, and the rest go on. */
export function useDrawnPicks(
  files: readonly SourceFile[],
  selected: ReadonlySet<string>,
  drawn: ReadonlyMap<string, SentPage>,
  onDrawn: (fileId: string, pages: ReadonlyMap<number, SentPage>) => void,
  onUndrawn: (file: SourceFile, pages: readonly number[]) => void
) {
  const drawing = useRef<AbortController | null>(null);
  const links = useRef(new Map<string, FileLinks>());
  const [, setRuns] = useState(0);
  useEffect(() => () => drawing.current?.abort(), []);
  // Every render looks for the next picks; a run's end renders again.
  useEffect(() => {
    if (drawing.current) return;
    const file = files.find(
      ({ id, kind }) =>
        kind === 'pdf' && undrawnPicks(id, selected, drawn).length > 0
    );
    if (!file) return;
    const pages = undrawnPicks(file.id, selected, drawn);
    const controller = new AbortController();
    const { signal } = controller;
    drawing.current = controller;
    const draw = async () => {
      let link = links.current.get(file.id);
      if (!link || Date.parse(link.expiresAt) - Date.now() < LINK_SPARE_MS) {
        link = await api.get<FileLinks>(
          `/files/${encodeURIComponent(file.id)}/links`,
          { signal }
        );
        links.current.set(file.id, link);
      }
      await pdfRunPages(
        link.url,
        pages,
        (page, sent) => onDrawn(file.id, new Map([[page, sent]])),
        signal
      );
    };
    draw()
      .catch((error: unknown) => {
        if (signal.aborted) return;
        const page = error instanceof PdfPageError ? error.page : undefined;
        onUndrawn(file, page === undefined ? pages : [page]);
      })
      .finally(() => {
        drawing.current = null;
        setRuns((n) => n + 1);
      });
  });
}
