// Look checks for the manager page: colour tokens, colour literals, type, external resources and the ids its script uses.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const page = fs.readFileSync(new URL("./manager.html", import.meta.url), "utf8");
const baseCss = fs.readFileSync(
  new URL("../harness-hub/page/new-look/base.css", import.meta.url),
  "utf8",
);

const REQUIRED_TOKENS = [
  "frame",
  "raised",
  "inset",
  "fg",
  "fg2",
  "fg3",
  "line",
  "strong",
  "accent",
  "accent-hover",
  "on-accent",
  "accent-line",
  "working",
  "done",
  "failed",
  "warn",
];

function extractStyle(html) {
  const match = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(match, "manager.html has an inline <style> block");
  return match[1];
}

function extractScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "manager.html has an inline <script> block");
  return match[1];
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function rootTokens(css) {
  const root = css.match(/:root\s*\{([\s\S]*?)\}/);
  assert.ok(root, "stylesheet has a :root block");
  const tokens = new Map();
  for (const match of root[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    tokens.set(match[1], match[2].trim().replace(/\s+/g, " "));
  }
  assert.ok(tokens.size > 0, "the :root block declares tokens");
  return tokens;
}

function markupWithoutStyleAndScript(html) {
  return html
    .replace(/<style>[\s\S]*?<\/style>/, "")
    .replace(/<script>[\s\S]*?<\/script>/, "");
}

const style = extractStyle(page);
const script = extractScript(page);
const pageTokens = rootTokens(stripComments(style));
const baseTokens = rootTokens(baseCss);

test("the page declares the needed tokens with the values from base.css", () => {
  for (const name of REQUIRED_TOKENS) {
    assert.ok(pageTokens.has("--" + name), `manager.html declares --${name}`);
  }
  let compared = 0;
  for (const [name, value] of pageTokens) {
    assert.ok(baseTokens.has(name), `${name} is declared in base.css`);
    assert.equal(value, baseTokens.get(name), `${name} matches base.css`);
    compared++;
  }
  assert.ok(
    compared >= REQUIRED_TOKENS.length,
    `compared all required tokens (${compared} declared)`,
  );
});

test("no hex or rgb colour outside the token block", () => {
  const css = stripComments(style);
  const withoutTokens = css.replace(/:root\s*\{[\s\S]*?\}/, "");
  assert.doesNotMatch(withoutTokens, /#[0-9a-f]{3,8}\b/i, "hex colour outside the tokens");
  assert.doesNotMatch(withoutTokens, /\brgba?\s*\(/i, "rgb colour outside the tokens");

  const markup = markupWithoutStyleAndScript(page);
  assert.doesNotMatch(
    markup,
    /\b(?:fill|stroke|color|bgcolor|stop-color)\s*=\s*["'][^"']*(?:#[0-9a-f]{3,8}|rgba?\s*\()/i,
    "presentation colour attribute outside the tokens",
  );
  assert.doesNotMatch(
    markup,
    /\bstyle\s*=\s*["'][^"']*(?:#[0-9a-f]{3,8}|rgba?\s*\()/i,
    "inline style colour outside the tokens",
  );
});

test("no all-caps text and no font below 12px", () => {
  const css = stripComments(style);
  assert.doesNotMatch(css, /text-transform\s*:/i, "text-transform removed");
  assert.doesNotMatch(css, /letter-spacing\s*:/i, "letter-spacing removed");

  const sizes = [];
  for (const match of css.matchAll(/font-size\s*:\s*([^;]+);/g)) {
    for (const px of match[1].matchAll(/(\d+(?:\.\d+)?)px/g)) sizes.push(Number(px[1]));
  }
  for (const match of css.matchAll(/(?:^|[;{\s])font\s*:\s*([^;]+);/g)) {
    for (const px of match[1].matchAll(/(\d+(?:\.\d+)?)px/g)) sizes.push(Number(px[1]));
  }
  assert.ok(sizes.length > 0, "checked the stylesheet's font sizes");
  for (const size of sizes) {
    assert.ok(size >= 12, `font size ${size}px is below 12px`);
  }
  assert.match(css, /font-size\s*:\s*14px\s*;/, "body text is 14px");
});

test("the style and markup load no external resource", () => {
  const css = stripComments(style);
  assert.doesNotMatch(css, /@import\b/i);
  assert.doesNotMatch(css, /@font-face\b/i);
  assert.doesNotMatch(css, /url\s*\(/i);

  const markup = markupWithoutStyleAndScript(page);
  assert.doesNotMatch(markup, /<link\b/i);
  assert.doesNotMatch(markup, /<script\b[^>]*\bsrc\s*=/i);
  assert.doesNotMatch(markup, /<(?:img|iframe|object|embed)\b[^>]*\b(?:src|data)\s*=/i);
});

test("every id the inline script looks up exists exactly once", () => {
  const lookedUp = new Set();
  for (const match of script.matchAll(/\$\(\s*["']#([A-Za-z][\w-]*)["']\s*\)/g)) {
    lookedUp.add(match[1]);
  }
  for (const match of script.matchAll(/querySelector(?:All)?\(\s*["']#([A-Za-z][\w-]*)/g)) {
    lookedUp.add(match[1]);
  }
  assert.ok(lookedUp.size > 20, `found the script's id lookups (${lookedUp.size})`);

  const markup = markupWithoutStyleAndScript(page);
  for (const id of lookedUp) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const count = (markup.match(new RegExp(`\\bid="${escaped}"`, "g")) || []).length;
    assert.equal(count, 1, `#${id} appears once in the markup`);
  }
});

test("the markup has no duplicate ids and three primary buttons for separate views", () => {
  const markup = markupWithoutStyleAndScript(page);
  const ids = [...markup.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const seen = new Set();
  const duplicates = ids.filter((id) => {
    if (seen.has(id)) return true;
    seen.add(id);
    return false;
  });
  assert.deepEqual(duplicates, []);
  assert.ok(ids.length > 30, `checked the markup ids (${ids.length})`);

  const primaries = [
    ...markup.matchAll(/<button\b[^>]*\bclass="[^"]*\bprimary\b[^"]*"[^>]*>([^<]*)</g),
  ].map((match) => match[1].trim());
  assert.deepEqual(primaries, ["Open manager", "Set up Agent Hub", "Apply update"]);
});
