/**
 * @fileoverview Limit the decoded bytes retained from a publisher response.
 * @module services/read-bounded-response
 */

/** Cancel oversized bodies and return undefined. Empty bodies yield an empty buffer. */
export async function readBoundedResponse(
  response: Response,
  maxBytes: number,
): Promise<Buffer | undefined> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks, size);
}
