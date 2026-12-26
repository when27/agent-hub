// Text from UTF-16 bytes without a byte order mark.

/**
 * Little-endian, which Windows uses. Half a character at the end is left out: Node.js 24.18 damages its own memory when
 * `toString("utf16le")` gets more than 512 bytes, an odd number of them, at an odd address. Files can be made to do that.
 */
export function utf16leText(bytes) {
  return bytes.toString("utf16le", 0, bytes.length - (bytes.length % 2));
}

export function utf16beText(bytes) {
  return Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2))).swap16().toString("utf16le");
}
