// Model provider brand icons (pure DOM SVG, CSP-safe) and provider detection.
// Mirrored in rust/crates/harness-hub-ui/src/new_look/provider_icons.rs and checked via fixtures.

const SVG_NS = "http://www.w3.org/2000/svg";

export const PROVIDER_IDS = Object.freeze([
  "deepseek",
  "claude",
  "gemini",
  "openai",
  "qwen",
  "glm",
  "antigravity",
  "ollama",
  "lmstudio",
  "generic",
]);

export const PROVIDER_META = Object.freeze({
  deepseek: Object.freeze({
    id: "deepseek",
    label: "DeepSeek",
    color: "#4D6BFE",
    // Iconic DeepSeek blue whale: tail fluke on left, arched back, rounded head on right, subtle belly & eye.
    shapes: [
      {
        tag: "path",
        d: "M21.4 13.6c0-4.1-3.1-7.2-7.5-7.2-3.1 0-5.4 1.7-6.6 4.2-.6 1.2-1.4 1.8-2.3 1.8-.6 0-1.1-.4-1.3-1 .8-.5 1.3-1.4 1.3-2.4 0-1.1-.7-2-1.8-2.3-.2 1.2-.8 2.1-1.7 2.8.2 1.3.9 2.3 1.8 2.9-.7.6-1.3 1.4-1.5 2.4 1.2-.1 2.2-.5 3-1.2.9 2.7 3.6 4.6 7.4 4.6 4.9 0 9.2-2.2 9.2-4.6Z",
      },
      {
        tag: "circle",
        cx: "16.6",
        cy: "11.6",
        r: "1.15",
        fill: "var(--surface, #ffffff)",
      },
    ],
  }),
  claude: Object.freeze({
    id: "claude",
    label: "Claude (Anthropic)",
    color: "#D97757",
    // Anthropic's iconic Greek Lambda / slanted A\ mark in Claude terracotta.
    shapes: [
      {
        tag: "path",
        d: "M8.3 4.5h2.9l5.5 15h-2.9l-1.1-3.2H7.6L6.5 19.5H3.6l4.7-15Zm.2 9.3h3.2l-1.6-4.9-1.6 4.9Z",
      },
      {
        tag: "path",
        d: "M14.3 4.5h2.9l5.2 15h-2.9l-5.2-15Z",
      },
    ],
  }),
  gemini: Object.freeze({
    id: "gemini",
    label: "Gemini (Google)",
    color: "#4285F4",
    // Iconic 4-point concave Gemini star.
    shapes: [
      {
        tag: "path",
        d: "M12 2.2c1.1 5.4 4.4 8.7 9.8 9.8-5.4 1.1-8.7 4.4-9.8 9.8-1.1-5.4-4.4-8.7-9.8-9.8 5.4-1.1 8.7-4.4 9.8-9.8Z",
      },
    ],
  }),
  openai: Object.freeze({
    id: "openai",
    label: "OpenAI / Codex",
    color: "#10A37F",
    // Clean 6-petal hexagonal OpenAI-style rosette knot.
    shapes: [
      {
        tag: "path",
        d: "M12 3.2a3.3 3.3 0 0 1 3.1 2.2 3.3 3.3 0 0 1 4.4 1.6 3.3 3.3 0 0 1-.4 3.5 3.3 3.3 0 0 1 1.1 4.5 3.3 3.3 0 0 1-3.1 1.7 3.3 3.3 0 0 1-2.8 3.6 3.3 3.3 0 0 1-3.6-1.1 3.3 3.3 0 0 1-4.5-1.1 3.3 3.3 0 0 1-.4-3.6 3.3 3.3 0 0 1-1.6-4.4 3.3 3.3 0 0 1 2.8-2.2 3.3 3.3 0 0 1 2.9-3.6A3.3 3.3 0 0 1 12 3.2Zm0 5.3L9 10.2v3.6l3 1.7 3-1.7v-3.6l-3-1.7Z",
      },
    ],
  }),
  qwen: Object.freeze({
    id: "qwen",
    label: "Qwen (Alibaba)",
    color: "#615CED",
    // Qwen faceted violet star-hexagon prism.
    shapes: [
      {
        tag: "path",
        d: "M12 2.5 15.2 6.8l5.3.7-2.6 4.5 2.6 4.5-5.3.7L12 21.5l-3.2-4.3-5.3-.7 2.6-4.5-2.6-4.5 5.3-.7L12 2.5Zm0 5.8L8.8 12l3.2 3.7 3.2-3.7L12 8.3Z",
      },
    ],
  }),
  glm: Object.freeze({
    id: "glm",
    label: "GLM (Zhipu)",
    color: "#0EA5E9",
    // GLM geometric Z prism.
    shapes: [
      {
        tag: "path",
        d: "M4.5 5.2h15v3.2l-9.2 7.2h9.2v3.2h-15v-3.2l9.2-7.2H4.5V5.2Z",
      },
    ],
  }),
  antigravity: Object.freeze({
    id: "antigravity",
    label: "Antigravity",
    color: "#38BDF8",
    // Rising chevron wing + floating star dot.
    shapes: [
      {
        tag: "path",
        d: "M12 4.2 20 19.2h-3.4l-4.6-8.9-4.6 8.9H4L12 4.2Z",
      },
      {
        tag: "circle",
        cx: "12",
        cy: "16.4",
        r: "2.1",
      },
    ],
  }),
  ollama: Object.freeze({
    id: "ollama",
    label: "Ollama (Local)",
    color: "#64748B",
    // Clean llama head silhouette with tall ears.
    shapes: [
      {
        tag: "path",
        d: "M8.2 3.5c1.1 0 1.8 1.2 1.8 3.1v1.7h4V6.6c0-1.9.7-3.1 1.8-3.1s1.9 1.4 1.9 3.6v6.2c0 3.7-2.4 6.5-5.7 6.5s-5.7-2.8-5.7-6.5V7.1c0-2.2.8-3.6 1.9-3.6Z",
      },
      { tag: "circle", cx: "9.8", cy: "12.8", r: "1", fill: "var(--surface, #ffffff)" },
      { tag: "circle", cx: "14.2", cy: "12.8", r: "1", fill: "var(--surface, #ffffff)" },
    ],
  }),
  lmstudio: Object.freeze({
    id: "lmstudio",
    label: "LM Studio (Local)",
    color: "#8B5CF6",
    // Crisp isometric cube.
    shapes: [
      {
        tag: "path",
        d: "M12 3 20 7.4v9.2L12 21l-8-4.4V7.4L12 3Zm0 2.5L6.5 8.5 12 11.5l5.5-3L12 5.5Zm-6 4.7v5.1l5 2.8v-5.1l-5-2.8Zm12 0-5 2.8v5.1l5-2.8v-5.1Z",
      },
    ],
  }),
  generic: Object.freeze({
    id: "generic",
    label: "Model",
    color: "currentColor",
    shapes: [
      {
        tag: "path",
        d: "M12 4 19 12l-7 8-7-8 7-8Zm0 3.6L8.2 12 12 16.4 15.8 12 12 7.6Z",
      },
    ],
  }),
});

/** Detect the brand icon from a model ID, label, provider or agent name. Model name wins over wrapper agent. */
export function providerForModel(input) {
  if (typeof input === "string") return providerForModel({ model: input, label: input });
  if (!input || typeof input !== "object") return "generic";

  const modelText = [input.model, input.label].filter((s) => typeof s === "string" && s).join(" ").toLowerCase();
  const fromModel = matchFamily(modelText);
  if (fromModel) return fromModel;

  const providerText = typeof input.provider === "string" ? input.provider.toLowerCase() : "";
  const fromProvider = matchProvider(providerText);
  if (fromProvider) return fromProvider;

  const agentText = typeof input.agent === "string" ? input.agent.toLowerCase() : "";
  const fromAgent = matchAgent(agentText);
  if (fromAgent) return fromAgent;

  if (input.alibaba === true) return "deepseek";
  return "generic";
}

function matchFamily(text) {
  if (!text) return "";
  if (/\bdeepseek\b|deepseek[-_/\s]/i.test(text)) return "deepseek";
  if (/\b(claude|opus|sonnet|haiku|anthropic)\b|claude[-_/\s]/i.test(text)) return "claude";
  if (/\b(gemini|helium|neon|carbon|hydrogen)\b|gemini[-_/\s]/i.test(text)) return "gemini";
  if (/\b(gpt|codex|astra|openai|o1|o3|o4)\b|gpt[-_/\s]|o[134]-/i.test(text)) return "openai";
  if (/\bqwen\b|qwen[-_/\s\d]/i.test(text)) return "qwen";
  if (/\b(glm|zhipu|chatglm)\b|glm[-_/\s\d]/i.test(text)) return "glm";
  if (/\bantigravity\b/i.test(text)) return "antigravity";
  if (/\bollama\b/i.test(text)) return "ollama";
  if (/\blm[\s-]?studio\b/i.test(text)) return "lmstudio";
  return "";
}

function matchProvider(text) {
  if (!text) return "";
  if (text.includes("ollama")) return "ollama";
  if (text.includes("lmstudio") || text.includes("lm-studio")) return "lmstudio";
  if (text.includes("deepseek")) return "deepseek";
  if (text.includes("anthropic") || text.includes("claude")) return "claude";
  if (text.includes("google") || text.includes("gemini")) return "gemini";
  if (text.includes("openai") || text.includes("codex")) return "openai";
  if (text.includes("qwen") || text.includes("dashscope")) return "qwen";
  if (text.includes("zhipu") || text.includes("glm")) return "glm";
  return "";
}

function matchAgent(text) {
  if (!text) return "";
  if (text === "deepseek" || text === "dsh") return "deepseek";
  if (text === "claude" || text === "claude_code" || text === "claude-code") return "claude";
  if (text === "gemini") return "gemini";
  if (text === "codex" || text === "openai") return "openai";
  if (text === "qwen") return "qwen";
  if (text === "glm") return "glm";
  if (text === "antigravity" || text === "agy") return "antigravity";
  if (text === "ollama") return "ollama";
  if (text === "lmstudio") return "lmstudio";
  return "";
}

export function providerLabel(id) {
  return PROVIDER_META[id]?.label ?? PROVIDER_META.generic.label;
}

export function providerColor(id) {
  return PROVIDER_META[id]?.color ?? PROVIDER_META.generic.color;
}

/** Pure DOM inline SVG icon for a model's provider. Uses createElementNS only (CSP-safe). */
export function makeProviderIcon(idOrInfo, { size = 16, decorative = true } = {}) {
  const id = typeof idOrInfo === "string" && Object.hasOwn(PROVIDER_META, idOrInfo)
    ? idOrInfo
    : providerForModel(idOrInfo);
  const meta = PROVIDER_META[id] ?? PROVIDER_META.generic;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("class", `provider-icon is-${meta.id}`);
  svg.dataset.provider = meta.id;
  if (decorative) {
    svg.setAttribute("aria-hidden", "true");
  } else {
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", meta.label);
  }
  svg.setAttribute("focusable", "false");
  for (const spec of meta.shapes) {
    const node = document.createElementNS(SVG_NS, spec.tag);
    for (const [attr, value] of Object.entries(spec)) {
      if (attr === "tag") continue;
      node.setAttribute(attr, value);
    }
    if (!spec.fill) node.setAttribute("fill", meta.color);
    svg.append(node);
  }
  return svg;
}

/** What provider detection needs from a canvas node. */
export function nodeProviderInfo(node) {
  if (!node || typeof node !== "object") return null;
  return {
    agent: node.agent ?? node.call?.info?.agent ?? node.session?.harness,
    model: node.model,
    provider: node.provider,
    label: node.modelLabel,
  };
}

/** Draws the provider icon of `info` into `slot` only when the provider changed. Returns the provider id. */
export function syncProviderIcon(slot, info, size = 16) {
  const isId = typeof info === "string";
  const hasKnown = isId
    ? info.trim().length > 0
    : Boolean(info) && typeof info === "object"
      && [info.agent, info.model, info.label].some((value) => typeof value === "string" && value.trim());
  const key = hasKnown ? providerForModel(info) : "";
  if ((slot.dataset.provider ?? "") === key) return key;
  slot.dataset.provider = key;
  slot.replaceChildren(...(key ? [makeProviderIcon(key, { size })] : []));
  return key;
}
