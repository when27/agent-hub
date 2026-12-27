// Pictures of the native window's new look (plan.md) without opening it: no window appears, and the mouse stays yours.
//   node dev/native-pictures.js "wide 1240x740" "help 900x700, click Shortcuts" "light 480x320, key Escape, key T"
// Each picture starts fresh, in the dark theme and at 125%, with the made-up chats. It goes to temporary/native-pictures/.
// After the size: light for the light theme, empty for no chats, manager for the manager's window: "m 900x680 manager light".
// Steps, in their order:
//   click NAME | click X Y       NAME is what a screen reader says, or a part of it. A wrong one prints all names.
//   menu NAME | menu X Y         a right-click
//   hover NAME | hover X Y
//   focus NAME                   gives it the keyboard
//   drag X Y X Y                 from the first point to the second, both in points of the window
//   key Tab | key Ctrl+B         Escape, ArrowDown, 1, N and other names of egui's Key
//   type TEXT                    without a comma. / and ? are typed, too: "find 1240x740, type /, type payment"
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { HUB_ROOT } from "../src/native-files.js";

const pictures = process.argv.slice(2);
if (pictures.length === 0 || pictures.some((picture) => !picture.trim())) {
  console.error('Say what to draw: node dev/native-pictures.js "wide 1240x740" "help 900x700, click Shortcuts"');
  process.exit(1);
}
const folder = join(HUB_ROOT, "temporary", "native-pictures");
mkdirSync(folder, { recursive: true });
const { status, error } = spawnSync(
  "cargo",
  ["test", "--quiet", "--locked", "-p", "harness-hub-ui", "--lib", "new_look::pictures::pictures", "--", "--exact", "--ignored", "--nocapture"],
  {
    cwd: join(HUB_ROOT, "rust"),
    env: { ...process.env, NATIVE_PICTURES: pictures.join("\n"), NATIVE_PICTURES_FOLDER: folder },
    stdio: "inherit",
    windowsHide: true,
  },
);
if (error) console.error(error.code === "ENOENT" ? "cargo was not found. Install Rust from https://rustup.rs." : error.message);
process.exitCode = status ?? 1;
