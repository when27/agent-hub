//! What is on the screen: colours, pieces of text, the selection and mouse reports.

use egui::Color32;

use crate::TerminalColors;

/// Text colours that stay readable on a dark and on a light background.
const DARK_16: [u32; 16] = [
    0x6e7681, 0xff6b6b, 0x4ec9b0, 0xe5c07b, 0x61afef, 0xc678dd, 0x56b6c2, 0xdcdfe4, 0x8b949e,
    0xff8787, 0x73daca, 0xf0d28a, 0x82c4ff, 0xd79ae8, 0x7cd6e0, 0xffffff,
];

const LIGHT_16: [u32; 16] = [
    0x24292f, 0xb00020, 0x006400, 0x7a5c00, 0x0033b3, 0x8e24aa, 0x006d77, 0x57606a, 0x4b5563,
    0xc62828, 0x1b7f1b, 0x8a6d00, 0x1a4fb3, 0xa318a3, 0x007a7a, 0x000000,
];

/// The usual colours, for backgrounds that a program sets.
const PLAIN_16: [u32; 16] = [
    0x0c0c0c, 0xc50f1f, 0x13a10e, 0xc19c00, 0x0037da, 0x881798, 0x3a96dd, 0xcccccc, 0x767676,
    0xe74856, 0x16c60c, 0xf9f1a5, 0x3b78ff, 0xb4009e, 0x61d6d6, 0xf2f2f2,
];

const CUBE_LEVELS: [u8; 6] = [0, 95, 135, 175, 215, 255];

fn hex(value: u32) -> Color32 {
    Color32::from_rgb(
        ((value >> 16) & 0xff) as u8,
        ((value >> 8) & 0xff) as u8,
        (value & 0xff) as u8,
    )
}

fn resolve_color(color: vt100::Color, default: Color32, first_16: &[u32; 16]) -> Color32 {
    match color {
        vt100::Color::Default => default,
        vt100::Color::Rgb(red, green, blue) => Color32::from_rgb(red, green, blue),
        vt100::Color::Idx(index @ 0..16) => hex(first_16[usize::from(index)]),
        vt100::Color::Idx(index @ 16..232) => {
            let level = |step: u8| CUBE_LEVELS[usize::from((index - 16) / step % 6)];
            Color32::from_rgb(level(36), level(6), level(1))
        }
        vt100::Color::Idx(index) => Color32::from_gray(8 + 10 * (index - 232)),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CellStyle {
    pub fg: Color32,
    pub bg: Color32,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
}

pub fn style_for_cell(cell: &vt100::Cell, colors: &TerminalColors) -> CellStyle {
    let mut bg = resolve_color(cell.bgcolor(), colors.background, &PLAIN_16);
    let readable = if bg.intensity() < 0.5 {
        &DARK_16
    } else {
        &LIGHT_16
    };
    let mut fg = resolve_color(cell.fgcolor(), colors.foreground, readable);
    if cell.inverse() {
        std::mem::swap(&mut fg, &mut bg);
    }
    CellStyle {
        fg,
        bg,
        bold: cell.bold(),
        italic: cell.italic(),
        underline: cell.underline(),
    }
}

/// Neighbouring cells with the same style, drawn as one piece.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Run {
    pub start_col: u16,
    pub cols: u16,
    pub text: String,
    pub style: CellStyle,
}

/// The pieces of one visible row. A character outside ASCII is a piece of its own, because it can come
/// from another font with another width, and everything after it must stay in its column.
pub fn build_runs(screen: &vt100::Screen, row: u16, colors: &TerminalColors) -> Vec<Run> {
    let mut runs: Vec<Run> = Vec::new();
    for col in 0..screen.size().1.get() {
        let Some(cell) = screen.cell(row, col) else {
            break;
        };
        if cell.is_wide_continuation() {
            continue;
        }
        let style = style_for_cell(cell, colors);
        let text = if cell.has_contents() {
            cell.contents()
        } else {
            " "
        };
        match runs.last_mut() {
            Some(last) if last.style == style && last.text.is_ascii() && text.is_ascii() => {
                last.text.push_str(text);
                last.cols += 1;
            }
            _ => runs.push(Run {
                start_col: col,
                cols: cell_width(cell),
                text: text.to_owned(),
                style,
            }),
        }
    }
    runs
}

/// The cells (row, column) where a mouse selection starts and where it is now, both included.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Selection {
    pub anchor: (u16, u16),
    pub head: (u16, u16),
}

impl Selection {
    /// The selected columns of a row, or none.
    pub fn cols(&self, row: u16, cols: u16) -> Option<(u16, u16)> {
        let (start, end) = (self.anchor.min(self.head), self.anchor.max(self.head));
        let first = if row == start.0 { start.1 } else { 0 };
        let last = if row == end.0 { end.1 } else { cols - 1 };
        (start.0..=end.0).contains(&row).then_some((first, last))
    }
}

fn cell_width(cell: &vt100::Cell) -> u16 {
    if cell.is_wide() { 2 } else { 1 }
}

/// The first and last column of the text without spaces around `col`, such as a path.
pub fn word_bounds(screen: &vt100::Screen, row: u16, col: u16) -> (u16, u16) {
    let is_word = |col: u16| {
        let cell = screen.cell(row, col);
        cell.is_some_and(|cell| cell.is_wide_continuation() || !cell.contents().trim().is_empty())
    };
    if !is_word(col) {
        return (col, col);
    }
    let first = (0..col).rev().take_while(|col| is_word(*col)).last();
    let last = (col..).take_while(|col| is_word(*col)).last();
    (first.unwrap_or(col), last.unwrap_or(col))
}

/// The selected text. Spaces at the end of a row are left out, and a line that only wrapped stays one.
pub fn selection_text(screen: &vt100::Screen, selection: &Selection) -> String {
    let (rows, cols) = screen.size();
    let mut output = String::new();
    let mut is_new_line = false;
    for row in 0..rows.get() {
        let Some((first, last)) = selection.cols(row, cols.get()) else {
            continue;
        };
        if std::mem::replace(&mut is_new_line, !screen.row_wrapped(row)) {
            output.push('\n');
        }
        let cells = (first..=last).filter_map(|col| screen.cell(row, col));
        let line: String = cells
            .filter(|cell| !cell.is_wide_continuation())
            .map(|cell| {
                if cell.has_contents() {
                    cell.contents()
                } else {
                    " "
                }
            })
            .collect();
        output.push_str(if is_new_line { line.trim_end() } else { &line });
    }
    output
}

/// One mouse event in the notation that programs ask for with mode 1006. Buttons: 0 left, 1 middle,
/// 2 right, 64 wheel up, 65 wheel down.
pub fn mouse_report(
    button: u8,
    (row, col): (u16, u16),
    pressed: bool,
    modifiers: egui::Modifiers,
) -> Vec<u8> {
    let code = button
        + 4 * u8::from(modifiers.shift)
        + 8 * u8::from(modifiers.alt)
        + 16 * u8::from(modifiers.ctrl);
    let end = if pressed { 'M' } else { 'm' };
    format!("\x1b[<{code};{};{}{end}", col + 1, row + 1).into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn colors(dark: bool) -> TerminalColors {
        TerminalColors {
            background: if dark {
                Color32::from_rgb(20, 20, 20)
            } else {
                Color32::from_rgb(245, 245, 245)
            },
            foreground: if dark {
                Color32::from_rgb(220, 220, 220)
            } else {
                Color32::from_rgb(30, 30, 30)
            },
            muted: Color32::GRAY,
            accent: Color32::LIGHT_BLUE,
            selection: Color32::from_rgba_premultiplied(60, 90, 150, 120),
            error: Color32::LIGHT_RED,
        }
    }

    fn parser(cols: u16, rows: u16, text: &str) -> vt100::Parser {
        let mut parser = vt100::Parser::new(
            std::num::NonZeroU16::new(rows).unwrap(),
            std::num::NonZeroU16::new(cols).unwrap(),
            100,
        );
        parser.process(text.as_bytes());
        parser
    }

    fn cell_style(text: &str, colors: &TerminalColors) -> CellStyle {
        style_for_cell(parser(10, 2, text).screen().cell(0, 0).unwrap(), colors)
    }

    #[test]
    fn indexed_and_true_colours_are_found() {
        for (index, expected) in [
            (16, (0, 0, 0)),
            (17, (0, 0, 95)),
            (52, (95, 0, 0)),
            (196, (255, 0, 0)),
            (231, (255, 255, 255)),
            (232, (8, 8, 8)),
            (255, (238, 238, 238)),
        ] {
            let style = cell_style(&format!("\x1b[38;5;{index}mX"), &colors(true));
            let (red, green, blue) = expected;
            assert_eq!(style.fg, Color32::from_rgb(red, green, blue), "{index}");
        }
        let style = cell_style("\x1b[38;2;1;2;3mX", &colors(true));
        assert_eq!(style.fg, Color32::from_rgb(1, 2, 3));
        assert_eq!(style.bg, colors(true).background);
    }

    #[test]
    fn every_basic_text_colour_can_be_read_on_its_background() {
        for dark in [true, false] {
            for background in ["49", "40", "47", "107"] {
                for color in (30..38).chain(90..98) {
                    let text = format!("\x1b[{background};{color}mX");
                    let style = cell_style(&text, &colors(dark));
                    let difference = (style.fg.intensity() - style.bg.intensity()).abs();
                    assert!(difference > 0.12, "{dark} {background} {color}: {style:?}");
                }
            }
        }
    }

    #[test]
    fn inverse_swaps_the_colours() {
        let style = cell_style("\x1b[7mX", &colors(true));
        assert_eq!(style.fg, colors(true).background);
        assert_eq!(style.bg, colors(true).foreground);
    }

    #[test]
    fn runs_group_equal_styles_and_keep_wide_characters_in_their_columns() {
        let pieces = |text: &str| -> Vec<(u16, u16, String)> {
            build_runs(parser(8, 2, text).screen(), 0, &colors(true))
                .into_iter()
                .map(|run| (run.start_col, run.cols, run.text))
                .collect()
        };
        let piece = |start, cols, text: &str| (start, cols, text.to_owned());
        assert_eq!(pieces("AB"), [piece(0, 8, "AB      ")]);
        assert_eq!(
            pieces("A中B─"),
            [
                piece(0, 1, "A"),
                piece(1, 2, "中"),
                piece(3, 1, "B"),
                piece(4, 1, "─"),
                piece(5, 3, "   ")
            ]
        );
        assert_eq!(
            pieces("A\x1b[41mB \x1b[0mC"),
            [piece(0, 1, "A"), piece(1, 2, "B "), piece(3, 5, "C    ")]
        );
    }

    #[test]
    fn copied_text_has_no_spaces_at_the_end_and_no_breaks_in_wrapped_lines() {
        let text = |text: &str, anchor, head| {
            let parser = parser(10, 4, text);
            let forward = selection_text(parser.screen(), &Selection { anchor, head });
            let backward = Selection {
                anchor: head,
                head: anchor,
            };
            assert_eq!(selection_text(parser.screen(), &backward), forward);
            forward
        };
        assert_eq!(text("hello   \r\n中A", (0, 0), (1, 9)), "hello\n中A");
        assert_eq!(text("hello world", (0, 3), (0, 4)), "lo");
        assert_eq!(text("abcdefghijklm", (0, 0), (1, 9)), "abcdefghijklm");
        assert_eq!(text("a\r\n\r\nb", (0, 0), (2, 0)), "a\n\nb");
    }

    #[test]
    fn a_double_click_takes_everything_up_to_the_next_space() {
        let parser = parser(20, 2, "see C:/中/a.js:12 ok");
        for (col, expected) in [
            (0, (0, 2)),
            (3, (3, 3)),
            (7, (4, 16)),
            (16, (4, 16)),
            (19, (18, 19)),
        ] {
            assert_eq!(word_bounds(parser.screen(), 0, col), expected, "{col}");
        }
    }

    #[test]
    fn mouse_reports_count_from_one() {
        use egui::Modifiers;
        for (button, cell, pressed, modifiers, expected) in [
            (0, (0, 0), true, Modifiers::NONE, "\x1b[<0;1;1M"),
            (0, (2, 4), false, Modifiers::NONE, "\x1b[<0;5;3m"),
            (
                64,
                (2, 4),
                true,
                Modifiers::SHIFT | Modifiers::CTRL,
                "\x1b[<84;5;3M",
            ),
            (65, (1, 1), true, Modifiers::ALT, "\x1b[<73;2;2M"),
        ] {
            assert_eq!(
                mouse_report(button, cell, pressed, modifiers),
                expected.as_bytes()
            );
        }
    }
}
