import { zodResolver } from '@hookform/resolvers/zod';
import { useMemo } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import {
  CreateItemBankBody,
  createItemBankBodyDescriptionMax,
  createItemBankBodyNameMax,
} from '@/api/gen/validators';
import { useCreateItemBank, useUpdateItemBank } from '@/api/itemBanks';
import type { ItemBank } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import { Input, InputError, InputTitle } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/TextArea';
import { m } from '@/i18n';
import { textLength } from '@/lib/textLength';

type BankFields = { description: string; name: string };

/** The dialog's checks, the server's limits: a name of 1–80 characters,
 * spaces alone none, and a description up to 500; My bank's name is fixed. */
export const bankFieldsSchema = (named: boolean) =>
  z.object({
    description: CreateItemBankBody.shape.description,
    name: named
      ? z.string().trim().pipe(CreateItemBankBody.shape.name)
      : z.string(),
  });

/**
 * New bank and Edit details (Epo 2026-12-03): a name and a description, at the
 * workspace's limits (80 and 500 characters), in the app's dialog. My bank
 * keeps its name, so its dialog edits the description alone. With
 * `workspaceId` a new bank is shared with that workspace to edit.
 */
export function BankFormDialog({
  bank,
  onClose,
  onDone,
  open,
  workspaceId,
}: {
  /** The bank whose details are edited; a new one without it. */
  bank?: ItemBank;
  onClose: () => void;
  /** The bank made or saved. */
  onDone?: (bank: ItemBank) => void;
  open: boolean;
  workspaceId?: string;
}) {
  const named = !bank?.isDefault;
  const schema = useMemo(() => bankFieldsSchema(named), [named]);
  const {
    control,
    formState: { isDirty, isSubmitting, isValid },
    handleSubmit,
  } = useForm<BankFields>({
    defaultValues: {
      description: bank?.description ?? '',
      name: bank?.name ?? '',
    },
    mode: 'onChange',
    resolver: zodResolver(schema),
  });
  const { mutateAsync: create } = useCreateItemBank();
  const { mutateAsync: update } = useUpdateItemBank();

  const submit = handleSubmit(async ({ description, name }) => {
    try {
      const saved = bank
        ? await update({
            description,
            id: bank.id,
            ...(named && { name: name.trim() }),
          })
        : await create({ description, name: name.trim(), workspaceId });
      onDone?.(saved);
      onClose();
    } catch {
      // The dialog stays open with what was typed; the global mutation
      // handler says why.
    }
  });

  return (
    <SimpleDialog
      action={
        <Button
          disabled={!isDirty || !isValid || isSubmitting}
          size="lg"
          type="submit"
          variant="accent"
        >
          {isSubmitting ? (
            <Spinner />
          ) : bank ? (
            m.action_save()
          ) : (
            m.action_create()
          )}
        </Button>
      }
      onClose={onClose}
      onSubmit={submit}
      open={open}
      title={bank ? m.bank_edit_details() : m.bank_new()}
    >
      <div className="flex flex-col gap-5">
        {named && (
          <Controller
            control={control}
            name="name"
            render={({ field, fieldState }) => (
              <label className="flex flex-col gap-1.5">
                <InputTitle
                  count={{
                    max: createItemBankBodyNameMax,
                    value: textLength(field.value),
                  }}
                  required
                >
                  {m.common_name()}
                </InputTitle>
                <Input
                  {...field}
                  aria-invalid={fieldState.invalid}
                  autoComplete="off"
                  autoFocus
                />
                {fieldState.invalid && (
                  <InputError errors={[fieldState.error]} />
                )}
              </label>
            )}
          />
        )}
        <Controller
          control={control}
          name="description"
          render={({ field, fieldState }) => (
            <label className="flex flex-col gap-1.5">
              <InputTitle
                count={{
                  max: createItemBankBodyDescriptionMax,
                  value: textLength(field.value),
                }}
              >
                {m.summary_description_label()}
              </InputTitle>
              <Textarea
                {...field}
                aria-invalid={fieldState.invalid}
                autoFocus={!named}
              />
              {fieldState.invalid && <InputError errors={[fieldState.error]} />}
            </label>
          )}
        />
      </div>
    </SimpleDialog>
  );
}
