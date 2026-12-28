use super::super::pictures::{play, spoken};
use super::model::*;
use crate::state::NodeStatus;
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../../../fixtures/plugins.json");

fn section_json(section: &Section) -> Value {
    let rows: Vec<Value> = section
        .rows
        .iter()
        .map(|row| {
            let status = row.status.map(|status| match status {
                NodeStatus::Done => "done",
                NodeStatus::Idle => "idle",
                NodeStatus::Stopped => "stopped",
                NodeStatus::Failed => "failed",
                other => panic!("no plugin is {other:?}"),
            });
            json!({
                "title": row.title, "version": row.version, "description": row.description, "details": row.details,
                "note": row.note, "state": { "word": row.word, "status": status },
            })
        })
        .collect();
    json!({
        "id": section.id, "title": section.title, "count": section.count, "lead": section.lead,
        "offline": section.offline, "error": section.error, "empty": section.empty, "rows": rows,
    })
}

#[test]
fn the_page_says_the_same_as_in_the_browser() {
    let mut fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = fixture["cases"].as_array_mut().unwrap();
    assert_eq!(cases.len(), 8);
    for case in cases {
        let data = Plugins::parse(case["data"].take()).unwrap();
        let open: Option<Vec<String>> = serde_json::from_value(case["open"].take()).unwrap();
        let built: Vec<Value> = sections(&data, open.as_deref())
            .iter()
            .map(section_json)
            .collect();
        let expected = case["sections"].as_array_mut().unwrap();
        for section in expected.iter_mut() {
            for row in section["rows"].as_array_mut().unwrap() {
                row.as_object_mut().unwrap().remove("id"); // only the browser keeps it
            }
        }
        assert_eq!(&built, expected, "with {open:?} open");
    }
    let notes = fixture["notes"].as_array_mut().unwrap();
    assert_eq!(notes.len(), 12);
    for case in notes {
        let data = match case["data"].take() {
            Value::Null => None,
            data => Some(Plugins::parse(data).unwrap()),
        };
        let error = case["error"].as_str().filter(|error| !error.is_empty());
        let said = note(data.as_ref(), case["isLoading"] == true, error);
        assert_eq!(said, case["note"], "{case}");
    }
}

#[test]
fn an_answer_with_too_little_or_too_much_is_read_and_a_wrong_one_refused() {
    let data = Plugins::parse(json!({
        "hub": [{ "id": "charts", "title": "Charts", "state": "tomorrow's state", "colour": "red" }],
        "apps": [{ "id": "codex" }],
        "readAt": 5,
    }))
    .unwrap();
    let sections = sections(&data, None);
    assert_eq!(sections[0].rows[0].word, "Installed");
    assert_eq!(sections[0].rows[0].status, None);
    assert_eq!(sections[1].count, "");
    for wrong in [json!({}), json!([]), json!({ "hub": 5, "apps": [] })] {
        assert!(Plugins::parse(wrong.clone()).is_err(), "{wrong}");
    }
}

#[test]
fn nothing_sticks_out_or_overlaps_at_any_width() {
    for width in [480, 620, 780, 900, 1040, 1300, 1700] {
        let line = format!("a {width}x3600, click Plugins");
        let (_, harness) = play(&line);
        let all = spoken(&harness);
        let find = |part: &str| {
            let found = all.iter().find(|(label, ..)| label.contains(part));
            found
                .unwrap_or_else(|| panic!("{part} is missing at {width}"))
                .2
        };
        let offline = find("Offline. Google Antigravity isn't open");
        let first = find("Look into a running page");
        assert!(offline.bottom() < first.top(), "at {width}");
        assert!(find("Refresh").right() < width as f32, "at {width}");

        // A screen reader gets each plugin as one text over its whole place.
        let plugins: Vec<_> = all
            .iter()
            .filter(|(label, ..)| {
                [" · On", " · Off", " · Changed", " · Broken", " · Installed"]
                    .iter()
                    .any(|word| label.contains(word))
            })
            .collect();
        assert_eq!(plugins.len(), 12, "at {width}: {plugins:?}");
        for (index, (label, _, place)) in plugins.iter().enumerate() {
            assert!(
                place.right() < width as f32,
                "{label} at {width}: {place:?}"
            );
            assert!(place.width() > 180.0, "{label} at {width}: {place:?}");
            for (other, _, next) in &plugins[index + 1..] {
                assert!(
                    !place.shrink(0.5).intersects(*next),
                    "{label} and {other} at {width}"
                );
            }
        }
        let columns = plugins
            .iter()
            .filter(|(.., place)| place.top() == plugins[0].2.top())
            .count();
        assert_eq!(columns, if width >= 900 { 2 } else { 1 }, "at {width}");
    }
}
