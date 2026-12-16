import { isDeepStrictEqual } from "node:util";
import {
  deepClone, isManagedMcpEntry, isPlainObject, parseJsonObject,
  sameUnmanaged, serverPath, serverRootFromArgs, stringifyJson,
} from "./utils.js";

function normalizeMcp(config, context) {
  const copy = deepClone(config);
  if (!isPlainObject(copy.mcpServers)) return copy;
  if (Object.hasOwn(copy.mcpServers, "agent-hub") && isManagedMcpEntry(copy.mcpServers["agent-hub"], context)) {
    delete copy.mcpServers["agent-hub"];
  }
  if (Object.keys(copy.mcpServers).length === 0) delete copy.mcpServers;
  return copy;
}

export function collectManagedJsonMcpRoots(text, { path, root, caller, knownRoots = [] }) {
  let config;
  try {
    config = parseJsonObject(text, path);
  } catch {
    return [];
  }
  if (!isPlainObject(config.mcpServers)) return [];
  const entry = config.mcpServers["agent-hub"];
  if (!isManagedMcpEntry(entry, { caller, root, knownRoots })) return [];
  const argsRoot = serverRootFromArgs(entry.args);
  return argsRoot ? [argsRoot] : [];
}

export function createJsonMcpTransform({
  path, root, caller, knownRoots, nodeCommand, projectsDir, uninstall, id, report,
}) {
  const context = { caller, root, knownRoots };
  return text => {
    const before = parseJsonObject(text, path);
    if (before.mcpServers !== undefined && !isPlainObject(before.mcpServers)) {
      throw new Error(`Expected an mcpServers object in ${path}`);
    }
    const existing = before.mcpServers && Object.hasOwn(before.mcpServers, "agent-hub")
      ? before.mcpServers["agent-hub"]
      : undefined;
    const exists = existing !== undefined;
    if (exists && !isManagedMcpEntry(existing, context)) {
      report?.(id, `skipped MCP registration "agent-hub": not managed by agent-hub`);
      return text;
    }
    if (uninstall && !exists) return text;
    const parsed = deepClone(before);
    if (uninstall) {
      delete parsed.mcpServers["agent-hub"];
      if (Object.keys(parsed.mcpServers).length === 0) delete parsed.mcpServers;
    } else {
      const desired = exists ? deepClone(existing) : {};
      desired.command = nodeCommand;
      desired.args = [serverPath(root)];
      const env = isPlainObject(desired.env) ? deepClone(desired.env) : {};
      env.AGENT_HUB_CALLER = caller;
      if (projectsDir !== undefined) env.AGENT_HUB_PROJECTS_DIR = projectsDir;
      desired.env = env;
      parsed.mcpServers ??= {};
      parsed.mcpServers["agent-hub"] = desired;
    }
    if (isDeepStrictEqual(before, parsed)) return text;
    sameUnmanaged(before, parsed, value => normalizeMcp(value, context), path);
    if (uninstall) {
      if (parsed.mcpServers && Object.hasOwn(parsed.mcpServers, "agent-hub")) {
        throw new Error(`Failed to remove managed MCP registration in ${path}`);
      }
    } else {
      const entry = parsed.mcpServers?.["agent-hub"];
      if (!isManagedMcpEntry(entry, context) || !isDeepStrictEqual(entry.args, [serverPath(root)]) ||
          !isDeepStrictEqual(entry.env.AGENT_HUB_CALLER, caller) ||
          (projectsDir !== undefined && entry.env.AGENT_HUB_PROJECTS_DIR !== projectsDir)) {
        throw new Error(`Failed to install managed MCP registration in ${path}`);
      }
    }
    return stringifyJson(parsed);
  };
}
