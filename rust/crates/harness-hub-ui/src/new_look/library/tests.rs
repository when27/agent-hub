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
    let says = |harness: &_, wanted: &str| {
        let all = spoken(harness);
        all.iter().any(|(name, ..)| name == wanted)
    };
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
