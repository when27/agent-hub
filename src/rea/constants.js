// Shared constants of the optional Reverse Engineer Anything (REA) integration.
export const REA_CREDIT = Object.freeze({
  name: "Reverse Engineer Anything (REA)",
  author: "morluto and contributors",
  copyright: "Copyright (c) 2026 morluto",
  license: "MIT",
  repoUrl: "https://github.com/morluto/rea",
  licenseUrl: "https://github.com/morluto/rea/blob/main/LICENSE",
  npmPackage: "rea-agents",
  npmUrl: "https://www.npmjs.com/package/rea-agents",
});

export const REA_PACKAGE = "rea-agents";
export const REA_SUPPORTED_MAJOR = 7;
export const REA_DEFAULT_VERSION = "7.2.0";
export const REA_MIN_NODE_24 = [24, 22, 1];
export const REA_DAILY_MS = 24 * 60 * 60 * 1000;
export const REA_IDENTIFY_TIMEOUT_MS = 30_000;
export const REA_MAX_OUTPUT_BYTES = 256 * 1024;
export const REA_MAX_MCP_OUTPUT_BYTES = 4 * 1024 * 1024;
export const REA_MAX_FILE_BYTES = 256 * 1024 * 1024;
export const REA_CLIENT_IDS = ["dsh", "codex", "claude_code"];
