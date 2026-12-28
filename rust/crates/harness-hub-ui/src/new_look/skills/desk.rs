//! The texts that are open on the Skills page and what the hub answers to their changes. Nothing reaches the agents before
//! the user presses Save. The browser has the same steps in `SkillsPage` in `page/new-look/skills.js`.

use super::model::{
    Draft, Dropped, SkillFile, Skills, read_dropped_file, short_name, sort_dropped_files,
};
use crate::client::SkillCall;
use crate::shell::Loaded;
use serde_json::{Value, json};

const SAVED_NOTE: &str = "Saved. Your agents get it the next time they load it.";
const GONE_NOTE: &str = "This skill was removed somewhere else. Your text is still here: save it to add it to My skills.";

/// A call for the hub, with the id that comes back in its answer.
pub type Call = (u64, SkillCall);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wish {
    Read,
    Save,
    Remove,
}

/// What follows from an answer of the hub.
#[derive(Debug, Default)]
pub struct Heard {
    pub note: String,
    pub call: Option<Call>,
}

#[derive(Default)]
pub struct Desk {
    pub list: Loaded<Skills>,
    /// Whether a change has brought a list that is newer than the one that is on its way.
    has_newer_list: bool,
    pub drafts: Vec<Draft>,
    /// The key of the open text, "" for the leader board, or None for the list alone in a narrow window.
    pub open: Option<String>,
    new_count: u32,
    last_id: u64,
    /// What each call without an answer is for, by its id and the key of the text.
    waiting: Vec<(u64, Wish, String)>,
}

impl Desk {
    pub fn draft(&self) -> Option<&Draft> {
        let open = self.open.as_deref()?;
        self.drafts.iter().find(|draft| draft.key == open)
    }

    pub fn draft_mut(&mut self) -> Option<&mut Draft> {
        let open = self.open.as_deref()?;
        self.drafts.iter_mut().find(|draft| draft.key == open)
    }

    fn files(&self) -> &[SkillFile] {
        self.list.data.as_ref().map_or(&[], |list| &list.files)
    }

    /// Why the open text can't be saved, or "".
    pub fn problem(&self) -> String {
        self.draft()
            .map_or_else(String::new, |draft| draft.problem(self.files()))
    }

    /// Whether closing the window would lose text. A new skill that is still empty is nothing to lose.
    pub fn has_unsaved(&self) -> bool {
        self.drafts.iter().any(|draft| {
            let is_empty = draft.name.trim().is_empty()
                && draft.text.trim().is_empty()
                && draft.description.trim().is_empty();
            draft.is_unsaved() && !(draft.is_new && is_empty)
        })
    }

    /// Takes in the list that was asked for.
    pub fn hear_list(&mut self, answer: Result<Skills, String>) {
        if std::mem::take(&mut self.has_newer_list) {
            self.list.is_loading = false;
        } else {
            self.list.finish(answer);
        }
        self.keep_lost();
    }

    /// A text with changes whose file is gone becomes a new skill, so nothing typed is lost.
    fn keep_lost(&mut self) {
        let Some(list) = &self.list.data else { return };
        let (lost, kept) = std::mem::take(&mut self.drafts)
            .into_iter()
            .partition(|draft| {
                let is_waiting = draft.is_new || draft.is_busy || !draft.is_unsaved();
                !is_waiting && list.find(&draft.key).is_none()
            });
        self.drafts = kept;
        let lost: Vec<Draft> = lost;
        for draft in lost {
            let open = self.open.clone();
            let key = self.add_draft(Dropped {
                name: short_name(&draft.key),
                description: draft.description,
                text: draft.text,
            });
            if let Some(new) = self.draft_mut() {
                new.error = GONE_NOTE.to_owned();
            }
            let was_open = open.as_ref() == Some(&draft.key);
            self.open = if was_open { Some(key) } else { open };
        }
    }

    fn call(&mut self, wish: Wish, key: &str, call: SkillCall) -> Option<Call> {
        self.last_id += 1;
        self.waiting.push((self.last_id, wish, key.to_owned()));
        Some((self.last_id, call))
    }

    fn forget(&mut self, key: &str) {
        self.drafts.retain(|draft| draft.key != key);
    }

    /// Opens a text and reads it again, unless it has changes that aren't saved.
    pub fn open(&mut self, key: Option<&str>) -> Option<Call> {
        self.open = key.map(str::to_owned);
        let key = key.filter(|key| !key.is_empty())?;
        if let Some(kept) = self.drafts.iter_mut().find(|draft| draft.key == key) {
            if kept.is_busy || kept.is_loading || kept.is_unsaved() {
                return None;
            }
            kept.is_loading = true;
        } else {
            let file = self.files().iter().find(|file| file.key == key)?;
            let draft = Draft {
                key: key.to_owned(),
                name: file.name.clone(),
                description: file.description.clone(),
                saved_description: file.description.clone(),
                has_description: file.has_description(),
                is_loading: true,
                ..Draft::default()
            };
            self.drafts.push(draft);
        }
        self.call(Wish::Read, key, SkillCall::Read(key.to_owned()))
    }

    pub fn add_draft(&mut self, dropped: Dropped) -> String {
        self.new_count += 1;
        let key = format!("new:{}", self.new_count);
        self.drafts.push(Draft {
            key: key.clone(),
            is_new: true,
            has_description: !super::model::is_topic_name(&dropped.name),
            name: dropped.name,
            description: dropped.description,
            text: dropped.text,
            ..Draft::default()
        });
        self.open = Some(key.clone());
        key
    }

    /// Each file, given by name and size, becomes a new skill that isn't saved yet. The first one opens. Returns what to
    /// tell the user, or "".
    pub fn take_files(
        &mut self,
        files: &[(String, u64)],
        read: impl Fn(usize) -> std::io::Result<Vec<u8>>,
    ) -> String {
        let (good, others) = sort_dropped_files(files);
        let mut unread = String::new();
        let mut added = Vec::new();
        for index in good {
            let name = &files[index].0;
            match read(index) {
                Ok(bytes) => {
                    let text = String::from_utf8_lossy(&bytes);
                    added.push(self.add_draft(read_dropped_file(name, &text)));
                }
                Err(_) => unread = format!("{name} could not be read."),
            }
        }
        let count = added.len();
        if let Some(first) = added.into_iter().next() {
            self.open = Some(first);
        }
        if !others.is_empty() {
            others
        } else if !unread.is_empty() {
            unread
        } else if count > 1 {
            format!("{count} new skills. Read each one, then save it.")
        } else {
            String::new()
        }
    }

    /// Gets the saved text back, or throws a new one away.
    pub fn undo(&mut self) -> Option<Call> {
        let draft = self.draft()?;
        let (key, is_new) = (draft.key.clone(), draft.is_new);
        self.forget(&key);
        self.open(Some(if is_new { "" } else { &key }))
    }

    pub fn save(&mut self) -> Option<Call> {
        let has_problem = !self.problem().is_empty();
        let list = self.list.data.as_ref()?;
        let group = list.group_of(self.open.as_deref()?);
        let is_locked = group.is_some_and(|group| !group.locked.is_empty());
        let draft = self.draft_mut()?;
        if draft.is_busy || draft.is_loading || !draft.is_unsaved() || has_problem || is_locked {
            return None;
        }
        let key = draft.key.clone();
        let (key_sent, name) = match draft.is_new {
            true => ("", draft.name.as_str()),
            false => (key.as_str(), ""),
        };
        let body = json!({
            "key": key_sent, "name": name, "description": draft.description.trim(), "text": draft.text,
            "revision": draft.revision,
        });
        draft.start();
        self.call(Wish::Save, &key, SkillCall::Save(body))
    }

    /// Asks a second time before it removes anything.
    pub fn remove(&mut self) -> Option<Call> {
        let draft = self.draft_mut()?;
        if draft.is_new || draft.is_busy || draft.is_loading {
            return None;
        }
        if !draft.is_removing {
            draft.is_removing = true;
            return None;
        }
        let key = draft.key.clone();
        let body = json!({ "key": key, "revision": draft.revision });
        draft.start();
        self.call(Wish::Remove, &key, SkillCall::Remove(body))
    }

    /// Takes in the answer to the call with this id.
    pub fn hear(&mut self, id: u64, result: Result<Value, String>) -> Heard {
        let Some(at) = self.waiting.iter().position(|(waiting, ..)| *waiting == id) else {
            return Heard::default();
        };
        let (_, wish, key) = self.waiting.remove(at);
        let answer = result.and_then(|mut answer| {
            if wish != Wish::Read {
                self.list.data = Some(Skills::parse(answer["skills"].take())?);
                self.list.error = None;
                self.has_newer_list = self.list.is_loading;
            }
            Ok(answer)
        });
        let is_open = self.open.as_deref() == Some(&key);
        let Some(draft) = self.drafts.iter_mut().find(|draft| draft.key == key) else {
            return Heard::default(); // it was thrown away meanwhile
        };
        draft.is_loading = false;
        draft.is_busy = false;
        let answer = match answer {
            Ok(answer) => answer,
            Err(message) => {
                draft.error = message;
                return Heard::default();
            }
        };
        let text = |name: &str| answer[name].as_str().unwrap_or_default().to_owned();
        match wish {
            Wish::Read => {
                draft.text = text("text");
                draft.saved_text = draft.text.clone();
                draft.description = text("description");
                draft.saved_description = draft.description.clone();
                draft.revision = text("revision");
                draft.error.clear();
                Heard::default()
            }
            Wish::Save => {
                self.forget(&key);
                self.keep_lost();
                let saved = text("key");
                Heard {
                    note: SAVED_NOTE.to_owned(),
                    call: is_open.then(|| self.open(Some(&saved))).flatten(),
                }
            }
            Wish::Remove => {
                let note = format!("{} is removed.", draft.name);
                self.forget(&key);
                self.keep_lost();
                if is_open {
                    self.open = Some(String::new());
                }
                Heard { note, call: None }
            }
        }
    }
}

impl Draft {
    fn start(&mut self) {
        self.is_busy = true;
        self.is_removing = false;
        self.error.clear();
    }
}
