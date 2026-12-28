use super::super::library::model::{Folder, Uses};
use super::super::pictures::{play, spoken, then, value_of};
use super::desk::{Call, Desk};
use super::model::*;
use crate::client::SkillCall;
use eframe::egui;
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../../../fixtures/skills.json");

pub fn folders_json(folders: &[Folder]) -> Value {
    let folder = |folder: &Folder| {
        let rows: Vec<Value> = folder
            .rows
            .iter()
            .map(|row| {
                json!({
                    "key": row.key, "title": row.title, "isTopic": row.is_topic, "count": row.count,
                    "isUnsaved": row.is_unsaved,
                })
            })
            .collect();
        json!({ "id": folder.id, "title": folder.title, "empty": folder.empty, "rows": rows })
    };
    folders.iter().map(folder).collect()
}

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}

fn cases<'a>(fixture: &'a Value, name: &str, least: usize) -> &'a Vec<Value> {
    let cases = fixture[name].as_array().unwrap();
    assert!(cases.len() >= least, "{name} has only {}", cases.len());
    cases
}

fn read<T: serde::de::DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap()
}

#[test]
fn the_list_of_skills_is_the_same_as_in_the_browser() {
    let fixture = fixture();
    for case in cases(&fixture, "lists", 16) {
        let data = Skills::parse(case["data"].clone()).unwrap();
        let drafts: Vec<Draft> = read(&case["drafts"]);
        let folders = data.folders(&drafts, case["query"].as_str().unwrap());
        assert_eq!(folders_json(&folders), case["folders"], "{}", case["query"]);
    }
    for case in cases(&fixture, "names", 2) {
        let data = Skills::parse(case["data"].clone()).unwrap();
        assert_eq!(json!(data.names()), case["names"]);
    }
    for case in cases(&fixture, "facts", 7) {
        let (file, uses): (SkillFile, Uses) = (read(&case["file"]), read(&case["uses"]));
        assert_eq!(
            file.facts(&uses, fixture["now"].as_f64().unwrap()),
            case["text"]
        );
    }
    for case in cases(&fixture, "sizes", 8) {
        assert_eq!(size_text(case["bytes"].as_u64().unwrap()), case["text"]);
    }
}

#[test]
fn a_draft_is_judged_as_in_the_browser() {
    let fixture = fixture();
    let files: Vec<SkillFile> = read(&fixture["lists"][0]["data"]["files"]);
    for case in cases(&fixture, "problems", 18) {
        let draft: Draft = read(&case["draft"]);
        assert_eq!(draft.problem(&files), case["problem"], "{draft:?}");
        assert_eq!(draft.is_unsaved(), case["isUnsaved"], "{draft:?}");
    }
    let long = Draft {
        is_new: true,
        name: "long".to_owned(),
        text: "ü".repeat(TEXT_LIMIT as usize / 2 + 1),
        ..Draft::default()
    };
    assert_eq!(long.problem(&[]), "The text is too long. 256 KB fit.");
}

#[test]
fn dropped_files_are_read_as_in_the_browser() {
    let fixture = fixture();
    for case in cases(&fixture, "dropped", 13) {
        let text = case["text"].as_str().unwrap();
        let draft = read_dropped_file(case["name"].as_str().unwrap(), text);
        let built =
            json!({ "name": draft.name, "description": draft.description, "text": draft.text });
        assert_eq!(built, case["draft"], "{}", case["name"]);
    }
    for case in cases(&fixture, "sorted", 5) {
        let given = case["given"].as_array().unwrap();
        let files: Vec<(String, u64)> = given
            .iter()
            .map(|file| (read(&file["name"]), read(&file["size"])))
            .collect();
        let (kept, note) = sort_dropped_files(&files);
        let kept: Vec<&str> = kept.iter().map(|&index| files[index].0.as_str()).collect();
        assert_eq!(
            (json!(kept), json!(note)),
            (case["kept"].clone(), case["note"].clone())
        );
    }
}

fn list(names: &[&str]) -> Value {
    let file = |name: &&str| {
        json!({
            "key": format!("my/{name}/SKILL.md"), "group": "my", "name": format!("my-{name}"), "title": name,
            "file": "SKILL.md", "description": "Use before it.", "canRemove": true,
        })
    };
    let files: Vec<Value> = names.iter().map(file).collect();
    json!({ "groups": [{ "id": "my", "title": "My skills" }], "files": files })
}

fn desk(names: &[&str]) -> Desk {
    let mut desk = Desk::default();
    desk.list.data = Some(Skills::parse(list(names)).unwrap());
    desk
}

fn answer(desk: &mut Desk, call: Option<Call>, text: &str) {
    let (id, call) = call.expect("the hub is asked");
    assert!(matches!(call, SkillCall::Read(_)), "{call:?}");
    let text = json!({ "text": text, "description": "Use before it.", "revision": "r1" });
    assert!(desk.hear(id, Ok(text)).call.is_none());
}

#[test]
fn a_changed_text_stays_while_another_one_is_open() {
    let mut desk = desk(&["notes", "other"]);
    let call = desk.open(Some("my/notes/SKILL.md"));
    assert!(desk.draft().unwrap().is_loading);
    answer(&mut desk, call, "Old");
    desk.draft_mut().unwrap().text = "New".to_owned();
    let call = desk.open(Some("my/other/SKILL.md"));
    answer(&mut desk, call, "Other");
    assert!(desk.has_unsaved());
    assert!(
        desk.open(Some("my/notes/SKILL.md")).is_none(),
        "nothing is read over it"
    );
    assert_eq!(desk.draft().unwrap().text, "New");
    let call = desk.undo();
    answer(&mut desk, call, "Old");
    assert_eq!(desk.draft().unwrap().text, "Old");
    assert!(!desk.has_unsaved());
}

#[test]
fn a_new_skill_is_sent_once_and_then_opens_as_a_file() {
    let mut desk = desk(&[]);
    assert!(desk.save().is_none(), "nothing is open");
    desk.add_draft(Dropped::default());
    assert!(desk.save().is_none(), "it has no name yet");
    let draft = desk.draft_mut().unwrap();
    draft.name = "notes".to_owned();
    draft.description = " Use before it. ".to_owned();
    draft.text = "Text\n".to_owned();
    let (id, call) = desk.save().unwrap();
    let sent = json!({ "key": "", "name": "notes", "description": "Use before it.", "text": "Text\n", "revision": "" });
    assert_eq!(call, SkillCall::Save(sent));
    assert!(desk.save().is_none(), "one is on its way");
    let saved = json!({ "ok": true, "key": "my/notes/SKILL.md", "skills": list(&["notes"]) });
    let heard = desk.hear(id, Ok(saved));
    assert!(heard.note.starts_with("Saved."));
    answer(&mut desk, heard.call, "Text\n");
    let draft = desk.draft().unwrap();
    assert_eq!(
        (draft.key.as_str(), draft.is_unsaved()),
        ("my/notes/SKILL.md", false)
    );
    assert_eq!(draft.revision, "r1");
    assert_eq!(desk.drafts.len(), 1);
}

#[test]
fn a_new_skill_with_only_a_name_has_unsaved_text() {
    let mut desk = desk(&[]);
    desk.add_draft(Dropped::default());
    assert!(!desk.has_unsaved(), "an empty new skill is nothing to lose");
    desk.draft_mut().unwrap().name = "notes".to_owned();
    assert!(desk.has_unsaved(), "a name alone would be lost");
}

#[test]
fn a_refused_change_keeps_the_text_and_says_why() {
    let mut desk = desk(&["notes"]);
    let call = desk.open(Some("my/notes/SKILL.md"));
    answer(&mut desk, call, "Old");
    desk.draft_mut().unwrap().text = "New".to_owned();
    let (id, _) = desk.save().unwrap();
    let heard = desk.hear(id, Err("Somebody else changed it.".to_owned()));
    assert!(heard.call.is_none() && heard.note.is_empty());
    let draft = desk.draft().unwrap();
    assert_eq!(
        (draft.text.as_str(), draft.error.as_str()),
        ("New", "Somebody else changed it.")
    );
    assert!(!draft.is_busy);
    assert!(desk.save().is_some(), "it can be tried again");
}

#[test]
fn a_skill_is_only_removed_after_a_second_yes() {
    let mut desk = desk(&["notes", "other"]);
    let call = desk.open(Some("my/notes/SKILL.md"));
    answer(&mut desk, call, "Text");
    assert!(desk.remove().is_none());
    assert!(desk.draft().unwrap().is_removing);
    let (id, call) = desk.remove().unwrap();
    assert_eq!(
        call,
        SkillCall::Remove(json!({ "key": "my/notes/SKILL.md", "revision": "r1" }))
    );
    let heard = desk.hear(id, Ok(json!({ "ok": true, "skills": list(&["other"]) })));
    assert_eq!(heard.note, "my-notes is removed.");
    assert_eq!(desk.open.as_deref(), Some(""));
    assert!(desk.drafts.is_empty());
    assert_eq!(desk.list.data.unwrap().names(), ["my-other"]);
}

#[test]
fn a_list_that_is_older_than_a_change_is_left_out() {
    let mut desk = desk(&["notes"]);
    let names = |desk: &Desk| json!(desk.list.data.as_ref().unwrap().names());
    for late in [Skills::parse(list(&["notes"])), Err("Too late.".to_owned())] {
        desk.list.is_loading = true;
        desk.add_draft(Dropped {
            name: "new".to_owned(),
            description: "Use it.".to_owned(),
            text: "Text".to_owned(),
        });
        let (id, _) = desk.save().unwrap();
        let saved = json!({ "key": "my/new/SKILL.md", "skills": list(&["new", "notes"]) });
        desk.hear(id, Ok(saved));
        desk.hear_list(late);
        assert_eq!(names(&desk), json!(["my-new", "my-notes"]));
        assert!(!desk.list.is_loading && desk.list.error.is_none());
        desk.hear_list(Skills::parse(list(&["notes"])));
        assert_eq!(names(&desk), json!(["my-notes"]), "this one is newer");
    }
}

/// The changed text of `other`, whose file is gone, became a new skill.
fn assert_other_is_kept(desk: &Desk) {
    let lost = desk
        .drafts
        .iter()
        .find(|draft| draft.is_new)
        .expect("the changed text of the gone file is kept");
    assert_eq!(
        (lost.name.as_str(), lost.text.as_str()),
        ("other", "Changed")
    );
    assert!(
        lost.error.starts_with("This skill was removed"),
        "{}",
        lost.error
    );
}

#[test]
fn a_save_keeps_another_changed_text_whose_file_is_gone() {
    let mut desk = desk(&["notes", "other"]);
    let call = desk.open(Some("my/notes/SKILL.md"));
    answer(&mut desk, call, "Old");
    desk.draft_mut().unwrap().text = "New".to_owned();
    let call = desk.open(Some("my/other/SKILL.md"));
    answer(&mut desk, call, "Other");
    desk.draft_mut().unwrap().text = "Changed".to_owned();
    assert!(
        desk.open(Some("my/notes/SKILL.md")).is_none(),
        "the changed text is not read over"
    );
    let (id, _) = desk.save().unwrap();
    let saved = json!({ "ok": true, "key": "my/notes/SKILL.md", "skills": list(&["notes"]) });
    let heard = desk.hear(id, Ok(saved));
    assert!(heard.note.starts_with("Saved."));
    assert!(heard.call.is_some(), "the saved text opens again");
    assert_other_is_kept(&desk);
}

#[test]
fn a_remove_keeps_another_changed_text_whose_file_is_gone() {
    let mut desk = desk(&["notes", "other"]);
    let call = desk.open(Some("my/notes/SKILL.md"));
    answer(&mut desk, call, "Text");
    let call = desk.open(Some("my/other/SKILL.md"));
    answer(&mut desk, call, "Other");
    desk.draft_mut().unwrap().text = "Changed".to_owned();
    let call = desk.open(Some("my/notes/SKILL.md"));
    answer(&mut desk, call, "Text");
    assert!(desk.remove().is_none());
    let (id, _) = desk.remove().unwrap();
    let heard = desk.hear(id, Ok(json!({ "ok": true, "skills": list(&[]) })));
    assert_eq!(heard.note, "my-notes is removed.");
    assert_eq!(desk.open.as_deref(), Some(""));
    assert_other_is_kept(&desk);
}

#[test]
fn a_text_with_changes_becomes_a_new_skill_when_its_file_is_gone() {
    let mut desk = desk(&["notes", "other", "third"]);
    for (name, text) in [("notes", "Mine"), ("other", "Same"), ("third", "Open")] {
        let call = desk.open(Some(&format!("my/{name}/SKILL.md")));
        answer(&mut desk, call, "Same");
        desk.draft_mut().unwrap().text = text.to_owned();
    }
    desk.hear_list(Skills::parse(list(&["third"])));
    assert_eq!(desk.draft().unwrap().text, "Open", "nothing else opens");
    let lost: Vec<_> = desk.drafts.iter().filter(|draft| draft.is_new).collect();
    assert_eq!(lost.len(), 1, "a text without changes is not kept");
    assert_eq!(
        (lost[0].name.as_str(), lost[0].text.as_str()),
        ("notes", "Mine")
    );
    assert!(
        lost[0].error.starts_with("This skill was removed"),
        "{}",
        lost[0].error
    );

    desk.hear_list(Skills::parse(list(&[])));
    let draft = desk.draft().unwrap();
    assert!(draft.is_new && draft.name == "third" && draft.text == "Open");
}

#[test]
fn a_locked_text_is_not_sent() {
    let mut desk = desk(&["notes"]);
    let call = desk.open(Some("my/notes/SKILL.md"));
    answer(&mut desk, call, "Old");
    desk.draft_mut().unwrap().text = "New".to_owned();
    desk.list.data.as_mut().unwrap().groups[0].locked = "It is off.".to_owned();
    assert!(desk.save().is_none());
}

/// A slow frame can get both at once.
#[test]
fn saving_and_opening_another_skill_in_one_frame_does_both() {
    let (_, mut harness) = play("both 1300x830, click Skills, click release-notes");
    then(&mut harness, "click Text of the skill");
    then(&mut harness, "type More");
    let row = spoken(&harness)
        .into_iter()
        .find(|(name, ..)| name.starts_with("auditing"));
    let pos = row.unwrap().2.center();
    let click = |pressed| egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    };
    let save = egui::Event::Key {
        key: egui::Key::S,
        physical_key: None,
        pressed: true,
        repeat: false,
        modifiers: egui::Modifiers::COMMAND,
    };
    then(&mut harness, &format!("hover {} {}", pos.x, pos.y));
    harness
        .input_mut()
        .events
        .extend([save, click(true), click(false)]);
    harness.run_steps(5);
    let text = value_of(&harness, "Text of the skill, in Markdown");
    assert!(
        text.is_some_and(|text| !text.is_empty()),
        "the other text is there"
    );
    then(&mut harness, "click release-notes, not saved");
    let refusal = "The trial doesn't change your skills.";
    let words = spoken(&harness);
    let was_sent = words
        .iter()
        .any(|(name, value, _)| name == refusal || value == refusal);
    assert!(was_sent, "{words:?}");
}

#[test]
fn an_answer_for_a_text_that_was_thrown_away_changes_nothing() {
    let mut desk = desk(&["notes"]);
    let (id, _) = desk.open(Some("my/notes/SKILL.md")).unwrap();
    desk.drafts.clear();
    desk.hear(id, Ok(json!({ "text": "Late" })));
    desk.hear(id + 7, Ok(json!({ "text": "Unknown" })));
    assert!(desk.drafts.is_empty());
}

#[test]
fn dropped_files_open_as_new_skills_and_nothing_is_sent() {
    let mut desk = desk(&[]);
    let files =
        [("b.md", 5), ("broken.md", 5), ("a.md", 5)].map(|(name, size)| (name.to_owned(), size));
    let note = desk.take_files(&files, |index| match index {
        1 => Err(std::io::ErrorKind::PermissionDenied.into()),
        _ => Ok(b"Text".to_vec()),
    });
    assert_eq!(note, "broken.md could not be read.");
    let names: Vec<&str> = desk
        .drafts
        .iter()
        .map(|draft| draft.name.as_str())
        .collect();
    assert_eq!(names, ["b", "a"]);
    assert_eq!(desk.draft().unwrap().name, "b", "the first one is open");
    let note = desk.take_files(&files[..1], |_| Ok(b"Text".to_vec()));
    assert_eq!(note, "");
}

#[derive(Debug)]
struct Dropping(std::path::PathBuf);

impl egui::DroppedFile for Dropping {
    fn path(&self) -> &std::path::Path {
        &self.0
    }

    fn bytes(&self) -> Result<Vec<u8>, String> {
        unreachable!("the page reads the file itself, with a limit")
    }
}

#[test]
fn a_file_dropped_on_the_page_can_be_edited_there() {
    // A file that is always there: Windows sometimes refuses to let a program that was just built write one.
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/Release Notes.md"
    );
    let (_, mut harness) = play("drop 1300x830, click Skills");
    let input = harness.input_mut();
    input
        .dropped_files
        .push(std::sync::Arc::new(Dropping(path.into())));
    harness.run_steps(3);
    assert_eq!(value_of(&harness, "Name").as_deref(), Some("release-notes"));
    assert_eq!(
        value_of(&harness, "When to use it").as_deref(),
        Some("Use before releases.")
    );
    let text = "Text of the skill, in Markdown";
    assert_eq!(
        value_of(&harness, text).as_deref(),
        Some("Short sentences.\n")
    );

    then(&mut harness, "click release-notes, not saved");
    then(&mut harness, "click Throw away");
    assert_eq!(value_of(&harness, "Name"), None);
    assert!(
        spoken(&harness).iter().any(|(name, ..)| name == "7 days"),
        "the board is back"
    );
}

#[test]
fn an_open_skill_shows_its_text_and_asks_before_it_removes_it() {
    let (_, mut harness) = play("edit 1300x830, click Skills, click release-notes");
    let text = value_of(&harness, "Text of the skill, in Markdown").unwrap();
    assert!(text.starts_with("# Release notes"));
    let says = |harness: &_, wanted: &str| spoken(harness).iter().any(|(name, ..)| name == wanted);
    then(&mut harness, "click Remove");
    assert!(says(&harness, "Remove for good?"));
    then(&mut harness, "click When to use it");
    assert!(
        !says(&harness, "Remove for good?"),
        "a click elsewhere takes it back"
    );
    then(&mut harness, "click agent-hub-use, used 74 times");
    assert!(!says(&harness, "Remove"), "what comes with the hub stays");
}
