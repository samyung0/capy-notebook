import { useState } from 'react';
import {
  createItemBankQuestionBodyTagsItemMax,
  createItemBankQuestionBodyTagsMax,
} from '@/api/gen/validatorLimits';
import { useItemBanks, useSaveItemBankQuestion } from '@/api/itemBanks';
import type { ItemBank, Question, Topic } from '@/api/types';
import { Icon } from '@/components/ui/Icon';
import { Popover, PopoverTrigger } from '@/components/ui/Popover';
import { Separator } from '@/components/ui/Separator';
import {
  ToolbarPopoverButton,
  ToolbarPopoverContent,
  ToolbarPopoverGroup,
  ToolbarPopoverItem,
} from '@/components/ui/ToolbarPopover';
import { userToast } from '@/components/ui/userToast';
import { withTopics } from '@/features/questions/TopicField';
import { withoutBlanks } from '@/features/questions/types';
import { validateQuestion } from '@/features/questions/validation';
import { m } from '@/i18n';
import { CopyError } from '@/lib/errors';
import { BankFormDialog } from './BankFormDialog';
import { bankName, writableBanks } from './bankText';

/** A topic's name as a bank tag: a tag holds no comma, so each becomes a
 * space, and it is cut to a tag's length by whole characters, never half an
 * emoji. */
export const topicTag = (name: string) => {
  let tag = '';
  for (const char of name.replaceAll(',', ' ').replace(/\s+/g, ' ').trim()) {
    if (tag.length + char.length > createItemBankQuestionBodyTagsItemMax) break;
    tag += char;
  }
  return tag.trim();
};

/** The words under a refused Add to bank's "Could not save question": a rule
 * the bank holds, such as no film, in its own words; any other failure has
 * none (Epo 2026-12-21, "Editor messages"). */
export function refusalWords(failure: unknown): string | undefined {
  return failure instanceof CopyError ? failure.message : undefined;
}

/** The copy a bank takes (Epo 2026-12-03): a bank knows no class's topics, so
 * each topic the question counts toward becomes a plain tag of its name,
 * once whatever its case, up to the tags a bank question holds. */
export function bankCopy(question: Question, topics: Topic[]) {
  const tags = new Map<string, string>();
  for (const topic of topics) {
    const tag = topicTag(topic.name);
    if (tag && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
  }
  return {
    question: withTopics(withoutBlanks(question), []),
    tags: [...tags.values()].slice(0, createItemBankQuestionBodyTagsMax),
  };
}

/**
 * A quiz question's Add to bank (Epo 2026-12-03, board AddToBank): a submenu
 * of the banks the caller may add to, theirs then those shared with them to
 * edit, and New bank, each taking a copy of the question as it stands.
 * Mounted with its menu, so the banks load on open.
 */
export function AddToBankItem({
  disabled,
  onDone,
  question,
  topics,
}: {
  /** Keys still loading, or the question isn't complete. */
  disabled?: boolean;
  /** Closes the question's menu. */
  onDone: () => void;
  question: Question;
  /** The topics it counts toward: its own, else its quiz's. */
  topics: Topic[];
}) {
  const { data: banks = [] } = useItemBanks(!disabled);
  const { mine, shared } = writableBanks(banks);
  const { mutateAsync: save } = useSaveItemBankQuestion();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const add = (bank: ItemBank) => {
    const copy = bankCopy(question, topics);
    // A bank holds no film yet (Epo 2026-12-21): refused in the bank's words,
    // never stripped.
    try {
      validateQuestion(copy.question, { itemBank: true });
    } catch (failure) {
      userToast({
        description: refusalWords(failure),
        title: m.question_ui_could_not_save_question(),
        variant: 'error',
      });
      return;
    }
    void save({ bankId: bank.id, ...copy }).then(() =>
      userToast({ title: m.bank_added({ bank: bankName(bank) }) })
    );
  };
  const group = (label: string, list: ItemBank[]) =>
    list.length > 0 && (
      <ToolbarPopoverGroup label={label}>
        {list.map((bank) => (
          <ToolbarPopoverItem
            key={bank.id}
            label={bankName(bank)}
            onClick={() => {
              onDone();
              add(bank);
            }}
          />
        ))}
      </ToolbarPopoverGroup>
    );
  return (
    <>
      <Popover onOpenChange={setOpen} open={open}>
        <PopoverTrigger asChild>
          <ToolbarPopoverButton disabled={disabled}>
            <span className="flex size-4.5 shrink-0 items-center justify-center">
              <Icon name="archive" />
            </span>
            <span className="min-w-0 flex-1">{m.bank_add_to()}</span>
            <Icon className="ml-auto" name="chevronRight" />
          </ToolbarPopoverButton>
        </PopoverTrigger>
        <ToolbarPopoverContent align="start" className="w-52" side="left">
          {group(m.bank_my_banks(), mine)}
          {group(m.bank_shared_with_me(), shared)}
          {mine.length + shared.length > 0 && <Separator className="my-1" />}
          <ToolbarPopoverItem
            icon={<Icon name="plus" />}
            label={m.bank_new()}
            onClick={() => {
              setOpen(false);
              setCreating(true);
            }}
          />
        </ToolbarPopoverContent>
      </Popover>
      {/* Beside the submenu, inside the question's menu, so the menu stays
       * open behind it until the bank is made. */}
      {creating && (
        <BankFormDialog
          onClose={() => {
            setCreating(false);
            onDone();
          }}
          onDone={add}
          open
        />
      )}
    </>
  );
}
