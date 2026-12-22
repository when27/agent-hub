// Puts text from elsewhere (a diff, another agent's answer, another program's chat) under headings it cannot fake.
import { randomBytes } from "node:crypto";

/** `parts` are [heading, text] pairs. Every heading carries a mark that is new each time, so no text can contain it. */
export function markedSections(parts) {
  const mark = randomBytes(8).toString("hex");
  const heading = (name) => `--- [agent-hub ${mark}] ${name} ---`;
  return [...parts.map(([name, text]) => `${heading(name)}\n${text}`), heading("end")].join("\n\n");
}
