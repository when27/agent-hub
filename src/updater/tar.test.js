import test from "node:test";
import assert from "node:assert/strict";
import { buildTar, readFlatTar } from "./tar.js";

function file(name, text, mode = 0o644) {
  return { name, mode, type: "0", data: Buffer.from(text, "utf8") };
}

test("buildTar and readFlatTar round-trip flat archives", () => {
  const tar = buildTar([
    file("a.txt", "alpha"),
    file("b.bin", Buffer.from([0, 1, 2, 3]).toString("latin1"), 0o755),
  ], 1700000000);
  const files = readFlatTar(tar, ["a.txt", "b.bin"]);
  assert.deepEqual([...files.keys()], ["a.txt", "b.bin"]);
  assert.equal(files.get("a.txt").toString("utf8"), "alpha");
  assert.equal(files.get("b.bin").toString("utf8"), Buffer.from([0, 1, 2, 3]).toString("latin1"));
  assert.equal(readFlatTar(buildTar([]), ["a.txt"]).size, 0, "an empty archive is allowed");
});

test("readFlatTar refuses unexpected entries, duplicates and damaged archives", () => {
  const allowed = ["a.txt", "b.txt"];
  assert.throws(
    () => readFlatTar(buildTar([file("a.txt", "x"), file("other.txt", "y")]), allowed),
    /unexpected entry/,
  );
  assert.throws(
    () => readFlatTar(buildTar([file("a.txt", "x"), file("a.txt", "y")]), allowed),
    /unexpected entry/,
  );
  assert.throws(
    () => readFlatTar(buildTar([file("../a.txt", "x")]), allowed),
    /unexpected entry/,
  );
  assert.throws(
    () => readFlatTar(buildTar([{ name: "a.txt", mode: 0o644, type: "5", data: Buffer.alloc(0) }]), allowed),
    /unexpected entry/,
    "a folder entry is refused",
  );
  assert.throws(
    () => readFlatTar(buildTar([{ name: "a.txt", mode: 0o777, type: "2", data: Buffer.from("target") }]), allowed),
    /unexpected entry/,
    "a symbolic link entry is refused",
  );
  assert.throws(
    () => readFlatTar(Buffer.from("not a tar archive"), allowed),
    /damaged/,
  );
  const valid = buildTar([file("a.txt", "x")]);
  const corrupted = Buffer.from(valid);
  corrupted[0] ^= 0xff;
  assert.throws(() => readFlatTar(corrupted, allowed), /damaged/);
  const truncated = valid.subarray(0, 600);
  assert.throws(() => readFlatTar(truncated, allowed), /damaged/);
  const sizeLie = Buffer.from(buildTar([file("a.txt", "x")]));
  sizeLie.write("77777777777", 124, 12, "ascii");
  // Repair the header checksum after changing the size field.
  let sum = 0;
  for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 0x20 : sizeLie[index];
  sizeLie.write(sum.toString(8).padStart(6, "0").slice(-6) + "\0 ", 148, 8, "ascii");
  assert.throws(() => readFlatTar(sizeLie, allowed), /damaged/);
});
