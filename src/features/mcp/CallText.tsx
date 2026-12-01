import { Link } from '@tanstack/react-router';
import type { RefObject } from 'react';
import type { MCPWorkspaceCall } from '@/api/types';
import { callAction, goneItem } from './labels';

/** Both activity lists sit in dialogs that scroll their body or their card;
 * against the viewport a list's end loads the next page once either reaches
 * it. */
export const VIEWPORT: RefObject<Element | null> = { current: null };

const NAME = 'font-semibold text-fg';
const LINK = 'font-semibold text-fg hover:underline';

/** The item a call named by its current name: a link where the item has a
 * page of its own (a file; a note, quiz or set), else what it was once gone
 * or out of the reader's reach. */
function CallItem({
  itemId,
  itemKind,
  itemName,
}: Pick<MCPWorkspaceCall, 'itemId' | 'itemKind' | 'itemName'>) {
  if (!(itemKind && itemId)) return null;
  if (itemName === null)
    return <span className="text-fg-secondary">{goneItem(itemKind)}</span>;
  if (itemKind === 'file')
    return (
      <Link className={LINK} params={{ fileId: itemId }} to="/files/$fileId">
        {itemName}
      </Link>
    );
  if (itemKind === 'material')
    return (
      <Link
        className={LINK}
        params={{ materialId: itemId }}
        to="/materials/$materialId"
      >
        {itemName}
      </Link>
    );
  return <span className={NAME}>{itemName}</span>;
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
