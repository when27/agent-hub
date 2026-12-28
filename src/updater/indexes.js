import fs from "node:fs";
import { join } from "node:path";
import { checkPath } from "./transaction.js";
import { DatabaseSync } from "node:sqlite";
import { EMBEDDING_CHUNK_VERSION } from "../embedding-chunk-version.js";

// Additive metadata migrations only. Content rebuilds remain in project_index,
// which owns path validation, model opt-in and the large-project approval gate.
const steps = [{ version: 1, defaults: { allow_large: "0" } }];
function open(path, readOnly) {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) checkPath(path + suffix);
  if (!fs.existsSync(path)) throw new Error("Missing index.");
  const db = new DatabaseSync(path, { readOnly });
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000");
  return db;
}
function change(item, undo, preview) {
  const db = open(item.file, preview);
  try {
    if (!preview) db.exec("BEGIN IMMEDIATE");
    for (const [key, value] of Object.entries(item.add)) {
      const row = db.prepare("SELECT value FROM meta WHERE key=?").get(key);
      if (row && row.value !== value)
        throw new Error("Index settings changed since migration. Existing approval preserved.");
      if (!preview) {
        if (undo) db.prepare("DELETE FROM meta WHERE key=? AND value=?").run(key, value);
        else db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)").run(key, value);
      }
    }
    if (!preview) db.exec("COMMIT");
  } finally {
    db.close();
  }
}
export function undoIndex(item, preview) {
  change(item, true, preview);
}
export function planIndexes(ctx) {
  const base = join(ctx.stateBase, "local", "indexes");
  if (!fs.existsSync(base)) {
    ctx.report("indexes", "No saved indexes");
    return;
  }
  checkPath(join(base, "probe"));
  for (const folder of fs.readdirSync(base).filter((x) => /^[a-f0-9]{32}$/.test(x))) {
    const file = join(base, folder, "index.sqlite");
    if (!fs.existsSync(file)) continue;
    let db;
    try {
      db = open(file, true);
      const meta = new Map(
        db
          .prepare("SELECT key,value FROM meta")
          .all()
          .map((r) => [r.key, r.value]),
      );
      if (meta.get("schema_version") !== "1") {
        ctx.report("indexes", folder.slice(0, 8) + " unsupported schema, left unchanged", "warning");
        continue;
      }
      const add = {};
      for (const step of steps)
        for (const [k, v] of Object.entries(step.defaults)) if (!meta.has(k)) add[k] = v;
      if (Object.keys(add).length) {
        ctx.task("indexes", "Migrate metadata " + folder.slice(0, 8), (tx) => {
          const entry = { kind: "index", file, add };
          tx.record(entry);
          change(entry, false, false);
        });
      } else ctx.report("indexes", folder.slice(0, 8) + " metadata current");
      if (meta.get("embeddings_enabled") === "1" && !meta.get("chunk_version")?.endsWith(":" + EMBEDDING_CHUNK_VERSION))
        ctx.report("indexes", "Embedding refresh pending at next project activation");
    } catch {
      ctx.report("indexes", folder.slice(0, 8) + " unreadable or unsafe, left unchanged", "warning");
    } finally {
      db?.close();
    }
  }
}
