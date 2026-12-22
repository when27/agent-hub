// Remote computer settings in <stateDir>/local/remotes.json.
import { isPlainObject } from "../harness-hub/protocol.js";
import { createNamedSettings } from "../named-settings.js";

export const MAX_REMOTES = 50;
export const MAX_DESCRIPTION_CHARS = 200;
export const REMOTE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
// ssh joins its arguments and gives them to a shell whose kind is unknown, so every token that
// crosses to the other side must be safe with no quoting. Nothing outside this class is allowed.
export const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._/:@=+,-]+$/;

const MAX_TOKEN_CHARS = 1024;
export const MAX_SETTINGS_BYTES = 1024 * 1024;
const TARGET_KEYS = ["ssh", "wsl", "docker"];
const ALLOWED_KEYS = {
  ssh: ["ssh", "port", "folder", "command", "description"],
  wsl: ["wsl", "folder", "command", "description"],
  docker: ["docker", "folder", "command", "description", "engine"],
};

// Short, single-line label for an error message: never echo raw control characters.
function short(value, max = 60) {
  const text = JSON.stringify(String(value));
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

export function remoteNameError(name) {
  if (typeof name !== "string" || !REMOTE_NAME_PATTERN.test(name)) {
    return "Remote name must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit.";
  }
  return undefined;
}

/** Why `value` cannot be one argument token, or undefined. `label` names the field in the message. */
export function tokenError(value, label) {
  if (typeof value !== "string" || value === "") return `${label} must be a non-empty string.`;
  if (value.length > MAX_TOKEN_CHARS) {
    return `${label} is too long; maximum length is ${MAX_TOKEN_CHARS} characters.`;
  }
  if (value.startsWith("-")) return `${label} must not start with "-".`;
  if (value.includes("..")) return `${label} must not contain "..".`;
  if (!SAFE_TOKEN_PATTERN.test(value)) {
    return `${label} may only contain letters, digits and . _ / : @ = + , - characters (no spaces, quotes, shell characters or line breaks).`;
  }
  return undefined;
}

/** Why a folder cannot be used as an absolute path token, or undefined. */
export function folderError(value, label = "folder") {
  const problem = tokenError(value, label);
  if (problem) return problem;
  if (!value.startsWith("/") && !/^[A-Za-z]:\//.test(value)) {
    return `${label} must be an absolute path such as /home/me/game or C:/work.`;
  }
  return undefined;
}

/** Why an argument already built for the other hub cannot cross the boundary, or undefined. */
export function hubArgumentError(value) {
  if (typeof value !== "string" || value === "") return "Arguments must be non-empty strings.";
  if (value.length > MAX_TOKEN_CHARS) {
    return `Argument is too long; maximum length is ${MAX_TOKEN_CHARS} characters.`;
  }
  if (!SAFE_TOKEN_PATTERN.test(value)) {
    return `Argument ${short(value)} contains characters that cannot be sent safely.`;
  }
  if (value.includes("..")) return `Argument ${short(value)} must not contain "..".`;
  // A flag starts "--", the stdin marker is "-", and a value must never look like an option.
  if (value.startsWith("-") && value !== "-" && !value.startsWith("--")) {
    return `Argument ${short(value)} must not start with a single "-".`;
  }
  return undefined;
}

// A host, distribution or container name is a name, not a path on the other side.
function targetError(value, label) {
  const problem = tokenError(value, label);
  if (problem) return problem;
  if (value.includes("/")) return `${label} must be a name, not a path.`;
  return undefined;
}

function descriptionError(description) {
  if (typeof description !== "string") return "description must be text.";
  if (/[\u0000-\u001f\u007f]/.test(description)) return "description must be one line without control characters.";
  if (description.length > MAX_DESCRIPTION_CHARS) {
    return `description is too long; maximum length is ${MAX_DESCRIPTION_CHARS} characters.`;
  }
  return undefined;
}

/** What is wrong with the fields of one remote, or undefined when it is usable. */
export function remoteFieldsError(remote) {
  if (!isPlainObject(remote)) return "Remote must be a JSON object.";
  const targets = TARGET_KEYS.filter((key) => Object.hasOwn(remote, key));
  if (targets.length === 0) return "Remote must have exactly one of ssh, wsl or docker.";
  if (targets.length > 1) return "Remote must have exactly one of ssh, wsl or docker, not several.";
  const kind = targets[0];
  const allowed = ALLOWED_KEYS[kind];
  for (const key of Object.keys(remote)) {
    if (allowed.includes(key)) continue;
    if (key === "port") return "port is only allowed for ssh remotes.";
    if (key === "engine") return "engine is only allowed for docker remotes.";
    return `Unknown setting ${short(key)}.`;
  }
  const targetLabel = kind === "ssh" ? "ssh host" : kind === "wsl" ? "wsl distribution" : "docker container";
  const targetProblem = targetError(remote[kind], targetLabel);
  if (targetProblem) return targetProblem;
  if (kind === "ssh" && Object.hasOwn(remote, "port")) {
    const port = remote.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      return "port must be a whole number from 1 to 65535.";
    }
  }
  if (kind === "docker" && Object.hasOwn(remote, "engine")
      && remote.engine !== "docker" && remote.engine !== "podman") {
    return 'engine must be "docker" or "podman".';
  }
  if (!Object.hasOwn(remote, "folder")) return "Remote needs an absolute folder.";
  const folderProblem = folderError(remote.folder, "folder");
  if (folderProblem) return folderProblem;
  if (Object.hasOwn(remote, "command")) {
    const commandProblem = tokenError(remote.command, "command");
    if (commandProblem) return commandProblem;
  }
  if (Object.hasOwn(remote, "description")) {
    const problem = descriptionError(remote.description);
    if (problem) return problem;
  }
  return undefined;
}

/** What is wrong with a named remote, or undefined when it is usable. Never echoes secret values. */
export function remoteError(name, remote) {
  const nameProblem = remoteNameError(name);
  if (nameProblem) return nameProblem;
  return remoteFieldsError(remote);
}

const settings = createNamedSettings({
  kind: "remotes", one: "Remote", max: MAX_REMOTES, maxBytes: MAX_SETTINGS_BYTES, entryError: remoteError,
});

export const { pathOf: settingsFile, read: readRemotes, save: saveRemote } = settings;

/** Removes one remote. True when it existed. */
export async function removeRemote(stateDir, name) {
  const problem = remoteNameError(name);
  if (problem) throw new Error(problem);
  return settings.remove(stateDir, name);
}
