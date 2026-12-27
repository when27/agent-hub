//! The safe Markdown subset of the changelog, the same as `page/views.js`.

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Inline {
    Text(String),
    Code(String),
    Strong(Vec<Inline>),
    Link { label: String, url: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TocEntry {
    pub(crate) anchor: String,
    pub(crate) label: String,
    pub(crate) installed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Block {
    Code(String),
    Heading {
        level: u8,
        inlines: Vec<Inline>,
        anchor: Option<String>,
        installed: bool,
    },
    List {
        ordered: bool,
        items: Vec<Vec<Inline>>,
    },
    Paragraph(Vec<Inline>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedChangelog {
    pub(crate) installed_version: String,
    pub(crate) markdown: String,
    pub(crate) blocks: Vec<Block>,
    pub(crate) versions: Vec<TocEntry>,
}

impl ParsedChangelog {
    pub(crate) fn parse(markdown: &str, installed_version: &str) -> Self {
        let normalized = markdown.replace("\r\n", "\n");
        let lines: Vec<&str> = normalized.split('\n').collect();
        let mut blocks = Vec::new();
        let mut versions = Vec::new();
        let mut heading_seq = 0u32;
        let mut i = 0usize;

        while i < lines.len() {
            let line = lines[i];
            if line.trim().is_empty() {
                i += 1;
                continue;
            }

            if let Some(mark) = fence_marker(line) {
                let mut code_lines = Vec::new();
                i += 1;
                while i < lines.len() && !lines[i].trim().starts_with(mark) {
                    code_lines.push(lines[i]);
                    i += 1;
                }
                if i < lines.len() {
                    i += 1;
                }
                blocks.push(Block::Code(code_lines.join("\n")));
                continue;
            }

            if let Some((level, text)) = heading_parts(line) {
                let inlines = parse_inlines(text);
                let mut anchor = None;
                let mut installed = false;
                if level == 2 {
                    heading_seq += 1;
                    let anchor_id = format!("cl-v-{heading_seq}");
                    let label = version_label(text);
                    installed = !installed_version.is_empty()
                        && (label.as_str() == installed_version
                            || text.starts_with(installed_version));
                    versions.push(TocEntry {
                        anchor: anchor_id.clone(),
                        label,
                        installed,
                    });
                    anchor = Some(anchor_id);
                }
                blocks.push(Block::Heading {
                    level,
                    inlines,
                    anchor,
                    installed,
                });
                i += 1;
                continue;
            }

            if let Some(item) = list_item(line) {
                let ordered = item.ordered;
                let mut items = Vec::new();
                while i < lines.len() {
                    let Some(next) = list_item(lines[i]) else {
                        break;
                    };
                    if next.ordered != ordered {
                        break;
                    }
                    let mut item = vec![next.text];
                    i += 1;
                    while i < lines.len() && continues_text(lines[i]) {
                        item.push(lines[i].trim());
                        i += 1;
                    }
                    items.push(parse_inlines(&item.join(" ")));
                }
                blocks.push(Block::List { ordered, items });
                continue;
            }

            let mut para_lines = vec![line];
            i += 1;
            while i < lines.len() && continues_text(lines[i]) {
                para_lines.push(lines[i]);
                i += 1;
            }
            let paragraph = para_lines.join(" ");
            blocks.push(Block::Paragraph(parse_inlines(&paragraph)));
        }

        Self {
            installed_version: installed_version.to_owned(),
            markdown: markdown.to_owned(),
            blocks,
            versions,
        }
    }
}

/// Whether a line carries on the paragraph or list item before it, as lines of a wrapped file do.
fn continues_text(line: &str) -> bool {
    !line.trim().is_empty()
        && heading_parts(line).is_none()
        && fence_marker(line).is_none()
        && list_item(line).is_none()
}

pub(crate) fn parse_inlines(text: &str) -> Vec<Inline> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut i = 0usize;

    while i < text.len() {
        let rest = &text[i..];
        let mut handled = false;

        if rest.starts_with('`')
            && let Some(rel) = rest[1..].find('`')
        {
            let close = i + 1 + rel;
            flush_text(&mut out, &mut buf);
            out.push(Inline::Code(text[i + 1..close].to_owned()));
            i = close + 1;
            handled = true;
        }

        if !handled
            && rest.starts_with('[')
            && let Some(rel_mid) = rest[1..].find("](")
        {
            let mid = i + 1 + rel_mid;
            if let Some(rel_end) = text[mid + 2..].find(')') {
                let end = mid + 2 + rel_end;
                let label = &text[i + 1..mid];
                let url = text[mid + 2..end].trim();
                flush_text(&mut out, &mut buf);
                out.push(Inline::Link {
                    label: label.to_owned(),
                    url: url.to_owned(),
                });
                i = end + 1;
                handled = true;
            }
        }

        if !handled
            && rest.starts_with("**")
            && let Some(rel_close) = rest[2..].find("**")
            && rel_close > 0
        {
            let close = i + 2 + rel_close;
            flush_text(&mut out, &mut buf);
            out.push(Inline::Strong(parse_inlines(&text[i + 2..close])));
            i = close + 2;
            handled = true;
        }

        if !handled {
            let ch = rest.chars().next().expect("non-empty remaining slice");
            buf.push(ch);
            i += ch.len_utf8();
        }
    }

    flush_text(&mut out, &mut buf);
    out
}

fn flush_text(out: &mut Vec<Inline>, buf: &mut String) {
    if !buf.is_empty() {
        out.push(Inline::Text(std::mem::take(buf)));
    }
}

fn fence_marker(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    let first = trimmed.as_bytes().first().copied()?;
    if first != b'`' && first != b'~' {
        return None;
    }
    let run = trimmed.bytes().take_while(|byte| *byte == first).count();
    if run >= 3 { trimmed.get(..run) } else { None }
}

fn heading_parts(line: &str) -> Option<(u8, &str)> {
    let hashes = line.bytes().take_while(|byte| *byte == b'#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &line[hashes..];
    let first = rest.chars().next()?;
    if !first.is_whitespace() {
        return None;
    }
    Some((hashes as u8, rest.trim()))
}

struct ListMatch<'a> {
    ordered: bool,
    text: &'a str,
}

fn list_item(line: &str) -> Option<ListMatch<'_>> {
    let trimmed = line.trim_start();
    let first = trimmed.chars().next()?;
    if matches!(first, '-' | '*' | '+') {
        let rest = &trimmed[first.len_utf8()..];
        let text = rest.trim_start();
        if text.len() == rest.len() {
            return None;
        }
        return Some(ListMatch {
            ordered: false,
            text,
        });
    }
    if !first.is_ascii_digit() {
        return None;
    }
    let digits_end = trimmed
        .find(|ch: char| !ch.is_ascii_digit())
        .unwrap_or(trimmed.len());
    let rest = &trimmed[digits_end..];
    let marker = rest.chars().next()?;
    if marker != '.' && marker != ')' {
        return None;
    }
    let after_marker = &rest[marker.len_utf8()..];
    let text = after_marker.trim_start();
    if text.len() == after_marker.len() {
        return None;
    }
    Some(ListMatch {
        ordered: true,
        text,
    })
}

fn version_label(text: &str) -> String {
    leading_version(text).unwrap_or(text).to_owned()
}

pub(crate) fn leading_version(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();
    let mut index = 0usize;
    for group in 0..3 {
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        if group < 2 {
            if bytes.get(index) != Some(&b'.') {
                return None;
            }
            index += 1;
        }
    }
    text.get(..index)
}
