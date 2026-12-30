// Test plans and results, as private files of this user under run/testing/, one folder per project. Every connection of this
// hub reads them, so another agent can repeat a failure from its ID. An ID says what was tested; it never permits a run.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { writeTextFile } from "../harness-hub/protocol.js";
import { canonical } from "../locks.js";

export const RECORD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const FILE_NAME = /^(?:plan|run)_[0-9a-f]{12}\.json$/;

export function createStore({ stateDir, root, now = Date.now, maxTotalBytes = MAX_TOTAL_BYTES }) {
  const base = join(stateDir, "run", "testing");
  const place = canonical(root);
  const key = createHash("sha256").update(process.platform === "win32" ? place.toLowerCase() : place).digest("hex").slice(0, 32);
  const folder = join(base, key);

  /** Delete what is too old in every project, then the oldest until the rest fits. The newest stays: its ID was just given out. */
  function prune() {
    const records = [];
    for (const project of fs.readdirSync(base, { withFileTypes: true })) {
      if (!project.isDirectory() || !/^[0-9a-f]{32}$/.test(project.name)) continue;
      for (const name of fs.readdirSync(join(base, project.name))) {
        if (!FILE_NAME.test(name)) continue;
        const file = join(base, project.name, name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile()) records.push({ file, size: stat.size, at: stat.mtimeMs });
      }
    }
    let total = 0;
    for (const { file, size, at } of records.sort((a, b) => b.at - a.at)) {
      if (now() - at <= RECORD_MAX_AGE_MS && (total === 0 || total + size <= maxTotalBytes)) {
        total += size;
        continue;
      }
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // In use by a reader or a scanner: the next save tries again, and read() refuses a record that is too old.
      }
    }
  }

  return {
    key,

    /** Keep a plan or a run and return it with its new ID. */
    save(kind, record) {
      const saved = { ...record, id: `${kind}_${randomBytes(6).toString("hex")}`, createdAt: now() };
      writeTextFile(join(folder, `${saved.id}.json`), JSON.stringify(saved));
      prune();
      return saved;
    },

    /** The record, or an error that says what to do. An ID of another project is as unknown as one that never existed. */
    read(kind, id) {
      let record;
      if (new RegExp(`^${kind}_[0-9a-f]{12}$`).test(id)) {
        try {
          record = JSON.parse(fs.readFileSync(join(folder, `${id}.json`), "utf8"));
        } catch (error) {
          if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
        }
      }
      if (record?.id === id && now() - record.createdAt <= RECORD_MAX_AGE_MS) return record;
      throw new Error(`"${id}" is not known in this project. IDs last 24 hours and work only in the folder they were made in. ` +
        (kind === "plan" ? "Call affected_tests again." : "Call run_tests again."));
    },
  };
}
