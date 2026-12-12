import { BOARD_PICTURES_MAX } from '@/api/limits.generated';
import { m } from '@/i18n';

/* Pictures (Epo 2026-12-10, P8): every question board's count, a student's
 * answer's too, since the server resolves each picture when it draws one.
 * Apart from serverDrawn.ts so a question's check (validation.ts), which chat
 * and notes load, takes no board catalog, character table or Yjs. */

/** The pictures and films a board holds together (the catalog's
 * BOARD_IMAGES_MAX). */
export const PICTURES_MAX = BOARD_PICTURES_MAX;

/** What a board past PICTURES_MAX says, at a paste, at Done and in a
 * question's check (validation.ts): on a board the server draws, pictures
 * and films together; on a student's answer, which never holds a film,
 * pictures (Epo 2026-12-11). */
export const tooManyPictures = (drawn: boolean) =>
  drawn
    ? m.drawing_pictures_and_films_too_many({ max: PICTURES_MAX })
    : m.drawing_pictures_too_many({ max: PICTURES_MAX });
