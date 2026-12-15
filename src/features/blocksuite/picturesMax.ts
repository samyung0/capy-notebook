import { BOARD_PICTURES_MAX } from '@/api/limits.generated';
import { m } from '@/i18n';

/* Pictures (Epo 2026-12-10, P8): every question board's count, a student's
 * answer's too, since the server resolves each picture when it draws one.
 * Apart from serverDrawn.ts so a question's check (validation.ts), which chat
 * and notes load, takes no board catalog, character table or Yjs. */

export const PICTURES_MAX = BOARD_PICTURES_MAX;

export const tooManyPictures = () =>
  m.drawing_pictures_too_many({ max: PICTURES_MAX });
