import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { missingVcRuntimeDlls, planVcRuntime, verifyMeaningSearch } from "./components/embeddings/index.js";

function tempFolder(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-embeddings-")));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 4 }));
  return folder;
}

function context(overrides = {}) {
  const ctx = {
    platform: "win32",
    arch: "x64",
    tasks: [],
    reports: [],
    task(id, label, apply) {
      ctx.tasks.push({ id, label, apply });
    },
    report(id, message, status) {
      ctx.reports.push({ id, message, status });
    },
    ...overrides,
  };
  return ctx;
}

test("missing Visual C++ runtime DLLs trigger a planned winget install and warning on failure", async (t) => {
  const system32 = tempFolder(t);
  assert.deepEqual(missingVcRuntimeDlls(system32), [
    "msvcp140.dll",
    "msvcp140_1.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll",
  ]);
  fs.writeFileSync(join(system32, "msvcp140.dll"), "");
  fs.writeFileSync(join(system32, "vcruntime140.dll"), "");
  assert.deepEqual(missingVcRuntimeDlls(system32), ["msvcp140_1.dll", "vcruntime140_1.dll"]);
  for (const name of ["msvcp140_1.dll", "vcruntime140_1.dll"]) {
    fs.writeFileSync(join(system32, name), "");
  }
  const healthy = context({ system32 });
  assert.equal(planVcRuntime(healthy), false);
  assert.equal(healthy.tasks.length, 0);

  const emptySystem32 = tempFolder(t);
  const calls = [];
  const missing = context({
    system32: emptySystem32,
    runner: async (command, args) => {
      calls.push({ command, args });
      return { status: 0 };
    },
  });
  assert.equal(planVcRuntime(missing), true);
  assert.equal(missing.tasks.length, 1);
  assert.match(missing.tasks[0].label, /Microsoft\.VCRedist\.2015\+\.x64/);
  await missing.tasks[0].apply();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "winget");
  assert(calls[0].args.includes("Microsoft.VCRedist.2015+.x64"));
  assert.equal(missing.reports.length, 0);

  const failing = context({
    system32: emptySystem32,
    arch: "arm64",
    runner: async () => ({ status: null, error: { code: "ENOENT" } }),
  });
  planVcRuntime(failing);
  assert.match(failing.tasks[0].label, /Microsoft\.VCRedist\.2015\+\.arm64/);
  await failing.tasks[0].apply();
  assert(failing.reports.some(report =>
    report.status === "warning" &&
    report.message.includes("https://aka.ms/vc14/vc_redist.arm64.exe")));
});

test("meaning search verification runs in a child process through the injected runner", async (t) => {
  const root = tempFolder(t);
  const calls = [];
  const ok = await verifyMeaningSearch({
    root,
    nodeCommand: "node-test",
    runner: async (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.deepEqual(ok, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "node-test");
  assert(calls[0].args.includes("--input-type=module"));
  assert(calls[0].args.some(argument => argument.includes("local-embeddings.js")));
  const failed = await verifyMeaningSearch({
    root,
    nodeCommand: "node-test",
    runner: async () => ({ status: 1, stdout: "", stderr: "missing dll" }),
  });
  assert.deepEqual(failed, { ok: false, reason: "load" });
});
