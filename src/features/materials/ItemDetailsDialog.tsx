import { zodResolver } from '@hookform/resolvers/zod';
import { useId } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { uploadCoverImage } from '@/api/covers';
import {
  UpdateMaterialBody,
  updateMaterialBodyDescriptionMax,
  updateMaterialBodyTagsItemValueMax,
  updateMaterialBodyTagsMax,
  updateMaterialBodyTitleMax,
} from '@/api/gen/validators';
import { useUpdateMaterial } from '@/api/hooks';
import type { CoverConfig, Material } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { CoverArt } from '@/components/ui/CoverArt';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import { flattenTagErrors } from '@/components/ui/flattenTagErrors';
import { Input, InputError, InputTitle } from '@/components/ui/Input';
import { TagSelect } from '@/components/ui/TagSelect';
import { Textarea } from '@/components/ui/TextArea';
import { CoverField } from '@/features/workspace/CoverField';
import { m } from '@/i18n';
import {
  coverPaint,
  coverPatch,
  defaultCover,
  shownCover,
} from '@/lib/coverArt';
import { textLength } from '@/lib/textLength';

const DetailsBody = z.object({
  cover: UpdateMaterialBody.shape.cover.unwrap().nullable(),
  description: UpdateMaterialBody.shape.description.unwrap().trim(),
  tags: UpdateMaterialBody.shape.tags.unwrap(),
  title: z.string().trim().min(1).max(updateMaterialBodyTitleMax),
});
type DetailsValues = z.infer<typeof DetailsBody>;

/** Materials whose page shows a banner: a note's, quiz's or set's cover. */
export const takesBanner = (kind: Material['kind']) =>
  kind === 'note' || kind === 'quiz' || kind === 'flashcards';

/** The picker's preview: the banner strip as the page shows it. */
function BannerPreview({
  cover,
  name,
  ownerId,
}: {
  cover: CoverConfig | null;
  name: string;
  ownerId: string;
}) {
  const shown = shownCover(cover) ?? defaultCover(ownerId);
  return (
    <div className="relative h-28 w-full overflow-hidden rounded-card bg-page">
      <CoverArt paint={{ ...coverPaint(ownerId, name, shown), shade: false }} />
    </div>
  );
}

/**
 * Edit details (Epo 2026-12-08, boards EditDialog and EditTags), from the
 * quiet row above a material's title: its name, for a note, quiz or set its
 * banner (the workspace dialog's cover field), and its tags, from the editor's
 * own tag list, shown on Explore and the public page and never in study. One
 * metadata patch saves what changed.
 */
export function ItemDetailsDialog({
  material,
  onClose,
}: {
  material: Pick<
    Material,
    'id' | 'title' | 'kind' | 'workspaceId' | 'cover' | 'tags' | 'description'
  >;
  onClose: () => void;
}) {
  const banner = takesBanner(material.kind);
  const { mutateAsync: update } = useUpdateMaterial(material.workspaceId ?? '');
  const formId = useId();
  const {
    control,
    formState: { dirtyFields, isDirty, isSubmitting, isValid },
    handleSubmit,
    setFocus,
  } = useForm<DetailsValues>({
    defaultValues: {
      cover: material.cover ?? null,
      description: material.description ?? '',
      tags: material.tags ?? [],
      title: material.title,
    },
    mode: 'onChange',
    resolver: zodResolver(DetailsBody),
  });
  const title = useWatch({ control, name: 'title' });
  const submit = handleSubmit(async (values) => {
    await update({
      id: material.id,
      patch: {
        ...(dirtyFields.description ? { description: values.description } : {}),
        ...(dirtyFields.title ? { title: values.title } : {}),
        ...(dirtyFields.cover ? coverPatch(values.cover) : {}),
        ...(dirtyFields.tags ? { tags: values.tags } : {}),
      },
    });
    onClose();
  });
  return (
    <SimpleDialog
      action={
        <Button
          disabled={!(isDirty && isValid) || isSubmitting}
          form={formId}
          size="lg"
          type="submit"
          variant="accent"
        >
          {isSubmitting ? <Spinner /> : m.action_save()}
        </Button>
      }
      formId={formId}
      // While pending the dialog stays, so a refusal still shows in it.
      onClose={() => {
        if (!isSubmitting) onClose();
      }}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        setFocus('title');
      }}
      onSubmit={submit}
      open
      pending={isSubmitting}
      title={
        material.kind === 'quiz'
          ? m.quiz_settings()
          : material.kind === 'flashcards'
            ? m.flashcards_settings()
            : m.item_details_edit()
      }
    >
      <div className="flex flex-col gap-4">
        <Controller
          control={control}
          name="title"
          render={({ field, fieldState }) => (
            <label className="flex flex-col gap-1.5">
              <InputTitle
                count={{
                  max: updateMaterialBodyTitleMax,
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
                required
              />
              {fieldState.invalid && <InputError errors={[fieldState.error]} />}
            </label>
          )}
        />
        {banner && (
          <Controller
            control={control}
            name="description"
            render={({ field, fieldState }) => (
              <label className="flex flex-col gap-1.5">
                <InputTitle
                  count={{
                    max: updateMaterialBodyDescriptionMax,
                    value: textLength(field.value),
                  }}
                >
                  {m.summary_description_label()}
                </InputTitle>
                <Textarea
                  {...field}
                  aria-invalid={fieldState.invalid}
                  placeholder={m.item_description_placeholder()}
                />
                {fieldState.invalid && (
                  <InputError errors={[fieldState.error]} />
                )}
              </label>
            )}
          />
        )}
        {banner && (
          <Controller
            control={control}
            name="cover"
            render={({ field }) => (
              <div className="flex flex-col gap-1.5">
                <InputTitle>{m.item_banner_label()}</InputTitle>
                <CoverField
                  banner
                  disabled={isSubmitting}
                  name={title || material.title}
                  onChange={field.onChange}
                  ownerId={material.id}
                  preview={(cover) => (
                    <BannerPreview
                      cover={cover}
                      name={title || material.title}
                      ownerId={material.id}
                    />
                  )}
                  upload={(file) =>
                    uploadCoverImage(
                      {
                        id: material.id,
                        kind: material.kind as 'note' | 'quiz' | 'flashcards',
                      },
                      file
                    )
                  }
                  value={field.value}
                />
              </div>
            )}
          />
        )}
        <Controller
          control={control}
          name="tags"
          render={({ field, fieldState }) => (
            <div className="flex flex-col gap-1.5">
              <InputTitle
                count={{
                  from: updateMaterialBodyTagsMax - 1,
                  max: updateMaterialBodyTagsMax,
                  value: field.value.length,
                }}
              >
                {m.common_tags()}
              </InputTitle>
              <TagSelect
                invalid={fieldState.invalid}
                kind="material"
                max={updateMaterialBodyTagsMax}
                maxLength={updateMaterialBodyTagsItemValueMax}
                onChange={field.onChange}
                value={field.value}
              />
              {fieldState.invalid && (
                <InputError errors={flattenTagErrors(fieldState.error)} />
              )}
            </div>
          )}
        />
      </div>
    </SimpleDialog>
  );
}
