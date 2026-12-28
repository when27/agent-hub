//! The rules of the Skills page. The browser has the same ones in `page/new-look/skills-model.js`, compared through
//! `rust/fixtures/skills.json`.

use super::super::badge::joined;
use super::super::library::model::{FileRow, Folder, Uses, count_of, matches_query, used_text};
use serde::Deserialize;
use serde_json::Value;

pub const TEXT_LIMIT: u64 = 256 * 1024;
pub const DESCRIPTION_MOST: usize = 180;
const NAME_MOST: usize = 40;
pub const OWN_GROUP: &str = "my";
const OWN_EMPTY: &str = "Drop Markdown files anywhere on this page, or press New skill.";
/// File names that say nothing about what is in them.
const PLAIN_NAMES: [&str; 3] = ["skill", "readme", "index"];

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Group {
    id: String,
    title: String,
    /// Why nothing in it can be changed, or "".
    pub locked: String,
}

/// One text of a skill.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SkillFile {
    pub key: String,
    pub group: String,
    /// What agents ask for.
    pub name: String,
    title: String,
    pub topic: String,
    pub file: String,
    pub description: String,
    bytes: u64,
    /// The rules that every agent always has.
    pub is_core: bool,
    pub can_remove: bool,
}

/// The answer of `GET /skills`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Skills {
    pub groups: Vec<Group>,
    pub files: Vec<SkillFile>,
    #[serde(default)]
    pub uses: Uses,
}

/// A text that the user has opened.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Draft {
    pub key: String,
    /// It is in no file yet.
    pub is_new: bool,
    pub name: String,
    pub description: String,
    pub text: String,
    pub saved_text: String,
    pub saved_description: String,
    pub has_description: bool,
    /// Which text the hub sent. It refuses to save when somebody else changed the file since.
    pub revision: String,
    /// What the hub said about the last change.
    pub error: String,
    pub is_loading: bool,
    pub is_busy: bool,
    /// Whether Remove was pressed once.
    pub is_removing: bool,
}

/// What a dropped file says about itself.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Dropped {
    pub name: String,
    pub description: String,
    pub text: String,
}

impl Skills {
    pub fn parse(answer: Value) -> Result<Self, String> {
        serde_json::from_value(answer)
            .map_err(|_| "Harness Hub sent a list that this window can't read.".to_owned())
    }

    pub fn find(&self, key: &str) -> Option<&SkillFile> {
        self.files.iter().find(|file| file.key == key)
    }

    /// The folder that a text is in, or will be in when it's new.
    pub fn group_of(&self, key: &str) -> Option<&Group> {
        let id = self.find(key).map_or(OWN_GROUP, |file| &file.group);
        self.groups.iter().find(|group| group.id == id)
    }

    /// The names an agent can ask for. The core rules are always there, so nobody asks for them.
    pub fn names(&self) -> Vec<&str> {
        self.files
            .iter()
            .filter(|file| !file.is_core && (!file.topic.is_empty() || file.is_main()))
            .map(|file| file.name.as_str())
            .collect()
    }

    /// The list beside the text: a folder for the user's own skills, one for Agent Hub and one for each plugin. New
    /// drafts stand first in the user's own folder.
    pub fn folders(&self, drafts: &[Draft], query: &str) -> Vec<Folder> {
        let is_unsaved = |key: &str| {
            drafts
                .iter()
                .any(|draft| draft.key == key && draft.is_unsaved())
        };
        let new_row = |draft: &Draft| FileRow {
            key: draft.key.clone(),
            title: match draft.name.as_str() {
                "" => "New skill".to_owned(),
                name => name.to_owned(),
            },
            is_topic: false,
            count: 0,
            is_unsaved: true,
        };
        let row = |file: &SkillFile| FileRow {
            key: file.key.clone(),
            title: if !file.topic.is_empty() {
                file.topic.clone()
            } else if file.is_main() {
                file.title.clone()
            } else {
                format!("{}/{}", file.title, file.file)
            },
            is_topic: !file.topic.is_empty(),
            count: self
                .uses
                .skills
                .get(&file.name)
                .map_or(0, |used| used.total),
            is_unsaved: is_unsaved(&file.key),
        };
        let folder = |group: &Group| {
            let is_own = group.id == OWN_GROUP;
            let fresh = drafts.iter().filter(|draft| is_own && draft.is_new);
            let files = self.files.iter().filter(|file| {
                file.group == group.id && matches_query(query, &[&file.name, &file.description])
            });
            let rows: Vec<FileRow> = fresh.map(new_row).chain(files.map(row)).collect();
            let is_waiting = is_own && rows.is_empty() && query.is_empty();
            Folder {
                id: group.id.clone(),
                title: group.title.clone(),
                empty: if is_waiting { OWN_EMPTY } else { "" },
                rows,
            }
        };
        self.groups
            .iter()
            .map(folder)
            .filter(|folder| !folder.rows.is_empty() || !folder.empty.is_empty())
            .collect()
    }
}

impl SkillFile {
    fn is_main(&self) -> bool {
        self.file == "SKILL.md"
    }

    /// Whether agents see a line that says when to use it.
    pub fn has_description(&self) -> bool {
        self.topic.is_empty() && self.is_main() && !self.is_core
    }

    /// What stands below the title of an open text.
    pub fn facts(&self, uses: &Uses, now_ms: f64) -> String {
        let size = size_text(self.bytes);
        if self.is_core {
            return joined(&["Every agent always has these rules", &size]);
        }
        let longer = match self.name == short_name(&self.key) {
            true => String::new(),
            false => format!("Agents load it as {}", self.name),
        };
        let used = used_text(uses.skills.get(&self.name), now_ms);
        joined(&[&longer, &size, &used])
    }
}

/// The name within its folder: "release-notes" or "release-notes/german". Agents know a plugin's skill by a longer one.
pub fn short_name(key: &str) -> String {
    let mut parts = key.split('/').skip(1);
    let skill = parts.next().unwrap_or_default();
    match parts.nth(1) {
        Some(topic_file) => format!("{skill}/{}", topic_file.trim_end_matches(".md")),
        None => skill.to_owned(),
    }
}

pub fn size_text(bytes: u64) -> String {
    if bytes < 1024 {
        return count_of(bytes, "byte", "bytes");
    }
    let tenths = (bytes * 10 + 512) / 1024;
    match tenths % 10 {
        0 => format!("{} KB", tenths / 10),
        rest => format!("{}.{rest} KB", tenths / 10),
    }
}

pub fn is_topic_name(name: &str) -> bool {
    name.contains('/')
}

fn is_name(part: &str) -> bool {
    let is_plain = |letter: u8| letter.is_ascii_lowercase() || letter.is_ascii_digit();
    let bytes = part.as_bytes();
    bytes.len() <= NAME_MOST
        && bytes.first().is_some_and(|&first| is_plain(first))
        && bytes
            .iter()
            .all(|&letter| is_plain(letter) || letter == b'-')
}

impl Draft {
    pub fn is_unsaved(&self) -> bool {
        self.is_new || self.text != self.saved_text || self.description != self.saved_description
    }

    pub fn description_length(&self) -> usize {
        self.description.trim().chars().count()
    }

    /// Why it can't be saved, or "". `files` are all files that exist.
    pub fn problem(&self, files: &[SkillFile]) -> String {
        let name_problem = match self.is_new {
            true => self.name_problem(files),
            false => String::new(),
        };
        if !name_problem.is_empty() {
            return name_problem;
        }
        if self.has_description {
            let length = self.description_length();
            if length == 0 {
                return "Say when agents should use it. They only see this line until they load the skill.".to_owned();
            }
            if length > DESCRIPTION_MOST {
                return format!(
                    "The line about when to use it has {length} characters. {DESCRIPTION_MOST} fit."
                );
            }
        }
        if self.text.trim().is_empty() {
            return "Write the text of the skill.".to_owned();
        }
        if self.text.len() as u64 > TEXT_LIMIT {
            return format!("The text is too long. {} fit.", size_text(TEXT_LIMIT));
        }
        String::new()
    }

    fn name_problem(&self, files: &[SkillFile]) -> String {
        if self.name.is_empty() {
            return "Give it a name, such as release-notes.".to_owned();
        }
        let parts: Vec<&str> = self.name.split('/').collect();
        if parts.len() > 2 || !parts.iter().all(|part| is_name(part)) {
            return "Use small letters, digits and dashes for the name, at most 40.".to_owned();
        }
        let exists = |name: &str| {
            files
                .iter()
                .any(|file| file.group == OWN_GROUP && short_name(&file.key) == name)
        };
        if exists(&self.name) {
            return "You already have a skill with this name.".to_owned();
        }
        if parts.len() == 2 && !exists(parts[0]) {
            let skill = parts[0];
            return format!("Save a skill called {skill} first. This is a topic of it.");
        }
        String::new()
    }
}

fn to_name(text: &str) -> String {
    let mut name = String::new();
    for letter in text.to_lowercase().chars() {
        if letter.is_ascii_lowercase() || letter.is_ascii_digit() {
            name.push(letter);
        } else if !name.is_empty() && !name.ends_with('-') {
            name.push('-');
        }
    }
    name.truncate(NAME_MOST);
    name.trim_end_matches('-').to_owned()
}

fn unquote(value: &str) -> &str {
    let inner = |quote: char| value.strip_prefix(quote)?.strip_suffix(quote);
    inner('"').or_else(|| inner('\'')).unwrap_or(value)
}

/// "name: value" with a plain word in front.
fn header_line(line: &str) -> Option<(String, &str)> {
    let (key, value) = line.split_once(':')?;
    let is_word = key.starts_with(|first: char| first.is_ascii_alphabetic())
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    is_word.then(|| (key.to_ascii_lowercase(), value.trim()))
}

/// Reads the lines between two "---" at the start, as other programs write them above their skills. Returns the name, the
/// description and the lines below.
fn read_header<'a>(lines: &'a [&'a str]) -> (String, String, &'a [&'a str]) {
    let is_edge = |line: &&str| line.trim() == "---";
    let nothing = (String::new(), String::new(), lines);
    if !lines.first().is_some_and(is_edge) {
        return nothing;
    }
    let Some(end) = lines.iter().skip(1).position(is_edge) else {
        return nothing;
    };
    let mut entries: Vec<(String, String)> = Vec::new();
    for line in &lines[1..=end] {
        if let Some((key, value)) = header_line(line) {
            let value = match value {
                ">" | ">-" | "|" | "|-" => "",
                value => unquote(value),
            };
            entries.push((key, value.to_owned()));
        } else if line.starts_with(char::is_whitespace)
            && let Some((_, value)) = entries.last_mut()
        {
            // A long value goes on in the next line.
            *value = format!("{value} {}", line.trim()).trim().to_owned();
        }
    }
    let value_of = |wanted: &str| {
        let found = entries.iter().rfind(|(key, _)| key == wanted);
        found.map_or_else(String::new, |(_, value)| value.clone())
    };
    (value_of("name"), value_of("description"), &lines[end + 2..])
}

/// A dropped Markdown file as a new skill that isn't saved yet: the user reads it first.
pub fn read_dropped_file(file_name: &str, text: &str) -> Dropped {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = text.split('\n').collect();
    let (mut name, description, body) = read_header(&lines);
    if name.is_empty() {
        let plain = file_name
            .rsplit_once('.')
            .map_or(file_name, |(plain, _)| plain);
        if !PLAIN_NAMES.contains(&plain.to_lowercase().as_str()) {
            name = plain.to_owned();
        }
    }
    let body = body.join("\n");
    let body = body.trim();
    Dropped {
        name: to_name(&name),
        description: description.split_whitespace().collect::<Vec<_>>().join(" "),
        text: match body {
            "" => String::new(),
            body => format!("{body}\n"),
        },
    }
}

fn is_text_name(name: &str) -> bool {
    let name = name.to_lowercase();
    [".md", ".markdown", ".txt"]
        .iter()
        .any(|ending| name.ends_with(ending))
}

/// Which of the dropped files, given by name and size, can become a skill, and a sentence about the others.
pub fn sort_dropped_files(files: &[(String, u64)]) -> (Vec<usize>, String) {
    let is_good = |(name, size): &(String, u64)| is_text_name(name) && *size <= TEXT_LIMIT;
    let (good, others): (Vec<usize>, Vec<usize>) =
        (0..files.len()).partition(|&index| is_good(&files[index]));
    let limit = size_text(TEXT_LIMIT);
    let note = match others.as_slice() {
        [] => String::new(),
        [only] => {
            let name = &files[*only].0;
            if is_text_name(name) {
                format!("{name} is too large for a skill. {limit} fit.")
            } else {
                format!("{name} is not a Markdown file.")
            }
        }
        _ => {
            let left = others.len();
            format!("{left} files were left out: only Markdown files up to {limit} can be skills.")
        }
    };
    (good, note)
}
