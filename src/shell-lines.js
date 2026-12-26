// Finds the functions of a shell script by their lines, for scripts that the Tree-sitter grammar cannot read.
// One quote that the grammar misreads moves the end of every later function, but people indent the closing bracket
// like the line that opened the function.

const FUNCTION_PATTERN = /^([ \t]*)(?:function[ \t]+([\w:.-]+)[ \t]*(?:\([ \t]*\))?|([\w:.-]+)[ \t]*\([ \t]*\))[ \t]*([{(].*)?$/;
const HERE_TEXT_PATTERN = /(?<!<)<<(?!<)-?[ \t]*(["']?)\\?(\w+)\1/;
const KEYWORD_LENGTH = "function ".length;

/** For every line whether it is code, and not text between `<<END` and `END`. */
function codeLines(lines) {
  const isCode = new Array(lines.length).fill(true);
  const lastPlaces = new Map(lines.map((line, index) => [line.trim(), index]));
  for (let i = 0; i < lines.length; i += 1) {
    const word = /^[ \t]*#/.test(lines[i]) ? undefined : HERE_TEXT_PATTERN.exec(lines[i])?.[2];
    if (!(lastPlaces.get(word) > i)) continue; // no text, or one without an end
    do isCode[i += 1] = false; while (lines[i].trim() !== word);
  }
  return isCode;
}

/** The functions of a script, in order: {name, kind, line, column, startLine, endLine}. */
export function shellFunctionsByLines(lines, limits) {
  const isCode = codeLines(lines);
  const found = [];
  for (let i = 0; i < lines.length && found.length < limits.MAX_SYMBOLS_PER_FILE; i += 1) {
    const match = isCode[i] ? FUNCTION_PATTERN.exec(lines[i]) : null;
    if (!match) continue;
    const [, indent, named = match[3], , body = lines[i + 1]?.trim() ?? ""] = match;
    if (!/^[{(]/.test(body) || named.length > limits.MAX_NAME_LENGTH) continue;
    const close = body[0] === "{" ? "}" : ")";
    const isOneLine = Boolean(match[4]) && match[4].replace(/[ \t;]#.*/, "").replace(/[ \t;]+$/, "").endsWith(close);
    const column = lines[i].indexOf(named, indent.length + (match[2] ? KEYWORD_LENGTH : 0)) + 1;
    found.push({ name: named, indent, close, index: i, isOneLine, column });
  }
  return found.map(({ name, indent, close, index, isOneLine, column }, place) => {
    let end = index;
    if (!isOneLine) {
      // Without a closing bracket of its own it goes up to the next function.
      const limit = found.slice(place + 1).find((other) => other.indent.length <= indent.length)?.index ?? lines.length;
      do end += 1; while (end < limit && !(isCode[end] && lines[end].startsWith(indent + close)));
      if (end === limit) end -= 1;
    }
    return { name, kind: "function", line: index + 1, column, startLine: index + 1, endLine: end + 1 };
  });
}
