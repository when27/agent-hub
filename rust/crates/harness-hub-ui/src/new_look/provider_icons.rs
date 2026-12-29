//! Model provider brand icons and provider detection. The browser page has the same rules in
//! `src/harness-hub/page/new-look/provider-icons.js`, compared through `rust/fixtures/provider-icons.json`.

use crate::state::Node;
use eframe::egui::epaint::{Mesh, Vertex, WHITE_UV};
use eframe::egui::{Color32, Painter, Pos2, Rect, Shape, Stroke, pos2};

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

    /// The brand colour, or `None` for the generic icon which uses the text colour.
    pub fn brand_color(self) -> Option<Color32> {
        let hex = match self {
            Self::DeepSeek => 0x4D6BFE,
            Self::Claude => 0xD97757,
            Self::Gemini => 0x4285F4,
            Self::OpenAi => 0x10A37F,
            Self::Qwen => 0x615CED,
            Self::Glm => 0x0EA5E9,
            Self::Antigravity => 0x38BDF8,
            Self::Ollama => 0x64748B,
            Self::LmStudio => 0x8B5CF6,
            Self::Generic => return None,
        };
        Some(Color32::from_rgb(
            (hex >> 16) as u8,
            (hex >> 8) as u8,
            hex as u8,
        ))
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

/// Paint the crisp vector brand icon of `provider` into `rect`. `surface` fills the hollow centre, `fg`
/// is the colour of the generic diamond.
pub fn paint_provider_icon(
    painter: &Painter,
    rect: Rect,
    provider: Provider,
    surface: Color32,
    fg: Color32,
) {
    if rect.width() <= 0.0 || rect.height() <= 0.0 {
        return;
    }
    let color = provider.brand_color().unwrap_or(fg);
    let scale = |x: f32, y: f32| -> Pos2 {
        pos2(
            rect.left() + x / 24.0 * rect.width(),
            rect.top() + y / 24.0 * rect.height(),
        )
    };
    let points =
        |list: &[(f32, f32)]| -> Vec<Pos2> { list.iter().map(|&(x, y)| scale(x, y)).collect() };
    match provider {
        Provider::DeepSeek => paint_deepseek(painter, &scale, color, surface),
        Provider::Claude => paint_claude(painter, &scale, color),
        Provider::Gemini => paint_gemini(painter, &scale, color),
        Provider::OpenAi => paint_openai(painter, &scale, color, surface),
        Provider::Qwen => paint_qwen(painter, &points, &scale, color, surface),
        Provider::Glm => paint_glm(painter, &points, color),
        Provider::Antigravity => paint_antigravity(painter, &points, &scale, color),
        Provider::Ollama => paint_ollama(painter, &points, &scale, color, surface),
        Provider::LmStudio => paint_lmstudio(painter, &points, color, surface),
        Provider::Generic => paint_generic(painter, &points, fg, surface),
    }
}

fn fill_convex(painter: &Painter, points: &[Pos2], color: Color32) {
    if points.len() < 3 {
        return;
    }
    painter.add(Shape::convex_polygon(points.to_vec(), color, Stroke::NONE));
}

/// A filled shape that may be concave, as triangles around `center`.
fn fill_fan(painter: &Painter, boundary: &[Pos2], center: Pos2, color: Color32) {
    let count = boundary.len();
    if count < 3 {
        return;
    }
    let mut mesh = Mesh::default();
    let mut add = |pos: Pos2| {
        mesh.vertices.push(Vertex {
            pos,
            uv: WHITE_UV,
            color,
        });
    };
    add(center);
    for point in boundary {
        add(*point);
    }
    for index in 0..count {
        let next = (index + 1) % count;
        mesh.indices
            .extend_from_slice(&[0, (index + 1) as u32, (next + 1) as u32]);
    }
    painter.add(Shape::mesh(mesh));
}

fn fill_circle(painter: &Painter, center: Pos2, radius: f32, color: Color32) {
    if radius > 0.0 {
        painter.circle_filled(center, radius, color);
    }
}

fn fill_ellipse(painter: &Painter, center: Pos2, rx: f32, ry: f32, color: Color32) {
    let mut boundary = Vec::with_capacity(32);
    for step in 0..32 {
        let angle = std::f32::consts::TAU * step as f32 / 32.0;
        boundary.push(pos2(
            center.x + rx * angle.cos(),
            center.y + ry * angle.sin(),
        ));
    }
    fill_fan(painter, &boundary, center, color);
}

fn paint_deepseek(
    painter: &Painter,
    scale: &impl Fn(f32, f32) -> Pos2,
    color: Color32,
    surface: Color32,
) {
    // Swept tail on the left.
    fill_convex(
        painter,
        &[
            scale(8.6, 12.1),
            scale(5.3, 9.1),
            scale(3.9, 10.4),
            scale(6.9, 13.7),
        ],
        color,
    );
    fill_convex(
        painter,
        &[
            scale(8.4, 13.2),
            scale(4.0, 15.6),
            scale(5.2, 17.0),
            scale(8.3, 14.5),
        ],
        color,
    );
    // Arched body and rounded forehead.
    let body = scale(13.1, 13.0);
    let radius = (scale(1.0, 0.0).x - scale(0.0, 0.0).x).max(0.0);
    fill_ellipse(painter, body, 5.8 * radius, 4.7 * radius, color);
    fill_circle(painter, scale(17.4, 13.0), 4.1 * radius, color);
    // A small dorsal fin.
    fill_convex(
        painter,
        &[scale(11.0, 8.9), scale(12.9, 6.8), scale(13.7, 9.2)],
        color,
    );
    // The eye.
    fill_circle(painter, scale(16.6, 11.6), 1.15 * radius, surface);
}

fn paint_claude(painter: &Painter, scale: &impl Fn(f32, f32) -> Pos2, color: Color32) {
    // The Greek Lambda: two angled legs, a crossbar and the parallel right pillar.
    fill_convex(
        painter,
        &[
            scale(8.3, 4.5),
            scale(9.9, 4.5),
            scale(6.2, 19.5),
            scale(3.6, 19.5),
        ],
        color,
    );
    fill_convex(
        painter,
        &[
            scale(9.6, 4.5),
            scale(11.2, 4.5),
            scale(16.7, 19.5),
            scale(14.1, 19.5),
        ],
        color,
    );
    fill_convex(
        painter,
        &[
            scale(7.9, 14.2),
            scale(13.0, 14.2),
            scale(12.6, 16.3),
            scale(7.7, 16.3),
        ],
        color,
    );
    fill_convex(
        painter,
        &[
            scale(14.3, 4.5),
            scale(17.2, 4.5),
            scale(22.4, 19.5),
            scale(19.5, 19.5),
        ],
        color,
    );
}

fn paint_gemini(painter: &Painter, scale: &impl Fn(f32, f32) -> Pos2, color: Color32) {
    // A 4-point sparkle with concave quadratic sides.
    let corners = [(12.0, 2.2), (21.8, 12.0), (12.0, 21.8), (2.2, 12.0)];
    let mut boundary = Vec::with_capacity(32);
    for index in 0..4 {
        let (ax, ay) = corners[index];
        let (bx, by) = corners[(index + 1) % 4];
        for step in 0..8 {
            let t = step as f32 / 8.0;
            let (left, middle, right) = ((1.0 - t) * (1.0 - t), 2.0 * (1.0 - t) * t, t * t);
            let x = left * ax + middle * 12.0 + right * bx;
            let y = left * ay + middle * 12.0 + right * by;
            boundary.push(scale(x, y));
        }
    }
    fill_fan(painter, &boundary, scale(12.0, 12.0), color);
}

fn paint_openai(
    painter: &Painter,
    scale: &impl Fn(f32, f32) -> Pos2,
    color: Color32,
    surface: Color32,
) {
    // Six petals around a hollow hexagon.
    let unit = (scale(1.0, 0.0).x - scale(0.0, 0.0).x).max(0.0);
    for petal in 0..6 {
        let angle = std::f32::consts::TAU * petal as f32 / 6.0 - std::f32::consts::FRAC_PI_2;
        let center = scale(12.0 + 5.2 * angle.cos(), 12.0 + 5.2 * angle.sin());
        fill_circle(painter, center, 3.35 * unit, color);
    }
    let mut hole = Vec::with_capacity(6);
    for corner in 0..6 {
        let angle = std::f32::consts::TAU * corner as f32 / 6.0 + std::f32::consts::FRAC_PI_6;
        hole.push(scale(12.0 + 3.2 * angle.cos(), 12.0 + 3.2 * angle.sin()));
    }
    fill_convex(painter, &hole, surface);
}

fn paint_qwen(
    painter: &Painter,
    points: &impl Fn(&[(f32, f32)]) -> Vec<Pos2>,
    scale: &impl Fn(f32, f32) -> Pos2,
    color: Color32,
    surface: Color32,
) {
    let outer = points(&[
        (12.0, 2.5),
        (15.2, 6.8),
        (20.5, 7.5),
        (17.9, 12.0),
        (20.5, 16.5),
        (15.2, 17.2),
        (12.0, 21.5),
        (8.8, 17.2),
        (3.5, 16.5),
        (6.1, 12.0),
        (3.5, 7.5),
        (8.8, 6.8),
    ]);
    fill_fan(painter, &outer, scale(12.0, 12.0), color);
    let hole = points(&[(12.0, 8.3), (15.2, 12.0), (12.0, 15.7), (8.8, 12.0)]);
    fill_convex(painter, &hole, surface);
}

fn paint_glm(painter: &Painter, points: &impl Fn(&[(f32, f32)]) -> Vec<Pos2>, color: Color32) {
    // The geometric Z prism: top bar, diagonal band and bottom bar.
    let top = points(&[(4.5, 5.2), (19.5, 5.2), (19.5, 8.4), (4.5, 8.4)]);
    let diagonal = points(&[(13.7, 8.4), (19.5, 8.4), (10.3, 15.6), (4.5, 15.6)]);
    let bottom = points(&[(4.5, 15.6), (19.5, 15.6), (19.5, 18.8), (4.5, 18.8)]);
    for part in [top, diagonal, bottom] {
        fill_convex(painter, &part, color);
    }
}

fn paint_antigravity(
    painter: &Painter,
    points: &impl Fn(&[(f32, f32)]) -> Vec<Pos2>,
    scale: &impl Fn(f32, f32) -> Pos2,
    color: Color32,
) {
    // A rising chevron wing with a centred dot below.
    let left = points(&[(12.0, 4.2), (12.0, 10.3), (7.4, 19.2), (4.0, 19.2)]);
    let right = points(&[(12.0, 4.2), (20.0, 19.2), (16.6, 19.2), (12.0, 10.3)]);
    fill_convex(painter, &left, color);
    fill_convex(painter, &right, color);
    let unit = (scale(1.0, 0.0).x - scale(0.0, 0.0).x).max(0.0);
    fill_circle(painter, scale(12.0, 16.4), 2.1 * unit, color);
}

fn paint_ollama(
    painter: &Painter,
    points: &impl Fn(&[(f32, f32)]) -> Vec<Pos2>,
    scale: &impl Fn(f32, f32) -> Pos2,
    color: Color32,
    surface: Color32,
) {
    // Two tall ears and the llama's head with two eye dots.
    let left_ear = points(&[(8.2, 3.5), (9.9, 3.5), (10.2, 9.0), (8.4, 9.0)]);
    let right_ear = points(&[(14.1, 3.5), (15.8, 3.5), (15.6, 9.0), (13.8, 9.0)]);
    fill_convex(painter, &left_ear, color);
    fill_convex(painter, &right_ear, color);
    let unit = (scale(1.0, 0.0).x - scale(0.0, 0.0).x).max(0.0);
    fill_ellipse(painter, scale(12.0, 13.2), 5.7 * unit, 5.9 * unit, color);
    fill_circle(painter, scale(9.8, 12.8), 1.0 * unit, surface);
    fill_circle(painter, scale(14.2, 12.8), 1.0 * unit, surface);
}

fn paint_lmstudio(
    painter: &Painter,
    points: &impl Fn(&[(f32, f32)]) -> Vec<Pos2>,
    color: Color32,
    surface: Color32,
) {
    let outer = points(&[
        (12.0, 3.0),
        (20.0, 7.4),
        (20.0, 16.6),
        (12.0, 21.0),
        (4.0, 16.6),
        (4.0, 7.4),
    ]);
    fill_convex(painter, &outer, color);
    // Three isometric faces cut out of the hexagon leave a crisp cube outline.
    for face in [
        [(12.0, 5.5), (17.5, 8.5), (12.0, 11.5), (6.5, 8.5)],
        [(6.0, 12.2), (11.0, 15.0), (11.0, 20.1), (6.0, 17.3)],
        [(18.0, 12.2), (13.0, 15.0), (13.0, 20.1), (18.0, 17.3)],
    ] {
        fill_convex(painter, &points(&face), surface);
    }
}

fn paint_generic(
    painter: &Painter,
    points: &impl Fn(&[(f32, f32)]) -> Vec<Pos2>,
    fg: Color32,
    surface: Color32,
) {
    let outer = points(&[(12.0, 4.0), (19.0, 12.0), (12.0, 20.0), (5.0, 12.0)]);
    let inner = points(&[(12.0, 7.6), (15.8, 12.0), (12.0, 16.4), (8.2, 12.0)]);
    fill_convex(painter, &outer, fg);
    fill_convex(painter, &inner, surface);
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
    fn every_provider_has_an_id_label_and_brand_colour() {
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
        assert_eq!(
            Provider::DeepSeek.brand_color(),
            Some(Color32::from_rgb(0x4D, 0x6B, 0xFE))
        );
        assert_eq!(
            Provider::Claude.brand_color(),
            Some(Color32::from_rgb(0xD9, 0x77, 0x57))
        );
        assert_eq!(Provider::Generic.brand_color(), None);
    }

    #[test]
    fn every_provider_paints_cleanly_at_any_size() {
        let ctx = eframe::egui::Context::default();
        for size in [0.0, 12.0, 16.0, 24.0, 64.0] {
            let mut output = ctx.run_ui(Default::default(), |ui| {
                let painter = ui.painter();
                let surface = Color32::from_rgb(0x3C, 0x32, 0x38);
                let fg = Color32::WHITE;
                for (index, provider) in Provider::ALL.into_iter().enumerate() {
                    let rect = Rect::from_min_size(
                        pos2(index as f32 * (size + 4.0), 0.0),
                        eframe::egui::Vec2::splat(size),
                    );
                    paint_provider_icon(painter, rect, provider, surface, fg);
                }
            });
            output.textures_delta.clear();
            if size > 0.0 {
                assert!(!output.shapes.is_empty(), "size {size}");
            }
        }
    }
}
