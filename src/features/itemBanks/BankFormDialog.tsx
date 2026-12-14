import { zodResolver } from '@hookform/resolvers/zod';
import { useMemo } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { uploadCoverImage } from '@/api/covers';
import {
  CreateItemBankBody,
  createItemBankBodyDescriptionMax,
  createItemBankBodyNameMax,
  UpdateItemBankBody,
} from '@/api/gen/validators';
import { useCreateItemBank, useUpdateItemBank } from '@/api/itemBanks';
import type { ItemBank } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import { Input, InputError, InputTitle } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/TextArea';
import { ExploreCardFace, kindLine } from '@/features/explore/ExploreCard';
import { CoverField } from '@/features/workspace/CoverField';
import { m } from '@/i18n';
import { coverPatch } from '@/lib/coverArt';
import { textLength } from '@/lib/textLength';
import { bankName, questionCount } from './bankText';

type BankFields = z.infer<ReturnType<typeof bankFieldsSchema>>;

/** The dialog's checks, the server's limits: a name of 1–80 characters,
 * spaces alone none, and a description up to 500; My bank's name is fixed. */
export const bankFieldsSchema = (named: boolean) =>
  z.object({
    cover: UpdateItemBankBody.shape.cover.nullable(),
    description: CreateItemBankBody.shape.description,
    name: named
      ? z.string().trim().pipe(CreateItemBankBody.shape.name)
      : z.string(),
  });

/**
 * New bank and bank settings: a name and a description, at the
 * workspace's limits (80 and 500 characters), in the app's dialog. My bank
 * keeps its name, so its settings edit the description and cover. With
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
    formState: { dirtyFields, isDirty, isSubmitting, isValid },
    handleSubmit,
  } = useForm<BankFields>({
    defaultValues: {
      cover: bank?.cover ?? null,
      description: bank?.description ?? '',
      name: bank?.name ?? '',
    },
    mode: 'onChange',
    resolver: zodResolver(schema),
  });
  const { mutateAsync: create } = useCreateItemBank();
  const { mutateAsync: update } = useUpdateItemBank();

  const draftName = useWatch({ control, name: 'name' });
  const previewName = bank?.isDefault
    ? bankName({ ...bank, role: undefined })
    : draftName;
  const submit = handleSubmit(async ({ cover, description, name }) => {
    try {
      const saved = bank
        ? await update({
            ...(dirtyFields.description && { description }),
            ...(dirtyFields.cover && coverPatch(cover ?? null)),
            id: bank.id,
            ...(named && dirtyFields.name && { name: name.trim() }),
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
      pending={isSubmitting}
      title={bank ? m.bank_settings() : m.bank_new()}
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
        {bank && (
          <Controller
            control={control}
            name="cover"
            render={({ field }) => (
              <div className="flex flex-col gap-1.5">
                <InputTitle>{m.item_banner_label()}</InputTitle>
                <CoverField
                  banner
                  disabled={isSubmitting}
                  name={previewName}
                  onChange={field.onChange}
                  ownerId={bank.id}
                  preview={(cover) => (
                    <div className="@container w-[267px] max-w-full">
                      <ExploreCardFace
                        face={{
                          author: bank.owner,
                          cover: cover ?? undefined,
                          id: bank.id,
                          kind: 'bank',
                          line: kindLine('bank', questionCount(bank.count)),
                          name: previewName,
                        }}
                      />
                    </div>
                  )}
                  upload={(file) =>
                    uploadCoverImage({ id: bank.id, kind: 'bank' }, file)
                  }
                  value={field.value ?? null}
                />
              </div>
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
