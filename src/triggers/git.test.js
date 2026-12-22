import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchError, readBranchHead, readCommitSubjects } from "./git.js";

function git(cwd, ...args) {
  // Write git's output to files rather than pipes so this test also works in a confined runner.
  const io = mkdtempSync(join(tmpdir(), "agent-hub-trigger-git-io-"));
  const outFile = join(io, "out.txt");
  const errFile = join(io, "err.txt");
  const out = openSync(outFile, "w");
  const err = openSync(errFile, "w");
  let result;
  try {
    result = spawnSync("git", [
      "-c", "user.name=Trigger Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", ...args,
    ], { cwd, windowsHide: true, stdio: ["ignore", out, err] });
  } finally {
    closeSync(out);
    closeSync(err);
  }
  const stdout = readFileSync(outFile, "utf8").trim();
  const stderr = readFileSync(errFile, "utf8").trim();
  rmSync(io, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(stderr || `git exited with ${result.status}`);
  return stdout;
}

function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-trigger-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  git(dir, "init", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "first subject");
  return dir;
}

test("readBranchHead resolves local, remote-tracking and packed refs", async (t) => {
  const dir = makeRepo(t);
  const first = git(dir, "rev-parse", "main");
  assert.deepEqual(await readBranchHead({ folder: dir, branch: "main" }), { commit: first });
  assert.deepEqual(await readBranchHead({ folder: dir, branch: "HEAD" }), { commit: first });

  writeFileSync(join(dir, "a.txt"), "two\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "second subject");
  const second = git(dir, "rev-parse", "main");
  assert.notEqual(second, first);
  assert.deepEqual(await readBranchHead({ folder: dir, branch: "main" }), { commit: second });
  git(dir, "update-ref", "refs/remotes/origin/main", second);
  assert.deepEqual(await readBranchHead({ folder: dir, branch: "origin/main" }), { commit: second });

  git(dir, "pack-refs", "--all");
  assert.deepEqual(await readBranchHead({ folder: dir, branch: "main" }), { commit: second });
  assert.deepEqual(await readBranchHead({ folder: dir, branch: "origin/main" }), { commit: second });
  assert.deepEqual(
    await readCommitSubjects({ folder: dir, from: first, to: second }),
    ["second subject"],
  );
});

test("commit subjects are one line each and capped at twenty", async (t) => {
  const dir = makeRepo(t);
  const from = git(dir, "rev-parse", "main");
  for (let index = 1; index <= 25; index += 1) {
    writeFileSync(join(dir, "a.txt"), `${index}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "-m", `Change ${index}\n\nBody line ${index}`);
  }
  const to = git(dir, "rev-parse", "main");
  const subjects = await readCommitSubjects({ folder: dir, from, to });
  git(dir, "gc", "--quiet");
  assert.deepEqual(await readCommitSubjects({ folder: dir, from, to }), subjects, "packed commits too");
  assert.equal(subjects.length, 20);
  assert.equal(subjects[0], "Change 25");
  assert.equal(subjects[19], "Change 6");
  for (const subject of subjects) assert.equal(/[\r\n]/.test(subject), false);
});

test("bad branch names, missing branches and non-repositories return errors without throwing", async (t) => {
  const dir = makeRepo(t);
  assert.match(branchError("-main"), /start/);
  assert.match(branchError("main\nnext"), /control/);
  assert.match(branchError("a..b"), /valid/);
  assert.equal(branchError("origin/main"), undefined);
  assert.deepEqual(await readBranchHead({ folder: dir, branch: "-main" }), { error: branchError("-main") });
  const badControl = await readBranchHead({ folder: dir, branch: "main\r\nnext" });
  assert.match(badControl.error, /control/);
  const missing = await readBranchHead({ folder: dir, branch: "no-such-branch" });
  assert.match(missing.error, /not found/);
  const plain = mkdtempSync(join(tmpdir(), "agent-hub-trigger-not-git-"));
  t.after(() => rmSync(plain, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const notRepo = await readBranchHead({ folder: plain, branch: "main" });
  assert.match(notRepo.error, /not a git repository/i);
  const missingFolder = await readBranchHead({ folder: join(dir, "nope"), branch: "main" });
  assert.match(missingFolder.error, /does not exist/i);
});
