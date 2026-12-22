// Carries the changes of a new version into an agents.config.json that the user edited. The installer
// leaves such a file alone and puts the shipped one beside it as agents.config.json.new.
import fs from "node:fs";
import { join } from "node:path";
import { hash } from "../../platform.js";
import { read } from "../../transaction.js";
import { formatSettings, mergeSettings } from "./merge.js";

const NAME = "agents.config.json";

export function plan(ctx) {
  const marker = read(join(ctx.root, ".agent-hub-package.json"));
  // A Git checkout: Git joins the changes there.
  if (marker === null) return;
  const shippedHash = JSON.parse(marker).files?.[NAME];
  const files = {
    mine: join(ctx.root, NAME),
    theirs: join(ctx.root, `${NAME}.new`),
    // The file as it was shipped with the version before, to tell the user's changes from ours.
    base: join(ctx.root, "local", "settings", "shipped.json"),
    copy: join(ctx.root, "local", "settings", "before-update.json"),
  };
  const byHand = (why) => ctx.report("settings", `${why} Compare ${NAME} with ${NAME}.new and copy what you want to keep.`, "warning");
  let mine, theirs, base;
  try {
    [mine, theirs, base] = [read(files.mine), read(files.theirs), read(files.base)];
  } catch {
    // Some people keep their settings in a dotfiles folder. The manager never writes through a link.
    if (fs.existsSync(files.theirs)) byHand("Your settings could not be joined with the new ones, because a settings file is a link or cannot be read.");
    return;
  }
  if (mine === null) return;
  const keepBase = (text) => {
    if (text !== base) ctx.task("settings", "Remember the shipped settings for the next update", (tx) => tx.write(files.base, base, text));
  };
  if (hash(mine) === shippedHash) return keepBase(mine);
  if (theirs === null || hash(theirs) !== shippedHash || theirs === base) return;

  if (base === null) {
    byHand("Your settings could not be joined with the new ones, because the older version did not keep its own copy. This is needed once.");
    return keepBase(theirs);
  }
  let merged;
  try {
    merged = mergeSettings(JSON.parse(base), JSON.parse(mine), JSON.parse(theirs));
  } catch {
    // Without the reason, because it can quote the file.
    return byHand("Your settings could not be joined with the new ones, because a file is not valid JSON.");
  }
  const { value, taken, conflicts } = merged;
  ctx.task("settings", `Join ${NAME} with ${taken.length} change(s) of the new version`, (tx) => {
    tx.write(files.copy, read(files.copy), mine);
    if (taken.length) tx.write(files.mine, mine, formatSettings(value));
    tx.write(files.base, base, theirs);
    tx.write(files.theirs, theirs, null);
  });
  if (conflicts.length) {
    ctx.report("settings", `You and the new version both changed ${conflicts.join(", ")}. Your values were kept.`, "warning");
  }
}
