use super::*;
use crate::theme::{DARK, LIGHT};
use eframe::egui;
use serde_json::{Value, json};

struct FrameOutput {
    positions: Vec<(String, egui::Pos2)>,
    rows: Vec<(String, usize)>,
    opened_url: bool,
}

struct Harness {
    ctx: egui::Context,
    page: Page,
    width: f32,
    height: f32,
    time: f64,
}

impl Harness {
    fn new(width: f32, height: f32) -> Self {
        Self {
            ctx: egui::Context::default(),
            page: Page::default(),
            width,
            height,
            time: 0.0,
        }
    }

    fn frame(&mut self, data: &Value, version: &str, events: Vec<egui::Event>) -> FrameOutput {
        let time = self.time;
        self.time += 0.05;
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(self.width, self.height),
            )),
            time: Some(time),
            events,
            ..Default::default()
        };
        let page = &mut self.page;
        let output = self.ctx.run_ui(input, |ui| {
            page.show(ui, &LIGHT, data, version);
        });
        let opened_url = output
            .platform_output
            .commands
            .iter()
            .any(|command| matches!(command, egui::OutputCommand::OpenUrl(_)));
        let mut positions = Vec::new();
        let mut rows = Vec::new();
        for clipped in &output.shapes {
            collect_text(&clipped.shape, &mut positions, &mut rows);
        }
        output.drop_without_applying_deltas();
        FrameOutput {
            positions,
            rows,
            opened_url,
        }
    }
}

fn collect_text(
    shape: &egui::Shape,
    positions: &mut Vec<(String, egui::Pos2)>,
    rows: &mut Vec<(String, usize)>,
) {
    match shape {
        egui::Shape::Text(text) => {
            let value = text.galley.text().to_owned();
            positions.push((
                value.clone(),
                text.pos + text.galley.rect.center().to_vec2(),
            ));
            rows.push((value, text.galley.rows.len()));
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_text(shape, positions, rows);
            }
        }
        _ => {}
    }
}

fn pointer_button(pos: egui::Pos2, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

fn count_text(positions: &[(String, egui::Pos2)], wanted: &str) -> usize {
    positions.iter().filter(|(text, _)| text == wanted).count()
}

fn has_text(positions: &[(String, egui::Pos2)], wanted: &str) -> bool {
    positions.iter().any(|(text, _)| text.contains(wanted))
}

fn position_of(positions: &[(String, egui::Pos2)], wanted: &str) -> egui::Pos2 {
    positions
        .iter()
        .find(|(text, _)| text == wanted)
        .map(|(_, pos)| *pos)
        .unwrap_or_else(|| panic!("missing text {wanted:?} in {positions:?}"))
}

fn inline_text(inlines: &[Inline]) -> String {
    let mut out = String::new();
    for inline in inlines {
        match inline {
            Inline::Text(text) => out.push_str(text),
            Inline::Code(code) => out.push_str(code),
            Inline::Strong(inner) => out.push_str(&inline_text(inner)),
            Inline::Link { label, url } => {
                out.push_str(label);
                out.push_str(" -> ");
                out.push_str(url);
            }
        }
    }
    out
}

#[test]
fn parses_headings_versions_and_installed_flags() {
    let doc = ParsedChangelog::parse(
        "# Change log\n\n## 0.6.0 (2026-12-19)\n\n### New\n\n#### Detail\n\n## 0.5.2.1 extra\n",
        "0.6.0",
    );
    assert_eq!(
        doc.versions,
        vec![
            TocEntry {
                anchor: "cl-v-1".to_owned(),
                label: "0.6.0".to_owned(),
                installed: true,
            },
            TocEntry {
                anchor: "cl-v-2".to_owned(),
                label: "0.5.2".to_owned(),
                installed: false,
            },
        ]
    );
    assert_eq!(doc.blocks.len(), 5);
    assert!(matches!(
        &doc.blocks[0],
        Block::Heading {
            level: 1,
            anchor: None,
            installed: false,
            ..
        }
    ));
    assert!(matches!(
        &doc.blocks[1],
        Block::Heading {
            level: 2,
            anchor: Some(anchor),
            installed: true,
            ..
        } if anchor.as_str() == "cl-v-1"
    ));
    assert!(matches!(
        &doc.blocks[2],
        Block::Heading {
            level: 3,
            anchor: None,
            installed: false,
            ..
        }
    ));
    assert!(matches!(
        &doc.blocks[3],
        Block::Heading {
            level: 4,
            anchor: None,
            installed: false,
            ..
        }
    ));
    assert!(matches!(
        &doc.blocks[4],
        Block::Heading {
            level: 2,
            anchor: Some(anchor),
            installed: false,
            ..
        } if anchor.as_str() == "cl-v-2"
    ));

    let suffix = ParsedChangelog::parse("## 0.6.0-beta\n", "0.6.0");
    assert!(suffix.versions[0].installed);
    let no_version = ParsedChangelog::parse("## 0.6.0\n", "");
    assert!(!no_version.versions[0].installed);
}

#[test]
fn parses_lists_paragraphs_and_code_fences() {
    let doc = ParsedChangelog::parse(
        "- one\n  * two **bold**\n1. first\n2) second\n\nParagraph line\nsecond line\n\n````rust\nfn main() {\n  let x = 1;\n}\n````\n\n~~~\nraw\n~~~\n\n```\nunclosed\n",
        "",
    );
    assert_eq!(doc.blocks.len(), 6);
    assert_eq!(
        doc.blocks[0],
        Block::List {
            ordered: false,
            items: vec![
                vec![Inline::Text("one".to_owned())],
                vec![
                    Inline::Text("two ".to_owned()),
                    Inline::Strong(vec![Inline::Text("bold".to_owned())]),
                ],
            ],
        }
    );
    assert_eq!(
        doc.blocks[1],
        Block::List {
            ordered: true,
            items: vec![
                vec![Inline::Text("first".to_owned())],
                vec![Inline::Text("second".to_owned())],
            ],
        }
    );
    assert_eq!(
        doc.blocks[2],
        Block::Paragraph(vec![Inline::Text("Paragraph line second line".to_owned())])
    );
    assert_eq!(
        doc.blocks[3],
        Block::Code("fn main() {\n  let x = 1;\n}".to_owned())
    );
    assert_eq!(doc.blocks[4], Block::Code("raw".to_owned()));
    // views.js preserves the trailing empty line of an unterminated fence.
    assert_eq!(doc.blocks[5], Block::Code("unclosed\n".to_owned()));
}

#[test]
fn keeps_a_wrapped_bullet_in_one_piece() {
    let doc = ParsedChangelog::parse(
        "- First point that\n  goes on with `code\n  words` here.\n- Second\n1. One\n   more\n\nText\n- b\n## 1.2.0\n",
        "",
    );
    let text = |text: &str| Inline::Text(text.to_owned());
    assert_eq!(
        doc.blocks[..4],
        [
            Block::List {
                ordered: false,
                items: vec![
                    vec![
                        text("First point that goes on with "),
                        Inline::Code("code words".to_owned()),
                        text(" here."),
                    ],
                    vec![text("Second")],
                ],
            },
            Block::List {
                ordered: true,
                items: vec![vec![text("One more")]],
            },
            Block::Paragraph(vec![text("Text")]),
            Block::List {
                ordered: false,
                items: vec![vec![text("b")]],
            },
        ]
    );
    assert_eq!(doc.blocks.len(), 5, "the heading ends the list");
}

#[test]
fn parses_inline_markdown_subset() {
    assert_eq!(
        parse_inlines("a `b` **c**"),
        vec![
            Inline::Text("a ".to_owned()),
            Inline::Code("b".to_owned()),
            Inline::Text(" ".to_owned()),
            Inline::Strong(vec![Inline::Text("c".to_owned())]),
        ]
    );
    assert_eq!(
        parse_inlines("**bold `code` [link](https://example.com)**"),
        vec![Inline::Strong(vec![
            Inline::Text("bold ".to_owned()),
            Inline::Code("code".to_owned()),
            Inline::Text(" ".to_owned()),
            Inline::Link {
                label: "link".to_owned(),
                url: "https://example.com".to_owned(),
            },
        ])]
    );
    assert_eq!(
        parse_inlines(
            "[docs]( https://example.com/a ) [local](guide.md) [](https://example.com/raw) [upper](HTTPS://EXAMPLE.COM)"
        ),
        vec![
            Inline::Link {
                label: "docs".to_owned(),
                url: "https://example.com/a".to_owned(),
            },
            Inline::Text(" ".to_owned()),
            Inline::Link {
                label: "local".to_owned(),
                url: "guide.md".to_owned(),
            },
            Inline::Text(" ".to_owned()),
            Inline::Link {
                label: String::new(),
                url: "https://example.com/raw".to_owned(),
            },
            Inline::Text(" ".to_owned()),
            Inline::Link {
                label: "upper".to_owned(),
                url: "HTTPS://EXAMPLE.COM".to_owned(),
            },
        ]
    );
    assert_eq!(parse_inlines("``"), vec![Inline::Code(String::new())]);
    assert_eq!(inline_text(&parse_inlines("**open")), "**open");
    assert_eq!(inline_text(&parse_inlines("`open")), "`open");
    assert_eq!(inline_text(&parse_inlines("****")), "****");
    assert_eq!(inline_text(&parse_inlines("[x](y")), "[x](y");
}

#[test]
fn https_links_render_inert_with_url_and_local_links_keep_their_label() {
    let palette = &LIGHT;
    let inlines = parse_inlines(
        "[docs](https://example.com/a) [local](guide.md) [](https://example.com/raw)",
    );
    let job = inline_job(palette, &inlines, &paragraph_base(palette), None);
    assert_eq!(
        job.text,
        "docs (https://example.com/a) local https://example.com/raw"
    );
    assert!(job.sections.iter().any(|section| {
        section.format.color == palette.fg_muted && !section.format.underline.is_empty()
    }));

    let mut harness = Harness::new(1180.0, 420.0);
    let data = json!({"markdown": "See [docs](https://example.com/a) now."});
    let first = harness.frame(&data, "", Vec::new());
    let text = "See docs (https://example.com/a) now.";
    assert_eq!(count_text(&first.positions, text), 1);
    let pos = position_of(&first.positions, text);
    let mut opened = first.opened_url;
    opened |= harness
        .frame(&data, "", vec![egui::Event::PointerMoved(pos)])
        .opened_url;
    opened |= harness
        .frame(&data, "", vec![pointer_button(pos, true)])
        .opened_url;
    opened |= harness
        .frame(&data, "", vec![pointer_button(pos, false)])
        .opened_url;
    assert!(!opened, "an https link in the changelog must stay inert");
}

#[test]
fn renders_changelog_markdown_blocks_and_badges() {
    let markdown = "# Change log\n\n## 0.6.0 (2026-12-19)\n\n### New\n\nText with **bold**, `code`, and [docs](https://example.com/a).\n\n- one\n- two\n\n1. first\n2) second\n\n```\nlet x = 1;\n```\n\n## 0.5.2 (2026-12-18)\n\nOlder.\n";
    let mut harness = Harness::new(1180.0, 760.0);
    let frame = harness.frame(
        &json!({"version": "0.6.0", "markdown": markdown}),
        "9.9.9",
        Vec::new(),
    );
    assert_eq!(count_text(&frame.positions, "installed"), 1);
    assert_eq!(count_text(&frame.positions, "current"), 1);
    assert!(has_text(&frame.positions, "Change log"));
    assert!(has_text(&frame.positions, "0.6.0 (2026-12-19)"));
    assert!(has_text(&frame.positions, "0.5.2 (2026-12-18)"));
    assert!(has_text(&frame.positions, "0.6.0"));
    assert!(has_text(&frame.positions, "0.5.2"));
    assert!(has_text(&frame.positions, "New"));
    assert!(has_text(
        &frame.positions,
        "Text with bold, code, and docs (https://example.com/a)."
    ));
    assert!(has_text(&frame.positions, "one"));
    assert!(has_text(&frame.positions, "two"));
    assert!(has_text(&frame.positions, "first"));
    assert!(has_text(&frame.positions, "second"));
    assert!(has_text(&frame.positions, "let x = 1;"));
    assert!(has_text(&frame.positions, "Older."));
}

#[test]
fn data_version_wins_and_fallback_version_is_used() {
    let markdown = "# Change log\n\n## 0.6.0 (2026-12-19)\n\nA.\n\n## 0.5.2 (2026-12-18)\n\nB.\n";

    let mut harness = Harness::new(1180.0, 760.0);
    let from_data = harness.frame(
        &json!({"version": "0.5.2", "markdown": markdown}),
        "0.6.0",
        Vec::new(),
    );
    let badge = position_of(&from_data.positions, "installed");
    let older = position_of(&from_data.positions, "0.5.2 (2026-12-18)");
    assert!((badge.y - older.y).abs() < 30.0);
    assert_eq!(count_text(&from_data.positions, "current"), 1);

    let mut harness = Harness::new(1180.0, 760.0);
    let fallback = harness.frame(&json!({"markdown": markdown}), "0.6.0", Vec::new());
    let badge = position_of(&fallback.positions, "installed");
    let current = position_of(&fallback.positions, "0.6.0 (2026-12-19)");
    let older = position_of(&fallback.positions, "0.5.2 (2026-12-18)");
    assert!((badge.y - current.y).abs() < 30.0);
    assert!((badge.y - older.y).abs() > 30.0);

    let mut harness = Harness::new(1180.0, 760.0);
    let non_string = harness.frame(
        &json!({"version": 7, "markdown": markdown}),
        "0.6.0",
        Vec::new(),
    );
    let badge = position_of(&non_string.positions, "installed");
    let current = position_of(&non_string.positions, "0.6.0 (2026-12-19)");
    assert!((badge.y - current.y).abs() < 30.0);
}

#[test]
fn changelog_layout_is_wide_above_960_and_stacked_below() {
    let markdown =
        "# Change log\n\n## 0.6.0 (2026-12-19)\n\nBody.\n\n## 0.5.2 (2026-12-18)\n\nMore.\n";
    let data = json!({"version": "0.6.0", "markdown": markdown});

    let mut wide = Harness::new(1180.0, 760.0);
    let wide_frame = wide.frame(&data, "", Vec::new());
    let toc = position_of(&wide_frame.positions, "0.6.0");
    let heading = position_of(&wide_frame.positions, "0.6.0 (2026-12-19)");
    assert!(
        toc.x + 100.0 < heading.x,
        "wide TOC should sit left of the body: {toc:?} {heading:?}"
    );
    assert!(toc.y < heading.y);

    let mut stacked = Harness::new(700.0, 760.0);
    let stacked_frame = stacked.frame(&data, "", Vec::new());
    let toc = position_of(&stacked_frame.positions, "0.6.0");
    let heading = position_of(&stacked_frame.positions, "0.6.0 (2026-12-19)");
    assert!(
        toc.x + 100.0 >= heading.x,
        "stacked TOC should share the body column: {toc:?} {heading:?}"
    );
    assert!(toc.y < heading.y);
}

#[test]
fn clicking_a_toc_version_scrolls_the_markdown_to_it() {
    let filler = (0..40)
        .map(|index| format!("Paragraph {index} keeps the second version below the fold."))
        .collect::<Vec<_>>()
        .join("\n\n");
    let tail = (0..40)
        .map(|index| format!("Tail paragraph {index} keeps space below the older version."))
        .collect::<Vec<_>>()
        .join("\n\n");
    let markdown = format!(
        "# Change log\n\n## 0.6.0 (2026-12-19)\n\n{filler}\n\n## 0.5.2 (2026-12-18)\n\nOlder notes are here.\n\n{tail}"
    );
    let data = json!({"version": "0.6.0", "markdown": markdown});

    for (width, height) in [(1180.0_f32, 520.0_f32), (700.0, 520.0)] {
        let mut harness = Harness::new(width, height);
        let initial = harness.frame(&data, "", Vec::new());
        let toc_item = position_of(&initial.positions, "0.5.2");
        let _ = harness.frame(&data, "", vec![egui::Event::PointerMoved(toc_item)]);
        let _ = harness.frame(&data, "", vec![pointer_button(toc_item, true)]);
        let release = harness.frame(&data, "", vec![pointer_button(toc_item, false)]);
        assert!(!release.opened_url);
        let mut last = release;
        for _ in 0..12 {
            last = harness.frame(&data, "", Vec::new());
        }
        let heading = position_of(&last.positions, "0.5.2 (2026-12-18)");
        assert!(
            heading.y > 0.0 && heading.y < 160.0,
            "width {width}: heading should scroll near the top, got {heading:?}"
        );
        assert!(heading.x > 0.0 && heading.x < width);
    }
}

#[test]
fn long_paragraphs_wrap_and_code_blocks_keep_lines_unwrapped() {
    let paragraph = "word ".repeat(160);
    let code_line = format!("const VALUE: &str = \"{}\";", "x".repeat(400));
    let markdown = format!("{paragraph}\n\n```\n{code_line}\n```\n");
    let mut harness = Harness::new(480.0, 600.0);
    let frame = harness.frame(&json!({"markdown": markdown}), "", Vec::new());
    let paragraph_rows = frame
        .rows
        .iter()
        .find(|(text, _)| text.starts_with("word word"))
        .map(|(_, rows)| *rows)
        .expect("paragraph shape");
    assert!(
        paragraph_rows > 2,
        "long paragraph should wrap, got {paragraph_rows} rows"
    );
    let code_rows = frame
        .rows
        .iter()
        .find(|(text, _)| text.starts_with("const VALUE"))
        .map(|(_, rows)| *rows)
        .expect("code shape");
    assert_eq!(
        code_rows, 1,
        "code line should stay unwrapped in its horizontal ScrollArea"
    );
}

#[test]
fn empty_or_invalid_changelog_data_renders_nothing() {
    let mut harness = Harness::new(700.0, 480.0);
    for data in [Value::Null, json!({}), json!({"markdown": 42}), json!([])] {
        let frame = harness.frame(&data, "", Vec::new());
        assert!(
            frame.positions.is_empty(),
            "unexpected text: {:?}",
            frame.positions
        );
    }
}

#[test]
fn strong_inlines_are_distinct_in_both_themes() {
    for palette in [&LIGHT, &DARK] {
        let inlines = parse_inlines("plain **bold** tail");
        let job = inline_job(palette, &inlines, &paragraph_base(palette), None);
        assert_eq!(job.text, "plain bold tail");
        assert_eq!(job.sections.len(), 3);
        assert_eq!(job.sections[0].format.color, palette.fg);
        assert_ne!(job.sections[1].format.color, palette.fg);
        assert_eq!(job.sections[2].format, job.sections[0].format);
    }
}
