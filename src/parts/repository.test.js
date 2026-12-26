import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { forRounds } from "../../dev/generated-input.js";
import { fingerprint, git, hidePersonalGitSettings, listFiles as listing, refusal, writeFiles as write } from "../../dev/parts-fixture.js";
import { blobHash } from "../safe-files.js";
import {
  PART_LIMITS, compareTrees, createRepository, describeProject, emptyFolder, findCaseClash, giveRepository, mergeVersions,
  openContents, readTree, requireGit, saveCopy, saveProject, someOf, writeCopy,
} from "./repository.js";

const IS_WINDOWS = process.platform === "win32";
const ownTemp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-parts-repo-")));
test.after(() => fs.rmSync(ownTemp, { recursive: true, force: true, maxRetries: 5 }));

hidePersonalGitSettings(ownTemp); // they must not decide a test

function newProject(t, files, { uncommitted = {}, before = () => {} } = {}) {
  const base = fs.mkdtempSync(path.join(ownTemp, "case-"));
  t?.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(base, "my project");
  fs.mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  before(project);
  write(project, files);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  write(project, uncommitted);
  return { base, project, repo: path.join(base, "repo.git") };
}

/** A project saved into a run's repository, with one copy of it. */
async function newRun(t, files, options) {
  const place = newProject(t, files, options);
  const described = await describeProject(place.project);
  createRepository(place.repo, described);
  const start = await saveProject(place.repo, { root: described.root, hasFileModes: described.hasFileModes, ref: "refs/heads/start", message: "start" });
  const copyTo = async (name) => {
    const folder = path.join(place.base, name);
    fs.mkdirSync(folder);
    await writeCopy(place.repo, { folder, to: start.files });
    await giveRepository(place.repo, { folder, commit: start.commit });
    return folder;
  };
  const save = (folder, name, options = {}) => saveCopy(place.repo, {
    folder, base: start.commit, parents: [start.commit], hasFileModes: described.hasFileModes, ref: `refs/heads/part/${name}`, message: name, ...options,
  });
  return { ...place, described, start, copyTo, save };
}

test("a snapshot keeps every byte: line ends, binary, filters, odd names, and uncommitted changes", async (t) => {
  const files = {
    "mixed.txt": "a\r\nb\nc\r\n", "empty": "", "no-newline.txt": "x", "bild ä 日本.txt": "ü\n", "deep/er/file.bin": Buffer.from([0, 255, 13, 10, 0, 26]),
    ".gitattributes": "*.txt text eol=lf filter=own\n*.ps1 eol=crlf\n", "run.ps1": "x\n", [IS_WINDOWS ? "'quoted'.txt" : "\"quoted\\\".txt"]: "q\n", "gone.txt": "bye\n",
  };
  const { project, repo, start, copyTo } = await newRun(t, files, {
    uncommitted: { "mixed.txt": "mine\r\n\r", "new file.txt": "new\r\n", "gone.txt": null },
    before: (folder) => git(folder, "config", "filter.own.clean", "node -e \"process.exit(3)\""),
  });
  const copy = await copyTo("copy");
  assert.deepEqual(listing(copy), listing(project));
  assert.equal(listing(copy)["mixed.txt"], "mine\r\n\r");
  assert.equal(start.files.has("gone.txt"), false);
  assert.equal(git(copy, "status", "--short"), "", "git in the copy sees no change either");
  assert.deepEqual([...start.files.keys()].sort(), [...(await readTree(repo, start.commit)).keys()].sort());
  for (const [name, { hash }] of start.files) assert.equal(hash, blobHash(fs.readFileSync(path.join(project, name))), name);
});

test("neither the project's .git nor its staged changes are touched, and none of its commands run", async (t) => {
  const marker = path.join(ownTemp, `ran-${process.pid}`).replaceAll("\\", "/");
  const command = `node -e "require('fs').writeFileSync('${marker}','x')"`;
  const place = newProject(t, { "a.js": "1\n", ".gitattributes": "*.js filter=own\n" }, { uncommitted: { "b.js": "staged\n" } });
  git(place.project, "add", "b.js");
  git(place.project, "config", "filter.own.clean", command);
  git(place.project, "config", "filter.own.smudge", command);
  git(place.project, "config", "core.fsmonitor", command);
  fs.mkdirSync(path.join(place.project, ".git", "hooks"), { recursive: true });
  for (const hook of ["post-checkout", "post-index-change", "reference-transaction", "pre-commit"]) {
    fs.writeFileSync(path.join(place.project, ".git", "hooks", hook), `#!/bin/sh\necho x > '${marker}'\n`, { mode: 0o755 });
  }
  write(place.project, { "a.js": "2\n" });
  const before = fingerprint(path.join(place.project, ".git"));
  const described = await describeProject(place.project);
  createRepository(place.repo, described);
  const saved = await saveProject(place.repo, { ...described, ref: "refs/heads/start", message: "start" });
  assert.deepEqual([...saved.files.keys()].sort(), [".gitattributes", "a.js", "b.js"]);
  const copy = path.join(place.base, "copy");
  fs.mkdirSync(copy);
  await writeCopy(place.repo, { folder: copy, to: saved.files });
  await giveRepository(place.repo, { folder: copy, commit: saved.commit });
  assert.equal(fingerprint(path.join(place.project, ".git")), before);
  assert.equal(fs.existsSync(marker), false);
});

test("names that suggest keys stay out and are named, but source code that only sounds like it comes along", async (t) => {
  const { start, copyTo, save } = await newRun(t, {
    "app.js": "1\n", ".env": "tracked\n", "secrets/list.txt": "x\n", "src/credentials.js": "code\n", "secrets/vault.rs": "code\n", ".gitignore": "ignored.log\n",
  }, { uncommitted: { "id_rsa": "x\n", "my-secret.js": "maybe\n", "ignored.log": "x\n", "notes.txt": "fine\n" } });
  assert.deepEqual([...start.files.keys()].sort(), [".gitignore", "app.js", "notes.txt", "secrets/vault.rs", "src/credentials.js"]);
  assert.deepEqual(start.leftOut.secret.sort(), [".env", "id_rsa", "my-secret.js", "secrets/list.txt"]);
  assert.deepEqual(start.leftOut.ignored, ["ignored.log"]);
  const copy = await copyTo("copy");
  write(copy, { ".env": "from a worker\n", "src/secret.js": "a worker's code\n", "ignored.log": "again\n" });
  const saved = await save(copy, "one");
  assert.deepEqual(saved.leftOut.secret, [".env"], "a worker's .env is named, never stored");
  assert.deepEqual(compareTrees(start.files, saved.files).map((change) => change.path), ["src/secret.js"]);
});

test("ignore rules from outside the project hold in it and in its copies", async (t) => {
  const settings = process.env.XDG_CONFIG_HOME;
  t.after(() => fs.rmSync(settings, { recursive: true, force: true }));
  for (const isConfigured of [false, true]) {
    const rules = isConfigured ? path.join(ownTemp, "global rules") : path.join(settings, "git", "ignore");
    fs.mkdirSync(path.join(settings, "git"), { recursive: true });
    fs.writeFileSync(rules, "*.log\n*.me"); // no line end: the next rules must not stick to it
    if (isConfigured) fs.writeFileSync(path.join(settings, "git", "config"), `[core]\n\texcludesFile = ${JSON.stringify(rules)}\n`);
    await checkOutsideRules(t);
    fs.rmSync(rules);
  }
});

async function checkOutsideRules(t) {
  const { project, start, copyTo, save } = await newRun(t, { "a.txt": "1\n" }, {
    uncommitted: { "private.log": "x\n", "keep.me": "x\n" },
    before: (folder) => {
      fs.writeFileSync(path.join(folder, ".git", "info", "exclude"), "!keep.me\nlocal/\n");
      const inner = path.join(folder, "inner");
      write(inner, { "x.txt": "1\n", "private.log": "x\n", "keep.me": "x\n", "local/y.txt": "1\n" });
      git(inner, "init", "-q", "-b", "main");
      fs.mkdirSync(path.join(inner, ".git", "info"), { recursive: true });
      fs.writeFileSync(path.join(inner, ".git", "info", "exclude"), "!private.log\n");
      git(inner, "add", "x.txt");
      git(inner, "commit", "-q", "-m", "inner");
    },
  });
  // An inner repository has the user's rules as well, and its own exclude file instead of the project's.
  assert.deepEqual([...start.files.keys()].sort(), ["a.txt", "inner/local/y.txt", "inner/private.log", "inner/x.txt", "keep.me"]);
  assert.ok(fs.existsSync(path.join(project, "private.log")));
  const copy = await copyTo("copy");
  write(copy, { "other.log": "x\n", "local/x.txt": "x\n", "b.me": "x\n", "b.txt": "x\n" });
  assert.deepEqual(compareTrees(start.files, (await save(copy, "one")).files).map((change) => change.path), ["b.txt"]);
}

test("a project cannot make the hub read other files as ignore rules", async (t) => {
  const { base, project } = newProject(t, { "a.txt": "1\n" });
  const outside = path.join(base, "outside");
  write(outside, { "exclude": "private text\n" });
  git(project, "config", "core.excludesFile", path.join(outside, "exclude"));
  fs.rmSync(path.join(project, ".git", "info"), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(project, ".git", "info"), "junction");
  assert.equal((await describeProject(project)).excludes, "");
});

test("a worker's files called .git in any spelling are refused, so none can land in the real one", async (t) => {
  const { copyTo, save } = await newRun(t, { "a.txt": "1\n" });
  const copy = await copyTo("copy");
  fs.rmSync(path.join(copy, ".git"), { recursive: true, force: true });
  write(copy, { ".GIT/hooks/pre-commit": "#!/bin/sh\n" });
  // Git itself skips the folder on some systems; that is fine too.
  const saved = await save(copy, "one").catch((error) => { refusal("name", /pre-commit/)(error); });
  if (saved) assert.deepEqual([...saved.files.keys()], ["a.txt"]);
});

test("a rename that only changes upper and lower case is refused, not lost", async (t) => {
  const { copyTo, save } = await newRun(t, { "readme.md": "1\n", "src/a.js": "1\n" });
  const copy = await copyTo("copy");
  fs.renameSync(path.join(copy, "readme.md"), path.join(copy, "README.md"));
  await assert.rejects(save(copy, "one"), refusal("case", /readme\.md/i));
  fs.renameSync(path.join(copy, "README.md"), path.join(copy, "readme.md"));
  fs.renameSync(path.join(copy, "src"), path.join(copy, "Src"));
  await assert.rejects(save(copy, "one"), refusal("case", /src/i));
});

test("ignore rules hold in a copy as they do in the project, also in another case", { skip: !["win32", "darwin"].includes(process.platform) && "names differ in case here" }, async (t) => {
  const { start, copyTo, save } = await newRun(t, { "a.txt": "1\n", ".gitignore": "Build/\n*.LOG\n" }, { uncommitted: { "build/x.js": "x", "y.log": "x" } });
  assert.deepEqual([...start.files.keys()].sort(), [".gitignore", "a.txt"]);
  const copy = await copyTo("copy");
  write(copy, { "build/x.js": "x", "y.log": "x" });
  const saved = await save(copy, "one");
  assert.equal(saved.tree, start.tree);
  assert.deepEqual(saved.leftOut.ignored.sort(), ["build/", "y.log"]);
});

test("a copy is saved from its files, whatever its worker did to its .git", async (t) => {
  const { start, copyTo, save } = await newRun(t, { "a.txt": "1\n", "b.txt": "1\n", "c/d.txt": "1\n" });
  const copy = await copyTo("copy");
  write(copy, { "a.txt": "2\n", "b.txt": null, "c/new.txt": "n\n" });
  const expected = ["a.txt", "b.txt", "c/new.txt"];
  const changed = async () => compareTrees(start.files, (await save(copy, "one")).files).map((change) => change.path);
  assert.deepEqual(await changed(), expected);
  git(copy, "add", "-A");
  git(copy, "commit", "-q", "-m", "a worker commits");
  assert.deepEqual(await changed(), expected);
  fs.writeFileSync(path.join(copy, ".git", "info", "exclude"), "*\n");
  git(copy, "config", "core.worktree", path.dirname(copy));
  assert.deepEqual(await changed(), expected);
  fs.rmSync(path.join(copy, ".git"), { recursive: true, force: true });
  assert.deepEqual(await changed(), expected);
  fs.writeFileSync(path.join(copy, ".git"), "gitdir: ../elsewhere\n");
  assert.deepEqual(await changed(), expected);
});

test("a file can become a folder and a folder a file", async (t) => {
  const { repo, start, copyTo, save } = await newRun(t, { "a": "file\n", "b/c.txt": "1\n", "b/d/e.txt": "1\n", "keep.txt": "k\n" });
  const copy = await copyTo("copy");
  write(copy, { "a": null, "b": null });
  write(copy, { "a/x.txt": "now a folder\n", "b": "now a file\n" });
  const saved = await save(copy, "one");
  assert.deepEqual([...saved.files.keys()].sort(), ["a/x.txt", "b", "keep.txt"]);
  const other = await copyTo("other");
  await writeCopy(repo, { folder: other, from: start.files, to: saved.files });
  assert.deepEqual(listing(other), listing(copy));
  await writeCopy(repo, { folder: other, from: saved.files, to: start.files });
  assert.deepEqual(listing(other), { "a": "file\n", "b/c.txt": "1\n", "b/d/e.txt": "1\n", "keep.txt": "k\n" });
});

test("writing another version leaves files alone that belong to neither", async (t) => {
  const { repo, start, copyTo, save } = await newRun(t, { "a.txt": "1\n", "b/c.txt": "1\n", ".gitignore": "node_modules/\n" });
  const copy = await copyTo("copy");
  write(copy, { "b/c.txt": null, "a.txt": "2\n" });
  const saved = await save(copy, "one");
  const other = await copyTo("other");
  write(other, { "node_modules/x/index.js": "installed\n", "b/mine.txt": "not in any version\n" });
  await writeCopy(repo, { folder: other, from: start.files, to: saved.files });
  assert.deepEqual(Object.keys(listing(other)), [".gitignore", "a.txt", "b/mine.txt", "node_modules/x/index.js"]);
});

test("git merges what it can and names every conflict, also those without a marker", async (t) => {
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index}\r\n`).join("");
  const { repo, start, copyTo, save } = await newRun(t, {
    "same.txt": lines, "both.txt": "old\r\n", "picture.bin": Buffer.from([0, 1, 2]), "removed.txt": "old\n",
  });
  const one = await copyTo("one"), two = await copyTo("two");
  write(one, { "same.txt": lines.replace("line 2\r", "ONE\r"), "both.txt": "one\r\n", "picture.bin": Buffer.from([0, 1, 3]), "removed.txt": null, "only-one.txt": "1" });
  write(two, { "same.txt": lines.replace("line 27\r", "TWO\r"), "both.txt": "two\r\n", "picture.bin": Buffer.from([0, 1, 4]), "removed.txt": "new\n", "only-two.txt": "2" });
  await save(one, "one");
  await save(two, "two");
  const merged = await mergeVersions(repo, { ours: "refs/heads/part/one", theirs: "refs/heads/part/two", ref: "refs/kept/m1", message: "m" });
  assert.deepEqual(merged.conflicts.sort(), ["both.txt", "picture.bin", "removed.txt"]);
  const contents = openContents(repo);
  t.after(() => contents.close());
  const textOf = async (name) => (await contents.read(merged.files.get(name).hash)).toString("utf8");
  assert.equal(await textOf("same.txt"), lines.replace("line 2\r", "ONE\r").replace("line 27\r", "TWO\r"));
  assert.equal(await textOf("both.txt"), `<<<<<<< refs/heads/part/one\r\none\r\n||||||| ${start.commit.slice(0, 7)}\r\nold\r\n=======\r\ntwo\r\n>>>>>>> refs/heads/part/two\r\n`);
  assert.equal(await textOf("only-one.txt") + await textOf("only-two.txt"), "12");
  assert.equal(git(repo, "rev-parse", "refs/kept/m1").trim(), merged.commit);
});

test("what this version cannot read is refused, with the name in the message", async (t) => {
  const check = async (files, change, code, pattern) => {
    const { project, repo } = newProject(t, files);
    change(project);
    await assert.rejects(async () => {
      const described = await describeProject(project);
      createRepository(repo, described);
      await saveProject(repo, { ...described, ref: "refs/heads/start", message: "s" });
    }, refusal(code, pattern));
  };
  await check({ "a": "1" }, (project) => {
    const hash = git(project, "rev-parse", "HEAD:a").trim();
    execFileSync("git", ["update-index", "--index-info"], { cwd: project, input: `100644 ${hash} 1\tx y\n100644 ${hash} 2\tx y\n` });
  }, "unmerged", /x y/);
  await check({ "Readme": "1" }, (project) => {
    git(project, "update-index", "--add", "--cacheinfo", `100644,${git(project, "rev-parse", "HEAD:Readme").trim()},README`);
    if (!IS_WINDOWS && !fs.existsSync(path.join(project, "README"))) write(project, { "README": "2" });
  }, "case", /Readme/);
  const empty = path.join(fs.mkdtempSync(path.join(ownTemp, "case-")), "empty");
  fs.mkdirSync(empty);
  git(empty, "init", "-q");
  await assert.rejects(describeProject(empty), refusal("no_commit"));
  await assert.rejects(describeProject(ownTemp), /git repository/i);
});

test("inner repositories take part as ordinary files, without their .git, and a missing submodule is named", async (t) => {
  const base = fs.mkdtempSync(path.join(ownTemp, "case-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(base, "my project");
  fs.mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  write(project, { "a.txt": "1\n", ".gitmodules": "[submodule \"sub\"]\n\tpath = sub\n" });
  const sub = path.join(project, "sub");
  fs.mkdirSync(sub);
  git(sub, "init", "-q", "-b", "main");
  write(sub, { ".gitignore": "ignored.log\n", "tracked.txt": "sub tracked\n" });
  git(sub, "add", "-A");
  git(sub, "commit", "-q", "-m", "sub first");
  const subCommit = git(sub, "rev-parse", "HEAD").trim();
  const deep = path.join(sub, "deep");
  fs.mkdirSync(deep);
  git(deep, "init", "-q", "-b", "main");
  write(deep, { ".gitignore": "ignored.log\n", "deep.txt": "deep\n" });
  git(deep, "add", "-A");
  git(deep, "commit", "-q", "-m", "deep first");
  write(sub, { "new.txt": "sub new\n", "deep/untracked.txt": "deep new\n", "deep/ignored.log": "no\n", "ignored.log": "no\n" });
  fs.mkdirSync(path.join(project, "sub2"));
  git(path.join(project, "sub2"), "init", "-q", "-b", "main");
  write(path.join(project, "sub2"), { ".gitignore": "*.log\n", "x.txt": "x\n", "drop.log": "no\n" });
  git(path.join(project, "sub2"), "add", "-A");
  git(path.join(project, "sub2"), "commit", "-q", "-m", "sub2 first");
  git(project, "update-index", "--add", "--cacheinfo", `160000,${subCommit},sub`);
  git(project, "update-index", "--add", "--cacheinfo", `160000,${subCommit},empty`);
  git(project, "add", "a.txt", ".gitmodules");
  git(project, "commit", "-q", "-m", "first with inner repositories");
  const beforeGit = fingerprint(path.join(project, ".git"));
  const gitlink = git(project, "ls-files", "--stage", "sub");
  const described = await describeProject(project);
  const repo = path.join(base, "repo.git");
  createRepository(repo, described);
  const saved = await saveProject(repo, { ...described, ref: "refs/heads/start", message: "start" });
  const names = [...saved.files.keys()].sort();
  for (const name of ["sub/tracked.txt", "sub/new.txt", "sub/deep/deep.txt", "sub/deep/untracked.txt", "sub2/x.txt", ".gitmodules"]) {
    assert.ok(names.includes(name), `${name} should be copied: ${names.join(", ")}`);
  }
  for (const name of names) {
    assert.equal(name.includes("/.git/") || name.endsWith("/.git") || name.endsWith(".log"), false, name);
  }
  assert.equal(saved.files.get("sub/tracked.txt").mode, "100644");
  assert.deepEqual(saved.leftOut.missing, ["empty"]);
  assert.ok(saved.leftOut.inner >= 3, String(saved.leftOut.inner));
  assert.deepEqual(Object.keys(saved.innerHeads).sort(), ["sub", "sub/deep", "sub2"]);
  const copy = path.join(base, "copy");
  fs.mkdirSync(copy);
  await writeCopy(repo, { folder: copy, to: saved.files });
  await giveRepository(repo, { folder: copy, commit: saved.commit });
  assert.equal(fs.existsSync(path.join(copy, "sub", ".git")), false);
  assert.equal(fs.existsSync(path.join(copy, "sub", "deep", ".git")), false);
  assert.equal(git(copy, "status", "--short"), "");
  assert.equal(fingerprint(path.join(project, ".git")), beforeGit, "the user's .git is untouched");
  assert.equal(git(project, "ls-files", "--stage", "sub"), gitlink, "the gitlink stays as it was");
});

test("too many or too deeply nested repositories are refused", async (t) => {
  const base = fs.mkdtempSync(path.join(ownTemp, "case-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(base, "project");
  fs.mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  write(project, { "a.txt": "1\n" });
  const one = path.join(project, "one");
  fs.mkdirSync(one);
  git(one, "init", "-q", "-b", "main");
  write(one, { "x.txt": "1\n" });
  git(one, "add", "x.txt");
  git(one, "commit", "-q", "-m", "one");
  const two = path.join(one, "two");
  fs.mkdirSync(two);
  git(two, "init", "-q", "-b", "main");
  write(two, { "y.txt": "1\n" });
  git(two, "add", "y.txt");
  git(two, "commit", "-q", "-m", "two");
  git(project, "add", "a.txt");
  git(project, "commit", "-q", "-m", "first");
  const described = await describeProject(project);
  const repo = path.join(base, "repo.git");
  createRepository(repo, described);
  const depth = PART_LIMITS.innerDepth, count = PART_LIMITS.innerCount;
  try {
    PART_LIMITS.innerDepth = 1;
    await assert.rejects(saveProject(repo, { ...described, ref: "refs/heads/start", message: "s" }), refusal("too_large", /nested/));
    PART_LIMITS.innerDepth = depth;
    PART_LIMITS.innerCount = 1;
    await assert.rejects(saveProject(repo, { ...described, ref: "refs/heads/start", message: "s" }), refusal("too_large", /more than 1/));
  } finally {
    PART_LIMITS.innerDepth = depth;
    PART_LIMITS.innerCount = count;
  }
});

test("a worker's .gitmodules change and .git or link tricks inside an inner folder are refused", async (t) => {
  const { base, repo, start, copyTo, save } = await newRun(t, { "a.txt": "1\n", ".gitmodules": "[submodule \"inner\"]\n\tpath = inner\n" });
  const copy = await copyTo("copy");
  write(copy, { ".gitmodules": "[submodule \"changed\"]\n\tpath = inner\n" });
  await assert.rejects(save(copy, "one"), refusal("gitmodules", /\.gitmodules/));
  const kept = await save(copy, "one", { isTolerant: true });
  assert.equal(kept.files.get(".gitmodules").hash, start.files.get(".gitmodules").hash);
  assert.ok(kept.leftOut.unsupported.includes(".gitmodules"));
  write(copy, { ".gitmodules": "[submodule \"inner\"]\n\tpath = inner\n" });
  write(copy, { "inner/.git/hooks/pre-commit": "#!/bin/sh\n", "other/.GIT": "gitdir: elsewhere\n" });
  const refused = await save(copy, "two").then(() => undefined, (error) => error);
  if (refused) assert.ok(["name", "nested", "git"].includes(refused.code) || /\.git/i.test(refused.message), refused.message);
  const tolerated = await save(copy, "two", { isTolerant: true });
  for (const name of tolerated.files.keys()) assert.equal(/(^|\/)\.git(\/|$)/i.test(name), false, name);
  const outside = path.join(base, "outside");
  write(outside, { "file.txt": "outside\n" });
  const linkCopy = await copyTo("link-copy");
  fs.mkdirSync(path.join(linkCopy, "inner"), { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(linkCopy, "inner", "link"), "junction");
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    return t.diagnostic("this system does not allow links, so the link inside an inner folder was not checked");
  }
  await assert.rejects(save(linkCopy, "three"), refusal("link", /inner/));
  assert.equal(fs.readFileSync(path.join(outside, "file.txt"), "utf8"), "outside\n");
});

test("skip-worktree files are left out of the copies and named for the run", async (t) => {
  const { project } = await newRun(t, { "a.txt": "1\n", "b/c.txt": "hidden\n", "d/e/f.txt": "hidden too\n" });
  git(project, "update-index", "--skip-worktree", "b/c.txt", "d/e/f.txt");
  fs.rmSync(path.join(project, "b"), { recursive: true, force: true });
  fs.rmSync(path.join(project, "d"), { recursive: true, force: true });
  git(project, "config", "core.sparseCheckout", "true");
  const described = await describeProject(project);
  assert.equal(described.root, fs.realpathSync.native(project));
  const repo = path.join(path.dirname(project), "sparse-repo.git");
  createRepository(repo, described);
  const fresh = await saveProject(repo, { ...described, ref: "refs/heads/start", message: "start" });
  assert.deepEqual([...fresh.files.keys()].sort(), ["a.txt"]);
  assert.deepEqual(fresh.leftOut.sparse.sort(), ["b/c.txt", "d/e/f.txt"]);
  assert.equal(git(project, "config", "--get", "core.sparseCheckout").trim(), "true");
  assert.match(git(project, "ls-files", "-v", "b/c.txt"), /^S /);
  const copy = path.join(path.dirname(project), "sparse-copy");
  fs.mkdirSync(copy);
  await writeCopy(repo, { folder: copy, to: fresh.files });
  assert.equal(fs.existsSync(path.join(copy, "b/c.txt")), false);
  write(copy, { "b/c.txt": "a worker made this\n" });
  const part = await saveCopy(repo, {
    folder: copy, base: fresh.commit, parents: [fresh.commit], hasFileModes: described.hasFileModes,
    ref: "refs/heads/part/one", message: "one",
  });
  assert.ok(part.files.has("b/c.txt"), "a worker may create it; landing is what refuses it");
});

test("projects over a limit are refused, exactly from the limit on", async (t) => {
  const { described, repo, start } = await newRun(t, { "a.txt": "12345", "b.txt": "123" }, { uncommitted: { "new.txt": "1234" } });
  const save = () => saveProject(repo, { ...described, ref: "refs/heads/start", message: "s" });
  for (const [name, limit, message] of [["files", 3, /3 files/], ["fileBytes", 5, /a\.txt is larger/], ["totalBytes", 12, /together/], ["untrackedBytes", 4, /new files/]]) {
    const normal = PART_LIMITS[name];
    try {
      PART_LIMITS[name] = limit;
      assert.equal((await save()).tree, start.tree, name);
      PART_LIMITS[name] = limit - 1;
      await assert.rejects(save(), refusal("too_large", name === "files" ? /more than 2 files/ : message));
    } finally {
      PART_LIMITS[name] = normal;
    }
  }
});

test("links that a worker makes, moves or removes are refused, and nothing behind one is read or written", async (t) => {
  const { base, repo, start, copyTo, save } = await newRun(t, { "a.txt": "1\n", "folder/b.txt": "1\n" });
  const outside = path.join(base, "outside");
  write(outside, { "b.txt": "outside\n" });
  const copy = await copyTo("copy");
  write(copy, { "folder": null });
  fs.symlinkSync(outside, path.join(copy, "folder"), "junction");
  await assert.rejects(save(copy, "one"), refusal("link", /folder/));
  const kept = await save(copy, "one", { isTolerant: true });
  assert.deepEqual([...kept.files.keys()], ["a.txt"]);
  assert.ok(kept.leftOut.unsupported.includes("folder/b.txt"));
  emptyFolder(copy);
  assert.deepEqual(fs.readdirSync(copy), []);
  assert.equal(fs.readFileSync(path.join(outside, "b.txt"), "utf8"), "outside\n", "a link is removed, not followed");
  // A link at the place of a file that is written: the link goes, its target stays.
  const other = await copyTo("other");
  try {
    write(other, { "a.txt": null });
    fs.symlinkSync(path.join(outside, "b.txt"), path.join(other, "a.txt"));
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    return t.diagnostic("this system does not allow links to files, so that part was not checked");
  }
  await assert.rejects(save(other, "two"), refusal("link", /a\.txt/));
  await writeCopy(repo, { folder: other, to: start.files });
  assert.equal(fs.readFileSync(path.join(other, "a.txt"), "utf8"), "1\n");
  assert.equal(fs.readFileSync(path.join(outside, "b.txt"), "utf8"), "outside\n");
});

test("a link that was there before stays as it is, and removing it is refused", { skip: IS_WINDOWS && "links to files need rights on Windows" }, async (t) => {
  const { start, copyTo, save } = await newRun(t, { "a.txt": "1\n" }, {
    before: (folder) => fs.symlinkSync("a.txt", path.join(folder, "link")),
  });
  assert.equal(start.files.get("link").mode, "120000");
  const copy = await copyTo("copy");
  assert.equal(fs.readlinkSync(path.join(copy, "link")), "a.txt");
  assert.equal((await save(copy, "one")).tree, start.tree);
  fs.rmSync(path.join(copy, "link"));
  await assert.rejects(save(copy, "one"), refusal("link", /link/));
});

test("on Windows a link of the repository is a small file, and its mode is kept", { skip: !IS_WINDOWS && "elsewhere it is a real link" }, async (t) => {
  const { start, copyTo, save } = await newRun(t, { "a.txt": "1\n", "link": "a.txt" }, {
    before: (folder) => git(folder, "config", "core.symlinks", "false"), uncommitted: {},
  });
  assert.equal(start.files.get("link").mode, "100644");
  const place = newProject(t, { "a.txt": "1\n", "link": "a.txt" });
  const hash = git(place.project, "rev-parse", "HEAD:link").trim();
  git(place.project, "update-index", "--cacheinfo", `120000,${hash},link`);
  git(place.project, "commit", "-qm", "link");
  const described = await describeProject(place.project);
  createRepository(place.repo, described);
  const saved = await saveProject(place.repo, { ...described, ref: "refs/heads/start", message: "s" });
  assert.deepEqual(saved.files.get("link"), { mode: "120000", hash });
  const copy = await copyTo("copy");
  assert.equal((await save(copy, "one")).tree, start.tree);
});

test("the executable bit is kept", async (t) => {
  const { start, copyTo, save } = await newRun(t, { "plain.sh": "1\n", "run.sh": "1\n" }, {
    before: (folder) => {
      write(folder, { "run.sh": "1\n" });
      fs.chmodSync(path.join(folder, "run.sh"), 0o755);
      git(folder, "add", "run.sh");
      git(folder, "update-index", "--chmod=+x", "run.sh");
      git(folder, "commit", "-qm", "executable");
    },
  });
  assert.equal(start.files.get("run.sh").mode, "100755");
  assert.equal(start.files.get("plain.sh").mode, "100644");
  const copy = await copyTo("copy");
  assert.equal((await save(copy, "one")).tree, start.tree);
  if (IS_WINDOWS) return;
  fs.chmodSync(path.join(copy, "plain.sh"), 0o755);
  assert.deepEqual(compareTrees(start.files, (await save(copy, "one")).files).map((change) => [change.old.mode, change.new.mode]), [["100644", "100755"]]);
});

test("very long paths can be saved and copied", async (t) => {
  const long = Array.from({ length: 9 }, (_, index) => `${index}`.repeat(28)).join("/") + "/file.txt";
  const { project, start, copyTo, save } = await newRun(t, { "a.txt": "1\n" }, {
    before: (folder) => git(folder, "config", "core.longpaths", "true"), uncommitted: { [long]: "far down\n" },
  });
  assert.ok(start.files.has(long));
  const copy = await copyTo("copy");
  assert.deepEqual(listing(copy), listing(project));
  assert.equal((await save(copy, "one")).tree, start.tree);
});

test("two names of which a disk could keep only one are found in files and folders", () => {
  assert.equal(findCaseClash(["a/b.txt", "a/c.txt", "ab"]), undefined);
  assert.deepEqual(findCaseClash(["a/b.txt", "a/B.txt"]), ["a/b.txt", "a/B.txt"]);
  assert.deepEqual(findCaseClash(["src/a", "SRC/b"]), ["src", "SRC"]);
  assert.deepEqual(findCaseClash(["\u00e4", "a\u0308"]), ["\u00e4", "a\u0308"], "two ways to write the same letter");
});

test("random edits are saved and written back exactly", async (t) => {
  const { repo, start, copyTo, save } = await newRun(t, { "a.txt": "1\n", "b/c.txt": "2\n", "b/d.txt": "3\n", "e": "4\n" });
  const names = ["a.txt", "b/c.txt", "b/d.txt", "e", "e/f", "b", "g h.txt", "日本/ü.txt", "x/y/z"];
  const mirror = await copyTo("mirror");
  let from = start.files, changes = 0;
  const work = await copyTo("work");
  await forRounds(12, async (random) => {
    for (let step = random.int(4); step >= 0; step -= 1) {
      const name = random.pick(names);
      const target = path.join(work, name);
      const parent = path.dirname(target);
      if (random.chance(0.35)) { fs.rmSync(target, { recursive: true, force: true }); continue; }
      if (fs.existsSync(parent) && !fs.statSync(parent).isDirectory()) fs.rmSync(parent);
      fs.rmSync(target, { recursive: true, force: true });
      write(work, { [name]: Buffer.from(Array.from({ length: random.int(40) }, () => random.pick([0, 10, 13, 65, 200, 255]))) });
    }
    const saved = await save(work, "random");
    changes += compareTrees(from, saved.files).length;
    await writeCopy(repo, { folder: mirror, from, to: saved.files });
    from = saved.files;
    assert.deepEqual(listing(mirror), listing(work));
  });
  if (!process.env.FUZZ_ROUNDS) assert.ok(changes > 12, `only ${changes} changes were tried`);
});

test("content that is missing is an error, and the next file can still be read", async (t) => {
  const { repo, start } = await newRun(t, { "a.txt": "1\n", "big.bin": Buffer.alloc(3_000_000, 7) });
  const contents = openContents(repo);
  t.after(() => contents.close());
  await assert.rejects(contents.read("0".repeat(39) + "1"), refusal("missing"));
  assert.equal((await contents.read(start.files.get("a.txt").hash)).toString(), "1\n");
  assert.ok((await contents.read(start.files.get("big.bin").hash)).equals(Buffer.alloc(3_000_000, 7)));
  await contents.close();
  await assert.rejects(contents.read(start.files.get("a.txt").hash), refusal("git"));
});

test("git is new enough here, and a long list of names is cut", async () => {
  await requireGit();
  assert.equal(someOf(["a", "b"]), "a, b");
  assert.equal(someOf(["a", "b", "c"], 2), "a, b and 1 more");
});
