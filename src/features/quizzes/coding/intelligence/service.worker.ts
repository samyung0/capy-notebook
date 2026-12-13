import { analyze, type Query } from './service';

let latestSource: string;
self.onmessage = async ({ data }: MessageEvent<Query>) => {
  const { id, language, source } = data;
  latestSource = source;
  try {
    const service =
      language === 'javascript'
        ? await import('./javascript')
        : await import('./python');
    if ('ready' in service) await service.ready;
    // A cold start can span several edits.
    if (latestSource === source)
      self.postMessage({ id, ...analyze(data, service.check) });
    else self.postMessage({ id });
  } catch {
    self.postMessage({ failed: true, id });
  }
};
