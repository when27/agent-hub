// Bounded, line-oriented symbol extraction for source languages.
// Only symbol metadata (name, kind, location) is returned; source text is never stored.
import path from "node:path";

export const SYMBOL_LIMITS = Object.freeze({
  MAX_SYMBOLS_PER_FILE: 1000,
  MAX_NAME_LENGTH: 200,
});

const JS_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx",
  ".vue", ".svelte", ".astro",
]);
const PYTHON_EXTENSIONS = new Set([".py", ".pyi"]);
const GO_EXTENSIONS = new Set([".go"]);
const RUST_EXTENSIONS = new Set([".rs"]);
const JVM_EXTENSIONS = new Set([".java", ".kt", ".kts", ".scala", ".groovy", ".gradle"]);
const CSHARP_EXTENSIONS = new Set([".cs"]);
const C_EXTENSIONS = new Set([".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"]);
const RUBY_EXTENSIONS = new Set([".rb"]);
const PHP_EXTENSIONS = new Set([".php"]);
const SWIFT_EXTENSIONS = new Set([".swift"]);
const DART_EXTENSIONS = new Set([".dart"]);
const ELIXIR_EXTENSIONS = new Set([".ex", ".exs"]);
const ERLANG_EXTENSIONS = new Set([".erl"]);
const LUA_EXTENSIONS = new Set([".lua"]);
const R_EXTENSIONS = new Set([".r"]);
const PERL_EXTENSIONS = new Set([".pl", ".pm"]);
const ZIG_EXTENSIONS = new Set([".zig"]);
const NIM_EXTENSIONS = new Set([".nim"]);
const V_EXTENSIONS = new Set([".v"]);
const CLOJURE_EXTENSIONS = new Set([".clj", ".cljs"]);
const SHELL_EXTENSIONS = new Set([".sh", ".bash", ".zsh", ".ps1", ".psm1"]);

const JS_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "with", "function", "return", "do", "try",
  "else", "new", "typeof", "instanceof", "delete", "void", "in", "of", "case", "throw",
  "await", "yield", "class", "extends", "super", "import", "export", "const", "let", "var",
]);
const C_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "sizeof", "do", "else", "case",
  "new", "delete", "throw", "namespace", "class", "struct", "enum", "union", "typedef",
  "using", "template", "operator", "public", "private", "protected",
]);

/** The extractor family for a relative path, or null when the language has no extractor. */
export function languageForPath(relPath) {
  const ext = path.extname(String(relPath || "")).toLowerCase();
  if (JS_EXTENSIONS.has(ext)) return "js";
  if (PYTHON_EXTENSIONS.has(ext)) return "python";
  if (GO_EXTENSIONS.has(ext)) return "go";
  if (RUST_EXTENSIONS.has(ext)) return "rust";
  if (JVM_EXTENSIONS.has(ext)) return "jvm";
  if (CSHARP_EXTENSIONS.has(ext)) return "csharp";
  if (C_EXTENSIONS.has(ext)) return "c";
  if (RUBY_EXTENSIONS.has(ext)) return "ruby";
  if (PHP_EXTENSIONS.has(ext)) return "php";
  if (SWIFT_EXTENSIONS.has(ext)) return "swift";
  if (DART_EXTENSIONS.has(ext)) return "dart";
  if (ELIXIR_EXTENSIONS.has(ext)) return "elixir";
  if (ERLANG_EXTENSIONS.has(ext)) return "erlang";
  if (LUA_EXTENSIONS.has(ext)) return "lua";
  if (R_EXTENSIONS.has(ext)) return "r";
  if (PERL_EXTENSIONS.has(ext)) return "perl";
  if (ZIG_EXTENSIONS.has(ext)) return "zig";
  if (NIM_EXTENSIONS.has(ext)) return "nim";
  if (V_EXTENSIONS.has(ext)) return "v";
  if (CLOJURE_EXTENSIONS.has(ext)) return "clojure";
  if (SHELL_EXTENSIONS.has(ext)) return "shell";
  return null;
}

export function isSymbolLanguage(relPath) {
  return languageForPath(relPath) !== null;
}

function cleanName(name) {
  if (typeof name !== "string") return "";
  const value = name.trim();
  if (!value || value.length > SYMBOL_LIMITS.MAX_NAME_LENGTH) return "";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "";
  return value;
}

function cleanKind(kind) {
  return typeof kind === "string" && kind.length <= 40 && /^[a-z_]+$/.test(kind) ? kind : "symbol";
}

function makeSymbol(name, kind, line, column, container, endLine) {
  const safeName = cleanName(name);
  if (!safeName) return null;
  const symbol = { name: safeName, kind: cleanKind(kind), line, column };
  if (container) {
    const safeContainer = cleanName(container);
    if (safeContainer) symbol.container = safeContainer;
  }
  if (Number.isInteger(endLine) && endLine >= line) symbol.endLine = endLine;
  return symbol;
}

function finalize(symbols) {
  const byKey = new Map();
  for (const symbol of symbols) {
    if (!symbol) continue;
    const key = `${symbol.line}:${symbol.column}:${symbol.container ?? ""}:${symbol.name}`;
    if (!byKey.has(key)) byKey.set(key, symbol);
  }
  const sorted = [...byKey.values()].sort((a, b) =>
    a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  return sorted.slice(0, SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE);
}

function lineArray(text) {
  return String(text ?? "").split(/\r?\n/);
}

function addLineMatch(symbols, line, lineNumber, pattern, kindOrFn, options = {}) {
  const re = new RegExp(pattern, options.flags ? options.flags + "d" : "d");
  const match = re.exec(line);
  if (!match) return;
  const name = match[options.group ?? 1];
  if (!name) return;
  if (options.exclude && options.exclude.has(name)) return;
  const indexInfo = match.indices?.[options.group ?? 1];
  const column = (indexInfo ? indexInfo[0] : (match.index ?? 0)) + 1;
  const kind = typeof kindOrFn === "function" ? kindOrFn(match) : kindOrFn;
  const container = typeof options.container === "function" ? options.container(match) : options.container;
  const symbol = makeSymbol(name, kind, lineNumber, column, container);
  if (symbol) symbols.push(symbol);
}

// Replaces comments and string contents with spaces while keeping offsets and newlines intact,
// so regexes do not treat prose or commented-out code as declarations.
function maskJsSource(text) {
  const chars = text.split("");
  let state = "code";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 1;
        state = "line";
      } else if (ch === "/" && next === "*") {
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 1;
        state = "block";
      } else if (ch === "/" && /(?:^|[=(:,!&|?;{}]|\breturn)\s*$/.test(text.slice(Math.max(0, i - 36), i))) {
        // A regex literal can contain unpaired quotes and backticks.
        let inClass = false;
        for (let j = i + 1; j < chars.length && chars[j] !== "\n"; j++) {
          if (chars[j] === "\\") { j++; continue; }
          if (chars[j] === "[") inClass = true;
          if (chars[j] === "]") inClass = false;
          if (!inClass && chars[j] === "/") {
            chars.fill(" ", i, j + 1);
            i = j;
            break;
          }
        }
      } else if (ch === "'" || ch === '"' || ch === "`") {
        chars[i] = " ";
        state = ch === "'" ? "single" : ch === '"' ? "double" : "template";
      }
    } else if (state === "line") {
      if (ch === "\n") state = "code";
      else chars[i] = " ";
    } else if (state === "block") {
      if (ch === "*" && next === "/") {
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 1;
        state = "code";
      } else if (ch !== "\n") {
        chars[i] = " ";
      }
    } else {
      const quote = state === "single" ? "'" : state === "double" ? '"' : "`";
      if (ch === "\\") {
        chars[i] = " ";
        if (i + 1 < chars.length && chars[i + 1] !== "\n") {
          chars[i + 1] = " ";
          i += 1;
        }
      } else if (ch === quote) {
        chars[i] = " ";
        state = "code";
      } else if (ch === "\n" && state !== "template") {
        state = "code";
      } else if (ch !== "\n") {
        chars[i] = " ";
      }
    }
  }
  return chars.join("");
}

function lineStartsFor(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function offsetToLine(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= offset) low = mid + 1;
    else high = mid - 1;
  }
  return Math.max(1, high + 1);
}

function jsClassRanges(masked, starts) {
  const ranges = [];
  const re = /\bclass\s+([A-Za-z_$][\w$]*)/gd;
  let match;
  while ((match = re.exec(masked)) !== null) {
    if (ranges.length >= 200) break;
    const open = masked.indexOf("{", re.lastIndex);
    if (open === -1) continue;
    let depth = 0;
    let close = -1;
    for (let i = open; i < masked.length; i++) {
      const ch = masked[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close === -1) close = masked.length - 1;
    ranges.push({
      name: match[1],
      startLine: offsetToLine(starts, match.index),
      endLine: offsetToLine(starts, close),
      bodyStart: open,
      bodyEnd: close,
    });
    re.lastIndex = open + 1;
  }
  return ranges;
}

function extractJs(text) {
  const symbols = [];
  const masked = maskJsSource(text);
  const originalLines = lineArray(text);
  const maskedLines = lineArray(masked);
  const starts = lineStartsFor(masked);
  const classRanges = jsClassRanges(masked, starts);

  const primaryRules = [
    [/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/d, "class"],
    [/^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/d, "interface"],
    [/^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/d, "type"],
    [/^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/d, "enum"],
    [/^\s*(?:export\s+)?(?:declare\s+)?namespace\s+([A-Za-z_$][\w$]*)/d, "namespace"],
    [/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/d, "function"],
    [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/d, "function"],
  ];
  const methodRules = [
    [/^\s*(?:(?:public|private|protected|static|readonly|async|override|abstract|declare|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::\s*[^={;]+)?\{/d, "method"],
    [/^\s*(?:(?:public|private|protected|static|readonly|async|override|abstract|declare)\s+)*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/d, "method"],
  ];

  for (let i = 0; i < maskedLines.length; i++) {
    const line = maskedLines[i];
    if (!line.trim()) continue;
    const lineNumber = i + 1;
    for (const [re, kind] of primaryRules) {
      const match = re.exec(line);
      if (!match) continue;
      const name = match[1];
      const column = (match.indices?.[1]?.[0] ?? match.index ?? 0) + 1;
      const symbol = makeSymbol(name, kind, lineNumber, column);
      if (symbol) symbols.push(symbol);
    }
  }

  for (const range of classRanges) {
    for (let lineNumber = range.startLine; lineNumber <= range.endLine; lineNumber++) {
      const line = maskedLines[lineNumber - 1] ?? "";
      if (!line.trim()) continue;
      // Skip the class declaration line itself.
      if (lineNumber === range.startLine && /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\b/.test(line)) continue;
      for (const [re, kind] of methodRules) {
        const match = re.exec(line);
        if (!match) continue;
        const name = match[1];
        if (JS_KEYWORDS.has(name)) continue;
        const column = (match.indices?.[1]?.[0] ?? match.index ?? 0) + 1;
        const symbol = makeSymbol(name, kind, lineNumber, column, range.name);
        if (symbol) {
          symbols.push(symbol);
          break;
        }
      }
    }
  }

  // Assignment of function/arrow to exports/fields outside class declarations is already covered.
  void originalLines;
  return finalize(symbols);
}

function extractPython(text) {
  const symbols = [];
  const lines = lineArray(text);
  const classStack = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    const indent = line.match(/^\s*/)[0].length;
    const classMatch = /^(\s*)class\s+([A-Za-z_]\w*)/d.exec(line);
    if (classMatch) {
      while (classStack.length && indent <= classStack.at(-1).indent) classStack.pop();
      const name = classMatch[2];
      const column = classMatch.indices[2][0] + 1;
      const symbol = makeSymbol(name, "class", i + 1, column, classStack.at(-1)?.name);
      if (symbol) symbols.push(symbol);
      classStack.push({ indent, name });
      continue;
    }
    const defMatch = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/d.exec(line);
    if (defMatch) {
      while (classStack.length && indent <= classStack.at(-1).indent) classStack.pop();
      const name = defMatch[2];
      const column = defMatch.indices[2][0] + 1;
      const container = classStack.length && indent > classStack.at(-1).indent ? classStack.at(-1).name : undefined;
      const symbol = makeSymbol(name, container ? "method" : "function", i + 1, column, container);
      if (symbol) symbols.push(symbol);
    }
  }
  return finalize(symbols);
}

function makeRuleExtractor(rules) {
  return (text) => {
    const symbols = [];
    const lines = lineArray(text);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      for (const rule of rules) {
        addLineMatch(symbols, line, i + 1, rule.pattern, rule.kind, {
          container: rule.container,
          exclude: rule.exclude,
          group: rule.group,
        });
      }
    }
    return finalize(symbols);
  };
}

const extractGo = makeRuleExtractor([
  { pattern: String.raw`^\s*func\s+\([^)]*\)\s*([A-Za-z_]\w*)\s*\(`, kind: "method" },
  { pattern: String.raw`^\s*func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(`, kind: "function" },
  { pattern: String.raw`^\s*type\s+([A-Za-z_]\w*)\s+struct\b`, kind: "struct" },
  { pattern: String.raw`^\s*type\s+([A-Za-z_]\w*)\s+interface\b`, kind: "interface" },
  { pattern: String.raw`^\s*type\s+([A-Za-z_]\w*)\b`, kind: "type" },
  { pattern: String.raw`^\s*(?:var|const)\s+([A-Za-z_]\w*)\b`, kind: "variable" },
]);

const extractRust = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)`, kind: "function" },
  { pattern: String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)`, kind: "struct" },
  { pattern: String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)`, kind: "enum" },
  { pattern: String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)`, kind: "trait" },
  { pattern: String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?(?:type|union)\s+([A-Za-z_]\w*)`, kind: "type" },
  { pattern: String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)`, kind: "module" },
  { pattern: String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?const\s+([A-Za-z_]\w*)`, kind: "constant" },
  { pattern: String.raw`^\s*macro_rules!\s*([A-Za-z_]\w*)`, kind: "macro" },
  { pattern: String.raw`^\s*impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_]\w*)`, kind: "impl" },
]);

const extractJvm = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:(?:public|private|protected|static|final|abstract|sealed|open|data|inner|annotation|enum)\s+)*(?:class|record|interface|enum|object|trait)\s+([A-Za-z_]\w*)`, kind: "class" },
  { pattern: String.raw`^\s*(?:(?:public|private|protected|static|final|abstract|override|suspend|inline|operator|infix|tailrec)\s+)*fun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)\s*\(`, kind: "method" },
  { pattern: String.raw`^\s*def\s+([A-Za-z_]\w*)\s*[(\[:]`, kind: "function" },
  { pattern: String.raw`^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default)\s+)+(?:[\w<>\[\],.?]+\s+)+([A-Za-z_]\w*)\s*\(`, kind: "method", exclude: C_KEYWORDS },
]);

const extractCSharp = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly)\s+)*(?:class|interface|struct|enum|record|delegate)\s+([A-Za-z_]\w*)`, kind: "class" },
  { pattern: String.raw`^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|async|sealed|new|extern|unsafe|partial)\s+)+(?:[\w<>\[\],.?]+\s+)+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(`, kind: "method" },
  { pattern: String.raw`^\s*namespace\s+([A-Za-z_][\w.]*)`, kind: "namespace" },
]);

const extractC = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:typedef\s+)?(?:class|struct|union|enum(?:\s+class)?)\s+([A-Za-z_]\w*)`, kind: "class" },
  { pattern: String.raw`^\s*namespace\s+([A-Za-z_]\w*)`, kind: "namespace" },
  { pattern: String.raw`^\s*#\s*define\s+([A-Za-z_]\w*)`, kind: "macro" },
  {
    pattern: String.raw`^\s*(?:[\w:<>,*&~]+\s+)+([A-Za-z_~]\w*(?:::\w+)*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?\{`,
    kind: "function",
    exclude: C_KEYWORDS,
  },
]);

const extractRuby = makeRuleExtractor([
  { pattern: String.raw`^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)`, kind: "method" },
  { pattern: String.raw`^\s*class\s+([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)`, kind: "class" },
  { pattern: String.raw`^\s*module\s+([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)`, kind: "module" },
]);

const extractPhp = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?\s*([A-Za-z_]\w*)\s*\(`, kind: "function" },
  { pattern: String.raw`^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)`, kind: "class" },
]);

const extractSwift = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:(?:public|private|internal|fileprivate|open|static|class|final|override|mutating|nonmutating|async|convenience|required)\s+)*func\s+([A-Za-z_]\w*)`, kind: "function" },
  { pattern: String.raw`^\s*(?:(?:public|private|internal|fileprivate|open|final)\s+)*(class|struct|enum|protocol|extension|actor)\s+([A-Za-z_]\w*)`, kind: (m) => m[1] === "extension" ? "extension" : "class", group: 2 },
]);

const extractDart = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:(?:abstract|base|final|sealed|interface)\s+)*(?:class|mixin|enum|extension|typedef)\s+([A-Za-z_]\w*)`, kind: "class" },
  { pattern: String.raw`^\s*(?:(?:static|external|abstract|async|sync|get|set)\s+)*(?:[\w<>?\[\]]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:async\s*)?\{`, kind: "method", exclude: C_KEYWORDS },
]);

const extractElixir = makeRuleExtractor([
  { pattern: String.raw`^\s*defmodule\s+([A-Za-z_][\w.]*)`, kind: "module" },
  { pattern: String.raw`^\s*defp?\s+([A-Za-z_]\w*[!?]?)`, kind: "function" },
]);

const extractErlang = makeRuleExtractor([
  { pattern: String.raw`^\s*([a-z][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?:when\b.*)?->`, kind: "function" },
]);

const extractLua = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:local\s+)?function\s+([A-Za-z_][\w.:]*)`, kind: "function" },
]);

const extractR = makeRuleExtractor([
  { pattern: String.raw`^\s*([A-Za-z_.][\w.]*)\s*(?:<-|=)\s*function\s*\(`, kind: "function" },
]);

const extractPerl = makeRuleExtractor([
  { pattern: String.raw`^\s*sub\s+([A-Za-z_]\w*)`, kind: "function" },
  { pattern: String.raw`^\s*package\s+([A-Za-z_][\w:]*)`, kind: "module" },
]);

const extractZig = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:pub\s+)?(?:export\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)`, kind: "function" },
  { pattern: String.raw`^\s*(?:pub\s+)?const\s+([A-Za-z_]\w*)\s*=\s*(?:struct|enum|union|opaque)\b`, kind: "type" },
]);

const extractNim = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:proc|func|method|iterator|template|macro)\s+([A-Za-z_]\w*)`, kind: "function" },
  { pattern: String.raw`^\s*(?:type|object)\s+([A-Za-z_]\w*)`, kind: "type" },
]);

const extractV = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:pub\s+)?fn\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)`, kind: "function" },
  { pattern: String.raw`^\s*(?:pub\s+)?(?:struct|enum|interface|type)\s+([A-Za-z_]\w*)`, kind: "type" },
]);

const extractClojure = makeRuleExtractor([
  { pattern: String.raw`^\s*\(\s*defn-?\s+([A-Za-z0-9_!?*+<>/.-]+)`, kind: "function" },
  { pattern: String.raw`^\s*\(\s*def\s+([A-Za-z0-9_!?*+<>/.-]+)`, kind: "variable" },
  { pattern: String.raw`^\s*\(\s*ns\s+([A-Za-z0-9_.-]+)`, kind: "module" },
]);

const extractShell = makeRuleExtractor([
  { pattern: String.raw`^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{?`, kind: "function" },
  { pattern: String.raw`^\s*function\s+([A-Za-z_][\w-]*)\s*(?:\(\))?\s*\{?`, kind: "function" },
]);

const EXTRACTORS = {
  js: extractJs,
  python: extractPython,
  go: extractGo,
  rust: extractRust,
  jvm: extractJvm,
  csharp: extractCSharp,
  c: extractC,
  ruby: extractRuby,
  php: extractPhp,
  swift: extractSwift,
  dart: extractDart,
  elixir: extractElixir,
  erlang: extractErlang,
  lua: extractLua,
  r: extractR,
  perl: extractPerl,
  zig: extractZig,
  nim: extractNim,
  v: extractV,
  clojure: extractClojure,
  shell: extractShell,
};

/** Extract bounded symbol metadata with 1-based line/column locations. */
export function extractSymbols(relPath, text) {
  const language = languageForPath(relPath);
  if (!language) return [];
  const extractor = EXTRACTORS[language];
  if (!extractor) return [];
  try {
    return extractor(String(text ?? ""));
  } catch {
    return [];
  }
}
