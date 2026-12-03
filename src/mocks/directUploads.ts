import { HttpResponse, http } from 'msw';

/** Mock direct uploads (Epo 2026-12-02): a create answers a PUT link to the
 * mock bucket, which keeps the bytes until the upload's complete takes them. */
const open = new Map<string, { bytes?: Blob; metadata: unknown }>();

/** Opens an upload of `metadata`, answering the create's presigned PUT; an
 * empty file's has none, as its object is written with the create. */
export function openMockUpload(metadata: {
  contentType: string;
  sizeBytes: number;
}) {
  const uploadId = `up_mock_${crypto.randomUUID()}`;
  if (metadata.sizeBytes === 0) {
    open.set(uploadId, { bytes: new Blob([]), metadata });
    return HttpResponse.json({ uploadId }, { status: 201 });
  }
  const { contentType } = metadata;
  open.set(uploadId, { metadata });
  return HttpResponse.json(
    {
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      headers: { 'Content-Type': contentType },
      method: 'PUT',
      uploadId,
      url: `/mock-bucket/${uploadId}`,
    },
    { status: 201 }
  );
}

/** A complete's upload: its metadata and the bytes its PUT sent, or the
 * refusal of one whose bytes never landed. */
export function takeMockUpload<T>(
  uploadId: string
): { bytes: Blob; metadata: T } | Response {
  const upload = open.get(uploadId);
  if (!upload) return new HttpResponse(null, { status: 404 });
  if (!upload.bytes)
    return HttpResponse.json(
      { errors: [{ message: 'upload_incomplete' }] },
      { status: 409 }
    );
  open.delete(uploadId);
  return { bytes: upload.bytes, metadata: upload.metadata as T };
}

export function cancelMockUpload(uploadId: string) {
  open.delete(uploadId);
  return new HttpResponse(null, { status: 204 });
}

export const mockBucketHandlers = [
  http.put('/mock-bucket/:uploadId', async ({ params, request }) => {
    const upload = open.get(String(params.uploadId));
    if (!upload) return new HttpResponse(null, { status: 403 });
    upload.bytes = await request.blob();
    return new HttpResponse(null, { status: 200 });
  }),
];
