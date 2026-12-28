use super::super::pictures::{play, spoken, then};
use super::model::*;
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../../../fixtures/tools.json");

#[test]
fn the_list_of_tools_is_the_same_as_in_the_browser() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let data = Tools::parse(fixture["data"].clone()).unwrap();
    assert_eq!(json!(data.names()), fixture["names"]);
    let lists = fixture["lists"].as_array().unwrap();
    assert_eq!(lists.len(), 4);
    for case in lists {
        let folders = data.folders(case["query"].as_str().unwrap());
        assert_eq!(
            super::super::skills::tests::folders_json(&folders),
            case["folders"]
        );
    }
}

#[test]
fn an_answer_with_too_little_is_read_and_a_wrong_one_refused() {
    let data =
        Tools::parse(json!({ "groups": [{ "tools": [{ "name": "wait_jobs" }] }], "readAt": 5 }));
    assert_eq!(data.unwrap().names(), ["wait_jobs"]);
    for wrong in [json!({}), json!([]), json!({ "groups": 5 })] {
        assert!(Tools::parse(wrong.clone()).is_err(), "{wrong}");
    }
}

#[test]
fn a_tool_says_what_it_does_and_what_it_needs() {
    let (_, mut harness) = play("tool 1300x830, click Tools");
    then(&mut harness, "click hybrid_search, used 340 times");
    let words: Vec<_> = spoken(&harness)
        .into_iter()
        .map(|(name, ..)| name)
        .collect();
    let tools = Tools::parse(super::super::demo::library(0.0)["tools"].take()).unwrap();
    let tool = tools.find("hybrid_search").unwrap();
    assert!(tool.params[0].is_required && !tool.params[2].description.is_empty());
    for wanted in [
        tool.title.clone(),
        tool.description.clone(),
        format!("{} · needed", tool.params[0].name),
        format!("{} · {}", tool.params[2].name, tool.params[2].description),
    ] {
        assert!(words.contains(&wanted), "{wanted}: {words:?}");
    }
}
