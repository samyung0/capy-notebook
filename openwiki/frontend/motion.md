# Frontend motion

`src/styles/tokens/motion.css` contains the transitions.dev scale under
`--motion-*`. Tailwind's default transition and easing variables stay unchanged.
Choose tokens by purpose: popup/modal open 250ms and close 150ms; drawers open
400ms and close 350ms; copy swaps 150ms; icon swaps 250ms. Drawer dismissal still
multiplies its duration by swipe strength, and direct swipes use zero duration.

The CSS recipes share timing while keeping component semantics separate:

- Popover contains arbitrary controls; Select chooses a value; DropdownMenu
  contains commands, checkboxes and submenus. `Menu` is the data-driven action
  list over DropdownMenu. Plate toolbar
  command lists, including paragraph styles, use `ToolbarPopoverContent` and `ToolbarPopoverRow`, with ordinary
  button keyboard behavior and preserved editor/command focus on close. PDF Draw
  and Shape also use Popover; these converted toolbar triggers have no chevron.
  Shared command-menu content becomes inert during its retained exit, including
  submenus, so keyboard activation cannot execute a closing item again.
  Dropdown triggers retain their button semantics and press animation inside a
  stationary MenuAnchor. A shared Radix scope connects that anchor to dropdown
  content, including trigger-width matching; submenu triggers retain their own anchors.
  On close, Radix returns focus to the trigger. After pointer dismissal,
  `pressFeedback.ts` marks the refocused dropdown or select trigger with
  `data-pointer-return` to hide its residual ring until blur or a key press.
  Keyboard dismissal keeps the ring. Custom close focus handlers take precedence.
  Shared PopoverTrigger owns a stationary PopoverAnchor wrapper, including for
  Workspaces Filter. Triggerless editor popovers keep
  their explicit anchors. The motion browser suite samples Filter positioning through
  repeated opening animations at desktop and mobile widths.
- Popovers, dropdowns and dropdown submenus share `motion-anchored-popup`: fade,
  97% entry scale, 2px entry blur and a directional 16px entry slide; exit fades
  and shrinks to 99%. Dialogs also get a short 2px entrance blur. Tooltips stay
  crisp. A drawer's content fades in with opacity only as its panel slides
  (`motion-panel-reveal`), with no blur: a blur transition cannot run on the
  compositor, so every frame of the slide waited on the main thread, and a
  Xiaomi 13T dropped about a quarter of them (2026-12-04). Side drawers do not
  transition height either; one began mid-slide when the drawer measured
  itself. Bottom drawers keep it for nested stacks.
- Shared `DialogContent` uses `will-change: transform` while mounted to keep
  its rendering layer stable at animation completion. Without it, Chromium can
  paint body controls 1px higher on the final frame while the title stays fixed,
  despite unchanged layout positions. Center offsets and translations round to
  CSS pixels so settled text avoids fractional translation. Feature queries enable
  rounded centering variables only when supported; otherwise the offsets stay at
  50% and translations at -50%. Scale, blur and timing remain unchanged.
  Share dialog member content follows the dialog's mount lifetime, so closing
  does not remove the member section before the exit animation finishes.
- `PopupMotion` keeps custom popup content mounted through its CSS exit, freezes
  the last open position/content, and makes it inert immediately.
  The exit animation retains its final transparent frame until React removes the
  node, preventing a full-opacity flash after the animation finishes. Positioning
  belongs to the outer node; animation belongs to the inner node. Changes to
  query results, selection, copy or stream state do not remount the animation.
  AI and command-palette inputs focus on open, since retained nodes do not
  rerun mount-only autofocus.
  Slate owns mention/slash node removal, so committing these inline inputs
  removes their popup immediately rather than delaying the editor command.
- `ContentSwap` keys only on meaningful copy or icon changes, keeps outgoing
  copy inaccessible, and overlaps both copies in a grid during the swap.
  Notification read state changes title color without replaying the message.
  New notification IDs arriving while the popup is open reveal once; opening
  existing messages, pagination and ordinary refetches do not stagger the list.
- `useLoadingReveal` runs once after an initial skeleton resolves and applies
  blur/opacity only to visible rows/cards, never the full scroll container.

The `html` and `body` elements clip horizontal overflow so portalled tooltips
following offscreen toolbar buttons cannot create a page scrollbar. Explicit
scroll containers inside the page retain horizontal scrolling; tooltip lifetime
and vertical page scrolling stay unchanged.

Shared `PopoverContent` supplies `border border-line bg-surface shadow-pop`.
Editor and PDF popovers inherit these styles. Filter and notification popovers
keep their inner Card styling with `border-0 bg-transparent shadow-none!` on the
outer content; tag autocomplete keeps its `shadow-lg!` override, explicit because tailwind-merge does not classify the custom shadow-pop token. The floating Add
menu uses DropdownMenu with its separate morph styling.

The workspace tag picker uses the shared Popover anchored to its input container.
Focus stays in the combobox input while its listbox handles pointer selection;
Radix owns positioning, outside dismissal and exit lifetime. Inside a dialog, the tag list portals into the dialog content so its scroll lock permits wheel and touch scrolling. The Files panel floating Add menu remains a modal DropdownMenu, consuming outside clicks without opening underlying files.

The workspace creation form stays mounted to preserve dismissal motion. It resets
on a closed-to-open transition, independently of autofocus; failed submissions
keep their current input.

Accordions use `motion-accordion` and `motion-accordion-chevron`, on the question
bank's tree (`QuestionBank`) and New assignment's Advanced (`Accordion`, also the Grading tab's members): the
panel stays mounted and `inert` while closed, its grid row grows from `0fr` to `1fr`
over `--motion-duration-fast` with `--motion-ease-smooth-out`, its one child clips,
fades and unblurs, and the chevron turns on the same timing. Padding goes inside that
child, since padding can't collapse. Under reduced motion the global transition rule
leaves the fade alone, so the height and chevron jump.

Touch presses: Chrome on Android sets `:active` only as the finger lifts, in
the frame the action then holds, so on a phone a quick tap showed no press at
all (the menu button and New workspace in no frame, 2026-12-04).
`pressFeedback.ts` marks the control under a touch or pen `data-pressing` as it
lands and removes the mark as it lifts or a scroll takes the touch
(`pointercancel`). Every control on `BASE_BUTTON_STYLE` carries the `press`
utility: a tint of its own colour at Material 3's 10% pressed layer (22% on
solid fills, `--press-tint`, as 10% of their light text barely shows) and the
0.96 shrink, both on at once and gone over `--motion-duration-micro` with
`--motion-ease-out`. Nav rows tint without the shrink. A mouse keeps
`:active` (`pointer-fine:`). MUI and Material Web wait 80 and 150 ms before
showing a touch press, so a scroll that starts on a button does not flash it;
this shows it from the first frame instead, and a scroll's start clears it.
Picked from mock option C (Epo 2026-12-04), retuned to release on lift.

The phone nav drawer (`MobileNavDrawer`) is built once the page is idle and
kept mounted while closed, so a tap only opens it: built at the tap it held
that frame for 90–140 ms on the same phone (median 102 ms, 87 ms prebuilt),
and the first open after a load lost its slide. Nothing in it may animate
for as long as it is open: the voice card's turning ring (a conic gradient
rotating under a CSS mask) re-composited every frame and the slide missed 7–12
of its frames, 2–5 without it, by Chrome's surface's present times in
SurfaceFlinger (the card is hidden for now, Epo 2026-12-04).

Reduced motion disables keyframes globally. Custom exits use the actual browser
animation lifetime and remove immediately when no animation runs. Reopening
cancels pending removal. Foreground filters settle back to `none`.

Input, Textarea and TagSelect shake their bordered control once when invalid,
using the reference error shake's 280ms timing and 6px/4px travel. Remaining
invalid does not replay the shake; becoming valid resets it. Border widths stay
constant. InputError fades in for 280ms without moving and remains visible until
validation clears it, with no timer or delayed removal. Reduced motion disables
both animations. Repeated submission of an unchanged invalid field does not
restart the shake.

Toasts fade in and out with `motion-fade` (250ms in, 150ms out) and never
grow or slide. The next toast waits for the shown one's fade-out to finish,
read from its browser animations, so with reduced motion it swaps at once.
Toast copy updates use the same compact swap as other changing text.

Browser checks: `pnpm run e2e:msw:editor --workers=1 ui-motion.spec.ts`.

Manual dialog rendering check: at 10% animation speed in Chromium DevTools,
compare the final moving frame with the settled frame for the icon picker,
workspace edit/create and task edit dialogs. Body controls should stay in place.
Compare page screenshots; Playwright locator screenshots wait for stability and
can miss the final-frame jump.

Signup code sends disable resend immediately. Success shows “Code sent” for
1.5 seconds, then a 60-second wall-clock countdown. `ContentSwap`'s `text-state`
variant exits upward with 2px blur before entering from 4px below, 150ms per phase.
Failed sends remain retryable. Countdown digits update without replaying the swap.
Workspace statistics use `NumberPopIn`: 8px travel, 2px blur, 500ms bounce easing
and 70ms digit stagger. Reduced motion renders both transitions without animation.
