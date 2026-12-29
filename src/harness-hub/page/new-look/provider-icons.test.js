import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { useFakePage } from "../../../../dev/new-look/fake-page.js";
import {
  makeProviderIcon,
  PROVIDER_IDS,
  PROVIDER_META,
  providerForModel,
} from "./provider-icons.js";

useFakePage();

test("every provider has a name and a picture of its own logo", () => {
  assert.deepEqual(PROVIDER_IDS, [
    "deepseek", "claude", "gemini", "openai", "qwen", "glm", "antigravity", "ollama", "lmstudio", "generic",
  ]);
  const pictures = PROVIDER_IDS.map((id) => {
    const picture = readFileSync(new URL(`../providers/${id}.png`, import.meta.url));
    assert.equal(picture.subarray(1, 4).toString("latin1"), "PNG", id);
    assert.deepEqual([picture.readUInt32BE(16), picture.readUInt32BE(20)], [128, 128], id);
    assert.ok(PROVIDER_META[id].label.length > 0);
    return picture.toString("base64");
  });
  assert.equal(new Set(pictures).size, PROVIDER_IDS.length, "no two providers share a picture");
});

test("model names win over providers and agents", () => {
  const cases = [
    ["deepseek-v3", "deepseek"],
    [{ model: "deepseek-r1" }, "deepseek"],
    ["claude-opus-4-6", "claude"],
    [{ agent: "claude", model: "opus" }, "claude"],
    ["gemini-2.5-pro", "gemini"],
    ["gpt-5.4", "openai"],
    [{ agent: "codex" }, "openai"],
    ["qwen3-max", "qwen"],
    ["glm-5.4", "glm"],
    [{ model: "claude-opus", agent: "codex" }, "claude"],
    [{ agent: "antigravity", model: "custom-model" }, "antigravity"],
    [{ provider: "ollama" }, "ollama"],
    [{ provider: "lm-studio" }, "lmstudio"],
    [{ provider: "deepseek" }, "deepseek"],
    [{ agent: "qwen" }, "qwen"],
    [{ agent: "glm" }, "glm"],
    [{ agent: "acme", model: "mystery" }, "generic"],
    ["", "generic"],
    [null, "generic"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(providerForModel(input), expected, JSON.stringify(input));
  }
});

test("makeProviderIcon shows the picture of the provider", () => {
  const icon = makeProviderIcon("deepseek", { size: 18 });
  assert.equal(icon.dataset.provider, "deepseek");
  assert.ok(icon.classList.contains("provider-icon"));
  assert.ok(!icon.classList.contains("is-plain"));
  assert.deepEqual([icon.style.width, icon.style.height], ["18px", "18px"]);
  assert.equal(icon.style.getPropertyValue("--logo"), 'url("/page/providers/deepseek.png")');
  assert.equal(icon.getAttribute("aria-hidden"), "true");

  const labelled = makeProviderIcon({ model: "gpt-5.4" }, { decorative: false });
  assert.equal(labelled.dataset.provider, "openai");
  assert.ok(labelled.classList.contains("is-plain"), "a logo without colours takes the colour of the text");
  assert.equal(labelled.getAttribute("role"), "img");
  assert.equal(labelled.getAttribute("aria-label"), "OpenAI / Codex");
  assert.equal(labelled.getAttribute("aria-hidden"), null);

  assert.equal(makeProviderIcon({ agent: "acme", model: "mystery" }).dataset.provider, "generic");
});
