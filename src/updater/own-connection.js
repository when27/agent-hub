// Whether the program at the other end of a connection on this computer belongs to the same account.
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const LSOF_TIMEOUT_MS = 10_000;
// 127.0.0.1 as the kernel writes it, alone or at the end of an IPv6 address, in either byte order.
const LOOPBACK = /^(?:0{16}(?:FFFF0{4}|0{4}FFFF))?(?:0100007F|7F000001):([0-9A-F]+)$/i;
const ESTABLISHED = "01";

function lsof(args) {
  return spawnSync("/usr/sbin/lsof", args, { encoding: "utf8", timeout: LSOF_TIMEOUT_MS }).stdout ?? "";
}

/** The account of the connection with these two ports, from the kernel's list. Undefined without a list, null when it is not in it. */
function linuxOwner(ownPort, otherPort, readFile) {
  let owner;
  for (const list of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text;
    try { text = readFile(list, "utf8"); } catch { continue; } // a computer without IPv6 has no second list
    owner = null;
    for (const line of text.split("\n").slice(1)) {
      const [, local, remote, state, , , , uid] = line.trim().split(/\s+/);
      const port = (address) => parseInt(LOOPBACK.exec(address)?.[1], 16);
      if (state === ESTABLISHED && port(local) === ownPort && port(remote) === otherPort) return Number(uid);
    }
  }
  return owner;
}

/**
 * Whether the other end belongs to this account, or to root, who can read everything anyway. Also true where nobody can say
 * and on Windows, where other accounts cannot see what this is a protection against.
 */
export function isOwnConnection({ remotePort, localPort }, { platform = process.platform, uid = process.getuid?.(), readFile = fs.readFileSync, run = lsof } = {}) {
  if (platform === "linux") {
    const owner = linuxOwner(remotePort, localPort, readFile);
    return owner === undefined || owner === uid || owner === 0;
  }
  if (platform === "darwin") {
    // The connections of the account and of root. The browser's end is there only when it is one of them.
    return run(["-nP", "-a", "-u", `${uid},0`, `-iTCP@127.0.0.1:${remotePort}`, "-Fn"]).split("\n")
      .includes(`n127.0.0.1:${remotePort}->127.0.0.1:${localPort}`);
  }
  return true;
}
