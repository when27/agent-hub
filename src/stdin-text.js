/** Text piped into a command, or a string that stands for it. Throws an Error with the text `tooLarge` over `maxBytes`. */
export async function readStdinText(stdin, { maxBytes = 4 * 1024 * 1024, tooLarge = "Standard input is too large." } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of typeof stdin === "string" ? [stdin] : stdin ?? []) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error(tooLarge);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
