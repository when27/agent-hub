// Pure argument builders for ssh, wsl and docker. ssh joins its arguments and hands them to a shell
// on the other side whose kind is unknown (sh, fish, cmd, PowerShell), so nothing is quoted here and
// every token must already match the allowed set.
import { ROLES } from "../harness-hub/protocol.js";
import { folderError, hubArgumentError, remoteFieldsError, tokenError } from "./store.js";

export const DEFAULT_COMMAND = "agent-hub";

const ASK_OPTION_KEYS = ["folder", "model", "effort", "alibaba", "role", "readOnly", "timeoutSec", "skills", "fresh"];

/** Which transport a remote uses: "ssh", "wsl" or "docker". */
export function remoteKind(remote) {
  if (!remote || typeof remote !== "object") return undefined;
  if (Object.hasOwn(remote, "ssh")) return "ssh";
  if (Object.hasOwn(remote, "wsl")) return "wsl";
  if (Object.hasOwn(remote, "docker")) return "docker";
  return undefined;
}

/** The host, distribution or container name of a remote. */
export function remoteTarget(remote) {
  const kind = remoteKind(remote);
  if (kind === "ssh") return remote.ssh;
  if (kind === "wsl") return remote.wsl;
  if (kind === "docker") return remote.docker;
  return "";
}

/**
 * Arguments for `agent-hub ask` on the other side. "-" right after the agent makes bin/hub.js read
 * the prompt from stdin, so the prompt itself never becomes an argument.
 */
export function askArgs(agent, options = {}) {
  const agentProblem = tokenError(agent, "agent");
  if (agentProblem) throw new Error(agentProblem);
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("ask options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!ASK_OPTION_KEYS.includes(key)) throw new Error(`Unknown ask option ${JSON.stringify(key)}.`);
  }
  const {
    folder, model, effort, alibaba, role, readOnly = true, timeoutSec, skills, fresh = false,
  } = options;
  if (folder === undefined) throw new Error("folder is required.");
  const folderProblem = folderError(folder, "folder");
  if (folderProblem) throw new Error(folderProblem);
  const args = ["ask", agent, "-", "--cwd", folder];
  if (model !== undefined) {
    const problem = tokenError(model, "model");
    if (problem) throw new Error(problem);
    args.push("--model", model);
  }
  if (effort !== undefined) {
    const problem = tokenError(effort, "effort");
    if (problem) throw new Error(problem);
    args.push("--effort", effort);
  }
  if (alibaba !== undefined) {
    if (typeof alibaba !== "boolean") throw new Error("alibaba must be true or false.");
    if (alibaba) args.push("--alibaba");
  }
  if (role !== undefined) {
    const problem = tokenError(role, "role");
    if (problem) throw new Error(problem);
    if (!ROLES.includes(role)) {
      throw new Error(`Invalid role ${JSON.stringify(role)}. Choose one of: ${ROLES.join(", ")}.`);
    }
    args.push("--role", role);
  }
  if (typeof readOnly !== "boolean") throw new Error("readOnly must be true or false.");
  if (readOnly) args.push("--read-only");
  if (timeoutSec !== undefined) {
    if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > 5400) {
      throw new Error("timeoutSec must be a number greater than 0 and at most 5400.");
    }
    args.push("--timeout", String(timeoutSec));
  }
  if (skills !== undefined) {
    if (!Array.isArray(skills)) throw new Error("skills must be a list of skill names.");
    const names = skills.map((skill) => {
      const problem = tokenError(skill, "skill");
      if (problem) throw new Error(problem);
      return skill;
    });
    if (names.length) args.push("--skills", names.join(","));
  }
  if (typeof fresh !== "boolean") throw new Error("fresh must be true or false.");
  if (fresh) args.push("--fresh");
  for (const arg of args) {
    const problem = hubArgumentError(arg);
    if (problem) throw new Error(problem);
  }
  return args;
}

/**
 * The local program and arguments that run `hubArgs` through the remote's transport.
 * ssh: [ssh -T ... [-p PORT] -- HOST COMMAND ...hubArgs]; wsl: [wsl.exe ...]; docker: [ENGINE exec ...].
 */
export function remoteCommand(remote, hubArgs) {
  const remoteProblem = remoteFieldsError(remote);
  if (remoteProblem) throw new Error(remoteProblem);
  if (!Array.isArray(hubArgs) || hubArgs.length === 0) {
    throw new Error("hubArgs must be a non-empty list of arguments.");
  }
  for (const arg of hubArgs) {
    const problem = hubArgumentError(arg);
    if (problem) throw new Error(problem);
  }
  const command = remote.command ?? DEFAULT_COMMAND;
  const kind = remoteKind(remote);
  if (kind === "ssh") {
    const args = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes"];
    if (Object.hasOwn(remote, "port")) args.push("-p", String(remote.port));
    args.push("--", remote.ssh, command, ...hubArgs);
    return { command: "ssh", args };
  }
  if (kind === "wsl") {
    return {
      command: "wsl.exe",
      args: ["-d", remote.wsl, "--cd", remote.folder, "--exec", command, ...hubArgs],
    };
  }
  return {
    command: remote.engine ?? "docker",
    args: ["exec", "-i", "-w", remote.folder, remote.docker, command, ...hubArgs],
  };
}
