use super::super::style;
use super::*;
use crate::theme::LIGHT;
use hub_protocol::RoleOverride;
use serde_json::json;

fn update_status(available: bool) -> UpdateStatus {
    UpdateStatus {
        available,
        current_version: "0.6.0".to_owned(),
        latest_version: Some("0.7.0".to_owned()),
        latest_tag: Some("v0.7.0".to_owned()),
        release_url: None,
        packaged: true,
        checked_at: Some(1000.0),
        message: String::new(),
        warning: None,
    }
}

fn role(agent: &str, model: &str) -> RoleOverride {
    RoleOverride {
        agent: agent.to_owned(),
        model: Some(model.to_owned()),
        effort: Some("high".to_owned()),
        alibaba: None,
        provider: None,
        profile: None,
        label: None,
    }
}

// ---------------------------------------------------------------------------
// Pure rules

#[test]
fn every_offered_select_value_round_trips_through_hub_settings() {
    for (value, _) in &PRESET_OPTIONS {
        let mut settings = HubSettings::default();
        let raw = if value.is_empty() {
            Value::Null
        } else {
            Value::String((*value).to_owned())
        };
        let _ = settings.merge(&json!({ "preset": raw }));
        let expected = match *value {
            "" => None,
            "low" => Some(PresetId::Low),
            "medium" => Some(PresetId::Medium),
            "high" => Some(PresetId::High),
            other => panic!("unexpected preset option {other:?}"),
        };
        assert_eq!(settings.preset, expected);
        assert_eq!(preset_value(settings.preset), *value);
    }

    for (value, _) in &OPEN_OPTIONS {
        let mut settings = HubSettings::default();
        let _ = settings.merge(&json!({ "open": value }));
        let expected = match *value {
            "prompt" => OpenMode::Prompt,
            "helpers" => OpenMode::Helpers,
            "never" => OpenMode::Never,
            other => panic!("unexpected open option {other:?}"),
        };
        assert_eq!(settings.open, expected);
        assert_eq!(open_value(settings.open), *value);
    }

    for (value, _) in &REOPEN_OPTIONS {
        let mut settings = HubSettings::default();
        let _ = settings.merge(&json!({ "reopen": value }));
        let expected = match *value {
            "new-chat" => ReopenMode::NewChat,
            "prompt" => ReopenMode::Prompt,
            other => panic!("unexpected reopen option {other:?}"),
        };
        assert_eq!(settings.reopen, expected);
        assert_eq!(reopen_value(settings.reopen), *value);
    }

    for (value, _) in &THEME_OPTIONS {
        let mut settings = HubSettings::default();
        let _ = settings.merge(&json!({ "theme": value }));
        let expected = match *value {
            "system" => Theme::System,
            "light" => Theme::Light,
            "dark" => Theme::Dark,
            other => panic!("unexpected theme option {other:?}"),
        };
        assert_eq!(settings.theme, expected);
        assert_eq!(theme_value(settings.theme), *value);
    }

    for (value, _) in &SHOW_OPTIONS {
        let mut settings = HubSettings::default();
        let _ = settings.merge(&json!({ "show": value }));
        let expected = match *value {
            "task" => ShowMode::Task,
            "active" => ShowMode::Active,
            "all" => ShowMode::All,
            other => panic!("unexpected show option {other:?}"),
        };
        assert_eq!(settings.show, expected);
        assert_eq!(show_value(settings.show), *value);
    }
}

#[test]
fn error_message_trims_and_skips_blank_text() {
    assert_eq!(
        error_message(Some("  Could not save settings.  ")),
        Some("Could not save settings.")
    );
    assert_eq!(error_message(Some(" \t\n ")), None);
    assert_eq!(error_message(Some("")), None);
    assert_eq!(error_message(None), None);
}

#[test]
fn update_status_text_follows_the_page_precedence() {
    let available = update_status(true);
    assert_eq!(update_status_text(None, false, false), "Not checked yet");
    assert_eq!(
        update_status_text(Some(&available), true, false),
        "Checking GitHub releases…"
    );
    assert_eq!(
        update_status_text(Some(&available), false, true),
        "Updating Harness Hub…"
    );
    assert_eq!(
        update_status_text(Some(&available), false, false),
        "Update available: v0.7.0"
    );

    let mut status = available.clone();
    status.latest_tag = None;
    assert_eq!(
        update_status_text(Some(&status), false, false),
        "Update available: v0.7.0"
    );
    status.latest_version = None;
    assert_eq!(
        update_status_text(Some(&status), false, false),
        "Update available: a new version"
    );
    status.warning = Some("offline mirror".to_owned());
    assert_eq!(
        update_status_text(Some(&status), false, false),
        "Update available: a new version — offline mirror"
    );

    let mut idle = update_status(false);
    idle.checked_at = None;
    assert_eq!(
        update_status_text(Some(&idle), false, false),
        "Not checked yet"
    );
    idle.checked_at = Some(0.0);
    assert_eq!(
        update_status_text(Some(&idle), false, false),
        "Not checked yet"
    );
    idle.checked_at = Some(1000.0);
    assert_eq!(update_status_text(Some(&idle), false, false), "Up to date");
    idle.message = "Could not reach GitHub".to_owned();
    assert_eq!(
        update_status_text(Some(&idle), false, false),
        "Could not reach GitHub"
    );
    idle.warning = Some("GitHub unreachable".to_owned());
    assert_eq!(
        update_status_text(Some(&idle), false, false),
        "GitHub unreachable"
    );
}

#[test]
fn update_tag_and_installed_version_follow_the_page() {
    let mut status = update_status(true);
    assert_eq!(update_tag(&status), "v0.7.0");
    status.latest_tag = Some(String::new());
    assert_eq!(update_tag(&status), "v0.7.0");
    status.latest_version = Some(String::new());
    assert_eq!(update_tag(&status), "");
    status.latest_tag = None;
    status.latest_version = None;
    assert_eq!(update_tag(&status), "");

    let mut status = update_status(false);
    status.current_version = "0.5.0".to_owned();
    assert_eq!(installed_version(Some(&status), "1.2.3"), "0.5.0");
    status.current_version = String::new();
    assert_eq!(installed_version(Some(&status), "1.2.3"), "1.2.3");
    assert_eq!(installed_version(None, "1.2.3"), "1.2.3");
    assert_eq!(installed_version(None, ""), "");
}

// ---------------------------------------------------------------------------
// Headless UI

fn render_full(
    width: f32,
    height: f32,
    build: impl FnMut(&mut egui::Ui),
) -> (Vec<String>, Vec<(String, egui::Pos2)>) {
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    style::apply_visuals(&ctx, &LIGHT, egui::Theme::Light);
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(width, height),
        )),
        time: Some(0.0),
        ..Default::default()
    };
    let output = ctx.run_ui(input, build);
    let mut texts = Vec::new();
    let mut positions = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
        collect_text_positions(&clipped.shape, &mut positions);
    }
    output.drop_without_applying_deltas();
    (texts, positions)
}

fn render(width: f32, height: f32, build: impl FnMut(&mut egui::Ui)) -> Vec<String> {
    render_full(width, height, build).0
}

fn collect_shape(shape: &egui::Shape, texts: &mut Vec<String>) {
    match shape {
        egui::Shape::Text(text) => texts.push(text.galley.text().to_owned()),
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_shape(shape, texts);
            }
        }
        _ => {}
    }
}

fn collect_text_positions(shape: &egui::Shape, out: &mut Vec<(String, egui::Pos2)>) {
    match shape {
        egui::Shape::Text(text) => {
            out.push((
                text.galley.text().to_owned(),
                text.pos + text.galley.rect.center().to_vec2(),
            ));
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_text_positions(shape, out);
            }
        }
        _ => {}
    }
}

fn assert_has(texts: &[String], needle: &str) {
    assert!(
        texts.iter().any(|text| text.contains(needle)),
        "expected {needle:?} in rendered texts: {texts:?}"
    );
}

fn assert_lacks(texts: &[String], needle: &str) {
    assert!(
        !texts.iter().any(|text| text.contains(needle)),
        "did not expect {needle:?} in rendered texts: {texts:?}"
    );
}

fn assert_lacks_exact(texts: &[String], needle: &str) {
    assert!(
        !texts.iter().any(|text| text == needle),
        "did not expect {needle:?} in rendered texts: {texts:?}"
    );
}

fn page_texts(
    width: f32,
    height: f32,
    settings: &HubSettings,
    version: &str,
    update: Option<&UpdateStatus>,
    busy: Option<&str>,
    error: Option<&str>,
) -> Vec<String> {
    let mut page = Page;
    render(width, height, |ui| {
        let _ = page.show(ui, &LIGHT, settings, true, version, "", update, busy, error);
    })
}

struct PageInput<'a> {
    settings: &'a HubSettings,
    can_pin: bool,
    version: &'a str,
    update: Option<&'a UpdateStatus>,
    busy: Option<&'a str>,
    error: Option<&'a str>,
}

fn page_input<'a>(settings: &'a HubSettings) -> PageInput<'a> {
    PageInput {
        settings,
        can_pin: true,
        version: "0.6.0",
        update: None,
        busy: None,
        error: None,
    }
}

struct Harness {
    ctx: egui::Context,
    page: Page,
    width: f32,
    height: f32,
    frame: u32,
}

impl Harness {
    fn new(width: f32, height: f32) -> Self {
        let ctx = egui::Context::default();
        style::init(&ctx);
        ctx.set_theme(egui::ThemePreference::Light);
        style::apply_visuals(&ctx, &LIGHT, egui::Theme::Light);
        Self {
            ctx,
            page: Page,
            width,
            height,
            frame: 0,
        }
    }

    fn frame(
        &mut self,
        data: &PageInput<'_>,
        events: Vec<egui::Event>,
    ) -> (Action, Vec<(String, egui::Pos2)>) {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(self.width, self.height),
            )),
            time: Some(f64::from(self.frame) * 0.1),
            events,
            ..Default::default()
        };
        self.frame += 1;
        let mut action = Action::None;
        let page = &mut self.page;
        let output = self.ctx.run_ui(input, |ui| {
            action = page.show(
                ui,
                &LIGHT,
                data.settings,
                data.can_pin,
                data.version,
                "",
                data.update,
                data.busy,
                data.error,
            );
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        (action, positions)
    }

    fn click_at(
        &mut self,
        data: &PageInput<'_>,
        pos: egui::Pos2,
    ) -> (Action, Vec<(String, egui::Pos2)>) {
        let mut action = Action::None;
        let mut positions = Vec::new();
        for events in [
            vec![egui::Event::PointerMoved(pos)],
            vec![pointer_button(pos, true)],
            vec![pointer_button(pos, false)],
        ] {
            let (next, next_positions) = self.frame(data, events);
            if matches!(action, Action::None) && !matches!(next, Action::None) {
                action = next;
            }
            positions = next_positions;
        }
        (action, positions)
    }

    fn click_text(
        &mut self,
        data: &PageInput<'_>,
        needle: &str,
    ) -> (Action, Vec<(String, egui::Pos2)>) {
        let (_, positions) = self.frame(data, Vec::new());
        let pos = text_position(&positions, needle);
        self.click_at(data, pos)
    }
}

fn text_position(positions: &[(String, egui::Pos2)], needle: &str) -> egui::Pos2 {
    positions
        .iter()
        .find(|(text, _)| text == needle)
        .map(|(_, pos)| *pos)
        .unwrap_or_else(|| panic!("missing text {needle:?} in {positions:?}"))
}

fn pointer_button(pos: egui::Pos2, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

fn click_action(
    settings: &HubSettings,
    update: Option<&UpdateStatus>,
    busy: Option<&str>,
    needle: &str,
) -> Action {
    let data = PageInput {
        settings,
        can_pin: true,
        version: "0.6.0",
        update,
        busy,
        error: None,
    };
    let mut harness = Harness::new(1200.0, 2200.0);
    harness.click_text(&data, needle).0
}

fn column_right(width: f32) -> f32 {
    let inner = width - f32::from(PAGE_PADDING_X) * 2.0;
    let column = inner.min(PAGE_MAX_WIDTH);
    f32::from(PAGE_PADDING_X) + (inner + column) * 0.5
}

#[test]
fn headless_settings_page_shows_all_groups_and_controls() {
    let settings = HubSettings::default();
    let texts = page_texts(1200.0, 1400.0, &settings, "0.6.0", None, None, None);
    for needle in [
        "OPERATION",
        "Operation preset",
        "Orchestration scale (up to 6 workers as needed, reader, auditor, or High blind billboard pipeline). Leave unset for no default.",
        "None (unset)",
        "WINDOW",
        "Open the window",
        "When Harness Hub should open automatically.",
        "When I prompt a harness",
        "After I close it",
        "Whether closing the window keeps it closed for that chat.",
        "Stay closed for that chat",
        "Close when all harnesses are closed",
        "Automatically exit after no recognised harness or helper is running.",
        "Always on top",
        "Keep this window above other normal windows.",
        "APPEARANCE",
        "Theme",
        "Follow your system appearance or choose light or dark.",
        "System",
        "Show helpers",
        "Which helpers appear on the canvas by default.",
        "Current task",
        "Minimap",
        "Show the overview map in the bottom-left corner of the canvas.",
        "APP & UPDATES",
        "Updates",
        "Installed version v0.6.0. Checks GitHub releases on launch.",
        "Not checked yet",
        "Check for updates",
        "Restart Harness Hub",
        "Relaunch the Harness Hub window to reload its server and UI.",
        "Restart",
    ] {
        assert_has(&texts, needle);
    }
    assert_lacks(&texts, "Update & Restart");
    assert_lacks(&texts, "Checking…");
    assert_lacks(&texts, "Updating…");
    assert_lacks(&texts, "Restarting…");
    assert_lacks(&texts, "Update available");
    assert_lacks(&texts, "Up to date");
    assert_lacks(&texts, "Preferred worker");
}

#[test]
fn headless_settings_page_hides_always_on_top_without_pin_support() {
    let settings = HubSettings::default();
    let mut page = Page;
    let texts = render(1200.0, 1400.0, |ui| {
        let _ = page.show(ui, &LIGHT, &settings, false, "0.6.0", "", None, None, None);
    });
    assert_has(&texts, "Open the window");
    assert_has(&texts, "Close when all harnesses are closed");
    assert_lacks(&texts, "Always on top");
    assert_lacks(&texts, "Keep this window above other normal windows.");
}

#[test]
fn headless_settings_page_shows_current_values_and_overrides() {
    let settings = HubSettings {
        preset: Some(PresetId::Medium),
        open: OpenMode::Helpers,
        reopen: ReopenMode::Prompt,
        theme: Theme::Dark,
        show: ShowMode::All,
        preset_worker: Some(role("deepseek", "deepseek-v4")),
        preset_compiler: Some(role("gpt", "gpt-6.3-astra")),
        ..Default::default()
    };
    let texts = page_texts(1200.0, 1400.0, &settings, "0.6.0", None, None, None);
    for needle in [
        "Medium — up to 6 workers as needed",
        "When helpers run",
        "Open again at my next prompt",
        "Dark",
        "All",
        "Preferred worker",
        "deepseek-v4 (high)",
        "Compiler / Gate",
        "gpt-6.3-astra (high)",
        "Set in Presets & Pipeline for preset runs.",
    ] {
        assert_has(&texts, needle);
    }
    assert_eq!(texts.iter().filter(|text| *text == "Reset").count(), 2);
    assert_lacks(&texts, "Preferred reader");
    assert_lacks(&texts, "Preferred auditor");
    assert_lacks(&texts, "Architect (Planner)");
    assert_lacks(&texts, "Orchestrator");
    assert_lacks(&texts, "Billboard");
}

#[test]
fn headless_settings_page_shows_update_states() {
    let settings = HubSettings::default();

    let available = update_status(true);
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&available),
        None,
        None,
    );
    assert_has(
        &texts,
        "Installed version v0.6.0. Checks GitHub releases on launch.",
    );
    assert_has(&texts, "Update available: v0.7.0");
    assert_has(&texts, "Update & Restart (v0.7.0)");
    assert_has(&texts, "Check for updates");
    assert_has(&texts, "Restart");

    let mut version_only = available.clone();
    version_only.latest_tag = None;
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&version_only),
        None,
        None,
    );
    assert_has(&texts, "Update & Restart (v0.7.0)");

    let mut no_tag = version_only.clone();
    no_tag.latest_version = None;
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&no_tag),
        None,
        None,
    );
    assert_has(&texts, "Update available: a new version");
    assert_has(&texts, "Update & Restart");

    let mut warned = available.clone();
    warned.warning = Some("offline mirror".to_owned());
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&warned),
        None,
        None,
    );
    assert_has(&texts, "Update available: v0.7.0 — offline mirror");

    let mut up_to_date = update_status(false);
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&up_to_date),
        None,
        None,
    );
    assert_has(&texts, "Up to date");
    assert_lacks(&texts, "Update & Restart");

    up_to_date.message = "Could not reach GitHub".to_owned();
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&up_to_date),
        None,
        None,
    );
    assert_has(&texts, "Could not reach GitHub");
    assert_lacks(&texts, "Up to date");

    up_to_date.warning = Some("GitHub unreachable".to_owned());
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&up_to_date),
        None,
        None,
    );
    assert_has(&texts, "GitHub unreachable");
    assert_lacks(&texts, "Could not reach GitHub");

    // The update's own currentVersion wins over the hello version; an empty currentVersion falls
    // back to it, and an empty hello version leaves only the launch sentence.
    let mut other_current = update_status(false);
    other_current.current_version = "0.5.0".to_owned();
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "1.2.3",
        Some(&other_current),
        None,
        None,
    );
    assert_has(
        &texts,
        "Installed version v0.5.0. Checks GitHub releases on launch.",
    );
    assert_lacks(&texts, "v1.2.3");

    let mut empty_current = update_status(false);
    empty_current.current_version = String::new();
    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "1.2.3",
        Some(&empty_current),
        None,
        None,
    );
    assert_has(
        &texts,
        "Installed version v1.2.3. Checks GitHub releases on launch.",
    );

    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "",
        Some(&empty_current),
        None,
        None,
    );
    assert_has(&texts, "Checks GitHub releases on launch.");
    assert_lacks(&texts, "Installed version");
}

#[test]
fn headless_settings_page_shows_busy_and_error_states() {
    let settings = HubSettings::default();
    let available = update_status(true);

    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&available),
        Some("check"),
        None,
    );
    assert_has(&texts, "Checking GitHub releases…");
    assert_has(&texts, "Checking…");
    assert_has(&texts, "Update & Restart (v0.7.0)");
    assert_lacks_exact(&texts, "Check for updates");
    assert_lacks(&texts, "Updating…");

    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&available),
        Some("update"),
        None,
    );
    assert_has(&texts, "Updating Harness Hub…");
    assert_has(&texts, "Updating…");
    assert_has(&texts, "Check for updates");
    assert_has(&texts, "Restart");
    assert_lacks(&texts, "Update & Restart");

    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        Some(&available),
        Some("restart"),
        None,
    );
    assert_has(&texts, "Restarting…");
    assert_has(&texts, "Update & Restart (v0.7.0)");
    assert_has(&texts, "Check for updates");
    assert_has(&texts, "Update available: v0.7.0");
    assert_lacks_exact(&texts, "Restart");

    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        None,
        Some("unknown"),
        None,
    );
    assert_has(&texts, "Check for updates");
    assert_has(&texts, "Restart");
    assert_has(&texts, "Not checked yet");

    let texts = page_texts(
        1200.0,
        1400.0,
        &settings,
        "0.6.0",
        None,
        None,
        Some("  Could not save settings.  "),
    );
    assert_has(&texts, "Could not save settings.");
}

#[test]
fn headless_settings_page_stacks_rows_on_narrow_windows() {
    let settings = HubSettings::default();
    let mut page = Page;
    let (_, wide) = render_full(1200.0, 1400.0, |ui| {
        let _ = page.show(ui, &LIGHT, &settings, true, "0.6.0", "", None, None, None);
    });
    let mut page = Page;
    let (_, narrow) = render_full(700.0, 2400.0, |ui| {
        let _ = page.show(ui, &LIGHT, &settings, true, "0.6.0", "", None, None, None);
    });
    let wide_label = text_position(&wide, "Operation preset");
    let wide_desc = text_position(
        &wide,
        "Orchestration scale (up to 6 workers as needed, reader, auditor, or High blind billboard pipeline). Leave unset for no default.",
    );
    let wide_combo = text_position(&wide, "None (unset)");
    assert!(
        wide_combo.y < wide_desc.y,
        "wide control should sit beside the copy"
    );
    assert!((wide_combo.y - wide_label.y).abs() < 12.0);

    let narrow_desc = text_position(
        &narrow,
        "Orchestration scale (up to 6 workers as needed, reader, auditor, or High blind billboard pipeline). Leave unset for no default.",
    );
    let narrow_combo = text_position(&narrow, "None (unset)");
    assert!(
        narrow_combo.y > narrow_desc.y,
        "narrow control should sit below the copy"
    );
}

#[test]
fn clicking_actions_returns_actions() {
    let settings = HubSettings::default();
    assert_eq!(
        click_action(&settings, None, None, "Check for updates"),
        Action::Check
    );
    assert_eq!(
        click_action(&settings, None, None, "Restart"),
        Action::Restart
    );

    let available = update_status(true);
    assert_eq!(
        click_action(
            &settings,
            Some(&available),
            None,
            "Update & Restart (v0.7.0)"
        ),
        Action::Update
    );
}

#[test]
fn busy_action_buttons_are_disabled_like_the_page() {
    let settings = HubSettings::default();
    let available = update_status(true);

    assert_eq!(
        click_action(&settings, Some(&available), Some("check"), "Checking…"),
        Action::None
    );
    // The page only disables the update button while updating or restarting, not while checking.
    assert_eq!(
        click_action(
            &settings,
            Some(&available),
            Some("check"),
            "Update & Restart (v0.7.0)"
        ),
        Action::Update
    );

    assert_eq!(
        click_action(&settings, Some(&available), Some("update"), "Updating…"),
        Action::None
    );
    assert_eq!(
        click_action(&settings, Some(&available), Some("update"), "Restart"),
        Action::None
    );
    assert_eq!(
        click_action(
            &settings,
            Some(&available),
            Some("update"),
            "Check for updates"
        ),
        Action::None
    );

    assert_eq!(
        click_action(&settings, Some(&available), Some("restart"), "Restarting…"),
        Action::None
    );
    assert_eq!(
        click_action(
            &settings,
            Some(&available),
            Some("restart"),
            "Update & Restart (v0.7.0)"
        ),
        Action::None
    );
    assert_eq!(
        click_action(
            &settings,
            Some(&available),
            Some("restart"),
            "Check for updates"
        ),
        Action::None
    );
}

#[test]
fn clicking_a_checkbox_returns_a_patch() {
    let settings = HubSettings::default();
    let data = page_input(&settings);
    let mut harness = Harness::new(1200.0, 2200.0);
    let (_, positions) = harness.frame(&data, Vec::new());
    let label = text_position(&positions, "Minimap");
    let pos = egui::pos2(column_right(1200.0) - 22.0, label.y);
    let (action, _) = harness.click_at(&data, pos);
    assert_eq!(action, Action::Patch(json!({ "minimap": false })));
}

#[test]
fn clicking_a_role_reset_returns_a_patch() {
    let settings = HubSettings {
        preset_worker: Some(role("deepseek", "deepseek-v4")),
        ..Default::default()
    };
    let data = page_input(&settings);
    let mut harness = Harness::new(1200.0, 2200.0);
    let (action, _) = harness.click_text(&data, "Reset");
    assert_eq!(action, Action::Patch(json!({ "presetWorker": null })));
}

#[test]
fn selecting_a_preset_option_returns_a_patch() {
    let settings = HubSettings::default();
    let data = page_input(&settings);
    let mut harness = Harness::new(1200.0, 2200.0);
    let (action, _) = harness.click_text(&data, "None (unset)");
    assert_eq!(action, Action::None);
    let (_, positions) = harness.frame(&data, Vec::new());
    let option = text_position(&positions, "Low — up to 2 workers as needed");
    let (action, _) = harness.click_at(&data, option);
    assert_eq!(action, Action::Patch(json!({ "preset": "low" })));
}

#[test]
fn headless_settings_page_shows_and_resets_specialist_overrides() {
    let settings = HubSettings {
        preset_test_writer: Some(role("deepseek", "deepseek-v4")),
        preset_debloater: Some(RoleOverride {
            agent: "deepseek".to_owned(),
            model: None,
            effort: Some("low".to_owned()),
            alibaba: Some(true),
            provider: None,
            profile: None,
            label: None,
        }),
        ..Default::default()
    };
    let texts = page_texts(1200.0, 1800.0, &settings, "0.6.0", None, None, None);
    for needle in [
        "Test Writer",
        "Debloater",
        "deepseek-v4 (high)",
        "deepseek (alibaba, low)",
        "Set in Presets & Pipeline for preset runs.",
    ] {
        assert_has(&texts, needle);
    }
    assert_eq!(texts.iter().filter(|text| *text == "Reset").count(), 2);
    assert_lacks(&texts, "Preferred worker");

    let data = page_input(&settings);
    let mut harness = Harness::new(1200.0, 1800.0);
    let (action, _) = harness.click_text(&data, "Reset");
    assert_eq!(action, Action::Patch(json!({ "presetTestWriter": null })));
}

#[test]
fn headless_settings_page_says_what_the_last_agent_app_update_did() {
    let settings = HubSettings::default();
    for (agent_apps, shown) in [
        ("", "Not checked yet"),
        ("Last check: done.", "Last check: done."),
    ] {
        let mut page = Page;
        let texts = render(1200.0, 1400.0, |ui| {
            let _ = page.show(
                ui, &LIGHT, &settings, true, "0.6.0", agent_apps, None, None, None,
            );
        });
        assert_has(&texts, "Agent apps");
        assert_has(&texts, shown);
    }
}
