import fs from "node:fs";
import { join } from "node:path";
import { checkPath } from "../../transaction.js";

export function plan(ctx) {
  const file = join(ctx.root, "local", ".env");
  if (fs.existsSync(file)) {
    ctx.report("gemini", "Local configuration present, untouched");
    return;
  }
  if (ctx.component !== "gemini") {
    ctx.report("gemini", "Optional configuration absent");
    return;
  }
  checkPath(file);
  ctx.task("gemini", "Create local template. Set GEMINI_API_KEY in local/.env.", (tx) => {
    tx.write(file, null, fs.readFileSync(file + ".example", "utf8"));
  });
}
