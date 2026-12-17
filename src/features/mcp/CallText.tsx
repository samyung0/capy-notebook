import { Link } from '@tanstack/react-router';
import type { RefObject } from 'react';
import type { MCPWorkspaceCall } from '@/api/types';
import { officeLinkHint } from '@/features/files/fileUtils';
import { assignmentsLink } from '@/features/study/studyRoutes';
import { callAction, goneItem } from './labels';

/** Both activity lists scroll by themselves, or on phones Agent activity's
 * page does; against the viewport a list's end loads the next page once the
 * scroller shows it. */
export const VIEWPORT: RefObject<Element | null> = { current: null };

/** The item a call named by its current name: a link where the item has a
 * page of its own (a file; a note, quiz or set; a question bank; an
 * assignment, open on its class's Assignments page), else what it was once gone or out of the
 * reader's reach. */
function CallItem({
  itemId,
  itemKind,
  itemName,
  workspaceId,
}: Pick<MCPWorkspaceCall, 'itemId' | 'itemKind' | 'itemName' | 'workspaceId'>) {
  if (!(itemKind && itemId)) return null;
  if (itemName === null)
    return <span className="text-fg-secondary">{goneItem(itemKind)}</span>;
  if (itemKind === 'file')
    return (
      <Link
        className="font-semibold text-fg hover:underline"
        params={{ fileId: itemId }}
        search={officeLinkHint({ name: itemName })}
        to="/files/$fileId"
      >
        {itemName}
      </Link>
    );
  if (itemKind === 'material')
    return (
      <Link
        className="font-semibold text-fg hover:underline"
        params={{ materialId: itemId }}
        to="/materials/$materialId"
      >
        {itemName}
      </Link>
    );
  if (itemKind === 'item_bank')
    return (
      <Link
        className="font-semibold text-fg hover:underline"
        params={{ bankId: itemId }}
        to="/question-banks/$bankId"
      >
        {itemName}
      </Link>
    );
  if (itemKind === 'assignment' && workspaceId)
    return (
      <Link
        className="font-semibold text-fg hover:underline"
        {...assignmentsLink(workspaceId, { assignment: itemId })}
      >
        {itemName}
      </Link>
    );
  return <span className="font-semibold text-fg">{itemName}</span>;
}

/** A call as its row reads: what it did, then the item it named. */
export function CallText({ call }: { call: MCPWorkspaceCall }) {
  return (
    <>
      <span className="text-fg-secondary">{callAction(call)}</span>
      {call.itemKind && ' '}
      <CallItem {...call} />
    </>
  );
}
