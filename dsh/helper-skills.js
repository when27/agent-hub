// Standalone ACP and headless sessions may have no hub connection.
import { currentDepth } from "../src/config.js";
import { apply as registerContext } from "./skills.js";
export { name, inject } from "./skills.js";

export function apply(ctx) {
  if (currentDepth() > 0) registerContext(ctx);
}
