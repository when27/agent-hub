// Fetches a portable preset over https with limits on addresses, redirects, size and time.
// Messages name the host only: a link may carry a secret in its query string.
import { BlockList, isIP } from "node:net";
import { readLimitedBody } from "../limited-body.js";
import { MAX_PORTABLE_PRESET_BYTES } from "./portable.js";

const MAX_URL_CHARS = 2000;
const MAX_REDIRECTS = 3;

class PresetLinkError extends Error {}

// This computer and private networks. IPv4 rules also match IPv4 addresses written as ::ffff:a.b.c.d.
const privateAddresses = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) {
  privateAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10]]) privateAddresses.addSubnet(network, prefix, "ipv6");

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, "").replace(/^\[(.*)\]$/, "$1");
  const family = isIP(host);
  if (family) return privateAddresses.check(host, family === 4 ? "ipv4" : "ipv6");
  return /(?:^|\.)(?:localhost|local)$/.test(host);
}

function checkedUrl(text, base) {
  if (String(text).length > MAX_URL_CHARS) throw new PresetLinkError(`Preset link is too long; maximum length is ${MAX_URL_CHARS} characters.`);
  if (!URL.canParse(text, base)) throw new PresetLinkError("Preset link is not a valid address.");
  const url = new URL(text, base);
  if (url.protocol !== "https:") throw new PresetLinkError("Preset links must use https.");
  if (url.username || url.password) throw new PresetLinkError(`Preset link to ${url.hostname} must not include a user name or password.`);
  if (isPrivateHost(url.hostname)) throw new PresetLinkError(`Preset link host ${url.hostname} is this computer or a private network and is not allowed.`);
  return url;
}

async function readText(response, host) {
  const bytes = await readLimitedBody(response, MAX_PORTABLE_PRESET_BYTES).catch((error) => {
    throw error instanceof RangeError ? new PresetLinkError(`Preset from ${host} is too large; maximum size is ${MAX_PORTABLE_PRESET_BYTES} bytes.`) : error;
  });
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PresetLinkError(`Preset from ${host} is not valid UTF-8 text.`);
  }
  if (text.trimStart().startsWith("<")) throw new PresetLinkError(`Preset host ${host} returned an HTML page; a link to the raw file is needed.`);
  return text;
}

/** The text behind an https link. One time limit covers all redirects and the download. */
export async function fetchPresetText(link, { fetch = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  let url = checkedUrl(link);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  const timeout = new Promise((_, reject) => {
    stop.signal.addEventListener("abort", () => reject(new PresetLinkError(`Fetching preset from ${url.hostname} timed out after ${timeoutMs} ms.`)));
  });
  try {
    return await Promise.race([timeout, (async () => {
      for (let redirects = 0; ; redirects += 1) {
        const response = await fetch(url.href, { redirect: "manual", headers: { "User-Agent": "agent-hub" }, signal: stop.signal });
        if (response.status === 200) return await readText(response, url.hostname);
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
          throw new PresetLinkError(`Preset host ${url.hostname} answered with status ${response.status}; expected 200.`);
        }
        if (redirects >= MAX_REDIRECTS) {
          throw new PresetLinkError(`Too many redirects while fetching preset from ${url.hostname} (maximum ${MAX_REDIRECTS}).`);
        }
        url = checkedUrl(location, url);
      }
    })()]);
  } catch (error) {
    if (error instanceof PresetLinkError) throw error;
    // Network errors can contain the whole address.
    throw new Error(`Could not fetch preset from ${url.hostname}: the connection failed.`);
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}
