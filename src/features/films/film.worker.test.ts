import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { FilmReply, FilmRequest } from './film.worker';

/* A downloaded film is handed back whole once read, for the page to keep
   (sourceCache.ts), and one read from this device's copy is not
   (todo-asset-loader.md). */

const bytes = readFileSync('server/internal/cmvfile/testdata/video.cmv');
const replies: FilmReply[] = [];
let handle: (event: { data: FilmRequest }) => Promise<void> = async () =>
  undefined;
vi.stubGlobal('self', {
  addEventListener: (_type: string, listener: typeof handle) => {
    handle = listener;
  },
  postMessage: (reply: FilmReply) => replies.push(reply),
});
vi.stubGlobal(
  'fetch',
  vi.fn(async () => new Response(new Uint8Array(bytes)))
);
await import('./film.worker');

it('hands a downloaded film back whole after its video', async () => {
  replies.length = 0;
  await handle({ data: { keep: true, url: 'https://bucket/film.cmv' } });
  expect(replies.map((reply) => reply.type)).toEqual(['meta', 'video', 'file']);
  const file = replies.at(-1) as Extract<FilmReply, { type: 'file' }>;
  expect(new Uint8Array(file.bytes)).toEqual(new Uint8Array(bytes));
});

it('reads a device copy and hands nothing back', async () => {
  replies.length = 0;
  await handle({ data: { bytes: new Uint8Array(bytes).buffer } });
  expect(replies.map((reply) => reply.type)).toEqual(['meta', 'video']);
});
