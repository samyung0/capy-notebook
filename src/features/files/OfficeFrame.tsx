import { useLayoutEffect, useRef } from 'react';
import { adoptOfficeFrame } from './officeStartup';
import type { useOfficeRuntime } from './useOfficeRuntime';

type Runtime = Pick<
  ReturnType<typeof useOfficeRuntime>,
  'iframeRef' | 'iframeUrl' | 'iframeAllow' | 'iframeSandbox'
>;

/** Keep the browsing context alive when the real stage takes the early frame. */
export function OfficeFrame({
  fileId,
  runtime,
  title,
}: {
  fileId: string;
  runtime: Runtime;
  title: string;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const { iframeRef, iframeUrl, iframeAllow, iframeSandbox } = runtime;
  useLayoutEffect(() => {
    const host = slot.current;
    if (!host) return;
    let frame =
      host.querySelector('iframe') ?? adoptOfficeFrame(fileId, iframeUrl, host);
    if (!frame) {
      frame = document.createElement('iframe');
      frame.allow = iframeAllow;
      frame.setAttribute('sandbox', iframeSandbox);
      frame.src = iframeUrl;
      host.append(frame);
    }
    frame.title = title;
    frame.className = 'h-full w-full border-0';
    iframeRef.current = frame;
    return () => {
      iframeRef.current = null;
    };
  }, [fileId, iframeAllow, iframeRef, iframeSandbox, iframeUrl, title]);
  return <div className="contents" ref={slot} />;
}
