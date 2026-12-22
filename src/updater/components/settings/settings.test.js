import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash, root } from "../../platform.js";
import { Transaction } from "../../transaction.js";
import { plan } from "./index.js";
import { formatSettings, mergeSettings } from "./merge.js";

const text = (value) => JSON.stringify(value, null, 2) + "\n";

test("a new version's changes are taken over and the user's own changes stay", () => {
  const base = { limit: 1, same: 1, gone: 1, removedByUser: 1, agents: { a: { model: "x", args: ["1"], on: true }, old: {} } };
  const mine = { limit: 5, same: 1, gone: 1, added: { b: 1 }, agents: { a: { model: "mine", args: ["1"], on: true }, own: { x: 1 }, old: {} } };
  const theirs = { limit: 1, same: 2, removedByUser: 1, fresh: [1], agents: { a: { model: "x", args: ["1", "2"], on: true }, extra: {} } };
  assert.deepEqual(mergeSettings(base, mine, theirs), {
    value: { limit: 5, same: 2, fresh: [1], added: { b: 1 }, agents: { a: { model: "mine", args: ["1", "2"], on: true }, extra: {}, own: { x: 1 } } },
    taken: ["same", "fresh", "agents.a.args", "agents.extra", "agents.old", "gone"],
    conflicts: [],
  });
});

test("the user's value stays when both changed a setting", () => {
  for (const [base, mine, theirs, value, conflicts] of [
    [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 2 }, ["a"]],
    [{ a: 1 }, { a: 2 }, { a: 2 }, { a: 2 }, []],
    [{ a: 1 }, {}, { a: 3 }, {}, ["a"]],
    [{ a: 1 }, { a: 2 }, {}, { a: 2 }, ["a"]],
    [{}, { a: { x: 1, y: 1 } }, { a: { x: 2, z: 1 } }, { a: { x: 1, z: 1, y: 1 } }, ["a.x"]],
    [{ a: [1] }, { a: [1, 2] }, { a: [1, 3] }, { a: [1, 2] }, ["a"]],
    [{ a: { b: 1 } }, { a: null }, { a: { b: 2 } }, { a: null }, ["a"]],
  ]) {
    const merged = mergeSettings(base, mine, theirs);
    assert.deepEqual([merged.value, merged.conflicts], [value, conflicts], JSON.stringify([base, mine, theirs]));
  }
});

test("a setting named __proto__ stays a setting", () => {
  const mine = JSON.parse('{"a":1,"__proto__":{"polluted":true}}');
  const { value } = mergeSettings({ a: 1 }, mine, { a: 2 });
  assert.equal(formatSettings(value), '{ "a": 2, "__proto__": { "polluted": true } }\n');
  assert.equal({}.polluted, undefined);
});

test("joining random settings never loses or invents a change", () => {
  let seed = 20261221;
  const random = (count) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % count;
  };
  const make = (depth) => Object.fromEntries(["a", "b", "c"].filter(() => random(3))
    .map((key) => [key, depth && random(2) ? make(depth - 1) : [random(3), [random(2)], null][random(3)]]));
  for (let round = 0; round < 3000; round += 1) {
    const [base, mine, theirs] = [make(2), make(2), make(2)];
    const hint = `round ${round}: ${JSON.stringify([base, mine, theirs])}`;
    assert.deepEqual(mergeSettings(base, base, theirs).value, theirs, hint);
    assert.deepEqual(mergeSettings(base, mine, base), { value: mine, taken: [], conflicts: [] }, hint);
    const { value } = mergeSettings(base, mine, theirs);
    assert.deepEqual(JSON.parse(formatSettings(value)), value, hint);
    assert.deepEqual(mergeSettings(theirs, value, theirs).value, value, hint);
  }
});

test("the shipped settings keep their one-line lists", () => {
  const shipped = JSON.parse(fs.readFileSync(join(root, "agents.config.json"), "utf8"));
  const lines = formatSettings(shipped).split("\n");
  assert.deepEqual(JSON.parse(lines.join("\n")), shipped);
  assert.ok(lines.includes(`  "helperTools": [${shipped.helperTools.map((name) => JSON.stringify(name)).join(", ")}],`));
  for (const line of lines) assert.ok(line.length <= 111 || line.includes("[") || !line.includes("{"), line);
});

function fixture(t, { mine, theirs = null, base = null, shipped = theirs ?? mine, isPackage = true }) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub-settings-")));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const files = {
    mine: join(folder, "agents.config.json"), theirs: join(folder, "agents.config.json.new"),
    base: join(folder, "local", "settings", "shipped.json"), copy: join(folder, "local", "settings", "before-update.json"),
  };
  fs.mkdirSync(join(folder, "local", "settings"), { recursive: true });
  for (const [name, content] of Object.entries({ mine, theirs, base })) if (content !== null) fs.writeFileSync(files[name], content);
  if (isPackage) fs.writeFileSync(join(folder, ".agent-hub-package.json"), JSON.stringify({ files: { "agents.config.json": hash(shipped) } }));
  const contents = () => Object.fromEntries(Object.entries(files).map(([name, file]) => [name, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null]));
  const prepare = () => {
    const [tasks, reports] = [[], []];
    plan({ root: folder, task: (id, label, apply) => tasks.push(apply), report: (id, message, status) => reports.push(`${status}: ${message}`) });
    const tx = new Transaction(join(folder, "manager"));
    fs.mkdirSync(tx.dir, { recursive: true });
    return { reports, tx, planned: tasks.length, apply: () => { for (const call of tasks) call(tx); } };
  };
  const update = async () => {
    const run = prepare();
    run.apply();
    return { reports: run.reports, tx: run.tx, planned: run.planned };
  };
  return { contents, update, prepare, files, folder };
}

const V1 = text({ limit: 1, agents: { a: { args: ["1"] } } });
const V2 = text({ limit: 2, agents: { a: { args: ["1"] }, b: {} } });
const EDITED = text({ limit: 1, theme: "mine", agents: { a: { args: ["1"] } } });

test("a file that is in use for a moment is still removed", async (t) => {
  const { contents, update } = fixture(t, { mine: EDITED, theirs: V2, base: V1 });
  const remove = fs.unlinkSync;
  let refusals = 2;
  t.mock.method(fs, "unlinkSync", (file) => {
    if (file.endsWith(".new") && refusals-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return remove(file);
  });
  await update();
  assert.equal(refusals, -1);
  assert.equal(contents().theirs, null);
});

test("an edited file gets the new settings, and the update can be taken back", async (t) => {
  const before = { mine: EDITED, theirs: V2, base: V1, copy: null };
  const { contents, update } = fixture(t, before);
  const { reports, tx } = await update();
  const joined = { limit: 2, agents: { a: { args: ["1"] }, b: {} }, theme: "mine" };
  assert.deepEqual(reports, []);
  assert.deepEqual(contents(), { mine: formatSettings(joined), theirs: null, base: V2, copy: EDITED });
  assert.equal((await update()).planned, 0, "a second run has nothing to do");
  await tx.rollback();
  assert.deepEqual(contents(), before);
});

test("settings that both changed are named and stay the user's", async (t) => {
  const mine = text({ limit: 9, agents: { a: { args: ["1"] } } });
  const { contents, update } = fixture(t, { mine, theirs: V2, base: V1 });
  assert.deepEqual((await update()).reports, ["warning: You and the new version both changed limit. Your values were kept."]);
  assert.deepEqual(JSON.parse(contents().mine), { limit: 9, agents: { a: { args: ["1"] }, b: {} } });
});

test("an unchanged file is remembered as the shipped one", async (t) => {
  const { contents, update } = fixture(t, { mine: V2, base: V1 });
  await update();
  assert.deepEqual(contents(), { mine: V2, theirs: null, base: V2, copy: null });
});

test("a linked settings file is left to the user and does not stop the update", async (t) => {
  const { contents, update, files } = fixture(t, { mine: EDITED, theirs: V2, base: V1 });
  const target = join(files.mine, "..", "dotfiles.json");
  fs.renameSync(files.mine, target);
  try {
    fs.linkSync(target, files.mine);
  } catch {
    return t.skip("links are not allowed here");
  }
  const { reports, planned } = await update();
  assert.match(reports.join("\n"), /^warning: .*is a link.*Compare agents\.config\.json with agents\.config\.json\.new/);
  assert.equal(planned, 0);
  assert.equal(contents().mine, EDITED);
  fs.rmSync(files.theirs);
  assert.deepEqual((await update()).reports, [], "nothing to compare");
});

test("without the older shipped file the user compares once, and the next update joins", async (t) => {
  const { contents, update } = fixture(t, { mine: EDITED, theirs: V2 });
  assert.match((await update()).reports[0], /^warning: .*needed once\. Compare agents\.config\.json with agents\.config\.json\.new/);
  const after = { mine: EDITED, theirs: V2, base: V2, copy: null };
  assert.deepEqual(contents(), after);
  assert.deepEqual([(await update()).planned, contents()], [0, after], "the file to compare with is not thrown away");
});

test("nothing is written for a checkout, damaged JSON or an old file beside it", async (t) => {
  for (const [name, setup, warns] of [
    ["checkout", { mine: EDITED, theirs: V2, base: V1, isPackage: false }, false],
    ["old .new file", { mine: EDITED, theirs: V2, base: V1, shipped: "another version" }, false],
    ["no .new file", { mine: EDITED, base: V1, shipped: V2 }, false],
    ["damaged settings", { mine: '{"secret-value"', theirs: V2, base: V1 }, true],
    ["damaged copy", { mine: EDITED, theirs: V2, base: "{" }, true],
  ]) {
    const { contents, update } = fixture(t, setup);
    const before = contents();
    const { reports, planned } = await update();
    assert.deepEqual([planned, contents()], [0, before], name);
    assert.equal(reports.length, warns ? 1 : 0, name);
    assert.doesNotMatch(reports.join(), /secret-value/, name);
  }
});

test("keys named __proto__, constructor and prototype cannot change Object.prototype", () => {
  const before = Object.getOwnPropertyNames(Object.prototype).sort();
  const base = JSON.parse('{"a":1}');
  const mine = JSON.parse(
    '{"a":1,"__proto__":{"polluted":true,"mine":1},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true}}',
  );
  const theirs = JSON.parse('{"a":2,"__proto__":{"fromVersion":true},"constructor":{"other":1}}');
  const { value } = mergeSettings(base, mine, theirs);
  assert.equal(({}).polluted, undefined);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(value, "__proto__").value, { polluted: true, mine: 1, fromVersion: true });
  assert.deepEqual(Object.getOwnPropertyDescriptor(value, "constructor").value, { prototype: { polluted: true }, other: 1 });
  assert.deepEqual(Object.getOwnPropertyDescriptor(value, "prototype").value, { polluted: true });
  assert.deepEqual(JSON.parse(formatSettings(value)), value);
  assert.equal(({}).polluted, undefined);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before);
});

test("formatSettings keeps lines up to 110 characters on one line and wraps longer ones", () => {
  assert.equal(formatSettings(null), "null\n");
  assert.equal(formatSettings("text"), '"text"\n');
  assert.equal(formatSettings(5), "5\n");
  assert.equal(formatSettings([]), "[]\n");
  assert.equal(formatSettings({}), "{}\n");
  assert.equal(formatSettings([null]), "[null]\n");
  const fitted = { a: "x".repeat(99) };
  assert.equal(formatSettings(fitted), `{ "a": "${"x".repeat(99)}" }\n`);
  assert.equal(formatSettings(fitted).trimEnd().length, 110);
  assert.equal(formatSettings({ a: "x".repeat(100) }), `{\n  "a": "${"x".repeat(100)}"\n}\n`);
  assert.equal(formatSettings({ k: { b: "x".repeat(91) } }), `{\n  "k": { "b": "${"x".repeat(91)}" }\n}\n`);
  assert.equal(formatSettings({ k: { b: "x".repeat(92) } }), `{\n  "k": {\n    "b": "${"x".repeat(92)}"\n  }\n}\n`);
  const flatList = [1, "x".repeat(120), null];
  assert.equal(formatSettings(flatList), `[1, "${"x".repeat(120)}", null]\n`);
  const nestedList = [1, { b: "x".repeat(120) }];
  assert.equal(formatSettings(nestedList), `[\n  1,\n  {\n    "b": "${"x".repeat(120)}"\n  }\n]\n`);
});

test("missing, empty, BOM and CRLF settings files are handled without damage", async (t) => {
  {
    const { contents, update } = fixture(t, { mine: null, theirs: V2, base: V1 });
    const { reports, planned } = await update();
    assert.deepEqual([reports, planned], [[], 0]);
    assert.deepEqual(contents(), { mine: null, theirs: V2, base: V1, copy: null });
  }
  {
    const { contents, update } = fixture(t, { mine: "", theirs: V2, base: V1 });
    const { reports, planned } = await update();
    assert.equal(planned, 0);
    assert.match(reports.join("\n"), /^warning: .*not valid JSON.*Compare agents\.config\.json with agents\.config\.json\.new/);
    assert.deepEqual(contents(), { mine: "", theirs: V2, base: V1, copy: null });
  }
  {
    const bom = "\uFEFF" + EDITED;
    const { contents, update } = fixture(t, { mine: bom, theirs: V2, base: V1 });
    const { reports, planned } = await update();
    assert.equal(planned, 0);
    assert.match(reports.join("\n"), /^warning: .*not valid JSON/);
    assert.deepEqual(contents(), { mine: bom, theirs: V2, base: V1, copy: null });
  }
  {
    const crlf = EDITED.replaceAll("\n", "\r\n");
    const { contents, update } = fixture(t, { mine: crlf, theirs: V2, base: V1 });
    const { reports, planned } = await update();
    assert.deepEqual(reports, []);
    assert.equal(planned, 1);
    const joined = { limit: 2, agents: { a: { args: ["1"] }, b: {} }, theme: "mine" };
    assert.deepEqual(contents(), { mine: formatSettings(joined), theirs: null, base: V2, copy: crlf });
  }
});

test("a folder at the settings path is left untouched and reported", async (t) => {
  const { update, files } = fixture(t, { mine: null, theirs: V2, base: V1 });
  fs.mkdirSync(files.mine);
  const { reports, planned } = await update();
  assert.equal(planned, 0);
  assert.match(reports.join("\n"), /^warning: .*a settings file is a link or cannot be read\. Compare agents\.config\.json with agents\.config\.json\.new/);
  assert.equal(fs.statSync(files.mine).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(files.mine), []);
  assert.equal(fs.readFileSync(files.theirs, "utf8"), V2);
  assert.equal(fs.readFileSync(files.base, "utf8"), V1);
  assert.equal(fs.existsSync(files.copy), false);
});

test("a symbolic link at the settings path is left untouched and reported", async (t) => {
  const { contents, update, files, folder } = fixture(t, { mine: null, theirs: V2, base: V1 });
  const target = join(folder, "dotfiles", "agents.config.json");
  fs.mkdirSync(join(folder, "dotfiles"));
  fs.writeFileSync(target, EDITED);
  try {
    fs.symlinkSync(target, files.mine, "file");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS", "UNKNOWN"].includes(error.code)) {
      return t.skip("this system does not allow creating symbolic links for the test: " + error.code);
    }
    throw error;
  }
  const { reports, planned } = await update();
  assert.equal(planned, 0);
  assert.match(reports.join("\n"), /^warning: .*is a link or cannot be read/);
  assert.equal(fs.lstatSync(files.mine).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, "utf8"), EDITED);
  assert.deepEqual(contents(), { mine: EDITED, theirs: V2, base: V1, copy: null });
});

test("a read-only settings file is never half written and rollback restores it", async (t) => {
  const before = { mine: EDITED, theirs: V2, base: V1, copy: null };
  const finished = formatSettings(mergeSettings(JSON.parse(V1), JSON.parse(EDITED), JSON.parse(V2)).value);
  const { contents, prepare, files, folder } = fixture(t, before);
  fs.chmodSync(files.mine, 0o444);
  let run;
  let error = null;
  try {
    run = prepare();
    run.apply();
  } catch (caught) {
    error = caught;
  }
  const after = contents();
  try {
    assert.ok(after.mine === EDITED || after.mine === finished, "the settings file must be old or finished, not partial");
    if (error) {
      assert.match(String(error.code), /^(EPERM|EACCES|EBUSY)$/);
      assert.equal(after.mine, EDITED);
    } else {
      assert.equal(after.mine, finished);
    }
    assert.deepEqual(strayTempFiles(folder), []);
  } finally {
    if (fs.existsSync(files.mine)) fs.chmodSync(files.mine, 0o666);
  }
  if (error && run && fs.existsSync(run.tx.path)) await new Transaction(run.tx.dir).load().rollback();
  if (!error) await run.tx.rollback();
  assert.deepEqual(contents(), before);
});

function strayTempFiles(folder) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".tmp")) found.push(full);
    }
  };
  walk(folder);
  return found;
}

function injectWriteFailures(t) {
  const original = {
    openSync: fs.openSync,
    writeFileSync: fs.writeFileSync,
    fsyncSync: fs.fsyncSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
  };
  let failure = null;
  const tempPaths = new Map();
  const failIf = (operation, args, path) => {
    if (!failure || failure.operation !== operation || !failure.matches(args, path)) return;
    if (failure.skip > 0) {
      failure.skip -= 1;
      return;
    }
    const current = failure;
    failure = null;
    throw Object.assign(new Error(`injected ${current.operation} failure`), { code: "EIO" });
  };
  t.mock.method(fs, "openSync", (...args) => {
    failIf("openSync", args, args[0]);
    const fd = original.openSync(...args);
    tempPaths.set(fd, args[0]);
    return fd;
  });
  t.mock.method(fs, "writeFileSync", (...args) => {
    failIf("writeFileSync", args, typeof args[0] === "number" ? tempPaths.get(args[0]) : args[0]);
    return original.writeFileSync(...args);
  });
  t.mock.method(fs, "fsyncSync", (...args) => {
    failIf("fsyncSync", args, tempPaths.get(args[0]));
    return original.fsyncSync(...args);
  });
  t.mock.method(fs, "renameSync", (...args) => {
    failIf("renameSync", args, args[0]);
    return original.renameSync(...args);
  });
  t.mock.method(fs, "unlinkSync", (...args) => {
    failIf("unlinkSync", args, args[0]);
    return original.unlinkSync(...args);
  });
  return { failAt: (operation, matches, skip = 0) => { failure = { operation, matches, skip }; } };
}

const tempFor = (target) => (_args, path) =>
  typeof path === "string" && path.startsWith(target + ".") && path.endsWith(".tmp") && path.length === target.length + 41;
const exactPath = (target) => (_args, path) => path === target;

test("a failed write at any step keeps complete files and rollback restores the old ones", async (t) => {
  const before = { mine: EDITED, theirs: V2, base: V1, copy: null };
  const finished = formatSettings(mergeSettings(JSON.parse(V1), JSON.parse(EDITED), JSON.parse(V2)).value);
  const { failAt } = injectWriteFailures(t);
  const writes = [
    { name: "copy", target: "copy", after: EDITED },
    { name: "settings", target: "mine", after: finished },
    { name: "shipped", target: "base", after: V2 },
    { name: "remove new", target: "theirs", after: null },
  ];
  const operations = ["openSync", "writeFileSync", "fsyncSync", "renameSync"];
  const checkFailure = async ({ contents, prepare, files, folder }, name, arm) => {
    const run = prepare();
    const plannedReports = [...run.reports];
    arm(run, files);
    let error = null;
    try {
      run.apply();
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, `${name}: the injected failure must be reported`);
    assert.match(error.message, /^injected /, name);
    const after = contents();
    assert.ok([EDITED, finished].includes(after.mine), `${name}: settings file is not complete`);
    assert.ok([V1, V2].includes(after.base), `${name}: shipped file is not complete`);
    assert.ok([V2, null].includes(after.theirs), `${name}: new file is not complete`);
    assert.ok([null, EDITED].includes(after.copy), `${name}: backup file is not complete`);
    assert.deepEqual(strayTempFiles(folder), [], `${name}: temporary files left behind`);
    assert.deepEqual(run.reports, plannedReports, `${name}: unexpected report`);
    if (fs.existsSync(run.tx.path)) await new Transaction(run.tx.dir).load().rollback();
    assert.deepEqual(contents(), before, `${name}: rollback must restore the old files`);
  };
  for (const [index, write] of writes.entries()) {
    const setup = fixture(t, before);
    // Each write saves the journal first; cover every low-level step of that save on the first
    // write, and the final rename before each later write.
    for (const operation of index === 0 ? operations : ["renameSync"]) {
      await checkFailure(setup, `journal ${write.name} ${operation}`, (run) => failAt(operation, tempFor(run.tx.path), index));
    }
    if (write.after === null) {
      await checkFailure(setup, `remove ${write.name}`, (_run, files) => failAt("unlinkSync", exactPath(files.theirs)));
      continue;
    }
    // Cover every low-level step of the target write on the settings file itself; the backup and
    // shipped file only need the final rename to prove that a failure at those steps is safe.
    for (const operation of write.target === "mine" ? operations : ["renameSync"]) {
      await checkFailure(setup, `${write.name} ${operation}`, (_run, files) => failAt(operation, tempFor(files[write.target])));
    }
  }
});

test("a failed write while remembering the shipped file keeps the user's file and the warning", async (t) => {
  const before = { mine: EDITED, theirs: V2, base: null, copy: null };
  const { failAt } = injectWriteFailures(t);
  const operations = ["openSync", "writeFileSync", "fsyncSync", "renameSync"];
  for (const operation of operations) {
    for (const journal of [true, false]) {
      const name = `${journal ? "journal" : "shipped"} ${operation}`;
      const { contents, prepare, files, folder } = fixture(t, before);
      const run = prepare();
      assert.equal(run.reports.length, 1, name);
      assert.match(run.reports[0], /^warning: .*needed once/, name);
      failAt(operation, tempFor(journal ? run.tx.path : files.base));
      let error = null;
      try {
        run.apply();
      } catch (caught) {
        error = caught;
      }
      assert.ok(error, `${name}: the injected failure must be reported`);
      assert.equal(run.reports.length, 1, `${name}: the warning is still there`);
      assert.deepEqual(contents(), before, `${name}: the settings file and the base file are unchanged`);
      assert.deepEqual(strayTempFiles(folder), [], name);
      if (fs.existsSync(run.tx.path)) await new Transaction(run.tx.dir).load().rollback();
      assert.deepEqual(contents(), before, `${name}: rollback changes nothing`);
    }
  }
});
