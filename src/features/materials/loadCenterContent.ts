import { chunk } from '@/lib/useLoadedChunk';

/** The open file's pane (CenterContent) with its viewers, Office, rooms and
 * quizzes: a workspace loads it only when a file opens, from the route's
 * loader for a link that names one (2026-12-03). */
export const loadCenterContent = () => import('./CenterContent');

/** A note's, quiz's or set's body with its editors: CenterContent renders it
 * from this chunk, which the route starts for a link that names a material,
 * so a file's pane never loads them (bench/app-load 2026-12-07). */
export const materialBodyChunk = chunk(() => import('./MaterialBody'));
