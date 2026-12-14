import { analyze, type Query } from './service';

async function analyzer(language: Query['language']) {
  if (language === 'python') {
    const service = await import('./python');
    await service.ready;
    return service.check;
  }
  const service = await import('./javascript');
  return service.check.bind(null, language);
}

let latestSource: string;
self.onmessage = async ({ data }: MessageEvent<Query>) => {
  const { id, language, source } = data;
  latestSource = source;
  try {
    const check = await analyzer(language);
    // A cold start can span several edits.
    if (latestSource === source)
      self.postMessage({ id, ...analyze(data, check) });
    else self.postMessage({ id });
  } catch {
    self.postMessage({ failed: true, id });
  }
};
