import { analyze, type Query } from './service';

async function analyzer({ language, program }: Query) {
  if (language === 'python') {
    const service = await import('./python');
    await service.ready;
    return service.check;
  }
  const service = await import('./javascript');
  return service.check.bind(null, language, program === true);
}

let latestSource: string;
self.onmessage = async ({ data }: MessageEvent<Query>) => {
  const { id, source } = data;
  latestSource = source;
  try {
    const check = await analyzer(data);
    // A cold start can span several edits.
    if (latestSource === source)
      self.postMessage({ id, ...analyze(data, check) });
    else self.postMessage({ id });
  } catch {
    self.postMessage({ failed: true, id });
  }
};
