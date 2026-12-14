import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useId, useRef, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { fitWorkspaceIcon, uploadCoverImage } from '@/api/covers';
import {
  CreateWorkspaceBody,
  createWorkspaceBodyDescriptionMax,
  createWorkspaceBodyNameMax,
  createWorkspaceBodyTagsItemValueMax,
  createWorkspaceBodyTagsMax,
  UpdateWorkspaceBody,
} from '@/api/gen/validators';
import { useMe } from '@/api/hooks';
import type { CoverConfig, CreateWorkspaceReq, Workspace } from '@/api/types';
import { WorkspaceCardFace } from '@/components/app/WorkspaceCardFace';
import { Button } from '@/components/ui/Button';
import {
  DialogFooter,
  DialogHeaderAction,
  SimpleDialog,
  useIsPhone,
} from '@/components/ui/Dialog';
import { FormAlert } from '@/components/ui/FormAlert';
import { Spinner } from '@/components/ui/feedback';
import { flattenTagErrors } from '@/components/ui/flattenTagErrors';
import { IconPicker } from '@/components/ui/IconPicker';
import { Input, InputError, InputTitle } from '@/components/ui/Input';
import { TagSelect } from '@/components/ui/TagSelect';
import { Textarea } from '@/components/ui/TextArea';
import { userToast } from '@/components/ui/userToast';
import { m } from '@/i18n';
import { defaultCover } from '@/lib/coverArt';
import { errorCopy, unexpectedErrorId } from '@/lib/errors';
import { IMAGE_ACCEPT } from '@/lib/fitImage';
import { iconStyles, iconUrl } from '@/lib/icon-catalog';
import { textLength } from '@/lib/textLength';
import { CoverField } from './CoverField';
import { randomSeed } from './CoverPicker';
import { WorkspaceKindField } from './WorkspaceKindField';

const workspaceIcons = iconStyles.find(
  (style) => style.id === 'waves'
)!.avatars;

/** The card cover; null restores the automatic cover. */
export type WorkspaceFormValues = Omit<CreateWorkspaceReq, 'cover'> & {
  cover?: CoverConfig | null;
};
const WorkspaceFormBody = CreateWorkspaceBody.extend({
  cover: UpdateWorkspaceBody.shape.cover.nullable(),
});

/** What a submit sends. A new workspace's seedless art cover takes the seed
 * its preview drew with; an image cover takes none (the API refuses one). An
 * edit leaves out a cover it did not change, so saving other fields never
 * rewrites it. */
export function submittedValues(
  values: WorkspaceFormValues,
  mode: 'create' | 'clone' | 'edit',
  coverDirty: boolean,
  draftSeed: string
): WorkspaceFormValues {
  const { cover, ...rest } = values;
  if (mode === 'edit') return coverDirty ? values : rest;
  if (!cover)
    return {
      ...values,
      cover: { ...defaultCover(draftSeed), seed: draftSeed },
    };
  return cover.style !== 'image' && cover.style !== 'flat' && !cover.seed
    ? { ...values, cover: { ...cover, seed: draftSeed } }
    : values;
}

export function WorkspaceFormDialog({
  open,
  setOpen,
  workspace,
  onSubmit,
  mode,
  embedded = false,
  errorMessage,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  workspace: CreateWorkspaceReq &
    Partial<
      Pick<
        Workspace,
        | 'author'
        | 'fileCount'
        | 'iconImageUrl'
        | 'cover'
        | 'id'
        | 'isOwner'
        | 'privacy'
      >
    >;
  onSubmit: (values: WorkspaceFormValues) => Promise<Workspace | void>;
  /** clone creates like create, from a form prefilled with the source. */
  mode: 'create' | 'clone' | 'edit';
  embedded?: boolean;
  /** Shows a failed submit under the form; without it the mutation's own
   * toast reports it. */
  errorMessage?: (error: unknown) => string;
}) {
  const formId = useId();
  const phone = useIsPhone();
  const {
    formState: { dirtyFields, isDirty, isValid, isSubmitting },
    handleSubmit,
    control,
    reset,
    setValue,
    setFocus,
    trigger,
  } = useForm<WorkspaceFormValues>({
    defaultValues: workspace,
    mode: 'onChange',
    resolver: zodResolver(WorkspaceFormBody),
  });
  // The cover picker previews the card with the unsaved name and tags.
  const [name, tags, iconAsset] = useWatch({
    control,
    name: ['name', 'tags', 'iconAsset'],
  });
  // A new workspace has no id to seed its cover art yet, so the preview uses a
  // random seed that the created cover keeps.
  const [draftSeed] = useState(randomSeed);
  const ownerId = workspace.id ?? draftSeed;
  const [formError, setFormError] = useState<{
    errorId: string | null;
    message: string;
  } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [iconPreview, setIconPreview] = useState<string>();
  useEffect(
    () => () => {
      if (iconPreview) URL.revokeObjectURL(iconPreview);
    },
    [iconPreview]
  );
  async function pickIcon(picked?: File) {
    if (!picked || !workspace.id) return;
    setUploading(true);
    try {
      const file = await fitWorkspaceIcon(picked);
      const asset = await uploadCoverImage(
        { id: workspace.id, kind: 'workspace' },
        file
      );
      setIconPreview(URL.createObjectURL(file));
      setValue('iconAsset', asset, { shouldDirty: true, shouldValidate: true });
    } catch (error) {
      userToast({
        title: errorCopy(error, m.cover_upload_failed()),
        variant: 'error',
      });
    } finally {
      setUploading(false);
    }
  }
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      setIconPreview(undefined);
      setFormError(null);
      reset({
        ...workspace,
        cover: workspace.cover ?? null,
        iconId:
          workspace.iconId ??
          (mode === 'create'
            ? workspaceIcons[Math.floor(Math.random() * workspaceIcons.length)]
                .id
            : undefined),
      });
      // A prefilled copy can start over a limit (a name with its suffix):
      // show why Clone is off before the user types.
      if (mode === 'clone') void trigger();
    }
    wasOpen.current = open;
  }, [mode, open, reset, trigger, workspace]);

  const submit = handleSubmit(async (values) => {
    if (uploading) return;
    if (mode === 'edit' && !dirtyFields.iconAsset) delete values.iconAsset;
    setFormError(null);
    try {
      await onSubmit(
        submittedValues(values, mode, !!dirtyFields.cover, draftSeed)
      );
      setOpen(false);
    } catch (error) {
      // Preserve the draft; the form or the mutation's toast reports it.
      if (errorMessage)
        setFormError({
          errorId: unexpectedErrorId(error),
          message: errorMessage(error),
        });
    }
  });
  // The card the cover picker previews, as the form now has it.
  const { data: me } = useMe({ errorBoundary: false });
  const card = {
    author: mode === 'edit' ? workspace.author : me,
    fileCount: workspace.fileCount ?? 0,
    name: name || workspace.name,
    privacy: workspace.privacy ?? 'private',
    tags: tags ?? [],
  };
  const fields = (
    <div className="flex flex-col gap-4">
      <Controller
        control={control}
        name="iconId"
        render={({ field, fieldState }) => (
          <div className="flex flex-col gap-1.5">
            <InputTitle>{m.icon_label()}</InputTitle>
            <div className="flex flex-wrap items-center gap-2.5">
              {field.value && (
                <img
                  alt=""
                  className="size-14 rounded-card object-cover"
                  height={56}
                  src={
                    (iconAsset && (iconPreview || workspace.iconImageUrl)) ||
                    iconUrl(field.value)
                  }
                  width={56}
                />
              )}
              <IconPicker
                disabled={isSubmitting || uploading}
                onChange={(id) => {
                  if (iconAsset) {
                    setIconPreview(undefined);
                    setValue(
                      'iconAsset',
                      workspace.iconAsset && mode === 'edit' ? '' : undefined,
                      { shouldDirty: true, shouldValidate: true }
                    );
                  }
                  field.onChange(id);
                }}
                value={iconAsset ? undefined : field.value}
              />
              {mode === 'edit' && workspace.id && (
                <>
                  <input
                    accept={IMAGE_ACCEPT}
                    hidden
                    onChange={(event) => {
                      void pickIcon(event.target.files?.[0]);
                      event.target.value = '';
                    }}
                    ref={input}
                    type="file"
                  />
                  <Button
                    disabled={isSubmitting || uploading}
                    onClick={() => input.current?.click()}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {uploading && <Spinner className="size-4" />}
                    {m.editor_upload_image()}
                  </Button>
                </>
              )}
            </div>
            {fieldState.invalid && <InputError errors={[fieldState.error]} />}
          </div>
        )}
      />
      <Controller
        control={control}
        name="cover"
        render={({ field }) => (
          <div className="flex flex-col gap-1.5">
            <InputTitle>{m.cover_label()}</InputTitle>
            <CoverField
              disabled={isSubmitting}
              name={card.name}
              onChange={field.onChange}
              ownerId={ownerId}
              preview={(cover) => (
                <WorkspaceCardFace
                  cover={cover}
                  ownerId={ownerId}
                  workspace={card}
                />
              )}
              upload={
                mode === 'edit' && workspace.id
                  ? (file) =>
                      uploadCoverImage(
                        { id: workspace.id ?? '', kind: 'workspace' },
                        file
                      )
                  : undefined
              }
              value={field.value ?? null}
            />
          </div>
        )}
      />
      <Controller
        control={control}
        name="name"
        render={({ field, fieldState }) => (
          <label className="flex flex-col gap-1.5">
            <InputTitle
              count={{
                max: createWorkspaceBodyNameMax,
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
              placeholder={m.workspace_name_placeholder()}
              required
            />
            {fieldState.invalid && <InputError errors={[fieldState.error]} />}
          </label>
        )}
      />
      {(mode === 'create' || (mode === 'edit' && workspace.isOwner)) && (
        <Controller
          control={control}
          name="kind"
          render={({ field }) => (
            // Fixed once the workspace exists (Epo 2026-12-01).
            <WorkspaceKindField
              disabled={isSubmitting || mode === 'edit'}
              onChange={field.onChange}
              value={field.value ?? 'personal'}
            />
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
                max: createWorkspaceBodyDescriptionMax,
                value: textLength(field.value),
              }}
            >
              {m.summary_description_label()}
            </InputTitle>
            <Textarea
              {...field}
              aria-invalid={fieldState.invalid}
              placeholder={m.summary_description_placeholder()}
              value={field.value ?? ''}
            />
            {fieldState.invalid && <InputError errors={[fieldState.error]} />}
          </label>
        )}
      />
      <Controller
        control={control}
        name="tags"
        render={({ field, fieldState }) => (
          <div className="flex flex-col gap-1.5">
            <InputTitle
              count={{
                from: createWorkspaceBodyTagsMax - 1,
                max: createWorkspaceBodyTagsMax,
                value: field.value?.length ?? 0,
              }}
            >
              {m.common_tags()}
            </InputTitle>
            <TagSelect
              invalid={fieldState.invalid}
              kind="workspace"
              max={createWorkspaceBodyTagsMax}
              maxLength={createWorkspaceBodyTagsItemValueMax}
              onChange={field.onChange}
              value={field.value ?? []}
            />
            {fieldState.invalid && (
              <InputError errors={flattenTagErrors(fieldState.error)} />
            )}
          </div>
        )}
      />
      <FormAlert
        errorId={formError?.errorId}
        message={formError?.message ?? null}
      />
    </div>
  );
  const submitButton = (
    <Button
      disabled={
        (mode === 'edit' && !isDirty) || !isValid || uploading || isSubmitting
      }
      // The phone header holds it outside the form's DOM.
      form={formId}
      size="lg"
      type="submit"
      variant="accent"
    >
      {isSubmitting ? (
        <Spinner />
      ) : (
        {
          clone: m.action_clone(),
          create: m.action_create(),
          edit: m.action_save(),
        }[mode]
      )}
    </Button>
  );
  if (embedded) {
    return (
      <form
        className="workspace-form flex h-full flex-col gap-4"
        id={formId}
        onSubmit={submit}
      >
        {fields}
        {phone ? (
          <DialogHeaderAction>{submitButton}</DialogHeaderAction>
        ) : (
          <DialogFooter className="mt-auto">{submitButton}</DialogFooter>
        )}
      </form>
    );
  }
  return (
    <SimpleDialog
      action={submitButton}
      formClassName="workspace-form"
      formId={formId}
      // While pending the dialog stays, so a refusal still shows in its form.
      onClose={() => {
        if (!isSubmitting) setOpen(false);
      }}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        setFocus('name');
      }}
      onSubmit={submit}
      open={open}
      pending={isSubmitting}
      title={
        {
          clone: m.action_clone_workspace(),
          create: m.workspace_create_title(),
          edit: m.workspace_edit_title(),
        }[mode]
      }
    >
      {fields}
    </SimpleDialog>
  );
}
