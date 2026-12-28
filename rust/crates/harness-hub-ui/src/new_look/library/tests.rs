use super::super::pictures::{play, spoken, then, value_of};
use super::model::*;
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../../../fixtures/library.json");

#[test]
fn the_leader_board_is_the_same_as_in_the_browser() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let now = fixture["now"].as_f64().unwrap();
    for (span, (expected, text)) in fixture["spans"]
        .as_array()
        .unwrap()
        .iter()
        .zip(Span::ALL.iter().zip(Span::TEXTS))
    {
        assert_eq!(span["text"], text, "{expected:?}");
    }
    let boards = fixture["boards"].as_array().unwrap();
    assert_eq!(boards.len(), 6);
    for case in boards {
        let uses: ByName = serde_json::from_value(case["uses"].clone()).unwrap();
        let names: Vec<&str> = case["names"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| name.as_str().unwrap())
            .collect();
        let span = match case["span"].as_str().unwrap() {
            "week" => Span::Week,
            "month" => Span::Month,
            "total" => Span::Total,
            other => panic!("{other}"),
        };
        let board = leader_board(&uses, &names, span, now);
        let expected = &case["board"];
        assert_eq!(json!(board.unused), expected["unused"]);
        let rows = expected["rows"].as_array().unwrap();
        assert_eq!(board.rows.len(), rows.len());
        for (index, (row, wanted)) in board.rows.iter().zip(rows).enumerate() {
            let share = wanted["share"].as_f64().unwrap() as f32;
            assert!((row.share - share).abs() < 1e-6, "{wanted}");
            let built = json!({
                "rank": index + 1, "name": row.name, "count": row.count, "share": wanted["share"],
                "details": row.details, "isGone": row.is_gone,
            });
            assert_eq!(&built, wanted, "{span:?}");
        }
    }
    for case in fixture["texts"].as_array().unwrap() {
        let entry: Option<Use> = serde_json::from_value(case["entry"].clone()).unwrap();
        assert_eq!(used_text(entry.as_ref(), now), case["text"]);
    }
    for case in fixture["leads"].as_array().unwrap() {
        let what = case["what"].as_str().unwrap();
        let since = case["since"].as_f64().unwrap();
        assert_eq!(board_lead(what, since, now), case["text"]);
    }
}

#[test]
fn folded_rows_are_the_same_as_in_the_browser() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let folders: Vec<Folder> = fixture["folders"]
        .as_array()
        .unwrap()
        .iter()
        .map(|folder| Folder {
            id: text(&folder["id"]),
            title: text(&folder["title"]),
            empty: "",
            rows: folder["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| FileRow {
                    key: text(&row["key"]),
                    title: text(&row["title"]),
                    is_topic: row["isTopic"].as_bool().unwrap(),
                    count: 0,
                    is_unsaved: false,
                })
                .collect(),
        })
        .collect();
    let folds = fixture["folds"].as_array().unwrap();
    assert_eq!(folds.len(), 5);
    for case in folds {
        let folded = case["folded"].as_array().unwrap().iter().map(text);
        let folded = folded.collect();
        let shown: Vec<Vec<Value>> = folders
            .iter()
            .map(|folder| {
                shown_rows(folder, &folded)
                    .into_iter()
                    .map(|(row, has_topics)| json!({ "key": row.key, "hasTopics": has_topics }))
                    .collect()
            })
            .collect();
        assert_eq!(json!(shown), case["shown"], "{folded:?}");
    }
    let places = fixture["places"].as_array().unwrap();
    assert_eq!(places.len(), 7);
    for case in places {
        let key = case["key"].as_str().unwrap();
        assert_eq!(json!(places_above(&folders, key)), case["places"], "{key}");
    }
}

fn says(harness: &egui_kittest::Harness<'_>, wanted: &str) -> bool {
    spoken(harness).iter().any(|(name, ..)| name == wanted)
}

#[test]
fn a_folder_and_a_skill_hide_what_belongs_to_them() {
    let (_, mut harness) = play("folds 1300x830, click Skills");
    assert!(says(&harness, "agent-hub-development") && says(&harness, "bash"));
    then(&mut harness, "click Topics of language-notes");
    assert!(says(&harness, "language-notes") && !says(&harness, "bash"));
    then(&mut harness, "click Agent Hub");
    assert!(says(&harness, "Agent Hub") && !says(&harness, "language-notes"));
    // Only its folder opened again, so the topics are still hidden.
    then(&mut harness, "click Agent Hub");
    assert!(says(&harness, "language-notes") && !says(&harness, "bash"));
}

#[test]
fn a_search_shows_folded_rows_and_the_board_unfolds_what_it_opens() {
    let (_, mut harness) = play("found 1300x830, click Tools");
    then(&mut harness, "click Search and read");
    assert!(!says(&harness, "find_files, used 12 times"));
    then(&mut harness, "focus Find a tool");
    then(&mut harness, "type find_files");
    assert!(says(&harness, "find_files, used 12 times"));
    for _ in 0.."find_files".len() {
        then(&mut harness, "key Backspace");
    }
    assert!(!says(&harness, "find_files, used 12 times"));
    let all = spoken(&harness);
    let row = all
        .iter()
        .find(|(name, ..)| name.contains(". find_files, "));
    let row = row.unwrap().0.clone();
    then(&mut harness, &format!("click {row}"));
    assert!(says(&harness, "find_files, used 12 times"));
}

#[test]
fn a_tool_that_is_open_already_shows_again_when_a_search_finds_it() {
    let tool = "find_files, used 12 times";
    let (_, mut harness) = play("again 1300x830, click Tools");
    then(&mut harness, &format!("click {tool}"));
    then(&mut harness, "click Search and read");
    assert!(!says(&harness, tool));
    then(&mut harness, "focus Find a tool");
    then(&mut harness, "type find_f");
    then(&mut harness, &format!("click {tool}"));
    then(&mut harness, "focus Find a tool");
    for _ in 0.."find_f".len() {
        then(&mut harness, "key Backspace");
    }
    assert!(says(&harness, tool));
}

#[test]
fn a_topic_that_a_search_found_still_shows_after_the_search() {
    let (_, mut harness) = play("topic 1300x830, click Skills, click Topics of language-notes");
    then(&mut harness, "focus Find a skill");
    then(&mut harness, "type gdscript");
    then(&mut harness, "click gdscript");
    then(&mut harness, "focus Find a skill");
    for _ in 0.."gdscript".len() {
        then(&mut harness, "key Backspace");
    }
    assert!(says(&harness, "gdscript") && says(&harness, "bash"));
}

#[test]
fn the_board_counts_another_time_and_opens_what_is_clicked() {
    let (_, mut harness) = play("board 1300x830, click Tools");
    let first = |harness: &_| {
        let all: Vec<_> = spoken(harness).into_iter().map(|(name, ..)| name).collect();
        all.into_iter()
            .find(|name| name.starts_with("1. "))
            .unwrap()
    };
    let month = first(&harness);
    then(&mut harness, "click All");
    let all = first(&harness);
    assert!(month.starts_with("1. get_skills, ") && all.starts_with("1. get_skills, 512 times"));
    assert_ne!(month, all);
    then(&mut harness, &format!("click {all}"));
    let words: Vec<_> = spoken(&harness)
        .into_iter()
        .map(|(name, ..)| name)
        .collect();
    assert!(
        words.iter().any(|word| word == "Read shared skills"),
        "{words:?}"
    );
}

#[test]
fn a_narrow_window_shows_the_list_or_what_is_open() {
    let (_, mut harness) = play("narrow 480x640, click Tools");
    assert!(says(&harness, "Leader board") && !says(&harness, "All tools"));
    then(&mut harness, "click find_files, used 12 times");
    assert!(says(&harness, "Find files by path") && says(&harness, "All tools"));
    assert!(
        value_of(&harness, "Find a tool").is_none(),
        "the list gave way"
    );
    then(&mut harness, "click All tools");
    assert!(value_of(&harness, "Find a tool").is_some());
}
