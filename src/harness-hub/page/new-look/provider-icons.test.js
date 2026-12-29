import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { useFakePage } from "../../../../dev/new-look/fake-page.js";
import {
  makeProviderIcon,
  PROVIDER_IDS,
  PROVIDER_META,
  providerColor,
  providerForModel,
  providerLabel,
} from "./provider-icons.js";

useFakePage();

test("every provider has metadata and a brand colour", () => {
  assert.deepEqual(PROVIDER_IDS, [
    "deepseek", "claude", "gemini", "openai", "qwen", "glm", "antigravity", "ollama", "lmstudio", "generic",
  ]);
  for (const id of PROVIDER_IDS) {
    const meta = PROVIDER_META[id];
    assert.equal(meta.id, id);
    assert.equal(typeof meta.label, "string");
    assert.ok(meta.label.length > 0);
    assert.ok(meta.color.length > 0);
    assert.ok(meta.shapes.length > 0, id);
    assert.ok(meta.shapes.every((shape) => shape.tag === "path" || shape.tag === "circle"));
  }
  assert.equal(PROVIDER_META.deepseek.color, "#4D6BFE", "DeepSeek blue whale");
  assert.equal(PROVIDER_META.deepseek.shapes.some((shape) => shape.tag === "circle"), true, "whale eye");
  assert.equal(PROVIDER_META.claude.color, "#D97757");
  assert.equal(PROVIDER_META.claude.shapes.filter((shape) => shape.tag === "path").length, 2, "Greek Lambda mark");
  assert.equal(PROVIDER_META.gemini.color, "#4285F4");
  assert.match(PROVIDER_META.gemini.shapes[0].d, /c1\.1 5\.4/, "4-point Gemini star");
  assert.equal(PROVIDER_META.openai.color, "#10A37F");
  assert.equal(PROVIDER_META.qwen.color, "#615CED");
  assert.equal(PROVIDER_META.glm.color, "#0EA5E9");
  assert.equal(PROVIDER_META.antigravity.color, "#38BDF8");
  assert.equal(providerLabel("claude"), "Claude (Anthropic)");
  assert.equal(providerLabel("missing"), "Model");
  assert.equal(providerColor("gemini"), "#4285F4");
  assert.equal(providerColor("missing"), "currentColor");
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

test("makeProviderIcon builds a CSP-safe inline SVG with createElementNS only", () => {
  let namespaces = 0;
  const original = document.createElementNS;
  document.createElementNS = (namespace, tag) => {
    namespaces += 1;
    return original(namespace, tag);
  };
  const icon = makeProviderIcon("deepseek", { size: 18 });
  assert.equal(icon.tag, "svg");
  assert.equal(icon.getAttribute("viewBox"), "0 0 24 24");
  assert.equal(icon.getAttribute("width"), "18");
  assert.equal(icon.getAttribute("height"), "18");
  assert.equal(icon.getAttribute("aria-hidden"), "true");
  assert.equal(icon.getAttribute("focusable"), "false");
  assert.equal(icon.dataset.provider, "deepseek");
  assert.ok(icon.classList.contains("provider-icon"));
  assert.ok(icon.classList.contains("is-deepseek"));
  assert.equal(icon.children.length, 2);
  assert.equal(icon.children[0].tag, "path");
  assert.equal(icon.children[0].getAttribute("fill"), "#4D6BFE");
  assert.equal(icon.children[1].tag, "circle");
  assert.ok(namespaces >= 3, "the svg and its shapes came from createElementNS");

  const labelled = makeProviderIcon({ model: "claude-opus-4-6" }, { size: 24, decorative: false });
  assert.equal(labelled.dataset.provider, "claude");
  assert.equal(labelled.getAttribute("role"), "img");
  assert.equal(labelled.getAttribute("aria-label"), "Claude (Anthropic)");
  assert.equal(labelled.getAttribute("aria-hidden"), null);
  assert.equal(labelled.getAttribute("width"), "24");
  assert.equal(labelled.children[0].getAttribute("fill"), "#D97757");

  const generic = makeProviderIcon({ agent: "acme", model: "mystery" });
  assert.equal(generic.dataset.provider, "generic");
  assert.equal(generic.children[0].getAttribute("fill"), "currentColor");
});

test("the provider icon module stays pure DOM and never writes markup strings", () => {
  const source = readFileSync(new URL("./provider-icons.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.doesNotMatch(source, /<svg/);
});
