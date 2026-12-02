import {
  type APIRequestContext,
  type APIResponse,
  expect,
  type Page,
  type Response,
} from '@playwright/test';

export function waitForApi(
  page: Page,
  match: (url: string, method: string) => boolean
): Promise<Response> {
  return page.waitForResponse((res) => {
    const url = res.url();
    return match(url, res.request().method());
  });
}

export function apiEndsWith(suffix: string, method = 'GET') {
  return (url: string, m: string) => {
    if (m !== method) return false;
    try {
      const pathname = new URL(url).pathname;
      return pathname === suffix || pathname.endsWith(suffix);
    } catch {
      return url.includes(suffix);
    }
  };
}

/** Uploads a source through the API as the browser does (Epo 2026-12-02):
 * a create for its metadata answers a presigned PUT, the bytes go to that
 * link with the headers it names, and a complete opens the file. Returns the
 * complete's answer, or the create's when it refused. The link is the local
 * gateway's served store, or the bucket on UAT, so it needs no session. */
export async function uploadSourceFile(
  api: APIRequestContext,
  workspaceId: string,
  metadata: { contentType: string; name: string } & Record<string, unknown>,
  bytes: Buffer
): Promise<APIResponse> {
  const path = `/api/workspaces/${workspaceId}/sources/uploads`;
  const created = await api.post(path, { data: metadata });
  if (created.status() !== 201) return created;
  const start = (await created.json()) as {
    headers?: Record<string, string>;
    uploadId: string;
    url?: string;
  };
  // Not the request context, whose session headers must not reach a bucket.
  // An empty file has no link: the create wrote its object.
  if (start.url) {
    const put = await fetch(new URL(start.url, new URL(created.url()).origin), {
      body: new Uint8Array(bytes),
      headers: start.headers,
      method: 'PUT',
    });
    expect(put.status, await put.text()).toBe(200);
  }
  return api.post(`${path}/${encodeURIComponent(start.uploadId)}/complete`);
}
