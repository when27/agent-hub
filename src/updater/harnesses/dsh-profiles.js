import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stringify as stringifyYaml, parseDocument, isAlias, isMap, isScalar, isSeq } from "yaml";
import { isDeepStrictEqual } from "node:util";
import { DSH_START, DSH_END, applyManagedBlock, markerSpans } from "./markers.js";
import {
  deepClone, eolOf, hasAgentHubEnvMarker, isPlainObject, looksLikeHubRoot,
  sameRootPath, serverPath, serverRootFromArgs, slashPath,
} from "./utils.js";

function parseYamlList(text, path) {
  const doc = parseDocument(text, { keepSourceTokens: true });
  if (doc.errors?.length) throw new Error(`Invalid YAML in ${path}`);
  if (doc.contents !== null) {
    if (!isSeq(doc.contents)) throw new Error(`Expected a YAML list in ${path}`);
    if (doc.contents.flow && doc.contents.items.length > 0) {
      throw new Error(`Unsupported YAML layout in ${path}`);
    }
  }
  return doc;
}

function nodeToJs(node) {
  if (typeof node?.toJSON === "function") return node.toJSON();
  if (typeof node?.toJS === "function") return node.toJS();
  return node;
}

function yamlJs(doc) {
  if (doc.contents === null) return [];
  const value = nodeToJs(doc.contents);
  return Array.isArray(value) ? value : [];
}

function isLifecycleEntry(entry, profile) {
  if (!isPlainObject(entry) || entry.id !== "agent-hub-skills" || typeof entry.name !== "string") {
    return false;
  }
  if (!profile) return true;
  const normalized = slashPath(entry.name);
  return normalized.endsWith(`/dsh/${profile.plugin}`) || normalized === `dsh/${profile.plugin}`;
}

function isManagedMcpEntry(entry, mcp, context) {
  if (!isPlainObject(entry) || !mcp) return false;
  if (entry.id !== mcp.id || entry.name !== mcp.plugin) return false;
  const config = entry.config;
  if (!isPlainObject(config)) return false;
  if (config.env !== undefined && !isPlainObject(config.env)) return false;
  const argsRoot = serverRootFromArgs(config.args);
  if (argsRoot === null) return false;
  const env = isPlainObject(config.env) ? config.env : {};
  if (env.AGENT_HUB_CALLER !== undefined && env.AGENT_HUB_CALLER !== mcp.caller) return false;
  const marker = hasAgentHubEnvMarker(env, mcp.caller);
  if (config.serverName !== mcp.serverName && !marker) return false;
  if (marker) return true;
  if (sameRootPath(argsRoot, context.root)) return true;
  const knownRoots = Array.isArray(context.knownRoots) ? context.knownRoots : [];
  if (knownRoots.some(candidate => sameRootPath(argsRoot, candidate))) return true;
  return looksLikeHubRoot(argsRoot);
}

function stripManagedDsh(value, mcp, profile, context) {
  const copy = deepClone(value);
  const output = [];
  for (const top of copy) {
    if (!isPlainObject(top) || !Array.isArray(top.insert)) {
      output.push(top);
      continue;
    }
    const foreign = top.insert.filter(entry =>
      !isLifecycleEntry(entry, profile) && !isManagedMcpEntry(entry, mcp, context));
    const { insert: _managed, ...rest } = top;
    if (foreign.length > 0) output.push({ ...rest, insert: foreign });
    else if (Object.keys(rest).length > 0) output.push(rest);
  }
  return output;
}

function collectInserts(doc) {
  const inserts = [];
  if (!isSeq(doc.contents)) return inserts;
  doc.contents.items.forEach((topNode, topIndex) => {
    if (!isMap(topNode)) return;
    const insertNode = topNode.get("insert", true);
    if (!isSeq(insertNode)) return;
    inserts.push({ topNode, insertNode, topIndex });
  });
  return inserts;
}

function lineItemSpan(text, seqNode, itemIndex) {
  const item = seqNode.items?.[itemIndex];
  if (!item?.range) throw new Error("Unsupported YAML layout");
  const valueStart = item.range[0];
  const lineStart = text.lastIndexOf("\n", Math.max(0, valueStart - 1)) + 1;
  const prefix = text.slice(lineStart, valueStart);
  if (!/^[ \t]*-[ \t]*$/.test(prefix)) throw new Error("Unsupported YAML layout");
  let end = item.range[1];
  const slice = text.slice(valueStart, end);
  if (!/\r?\n$/.test(slice)) {
    if (text.startsWith("\r\n", end)) end += 2;
    else if (text[end] === "\n") end += 1;
  }
  return { start: lineStart, end, indent: prefix.slice(0, prefix.indexOf("-")) };
}

function serializeItem(value, indent) {
  const lines = stringifyYaml([value], { lineWidth: 0 }).trimEnd().split(/\r?\n/);
  return lines.map(line => indent + line).join("\n") + "\n";
}

function cutSpan(text, start, end) {
  const eol = eolOf(text);
  let left = text.slice(0, start);
  let right = text.slice(end);
  if (!left && !right) return "";
  if (!right) return left.replace(/(?:\r?\n)+$/, left ? eol : "");
  const leftMatch = left.match(/(?:\r?\n)+$/)?.[0] ?? "";
  const rightMatch = right.match(/^(?:\r?\n)+/)?.[0] ?? "";
  const leftCount = (leftMatch.match(/\n/g) ?? []).length;
  const rightCount = (rightMatch.match(/\n/g) ?? []).length;
  if (leftCount + rightCount > 2) {
    left = left.slice(0, left.length - leftMatch.length);
    right = right.slice(rightMatch.length);
    if (!left) return right;
    if (!right) return left + eol;
    return left + eol.repeat(2) + right;
  }
  return left + right;
}

function applyMods(text, mods) {
  const ordered = [...mods].sort((a, b) => b.start - a.start);
  let next = text;
  let previousStart = Infinity;
  for (const mod of ordered) {
    if (mod.end > previousStart) throw new Error("Unsupported overlapping YAML edits");
    if (mod.replacement === "") next = cutSpan(next, mod.start, mod.end);
    else next = next.slice(0, mod.start) + mod.replacement + next.slice(mod.end);
    previousStart = mod.start;
  }
  return next;
}

function mergeEntry(existing, options) {
  const { mcp, root, nodeCommand, projectsDir } = options;
  const entry = isPlainObject(existing) ? deepClone(existing) : {};
  entry.id = mcp.id;
  entry.name = mcp.plugin;
  const config = isPlainObject(entry.config) ? deepClone(entry.config) : {};
  config.serverName = mcp.serverName;
  config.transport = "stdio";
  config.command = nodeCommand;
  config.args = [serverPath(root)];
  const env = isPlainObject(config.env) ? deepClone(config.env) : {};
  env.AGENT_HUB_CALLER = mcp.caller;
  if (projectsDir !== undefined) env.AGENT_HUB_PROJECTS_DIR = projectsDir;
  config.env = env;
  config.toolCallTimeoutMs = 900000;
  entry.config = config;
  return entry;
}

function appendYamlBlock(text, block) {
  const converted = block.replaceAll("\n", eolOf(text));
  if (text === "") return converted;
  if (/(?:\r?\n){2}$/.test(text)) return text + converted;
  if (/(?:\r?\n)$/.test(text)) return text + eolOf(text) + converted;
  return text + eolOf(text).repeat(2) + converted;
}

function applyMcp(text, options) {
  const { path, mcp, uninstall, id, report, root, knownRoots } = options;
  const context = { root, knownRoots };
  const doc = parseYamlList(text, path);
  const inserts = collectInserts(doc);
  const managed = [];
  let conflict = false;
  for (const insert of inserts) {
    insert.insertNode.items.forEach((entryNode, entryIndex) => {
      const entry = nodeToJs(entryNode);
      if (!isPlainObject(entry)) return;
      if (isManagedMcpEntry(entry, mcp, context)) {
        managed.push({ ...insert, entryNode, entryIndex, entry });
      } else if (entry.id === mcp.id ||
          (isPlainObject(entry.config) && entry.config.serverName === mcp.serverName)) {
        conflict = true;
      }
    });
  }
  if (conflict) {
    report?.(id, `skipped MCP registration "${mcp.serverName}": existing registration is not managed by agent-hub`);
    return { text, changed: false, conflict: true };
  }
  if (uninstall) {
    if (managed.length === 0) return { text, changed: false };
    const byInsert = new Map();
    for (const entry of managed) {
      if (!byInsert.has(entry.insertNode)) byInsert.set(entry.insertNode, { ...entry, entries: [] });
      byInsert.get(entry.insertNode).entries.push(entry);
    }
    const mods = [];
    for (const info of byInsert.values()) {
      const remaining = info.insertNode.items.length - info.entries.length;
      if (remaining === 0) {
        const topJs = nodeToJs(info.topNode);
        const topSpan = lineItemSpan(text, doc.contents, info.topIndex);
        const keys = isPlainObject(topJs) ? Object.keys(topJs) : [];
        if (keys.length === 1 && keys[0] === "insert") {
          mods.push({ start: topSpan.start, end: topSpan.end, replacement: "" });
        } else {
          const nextTop = isPlainObject(topJs) ? deepClone(topJs) : {};
          delete nextTop.insert;
          const replacement = Object.keys(nextTop).length > 0
            ? serializeItem(nextTop, topSpan.indent)
            : "";
          mods.push({ start: topSpan.start, end: topSpan.end, replacement });
        }
      } else {
        for (const entry of info.entries) {
          const span = lineItemSpan(text, info.insertNode, entry.entryIndex);
          mods.push({ start: span.start, end: span.end, replacement: "" });
        }
      }
    }
    return { text: applyMods(text, mods), changed: true };
  }
  if (managed.length > 0) {
    const first = managed[0];
    const merged = mergeEntry(first.entry, options);
    const mods = [];
    if (!isDeepStrictEqual(first.entry, merged)) {
      const span = lineItemSpan(text, first.insertNode, first.entryIndex);
      mods.push({
        start: span.start,
        end: span.end,
        replacement: serializeItem(merged, span.indent),
      });
    }
    for (const extra of managed.slice(1)) {
      const extraSpan = lineItemSpan(text, extra.insertNode, extra.entryIndex);
      mods.push({ start: extraSpan.start, end: extraSpan.end, replacement: "" });
    }
    if (mods.length === 0) return { text, changed: false };
    return { text: applyMods(text, mods), changed: true };
  }
  const entry = mergeEntry(undefined, options);
  const block = stringifyYaml([{ insert: [entry] }], { lineWidth: 0 }).trimEnd() + "\n";
  return { text: appendYamlBlock(text, block), changed: true };
}

const DSH_PROVIDER_ENTRY_ID = "llm-pi-ai";
const DSH_PROVIDER_PLUGIN = "@deepseek-ai/dsh-llm-pi-ai";

function literalYamlString(node) {
  if (isAlias(node) || !isScalar(node) || node.tag || node.anchor || typeof node.value !== "string") return;
  return node.value;
}

function hasUnsupportedYamlNodes(node, seen = new Set()) {
  if (!node || typeof node !== "object" || seen.has(node)) return false;
  seen.add(node);
  if (isAlias(node) || node.anchor || node.tag) return true;
  if (isMap(node)) {
    for (const pair of node.items) {
      if (hasUnsupportedYamlNodes(pair?.key, seen) || hasUnsupportedYamlNodes(pair?.value, seen)) return true;
    }
    return false;
  }
  if (isSeq(node)) {
    for (const item of node.items) if (hasUnsupportedYamlNodes(item, seen)) return true;
  }
  return false;
}

function plainBlockMap(node) {
  if (!isMap(node) || node.flow || node.tag || node.anchor) return null;
  const entries = new Map();
  for (const pair of node.items) {
    const key = literalYamlString(pair?.key);
    if (key === undefined || entries.has(key)) return null;
    entries.set(key, pair.value);
  }
  return entries;
}

function flowMapValue(node, key) {
  if (!isMap(node)) return undefined;
  for (const pair of node.items) {
    if (literalYamlString(pair?.key) === key) return pair.value;
  }
  return undefined;
}

function keepsEveryOldLine(before, after) {
  if (before === "") return true;
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  let index = 0;
  for (const line of newLines) {
    if (index < oldLines.length && line === oldLines[index]) index += 1;
  }
  return index === oldLines.length;
}

function serializeProviderLines(value, indent, eol) {
  return stringifyYaml(value, { lineWidth: 0 }).trimEnd().split(/\r?\n/)
    .map((line) => indent + line).join(eol);
}

/**
 * Adds one provider to the llm-pi-ai entry of a DeepSeek Harness patch file.
 * Returns `{ status: "added", text }`, `{ status: "already" }`, `{ status: "differs" }`
 * or `{ status: "refused", reason }`. Every old line and comment is kept.
 */
export function addDshProviderEntry(text, providerId, provider) {
  const refuse = (reason) => ({ status: "refused", reason });
  // The YAML parser does not accept a byte order mark before the first "-" reliably, so parse the body.
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  let doc;
  try {
    doc = parseYamlList(body, "");
  } catch (error) {
    const message = error?.message ?? "";
    if (/^Expected a YAML list/.test(message)) return refuse("The file is not a YAML list.");
    if (/^Unsupported YAML layout/.test(message)) return refuse("The file uses a flow-style YAML list.");
    return refuse("The file is not valid YAML.");
  }
  if (doc.contents?.flow) return refuse("The file uses a flow-style YAML list.");
  if (hasUnsupportedYamlNodes(doc.contents)) return refuse("The file uses YAML anchors, aliases or tags.");

  const items = doc.contents === null ? [] : doc.contents.items;
  const candidates = [];
  for (let index = 0; index < items.length; index += 1) {
    const node = items[index];
    if (!isMap(node)) return refuse("The file has a list entry without any fields.");
    const entries = plainBlockMap(node);
    if (!entries) {
      if (literalYamlString(flowMapValue(node, "id")) === DSH_PROVIDER_ENTRY_ID ||
          literalYamlString(flowMapValue(node, "name")) === DSH_PROVIDER_PLUGIN) {
        return refuse("The llm-pi-ai entry uses a shape this command does not support.");
      }
      continue;
    }
    const id = entries.has("id") ? literalYamlString(entries.get("id")) : undefined;
    const name = entries.has("name") ? literalYamlString(entries.get("name")) : undefined;
    if (id === DSH_PROVIDER_ENTRY_ID) {
      if (entries.has("name") && name !== DSH_PROVIDER_PLUGIN) {
        return refuse("The llm-pi-ai entry uses a shape this command does not support.");
      }
      candidates.push({ index, node, entries });
    } else if (name === DSH_PROVIDER_PLUGIN) {
      return refuse("The llm-pi-ai entry uses a shape this command does not support.");
    }
  }
  if (candidates.length > 1) return refuse("The file has more than one llm-pi-ai entry.");

  const eol = eolOf(body);
  const originalEndsWithNewline = /(?:\r?\n)$/.test(body);
  if (candidates.length === 0) {
    const entry = {
      id: DSH_PROVIDER_ENTRY_ID,
      name: DSH_PROVIDER_PLUGIN,
      config: { providers: { [providerId]: provider } },
    };
    const block = serializeProviderLines([entry], "", eol);
    let next = body;
    if (next !== "" && !originalEndsWithNewline) next += eol;
    next += block;
    if (originalEndsWithNewline) next += eol;
    return verifyAdded(doc, next, body, bom, (expected) => expected.push(entry));
  }

  const { index, entries } = candidates[0];
  const configEntries = plainBlockMap(entries.get("config"));
  if (!configEntries) return refuse("The llm-pi-ai entry has no plain config mapping.");
  const providersNode = configEntries.get("providers");
  const providerEntries = plainBlockMap(providersNode);
  if (!providerEntries) return refuse("The llm-pi-ai entry has no plain config.providers mapping.");
  if (providerEntries.has(providerId)) {
    const existing = nodeToJs(providerEntries.get(providerId));
    return { status: isDeepStrictEqual(existing, provider) ? "already" : "differs" };
  }

  const lastPair = providersNode.items[providersNode.items.length - 1];
  const keyStart = lastPair?.key?.range?.[0];
  const valueEnd = lastPair?.value?.range?.[1] ?? lastPair?.key?.range?.[1];
  if (!Number.isInteger(keyStart) || !Number.isInteger(valueEnd)) {
    return refuse("The llm-pi-ai config.providers mapping uses a layout this command does not support.");
  }
  const lineStart = body.lastIndexOf("\n", Math.max(0, keyStart - 1)) + 1;
  const indent = body.slice(lineStart, keyStart);
  if (!/^[ \t]*$/.test(indent)) {
    return refuse("The llm-pi-ai config.providers mapping uses a layout this command does not support.");
  }
  let insertAt = valueEnd;
  if (insertAt > 0 && body[insertAt - 1] === "\n") {
    // The node range already ends at the start of the next line.
  } else {
    const newline = body.indexOf("\n", insertAt);
    insertAt = newline < 0 ? body.length : newline + 1;
  }
  const block = serializeProviderLines({ [providerId]: provider }, indent, eol);
  const before = body.slice(0, insertAt);
  const after = body.slice(insertAt);
  let insertion = block;
  if (before !== "" && !/(\r?\n)$/.test(before)) insertion = eol + insertion;
  if (after !== "" || originalEndsWithNewline) insertion += eol;
  const next = before + insertion + after;
  return verifyAdded(doc, next, body, bom, (expected) => {
    expected[index].config.providers[providerId] = provider;
  });
}

function verifyAdded(beforeDoc, next, originalText, bom, applyExpected) {
  const refuse = (reason) => ({ status: "refused", reason });
  let afterDoc;
  try {
    afterDoc = parseYamlList(next, "");
  } catch {
    return refuse("The new YAML could not be read back.");
  }
  if (afterDoc.contents?.flow || hasUnsupportedYamlNodes(afterDoc.contents)) {
    return refuse("The new YAML uses a layout this command does not support.");
  }
  const expected = deepClone(yamlJs(beforeDoc));
  applyExpected(expected);
  if (!isDeepStrictEqual(yamlJs(afterDoc), expected)) {
    return refuse("The new YAML would not hold exactly the old entries plus the new provider.");
  }
  if (!keepsEveryOldLine(originalText, next)) {
    return refuse("The new text would not keep every existing line in order.");
  }
  return { status: "added", text: bom + next };
}

function lifecycleBlock(profile, root, eol) {
  const pluginUrl = pathToFileURL(join(root, "dsh", profile.plugin)).href;
  return [
    DSH_START,
    "- insert:",
    "    - id: agent-hub-skills",
    "      name: " + JSON.stringify(pluginUrl),
    DSH_END,
  ].join(eol);
}

function countManagedMcp(doc, mcp, context) {
  let count = 0;
  for (const insert of collectInserts(doc)) {
    for (const node of insert.insertNode.items) {
      if (isManagedMcpEntry(nodeToJs(node), mcp, context)) count++;
    }
  }
  return count;
}

function lifecycleBlockSemanticallyMatches(blockText, profile, root, path) {
  let doc;
  try {
    doc = parseDocument(blockText);
  } catch {
    return false;
  }
  if (doc.errors?.length || !isSeq(doc.contents)) return false;
  const expected = [{
    insert: [{
      id: "agent-hub-skills",
      name: pathToFileURL(join(root, "dsh", profile.plugin)).href,
    }],
  }];
  return isDeepStrictEqual(doc.toJS(), expected);
}

// Our block as the installer writes it (1), then whatever was saved before the closing marker (2).
const BLOCK_WITH_REST = new RegExp(
  `^(${DSH_START}[ \\t]*\\r?\\n- insert:[ \\t]*\\r?\\n +- id: agent-hub-skills[ \\t]*\\r?\\n` +
  ` +name: (?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s"'&*!]\\S*)[ \\t]*\\r?\\n)([\\s\\S]*?)^${DSH_END}[ \\t]*(?:\\r?\\n|$(?![\\s\\S]))`, "gm");
// Blank lines and comments, then a new entry of the top-level list.
const STARTS_WITH_ENTRY = /^(?:[ \t]*(?:#.*)?\r?\n)*- /;

/**
 * The DSH app appends its own entries before our closing marker. Move that marker up to
 * directly below our entry, so replacing or removing the block leaves the others alone.
 * Any other layout stays as it is, and the caller refuses it if something would be lost.
 */
function releaseForeignEntries(text) {
  return text.replace(BLOCK_WITH_REST, (block, own, rest) =>
    STARTS_WITH_ENTRY.test(rest) && !/agent-hub[-:]skills/.test(rest) ? own + DSH_END + eolOf(text) + rest : block);
}

function hubRootFromDshName(name) {
  let normalized = slashPath(name);
  if (normalized.startsWith("file://")) {
    try {
      normalized = slashPath(fileURLToPath(name));
    } catch {
      return null;
    }
  }
  const match = /^(.*)\/dsh\/(?:skills|helper-skills)\.js$/.exec(normalized);
  return match ? match[1] : null;
}

export function collectManagedDshRoots(text, { path, mcp, root, knownRoots = [] }) {
  let doc;
  try {
    doc = parseYamlList(text, path);
  } catch {
    return [];
  }
  const roots = [];
  const value = yamlJs(doc);
  for (const top of value) {
    if (!isPlainObject(top) || !Array.isArray(top.insert)) continue;
    for (const entry of top.insert) {
      if (!isLifecycleEntry(entry, null)) continue;
      const lifecycleRoot = hubRootFromDshName(entry.name);
      if (lifecycleRoot) roots.push(lifecycleRoot);
    }
  }
  if (mcp) {
    const context = { root, knownRoots: [...knownRoots, ...roots] };
    for (const top of value) {
      if (!isPlainObject(top) || !Array.isArray(top.insert)) continue;
      for (const entry of top.insert) {
        if (!isManagedMcpEntry(entry, mcp, context)) continue;
        const argsRoot = serverRootFromArgs(entry.config.args);
        if (argsRoot) roots.push(argsRoot);
      }
    }
  }
  return roots;
}

export function createDshProfileTransform({
  path, profile, mcp, includeMcp, root, knownRoots, nodeCommand, projectsDir, uninstall, id, report,
}) {
  const context = { root, knownRoots };
  return originalText => {
    const originalDoc = parseYamlList(originalText, path);
    const beforeNormalized = stripManagedDsh(yamlJs(originalDoc), mcp, profile, context);
    const text = releaseForeignEntries(originalText);
    const eol = eolOf(text);
    const block = lifecycleBlock(profile, root, eol);
    let markerResult = applyManagedBlock(text, {
      start: DSH_START,
      end: DSH_END,
      block,
      uninstall,
      stripEmptyFlow: !uninstall,
    });
    let lifecyclePreserved = false;
    if (!uninstall && markerResult.changed) {
      const spans = markerSpans(text, DSH_START, DSH_END);
      if (spans.length === 1 &&
          lifecycleBlockSemanticallyMatches(text.slice(spans[0].start, spans[0].end), profile, root, path)) {
        markerResult = { text, changed: false };
        lifecyclePreserved = true;
      }
    }
    let working = markerResult.text;
    parseYamlList(working, path);
    let conflict = false;
    if (includeMcp && mcp) {
      const mcpResult = applyMcp(working, {
        path, mcp, uninstall, root, knownRoots, nodeCommand, projectsDir, id, report,
      });
      working = mcpResult.text;
      conflict = Boolean(mcpResult.conflict);
    }
    let finalDoc = parseYamlList(working, path);
    if (uninstall && working !== text && yamlJs(finalDoc).length === 0) {
      if (!/^[ \t]*\[\][ \t]*(?:\r?\n|$)/m.test(working)) {
        const separator = working === "" || working.endsWith("\n") ? "" : "\n";
        working = working + separator + "[]\n";
        finalDoc = parseYamlList(working, path);
      }
    }
    const afterNormalized = stripManagedDsh(yamlJs(finalDoc), mcp, profile, context);
    if (!isDeepStrictEqual(beforeNormalized, afterNormalized)) {
      throw new Error(`Refusing to change unrelated YAML entries in ${path}`);
    }
    const spans = markerSpans(working, DSH_START, DSH_END);
    if (uninstall) {
      if (spans.length !== 0) throw new Error(`Failed to remove managed lifecycle block in ${path}`);
    } else {
      if (spans.length !== 1) throw new Error(`Failed to install managed lifecycle block in ${path}`);
      const valid = lifecyclePreserved
        ? lifecycleBlockSemanticallyMatches(working.slice(spans[0].start, spans[0].end), profile, root, path)
        : working.includes(block);
      if (!valid) throw new Error(`Failed to install managed lifecycle block in ${path}`);
    }
    if (includeMcp && mcp && !conflict) {
      const count = countManagedMcp(finalDoc, mcp, context);
      if (uninstall ? count !== 0 : count !== 1) {
        throw new Error(`Unexpected managed MCP registration count in ${path}`);
      }
    }
    return working;
  };
}
