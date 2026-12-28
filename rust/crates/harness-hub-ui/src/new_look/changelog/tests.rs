use super::super::pictures::{focused, play, spoken, then, value_of};
use super::super::theme::Look;
use super::*;
use eframe::egui::{self, vec2};
use egui_kittest::Harness;
use egui_kittest::kittest::NodeT;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;

struct FactsOwned {
    log: Option<Value>,
    version: String,
    is_loading: bool,
    error: Option<String>,
}

fn page_harness(size: egui::Vec2, facts: FactsOwned) -> (Harness<'static>, Rc<RefCell<bool>>) {
    let asked = Rc::new(RefCell::new(false));
    let record = Rc::clone(&asked);
    let mut page = Page::default();
    let harness = Harness::builder()
        .with_size(size)
        .with_context_setup(super::super::init)
        .build_ui(move |ui| {
            let facts = Facts {
                log: facts.log.as_ref(),
                version: &facts.version,
                is_loading: facts.is_loading,
                error: facts.error.as_deref(),
            };
            let retry = page.show(ui, Look::of(ui.theme()), &facts);
            if retry {
                *record.borrow_mut() = true;
            }
        });
    (harness, asked)
}

fn has(harness: &Harness<'_>, wanted: &str) -> bool {
    spoken(harness)
        .into_iter()
        .any(|(label, value, _)| label.contains(wanted) || value.contains(wanted))
}

fn is_chosen(harness: &Harness<'_>, name: &str) -> bool {
    let mut nodes = harness.root().children_recursive();
    nodes.any(|node| {
        let access = node.accesskit_node();
        access.label().as_deref() == Some(name)
            && access.toggled() == Some(egui::accesskit::Toggled::True)
    })
}

#[test]
fn it_opens_at_the_installed_version() {
    let (_, harness) = play("a 1240x740, click Changelog");
    assert!(has(
        &harness,
        "Harness Hub got a menu for the right mouse button."
    ));
    assert!(!has(&harness, "This version is about runs of parts"));
    assert!(has(&harness, "23 December 2026"));
    assert!(is_chosen(&harness, "0.10.0, 2026-12-23, installed"));
    assert!(!is_chosen(&harness, "0.11.0, 2026-12-25"));
}

#[test]
fn choosing_another_version_works_with_a_click_and_with_arrow_keys() {
    let (_, mut harness) = play("a 1240x740, click Changelog");
    then(&mut harness, "click 0.11.0, 2026-12-25");
    assert!(has(&harness, "This version is about runs of parts"));
    assert!(has(&harness, "25 December 2026"));
    assert!(!has(
        &harness,
        "Harness Hub got a menu for the right mouse button."
    ));
    assert!(is_chosen(&harness, "0.11.0, 2026-12-25"));
    assert!(!is_chosen(&harness, "0.10.0, 2026-12-23, installed"));

    then(&mut harness, "key ArrowDown");
    assert!(has(
        &harness,
        "Harness Hub got a menu for the right mouse button."
    ));
    assert!(has(&harness, "23 December 2026"));
    assert!(is_chosen(&harness, "0.10.0, 2026-12-23, installed"));
    assert_eq!(
        focused(&harness).as_deref(),
        Some("0.10.0, 2026-12-23, installed")
    );

    then(&mut harness, "key ArrowUp");
    assert!(has(&harness, "This version is about runs of parts"));
    assert!(is_chosen(&harness, "0.11.0, 2026-12-25"));
    assert_eq!(focused(&harness).as_deref(), Some("0.11.0, 2026-12-25"));

    then(&mut harness, "key ArrowUp");
    assert!(is_chosen(&harness, "0.9.0, 2026-12-22"));
    assert_eq!(focused(&harness).as_deref(), Some("0.9.0, 2026-12-22"));

    then(&mut harness, "key ArrowDown");
    assert!(is_chosen(&harness, "0.11.0, 2026-12-25"));

    then(&mut harness, "key End");
    assert!(is_chosen(&harness, "0.9.0, 2026-12-22"));
    assert_eq!(focused(&harness).as_deref(), Some("0.9.0, 2026-12-22"));

    then(&mut harness, "key Home");
    assert!(is_chosen(&harness, "0.11.0, 2026-12-25"));
    assert_eq!(focused(&harness).as_deref(), Some("0.11.0, 2026-12-25"));
}

#[test]
fn narrow_windows_use_a_version_list() {
    let (_, mut harness) = play("a 480x320, click Changelog");
    let all = spoken(&harness);
    assert!(all.iter().any(|(label, ..)| label == "Version"), "{all:#?}");
    assert_eq!(
        value_of(&harness, "Version").as_deref(),
        Some("0.10.0 · Installed")
    );
    assert!(
        !all.iter()
            .any(|(label, value, _)| label == "0.11.0, 2026-12-25"
                || value == "0.11.0, 2026-12-25")
    );

    then(&mut harness, "click Version");
    then(&mut harness, "click 0.11.0");
    assert!(has(&harness, "This version is about runs of parts"));
    assert_eq!(value_of(&harness, "Version").as_deref(), Some("0.11.0"));
}

#[test]
fn nothing_sticks_out_at_any_size() {
    for (width, height) in [(480u32, 320u32), (900, 650), (1240, 740), (1920, 1080)] {
        let (_, harness) = play(&format!("a {width}x{height}, click Changelog"));
        for (label, value, rect) in spoken(&harness) {
            if rect.width() <= 0.0 || rect.height() <= 0.0 {
                continue;
            }
            let name = if label.is_empty() { value } else { label };
            if name.is_empty() {
                continue;
            }
            assert!(
                rect.left() >= -1.0,
                "{name:?} at {rect:?} sticks out left at {width}x{height}"
            );
            assert!(
                rect.right() <= width as f32 + 1.0,
                "{name:?} at {rect:?} sticks out right at {width}x{height}"
            );
        }
    }
}

#[test]
fn opens_at_installed_or_first_when_it_is_missing() {
    let markdown = "## 0.2.0 (2026-01-02)\n\nSecond.\n\n## 0.1.0 (2025-12-31)\n\nFirst.\n";
    let (mut harness, _) = page_harness(
        vec2(1000.0, 600.0),
        FactsOwned {
            log: Some(json!({ "version": "0.1.0", "markdown": markdown })),
            version: "0.1.0".to_owned(),
            is_loading: false,
            error: None,
        },
    );
    harness.run();
    assert!(has(&harness, "First."));
    assert!(has(&harness, "31 December 2025"));
    assert!(!has(&harness, "Second."));

    let (mut harness, _) = page_harness(
        vec2(1000.0, 600.0),
        FactsOwned {
            log: Some(json!({ "markdown": markdown })),
            version: "9.9.9".to_owned(),
            is_loading: false,
            error: None,
        },
    );
    harness.run();
    assert!(has(&harness, "Second."));
    assert!(has(&harness, "2 January 2026"));
    assert!(!has(&harness, "First."));

    let (mut harness, _) = page_harness(
        vec2(1000.0, 600.0),
        FactsOwned {
            log: Some(json!({ "version": "0.1.0", "markdown": markdown })),
            version: "0.2.0".to_owned(),
            is_loading: false,
            error: None,
        },
    );
    harness.run();
    assert!(has(&harness, "First."));
    assert!(!has(&harness, "Second."));
}

#[test]
fn the_choice_stays_when_the_text_loads_again() {
    let log = Rc::new(RefCell::new(Some(json!({
        "version": "0.1.0",
        "markdown": "## 0.2.0 (2026-01-02)\n\nSecond.\n\n## 0.1.0 (2025-12-31)\n\nFirst.\n"
    }))));
    let feed = Rc::clone(&log);
    let mut page = Page::default();
    let mut harness = Harness::builder()
        .with_size(vec2(1000.0, 600.0))
        .with_context_setup(super::super::init)
        .build_ui(move |ui| {
            let borrow = feed.borrow();
            let facts = Facts {
                log: borrow.as_ref(),
                version: "0.1.0",
                is_loading: false,
                error: None,
            };
            page.show(ui, Look::of(ui.theme()), &facts);
        });
    harness.run();
    assert!(has(&harness, "First."));
    then(&mut harness, "click 0.2.0, 2026-01-02");
    assert!(has(&harness, "Second."));

    *log.borrow_mut() = None;
    harness.run();
    assert!(has(&harness, "Loading the changelog…"));

    *log.borrow_mut() = Some(json!({
        "version": "0.1.0",
        "markdown": concat!(
            "## 0.2.0 (2026-01-02)\n\nSecond again.\n\n",
            "## 0.1.0 (2025-12-31)\n\nFirst again.\n"
        )
    }));
    harness.run();
    assert!(has(&harness, "Second again."));
    assert!(!has(&harness, "First again."));
}

#[test]
fn loading_error_and_empty_states() {
    let (mut harness, _) = page_harness(
        vec2(700.0, 500.0),
        FactsOwned {
            log: None,
            version: "0.10.0".to_owned(),
            is_loading: true,
            error: None,
        },
    );
    harness.run();
    assert!(has(&harness, "Loading the changelog…"));

    let (mut harness, _) = page_harness(
        vec2(700.0, 500.0),
        FactsOwned {
            log: None,
            version: "0.10.0".to_owned(),
            is_loading: false,
            error: None,
        },
    );
    harness.run();
    assert!(has(&harness, "Loading the changelog…"));

    let (mut harness, asked) = page_harness(
        vec2(700.0, 500.0),
        FactsOwned {
            log: None,
            version: "0.10.0".to_owned(),
            is_loading: false,
            error: Some("the hub is away".to_owned()),
        },
    );
    harness.run();
    assert!(has(
        &harness,
        "Could not load the changelog: the hub is away"
    ));
    assert!(has(&harness, "Try again"));
    then(&mut harness, "click Try again");
    assert!(*asked.borrow());

    for log in [
        json!({ "markdown": "# Change log\n\nNo versions." }),
        json!({}),
    ] {
        let (mut harness, _) = page_harness(
            vec2(700.0, 500.0),
            FactsOwned {
                log: Some(log),
                version: "0.10.0".to_owned(),
                is_loading: false,
                error: None,
            },
        );
        harness.run();
        assert!(has(&harness, "The changelog is empty."));
    }
}

#[test]
fn dates_are_written_in_words_and_invalid_ones_kept() {
    let words = super::article::date_words;
    assert_eq!(words("2026-12-25"), "25 December 2026");
    assert_eq!(words("2026-01-02"), "2 January 2026");
    for odd in [
        "2026-13-01",
        "2026-00-01",
        "2026-01-32",
        "2026-01-00",
        "2026-+1-02",
        "26-01-02",
    ] {
        assert_eq!(words(odd), odd);
    }
    assert_eq!(words("soon"), "soon");
    assert_eq!(words("2026-12-25T10:00"), "2026-12-25T10:00");
    assert_eq!(words("٢٠٢٦-١٢-٢٥"), "٢٠٢٦-١٢-٢٥");
}

#[test]
fn splits_a_changelog_into_versions_dates_and_odd_headings() {
    let markdown = concat!(
        "# Change log\n\nBefore any version.\n\n",
        "## 0.11.0 (2026-12-25)\n\nNew.\n\n### Fixed\n\n- one\n\n",
        "## 0.10.0\n\nNo date.\n\n",
        "## Unreleased (2026-01-02)\n\nSoon.\n\n",
        "## big change (not-a-date)\n\nOdd.\n\n",
        "## 0.6.0-beta (2026-12-20)\n\nBeta.\n",
    );
    let cache = Cache::new(markdown, "0.10.0");
    let views = version_views(&cache);
    let summary: Vec<(&str, Option<&str>, bool)> = views
        .iter()
        .map(|view| (view.version, view.date, view.installed))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("0.11.0", Some("2026-12-25"), false),
            ("0.10.0", None, true),
            ("Unreleased", Some("2026-01-02"), false),
            ("big change", Some("not-a-date"), false),
            ("0.6.0-beta", Some("2026-12-20"), false),
        ]
    );

    assert_eq!(views[0].blocks.len(), 3);
    assert!(
        !views[0]
            .blocks
            .iter()
            .any(|block| matches!(block, Block::Heading { level: 2, .. }))
    );
    assert!(
        !views
            .iter()
            .any(|view| view.blocks.iter().any(|block| matches!(
                block,
                Block::Paragraph(inlines) if inline_text(inlines) == "Before any version."
            )))
    );
    let first_paragraph = |view: &VersionView<'_>| match &view.blocks[0] {
        Block::Paragraph(inlines) => inline_text(inlines),
        other => panic!("expected a paragraph, got {other:?}"),
    };
    assert_eq!(first_paragraph(&views[0]), "New.");
    assert_eq!(first_paragraph(&views[1]), "No date.");
    assert_eq!(first_paragraph(&views[2]), "Soon.");
    assert_eq!(first_paragraph(&views[3]), "Odd.");
    assert_eq!(first_paragraph(&views[4]), "Beta.");

    assert_eq!(resolve_chosen(&views, None), 1);
    assert_eq!(resolve_chosen(&views, Some("Unreleased")), 2);
    assert_eq!(resolve_chosen(&views, Some("big change")), 3);
    assert_eq!(resolve_chosen(&views, Some("not there")), 1);
}

#[test]
fn split_headings_follow_the_page_rule() {
    for (text, label, date) in [
        ("0.11.0 (2026-12-25)", "0.11.0", Some("2026-12-25")),
        ("0.10.0", "0.10.0", None),
        ("1.2.3 Notes", "1.2.3 Notes", None),
        ("1.2.3 (2026-12-25) extra", "1.2.3 (2026-12-25) extra", None),
        ("0.10.0 ()", "0.10.0", None),
        ("0.10.0 (a) (b)", "0.10.0 (a)", Some("b")),
        ("(2026-12-25)", "(2026-12-25)", Some("2026-12-25")),
    ] {
        assert_eq!(
            split_version_date(text),
            (label.to_owned(), date.map(str::to_owned)),
            "{text}"
        );
    }
}

#[test]
fn heading_links_keep_the_address_the_page_shows() {
    #[derive(serde::Deserialize)]
    struct Fixture {
        markdown: String,
        headings: Vec<String>,
    }
    let fixture: Fixture =
        serde_json::from_str(include_str!("../../../../../fixtures/changelog.json"))
            .expect("the fixture is readable");
    let parsed = ParsedChangelog::parse(&fixture.markdown, "");
    let headings: Vec<String> = parsed
        .blocks
        .iter()
        .filter_map(|block| match block {
            Block::Heading { inlines, .. } => Some(inline_text(inlines)),
            _ => None,
        })
        .collect();
    assert_eq!(headings, fixture.headings);
}
