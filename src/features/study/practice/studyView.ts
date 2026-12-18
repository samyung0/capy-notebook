import type { Workspace } from '@/api/types';
import { canManageWorkspaceSettings } from '@/features/workspace/access';

/** The workspace pages that came out of Study (Epo 2026-11-11), each with its
 * own place on the rail: To do (Assignments to a class's staff), Practice,
 * Members, and Study itself, which is its viewer's own marks and mastery
 * (`summary`). */
export type StudyPage =
  | 'members'
  | 'assignments'
  | 'practice'
  | 'summary'
  | 'analysis'
  | 'bank'
  | 'history';

/** Which of those this person has (Epo 2026-11-04, board U3; 2026-11-11). A
 * class's owner and teaching assistants manage: Assignments, Members, and
 * Study, whose Overview and Topics are every member's marks (Epo 2026-11-13),
 * with Practice's quizzes and topics. Everyone else has Practice and Study, a
 * class's To do, and a member also Members, without marks (a link or public
 * visitor may not read who the members are); in a personal workspace the owner
 * and editors also add and edit. A personal workspace has no To do: nothing is
 * given out there, and its people study by practising (Epo 2026-11-21). */
export function studyView(
  workspace: Pick<Workspace, 'kind' | 'role'> | undefined | null
) {
  const canEdit = canManageWorkspaceSettings(workspace);
  const isClass = workspace?.kind === 'class';
  const manages = isClass && canEdit;
  const pages: StudyPage[] = manages
    ? ['assignments', 'practice', 'members', 'summary', 'bank']
    : [
        ...(isClass ? (['assignments'] as const) : []),
        'practice',
        ...(workspace?.role ? (['members'] as const) : []),
        'summary',
        'analysis',
        'history',
      ];
  return { canEdit, manages, pages };
}
