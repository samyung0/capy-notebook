import { useRouter } from '@tanstack/react-router';
import { Dialog as DialogPrimitive } from 'radix-ui';
import * as React from 'react';
import { createPortal } from 'react-dom';
import { Card } from '@/components/ui/Card';
import { useEditorHeld } from '@/features/collaboration/CollaborationHold';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { FrostedSurface } from '@/theme/theme';
import { Button, type ButtonVariantProps } from './Button';
import { Spinner } from './feedback';
import { IconButton } from './IconButton';
import { InDialog } from './OverDialog';

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      className={cn(
        'motion-fade fixed inset-0 isolate z-50 bg-black/10 supports-backdrop-filter:backdrop-blur-xs',
        className
      )}
      data-slot="dialog-overlay"
      {...props}
    />
  );
}

/** The phone header's action spot, so content rendered below the title (an
 * embedded form) can put its primary button there. */
const ActionSlotContext = React.createContext<{
  slot: HTMLElement | null;
  setSlot: (slot: HTMLElement | null) => void;
}>({ setSlot: () => {}, slot: null });

function DialogContent({
  className,
  children,
  showCloseButton = true,
  compact = false,
  cardClassName,
  cardScrollContainerClassName,
  onOpenAutoFocus,
  onPointerDownOutside,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean;
  /** A few rows to pick from: phones keep the centred card instead of a
   * full-screen page. */
  compact?: boolean;
  cardClassName?: string;
  cardScrollContainerClassName?: string;
}) {
  const held = useEditorHeld();
  const [slot, setSlot] = React.useState<HTMLElement | null>(null);
  const actionSlot = React.useMemo(() => ({ setSlot, slot }), [slot]);
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        // Round centering to pixels; keep the layer stable when motion ends.
        className={cn(
          'motion-modal motion-blur-in fixed top-[var(--dialog-center,50%)] left-[var(--dialog-center,50%)] z-50 grid max-h-[88dvh] w-full max-w-2xl translate-x-[var(--dialog-offset,-50%)] translate-y-[var(--dialog-offset,-50%)] px-4 outline-none will-change-transform',
          'supports-[top:round(50%,1px)]:[--dialog-center:round(50%,1px)] supports-[translate:round(-50%,1px)]:[--dialog-offset:round(-50%,1px)]',
          // Phones: a full-screen page the keyboard covers, so its header
          // never moves.
          !compact &&
            'max-sm:top-0 max-sm:left-0 max-sm:h-dvh max-sm:max-h-none max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:px-0',
          className
        )}
        data-slot="dialog-content"
        inert={held}
        onOpenAutoFocus={(event) => {
          onOpenAutoFocus?.(event);
          // Phones: the first tabbable is the header's close, whose focus ring
          // would show on every open; the page takes focus instead.
          if (event.defaultPrevented || !matchMedia(PHONE_QUERY).matches)
            return;
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
        onPointerDownOutside={(e) => {
          // A press on a toast (its action or close) is not a press outside.
          if (e.target instanceof Element && e.target.closest('[data-toast]')) {
            e.preventDefault();
          }
          onPointerDownOutside?.(e);
        }}
        {...props}
      >
        <Card
          className={cn(
            'relative w-full items-stretch gap-0 overflow-hidden p-0',
            !compact && 'max-sm:h-full max-sm:rounded-none max-sm:shadow-none',
            cardClassName
          )}
          radius="card-lg"
          raised
        >
          <div
            className={cn(
              // relative: the close button scrolls away with the content instead of covering it.
              'group/dialog relative flex h-full max-h-[88dvh] w-full flex-col items-stretch gap-0 overflow-auto px-4 py-5 sm:px-5.5 sm:py-6.5',
              // Phones: the header row carries the close button and sticks to
              // the top; a dialog without a title keeps the corner button.
              // Its scrollbar is hidden there, so one appearing when the keyboard
              // shortens the page never shifts the header's action.
              !compact &&
                'max-sm:max-h-none max-sm:pb-[calc(--spacing(16)+max(env(safe-area-inset-bottom),var(--keyboard-inset,0px)))] max-sm:[scrollbar-width:none] max-sm:[&::-webkit-scrollbar]:hidden',
              'max-sm:has-[>[data-slot=dialog-header],>form>[data-slot=dialog-header]]:pt-0 max-sm:has-[>[data-slot=dialog-header],>form>[data-slot=dialog-header]]:[&>[data-slot=dialog-close]]:hidden',
              cardScrollContainerClassName
            )}
          >
            <ActionSlotContext value={actionSlot}>
              <FrostedSurface value={false}>
                <InDialog value>{children}</InDialog>
              </FrostedSurface>
            </ActionSlotContext>
            {showCloseButton && (
              <DialogPrimitive.Close asChild data-slot="dialog-close">
                <IconButton
                  // Centred on the title's first line (the card's 26px top
                  // padding plus half the style's title line), so the title
                  // row and anything at its end share one centre line.
                  className="absolute top-4 right-4 sm:group-has-[[data-slot=dialog-title]]/dialog:top-[calc(26px+var(--large-card-title-font-size)*var(--large-card-title-line-height)/2-20px)]"
                  icon="x"
                  size="md"
                  variant="ghost-hover"
                >
                  <span className="sr-only">{m.action_close()}</span>
                </IconButton>
              </DialogPrimitive.Close>
            )}
          </div>
        </Card>
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

const PHONE_QUERY = '(max-width: 639.98px)';

/** Phones lay dialogs out as pages: the primary action moves to the header. */
function useIsPhone() {
  return useMediaQuery(PHONE_QUERY);
}

/**
 * The title, and on phones the dialog's header row: close on the left, the
 * primary `action` on the right, sticky above the scrolling content. Wider
 * screens see only the title (the wrapper is `display: contents`).
 */
function DialogTitle({
  action,
  status,
  closable = true,
  closeDisabled,
  onBack,
  onCloseClick,
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title> & {
  action?: React.ReactNode;
  /** Phones: a live dialog's save status, right after the title. */
  status?: React.ReactNode;
  closable?: boolean;
  closeDisabled?: boolean;
  /** A page inside the dialog: the header's button is an arrow going back. */
  onBack?: () => void;
  /** Replaces closing, for a dialog whose way out is an action (Skip). */
  onCloseClick?: () => void;
}) {
  const closeButton = (
    <IconButton
      className="shrink-0 -translate-y-px sm:hidden"
      disabled={closeDisabled}
      icon={onBack ? 'navigationBack' : 'x'}
      onClick={onBack ?? onCloseClick}
      size="sm"
      variant="ghost-hover"
    >
      <span className="sr-only">
        {onBack ? m.action_back() : m.action_close()}
      </span>
    </IconButton>
  );
  const { setSlot } = React.useContext(ActionSlotContext);
  return (
    <div
      className="max-sm:sticky max-sm:top-0 max-sm:z-20 max-sm:-mx-4 max-sm:mb-2 max-sm:flex max-sm:min-h-14 max-sm:shrink-0 max-sm:items-start max-sm:gap-1 max-sm:bg-overlay max-sm:pt-3 max-sm:pr-4 max-sm:pb-1 max-sm:pl-1.5 sm:contents"
      data-slot="dialog-header"
    >
      {onBack || onCloseClick
        ? closeButton
        : closable && (
            <DialogPrimitive.Close asChild>{closeButton}</DialogPrimitive.Close>
          )}
      <DialogPrimitive.Title
        className={cn(
          't-large-card-title flex items-center justify-between pt-0 pb-6',
          // Clear of the corner close: 16px in, 40px wide, then a 12px gap,
          // less the card's own 22px padding.
          'sm:group-has-[>[data-slot=dialog-close]]/dialog:pr-11.5',
          className,
          // At most two lines, so a long title never squeezes the action. Its
          // spacing is margin, never padding (a caller's pb-2 included): the
          // clamp clips at the padding box, so padding showed a third line.
          'max-sm:my-2 max-sm:line-clamp-2 max-sm:min-w-0 max-sm:flex-1 max-sm:py-0 max-sm:text-lg max-sm:leading-tight',
          status && 'max-sm:flex-initial'
        )}
        data-slot="dialog-title"
        {...props}
      />
      {status && (
        <div className="mr-auto flex h-[38.5px] shrink-0 items-center pl-1 sm:hidden">
          {status}
        </div>
      )}
      {/* A compact button: the header row is a toolbar, not a footer. */}
      <div
        className="ml-2 flex shrink-0 translate-y-0.5 items-center gap-2 empty:hidden sm:hidden [&>[data-slot=button]]:h-[calc(var(--control-h)-4px)] [&>[data-slot=button]]:min-w-0 [&>[data-slot=button]]:px-4"
        ref={setSlot}
      >
        {action}
      </div>
    </div>
  );
}

/** Puts a primary button in the phone header from below the title, e.g. an
 * embedded form's submit (give it `form=` since it leaves the form's DOM). */
function DialogHeaderAction({ children }: { children: React.ReactNode }) {
  const { slot } = React.useContext(ActionSlotContext);
  return slot && createPortal(children, slot);
}

/** Cancel in a footer; phones drop it, since closing the dialog cancels. */
function DialogCancel({
  disabled,
  label,
  size = 'lg',
}: {
  disabled?: boolean;
  label?: string;
  size?: ButtonVariantProps['size'];
}) {
  return (
    <DialogPrimitive.Close asChild>
      <Button
        className="max-sm:hidden"
        disabled={disabled}
        size={size}
        type="button"
        variant="ghost-hover"
      >
        {label ?? m.action_cancel()}
      </Button>
    </DialogPrimitive.Close>
  );
}

/**
 * Cancel and the primary inside a body's own DialogFooter; phones move the
 * primary to the header (give a submit button `form=`).
 */
function DialogPrimary({
  children,
  pending,
  cancelSize,
}: {
  children: React.ReactNode;
  pending?: boolean;
  /** Cancel's size, matching a primary smaller than lg. */
  cancelSize?: ButtonVariantProps['size'];
}) {
  return useIsPhone() ? (
    <DialogHeaderAction>{children}</DialogHeaderAction>
  ) : (
    <>
      <DialogCancel disabled={pending} size={cancelSize} />
      {children}
    </>
  );
}

function DialogFooter({
  className,
  children,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        // empty: a phone footer whose primary went to the header.
        '-mx-4 -mb-3 flex flex-row justify-end gap-2 px-4 pt-5.5 pb-3 empty:hidden',
        // Phones: what is left after the header took the primary action sits
        // at the content's start and scrolls with it, close below the content;
        // a borderless first button sheds its padding so its label lines up
        // with the content's edge.
        'max-sm:flex-wrap max-sm:justify-start max-sm:pt-2',
        // A destructive primary stays out of the header, at the content's end.
        'max-sm:has-[>[data-variant=danger]]:justify-end',
        'max-sm:[&>[data-size=lg]:is([data-variant^=ghost],[data-variant=danger-light]):first-child]:-ml-6.5',
        'max-sm:[&>[data-size=md]:is([data-variant^=ghost],[data-variant=danger-light]):first-child]:-ml-5',
        'max-sm:[&>[data-size=sm]:is([data-variant^=ghost],[data-variant=danger-light]):first-child]:-ml-4',
        className
      )}
      data-slot="dialog-footer"
      {...props}
    >
      {children}
    </div>
  );
}

/**
 * Convenience wrapper for the common "title + body + footer" dialog. Built on
 * the Radix primitives above so every modal in the app shares the same
 * open/close animation. Mirrors the old `Modal` API for a drop-in swap.
 */
function SimpleDialog({
  open,
  closeOnNavigate = true,
  onClose,
  title,
  children,
  action,
  status,
  footer,
  width,
  className,
  showCloseButton = true,
  pending,
  onBack,
  onCloseClick,
  onCloseAutoFocus,
  onOpenAutoFocus,
  onPointerDownOutside,
  onInteractOutside,
  onEscapeKeyDown,
  onSubmit,
  formClassName,
  formId,
  cardClassName,
  cardScrollContainerClassName,
  compactFooter,
}: {
  open: boolean;
  /** Disable when the URL owns this dialog and onClose itself navigates. */
  closeOnNavigate?: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  children?: React.ReactNode;
  /** The primary action: the header's right on phones, the footer's end
   * after Cancel elsewhere. */
  action?: React.ReactNode;
  /** Phones: a live dialog's save status, right after the title (wider
   * screens keep it in the footer). */
  status?: React.ReactNode;
  /** Other actions; phones show them after the content, wider screens
   * before Cancel. */
  footer?: React.ReactNode;
  width?: number;
  className?: string;
  formClassName?: string;
  formId?: string;
  showCloseButton?: boolean;
  /** While the action runs: closing is disabled (the corner close hides). */
  pending?: boolean;
  /** Phones: a page inside the dialog; the header shows an arrow running this
   * instead of the close. */
  onBack?: () => void;
  /** Phones: the header close runs this instead of closing (Onboarding's
   * Skip), shown even without `showCloseButton`. */
  onCloseClick?: () => void;
  onCloseAutoFocus?: React.ComponentProps<
    typeof DialogPrimitive.Content
  >['onCloseAutoFocus'];
  onOpenAutoFocus?: React.ComponentProps<
    typeof DialogPrimitive.Content
  >['onOpenAutoFocus'];
  onPointerDownOutside?: React.ComponentProps<
    typeof DialogPrimitive.Content
  >['onPointerDownOutside'];
  onInteractOutside?: React.ComponentProps<
    typeof DialogPrimitive.Content
  >['onInteractOutside'];
  onEscapeKeyDown?: React.ComponentProps<
    typeof DialogPrimitive.Content
  >['onEscapeKeyDown'];
  onSubmit?: React.FormEventHandler<HTMLFormElement>;
  cardClassName?: string;
  cardScrollContainerClassName?: string;
  /** A tall dialog's footer: less room above it, and Cancel at the primary's
   * height (Epo 2026-11-20, New quiz). */
  compactFooter?: boolean;
}) {
  // Close when the app navigates to another path while open. The /share/*
  // entry has no router, so the context is empty there and the dialog only
  // closes itself.
  const router = useRouter({ warn: false }) as ReturnType<
    typeof useRouter
  > | null;
  React.useEffect(() => {
    if (!open || !closeOnNavigate) return;
    // Before the first load resolves there is no path to have left, though the
    // router reports one: a page labelling its URL then stays open.
    return router?.subscribe(
      'onBeforeNavigate',
      ({ fromLocation, pathChanged }) => {
        if (fromLocation && pathChanged) onClose();
      }
    );
  }, [router, onClose, open, closeOnNavigate]);

  const phone = useIsPhone();
  const footerRow =
    action && !phone ? (
      <>
        {footer}
        {showCloseButton && (
          <DialogCancel disabled={pending} size={compactFooter ? 'md' : 'lg'} />
        )}
        {action}
      </>
    ) : (
      footer
    );
  const body = (
    <>
      {title != null && (
        <DialogTitle
          action={phone && action}
          className="pb-2"
          closable={showCloseButton}
          closeDisabled={pending}
          onBack={onBack}
          onCloseClick={onCloseClick}
          status={phone && status}
        >
          {title}
        </DialogTitle>
      )}
      {children}
      {footerRow && (
        <DialogFooter className={compactFooter ? 'sm:pt-3' : 'mt-3'}>
          {footerRow}
        </DialogFooter>
      )}
    </>
  );

  return (
    <Dialog onOpenChange={(o) => !o && onClose()} open={open}>
      <DialogContent
        cardClassName={cardClassName}
        cardScrollContainerClassName={cardScrollContainerClassName}
        className={className}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={onEscapeKeyDown}
        onInteractOutside={onInteractOutside}
        onOpenAutoFocus={onOpenAutoFocus}
        onPointerDownOutside={onPointerDownOutside}
        showCloseButton={showCloseButton && !pending}
        // Phones open full screen: a width would pin the page to the left.
        style={width && !phone ? { maxWidth: width } : undefined}
      >
        {onSubmit ? (
          <form
            // min-h-full and shrink-0, not h-full: a form taller than the
            // dialog grows and scrolls with the card's bottom padding below its
            // footer, instead of overflowing past it.
            className={cn(
              'flex min-h-full w-full shrink-0 flex-col items-stretch gap-4',
              formClassName
            )}
            id={formId}
            onSubmit={onSubmit}
          >
            {body}
          </form>
        ) : (
          body
        )}
      </DialogContent>
    </Dialog>
  );
}

interface ConfirmDialogProps {
  body?: string;
  children?: React.ReactNode;
  closeOnConfirm?: boolean;
  /** Keeps the button below the content on phones, where the header would cut
   * the title for a long label. A destructive one always is. */
  confirmBelow?: boolean;
  confirmLabel?: string;
  danger?: boolean;
  disabled?: boolean;
  isSubmitting?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  open: boolean;
  title: string;
}

function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  body,
  children,
  confirmLabel,
  isSubmitting,
  disabled,
  closeOnConfirm = true,
  danger = true,
  confirmBelow = danger,
}: ConfirmDialogProps) {
  const confirm = (
    <Button
      className={cn(confirmBelow && 'max-sm:ml-auto')}
      disabled={disabled || isSubmitting}
      onClick={() => {
        onConfirm();
        if (closeOnConfirm) onClose();
      }}
      size="lg"
      type="button"
      variant={danger ? 'danger' : 'accent'}
    >
      {!isSubmitting && <span>{confirmLabel ?? m.action_confirm()}</span>}
      {isSubmitting && (
        <span>
          <Spinner />
        </span>
      )}
    </Button>
  );
  return (
    <SimpleDialog
      action={!confirmBelow && confirm}
      footer={
        confirmBelow && (
          <>
            <DialogCancel disabled={isSubmitting} />
            {confirm}
          </>
        )
      }
      onClose={onClose}
      open={open}
      pending={isSubmitting}
      title={title}
    >
      {/* t-body is slightly too small to draw user's attention */}
      {body && <p className="text-[0.9375rem] sm:text-base">{body}</p>}
      {children}
    </SimpleDialog>
  );
}

export {
  ConfirmDialog,
  type ConfirmDialogProps,
  Dialog,
  DialogCancel,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeaderAction,
  DialogOverlay,
  DialogPortal,
  DialogPrimary,
  DialogTitle,
  DialogTrigger,
  SimpleDialog,
  useIsPhone,
};
