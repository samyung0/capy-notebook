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
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { useNearScreen } from '@/features/collaboration/useNearScreen';
import { onChildrenReady } from '@/features/notes/childrenReady';
import { useEditorScrollArea } from '@/features/notes/editorScrollArea';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { assetModel, bankModel, modelAsset } from '@/lib/modelPicture';
import {
  assetUrl,
  holdAsset,
  type LoadedAsset,
  loadAsset,
  peekAsset,
} from './assetLoader';
import { mediaWidth } from './document';
import { AudioFrame, MediaFrame } from './MediaFrame';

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

type Loaded =
  | { status: 'loading' }
  | { asset: LoadedAsset; status: 'ready' }
  | { kind: 'missing' | 'failed'; status: 'error' };

/** The asset to show (assetLoader.ts): checked first unless confirmed in the
 * last 5 minutes, and kept in the 5-minute recheck while shown. `wanted` false
 * holds the load back (one confirmed lately still shows): a note mounts every
 * block, so its images ask as they near the screen. */
export function useResolvedAsset(assetId: string | undefined, wanted = true) {
  const [loaded, setLoaded] = useState<Loaded>(() => {
    const held = assetId && peekAsset(assetId);
    return held ? { asset: held, status: 'ready' } : { status: 'loading' };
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
    if (override || removed) return;
    if (!assetId) {
      setLoaded({ kind: 'missing', status: 'error' });
      return;
    }
    const again = generation > 0;
    const held = again ? undefined : peekAsset(assetId);
    setLoaded(held ? { asset: held, status: 'ready' } : { status: 'loading' });
    if (held || !wanted) return;
    let live = true;
    const askedOffline = !navigator.onLine;
    loadAsset(assetId, { fresh: again }).then(
      (asset) => {
        if (live) setLoaded({ asset, status: 'ready' });
      },
      () => {
        if (!live) return;
        failedOffline.current = askedOffline;
        setLoaded({ kind: 'failed', status: 'error' });
        onFailure();
      }
    );
    return () => {
      live = false;
    };
  }, [assetId, generation, override, removed, wanted]);

  // Shown: checked again every 5 minutes, and taken away if found gone.
  const shown = loaded.status === 'ready' ? loaded.asset : undefined;
  useEffect(() => {
    if (!(assetId && shown) || override || removed) return;
    return holdAsset(assetId, shown.blob, () => {
      setLoaded({ kind: 'failed', status: 'error' });
      onFailure();
    });
  }, [assetId, shown, override, removed]);
  const state: AssetState = shown
    ? {
        contentType: shown.contentType,
        materialId: shown.materialId,
        name: shown.name,
        status: 'ready',
        url: shown.link ?? assetUrl(assetId ?? '', shown.blob),
      }
    : (loaded as AssetState);

  const reload = useCallback(() => setGeneration((value) => value + 1), []);
  // An image whose file can't show is loaded once more, fresh, then shows as
  // failed, and tries again when the connection comes back.
  const retried = useRef(false);
  const failed = state.status === 'error' && state.kind === 'failed';
  const onImageError = useCallback(() => {
    if (retried.current) {
      failedOffline.current = !navigator.onLine;
      setLoaded({ kind: 'failed', status: 'error' });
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
  shield = false,
  toolbar,
}: {
  caption?: ReactNode;
  element: MediaAssetNode;
  onWidthChange?: (width: string) => void;
  ownerId?: string;
  /** An audio clip's player takes its first tap on a touch screen to show the
   * toolbar (`AudioFrame`). */
  shield?: boolean;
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
  const measureImage = useCallback((image: HTMLImageElement | null) => {
    if (!image?.naturalWidth || !image.naturalHeight) return;
    if (!image.offsetWidth) setFill(true);
    setAspectRatio(image.naturalWidth / image.naturalHeight);
  }, []);
  // A shared page can finish loading its picture before hydration attaches
  // onLoad. Check again on entering view without laying out offscreen images.
  useEffect(() => {
    if (near && element.type === 'img')
      measureImage(box.current?.querySelector('img') ?? null);
  }, [near, element.type, measureImage]);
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
  const modelButton =
    asset.status === 'ready' &&
    !waiting &&
    element.type === 'img' &&
    modelAsset(assetId) ? (
      <OpenModelButton
        assetId={assetId}
        beforeOpen={() => setPreviewing(false)}
        still={asset.url}
      />
    ) : null;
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
            onLoad={(event) => measureImage(event.currentTarget)}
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
              action={modelButton}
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
        <AudioFrame shield={shield} toolbar={toolbar}>
          <audio
            className="w-full"
            controls
            key={`${asset.url} ${retried}`}
            onError={onMediaError}
            src={asset.url}
          />
        </AudioFrame>
      )}
      {modelButton}
      {caption}
    </figure>
  );
}

export function OpenModelButton({
  assetId,
  still,
  beforeOpen,
  compact,
}: {
  assetId?: string;
  still?: string;
  beforeOpen?: () => void;
  compact?: boolean;
}) {
  const shared = useContext(AssetUrlContext);
  if (!still) return null;
  const load = assetId
    ? modelAsset(assetId)
      ? assetModel(assetId, shared?.(assetId))
      : undefined
    : bankModel(still);
  if (!load) return null;
  return (
    <Button
      className={cn(
        'flex max-w-full print:hidden',
        compact ? 'mx-auto mb-2 shrink-0' : 'mx-auto mt-2 w-48'
      )}
      iconLeft="view3d"
      onClick={async (e) => {
        e.stopPropagation();
        beforeOpen?.();
        const { openModel } = await import('@/features/chemistry/panel');
        await openModel(load, still);
      }}
      size={compact ? 'sm' : undefined}
      type="button"
      variant="outline"
    >
      {m.chem_view()}
    </Button>
  );
}
