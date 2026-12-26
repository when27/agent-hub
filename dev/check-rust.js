// npm run check:rust runs what the automatic checks run for the Rust code: format, clippy and tests. Before that it empties
// rust/target when old builds have filled it.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { clearOldBuilds } from "../bin/build-native.js";
import { HUB_ROOT } from "../src/native-files.js";

const cwd = join(HUB_ROOT, "rust");

clearOldBuilds();
for (const args of [
  ["fmt", "--check"],
  ["clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"],
  ["test", "--locked", "--workspace"],
]) {
  console.log(`cargo ${args.join(" ")}`);
  const { status, error } = spawnSync("cargo", args, { cwd, stdio: "inherit", windowsHide: true });
  if (error) console.error(error.code === "ENOENT" ? "cargo was not found. Install Rust from https://rustup.rs." : error.message);
  if (status !== 0) process.exit(status ?? 1);
}
