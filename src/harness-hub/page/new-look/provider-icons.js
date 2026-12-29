// Which provider a model comes from, and that provider's own logo. The pictures in ../providers/ are made by
// dev/cut-provider-icons.js, and the native window has the same ones. The rules are mirrored in
// rust/crates/harness-hub-ui/src/new_look/provider_icons.rs and checked via fixtures.

/** `isPlain`: the logo has no colours of its own, so it takes the colour of the text. See .provider-icon in base.css. */
export const PROVIDER_META = Object.freeze({
  deepseek: { label: "DeepSeek", isPlain: false },
  claude: { label: "Claude (Anthropic)", isPlain: false },
  gemini: { label: "Gemini (Google)", isPlain: false },
  openai: { label: "OpenAI / Codex", isPlain: true },
  qwen: { label: "Qwen (Alibaba)", isPlain: false },
  glm: { label: "GLM (Zhipu)", isPlain: true },
  antigravity: { label: "Antigravity", isPlain: false },
  ollama: { label: "Ollama (Local)", isPlain: true },
  lmstudio: { label: "LM Studio (Local)", isPlain: true },
  generic: { label: "Model", isPlain: true },
});
export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDER_META));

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

/** The logo of a model's provider, `size` pixels wide. */
export function makeProviderIcon(idOrInfo, { size = 16, decorative = true } = {}) {
  const id = typeof idOrInfo === "string" && Object.hasOwn(PROVIDER_META, idOrInfo)
    ? idOrInfo
    : providerForModel(idOrInfo);
  const icon = document.createElement("span");
  icon.className = "provider-icon";
  icon.classList.toggle("is-plain", PROVIDER_META[id].isPlain);
  icon.dataset.provider = id;
  icon.style.width = `${size}px`;
  icon.style.height = `${size}px`;
  icon.style.setProperty("--logo", `url("/page/providers/${id}.png")`);
  if (decorative) {
    icon.setAttribute("aria-hidden", "true");
  } else {
    icon.setAttribute("role", "img");
    icon.setAttribute("aria-label", PROVIDER_META[id].label);
  }
  return icon;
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
