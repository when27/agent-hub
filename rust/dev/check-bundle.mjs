// Tries a finished native bundle on this computer: both programs start, and they need nothing that a
// clean Windows or an older Linux does not have.   node rust/dev/check-bundle.mjs <folder with the bundle>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  hubVersion, NATIVE_API_VERSION, NATIVE_LICENSES_NAME, nativeBundleFilename, nativeSearchFilename, nativeUiFilename,
} from "../../src/native-files.js";
import { readFlatTar } from "../../src/updater/tar.js";

// Node.js 24 itself needs glibc 2.28, so a program that needs more would fail where the hub runs.
const NEWEST_GLIBC = [2, 28];
// All parts of glibc and the compiler's own library; libutil opens the shell of the Terminal page.
// Everything else, such as X11, Wayland and Vulkan, must be looked up at run time, because servers do not have it.
const LINUX_LIBRARIES = /^(?:libc|libm|libdl|libpthread|librt|libutil|libgcc_s|ld-linux[\w-]*)\.so\.\d+$/;

const [folder] = process.argv.slice(2);
if (!folder) throw new Error("Usage: node rust/dev/check-bundle.mjs <folder>");
const addonName = nativeSearchFilename();
const windowName = nativeUiFilename();

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, `${command} ${args[0]}: ${result.error?.message ?? result.stderr}`);
  return result.stdout;
}

function checkLinuxNeeds(file) {
  const dump = run("objdump", ["-p", file]);
  for (const [, library] of dump.matchAll(/^\s*NEEDED\s+(\S+)/gm)) assert.match(library, LINUX_LIBRARIES, `${file} needs ${library}`);
  for (const [, major, minor] of dump.matchAll(/\bGLIBC_(\d+)\.(\d+)/g)) {
    assert.ok(Number(major) === NEWEST_GLIBC[0] && Number(minor) <= NEWEST_GLIBC[1], `${file} needs glibc ${major}.${minor}`);
  }
}

const bundle = readFileSync(join(folder, nativeBundleFilename()));
const files = readFlatTar(gunzipSync(bundle), [addonName, windowName, NATIVE_LICENSES_NAME]);
assert.equal(files.size, 3, "the bundle must hold both programs and the licences");
const work = mkdtempSync(join(tmpdir(), "hub-bundle-"));
try {
  for (const [name, bytes] of files) writeFileSync(join(work, name), bytes);
  const addon = join(work, addonName);
  const window = join(work, windowName);
  chmodSync(window, 0o755);
  for (const file of [addon, window]) {
    if (process.platform === "linux") checkLinuxNeeds(file);
    if (process.platform === "win32") {
      assert.ok(!/vcruntime140|msvcp140/i.test(readFileSync(file, "latin1")), `${file} needs the Visual C++ runtime`);
    }
    if (process.platform === "darwin") run("codesign", ["--verify", "--strict", file]);
  }
  const probe = `const addon = require(${JSON.stringify(addon)}); console.log(addon.nativeApiVersion(), addon.passageTokens("a.js", "helloWorld").passages.length)`;
  assert.equal(run(process.execPath, ["-e", probe]).trim(), `${NATIVE_API_VERSION} 1`);
  assert.ok(run(window, ["--version"]).includes(hubVersion()), "the window must name the version of this hub");
  console.log(`${nativeBundleFilename()}: ${(bundle.length / 1048576).toFixed(1)} MB, both programs start`);
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
