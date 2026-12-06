import {
  createContext,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Skeleton } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { useNearScreen } from '@/features/collaboration/useNearScreen';
import { onChildrenReady } from '@/features/notes/childrenReady';
import { useEditorScrollArea } from '@/features/notes/editorScrollArea';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { mediaWidth } from './document';
import { MediaFrame, MediaHoverToolbar } from './MediaFrame';
import { assetLink, heldAssetLink } from './resolvedAssetLinks';

// Loaded when used: the authenticated resolve (with the app's query client
// behind it) only where no AssetUrlContext answers, which is never on a shared
// page, and the full-screen preview on its first open.
const resolveEditorAsset = (assetId: string, signal?: AbortSignal) =>
  import('@/api/editorAssets').then((mod) =>
    mod.resolveEditorAsset(assetId, signal)
  );
const MediaPreview = lazy(() =>
  import('./MediaPreview').then((mod) => ({ default: mod.MediaPreview }))
);

/** Persisted media node shape for workspace-backed asset elements. */
export interface MediaAssetNode {
  assetId?: string;
  caption?: { text: string }[];
  name?: string;
  type: string;
  width?: string | number;
}

type AssetState =
  | { status: 'loading' }
  | {
      status: 'ready';
      url: string;
      name: string;
      contentType: string;
      materialId?: string;
    }
  | { status: 'error'; kind: 'missing' | 'failed' | 'removed' };

/** Overrides where an editor asset loads from: shared pages use the site
 * Worker's share route, and the quiz editor shows images picked but not yet
 * uploaded. Undefined falls back to the authenticated resolve endpoint. */
export const AssetUrlContext = createContext<
  ((assetId: string) => string | undefined) | null
>(null);

/** The images and audio the open material (a note, or an embedded quiz or
 * set) shows that no longer exist, its `removedAssetIds`: deleted by their
 * uploader, or with the uploader's account (M16). Each renders as removed
 * instead of loading. `recheck` refetches the list when a resolve fails, so
 * one deleted while the material is open shows as removed too. */
interface RemovedAssets {
  ids: ReadonlySet<string>;
  recheck?: () => void;
}

export const RemovedAssetsContext = createContext<RemovedAssets>({
  ids: new Set(),
});

/** The RemovedAssetsContext value for a query result; `refetch` rechecks
 * it, where fetching again is harmless (not a review session, which a new
 * fetch would replace). */
export function useRemovedAssets(
  removedAssetIds: readonly string[] | null | undefined,
  refetch?: (options: { cancelRefetch: boolean }) => unknown
): RemovedAssets {
  return useMemo(
    () => ({
      ids: new Set(removedAssetIds),
      // Several failed images in one material share one refetch.
      recheck: refetch && (() => void refetch({ cancelRefetch: false })),
    }),
    [removedAssetIds, refetch]
  );
}

const assetReady = (asset: Awaited<ReturnType<typeof assetLink>>) =>
  ({
    contentType: asset.contentType,
    materialId: asset.materialId,
    name: asset.name,
    status: 'ready',
    url: asset.url,
  }) as const;

/** The asset's link. `wanted` false holds the resolve back (a held link still
 * shows): a note mounts every block, so its images ask as they near the screen. */
export function useResolvedAsset(assetId: string | undefined, wanted = true) {
  const [state, setState] = useState<AssetState>(() => {
    const held = assetId && heldAssetLink(assetId);
    return held ? assetReady(held) : { status: 'loading' };
  });
  const [generation, setGeneration] = useState(0);
  const resolveUrl = useContext(AssetUrlContext);
  const override = assetId ? resolveUrl?.(assetId) : undefined;
  const { ids, recheck } = useContext(RemovedAssetsContext);
  const removed = !!assetId && ids.has(assetId);
  const onFailure = useEffectEvent(() => recheck?.());
  // The failure was asked for offline: once the connection is back, it is
  // asked again at once, its `online` event perhaps gone before the failure
  // landed.
  const failedOffline = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    if (override || removed) return;
    if (!assetId) {
      setState({ kind: 'missing', status: 'error' });
      return () => controller.abort();
    }
    const again = generation > 0;
    const held = again ? undefined : heldAssetLink(assetId);
    setState(held ? assetReady(held) : { status: 'loading' });
    if (!(held || wanted)) return;
    const askedOffline = !navigator.onLine;
    void assetLink(assetId, controller.signal, again)
      .then((asset) => setState(assetReady(asset)))
      .catch(() => {
        if (!controller.signal.aborted) {
          failedOffline.current = askedOffline;
          setState({
            kind: 'failed',
            status: 'error',
          });
          onFailure();
        }
      });
    return () => controller.abort();
  }, [assetId, generation, override, removed, wanted]);

  const reload = useCallback(() => setGeneration((value) => value + 1), []);
  // An image its link can't load asks once for another, then shows as failed, and
  // tries again when the connection comes back.
  const retried = useRef(false);
  const failed = state.status === 'error' && state.kind === 'failed';
  const onImageError = useCallback(() => {
    if (retried.current) {
      failedOffline.current = !navigator.onLine;
      setState({ kind: 'failed', status: 'error' });
      return;
    }
    retried.current = true;
    reload();
  }, [reload]);
  useEffect(() => {
    if (!failed) return;
    const again = () => {
      retried.current = false;
      reload();
    };
    // Failed offline and back already. One failed online waits for the
    // next `online`, never asked again in a loop.
    if (failedOffline.current && navigator.onLine) {
      again();
      return;
    }
    window.addEventListener('online', again);
    return () => window.removeEventListener('online', again);
  }, [failed, reload]);
  const known: AssetState | undefined = removed
    ? { kind: 'removed', status: 'error' }
    : override
      ? { contentType: '', name: '', status: 'ready', url: override }
      : undefined;
  return [known ?? state, reload, onImageError] as const;
}

/** An image or audio clip its uploader deleted (M16), in the look of an empty
 * media block. */
export function RemovedMedia({
  audio = false,
  className,
}: {
  audio?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex min-h-18 items-center gap-3 rounded-card border border-line border-dashed bg-surface-hover-bg px-4 py-3 text-fg-muted text-sm',
        className
      )}
      role="note"
    >
      <Icon className="size-5 shrink-0" name={audio ? 'fileAudio' : 'image'} />
      <p className="min-w-0">
        {audio ? m.media_audio_removed() : m.media_image_removed()}
      </p>
    </div>
  );
}

/** Signed when clicked, not when rendered: open the tab first so the
 * navigation stays inside the click's popup allowance. */
export function openEditorAsset(assetId: string) {
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  resolveEditorAsset(assetId).then(
    (resolved) => {
      if (tab) tab.location.href = resolved.url;
    },
    () => tab?.close()
  );
}

/** Presentational media renderer shared by the editable node component and the
 * static preview. Resolves the asset URL and renders by media type. Images and
 * audio get the hover `toolbar` and a `caption` slot, images also optional
 * resize handles.
 *
 * A node is a skeleton while its asset resolves (so a finished upload's
 * skeleton gives way to the image itself). In an editable note (`ownerId`) it
 * also waits as one until its asset is the note's own: another note's
 * (pasted) until the collaboration service repoints it to a copy, a trashed
 * one (undo, cut and paste) until the service restores it and says so
 * (childrenReady.ts). */
export function MediaAssetView({
  caption,
  element,
  onWidthChange,
  ownerId,
  toolbar,
}: {
  caption?: ReactNode;
  element: MediaAssetNode;
  onWidthChange?: (width: string) => void;
  ownerId?: string;
  toolbar?: ReactNode;
}) {
  // Resolved as it nears the screen, as embeds join their rooms; in a note,
  // as it nears the note's own scroll area.
  const box = useRef<HTMLElement>(null);
  const scrollArea = useEditorScrollArea();
  const { entered, near } = useNearScreen(box, { root: scrollArea });
  const [asset, reload, onImageError] = useResolvedAsset(
    element.assetId,
    near || entered > 0
  );
  const { assetId } = element;
  useEffect(() => {
    if (!(ownerId && assetId)) return;
    return onChildrenReady((ready) => {
      if (ready.assetIds.includes(assetId)) reload();
    });
  }, [assetId, ownerId, reload]);
  const waiting =
    !!ownerId &&
    ((asset.status === 'error' && asset.kind !== 'removed') ||
      (asset.status === 'ready' &&
        !!asset.materialId &&
        asset.materialId !== ownerId));
  // An SVG without width/height has no intrinsic width and collapses in a
  // fit-to-image frame, so it fills the block instead.
  const [fill, setFill] = useState(false);
  const [aspectRatio, setAspectRatio] = useState<number>();
  const [previewing, setPreviewing] = useState(false);
  // Mounted from the first open on, so closing still animates.
  const [previewed, setPreviewed] = useState(false);
  // A presigned URL is short-lived; seeking past the buffered range re-reads
  // it. Re-resolve once, then let a second failure surface. The audio mounts
  // again either way: a shared page's URL stays its share route, which
  // redirects to a fresh link.
  const [retried, setRetried] = useState(false);
  const onMediaError = () => {
    if (retried) return;
    setRetried(true);
    reload();
  };
  return (
    <figure className="group relative m-0" contentEditable={false} ref={box}>
      {(asset.status === 'loading' || waiting) && (
        <Skeleton className="h-24 w-full rounded-card" />
      )}
      {asset.status === 'error' && asset.kind === 'removed' && (
        <RemovedMedia audio={element.type === 'audio'} />
      )}
      {asset.status === 'error' && asset.kind !== 'removed' && !waiting && (
        <div className="rounded-card border border-solid-error/30 bg-tint-error px-3 py-4 text-sm text-solid-error">
          {asset.kind === 'missing'
            ? m.material_missing_asset()
            : m.material_asset_failed()}
        </div>
      )}
      {asset.status === 'ready' && !waiting && element.type === 'img' && (
        <MediaFrame
          aspectRatio={aspectRatio}
          fill={fill}
          onOpen={() => {
            setPreviewed(true);
            setPreviewing(true);
          }}
          onWidthChange={onWidthChange}
          toolbar={toolbar}
          width={mediaWidth(element.width)}
        >
          <img
            alt={element.name || asset.name}
            className={cn(
              'block h-auto rounded-card',
              mediaWidth(element.width) || fill ? 'w-full' : 'max-w-full'
            )}
            decoding="async"
            onError={onImageError}
            onLoad={(event) => {
              const image = event.currentTarget;
              if (!image.offsetWidth) setFill(true);
              if (image.naturalWidth && image.naturalHeight)
                setAspectRatio(image.naturalWidth / image.naturalHeight);
            }}
            src={asset.url}
          />
        </MediaFrame>
      )}
      {asset.status === 'ready' &&
        !waiting &&
        element.type === 'img' &&
        previewed && (
          <Suspense fallback={null}>
            <MediaPreview
              caption={element.caption?.map((node) => node.text).join('')}
              onOpenChange={setPreviewing}
              open={previewing}
              title={element.name || asset.name}
            >
              <img
                alt={element.name || asset.name}
                className={cn(
                  'max-h-full max-w-full rounded-card',
                  // No intrinsic size: take the height, width from the viewBox.
                  fill && 'h-full w-auto'
                )}
                src={asset.url}
              />
            </MediaPreview>
          </Suspense>
        )}
      {asset.status === 'ready' && !waiting && element.type === 'audio' && (
        // The toolbar sits beside the player: over it, it would hide the
        // player's own volume and menu buttons. On a phone it goes under the
        // player, which beside it would be too narrow for its timeline.
        <div className="group/media flex flex-col gap-2 sm:flex-row sm:items-center">
          <audio
            className="w-full min-w-0 sm:flex-1"
            controls
            key={`${asset.url} ${retried}`}
            onError={onMediaError}
            src={asset.url}
          />
          {toolbar && (
            <MediaHoverToolbar className="self-end sm:self-auto">
              {toolbar}
            </MediaHoverToolbar>
          )}
        </div>
      )}
      {caption}
    </figure>
  );
}
