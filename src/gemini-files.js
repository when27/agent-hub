// Read-only, bounded codebase tools for the Gemini API reader.
// No command execution, no writes, no network, no access outside cwd.
import fs from "node:fs";
import path from "node:path";

export const LIMITS = Object.freeze({
  MAX_DEPTH: 10,
  MAX_LIST_FILES: 200,
  MAX_VISITED_ENTRIES: 5000,
  MAX_FILE_BYTES: 256 * 1024,
  MAX_READ_LINES: 200,
  MAX_SEARCH_FILES: 200,
  MAX_SEARCH_TOTAL_BYTES: 2 * 1024 * 1024,
  MAX_SEARCH_MATCHES: 50,
  MAX_LINE_PREVIEW_CHARS: 240,
  MAX_OUTPUT_CHARS: 16 * 1024,
  MAX_QUERY_LENGTH: 200,
});

const PRIVATE_DIRS = [
  "secrets", "secret", "credentials", "creds", "certs", "certificates", "private",
  ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker",
];

const BLOCKED_DIRS = new Set([
  "node_modules",
  "vendor",
  "third_party",
  "third-party",
  "bower_components",
  "jspm_packages",
  "logs",
  "log",
  "run",
  "generated",
  "__generated__",
  "dist",
  "build",
  "out",
  "output",
  "coverage",
  "htmlcov",
  "__pycache__",
  "target",
  "obj",
  "tmp",
  "temp",
  "cache",
  "caches",
  "artifacts",
  "storybook-static",
  "playwright-report",
  "test-results",
  "venv",
  "virtualenv",
  "site-packages",
  ...PRIVATE_DIRS,
]);

const ALLOWED_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".jsx",
  ".ts", ".mts", ".cts", ".tsx",
  ".vue", ".svelte", ".astro",
  ".html", ".htm", ".css", ".scss", ".sass", ".less",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".xml",
  ".md", ".mdx", ".txt", ".rst",
  ".graphql", ".gql", ".prisma", ".sql",
  ".py", ".pyi", ".go", ".rs",
  ".java", ".kt", ".kts", ".scala", ".groovy", ".gradle",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh",
  ".cs", ".fs", ".rb", ".php", ".swift", ".m", ".mm", ".dart",
  ".ex", ".exs", ".erl", ".hs", ".lua", ".r", ".pl", ".pm",
  ".zig", ".nim", ".v", ".clj", ".cljs",
  ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd",
  ".mk", ".cmake",
]);

const ALLOWED_EXTENSIONLESS_FILES = new Set([
  "makefile",
  "dockerfile",
  "readme",
  "license",
  "licence",
  "copying",
  "notice",
  "changelog",
  "authors",
  "contributing",
  "codeowners",
  "gemfile",
  "rakefile",
  "procfile",
  "justfile",
]);

const SECRET_EXACT_FILES = new Set([
  "auth.json",
  "token.json",
  "tokens.json",
  "local.settings.json",
  "kubeconfig",
  "netrc",
  "npmrc",
  "pypirc",
  "pgpass",
  "dockercfg",
  "my.cnf",
  "wp-config.php",
]);

const BLOCKED_EXACT_FILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "composer.lock",
  "cargo.lock",
  "poetry.lock",
  "gemfile.lock",
  "pipfile.lock",
  "go.sum",
  "gemini-budget.json",
  ...SECRET_EXACT_FILES,
]);

const SECRET_NAME_PATTERNS = [
  /(^|[._-])(dot)?env([._-]|$)/i,
  /secret/i,
  /credential/i,
  /password|passwd|htpasswd/i,
  /private[_-]?key|privkey/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.|$)/i,
  /api[_-]?key/i,
  /(access|auth|refresh|oauth)[_-]?token/i,
  /service[_-]?account/i,
  /keystore|truststore/i,
  /master\.key$/i,
];

const SENSITIVE_NAME_PATTERNS = [
  ...SECRET_NAME_PATTERNS,
  /shadow/i,
  /\.min\.(js|css)$/i,
  /\.bundle\.js$/i,
  /\.map$/i,
];

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
const WINDOWS_SHORT_NAME = /~[0-9]+(\.|$)/;
const INVALID_CHARS = /[\u0000-\u001f\u007f<>:"|?*]/;
const IS_WIN = process.platform === "win32";
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

export function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

export function isWithinRoot(rootReal, candidate) {
  const rel = path.relative(normalizeForCompare(rootReal), normalizeForCompare(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isBlockedSegment(segment) {
  if (!segment || segment === "." || segment === "..") return true;
  if (segment.startsWith(".")) return true;
  if (segment.endsWith(".") || segment.endsWith(" ")) return true;
  if (INVALID_CHARS.test(segment)) return true;
  if (WINDOWS_RESERVED_NAME.test(segment)) return true;
  if (WINDOWS_SHORT_NAME.test(segment)) return true;
  return false;
}

export function isBlockedDirName(name) {
  return BLOCKED_DIRS.has(name.toLowerCase());
}

/** Folders that usually hold keys. Unlike build folders they stay closed for every tool. */
export function isPrivateDirName(name) {
  return PRIVATE_DIRS.includes(name.toLowerCase());
}

/**
 * Names that usually hold passwords or keys, for tools without a list of allowed extensions. Narrower than
 * isSensitiveFileName, which also leaves out generated files and everything with "shadow" in its name.
 */
export function isSecretFileName(name) {
  const lower = name.toLowerCase().replace(/\.(gz|bz2|xz|zst|bak|old|orig)$/, "");
  return SECRET_EXACT_FILES.has(lower.replace(/^\./, ""))
    || SECRET_NAME_PATTERNS.some((pattern) => pattern.test(lower))
    || /^g?shadow-?$|\.(pem|key|pfx|p12|p8|jks|kdbx?|ppk|gpg|pgp|asc|ovpn|keytab)$/.test(lower);
}

export function isSensitiveFileName(name) {
  const lower = name.toLowerCase();
  if (BLOCKED_EXACT_FILES.has(lower)) return true;
  for (const re of SENSITIVE_NAME_PATTERNS) {
    if (re.test(lower)) return true;
  }
  return false;
}

export function isAllowedFileName(name) {
  if (isBlockedSegment(name)) return false;
  if (isSensitiveFileName(name)) return false;
  const lower = name.toLowerCase();
  const ext = path.extname(lower);
  if (!ext) return ALLOWED_EXTENSIONLESS_FILES.has(lower);
  return ALLOWED_EXTENSIONS.has(ext);
}

// Formats that hold program logic, not data, notes or shell setup where a password might be stored.
const CODE_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro", ".css", ".scss",
  ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php", ".swift", ".dart",
]);

/** Whether the name ends like source code, which can have "password" or "env" in its name without holding one. */
export function isSourceCodeName(name) {
  return CODE_EXTENSIONS.has(path.extname(name).toLowerCase());
}

/**
 * The rule for local search only: also allows code such as PasswordInput.tsx. Every other sensitive
 * pattern still applies to the name. The paid Gemini reader sends files out, so it keeps isAllowedFileName.
 */
export function isLocalSearchFileName(name) {
  if (isAllowedFileName(name)) return true;
  if (isBlockedSegment(name) || !isSourceCodeName(name)) return false;
  return /password/i.test(name) && !isSensitiveFileName(name.replace(/password/gi, ""));
}

function parseRelativeSegments(rawPath, { allowRoot, expectFile = false }) {
  if (rawPath === undefined || rawPath === null) {
    if (allowRoot) return { ok: true, segments: [] };
    return { ok: false, error: "path is required." };
  }
  if (typeof rawPath !== "string") {
    return { ok: false, error: "path must be a string." };
  }
  if (rawPath === "" || rawPath === ".") {
    if (allowRoot) return { ok: true, segments: [] };
    return { ok: false, error: "path must refer to a file." };
  }
  if (INVALID_CHARS.test(rawPath)) {
    return { ok: false, error: "path contains invalid or disallowed characters." };
  }
  if (
    rawPath.startsWith("/") ||
    rawPath.startsWith("\\") ||
    path.isAbsolute(rawPath) ||
    path.win32.isAbsolute(rawPath) ||
    path.posix.isAbsolute(rawPath)
  ) {
    return { ok: false, error: "path must be relative to cwd." };
  }

  const parts = rawPath.split(/[\\/]/);
  // Allow a single trailing slash for directory paths, but not for files or repeated slashes.
  if (!expectFile && parts.length > 1 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  if (parts.some((p) => p === "")) {
    return { ok: false, error: "path contains empty segments." };
  }

  // Allow a single leading "./" (normalized to root if alone).
  if (parts[0] === ".") {
    parts.shift();
    if (parts.length === 0) {
      if (allowRoot) return { ok: true, segments: [] };
      return { ok: false, error: "path must refer to a file." };
    }
  }

  if (parts.length > LIMITS.MAX_DEPTH + 1) {
    return { ok: false, error: `path exceeds maximum depth (${LIMITS.MAX_DEPTH}).` };
  }

  for (const segment of parts) {
    if (segment === "..") {
      return { ok: false, error: "path traversal is not allowed." };
    }
    if (isBlockedSegment(segment)) {
      return { ok: false, error: `disallowed path segment: ${segment}` };
    }
  }

  return { ok: true, segments: parts };
}

function resolveSafePath(rootReal, rawPath, { allowRoot, expectDir = false, expectFile = false }) {
  const parsed = parseRelativeSegments(rawPath, { allowRoot, expectFile });
  if (!parsed.ok) return parsed;
  const { segments } = parsed;

  if (segments.length === 0) {
    return {
      ok: true,
      fullPath: rootReal,
      relPath: "",
      stat: fs.lstatSync(rootReal),
    };
  }

  // Validate directory segments before touching the filesystem.
  for (let i = 0; i < segments.length - 1; i++) {
    if (isBlockedDirName(segments[i])) {
      return { ok: false, error: `access to directory "${segments[i]}" is not allowed.` };
    }
  }

  const last = segments[segments.length - 1];
  if (expectDir && isBlockedDirName(last)) {
    return { ok: false, error: `access to directory "${last}" is not allowed.` };
  }
  if (expectFile && !isAllowedFileName(last)) {
    return { ok: false, error: `file "${last}" is not an allowed source file.` };
  }
  if (!expectDir && !expectFile && !path.extname(last) && isBlockedDirName(last)) {
    return { ok: false, error: `access to directory "${last}" is not allowed.` };
  }

  // Walk component by component to reject symlinks, junctions, and 8.3 aliases.
  let current = rootReal;
  let lastStat = null;
  for (const segment of segments) {
    current = path.join(current, segment);
    let lst;
    try {
      lst = fs.lstatSync(current);
    } catch {
      return { ok: false, error: `path not found: ${segments.join("/")}` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, error: "symlinks and junctions are not allowed." };
    }
    let real;
    try {
      real = fs.realpathSync.native(current);
    } catch {
      return { ok: false, error: `path not accessible: ${segments.join("/")}` };
    }
    if (!isWithinRoot(rootReal, real) || normalizeForCompare(real) !== normalizeForCompare(current)) {
      return { ok: false, error: "symlinks, junctions, and path aliases are not allowed." };
    }
    lastStat = lst;
  }

  if (lastStat.isDirectory() && isBlockedDirName(last)) {
    return { ok: false, error: `access to directory "${last}" is not allowed.` };
  }
  if (lastStat.isFile() && !isAllowedFileName(last)) {
    return { ok: false, error: `file "${last}" is not an allowed source file.` };
  }

  return {
    ok: true,
    fullPath: current,
    relPath: segments.join("/"),
    stat: lastStat,
  };
}

function readBoundedUtf8(fullPath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(fullPath, OPEN_READ_FLAGS);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      return { ok: false, error: "path is not a regular file." };
    }
    if (fst.nlink > 1) return { ok: false, error: "hard-linked files are not supported." };
    if (fst.size > maxBytes) {
      return { ok: false, tooLarge: true, size: fst.size, error: `file exceeds maximum size (${maxBytes} bytes).` };
    }
    const toRead = fst.size;
    if (toRead === 0) {
      return { ok: true, text: "", bytesRead: 0 };
    }
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) {
      return { ok: false, binary: true, bytesRead: offset, error: "binary files are not supported." };
    }
    return { ok: true, text: slice.toString("utf8"), bytesRead: offset };
  } catch (err) {
    if (err && (err.code === "ELOOP" || err.code === "EMLINK")) {
      return { ok: false, error: "symlinks and junctions are not allowed." };
    }
    return { ok: false, error: "failed to read file." };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function splitLines(text) {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function walkAllowedFiles(rootReal, startDir, startRel, { maxFiles, onFile }) {
  let visitedEntries = 0;
  let filesCount = 0;
  let truncated = false;
  let stop = false;

  function visit(dirPath, relPrefix, depth) {
    if (stop) return;
    let names;
    try {
      names = fs.readdirSync(dirPath);
    } catch {
      return;
    }
    names.sort();

    for (const name of names) {
      if (stop) return;
      visitedEntries += 1;
      if (visitedEntries > LIMITS.MAX_VISITED_ENTRIES) {
        truncated = true;
        stop = true;
        return;
      }

      if (isBlockedSegment(name)) continue;

      const entryPath = path.join(dirPath, name);
      let lst;
      try {
        lst = fs.lstatSync(entryPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      let real;
      try {
        real = fs.realpathSync.native(entryPath);
      } catch {
        continue;
      }
      if (!isWithinRoot(rootReal, real) || normalizeForCompare(real) !== normalizeForCompare(entryPath)) {
        continue;
      }

      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      if (lst.isDirectory()) {
        if (isBlockedDirName(name)) continue;
        if (depth >= LIMITS.MAX_DEPTH) {
          truncated = true;
          continue;
        }
        visit(entryPath, relPath, depth + 1);
      } else if (lst.isFile()) {
        if (!isAllowedFileName(name)) continue;
        if (filesCount >= maxFiles) {
          truncated = true;
          stop = true;
          return;
        }
        filesCount += 1;
        const keepGoing = onFile({ fullPath: entryPath, relPath, stat: lst });
        if (keepGoing === false) {
          truncated = true;
          stop = true;
          return;
        }
      }
    }
  }

  visit(startDir, startRel, 0);
  return { truncated };
}

function previewLine(line, matchIndex, queryLen) {
  if (line.length <= LIMITS.MAX_LINE_PREVIEW_CHARS) return line;
  const maxLen = LIMITS.MAX_LINE_PREVIEW_CHARS;
  const half = Math.floor((maxLen - queryLen) / 2);
  let start = Math.max(0, matchIndex - Math.max(0, half));
  let end = start + maxLen;
  if (end > line.length) {
    end = line.length;
    start = Math.max(0, end - maxLen);
  }
  const prefix = start > 0 ? "..." : "";
  const suffix = end < line.length ? "..." : "";
  return `${prefix}${line.slice(start, end)}${suffix}`;
}

function normalizeArgs(args) {
  if (args === undefined || args === null) return { ok: true, value: {} };
  if (typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, error: "tool arguments must be a plain object." };
  }
  return { ok: true, value: args };
}

export function createReader(cwd) {
  if (typeof cwd !== "string" || cwd.trim().length === 0) {
    throw new Error("createReader(cwd) requires a non-empty directory path.");
  }
  const rootReal = fs.realpathSync.native(path.resolve(cwd));
  const rootStat = fs.statSync(rootReal);
  if (!rootStat.isDirectory()) {
    throw new Error("createReader(cwd) requires an existing directory.");
  }

  function listFiles(args) {
    const resolved = resolveSafePath(rootReal, args.path, { allowRoot: true, expectDir: true });
    if (!resolved.ok) return { error: resolved.error };
    if (!resolved.stat.isDirectory()) {
      return { error: "path is not a directory." };
    }

    const files = [];
    let outputChars = 0;
    const { truncated } = walkAllowedFiles(rootReal, resolved.fullPath, resolved.relPath, {
      maxFiles: LIMITS.MAX_LIST_FILES,
      onFile({ relPath }) {
        const nextChars = outputChars + relPath.length + 4;
        if (nextChars > LIMITS.MAX_OUTPUT_CHARS) {
          return false;
        }
        outputChars = nextChars;
        files.push(relPath);
        return true;
      },
    });

    return {
      path: resolved.relPath || ".",
      files,
      truncated,
    };
  }

  function readFile(args) {
    const resolved = resolveSafePath(rootReal, args.path, { allowRoot: false, expectFile: true });
    if (!resolved.ok) return { error: resolved.error };
    if (!resolved.stat.isFile()) {
      return { error: "path is not a regular file." };
    }

    let startLine = 1;
    if (args.startLine !== undefined && args.startLine !== null) {
      if (!Number.isInteger(args.startLine) || args.startLine < 1) {
        return { error: "startLine must be a positive integer." };
      }
      startLine = args.startLine;
    }

    let requestedEndLine = null;
    if (args.endLine !== undefined && args.endLine !== null) {
      if (!Number.isInteger(args.endLine) || args.endLine < 1) {
        return { error: "endLine must be a positive integer." };
      }
      if (args.endLine < startLine) {
        return { error: "endLine must be greater than or equal to startLine." };
      }
      requestedEndLine = args.endLine;
    }

    const read = readBoundedUtf8(resolved.fullPath, LIMITS.MAX_FILE_BYTES);
    if (!read.ok) return { error: read.error };

    const lines = splitLines(read.text);
    const totalLines = lines.length;
    if (totalLines === 0 || startLine > totalLines) {
      return {
        path: resolved.relPath,
        startLine,
        endLine: totalLines === 0 ? 0 : startLine - 1,
        totalLines,
        truncated: false,
        content: "",
      };
    }

    const maxEndByLines = Math.min(totalLines, startLine + LIMITS.MAX_READ_LINES - 1);
    const effectiveEnd = requestedEndLine === null
      ? maxEndByLines
      : Math.min(requestedEndLine, maxEndByLines);

    let truncated = effectiveEnd < (requestedEndLine === null ? totalLines : Math.min(requestedEndLine, totalLines));
    const outLines = [];
    let outChars = 0;
    let actualEnd = startLine - 1;

    for (let i = startLine - 1; i < effectiveEnd; i++) {
      const line = lines[i];
      const added = line.length + (outLines.length > 0 ? 1 : 0);
      if (outChars + added > LIMITS.MAX_OUTPUT_CHARS) {
        const remaining = LIMITS.MAX_OUTPUT_CHARS - outChars - (outLines.length > 0 ? 1 : 0);
        if (outLines.length === 0 && remaining > 0) {
          outLines.push(line.slice(0, remaining));
          actualEnd = i + 1;
        }
        truncated = true;
        break;
      }
      outLines.push(line);
      outChars += added;
      actualEnd = i + 1;
    }

    return {
      path: resolved.relPath,
      startLine,
      endLine: actualEnd,
      totalLines,
      truncated,
      content: outLines.join("\n"),
    };
  }

  function searchCode(args) {
    if (typeof args.query !== "string" || args.query.length === 0) {
      return { error: "query must be a non-empty string." };
    }
    if (args.query.length > LIMITS.MAX_QUERY_LENGTH) {
      return { error: `query exceeds maximum length (${LIMITS.MAX_QUERY_LENGTH} chars).` };
    }
    const query = args.query;

    const resolved = resolveSafePath(rootReal, args.path, { allowRoot: true });
    if (!resolved.ok) return { error: resolved.error };

    const matches = [];
    let filesScanned = 0;
    let totalBytesRead = 0;
    let outputChars = 0;
    let truncated = false;

    function scanFile(fullPath, relPath, stat) {
      if (stat.size > LIMITS.MAX_FILE_BYTES) {
        truncated = true;
        return true;
      }
      if (totalBytesRead + stat.size > LIMITS.MAX_SEARCH_TOTAL_BYTES) {
        truncated = true;
        return false;
      }
      const read = readBoundedUtf8(fullPath, LIMITS.MAX_FILE_BYTES);
      if (read.bytesRead) {
        totalBytesRead += read.bytesRead;
      }
      if (!read.ok) {
        if (read.tooLarge) truncated = true;
        return true;
      }

      filesScanned += 1;
      const lines = splitLines(read.text);
      for (let i = 0; i < lines.length; i++) {
        const idx = lines[i].indexOf(query);
        if (idx === -1) continue;
        if (matches.length >= LIMITS.MAX_SEARCH_MATCHES) {
          truncated = true;
          return false;
        }
        const text = previewLine(lines[i], idx, query.length);
        const entrySize = relPath.length + text.length + 32;
        if (outputChars + entrySize > LIMITS.MAX_OUTPUT_CHARS) {
          truncated = true;
          return false;
        }
        outputChars += entrySize;
        matches.push({
          path: relPath,
          line: i + 1,
          column: idx + 1,
          text,
        });
      }
      return true;
    }

    if (resolved.stat.isFile()) {
      scanFile(resolved.fullPath, resolved.relPath, resolved.stat);
    } else if (resolved.stat.isDirectory()) {
      const walk = walkAllowedFiles(rootReal, resolved.fullPath, resolved.relPath, {
        maxFiles: LIMITS.MAX_SEARCH_FILES,
        onFile({ fullPath, relPath, stat }) {
          return scanFile(fullPath, relPath, stat);
        },
      });
      if (walk.truncated) truncated = true;
    } else {
      return { error: "path is neither a regular file nor a directory." };
    }

    return {
      query,
      path: resolved.relPath || ".",
      matches,
      filesScanned,
      truncated,
    };
  }

  return function runTool(name, args) {
    const parsedArgs = normalizeArgs(args);
    if (!parsedArgs.ok) return { error: parsedArgs.error };

    switch (name) {
      case "list_files":
        return listFiles(parsedArgs.value);
      case "read_file":
        return readFile(parsedArgs.value);
      case "search_code":
        return searchCode(parsedArgs.value);
      default:
        return { error: `unknown tool: ${String(name)}` };
    }
  };
}
