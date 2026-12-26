#!/usr/bin/env node
// Builds the native bundle for this computer: the search addon, the Harness Hub window
// and the licence texts of both. See src/native-files.js for the names and places.
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { parse as parseToml } from "smol-toml";
import {
  HUB_ROOT,
  NATIVE_LICENSES_NAME,
  NATIVE_TARGETS,
  nativeBundleFilename,
  nativeSearchFilename,
  nativeTarget,
  nativeUiFilename,
} from "../src/native-files.js";
import { buildTar } from "../src/updater/tar.js";
import { installNativeBundle } from "../src/updater/native-bundle.js";

const USAGE = "Usage: node bin/build-native.js [--out DIR] [--no-build] [--install]";
const VERSION_PATTERN = /^\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.+-]+)?$/;
const LICENSE_NAME = /^(?:licen[cs]e|copying|notice|unlicense)/i;
const LICENSE_DIRECTORIES = ["licenses", "fonts"];
const FONT_EXTENSIONS = new Set([".ttf", ".otf", ".woff", ".woff2", ".eot", ".ttc", ".otc", ".pfb"]);
const SEPARATOR = "=".repeat(80);
const MAX_BUILD_BYTES = 8 * 1024 ** 3; // everything built once takes about half of it
/** The fonts and icons built into the window. The page serves the same files. */
const BUNDLED_FONTS = [
  {
    name: "Barlow Semi Condensed",
    license: "OFL-1.1",
    repository: "https://github.com/jpt/barlow",
    licenseFile: "BarlowSemiCondensed-OFL.txt",
    fontFiles: ["BarlowSemiCondensed-SemiBold.ttf"],
  },
  {
    name: "Atkinson Hyperlegible Next",
    license: "OFL-1.1",
    repository: "https://github.com/googlefonts/atkinson-hyperlegible-next",
    licenseFile: "AtkinsonHyperlegibleNext-OFL.txt",
    fontFiles: ["AtkinsonHyperlegibleNext.ttf"],
  },
  {
    name: "Atkinson Hyperlegible Mono",
    license: "OFL-1.1",
    repository: "https://github.com/googlefonts/atkinson-hyperlegible-next-mono",
    licenseFile: "AtkinsonHyperlegibleMono-OFL.txt",
    fontFiles: ["AtkinsonHyperlegibleMono.ttf"],
  },
  {
    name: "Phosphor Icons",
    license: "MIT",
    repository: "https://github.com/phosphor-icons/web",
    licenseFile: "Phosphor-LICENSE.txt",
    fontFiles: ["Phosphor-Fill-cut.ttf", "Phosphor-Bold-cut.ttf"],
  },
];

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareVersions(a, b) {
  const left = String(a).split(/[.+-]/);
  const right = String(b).split(/[.+-]/);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const x = left[index] ?? "";
    const y = right[index] ?? "";
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) return Number(x) - Number(y);
    return compareStrings(x, y);
  }
  return 0;
}

function compareCrates(a, b) {
  const byName = compareStrings(a.name, b.name);
  if (byName !== 0) return byName;
  const byVersion = compareVersions(a.version, b.version);
  if (byVersion !== 0) return byVersion;
  return compareStrings(String(a.id ?? ""), String(b.id ?? ""));
}

export function parseBuildNativeArgs(argv) {
  const options = { out: null, noBuild: false, install: false };
  const seen = new Set();
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--no-build" || argument === "--install") {
      if (seen.has(argument)) throw new Error(USAGE);
      seen.add(argument);
      if (argument === "--no-build") options.noBuild = true;
      else options.install = true;
      continue;
    }
    if (argument === "--out") {
      if (seen.has(argument) || index + 1 >= argv.length) throw new Error(USAGE);
      seen.add(argument);
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error(USAGE);
      options.out = resolve(value);
      continue;
    }
    throw new Error(USAGE);
  }
  return options;
}

export function parseWorkspaceVersion(cargoTomlText) {
  let parsed;
  try {
    parsed = parseToml(String(cargoTomlText));
  } catch (error) {
    throw new Error("Cannot parse rust/Cargo.toml: " + error.message);
  }
  const version = parsed?.workspace?.package?.version;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version))
    throw new Error("rust/Cargo.toml has no [workspace.package] version.");
  return version;
}

export function checkVersions(packageVersion, cargoTomlText) {
  const cargoVersion = parseWorkspaceVersion(cargoTomlText);
  if (typeof packageVersion !== "string" || !VERSION_PATTERN.test(packageVersion))
    throw new Error("package.json has no valid version.");
  if (packageVersion !== cargoVersion) {
    throw new Error(
      "Version mismatch: package.json has " +
        packageVersion +
        " but rust/Cargo.toml [workspace.package] has " +
        cargoVersion +
        ".",
    );
  }
  return packageVersion;
}

export function parseHostTriple(rustcOutput) {
  const match = /^host:\s*(\S+)\s*$/m.exec(String(rustcOutput));
  if (!match) throw new Error("Could not read the host triple from rustc -vV.");
  return match[1];
}

export function searchLibraryName(platform) {
  if (platform === "win32") return "search_engine.dll";
  if (platform === "darwin") return "libsearch_engine.dylib";
  if (platform === "linux") return "libsearch_engine.so";
  throw new Error("No native search library is built for platform " + platform + ".");
}

export function cargoReleaseDir({ root = HUB_ROOT, env = process.env, cwd = root } = {}) {
  const configured = env?.CARGO_TARGET_DIR;
  const targetDir = configured ? resolve(cwd, configured) : join(root, "rust", "target");
  return join(targetDir, "release");
}

/**
 * Every external crate reachable from the workspace members through normal dependencies only.
 * `metadata` is the JSON output of `cargo metadata --format-version 1 --filter-platform <host>`.
 */
export function collectExternalCrates(metadata) {
  if (
    !metadata ||
    !Array.isArray(metadata.packages) ||
    !Array.isArray(metadata.workspace_members) ||
    !metadata.resolve ||
    !Array.isArray(metadata.resolve.nodes)
  ) {
    throw new Error("cargo metadata has no dependency graph.");
  }
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const workspace = new Set(metadata.workspace_members);
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  for (const id of workspace) {
    if (!packages.has(id)) throw new Error("cargo metadata is missing a workspace member.");
  }
  const visited = new Set();
  const queue = [...workspace];
  const external = new Map();
  while (queue.length > 0) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);
    const pkg = packages.get(id);
    if (!pkg) throw new Error("cargo metadata is missing package " + id + ".");
    const node = nodes.get(id);
    if (!node) throw new Error("cargo metadata is missing dependency node " + id + ".");
    if (!workspace.has(id)) external.set(id, pkg);
    const edges = Array.isArray(node.deps)
      ? node.deps
      : Array.isArray(node.dependencies)
        ? node.dependencies
        : [];
    for (const dependency of edges) {
      if (!dependency || typeof dependency !== "object") continue;
      const kinds = Array.isArray(dependency.dep_kinds) ? dependency.dep_kinds : [];
      const isNormal = kinds.some(
        (kind) => kind?.kind === null || kind?.kind === undefined || kind?.kind === "normal",
      );
      if (!isNormal) continue;
      if (typeof dependency.pkg !== "string")
        throw new Error("cargo metadata has a dependency without a package id.");
      if (!visited.has(dependency.pkg)) queue.push(dependency.pkg);
    }
  }
  return [...external.values()].sort(compareCrates);
}

function isRealFile(path) {
  try {
    const stat = fs.lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function isTextBytes(bytes) {
  if (bytes.includes(0)) return false;
  const text = bytes.toString("utf8");
  return !text.includes("\uFFFD") && Buffer.from(text, "utf8").equals(bytes);
}

function safeRelativePath(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const normalized = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return normalized;
}

function listTextFiles(directory, prefix, result) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => compareStrings(a.name, b.name));
  for (const entry of entries) {
    const full = join(directory, entry.name);
    const relative = prefix ? prefix + "/" + entry.name : entry.name;
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      listTextFiles(full, relative, result);
      continue;
    }
    if (!stat.isFile()) continue;
    const extension = entry.name.toLowerCase().replace(/^.*(\.[^.]+)$/, "$1");
    if (FONT_EXTENSIONS.has(extension)) continue;
    if (!isTextBytes(fs.readFileSync(full))) continue;
    result.add(relative);
  }
}

/** Relative paths of the licence files in one crate folder, sorted and forward-slashed. */
export function findCrateLicenseFiles(crateDir, licenseFile) {
  let entries;
  try {
    entries = fs.readdirSync(crateDir, { withFileTypes: true });
  } catch (error) {
    throw new Error("Cannot read crate folder " + crateDir + ": " + error.message);
  }
  const result = new Set();
  for (const entry of entries) {
    const full = join(crateDir, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isFile() && LICENSE_NAME.test(entry.name)) {
      result.add(entry.name);
    } else if (stat.isDirectory() && LICENSE_DIRECTORIES.includes(entry.name.toLowerCase())) {
      listTextFiles(full, entry.name, result);
    }
  }
  if (typeof licenseFile === "string" && licenseFile.length > 0) {
    const relative = safeRelativePath(licenseFile);
    if (!relative) throw new Error("Invalid license file path " + licenseFile + " in " + crateDir + ".");
    const full = join(crateDir, ...relative.split("/"));
    if (!isRealFile(full))
      throw new Error("License file " + relative + " was not found in " + crateDir + ".");
    result.add(relative);
  }
  return [...result].sort(compareStrings);
}

export function normalizeLicenseText(value) {
  return String(value).replace(/\r\n?/g, "\n").replace(/\n+$/, "") + "\n";
}

/** The licence files of one crate, read as LF text. */
export function readCrateLicenseFiles(crateDir, licenseFile) {
  return findCrateLicenseFiles(crateDir, licenseFile).map((relative) => {
    const bytes = fs.readFileSync(join(crateDir, ...relative.split("/")));
    return { path: relative, text: normalizeLicenseText(bytes.toString("utf8")) };
  });
}

/** The licences of the fonts and icons in BUNDLED_FONTS. A font file without an entry there stops the build. */
function collectBundledFonts(root) {
  const folder = join(root, "src", "harness-hub", "page", "fonts");
  const read = (name) => {
    const path = join(folder, name);
    const text = isRealFile(path) ? fs.readFileSync(path, "utf8") : "";
    if (!text.trim()) throw new Error("A bundled font or its licence is missing or empty: " + path);
    return text;
  };
  const known = new Set(BUNDLED_FONTS.flatMap(({ fontFiles }) => fontFiles));
  for (const name of known) read(name);
  for (const name of fs.readdirSync(folder)) {
    if (FONT_EXTENSIONS.has(extname(name).toLowerCase()) && !known.has(name))
      throw new Error("The font " + name + " has no licence entry in BUNDLED_FONTS in bin/build-native.js.");
  }
  return BUNDLED_FONTS.map(({ name, license, repository, licenseFile }) => ({
    name,
    license,
    repository,
    licenseFiles: [{ path: licenseFile, text: normalizeLicenseText(read(licenseFile)) }],
  }));
}

function repositoryText(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" && typeof value.url === "string" && value.url.trim())
    return value.url.trim();
  return "(none)";
}

function renderLicenseFiles(files, lines, seen, nextNumber) {
  const sorted = [...files].sort((a, b) => compareStrings(a.path, b.path));
  for (const file of sorted) {
    const normalized = normalizeLicenseText(file.text);
    let number = seen.get(normalized);
    if (number === undefined) {
      number = nextNumber.value++;
      seen.set(normalized, number);
      lines.push("License text " + number + " (" + file.path + "):");
      lines.push(normalized.replace(/\n$/, ""));
      lines.push("");
    } else {
      lines.push("License text " + number + " (" + file.path + "): same as above");
      lines.push("");
    }
  }
}

function renderLicenseBlock(title, { license, repository, licenseFiles }, lines, seen, nextNumber) {
  lines.push(SEPARATOR);
  lines.push(title);
  lines.push("License: " + (license?.trim() || "(none)"));
  lines.push("Repository: " + repositoryText(repository));
  lines.push("");
  renderLicenseFiles(licenseFiles, lines, seen, nextNumber);
}

/**
 * Render LICENSES.txt. The hub's own licence comes first, then the bundled fonts, then the external crates.
 * Identical texts are printed once and later files refer to the same text number.
 */
export function renderLicensesText({ hub, fonts = [], crates }) {
  if (!hub || !Array.isArray(hub.licenseFiles))
    throw new Error("The hub licence information is missing.");
  if (!Array.isArray(crates)) throw new Error("The crate licence list is missing.");
  const lines = [];
  const seen = new Map();
  const nextNumber = { value: 1 };
  lines.push("Agent Hub " + hub.version);
  lines.push("License: " + (hub.license || "(none)"));
  lines.push("Repository: " + repositoryText(hub.repository));
  lines.push("");
  renderLicenseFiles(hub.licenseFiles, lines, seen, nextNumber);
  for (const font of fonts) renderLicenseBlock(font.name, font, lines, seen, nextNumber);
  for (const crate of crates) {
    if (typeof crate.name !== "string" || !crate.name || typeof crate.version !== "string" || !crate.version)
      throw new Error("A crate entry is missing its name or version.");
    if (!Array.isArray(crate.licenseFiles))
      throw new Error("The licence files of " + crate.name + " are missing.");
    const expression = typeof crate.license === "string" ? crate.license.trim() : "";
    if (!expression && crate.licenseFiles.length === 0) {
      throw new Error(
        "Crate " + crate.name + " " + crate.version + " has neither a license expression nor a license file.",
      );
    }
    renderLicenseBlock(crate.name + " " + crate.version, crate, lines, seen, nextNumber);
  }
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}

/** Build LICENSES.txt from the checkout and cargo metadata. Exported for tests with fake folders. */
export function collectLicensesText(root, metadata) {
  const manifest = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));
  const hubLicensePath = join(root, "LICENSE");
  if (!isRealFile(hubLicensePath)) throw new Error("The hub LICENSE file was not found: " + hubLicensePath);
  const hub = {
    version: manifest.version,
    license: typeof manifest.license === "string" ? manifest.license : "",
    repository: manifest.repository ?? null,
    licenseFiles: [
      {
        path: "LICENSE",
        text: normalizeLicenseText(fs.readFileSync(hubLicensePath, "utf8")),
      },
    ],
  };
  const fonts = collectBundledFonts(root);
  const crates = collectExternalCrates(metadata).map((pkg) => {
    const crateDir = dirname(pkg.manifest_path);
    const licenseFiles = readCrateLicenseFiles(crateDir, pkg.license_file);
    const license = typeof pkg.license === "string" ? pkg.license.trim() : "";
    if (!license && licenseFiles.length === 0) {
      throw new Error(
        "Crate " + pkg.name + " " + pkg.version + " has neither a license expression nor a license file.",
      );
    }
    return {
      name: pkg.name,
      version: pkg.version,
      license,
      repository: pkg.repository ?? "",
      licenseFiles,
    };
  });
  return renderLicensesText({ hub, fonts, crates });
}

/** The three flat tar entries of the native bundle, with their file modes. */
export function nativeBundleEntries({
  platform = process.platform,
  arch = process.arch,
  uiBytes,
  searchBytes,
  licensesText,
}) {
  if (!nativeTarget(platform, arch)) {
    throw new Error("No native files are built for " + platform + "-" + arch + ".");
  }
  if (!(uiBytes instanceof Uint8Array) || !(searchBytes instanceof Uint8Array))
    throw new Error("Both native programs are needed for the bundle.");
  if (typeof licensesText !== "string") throw new Error("The license texts are needed for the bundle.");
  const searchName = nativeSearchFilename(platform, arch);
  const uiName = nativeUiFilename(platform);
  return [
    {
      name: searchName,
      mode: 0o644,
      type: "0",
      data: Buffer.isBuffer(searchBytes) ? searchBytes : Buffer.from(searchBytes),
    },
    {
      name: uiName,
      mode: 0o755,
      type: "0",
      data: Buffer.isBuffer(uiBytes) ? uiBytes : Buffer.from(uiBytes),
    },
    {
      name: NATIVE_LICENSES_NAME,
      mode: 0o644,
      type: "0",
      data: Buffer.from(licensesText.replace(/\r\n?/g, "\n"), "utf8"),
    },
  ];
}

export function buildNativeBundle({
  platform = process.platform,
  arch = process.arch,
  uiBytes,
  searchBytes,
  licensesText,
  mtime = 0,
}) {
  const target = nativeTarget(platform, arch);
  if (!target) throw new Error("No native files are built for " + platform + "-" + arch + ".");
  const entries = nativeBundleEntries({ platform, arch, uiBytes, searchBytes, licensesText });
  const bytes = gzipSync(buildTar(entries, mtime), { level: 9 });
  return {
    target,
    filename: nativeBundleFilename(platform, arch),
    bytes,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * The environment of a release build. The Windows programs carry the C runtime inside, because a clean
 * Windows does not have VCRUNTIME140.dll. Cargo reads this setting per target, so other targets keep theirs.
 */
export function cargoBuildEnvironment(env = process.env) {
  const staticRuntime = "-C target-feature=+crt-static";
  return {
    ...env,
    CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS: staticRuntime,
    CARGO_TARGET_AARCH64_PC_WINDOWS_MSVC_RUSTFLAGS: staticRuntime,
  };
}

function isLargerThan(folder, limit) {
  let bytes = 0;
  const folders = [folder];
  while (folders.length) {
    const current = folders.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) folders.push(path);
      else if (entry.isFile()) bytes += fs.statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      if (bytes > limit) return true;
    }
  }
  return false;
}

/**
 * Cargo keeps every old build, which once came to 30 GB in six days. So the build folder of this checkout is emptied when it
 * gets too large. A folder that somebody chose with CARGO_TARGET_DIR is left alone. Returns whether it was emptied.
 */
export function clearOldBuilds({ root = HUB_ROOT, env = process.env, limit = MAX_BUILD_BYTES, run = spawnSync } = {}) {
  const target = join(root, "rust", "target");
  if (env.CARGO_TARGET_DIR || !isLargerThan(target, limit)) return false;
  console.log("Emptying rust/target, because old builds have filled it. The next build takes a few minutes longer.");
  const { status } = run("cargo", ["clean", "--manifest-path", join(root, "rust", "Cargo.toml"), "--target-dir", target],
    { cwd: root, stdio: "inherit", windowsHide: true });
  if (status !== 0) console.warn("It could not be emptied completely. A program from it may still be running.");
  return status === 0;
}

function runCargoBuild(root) {
  clearOldBuilds({ root });
  const result = spawnSync(
    "cargo",
    ["build", "--release", "--locked", "--manifest-path", join(root, "rust", "Cargo.toml")],
    { cwd: root, env: cargoBuildEnvironment(), stdio: "inherit", windowsHide: true },
  );
  if (result.error) {
    if (result.error.code === "ENOENT") {
      throw new Error("cargo was not found. Install Rust from https://rustup.rs and run this script again.");
    }
    throw new Error("Could not start cargo: " + result.error.message);
  }
  if (result.status !== 0) throw new Error("cargo build failed with exit code " + result.status + ".");
}

function runTool(command, args, root, description) {
  // Write to files instead of pipes so large metadata output works in confined environments too.
  const folder = fs.mkdtempSync(join(os.tmpdir(), "agent-hub-build-native-"));
  const outFile = join(folder, "stdout");
  const errFile = join(folder, "stderr");
  const outFd = fs.openSync(outFile, "w");
  const errFd = fs.openSync(errFile, "w");
  let result;
  try {
    result = spawnSync(command, args, {
      cwd: root,
      stdio: ["ignore", outFd, errFd],
      windowsHide: true,
      timeout: 300000,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  try {
    const stdout = fs.readFileSync(outFile, "utf8");
    const stderr = fs.readFileSync(errFile, "utf8");
    if (result.error) {
      if (result.error.code === "ENOENT") {
        throw new Error(
          command + " was not found. Install Rust from https://rustup.rs and run this script again.",
        );
      }
      throw new Error("Could not start " + command + ": " + result.error.message);
    }
    if (result.status !== 0) {
      const detail = String(stderr || stdout || "").trim().split(/\r?\n/)[0];
      throw new Error(
        description + " failed" + (detail ? ": " + detail : " with exit code " + result.status) + ".",
      );
    }
    return stdout;
  } finally {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

function readRequiredFile(path, noBuild) {
  try {
    return fs.readFileSync(path);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(
        "Native file not found: " +
          path +
          (noBuild ? ". Run without --no-build or build the Rust workspace first." : "."),
      );
    }
    throw error;
  }
}

export async function main(args = process.argv.slice(2)) {
  try {
    const options = parseBuildNativeArgs(args);
    const root = HUB_ROOT;
    const manifest = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));
    if (manifest.name !== "agent-hub") throw new Error("Expected an agent-hub checkout.");
    const version = checkVersions(
      manifest.version,
      fs.readFileSync(join(root, "rust", "Cargo.toml"), "utf8"),
    );
    const target = nativeTarget(process.platform, process.arch);
    if (!target || !NATIVE_TARGETS.includes(target)) {
      throw new Error("Native files are not built for " + process.platform + "-" + process.arch + ".");
    }
    if (!options.noBuild) runCargoBuild(root);
    const releaseDir = cargoReleaseDir({ root });
    // Intel Macs get no automatic signature, and macOS refuses to start an unsigned program there.
    if (process.platform === "darwin") {
      for (const name of [nativeUiFilename(process.platform), searchLibraryName(process.platform)]) {
        const path = join(releaseDir, name);
        if (fs.existsSync(path)) runTool("codesign", ["--force", "--sign", "-", path], root, "codesign " + name);
      }
    }
    const uiBytes = readRequiredFile(join(releaseDir, nativeUiFilename(process.platform)), options.noBuild);
    const searchBytes = readRequiredFile(
      join(releaseDir, searchLibraryName(process.platform)),
      options.noBuild,
    );
    const host = parseHostTriple(runTool("rustc", ["-vV"], root, "rustc -vV"));
    const metadataText = runTool(
      "cargo",
      [
        "metadata",
        "--format-version",
        "1",
        "--locked",
        "--filter-platform",
        host,
        "--manifest-path",
        join(root, "rust", "Cargo.toml"),
      ],
      root,
      "cargo metadata",
    );
    let metadata;
    try {
      metadata = JSON.parse(metadataText);
    } catch (error) {
      throw new Error("cargo metadata returned invalid JSON: " + error.message);
    }
    const licensesText = collectLicensesText(root, metadata);
    const bundle = buildNativeBundle({ uiBytes, searchBytes, licensesText });
    const outDir = options.out ?? join(root, "dist-native");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(join(outDir, bundle.filename), bundle.bytes);
    console.log(bundle.filename + " " + bundle.size + " bytes sha256 " + bundle.sha256);
    if (options.install) {
      const result = await installNativeBundle({
        hubRoot: root,
        version,
        bytes: bundle.bytes,
        sha256: bundle.sha256,
      });
      const installed = Array.isArray(result?.installed) ? result.installed.join(", ") : "";
      const skipped = Array.isArray(result?.skipped) && result.skipped.length > 0
        ? " (skipped: " + result.skipped.join(", ") + ")"
        : "";
      console.log("Installed native files for " + version + (installed ? ": " + installed : "") + skipped);
    }
  } catch (error) {
    console.error("build-native: " + String(error?.message || error));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  await main();
}
