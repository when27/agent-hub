import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FormatError, bufferReader } from "../reader.js";
import { sqliteParser } from "./sqlite.js";

function withDatabase(setup, check) {
  const folder = mkdtempSync(join(tmpdir(), "hub-sqlite-"));
  const path = join(folder, "test.db");
  const db = new DatabaseSync(path);
  try {
    setup(db, path);
    db.close();
    const bytes = readFileSync(path);
    check(bytes, path);
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(folder, { recursive: true, force: true });
  }
}

const normalize = (sql) => sql.replace(/\s+/g, " ").trim();

function inspect(bytes, options = { offset: 0, limit: 200 }) {
  return sqliteParser.inspect(bufferReader(bytes), { name: "test.db", ...options });
}

test("reads header fields, schema entries and row counts from a real database", () => {
  let expectedUsers;
  let expectedSchema;
  withDatabase((db) => {
    db.exec("PRAGMA page_size = 512;");
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);");
    db.exec("CREATE INDEX users_name ON users (name);");
    db.exec("CREATE VIEW user_names AS SELECT name FROM users;");
    db.exec("CREATE TRIGGER users_ai AFTER INSERT ON users BEGIN SELECT 1; END;");
    db.exec("INSERT INTO users (name) VALUES ('Ada'), ('Grace'), ('Linus');");
    db.exec("PRAGMA user_version = 7;");
    db.exec("PRAGMA application_id = 1234;");
    expectedUsers = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
    expectedSchema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY rowid").all();
  }, (bytes) => {
    const report = inspect(bytes);
    const facts = Object.fromEntries(report.facts);
    assert.equal(facts["Page size"], "512 bytes");
    assert.equal(facts["Text encoding"], "UTF-8");
    assert.equal(facts["User version"], "7");
    assert.equal(facts["Application ID"], "1234");
    assert.equal(facts["Tables"], "1");
    assert.equal(facts["Indexes"], "1");
    assert.equal(facts["Views"], "1");
    assert.equal(facts["Triggers"], "1");
    assert.deepEqual(report.lists[1].rows, [`users  ${expectedUsers} rows`]);
    const schemaRows = report.lists[0].rows;
    assert.equal(schemaRows.length, expectedSchema.length);
    for (const [index, entry] of expectedSchema.entries()) {
      assert.match(schemaRows[index], new RegExp(`^${entry.type}  ${entry.name}`));
      assert.equal(schemaRows[index].endsWith(normalize(entry.sql)), true, schemaRows[index]);
    }
  });
});

test("counts rows across a multi-level b-tree and reads a long schema record from overflow pages", () => {
  const columns = Array.from({ length: 150 }, (_, index) => `column_number_${index} TEXT`).join(", ");
  const longCreate = `CREATE TABLE wide (${columns})`;
  let expectedRows;
  withDatabase((db) => {
    db.exec("PRAGMA page_size = 512;");
    db.exec("CREATE TABLE many (value TEXT);");
    db.exec("BEGIN;");
    const insert = db.prepare("INSERT INTO many (value) VALUES (?)");
    for (let index = 0; index < 4000; index += 1) insert.run(`row ${index}`);
    db.exec("COMMIT;");
    db.exec(longCreate);
    expectedRows = db.prepare("SELECT COUNT(*) AS n FROM many").get().n;
  }, (bytes) => {
    const report = inspect(bytes);
    const tableRows = report.lists[1].rows;
    assert.equal(tableRows.some((row) => row === `many  ${expectedRows} rows`), true, tableRows.join("; "));
    const wide = report.lists[0].rows.find((row) => row.startsWith("table  wide:"));
    assert.ok(wide);
    assert.equal(wide.endsWith(normalize(longCreate)), true);
  });
});

test("shows no row count for WITHOUT ROWID tables and handles an empty database", () => {
  withDatabase((db) => {
    db.exec("PRAGMA page_size = 1024;");
    db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;");
    db.exec("INSERT INTO kv VALUES ('a', '1'), ('b', '2');");
  }, (bytes) => {
    const report = inspect(bytes);
    assert.deepEqual(report.lists[1].rows, ["kv  no row count (WITHOUT ROWID)"]);
    assert.equal(report.lists[0].rows.some((row) => row.startsWith("table  kv: CREATE TABLE kv")), true);
  });
  withDatabase((db) => {
    db.exec("PRAGMA page_size = 4096;");
    db.exec("VACUUM;");
  }, (bytes) => {
    const report = inspect(bytes);
    assert.equal(report.facts.find(([label]) => label === "Tables")[1], "0");
    assert.deepEqual(report.lists[0].rows, []);
    assert.deepEqual(report.lists[1].rows, []);
  });
});

test("notes WAL mode and detects loops and damaged files", () => {
  withDatabase((db) => {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE t (x);");
    db.exec("INSERT INTO t VALUES (1);");
  }, (bytes) => {
    const report = inspect(bytes);
    assert.equal(report.notes.some((note) => /WAL/.test(note)), true);
    assert.equal(bytes[18], 2);
  });
  const pageSize = 512;
  const fake = Buffer.alloc(pageSize * 2);
  fake.write("SQLite format 3\0", 0, "latin1");
  fake.writeUInt16BE(pageSize, 16);
  fake[18] = 1;
  fake[19] = 1;
  fake[20] = 0;
  fake.writeUInt32BE(1, 56);
  const base = 100;
  fake[base] = 0x05;
  fake.writeUInt16BE(1, base + 3);
  fake.writeUInt32BE(1, base + 8);
  fake.writeUInt16BE(120, base + 12);
  fake.writeUInt32BE(1, 120);
  assert.throws(() => inspect(fake), /loop/);
  assert.throws(() => inspect(Buffer.from("SQLite format 3\0short")), FormatError);
  withDatabase((db) => {
    db.exec("PRAGMA page_size = 1024;");
    db.exec("CREATE TABLE t (x);");
    db.exec("INSERT INTO t VALUES (1);");
  }, (bytes) => {
    assert.throws(() => inspect(bytes.subarray(0, 1100)), FormatError);
  });
});
test("rows are counted only for the tables on the requested page", () => {
  withDatabase((db) => {
    for (let table = 0; table < 30; table += 1) db.exec(`CREATE TABLE t${table} (id INTEGER)`);
  }, (bytes) => {
    const readsFor = (limit) => {
      let reads = 0;
      const reader = new Proxy(bufferReader(bytes), {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          return (...args) => {
            if (key === "u8") reads += 1;
            return value.apply(target, args);
          };
        },
      });
      assert.equal(sqliteParser.inspect(reader, { name: "a.db", offset: 0, limit }).lists[1].total, 30);
      return reads;
    };
    assert.ok(readsFor(1) + 20 < readsFor(30), `${readsFor(1)} and ${readsFor(30)} page reads`);
  });
});

test("damaged text lengths in a UTF-16 database are a FormatError or read, never a crash", () => {
  withDatabase((db) => {
    db.exec("PRAGMA encoding = 'UTF-16be'; CREATE TABLE scores (player TEXT, points INTEGER);");
  }, (bytes) => {
    assert.ok(JSON.stringify(inspect(bytes)).includes("scores"));
    let refused = 0;
    for (let at = 100; at < 4096; at += 1) {
      if (bytes[at] === 0) continue;
      const damaged = Buffer.from(bytes);
      damaged[at] ^= 1;
      try {
        inspect(damaged);
      } catch (error) {
        assert.ok(error instanceof FormatError, `byte ${at}: ${error.stack}`);
        refused += 1;
      }
    }
    assert.ok(refused > 0);
  });
});
