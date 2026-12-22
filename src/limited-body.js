/** The bytes of a fetch answer. Rejects as soon as there are more than maxBytes, which also ends the download. */
export async function readLimitedBody(response, maxBytes) {
  const chunks = [];
  let sizeBytes = 0;
  for await (const chunk of response.body ?? []) {
    sizeBytes += chunk.byteLength;
    if (sizeBytes > maxBytes) throw new RangeError(`The answer is larger than ${maxBytes} bytes.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The text of a request to one of the hub's own servers. The rest of one that is too large is read and dropped. */
export async function readRequestBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(buf);
      }
    }
  } catch {
    return { error: true };
  }
  if (tooLarge) return { tooLarge: true };
  return { text: Buffer.concat(chunks).toString("utf8") };
}
