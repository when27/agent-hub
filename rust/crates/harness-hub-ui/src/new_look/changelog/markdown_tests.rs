use super::markdown::*;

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
fn parses_headings_and_marks_the_installed_version() {
    let doc = ParsedChangelog::parse(
        "# Change log\n\n## 0.6.0 (2026-12-19)\n\n### New\n\n#### Detail\n\n## 0.5.2.1 extra\n",
        "0.6.0",
    );
    assert_eq!(doc.blocks.len(), 5);
    assert!(matches!(
        &doc.blocks[0],
        Block::Heading {
            level: 1,
            installed: false,
            ..
        }
    ));
    assert!(matches!(
        &doc.blocks[1],
        Block::Heading {
            level: 2,
            installed: true,
            ..
        }
    ));
    assert!(matches!(
        &doc.blocks[2],
        Block::Heading {
            level: 3,
            installed: false,
            ..
        }
    ));
    assert!(matches!(
        &doc.blocks[3],
        Block::Heading {
            level: 4,
            installed: false,
            ..
        }
    ));
    assert!(matches!(
        &doc.blocks[4],
        Block::Heading {
            level: 2,
            installed: false,
            ..
        }
    ));

    for (version, expected) in [("0.6.0", true), ("0.6.1", false), ("", false)] {
        let doc = ParsedChangelog::parse("## 0.6.0-beta\n", version);
        assert!(
            matches!(&doc.blocks[0], Block::Heading { installed, .. } if *installed == expected),
            "{version:?}"
        );
    }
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
