import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_HISTORY_SETTINGS,
  historyPaths,
  historySettingsError,
  readHistorySettings,
  saveHistorySettings,
} from "./settings.js";

function tempState(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-history-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("history is off by default and missing or damaged settings fall back to defaults", (t) => {
  const stateDir = tempState(t);
  assert.deepEqual(readHistorySettings(stateDir), DEFAULT_HISTORY_SETTINGS);
  assert.equal(readHistorySettings(stateDir).enabled, false);
  assert.equal(readHistorySettings(stateDir).checkpoints, true);
  mkdirSync(dirname(historyPaths(stateDir).settings), { recursive: true });
  writeFileSync(historyPaths(stateDir).settings, "{ not json", "utf8");
  assert.deepEqual(readHistorySettings(stateDir), DEFAULT_HISTORY_SETTINGS);
  writeFileSync(historyPaths(stateDir).settings, JSON.stringify({
    version: 1, enabled: "yes", checkpoints: 0, maxRuns: -5, maxMegabytes: 1e99,
  }), "utf8");
  assert.deepEqual(readHistorySettings(stateDir), DEFAULT_HISTORY_SETTINGS);
});

test("saveHistorySettings merges one change and keeps saved values", (t) => {
  const stateDir = tempState(t);
  const saved = saveHistorySettings(stateDir, { enabled: true, checkpoints: false });
  assert.deepEqual(saved, { ...DEFAULT_HISTORY_SETTINGS, enabled: true, checkpoints: false });
  const next = saveHistorySettings(stateDir, { maxRuns: 7 });
  assert.deepEqual(next, { ...DEFAULT_HISTORY_SETTINGS, enabled: true, checkpoints: false, maxRuns: 7 });
  const onDisk = JSON.parse(readFileSync(historyPaths(stateDir).settings, "utf8"));
  assert.deepEqual(onDisk, next);
  assert.equal(historyPaths(stateDir).settings, join(stateDir, "local", "history", "settings.json"));
});

test("invalid changes throw and are not written", (t) => {
  const stateDir = tempState(t);
  for (const change of [
    null, [], { enabled: "true" }, { enabled: 1 }, { checkpoints: null },
    { maxRuns: 0 }, { maxRuns: 1.5 }, { maxRuns: "10" },
    { maxMegabytes: 0 }, { maxMegabytes: NaN }, { maxMegabytes: Infinity },
    { unknown: true }, { version: 2 },
  ]) {
    assert.notEqual(historySettingsError(change), undefined, `expected invalid: ${JSON.stringify(change)}`);
    assert.throws(() => saveHistorySettings(stateDir, change));
  }
  assert.deepEqual(readHistorySettings(stateDir), DEFAULT_HISTORY_SETTINGS);
});
