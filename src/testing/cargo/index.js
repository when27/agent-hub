// Cargo adapter: reads workspaces from their manifests without starting anything, builds the call and reads what it prints.
import { parse } from "smol-toml";
import { matchesPattern } from "../../triggers/files.js";

export const id = "cargo";

const PACKAGE_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const MAX_GLOB_LENGTH = 512;
const MAX_GLOB_SEGMENTS = 64;
const MAX_LIST_ENTRIES = 2000;
const MAX_FAILURES = 200;
const MAX_MESSAGE = 2000;
const BLOCK_SUFFIX = " stdout ----";
const WORKSPACE_CONFIG = new Set(["Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml", ".cargo/config.toml"]);

function own(value, key) {
  return isTable(value) && Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}

function isTable(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dirname(path) {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function segmentsOf(dir) {
  return dir === "" ? [] : dir.split("/");
}

function isGlobSegment(segment) {
  return segment.includes("*") || segment.includes("?");
}

/** A path or a glob from a manifest as segments from the project folder, or null when it is absolute or leaves the project. */
function resolvePath(baseDir, raw, isGlob = false) {
  if (typeof raw !== "string" || raw === "" || (isGlob && raw.length > MAX_GLOB_LENGTH)) return null;
  const text = raw.replace(/\\/g, "/");
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text)) return null;
  const parts = text.split("/");
  if (isGlob && parts.length > MAX_GLOB_SEGMENTS) return null;
  const segments = segmentsOf(baseDir);
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part !== "..") segments.push(part);
    else if (!segments.length || (isGlob && isGlobSegment(segments.at(-1)))) return null;
    else segments.pop();
  }
  return segments;
}

/** Whether a folder is meant by a member pattern. Unlike in matchesPattern, a last "**" also stands for no folder at all. */
function matchesGlob(pattern, dir) {
  const text = pattern.map((part) => (part === "**" ? part : part.replace(/\*+/g, "*"))).join("/");
  return text === dir || matchesPattern(text, dir) || (pattern.at(-1) === "**" && matchesGlob(pattern.slice(0, -1), dir));
}

function isManifestPath(path) {
  if (path !== "Cargo.toml" && !path.endsWith("/Cargo.toml")) return false;
  return !path.split("/").slice(0, -1).includes("target");
}

function collectDependencies(entry, workspaceDir, workspaceDependencies, packageByDir, addProblem) {
  const found = new Set();
  const collectTable = (table) => {
    if (table === undefined) return;
    if (!isTable(table)) {
      addProblem(entry.manifest, "manifest_invalid");
      return;
    }
    for (const depKey of Object.keys(table)) {
      const spec = table[depKey];
      if (typeof spec === "string") continue;
      if (!isTable(spec)) {
        addProblem(entry.manifest, "manifest_invalid");
        continue;
      }
      let dependencyPackage = own(spec, "package");
      if (dependencyPackage !== undefined && typeof dependencyPackage !== "string") {
        addProblem(entry.manifest, "manifest_invalid");
        dependencyPackage = undefined;
      }
      const workspaceFlag = own(spec, "workspace");
      if (workspaceFlag !== undefined && typeof workspaceFlag !== "boolean") {
        addProblem(entry.manifest, "manifest_invalid");
      }
      let pathValue = null;
      let pathBase = entry.dir;
      if (workspaceFlag === true) {
        if (workspaceDependencies === null) {
          addProblem(entry.manifest, "manifest_invalid");
          continue;
        }
        const rootSpec = own(workspaceDependencies, depKey);
        if (rootSpec === undefined) {
          addProblem(entry.manifest, "manifest_invalid");
          continue;
        }
        if (typeof rootSpec === "string") continue;
        if (!isTable(rootSpec)) {
          addProblem(entry.manifest, "manifest_invalid");
          continue;
        }
        const rootPath = own(rootSpec, "path");
        if (rootPath !== undefined) {
          if (typeof rootPath !== "string") {
            addProblem(entry.manifest, "manifest_invalid");
            continue;
          }
          pathValue = rootPath;
          pathBase = workspaceDir;
        }
        const rootPackage = own(rootSpec, "package");
        if (rootPackage !== undefined) {
          if (typeof rootPackage !== "string") addProblem(entry.manifest, "manifest_invalid");
          else if (typeof dependencyPackage !== "string") dependencyPackage = rootPackage;
        }
      } else {
        const directPath = own(spec, "path");
        if (directPath !== undefined) {
          if (typeof directPath !== "string") {
            addProblem(entry.manifest, "manifest_invalid");
            continue;
          }
          pathValue = directPath;
          pathBase = entry.dir;
        }
      }
      if (pathValue === null) continue;
      const targetSegments = resolvePath(pathBase, pathValue);
      if (targetSegments === null) continue;
      const target = packageByDir.get(targetSegments.join("/"));
      if (!target) continue;
      if (typeof dependencyPackage === "string" && dependencyPackage !== target.name) {
        addProblem(entry.manifest, "manifest_invalid");
        continue;
      }
      found.add(target.name);
    }
  };
  for (const key of ["dependencies", "dev-dependencies", "build-dependencies"]) {
    collectTable(own(entry.data, key));
  }
  const targetTables = own(entry.data, "target");
  if (targetTables !== undefined) {
    if (!isTable(targetTables)) addProblem(entry.manifest, "manifest_invalid");
    else {
      for (const targetName of Object.keys(targetTables)) {
        const targetTable = targetTables[targetName];
        if (!isTable(targetTable)) {
          addProblem(entry.manifest, "manifest_invalid");
          continue;
        }
        for (const key of ["dependencies", "dev-dependencies", "build-dependencies"]) {
          collectTable(own(targetTable, key));
        }
      }
    }
  }
  return [...found].sort(compareText);
}

/**
 * Read Cargo workspaces from project files without starting a program.
 * @param {{files: string[], readText: (path: string) => string | null}} input
 * @returns {{workspaces: object[], problems: {path: string, reason: string}[]}}
 */
export function readWorkspaces({ files, readText }) {
  const problems = [];
  const seenProblems = new Set();
  const addProblem = (path, reason) => {
    const key = `${reason}\0${path}`;
    if (seenProblems.has(key)) return;
    seenProblems.add(key);
    problems.push({ path, reason });
  };
  const manifestPaths = [...new Set(files.filter(isManifestPath))].sort(compareText);
  const manifests = new Map();

  for (const manifest of manifestPaths) {
    let data;
    try {
      const text = readText(manifest);
      if (typeof text !== "string") {
        addProblem(manifest, "manifest_unreadable");
        continue;
      }
      data = parse(text);
    } catch {
      addProblem(manifest, "manifest_invalid");
      continue;
    }
    const hasPackage = Object.prototype.hasOwnProperty.call(data, "package");
    const hasWorkspace = Object.prototype.hasOwnProperty.call(data, "workspace");
    let workspace = null;
    let packageTable = null;
    if (hasPackage) {
      if (isTable(data.package)) packageTable = data.package;
      else addProblem(manifest, "manifest_invalid");
    }
    if (hasWorkspace) {
      if (isTable(data.workspace)) workspace = data.workspace;
      else addProblem(manifest, "manifest_invalid");
    }
    if (!hasPackage && !hasWorkspace) addProblem(manifest, "manifest_invalid");
    manifests.set(manifest, { manifest, dir: dirname(manifest), data, workspace, package: packageTable });
  }

  const candidateManifests = [...manifests.values()].sort((left, right) => compareText(left.manifest, right.manifest));
  const rootEntries = candidateManifests.filter((entry) => entry.workspace !== null);
  const claimedManifests = new Set();
  const workspaces = [];

  for (const root of rootEntries) {
    const wsDir = root.dir;
    const memberPatterns = [];
    const excludePatterns = [];

    const collectPatterns = (key, target) => {
      if (!Object.prototype.hasOwnProperty.call(root.workspace, key)) return;
      const value = root.workspace[key];
      if (!Array.isArray(value)) {
        addProblem(root.manifest, "manifest_invalid");
        return;
      }
      if (value.length > MAX_LIST_ENTRIES) addProblem(root.manifest, "manifest_invalid");
      for (const raw of value.slice(0, MAX_LIST_ENTRIES)) {
        const pattern = resolvePath(wsDir, raw, true);
        if (pattern?.length) target.push(pattern);
        else addProblem(root.manifest, "manifest_invalid");
      }
    };
    collectPatterns("members", memberPatterns);
    collectPatterns("exclude", excludePatterns);

    let workspaceDependencies = null;
    const workspaceDepsValue = own(root.workspace, "dependencies");
    if (workspaceDepsValue !== undefined) {
      if (!isTable(workspaceDepsValue)) addProblem(root.manifest, "manifest_invalid");
      else {
        workspaceDependencies = workspaceDepsValue;
        for (const depName of Object.keys(workspaceDependencies)) {
          const spec = workspaceDependencies[depName];
          if (typeof spec !== "string" && !isTable(spec)) {
            addProblem(root.manifest, "manifest_invalid");
            continue;
          }
          if (!isTable(spec)) continue;
          if (Object.prototype.hasOwnProperty.call(spec, "path") && typeof spec.path !== "string") {
            addProblem(root.manifest, "manifest_invalid");
          }
          if (Object.prototype.hasOwnProperty.call(spec, "package") && typeof spec.package !== "string") {
            addProblem(root.manifest, "manifest_invalid");
          }
        }
      }
    }

    const records = [];
    const addPackage = (entry) => {
      if (!entry || entry.package === null || claimedManifests.has(entry.manifest)) return;
      const nameValue = own(entry.package, "name");
      if (typeof nameValue !== "string" || !PACKAGE_NAME.test(nameValue)) {
        addProblem(entry.manifest, "manifest_invalid");
        return;
      }
      if (records.some((record) => record.pkg.name === nameValue)) {
        addProblem(entry.manifest, "manifest_invalid");
        return;
      }
      const pkg = { name: nameValue, dir: entry.dir, manifest: entry.manifest, dependsOn: [] };
      const record = { entry, pkg };
      records.push(record);
      claimedManifests.add(entry.manifest);
    };

    if (root.package !== null) addPackage(root);
    const memberManifests = new Set();
    for (const pattern of memberPatterns) {
      for (const candidate of candidateManifests) {
        if (candidate.manifest === root.manifest || candidate.workspace !== null) continue;
        if (claimedManifests.has(candidate.manifest)) continue;
        if (excludePatterns.some((exclude) => matchesGlob(exclude, candidate.dir))) continue;
        if (matchesGlob(pattern, candidate.dir)) memberManifests.add(candidate.manifest);
      }
    }
    for (const manifest of [...memberManifests].sort(compareText)) addPackage(manifests.get(manifest));

    const packageByDir = new Map();
    for (const record of records) packageByDir.set(record.pkg.dir, record.pkg);

    for (const record of records) {
      record.pkg.dependsOn = collectDependencies(
        record.entry,
        root.dir,
        workspaceDependencies,
        packageByDir,
        addProblem,
      );
    }

    const packages = records.map((record) => record.pkg).sort((left, right) => {
      return compareText(left.dir, right.dir) || compareText(left.name, right.name);
    });
    workspaces.push({ manifest: root.manifest, dir: root.dir, packages });
  }

  for (const candidate of candidateManifests) {
    if (candidate.package === null || claimedManifests.has(candidate.manifest)) continue;
    const nameValue = own(candidate.package, "name");
    if (typeof nameValue !== "string" || !PACKAGE_NAME.test(nameValue)) {
      addProblem(candidate.manifest, "manifest_invalid");
      continue;
    }
    const pkg = { name: nameValue, dir: candidate.dir, manifest: candidate.manifest, dependsOn: [] };
    pkg.dependsOn = collectDependencies(
      candidate,
      candidate.dir,
      null,
      new Map([[pkg.dir, pkg]]),
      addProblem,
    );
    workspaces.push({ manifest: candidate.manifest, dir: candidate.dir, packages: [pkg] });
  }

  problems.sort((left, right) => compareText(left.path, right.path) || compareText(left.reason, right.reason));
  workspaces.sort((left, right) => compareText(left.manifest, right.manifest));
  return { workspaces, problems };
}

/**
 * Select the packages whose tests a changed file can affect.
 * @param {object[]} workspaces Workspaces returned by readWorkspaces.
 * @param {string} path Project-relative path with "/".
 * @returns {{workspace: object, packages: object[]} | null}
 */
export function packagesFor(workspaces, path) {
  const file = resolvePath("", path)?.join("/");
  if (!file) return null;
  const contains = (dir) => dir === "" || file === dir || file.startsWith(`${dir}/`);
  const innermost = (items) => items.filter(({ dir }) => contains(dir)).sort((left, right) => right.dir.length - left.dir.length)[0];
  const workspace = innermost(workspaces);
  if (!workspace) return null;
  const relative = workspace.dir === "" ? file : file.slice(workspace.dir.length + 1);
  if (relative.split("/").includes("target")) return null;

  const changed = WORKSPACE_CONFIG.has(relative) ? undefined : innermost(workspace.packages);
  if (!changed) return { workspace, packages: workspace.packages.map(({ name, dir }) => ({ name, dir, reason: "workspace_config", via: [] })) };

  const viaByName = new Map([[changed.name, [changed.name]]]);
  for (const [current, via] of viaByName) { // a Map also visits what is added during the loop, so this goes level by level
    for (const { name } of workspace.packages.filter(({ dependsOn }) => dependsOn.includes(current)).sort((left, right) => compareText(left.name, right.name))) {
      if (!viaByName.has(name)) viaByName.set(name, [...via, name]);
    }
  }
  viaByName.delete(changed.name);
  const dirOf = new Map(workspace.packages.map(({ name, dir }) => [name, dir]));
  const dependents = [...viaByName].sort(([left], [right]) => compareText(left, right));
  return {
    workspace,
    packages: [
      { name: changed.name, dir: changed.dir, reason: "changed_package", via: [changed.name] },
      ...dependents.map(([name, via]) => ({ name, dir: dirOf.get(name), reason: "dependent_package", via })),
    ],
  };
}

/**
 * Build the cargo test invocation for one package.
 * @param {{workspace: {dir: string}, packageName: string, jobs: number}} input
 * @returns {{command: string, args: string[], cwd: string}}
 */
export function buildInvocation(input = {}) {
  const { workspace, packageName, jobs } = input;
  if (typeof packageName !== "string" || !PACKAGE_NAME.test(packageName)) {
    throw new Error("Invalid Cargo package name.");
  }
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("jobs must be a positive whole integer.");
  return {
    command: "cargo",
    args: [
      "test",
      "--manifest-path", "Cargo.toml",
      "--package", packageName,
      "--no-fail-fast",
      "--jobs", String(jobs),
      "--",
      `--test-threads=${jobs}`,
    ],
    cwd: workspace?.dir ?? "",
  };
}

const toLines = (text) => text.split(/\r\n?|\n/);

const isDigits = (text) => /^\d+$/.test(text);

function parseCount(text) {
  return /^\d{1,12}$/.test(text) ? Number(text) : null;
}

function parseAnnouncement(line) {
  const [, count] = (line.length <= 64 && /^running (\d{1,12}) tests?$/.exec(line)) || [];
  return count === undefined ? null : Number(count);
}

function parseResultLine(line) {
  if (line.length > 4096 || !line.startsWith("test result:")) return null;
  const body = line.slice("test result:".length).trim();
  const dot = body.indexOf(". ");
  if (dot <= 0) return null;
  const status = body.slice(0, dot);
  if (status !== "ok" && status !== "FAILED") return null;
  const segments = body.slice(dot + 2).split(";");
  if (segments.length < 3) return null;
  const suffixes = ["passed", "failed", "ignored", "measured", "filtered out"];
  const values = {};
  for (let index = 0; index < Math.min(segments.length, suffixes.length); index += 1) {
    const part = segments[index].trim();
    const suffix = ` ${suffixes[index]}`;
    if (!part.endsWith(suffix)) return null;
    const value = parseCount(part.slice(0, part.length - suffix.length).trim());
    if (value === null) return null;
    values[suffixes[index]] = value;
  }
  return { passed: values.passed, failed: values.failed, ignored: values.ignored };
}

function parseTestLine(line) {
  if (line.length > 8192 || !line.startsWith("test ")) return null;
  const delimiter = line.lastIndexOf(" ... ");
  if (delimiter <= 5) return null;
  let name = line.slice(5, delimiter);
  if (name.length === 0) return null;
  if (name.endsWith(" - should panic")) name = name.slice(0, -" - should panic".length);
  const status = line.slice(delimiter + 5).trim();
  if (status === "FAILED") return { name, failed: true };
  if (status === "ok") return { name, failed: false, passed: true };
  if (status === "ignored" || status.startsWith("ignored,")) return { name, failed: false };
  return null;
}

function blockHeaderName(line) {
  if (line.length > 4096 || !line.startsWith("---- ") || !line.endsWith(BLOCK_SUFFIX)) return null;
  return line.slice(5, line.length - BLOCK_SUFFIX.length);
}

function parseLocation(raw) {
  let text = raw.trim();
  if (text.endsWith(":")) text = text.slice(0, -1);
  const last = text.lastIndexOf(":");
  if (last <= 0) return null;
  const colText = text.slice(last + 1);
  const second = text.lastIndexOf(":", last - 1);
  if (second <= 0) return null;
  const lineText = text.slice(second + 1, last);
  let path = text.slice(0, second);
  if (!isDigits(colText) || !isDigits(lineText) || lineText.length > 9 || colText.length > 9) return null;
  if (path.length === 0 || path.length > 4096) return null;
  path = path.replace(/\\/g, "/");
  if (path.startsWith("./")) path = path.slice(2);
  if (path.length === 0) return null;
  return { path, line: Number(lineText) };
}

function parsePanicLine(line) {
  if (!line.startsWith("thread '")) return null;
  const marker = " panicked at ";
  const at = line.indexOf(marker);
  if (at < 0) return null;
  const rest = line.slice(at + marker.length);
  if (rest.startsWith("'")) {
    const end = rest.lastIndexOf("', ");
    if (end === -1) return null;
    const message = rest.slice(1, end);
    const location = parseLocation(rest.slice(end + 3));
    return { path: location ? location.path : null, line: location ? location.line : null, message };
  }
  const location = parseLocation(rest);
  if (!location) return null;
  return { path: location.path, line: location.line, message: null };
}

function appendBlockText(block, line) {
  const limit = MAX_MESSAGE * 2;
  if (block.content.length >= limit) return;
  if (block.content.length > 0) block.content += "\n";
  block.content += line.slice(0, limit - block.content.length);
}

function finishBlock(program) {
  const block = program?.block;
  if (!block) return;
  const entry = program.failedEntries.get(block.name);
  if (entry) {
    entry.path = block.panic ? block.panic.path : null;
    entry.line = block.panic ? block.panic.line : null;
    entry.message = block.content.trim().slice(0, MAX_MESSAGE);
  }
  program.block = null;
}

function isBuildErrorLine(line) {
  if (line.startsWith("error[")) return line.includes("]:");
  if (!line.startsWith("error:")) return false;
  const rest = line.slice(6).trim();
  if (rest.startsWith("test failed") || rest.startsWith("doctest failed")) return false;
  return rest.startsWith("could not compile") || rest.startsWith("aborting due to") ||
    rest.startsWith("failed to ") || rest.startsWith("no matching package") ||
    rest.startsWith("linking with") || rest.startsWith("the lock file") ||
    rest.includes("cannot be built because") || rest.includes("requires rustc");
}

/**
 * Parse libtest text output from cargo test.
 * @param {{stdout: string, stderr: string, watch?: {test: string, programs?: number}}} input `watch` is an earlier failure
 * @returns {{isComplete: boolean, buildFailed: boolean, counts: object, failures: object[], buildError: string | undefined, watchedRan?: boolean}}
 */
export function parseReport({ stdout, stderr, watch }) {
  const lines = toLines(stdout);
  const stderrLines = toLines(stderr);
  const counts = { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 };
  const failures = [];
  let announcements = 0;
  let results = 0;
  let numbersAgree = true;
  // Several test programs of a package can have a test of the same name, and the output does not say which program is which.
  const outcomes = new Map();
  let program = null;

  const startProgram = (announced) => {
    if (program?.block) finishBlock(program);
    announcements += 1;
    program = {
      announced,
      state: "tests",
      failedNames: new Set(),
      failedEntries: new Map(),
      block: null,
    };
  };

  const handleResult = (line) => {
    results += 1;
    const parsed = parseResultLine(line);
    if (parsed === null) {
      numbersAgree = false;
    } else {
      if (parsed.passed + parsed.failed + parsed.ignored !== program.announced) numbersAgree = false;
      counts.passed += parsed.passed;
      counts.failed += parsed.failed;
      counts.skipped += parsed.ignored;
    }
    program = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!program) {
      const announced = parseAnnouncement(line);
      if (announced !== null) startProgram(announced);
      continue;
    }
    if (program.state === "block") {
      const header = blockHeaderName(line);
      if (header !== null && program.failedNames.has(header)) {
        finishBlock(program);
        program.block = { name: header, content: "", panic: null };
        continue;
      }
      if (line === "failures:" && index + 1 < lines.length) {
        const next = lines[index + 1];
        if (next.startsWith("    ") && program.failedNames.has(next.trim())) {
          finishBlock(program);
          program.state = "summary";
          continue;
        }
      }
      const panic = parsePanicLine(line);
      if (panic && !program.block.panic) {
        program.block.panic = { path: panic.path, line: panic.line };
        if (panic.message !== null) appendBlockText(program.block, panic.message);
      } else {
        appendBlockText(program.block, line);
      }
      continue;
    }
    if (line.startsWith("test result:")) {
      handleResult(line);
      continue;
    }
    if (program.state === "summary") continue;
    if (program.state === "tests") {
      const announced = parseAnnouncement(line);
      if (announced !== null) {
        startProgram(announced);
        continue;
      }
      if (line === "failures:") {
        program.state = "section";
        continue;
      }
      const testLine = parseTestLine(line);
      if (testLine) outcomes.set(testLine.name, [...(outcomes.get(testLine.name) ?? []), testLine]);
      if (testLine && testLine.failed) {
        program.failedNames.add(testLine.name);
        if (failures.length < MAX_FAILURES && !program.failedEntries.has(testLine.name)) {
          const entry = { test: testLine.name, path: null, line: null, kind: "test", message: "" };
          failures.push(entry);
          program.failedEntries.set(testLine.name, entry);
        }
      }
      continue;
    }
    if (program.state === "section") {
      const announced = parseAnnouncement(line);
      if (announced !== null) {
        startProgram(announced);
        continue;
      }
      const header = blockHeaderName(line);
      if (header !== null && program.failedNames.has(header)) {
        program.block = { name: header, content: "", panic: null };
        program.state = "block";
      }
    }
  }
  if (program?.block) finishBlock(program);
  for (const failure of failures) {
    const programs = outcomes.get(failure.test).length;
    if (programs > 1) failure.programs = programs;
  }
  const watched = outcomes.get(watch?.test) ?? [];

  const firstError = stderrLines.findIndex(isBuildErrorLine);
  const buildFailed = announcements === 0 && firstError !== -1;
  const buildError = buildFailed ? stderrLines.slice(firstError).join("\n").trimEnd().slice(0, MAX_MESSAGE) : undefined;

  return {
    isComplete: announcements > 0 && results === announcements && numbersAgree,
    buildFailed,
    counts,
    failures,
    buildError,
    ...(watch && { watchedRan: watched.length >= (watch.programs ?? 1) && watched.every(({ passed }) => passed) }),
  };
}
