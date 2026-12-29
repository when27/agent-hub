// Makes the pictures of the model providers' own logos, which the page and the native window show. The logos come from
// Lobe Icons (MIT licence); they are trademarks of their owners. Needs Edge or Chrome.
//   In an empty folder outside this project: npm install --ignore-scripts @lobehub/icons-static-svg@1.107.0
//   node dev/cut-provider-icons.js <that folder>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_META } from "../src/harness-hub/page/new-look/provider-icons.js";
import { withPage } from "./demo-browser.js";

const SIZE = 128;
/** The logo of each provider. One without colours of its own is white, and the windows give it the colour of the text. */
const LOGOS = {
  deepseek: "deepseek-color", claude: "claude-color", gemini: "gemini-color", openai: "openai", qwen: "qwen-color", glm: "zai",
  antigravity: "antigravity-color", ollama: "ollama", lmstudio: "lmstudio",
};
/** For a model that nobody knows. It isn't a logo. */
const GENERIC = '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12 4 19 12l-7 8-7-8 7-8Zm0 3.6L8.2 12 12 16.4 15.8 12 12 7.6Z"/></svg>';

const folder = process.argv[2];
if (!folder) {
  console.error("Usage: node dev/cut-provider-icons.js <folder with @lobehub/icons-static-svg>");
  process.exit(1);
}
const source = join(resolve(folder), "node_modules/@lobehub/icons-static-svg/icons");
const target = fileURLToPath(new URL("../src/harness-hub/page/providers/", import.meta.url));

function drawing(id) {
  const svg = LOGOS[id] ? readFileSync(join(source, `${LOGOS[id]}.svg`), "utf8") : GENERIC;
  if (/currentColor/.test(svg) !== PROVIDER_META[id].isPlain) throw new Error(`${id}: isPlain in provider-icons.js is wrong.`);
  return svg.replaceAll("currentColor", "#fff").replace(/ (width|height|style)="[^"]*"/g, "").replace("<svg", `<svg width="${SIZE}" height="${SIZE}"`);
}

mkdirSync(target, { recursive: true });
await withPage("about:blank", { width: SIZE, height: SIZE }, async ({ run }) => {
  for (const id of Object.keys(PROVIDER_META)) {
    const link = `data:image/svg+xml;base64,${Buffer.from(drawing(id)).toString("base64")}`;
    const picture = await run(`(async () => {
      const image = new Image();
      image.src = ${JSON.stringify(link)};
      await image.decode();
      const canvas = Object.assign(document.createElement("canvas"), { width: ${SIZE}, height: ${SIZE} });
      canvas.getContext("2d").drawImage(image, 0, 0);
      return canvas.toDataURL("image/png");
    })()`);
    writeFileSync(join(target, `${id}.png`), Buffer.from(picture.split(",")[1], "base64"));
  }
});
console.log(`Wrote ${Object.keys(PROVIDER_META).length} pictures`);
