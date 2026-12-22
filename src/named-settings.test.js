import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConnections, saveConnection } from "./connections/store.js";
import { readRemotes, saveRemote } from "./remotes/store.js";
import { readTriggers, saveTrigger } from "./triggers/store.js";

const KINDS = [
  { kind: "connections", title: "Connections", read: readConnections, save: saveConnection, entry: { url: "https://example.com/a" } },
  { kind: "remotes", title: "Remotes", read: readRemotes, save: saveRemote, entry: { ssh: "me@box", folder: "/home/me" } },
  { kind: "triggers", title: "Triggers", read: readTriggers, save: saveTrigger, entry: { enabled: true, when: { schedule: "every 5m" }, task: "Look." } },
];

function settingsFolder(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "agent-hub-named-settings-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  mkdirSync(join(stateDir, "local"));
  return stateDir;
}

for (const { kind, title, read, save, entry } of KINDS) {
  test(`${kind}: a file saved with a byte order mark is read and can be changed`, async (t) => {
    const stateDir = settingsFolder(t);
    const file = join(stateDir, "local", `${kind}.json`);
    writeFileSync(file, `\ufeff${JSON.stringify({ version: 1, [kind]: { first: entry } })}`);
    assert.deepEqual(read(stateDir), { [kind]: { first: entry }, problems: [] });
    await save(stateDir, "second", entry);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))[kind]), ["first", "second"]);
  });

  test(`${kind}: an unknown setting is named without control characters and the file is left alone`, async (t) => {
    const stateDir = settingsFolder(t);
    const file = join(stateDir, "local", `${kind}.json`);
    const text = JSON.stringify({ version: 1, [kind]: { first: entry }, "ex\u001btra": 1 });
    writeFileSync(file, text);
    const problem = `${title} settings file has an unknown top-level setting "ex tra".`;
    assert.deepEqual(read(stateDir), { [kind]: {}, problems: [problem] });
    await assert.rejects(save(stateDir, "second", entry), { message: `${title} settings file is broken; nothing was saved. ${problem}` });
    assert.equal(readFileSync(file, "utf8"), text);
  });
}
