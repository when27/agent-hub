import { copyFileSync, constants, mkdirSync } from "node:fs";
import { join } from "node:path";
import { HUB_ROOT } from "../src/config.js";

const local = join(HUB_ROOT, "local");
mkdirSync(local, { recursive: true });
try {
  copyFileSync(join(local, ".env.example"), join(local, ".env"), constants.COPYFILE_EXCL);
  console.log("Set GEMINI_API_KEY in agent-hub/local/.env.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("Keeping the existing local setup.");
}
