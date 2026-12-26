// The Harness Hub app on macOS and Linux: program copies with a settings file that names the hub, plus
// desktop entries (Linux) or app bundles (macOS). Paths and formats live here; app.js decides when to
// install, refresh, remove or open the app.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { iconIcns, iconPng } from "./app-icon.js";
import { realHome } from "./platform.js";
import { checkPath } from "./transaction.js";

// Keep both names equal to the ones in rust/crates/harness-hub-ui/src/manager/mod.rs.
export const APP_NAME = "Harness Hub";
export const MANAGER_NAME = "Agent Hub Manager";
const SETTINGS_NAME = MANAGER_NAME + ".json";
/** Window app ids from rust/crates/harness-hub-ui/src/shell/mod.rs and src/manager/mod.rs. */
const HARNESS_ID = "agent-hub-harness-hub";
const MANAGER_ID = "agent-hub-manager";
const LINUX_ICON_SIZE = 256;
const MAC_ICON = "AppIcon.icns";
export const LEFTOVER = new RegExp(`^(?:${APP_NAME}|${MANAGER_NAME})\\.[a-f0-9-]{36}\\.(?:old|new)$`);

function xdgDataHome(home, env) {
  const base = env?.XDG_DATA_HOME;
  return typeof base === "string" && isAbsolute(base) ? base : join(realHome(home), ".local", "share");
}

export function unixPaths(home, platform, env = process.env) {
  if (platform === "darwin") {
    const dir = join(realHome(home), "Applications");
    const harnessBundle = join(dir, `${APP_NAME}.app`);
    const managerBundle = join(dir, `${MANAGER_NAME}.app`);
    const harnessMacos = join(harnessBundle, "Contents", "MacOS");
    const managerMacos = join(managerBundle, "Contents", "MacOS");
    return {
      platform,
      dir,
      exe: join(harnessMacos, APP_NAME),
      manager: join(managerMacos, MANAGER_NAME),
      settings: join(managerMacos, SETTINGS_NAME),
      launcherSettings: join(harnessMacos, SETTINGS_NAME),
      bundles: [
        {
          name: APP_NAME,
          id: "local.agenthub.harness-hub",
          root: harnessBundle,
          contents: join(harnessBundle, "Contents"),
          macos: harnessMacos,
          executable: APP_NAME,
          settings: join(harnessMacos, SETTINGS_NAME),
        },
        {
          name: MANAGER_NAME,
          id: "local.agenthub.manager",
          root: managerBundle,
          contents: join(managerBundle, "Contents"),
          macos: managerMacos,
          executable: MANAGER_NAME,
          settings: join(managerMacos, SETTINGS_NAME),
        },
      ],
    };
  }
  const data = xdgDataHome(home, env);
  const dir = join(data, "agent-hub", "app");
  const applications = join(data, "applications");
  const exe = join(dir, APP_NAME);
  const manager = join(dir, MANAGER_NAME);
  return {
    platform,
    dir,
    exe,
    manager,
    settings: join(dir, SETTINGS_NAME),
    icon: join(dir, "harness-hub.png"),
    entries: [
      { path: join(applications, `${HARNESS_ID}.desktop`), program: exe, kind: "harness" },
      { path: join(applications, `${MANAGER_ID}.desktop`), program: manager, kind: "manager" },
    ],
  };
}

/** Escape one value of the Desktop Entry string type (backslash escapes only). */
export function desktopString(value) {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new TypeError("Desktop entry text must be a string without NUL.");
  }
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0);
    if (char === "\\") out += "\\\\";
    else if (char === "\n") out += "\\n";
    else if (char === "\t") out += "\\t";
    else if (char === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) {
      throw new Error("Desktop entry values cannot contain control characters.");
    } else out += char;
  }
  return out;
}

/** One Exec argument: doubled % field codes, double-quoted with the quoting escapes, then string-escaped. */
export function desktopExecArg(value) {
  if (typeof value !== "string") throw new TypeError("Desktop entry arguments must be strings.");
  desktopString(value); // reject NUL and control characters before quoting
  const field = value.replaceAll("%", "%%");
  const quoted = '"' + field.replace(/[\\"`$]/g, (char) => "\\" + char) + '"';
  return desktopString(quoted);
}

export function desktopExec(args) {
  if (!Array.isArray(args) || !args.length) throw new TypeError("Desktop entry Exec needs a program.");
  if (args[0].includes("=")) throw new Error("Linux cannot start a program whose path has an equals sign in it: " + args[0]);
  return args.map(desktopExecArg).join(" ");
}

export function desktopEntry({ name, comment, args, icon, wmClass }) {
  const lines = [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    `Name=${desktopString(name)}`,
    `Comment=${desktopString(comment)}`,
    `Exec=${desktopExec(args)}`,
  ];
  lines.push(
    `Icon=${desktopString(icon)}`, "Terminal=false", "Categories=Utility;", "X-Agent-Hub-Managed=true",
    `StartupWMClass=${desktopString(wmClass)}`,
  );
  return lines.join("\n") + "\n";
}

export function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function infoPlist({ id, name, executable, version }) {
  const escapedVersion = escapeXml(version);
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    + '<plist version="1.0">\n'
    + "<dict>\n"
    + `  <key>CFBundleIdentifier</key>\n  <string>${escapeXml(id)}</string>\n`
    + `  <key>CFBundleName</key>\n  <string>${escapeXml(name)}</string>\n`
    + `  <key>CFBundleExecutable</key>\n  <string>${escapeXml(executable)}</string>\n`
    + `  <key>CFBundleIconFile</key>\n  <string>${MAC_ICON}</string>\n`
    + "  <key>CFBundlePackageType</key>\n  <string>APPL</string>\n"
    + `  <key>CFBundleShortVersionString</key>\n  <string>${escapedVersion}</string>\n`
    + `  <key>CFBundleVersion</key>\n  <string>${escapedVersion}</string>\n`
    + "  <key>LSMinimumSystemVersion</key>\n  <string>13.5</string>\n"
    + "  <key>NSHighResolutionCapable</key>\n  <true/>\n"
    + "</dict>\n</plist>\n";
}

function pathPresent(path) {
  try {
    fs.lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Like checkPath, and also catches Windows junctions that lstat calls a directory. */
export function checkAppPath(path) {
  checkPath(path);
  let current = resolve(path);
  for (let guard = 0; guard < 256; guard++) {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) return;
      current = parent;
      continue;
    }
    if (stat.isSymbolicLink()) throw new Error("Refusing linked or non-regular path: " + basename(current));
    if (process.platform === "win32" && stat.isDirectory()) {
      const parent = dirname(current);
      if (parent !== current) {
        const real = fs.realpathSync.native(current).toLowerCase();
        const parentReal = fs.realpathSync.native(parent).toLowerCase();
        if (dirname(real) !== parentReal) {
          throw new Error("Refusing linked or non-regular path: " + basename(current));
        }
      }
    }
    if (dirname(current) === current) return;
    current = dirname(current);
  }
}

function readText(file) {
  checkAppPath(file);
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function readHubSettings(file) {
  let text;
  try {
    text = readText(file);
  } catch {
    return null;
  }
  if (typeof text !== "string") return null;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (value.v !== 1 || [value.root, value.node].some((path) => typeof path !== "string" || !isAbsolute(path))) return null;
    return { value, text };
  } catch {
    return null;
  }
}

function settingsMatch(parsed, root) {
  return Boolean(parsed) && relative(parsed.value.root, root) === "";
}

export function unixOwns(paths, root) {
  if (paths.platform === "darwin") {
    let any = false;
    for (const bundle of paths.bundles) {
      if (!pathPresent(bundle.root)) continue;
      try {
        checkAppPath(bundle.settings);
        checkAppPath(join(bundle.macos, bundle.executable));
        checkAppPath(join(bundle.contents, "Info.plist"));
      } catch {
        return false;
      }
      if (!settingsMatch(readHubSettings(bundle.settings), root)) return false;
      any = true;
    }
    return any;
  }
  try {
    checkAppPath(paths.settings);
    checkAppPath(paths.exe);
    checkAppPath(paths.manager);
  } catch {
    return false;
  }
  return settingsMatch(readHubSettings(paths.settings), root);
}

/** Whether nothing of an installed app is missing or changed. */
export function unixComplete(paths) {
  const isThere = (path) => fs.existsSync(path) && executableMode(path);
  try {
    if (paths.platform === "darwin") {
      return paths.bundles.every((bundle) => isThere(join(bundle.macos, bundle.executable))
        && readHubSettings(bundle.settings)
        && ["Info.plist", join("Resources", MAC_ICON)].every((file) => fs.existsSync(join(bundle.contents, file))));
    }
    return isThere(paths.exe) && isThere(paths.manager) && fs.existsSync(paths.icon)
      && paths.entries.every((entry) => readText(entry.path) === entryFor(entry, paths.icon));
  } catch {
    return false; // redirected or unreadable
  }
}

export function unixSettingsText(paths) {
  for (const file of [paths.settings, paths.launcherSettings]) {
    const parsed = readHubSettings(file);
    if (parsed) return parsed.text;
  }
  return null;
}

export function sameBytes(a, b) {
  try {
    return fs.statSync(a).size === fs.statSync(b).size && fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

function executableMode(path) {
  if (process.platform === "win32") return true;
  try {
    return (fs.statSync(path).mode & 0o777) === 0o755;
  } catch {
    return false;
  }
}

function checkDirectoryChain(dir) {
  checkAppPath(join(dir, ".agent-hub-check"));
}

function cleanupLeftovers(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!LEFTOVER.test(name)) continue;
    try {
      fs.rmSync(join(dir, name), { recursive: true, force: true });
    } catch {
      // An old copy still runs; a later install removes it.
    }
  }
}

function newChanges() {
  const undos = [];
  const leftovers = [];
  const staged = new Set();
  return {
    staged,
    swapped(target, oldPath, existed) {
      let restored = false;
      undos.push(() => {
        if (restored) return;
        restored = true;
        try {
          fs.rmSync(target, { recursive: true, force: true });
        } catch {
          // the next undo or the caller reports the failure
        }
        if (existed && pathPresent(oldPath)) fs.renameSync(oldPath, target);
      });
      if (existed) leftovers.push(oldPath);
    },
    written(target, before, mode) {
      undos.push(() => {
        if (before === null) {
          try {
            fs.rmSync(target, { force: true });
          } catch {
            // best effort
          }
          return;
        }
        try {
          fs.writeFileSync(target, before);
          if (process.platform !== "win32") fs.chmodSync(target, mode);
        } catch {
          // best effort
        }
      });
    },
    rollback() {
      for (const undo of undos.reverse()) {
        try {
          undo();
        } catch {
          // keep undoing what can be undone
        }
      }
      for (const path of staged) {
        try {
          fs.rmSync(path, { recursive: true, force: true });
        } catch {
          // best effort
        }
      }
    },
    commit() {
      for (const path of leftovers) {
        try {
          fs.rmSync(path, { recursive: true, force: true });
        } catch {
          // it still runs; the next start removes it
        }
      }
    },
  };
}

function writeFileExact(file, content, mode) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  fs.writeFileSync(file, content, { mode, flag: "wx" });
  if (process.platform !== "win32") fs.chmodSync(file, mode);
}

function writeText(change, target, text, mode) {
  checkAppPath(target);
  const existed = pathPresent(target);
  let before = null;
  let finalMode = mode;
  if (existed) {
    before = readText(target);
    if (before === null) throw new Error("File changed during update: " + basename(target));
    finalMode = fs.statSync(target).mode & 0o777;
    if (before === text) return false;
  }
  fs.mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(tmp, "wx", finalMode);
    try {
      fs.writeFileSync(fd, text);
      if (process.platform !== "win32") fs.fchmodSync(fd, finalMode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (existed && readText(target) !== before) throw new Error("File changed during update: " + basename(target));
    fs.renameSync(tmp, target);
    change.written(target, before, finalMode);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // atomic rename already moved it or the write failed before creating it
    }
  }
  return true;
}

function swapIn(change, target, stage, old) {
  const existed = pathPresent(target);
  if (existed) fs.renameSync(target, old);
  try {
    fs.renameSync(stage, target);
  } catch (error) {
    if (existed && pathPresent(old)) fs.renameSync(old, target);
    throw error;
  }
  change.swapped(target, old, existed);
}

function placeLinuxIcon(change, target) {
  checkAppPath(target);
  const icon = iconPng(LINUX_ICON_SIZE);
  if (fs.existsSync(target) && fs.readFileSync(target).equals(icon)) return;
  const uuid = randomUUID();
  const stage = `${target}.${uuid}.new`;
  change.staged.add(stage);
  writeFileExact(stage, icon, 0o644);
  swapIn(change, target, stage, `${target}.${uuid}.old`);
}

function placeLinuxProgram(change, target, source) {
  checkAppPath(target);
  if (sameBytes(source, target) && executableMode(target)) return false;
  fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const uuid = randomUUID();
  const stage = `${target}.${uuid}.new`;
  const old = `${target}.${uuid}.old`;
  change.staged.add(stage);
  fs.copyFileSync(source, stage, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(stage, 0o755);
  swapIn(change, target, stage, old);
  return true;
}

function ensureLinuxReplaceable(paths) {
  const taken = [paths.settings, paths.exe, paths.manager].find(pathPresent);
  if (!taken) return;
  checkAppPath(taken);
  if (!readHubSettings(paths.settings)) {
    throw new Error(`Refusing to replace ${basename(taken)}: it does not belong to the Harness Hub app.`);
  }
}

function ensureBundleReplaceable(bundle) {
  if (!pathPresent(bundle.root)) return;
  checkAppPath(bundle.settings);
  if (!readHubSettings(bundle.settings)) {
    throw new Error(`Refusing to replace ${basename(bundle.root)}: it is not an Agent Hub app.`);
  }
}

function bundleUpToDate(bundle, source, settingsText, plistText, icon) {
  const program = join(bundle.macos, bundle.executable);
  try {
    return sameBytes(source, program)
      && executableMode(program)
      && readText(join(bundle.contents, "Info.plist")) === plistText
      && readText(bundle.settings) === settingsText
      && fs.readFileSync(join(bundle.contents, "Resources", MAC_ICON)).equals(icon);
  } catch {
    return false;
  }
}

function buildMacBundle(change, paths, bundle, { source, settingsText, version, icon }) {
  const plistText = infoPlist({ id: bundle.id, name: bundle.name, executable: bundle.executable, version });
  checkAppPath(bundle.settings);
  if (bundleUpToDate(bundle, source, settingsText, plistText, icon)) return;
  ensureBundleReplaceable(bundle);
  const uuid = randomUUID();
  const stage = join(paths.dir, `${bundle.name}.${uuid}.new`);
  const old = join(paths.dir, `${bundle.name}.${uuid}.old`);
  change.staged.add(stage);
  const contents = join(stage, "Contents");
  const macos = join(contents, "MacOS");
  const resources = join(contents, "Resources");
  for (const folder of [stage, contents, macos, resources]) {
    fs.mkdirSync(folder);
    if (process.platform !== "win32") fs.chmodSync(folder, 0o755);
  }
  writeFileExact(join(resources, MAC_ICON), icon, 0o644);
  writeFileExact(join(contents, "Info.plist"), plistText, 0o644);
  const program = join(macos, bundle.executable);
  fs.copyFileSync(source, program, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(program, 0o755);
  writeFileExact(join(macos, SETTINGS_NAME), settingsText, 0o600);
  swapIn(change, bundle.root, stage, old);
}

function isOurDesktopEntry(text) {
  return typeof text === "string" && text.split(/\r?\n/).includes("X-Agent-Hub-Managed=true");
}

function entryFor(entry, icon) {
  if (entry.kind === "harness") {
    return desktopEntry({
      name: APP_NAME,
      comment: "See your AI chats and their helpers",
      args: [entry.program],
      icon,
      wmClass: HARNESS_ID,
    });
  }
  return desktopEntry({
    name: MANAGER_NAME,
    comment: "Manage Agent Hub and your agent apps",
    args: [entry.program],
    icon,
    wmClass: MANAGER_ID,
  });
}

function writeDesktopEntries(change, paths) {
  let all = true;
  for (const entry of paths.entries) {
    const content = entryFor(entry, paths.icon);
    if (pathPresent(entry.path)) {
      const current = readText(entry.path);
      if (current !== null && !isOurDesktopEntry(current)) {
        all = false;
        continue;
      }
      if (current === content) continue;
    }
    writeText(change, entry.path, content, 0o644);
  }
  return all;
}

function readSettingsTextFor(paths, settingsText) {
  if (typeof settingsText === "string") return settingsText;
  const existing = unixSettingsText(paths);
  if (!existing) throw new Error("The Harness Hub app settings file is missing.");
  return existing;
}

function placeAll({ paths, source, version, settingsText, settings = true, entries = true }) {
  const change = newChanges();
  let shortcut = true;
  try {
    if (paths.platform === "darwin") {
      const text = readSettingsTextFor(paths, settingsText);
      for (const bundle of paths.bundles) ensureBundleReplaceable(bundle);
      checkDirectoryChain(paths.dir);
      cleanupLeftovers(paths.dir);
      fs.mkdirSync(paths.dir, { recursive: true, mode: 0o755 });
      const parts = { source, settingsText: text, version, icon: iconIcns() };
      for (const bundle of paths.bundles) buildMacBundle(change, paths, bundle, parts);
    } else {
      ensureLinuxReplaceable(paths);
      checkDirectoryChain(paths.dir);
      cleanupLeftovers(paths.dir);
      placeLinuxProgram(change, paths.exe, source);
      placeLinuxProgram(change, paths.manager, source);
      if (settings) {
        writeText(change, paths.settings, readSettingsTextFor(paths, settingsText), 0o600);
      }
      if (entries) {
        placeLinuxIcon(change, paths.icon);
        shortcut = writeDesktopEntries(change, paths);
      }
    }
  } catch (error) {
    change.rollback();
    throw error;
  }
  change.commit();
  return { shortcut };
}

export function installUnix({ paths, source, version, settingsText }) {
  return placeAll({ paths, source, version, settingsText });
}

/** Put only the programs in place, keeping the settings file as it is. */
export function placeUnixPrograms({ paths, source, version, settingsText }) {
  placeAll({ paths, source, version, settingsText, settings: false, entries: false });
  return paths.exe;
}

export function removeUnix({ paths }) {
  if (paths.platform === "darwin") {
    // Out of the way first: a bundle that is deleted halfway could be neither opened nor removed again.
    const moved = [];
    try {
      for (const { root, name } of paths.bundles.filter((bundle) => pathPresent(bundle.root))) {
        const old = join(paths.dir, `${name}.${randomUUID()}.old`);
        fs.renameSync(root, old);
        moved.push([root, old]);
      }
    } catch (error) {
      for (const [root, old] of moved) fs.renameSync(old, root);
      throw error;
    }
    cleanupLeftovers(paths.dir);
    return;
  }
  for (const entry of paths.entries) {
    let current = null;
    try {
      current = pathPresent(entry.path) ? readText(entry.path) : null;
    } catch {
      current = null; // a link or unreadable entry belongs to somebody else
    }
    if (current !== null && isOurDesktopEntry(current)) {
      try {
        fs.rmSync(entry.path, { force: true });
      } catch {
        throw new Error("The Harness Hub app could not be removed from the app menu. Try again.");
      }
    }
  }
  for (const program of [paths.exe, paths.manager]) {
    try {
      fs.rmSync(program, { force: true });
    } catch {
      // A window still runs from it; a later install removes the renamed file.
      fs.renameSync(program, `${program}.${randomUUID()}.old`);
    }
  }
  fs.rmSync(paths.icon, { force: true });
  fs.rmSync(paths.settings, { force: true }); // last, because it says that the app is this hub's to remove
}
