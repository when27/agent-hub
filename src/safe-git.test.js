import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openRepository } from "./safe-git.js";

// Other test files run at the same time, so this one gets a temp folder of its own to look for leftovers in.
const ownTemp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-safe-git-")));
for (const key of ["TEMP", "TMP", "TMPDIR"]) process.env[key] = ownTemp;
test.after(() => fs.rmSync(ownTemp, { recursive: true, force: true, maxRetries: 3 }));

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", ...args], {
    cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
}

function write(folder, name, text) {
  const filePath = path.join(folder, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text);
}

function tempFolder(t) {
  const base = fs.mkdtempSync(path.join(ownTemp, "case-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  return base;
}

function createRepository(base, name, files = { "a.js": "function a() {}\n" }) {
  const folder = path.join(base, name);
  fs.mkdirSync(folder, { recursive: true });
  git(folder, "init", "-b", "main");
  for (const [file, text] of Object.entries(files)) write(folder, file, text);
  git(folder, "add", ".");
  git(folder, "commit", "-m", "one");
  return folder;
}

async function readChanges(folder) {
  const repository = await openRepository(folder);
  try {
    const ref = await repository.resolveBase("HEAD");
    const entries = await repository.changedEntries(ref);
    return { entries, texts: await repository.readFiles(ref, entries.map(entry => entry.oldPath)) };
  } finally {
    repository.close();
  }
}

const listPrivateFolders = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("agent-hub-git-"));

test("no configured command runs, whether the repository or the user configured it, and the repository is not written", async t => {
  const base = tempFolder(t);
  const folder = createRepository(base, "repo");
  const marker = path.join(base, "command-ran.txt").replaceAll("\\", "/");
  const command = `node -e "require('fs').writeFileSync('${marker}','x')"`;
  write(folder, ".gitattributes", "*.js filter=own diff=own\n*.ts filter=user\n*.md filter=\n");
  for (const key of ["filter.own.clean", "filter.own.process", "diff.own.textconv", "diff.external", "core.fsmonitor", "filter..clean"]) {
    git(folder, "config", key, command);
  }
  write(folder, ".git/hooks/post-index-change", `#!/bin/sh\n${command}\n`);
  const home = path.join(base, "home");
  write(home, ".gitconfig", `[filter "user"]\n\tclean = ${command.replaceAll('"', '\\"')}\n\trequired = true\n`);
  for (const name of ["a.js", "b.ts", "c.md"]) write(folder, name, "changed\n");
  const snapshot = () => ["index", "config", "HEAD"].map(name => {
    const file = path.join(folder, ".git", name);
    return `${fs.statSync(file).mtimeMs} ${fs.readFileSync(file).toString("base64")}`;
  });
  const before = snapshot();
  const foldersBefore = listPrivateFolders();

  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  try {
    const { entries, texts } = await readChanges(folder);
    assert.deepEqual(entries.map(entry => `${entry.status} ${entry.newPath}`),
      ["modified a.js", "added .gitattributes", "added b.ts", "added c.md"]);
    assert.equal(texts.get("a.js"), "function a() {}\n");
    assert.equal(fs.existsSync(marker), false, "a configured command ran");
    git(folder, "add", "b.ts"); // the same setup does run the user's filter in a normal git
    assert.equal(fs.existsSync(marker), true, "the planted command must work, or this test proves nothing");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.notDeepEqual(snapshot(), before, "git add changes the index");
  assert.deepEqual(listPrivateFolders(), foldersBefore);

  fs.rmSync(marker);
  const beforeRead = snapshot();
  await readChanges(folder);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(snapshot(), beforeRead);
});

test("a .git that leads to another project's repository is refused", async t => {
  const base = tempFolder(t);
  const other = createRepository(base, "other", { "private.js": "function outsideSecret() {}\n" });
  const slashed = other.replaceAll("\\", "/");

  const pointing = path.join(base, "pointing");
  write(pointing, ".git", `gitdir: ${slashed}/.git\n`);
  await assert.rejects(openRepository(pointing), /does not belong to it/);

  // A handmade worktree folder inside the project claims the other repository as its common directory.
  const claiming = path.join(base, "claiming");
  write(claiming, ".git", "gitdir: ./fake\n");
  write(claiming, "fake/HEAD", "ref: refs/heads/main\n");
  write(claiming, "fake/commondir", `${slashed}/.git\n`);
  write(claiming, "fake/gitdir", path.join(claiming, ".git") + "\n");
  await assert.rejects(openRepository(claiming), /does not belong to it/);

  const borrowing = createRepository(base, "borrowing");
  write(borrowing, ".git/objects/info/alternates", `${slashed}/.git/objects\n`);
  await assert.rejects(openRepository(borrowing), /objects stored outside/);

  const linked = createRepository(base, "linked");
  fs.symlinkSync(path.join(other, ".git", "objects"), path.join(linked, ".git", "objects", "zz"), "junction");
  await assert.rejects(openRepository(linked), /objects stored outside/);

  const linkedInfo = createRepository(base, "linked-info");
  fs.rmSync(path.join(linkedInfo, ".git", "info"), { recursive: true });
  write(other, "patterns/exclude", "new.js\n");
  fs.symlinkSync(path.join(other, "patterns"), path.join(linkedInfo, ".git", "info"), "junction");
  write(linkedInfo, "new.js", "");
  assert.deepEqual((await readChanges(linkedInfo)).entries.map(entry => entry.newPath), ["new.js"]);

  const redirected = createRepository(base, "redirected");
  git(redirected, "config", "core.worktree", slashed);
  await assert.rejects(openRepository(redirected), /work tree of this repository is another folder/);

  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  await assert.rejects(openRepository(plain), /Not a git repository/);
});

test("linked worktrees, submodules, subfolders and detached commits work", async t => {
  const base = tempFolder(t);
  const main = createRepository(base, "main", { "a.js": "function a() {}\n", "pkg/b.js": "function b() {}\n" });
  const expectChange = async (folder, name, oldText) => {
    write(folder, name, "function changed() {}\n");
    const { entries, texts } = await readChanges(folder);
    assert.deepEqual(entries, [{ status: "modified", oldPath: name, newPath: name }]);
    assert.equal(texts.get(name), oldText);
  };
  const worktree = path.join(base, "tree");
  git(main, "worktree", "add", "--detach", worktree);
  await expectChange(worktree, "a.js", "function a() {}\n");
  write(main, ".git/worktrees/tree/gitdir", "../../../../tree/.git\n"); // as git writes it with worktree.useRelativePaths
  await expectChange(worktree, "a.js", "function a() {}\n");
  await expectChange(path.join(main, "pkg"), "b.js", "function b() {}\n");

  const parent = createRepository(base, "parent");
  git(parent, "submodule", "add", worktree.replaceAll("\\", "/"), "sub");
  await expectChange(path.join(parent, "sub"), "a.js", "function a() {}\n");
});

test("line endings, untracked files that git still knows and files without a working copy are reported correctly", async t => {
  const base = tempFolder(t);
  const folder = createRepository(base, "repo", {
    "same.js": "function same() {}\n", "kept.js": "function kept() {}\n", "gone.js": "function gone() {}\n", "old name.js": "function old() {}\n",
  });
  git(folder, "config", "core.autocrlf", "true");
  write(folder, "same.js", "function same() {}\r\n");
  git(folder, "rm", "--cached", "kept.js");
  fs.rmSync(path.join(folder, "gone.js"));
  git(folder, "mv", "old name.js", "new name.js");
  write(folder, ".git/info/exclude", "excluded.js\n");
  write(folder, "excluded.js", "function excluded() {}\n");
  createRepository(folder, "nested");

  const { entries, texts } = await readChanges(folder);
  assert.deepEqual(entries.map(({ status, oldPath, newPath }) => `${status} ${oldPath} ${newPath}`).sort(), [
    "deleted gone.js null", "modified kept.js kept.js", "renamed old name.js new name.js",
  ]);
  assert.equal(texts.get("old name.js"), "function old() {}\n");
});

test("sparse checkouts do not report the files left out as deleted", async t => {
  const base = tempFolder(t);
  for (const mode of ["--no-sparse-index", "--sparse-index"]) {
    const folder = createRepository(base, "sparse" + mode, { "in/a.js": "1\n", "out/b.js": "2\n", "out/deep/c.js": "3\n" });
    git(folder, "sparse-checkout", "set", "--cone", mode, "in");
    assert.equal(fs.existsSync(path.join(folder, "out")), false);
    write(folder, "in/a.js", "changed\n");
    const { entries } = await readChanges(folder);
    assert.deepEqual(entries, [{ status: "modified", oldPath: "in/a.js", newPath: "in/a.js" }], mode);
  }
});

test("a split index and the reftable format are read", async t => {
  const base = tempFolder(t);
  const split = createRepository(base, "split");
  git(split, "update-index", "--split-index");
  write(split, "a.js", "changed\n");
  assert.deepEqual((await readChanges(split)).entries.map(entry => entry.status), ["modified"]);

  const reftable = path.join(base, "reftable");
  fs.mkdirSync(reftable);
  try {
    git(reftable, "init", "-b", "main", "--ref-format=reftable");
  } catch {
    t.diagnostic("this git has no reftable support");
    return;
  }
  write(reftable, "a.js", "1\n");
  git(reftable, "add", ".");
  git(reftable, "commit", "-m", "one");
  write(reftable, "a.js", "2\n");
  assert.deepEqual((await readChanges(reftable)).entries.map(entry => entry.status), ["modified"]);
});

test("old versions over the size limit stop with advice and leave no folder behind", async t => {
  const base = tempFolder(t);
  const folder = createRepository(base, "repo", { "big.txt": "x".repeat(17 * 1024 * 1024) });
  write(folder, "big.txt", "small\n");
  const foldersBefore = listPrivateFolders();
  await assert.rejects(readChanges(folder), /exceed 16 MB\. Narrow the comparison with path/);
  assert.deepEqual(listPrivateFolders(), foldersBefore);
});

test("unifiedDiff captures tracked and untracked changes while excluding temporary artifacts and sensitive files", async t => {
  const base = tempFolder(t);
  const folder = createRepository(base, "diff-repo", {
    "src/a.js": "export const a = 1;\n",
    "config.env": "OLD=1\n",
  });
  write(folder, "src/a.js", "export const a = 2;\n");
  write(folder, "src/new.js", "export const b = 3;\n");
  write(folder, "config.env", "API_KEY=SUPER_SECRET_123\n");
  write(folder, "secret-token.txt", "TOP_SECRET_UNTRACKED\n");
  write(folder, "temporary/run_01/task_spec.md", "SECRET_TEMP_ARTIFACT\n");

  const repo = await openRepository(folder);
  try {
    const diff = await repo.unifiedDiff("HEAD", { exclude: ["temporary"] });
    assert.match(diff, /diff --git a\/src\/a\.js b\/src\/a\.js/);
    assert.match(diff, /\+export const a = 2;/);
    assert.match(diff, /diff --git a\/src\/new\.js b\/src\/new\.js/);
    assert.match(diff, /\+export const b = 3;/);
    assert.doesNotMatch(diff, /SECRET_TEMP_ARTIFACT|temporary\/run_01/);
    assert.doesNotMatch(diff, /SUPER_SECRET_123|TOP_SECRET_UNTRACKED|config\.env|secret-token\.txt/);
    await assert.rejects(repo.unifiedDiff("HEAD", { exclude: ["../outside"] }), /Invalid exclude path/);
  } finally {
    repo.close();
  }
});

test("old versions that arrive in many parts are put together correctly", async t => {
  const base = tempFolder(t);
  const files = Object.fromEntries(Array.from({ length: 4 }, (_, index) =>
    [`big${index}.txt`, `${index}é\n`.repeat(400_000 + index)]));
  const all = { ...files, "empty.txt": "", "small.txt": "x\n" };
  const folder = createRepository(base, "repo", all);
  const repository = await openRepository(folder);
  try {
    const names = Object.keys(all);
    const texts = await repository.readFiles(await repository.resolveBase("HEAD"), [names[0], "missing.txt", ...names.slice(1)]);
    assert.deepEqual([...texts.keys()].sort(), names.toSorted());
    for (const name of names) assert.ok(texts.get(name) === all[name], name);
  } finally {
    repository.close();
  }
});
