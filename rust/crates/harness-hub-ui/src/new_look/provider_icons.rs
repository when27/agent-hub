//! Which provider a model comes from, and that provider's own logo. The browser page has the same rules in
//! `src/harness-hub/page/new-look/provider-icons.js`, compared through `rust/fixtures/provider-icons.json`, and the same
//! pictures, made by `dev/cut-provider-icons.js`.

use crate::state::Node;
use eframe::egui::{
    Color32, ColorImage, Context, Id, Painter, Rect, TextureHandle, TextureOptions, pos2,
};
use std::sync::Arc;

macro_rules! logo {
    ($id:literal) => {
        include_bytes!(concat!(
            "../../../../../src/harness-hub/page/providers/",
            $id,
            ".png"
        ))
    };
}

/// The brand icon families that a model or an agent can belong to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Provider {
    DeepSeek,
    Claude,
    Gemini,
    OpenAi,
    Qwen,
    Glm,
    Antigravity,
    Ollama,
    LmStudio,
    Generic,
}

impl Provider {
    /// Every provider in the order of the page's `PROVIDER_IDS`.
    pub const ALL: [Provider; 10] = [
        Self::DeepSeek,
        Self::Claude,
        Self::Gemini,
        Self::OpenAi,
        Self::Qwen,
        Self::Glm,
        Self::Antigravity,
        Self::Ollama,
        Self::LmStudio,
        Self::Generic,
    ];

    /// The id that the page uses in `data-provider`, the fixtures and settings.
    pub fn id(self) -> &'static str {
        match self {
            Self::DeepSeek => "deepseek",
            Self::Claude => "claude",
            Self::Gemini => "gemini",
            Self::OpenAi => "openai",
            Self::Qwen => "qwen",
            Self::Glm => "glm",
            Self::Antigravity => "antigravity",
            Self::Ollama => "ollama",
            Self::LmStudio => "lmstudio",
            Self::Generic => "generic",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|provider| provider.id() == id)
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::DeepSeek => "DeepSeek",
            Self::Claude => "Claude (Anthropic)",
            Self::Gemini => "Gemini (Google)",
            Self::OpenAi => "OpenAI / Codex",
            Self::Qwen => "Qwen (Alibaba)",
            Self::Glm => "GLM (Zhipu)",
            Self::Antigravity => "Antigravity",
            Self::Ollama => "Ollama (Local)",
            Self::LmStudio => "LM Studio (Local)",
            Self::Generic => "Model",
        }
    }

    fn picture(self) -> &'static [u8] {
        match self {
            Self::DeepSeek => logo!("deepseek"),
            Self::Claude => logo!("claude"),
            Self::Gemini => logo!("gemini"),
            Self::OpenAi => logo!("openai"),
            Self::Qwen => logo!("qwen"),
            Self::Glm => logo!("glm"),
            Self::Antigravity => logo!("antigravity"),
            Self::Ollama => logo!("ollama"),
            Self::LmStudio => logo!("lmstudio"),
            Self::Generic => logo!("generic"),
        }
    }

    /// The logo has no colours of its own, so it takes the colour of the text.
    pub fn is_plain(self) -> bool {
        matches!(
            self,
            Self::OpenAi | Self::Glm | Self::Ollama | Self::LmStudio | Self::Generic
        )
    }
}

/// Detect the brand icon from a model ID, label, provider or agent name. The model name wins over a
/// wrapper agent.
pub fn provider_for_model(
    agent: Option<&str>,
    model: Option<&str>,
    provider: Option<&str>,
    label: Option<&str>,
    alibaba: bool,
) -> Provider {
    let model_text = [model, label]
        .into_iter()
        .flatten()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if let Some(family) = match_family(&model_text) {
        return family;
    }
    if let Some(found) = provider.and_then(match_provider) {
        return found;
    }
    if let Some(found) = agent.and_then(match_agent) {
        return found;
    }
    if alibaba {
        return Provider::DeepSeek;
    }
    Provider::Generic
}

/// The brand icon of the model or agent of a card, when any is known.
pub fn node_provider(node: &Node) -> Option<Provider> {
    let has_known = [node.harness.as_str(), node.model.as_str()]
        .iter()
        .any(|value| !value.trim().is_empty());
    has_known.then(|| provider_for_model(Some(&node.harness), Some(&node.model), None, None, false))
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// JavaScript's `\bword\b` for an ASCII word on lowercased text.
fn contains_word(text: &str, word: &str) -> bool {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(found) = text[from..].find(word) {
        let start = from + found;
        let end = start + word.len();
        let before = start == 0 || !is_word_byte(bytes[start - 1]);
        let after = end == bytes.len() || !is_word_byte(bytes[end]);
        if before && after {
            return true;
        }
        from = end;
        if from >= text.len() {
            break;
        }
    }
    false
}

/// `word` followed directly by one of `extra`, as in `deepseek[-_/\s]`.
fn followed_by(text: &str, word: &str, extra: impl Fn(char) -> bool) -> bool {
    let mut from = 0;
    while let Some(found) = text[from..].find(word) {
        let start = from + found;
        let rest = &text[start + word.len()..];
        if let Some(next) = rest.chars().next()
            && extra(next)
        {
            return true;
        }
        from = start + word.len();
        if from >= text.len() {
            break;
        }
    }
    false
}

fn family_separator(letter: char) -> bool {
    matches!(letter, '-' | '_' | '/') || letter.is_whitespace()
}

fn model_or_effort_separator(letter: char) -> bool {
    family_separator(letter) || letter.is_ascii_digit()
}

fn match_family(text: &str) -> Option<Provider> {
    if text.is_empty() {
        return None;
    }
    if contains_word(text, "deepseek") || followed_by(text, "deepseek", family_separator) {
        return Some(Provider::DeepSeek);
    }
    if ["claude", "opus", "sonnet", "haiku", "anthropic"]
        .iter()
        .any(|word| contains_word(text, word))
        || followed_by(text, "claude", family_separator)
    {
        return Some(Provider::Claude);
    }
    if ["gemini", "helium", "neon", "carbon", "hydrogen"]
        .iter()
        .any(|word| contains_word(text, word))
        || followed_by(text, "gemini", family_separator)
    {
        return Some(Provider::Gemini);
    }
    if ["gpt", "codex", "astra", "openai", "o1", "o3", "o4"]
        .iter()
        .any(|word| contains_word(text, word))
        || followed_by(text, "gpt", family_separator)
        || ["o1-", "o3-", "o4-"].iter().any(|part| text.contains(part))
    {
        return Some(Provider::OpenAi);
    }
    if contains_word(text, "qwen") || followed_by(text, "qwen", model_or_effort_separator) {
        return Some(Provider::Qwen);
    }
    if ["glm", "zhipu", "chatglm"]
        .iter()
        .any(|word| contains_word(text, word))
        || followed_by(text, "glm", model_or_effort_separator)
    {
        return Some(Provider::Glm);
    }
    if contains_word(text, "antigravity") {
        return Some(Provider::Antigravity);
    }
    if contains_word(text, "ollama") {
        return Some(Provider::Ollama);
    }
    if contains_word(text, "lmstudio")
        || contains_word(text, "lm-studio")
        || contains_word(text, "lm studio")
    {
        return Some(Provider::LmStudio);
    }
    None
}

fn match_provider(text: &str) -> Option<Provider> {
    if text.is_empty() {
        return None;
    }
    let text = text.to_lowercase();
    let has = |part: &str| text.contains(part);
    if has("ollama") {
        return Some(Provider::Ollama);
    }
    if has("lmstudio") || has("lm-studio") {
        return Some(Provider::LmStudio);
    }
    if has("deepseek") {
        return Some(Provider::DeepSeek);
    }
    if has("anthropic") || has("claude") {
        return Some(Provider::Claude);
    }
    if has("google") || has("gemini") {
        return Some(Provider::Gemini);
    }
    if has("openai") || has("codex") {
        return Some(Provider::OpenAi);
    }
    if has("qwen") || has("dashscope") {
        return Some(Provider::Qwen);
    }
    if has("zhipu") || has("glm") {
        return Some(Provider::Glm);
    }
    None
}

fn match_agent(text: &str) -> Option<Provider> {
    if text.is_empty() {
        return None;
    }
    let text = text.to_lowercase();
    match text.as_str() {
        "deepseek" | "dsh" => Some(Provider::DeepSeek),
        "claude" | "claude_code" | "claude-code" => Some(Provider::Claude),
        "gemini" => Some(Provider::Gemini),
        "codex" | "openai" => Some(Provider::OpenAi),
        "qwen" => Some(Provider::Qwen),
        "glm" => Some(Provider::Glm),
        "antigravity" | "agy" => Some(Provider::Antigravity),
        "ollama" => Some(Provider::Ollama),
        "lmstudio" => Some(Provider::LmStudio),
        _ => None,
    }
}

/// The smallest copy of a logo has at most this many pixels on a side.
const SMALLEST_SIDE: usize = 16;

/// Half as wide and high. Each pixel is the average of four.
fn halve(picture: &ColorImage) -> ColorImage {
    let [width, height] = picture.resolution().map(|side| side / 2);
    let pixels = (0..width * height).map(|at| {
        let (x, y) = (at % width * 2, at / width * 2);
        let four = [(0, 0), (1, 0), (0, 1), (1, 1)].map(|(dx, dy)| picture[(x + dx, y + dy)]);
        let channel = |index: usize| {
            let sum: u16 = four.iter().map(|pixel| u16::from(pixel[index])).sum();
            u8::try_from((sum + 2) / 4).unwrap_or(u8::MAX)
        };
        Color32::from_rgba_premultiplied(channel(0), channel(1), channel(2), channel(3))
    });
    ColorImage::new([width, height], pixels.collect())
}

/// The logo in several sizes, the largest first, because a picture that shrinks a lot in one step looks ragged.
pub(super) fn logo_copies(ctx: &Context, provider: Provider) -> Arc<Vec<TextureHandle>> {
    let id = Id::unique(("provider logo", provider));
    if let Some(copies) = ctx.data(|data| data.get_temp(id)) {
        return copies;
    }
    let file = eframe::icon_data::from_png_bytes(provider.picture())
        .expect("the logos are part of the program");
    let size = [file.width as usize, file.height as usize];
    let mut picture = ColorImage::from_rgba_unmultiplied(size, &file.rgba);
    let mut copies = Vec::new();
    loop {
        let name = format!("{} {}", provider.id(), picture.width());
        copies.push(ctx.load_texture(name, picture.clone(), TextureOptions::LINEAR));
        if picture.width() <= SMALLEST_SIDE {
            break;
        }
        picture = halve(&picture);
    }
    let copies = Arc::new(copies);
    ctx.data_mut(|data| data.insert_temp(id, Arc::clone(&copies)));
    copies
}

/// Paints the logo of `provider` into `rect`. `fg` is the colour of the text.
pub fn paint_provider_icon(painter: &Painter, rect: Rect, provider: Provider, fg: Color32) {
    let copies = logo_copies(painter.ctx(), provider);
    let needed = rect.width() * painter.ctx().pixels_per_point();
    let copy = copies
        .iter()
        .rev()
        .find(|copy| copy.resolution_vec2().x >= needed)
        .unwrap_or(&copies[0]);
    let whole = Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0));
    let tint = if provider.is_plain() {
        fg
    } else {
        Color32::WHITE
    };
    painter.image(copy.id(), rect, whole, tint);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_names_win_over_providers_and_agents() {
        let cases: [(&str, &str, &str, &str, bool, Provider); 23] = [
            ("", "deepseek-v3", "", "", false, Provider::DeepSeek),
            ("", "deepseek-r1", "", "", false, Provider::DeepSeek),
            ("", "claude-opus-4-6", "", "", false, Provider::Claude),
            ("claude", "opus", "", "", false, Provider::Claude),
            ("", "gemini-2.5-pro", "", "", false, Provider::Gemini),
            ("", "gpt-5.4", "", "", false, Provider::OpenAi),
            ("codex", "", "", "", false, Provider::OpenAi),
            ("", "qwen3-max", "", "", false, Provider::Qwen),
            ("", "glm-5.4", "", "", false, Provider::Glm),
            ("codex", "claude-opus", "", "", false, Provider::Claude),
            (
                "antigravity",
                "custom-model",
                "",
                "",
                false,
                Provider::Antigravity,
            ),
            ("", "", "ollama", "", false, Provider::Ollama),
            ("", "", "lm-studio", "", false, Provider::LmStudio),
            ("", "", "deepseek", "", false, Provider::DeepSeek),
            ("qwen", "", "", "", false, Provider::Qwen),
            ("glm", "", "", "", false, Provider::Glm),
            ("acme", "mystery", "", "", false, Provider::Generic),
            ("", "", "", "", false, Provider::Generic),
            ("deepseek", "", "", "", true, Provider::DeepSeek),
            ("acme", "mystery", "", "", true, Provider::DeepSeek),
            ("", "", "", "Claude Opus", false, Provider::Claude),
            ("", "", "anthropic", "", false, Provider::Claude),
            ("", "", "", "LM Studio", false, Provider::LmStudio),
        ];
        fn opt(text: &str) -> Option<&str> {
            (!text.is_empty()).then_some(text)
        }
        for (agent, model, provider, label, alibaba, expected) in cases {
            assert_eq!(
                provider_for_model(opt(agent), opt(model), opt(provider), opt(label), alibaba),
                expected,
                "{agent:?} {model:?} {provider:?} {label:?} {alibaba}"
            );
        }
    }

    #[test]
    fn every_provider_has_an_id_and_a_label() {
        let ids: Vec<&str> = Provider::ALL.iter().map(|provider| provider.id()).collect();
        assert_eq!(
            ids,
            vec![
                "deepseek",
                "claude",
                "gemini",
                "openai",
                "qwen",
                "glm",
                "antigravity",
                "ollama",
                "lmstudio",
                "generic"
            ]
        );
        for provider in Provider::ALL {
            assert_eq!(Provider::from_id(provider.id()), Some(provider));
            assert!(!provider.label().is_empty());
        }
    }

    #[test]
    fn every_provider_paints_cleanly_at_any_size() {
        let ctx = eframe::egui::Context::default();
        for size in [0.0, 12.0, 16.0, 24.0, 300.0] {
            let mut output = ctx.run_ui(Default::default(), |ui| {
                let painter = ui.painter();
                let fg = Color32::WHITE;
                for (index, provider) in Provider::ALL.into_iter().enumerate() {
                    let rect = Rect::from_min_size(
                        pos2(index as f32 * (size + 4.0), 0.0),
                        eframe::egui::Vec2::splat(size),
                    );
                    paint_provider_icon(painter, rect, provider, fg);
                }
            });
            output.textures_delta.clear();
            if size > 0.0 {
                assert!(!output.shapes.is_empty(), "size {size}");
            }
        }
    }

    #[test]
    fn a_logo_is_kept_in_halves_and_keeps_its_colour() {
        let ctx = Context::default();
        for provider in Provider::ALL {
            let sides: Vec<usize> = logo_copies(&ctx, provider)
                .iter()
                .map(|copy| copy.resolution()[0])
                .collect();
            assert_eq!(sides, [128, 64, 32, 16], "{provider:?}");
        }
        let ink = Color32::from_rgb(200, 100, 50);
        let clear = Color32::TRANSPARENT;
        let half = halve(&ColorImage::new(
            [4, 2],
            vec![ink, ink, ink, clear, ink, ink, clear, clear],
        ));
        assert_eq!(half.resolution(), [2, 1]);
        assert_eq!(half.pixels()[0], ink);
        assert_eq!(
            half.pixels()[1],
            Color32::from_rgba_premultiplied(50, 25, 13, 64)
        );
    }
}
