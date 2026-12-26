import test from "node:test";
import assert from "node:assert/strict";
import { isOwnConnection } from "./own-connection.js";

const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0
   1: 0100007F:C350 0100007F:1F91 01 00000000:00000000 00:00000000 00000000  1003        0 221 1 0 20 4 30 10 -1
   1: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1001        0 222 1 0 20 4 30 10 -1
   2: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 333 1 0 20 4 30 10 -1
`;
const SPOOFED = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0A00000A:C350 0B00000A:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 555 1 0 20 4 30 10 -1
   1: 0100007F:C350 0100007F:1F90 06 00000000:00000000 00:00000000 00000000     0        0 0 3 0
   2: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1001        0 222 1 0 20 4 30 10 -1
`;
const TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0000000000000000FFFF00000100007F:C351 0000000000000000FFFF00000100007F:1F90 01 00000000:00000000 00:00000000 00000000  1002        0 444 1 0 20 4 30 10 -1
`;

test("on Linux the account of the browser's end of the connection counts", () => {
  const readFile = (path) => {
    if (path === "/proc/net/tcp") return TCP;
    if (path === "/proc/net/tcp6") return TCP6;
    throw new Error("no such file");
  };
  const isOwn = (remotePort, uid, read = readFile) => isOwnConnection({ remotePort, localPort: 8080 }, { platform: "linux", uid, readFile: read });
  assert.deepEqual([isOwn(50000, 1001), isOwn(50000, 1000)], [true, false], "not the account of the manager's end");
  assert.deepEqual([isOwn(50001, 1002), isOwn(50001, 1001)], [true, false]);
  assert.equal(isOwn(50002, 1000), false, "not in the list, so it is already closed");
  assert.equal(isOwn(50000, 1000, () => SPOOFED), false, "neither an old connection nor one to elsewhere counts");
  assert.equal(isOwn(50000, 1000, () => TCP.replace("  1001 ", "     0 ")), true, "root, such as the relay of WSL");
  assert.equal(isOwn(50000, 1000, () => { throw new Error("no /proc"); }), true);
});

test("on macOS the browser's end is in the list of this account's connections", () => {
  const isOwn = (output) => isOwnConnection({ remotePort: 50000, localPort: 8080 }, { platform: "darwin", uid: 501, run: (args) => {
    assert.deepEqual(args, ["-nP", "-a", "-u", "501,0", "-iTCP@127.0.0.1:50000", "-Fn"]);
    return output;
  } });
  const manager = "p700\nf20\nn127.0.0.1:8080->127.0.0.1:50000\n";
  assert.equal(isOwn(`${manager}p812\nf9\nn127.0.0.1:50000->127.0.0.1:8080\n`), true);
  assert.equal(isOwn(manager), false, "only the manager's own end");
  assert.equal(isOwn(`${manager}n127.0.0.1:50000->127.0.0.1:9090\n`), false, "a connection to somewhere else");
  assert.equal(isOwn(""), false, "lsof was too slow, which another account could bring about");
});

test("on Windows other accounts cannot see the address, so nothing is asked", () => {
  assert.equal(isOwnConnection({ remotePort: 1, localPort: 2 }, { platform: "win32", run: () => assert.fail("nothing may start") }), true);
});
