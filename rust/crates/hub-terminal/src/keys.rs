//! What a key or pasted text sends to the shell.

use egui::{Event, Key, Modifiers};

const ESC: u8 = 0x1b;

/// The bytes of one event. Normal characters come as text events; keys only add what has no text.
/// `application_cursor` is a mode that a program sets to get its own arrow key codes.
pub fn translate_event(event: &Event, application_cursor: bool) -> Option<Vec<u8>> {
    match event {
        Event::Text(text) | Event::Ime(egui::ImeEvent::Commit(text)) => {
            Some(text.clone().into_bytes())
        }
        Event::Key {
            key,
            pressed: true,
            modifiers,
            ..
        } => translate_key(*key, *modifiers, application_cursor),
        _ => None,
    }
}

fn translate_key(key: Key, modifiers: Modifiers, application_cursor: bool) -> Option<Vec<u8>> {
    let Modifiers {
        ctrl, alt, shift, ..
    } = modifiers;
    // Windows reports AltGr as Ctrl+Alt, and the character follows as text.
    if ctrl && alt {
        return None;
    }
    let plain = match key {
        Key::Enter => Some(b'\r'),
        Key::Tab if shift => return Some(b"\x1b[Z".to_vec()),
        Key::Tab => Some(b'\t'),
        Key::Escape => Some(ESC),
        Key::Backspace if ctrl => Some(0x08),
        Key::Backspace => Some(0x7f),
        _ => None,
    };
    if let Some(byte) = plain {
        return Some(if alt { vec![ESC, byte] } else { vec![byte] });
    }
    if let Some(bytes) = special_key(key, modifiers, application_cursor) {
        return Some(bytes);
    }
    let name = if key == Key::Space {
        b' '
    } else {
        // Only keys that are named after their one character.
        <[u8; 1]>::try_from(key.symbol_or_name().as_bytes()).ok()?[0]
    };
    if ctrl {
        // The control code of a letter or bracket is its place in the alphabet.
        return matches!(name, b' ' | b'A'..=b'Z' | b'['..=b']').then(|| vec![name & 0x1f]);
    }
    // On a Mac, Option composes characters, which come as text.
    (alt && !cfg!(target_os = "macos")).then(|| {
        let letter = if shift {
            name
        } else {
            name.to_ascii_lowercase()
        };
        vec![ESC, letter]
    })
}

/// Arrows, editing and function keys in xterm's notation.
fn special_key(key: Key, modifiers: Modifiers, application_cursor: bool) -> Option<Vec<u8>> {
    let (number, end) = match key {
        Key::ArrowUp => ("", 'A'),
        Key::ArrowDown => ("", 'B'),
        Key::ArrowRight => ("", 'C'),
        Key::ArrowLeft => ("", 'D'),
        Key::End => ("", 'F'),
        Key::Home => ("", 'H'),
        Key::F1 => ("", 'P'),
        Key::F2 => ("", 'Q'),
        Key::F3 => ("", 'R'),
        Key::F4 => ("", 'S'),
        Key::Insert => ("2", '~'),
        Key::Delete => ("3", '~'),
        Key::PageUp => ("5", '~'),
        Key::PageDown => ("6", '~'),
        Key::F5 => ("15", '~'),
        Key::F6 => ("17", '~'),
        Key::F7 => ("18", '~'),
        Key::F8 => ("19", '~'),
        Key::F9 => ("20", '~'),
        Key::F10 => ("21", '~'),
        Key::F11 => ("23", '~'),
        Key::F12 => ("24", '~'),
        _ => return None,
    };
    let modifier =
        1 + u8::from(modifiers.shift) + 2 * u8::from(modifiers.alt) + 4 * u8::from(modifiers.ctrl);
    let text = if modifier > 1 {
        let number = if number.is_empty() { "1" } else { number };
        format!("\x1b[{number};{modifier}{end}")
    } else if matches!(end, 'P'..='S') || (application_cursor && number.is_empty()) {
        format!("\x1bO{end}")
    } else {
        format!("\x1b[{number}{end}")
    };
    Some(text.into_bytes())
}

/// Pasted text without control characters: they could end the paste early or run something.
pub struct Paste {
    pub bytes: Vec<u8>,
    pub lines: usize,
    /// The program does not know that this is pasted, so every line would run at once.
    pub needs_confirm: bool,
}

pub fn prepare_paste(text: &str, bracketed: bool) -> Paste {
    let cleaned: String = text
        .replace("\r\n", "\r")
        .replace('\n', "\r")
        .chars()
        .filter(|ch| !ch.is_control() || matches!(ch, '\r' | '\t'))
        .collect();
    let lines = cleaned.split('\r').count();
    let bytes = if bracketed {
        format!("\x1b[200~{cleaned}\x1b[201~").into_bytes()
    } else {
        cleaned.into_bytes()
    };
    Paste {
        bytes,
        lines,
        needs_confirm: lines > 1 && !bracketed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(key: Key, modifiers: Modifiers) -> Event {
        Event::Key {
            key,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers,
        }
    }

    fn bytes(key_code: Key, modifiers: Modifiers, application_cursor: bool) -> Option<Vec<u8>> {
        translate_event(&key(key_code, modifiers), application_cursor)
    }

    #[test]
    fn text_events_pass_through_as_utf8() {
        assert_eq!(
            translate_event(&Event::Text("abc".into()), false),
            Some(b"abc".to_vec())
        );
        assert_eq!(
            translate_event(&Event::Text("ą".into()), false),
            Some("ą".as_bytes().to_vec())
        );
    }

    #[test]
    fn basic_keys_send_expected_bytes() {
        assert_eq!(
            bytes(Key::Enter, Modifiers::NONE, false),
            Some(b"\r".to_vec())
        );
        assert_eq!(
            bytes(Key::Backspace, Modifiers::NONE, false),
            Some(vec![0x7f])
        );
        assert_eq!(bytes(Key::Tab, Modifiers::NONE, false), Some(vec![0x09]));
        assert_eq!(
            bytes(Key::Tab, Modifiers::SHIFT, false),
            Some(b"\x1b[Z".to_vec())
        );
        assert_eq!(bytes(Key::Escape, Modifiers::NONE, false), Some(vec![0x1b]));
    }

    #[test]
    fn arrows_respect_application_cursor_mode_and_modifiers() {
        let (normal, app) = (false, true);
        assert_eq!(
            bytes(Key::ArrowUp, Modifiers::NONE, normal),
            Some(b"\x1b[A".to_vec())
        );
        assert_eq!(
            bytes(Key::ArrowUp, Modifiers::NONE, app),
            Some(b"\x1bOA".to_vec())
        );
        assert_eq!(
            bytes(Key::ArrowLeft, Modifiers::NONE, normal),
            Some(b"\x1b[D".to_vec())
        );
        assert_eq!(
            bytes(Key::ArrowLeft, Modifiers::NONE, app),
            Some(b"\x1bOD".to_vec())
        );
        assert_eq!(
            bytes(Key::ArrowUp, Modifiers::CTRL, normal),
            Some(b"\x1b[1;5A".to_vec())
        );
        assert_eq!(
            bytes(Key::ArrowDown, Modifiers::SHIFT, app),
            Some(b"\x1b[1;2B".to_vec())
        );
        assert_eq!(
            bytes(Key::ArrowRight, Modifiers::ALT, normal),
            Some(b"\x1b[1;3C".to_vec())
        );
        assert_eq!(
            bytes(Key::ArrowLeft, Modifiers::SHIFT | Modifiers::CTRL, normal),
            Some(b"\x1b[1;6D".to_vec())
        );
        assert_eq!(
            bytes(Key::Home, Modifiers::NONE, app),
            Some(b"\x1bOH".to_vec())
        );
        assert_eq!(
            bytes(Key::End, Modifiers::CTRL, normal),
            Some(b"\x1b[1;5F".to_vec())
        );
    }

    #[test]
    fn editing_and_function_keys_use_xterm_sequences() {
        assert_eq!(
            bytes(Key::Insert, Modifiers::NONE, false),
            Some(b"\x1b[2~".to_vec())
        );
        assert_eq!(
            bytes(Key::Delete, Modifiers::NONE, false),
            Some(b"\x1b[3~".to_vec())
        );
        assert_eq!(
            bytes(Key::PageUp, Modifiers::NONE, false),
            Some(b"\x1b[5~".to_vec())
        );
        assert_eq!(
            bytes(Key::PageDown, Modifiers::NONE, false),
            Some(b"\x1b[6~".to_vec())
        );
        assert_eq!(
            bytes(Key::PageDown, Modifiers::SHIFT, false),
            Some(b"\x1b[6;2~".to_vec())
        );
        assert_eq!(
            bytes(Key::F1, Modifiers::NONE, false),
            Some(b"\x1bOP".to_vec())
        );
        assert_eq!(
            bytes(Key::F4, Modifiers::CTRL, false),
            Some(b"\x1b[1;5S".to_vec())
        );
        assert_eq!(
            bytes(Key::F5, Modifiers::NONE, false),
            Some(b"\x1b[15~".to_vec())
        );
        assert_eq!(
            bytes(Key::F12, Modifiers::ALT, false),
            Some(b"\x1b[24;3~".to_vec())
        );
    }

    #[test]
    fn control_letters_and_brackets_are_control_codes() {
        assert_eq!(bytes(Key::A, Modifiers::CTRL, false), Some(vec![0x01]));
        assert_eq!(bytes(Key::C, Modifiers::CTRL, false), Some(vec![0x03]));
        assert_eq!(bytes(Key::Z, Modifiers::CTRL, false), Some(vec![0x1a]));
        assert_eq!(
            bytes(Key::OpenBracket, Modifiers::CTRL, false),
            Some(vec![0x1b])
        );
        assert_eq!(
            bytes(Key::Backslash, Modifiers::CTRL, false),
            Some(vec![0x1c])
        );
        assert_eq!(
            bytes(Key::CloseBracket, Modifiers::CTRL, false),
            Some(vec![0x1d])
        );
        assert_eq!(
            bytes(Key::A, Modifiers::CTRL | Modifiers::SHIFT, false),
            Some(vec![0x01])
        );
    }

    #[test]
    fn alt_lowered_keys_send_escape_first() {
        assert_eq!(
            bytes(Key::Backspace, Modifiers::ALT, false),
            Some(vec![0x1b, 0x7f])
        );
        for (key, modifiers, sent) in [
            (Key::A, Modifiers::ALT, b"\x1ba"),
            (Key::A, Modifiers::ALT | Modifiers::SHIFT, b"\x1bA"),
            (Key::OpenBracket, Modifiers::ALT, b"\x1b["),
            (Key::Period, Modifiers::ALT, b"\x1b."),
        ] {
            // On a Mac these compose a character, which comes as text.
            let expected = (!cfg!(target_os = "macos")).then(|| sent.to_vec());
            assert_eq!(bytes(key, modifiers, false), expected, "{key:?}");
        }
    }

    #[test]
    fn altgr_reported_as_ctrl_alt_does_not_send_a_control_code() {
        let altgr = Modifiers::CTRL | Modifiers::ALT;
        assert_eq!(bytes(Key::A, altgr, false), None);
        assert_eq!(bytes(Key::E, altgr, false), None);
        assert_eq!(bytes(Key::OpenBracket, altgr, false), None);
        assert_eq!(
            translate_event(&Event::Text("ę".into()), false),
            Some("ę".as_bytes().to_vec())
        );
    }

    #[test]
    fn plain_letters_wait_for_the_text_event() {
        assert_eq!(bytes(Key::A, Modifiers::NONE, false), None);
        assert_eq!(bytes(Key::A, Modifiers::SHIFT, false), None);
        assert_eq!(bytes(Key::Space, Modifiers::NONE, false), None);
        assert_eq!(bytes(Key::Space, Modifiers::CTRL, false), Some(vec![0]));
    }

    #[test]
    fn pasted_text_cannot_end_the_paste_early_or_send_control_keys() {
        // Taking the end marker out once would leave the outer halves as a new one.
        for hostile in [
            "a\x1b[201~b",
            "a\x1b[20\x1b[201~1~b",
            "a\u{9b}201~b",
            "a\x03\x04\x7fb",
        ] {
            let text = String::from_utf8(prepare_paste(hostile, true).bytes).unwrap();
            let inside = text
                .strip_prefix("\x1b[200~")
                .and_then(|rest| rest.strip_suffix("\x1b[201~"))
                .unwrap();
            assert!(!inside.chars().any(char::is_control), "{hostile:?}");
            assert!(inside.starts_with('a') && inside.ends_with('b'));
        }
    }

    #[test]
    fn several_lines_ask_first_unless_the_program_knows_that_they_are_pasted() {
        for (text, bracketed, bytes, lines, needs_confirm) in [
            ("one\ttwo", false, "one\ttwo", 1, false),
            ("one\r\ntwo\nthree\r", false, "one\rtwo\rthree\r", 4, true),
            ("one\ntwo", true, "\x1b[200~one\rtwo\x1b[201~", 2, false),
        ] {
            let paste = prepare_paste(text, bracketed);
            assert_eq!(paste.bytes, bytes.as_bytes());
            assert_eq!((paste.lines, paste.needs_confirm), (lines, needs_confirm));
        }
    }
}
