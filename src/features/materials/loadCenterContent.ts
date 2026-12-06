/** The open file's pane (CenterContent) with its viewers, Office, rooms and
 * quizzes: a workspace loads it only when a file opens, from the route's
 * loader for a link that names one (2026-12-03). */
export const loadCenterContent = () => import('./CenterContent');
