//! What the Skills and the Tools page share: how often each thing was used, and the leader board. The browser has the same
//! rules in `page/new-look/library-model.js`, compared through `rust/fixtures/library.json`.

use super::super::badge::joined;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

/// How often agents used one skill or tool.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Use {
    pub total: u64,
    chats: u64,
    helpers: u64,
    week: u64,
    month: u64,
    last: f64,
}

pub type ByName = BTreeMap<String, Use>;

/// The numbers of `GET /skills` and `GET /tools`.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Uses {
    /// When counting began, or 0.
    pub since: f64,
    pub skills: ByName,
    pub tools: ByName,
}

/// The time that the leader board counts.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Span {
    Week,
    #[default]
    Month,
    Total,
}

impl Span {
    pub const ALL: [Self; 3] = [Self::Week, Self::Month, Self::Total];
    pub const TEXTS: [&'static str; 3] = ["7 days", "30 days", "All"];

    fn count(self, entry: &Use) -> u64 {
        match self {
            Self::Week => entry.week,
            Self::Month => entry.month,
            Self::Total => entry.total,
        }
    }
}

const MINUTE_MS: f64 = 60_000.0;
const HOUR_MS: f64 = 60.0 * MINUTE_MS;
const DAY_MS: f64 = 24.0 * HOUR_MS;

pub fn count_of(count: u64, one: &str, many: &str) -> String {
    format!("{count} {}", if count == 1 { one } else { many })
}

pub fn ago_text(at_ms: f64, now_ms: f64) -> String {
    let passed = (now_ms - at_ms).max(0.0);
    let ago = |unit_ms: f64, one, many| {
        let count = (passed / unit_ms).floor() as u64;
        format!("{} ago", count_of(count, one, many))
    };
    if passed < MINUTE_MS {
        "just now".to_owned()
    } else if passed < HOUR_MS {
        ago(MINUTE_MS, "minute", "minutes")
    } else if passed < DAY_MS {
        ago(HOUR_MS, "hour", "hours")
    } else {
        ago(DAY_MS, "day", "days")
    }
}

/// Who used it: people's chats, the helpers they called, or both.
fn used_by(entry: &Use) -> String {
    let part = |count, whom| (count > 0).then(|| format!("{count} by {whom}"));
    let parts = [part(entry.chats, "chats"), part(entry.helpers, "helpers")];
    parts.into_iter().flatten().collect::<Vec<_>>().join(", ")
}

/// One thing's own numbers. `entry` is missing while nobody has used it.
pub fn used_text(entry: Option<&Use>, now_ms: f64) -> String {
    let Some(entry) = entry.filter(|entry| entry.total > 0) else {
        return "Not used yet".to_owned();
    };
    let times = count_of(entry.total, "time", "times");
    let last = ago_text(entry.last, now_ms);
    format!("Used {times} ({}), last {last}", used_by(entry))
}

#[derive(Debug, Clone, PartialEq)]
pub struct BoardRow {
    pub name: String,
    pub count: u64,
    /// Of the bar of the first one.
    pub share: f32,
    pub details: String,
    /// It was removed since.
    pub is_gone: bool,
}

/// `rows` has the most used first. Things without a use are only named.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Board {
    pub rows: Vec<BoardRow>,
    pub unused: Vec<String>,
}

pub fn leader_board(uses: &ByName, names: &[&str], span: Span, now_ms: f64) -> Board {
    let mut used: Vec<(&String, &Use)> = uses
        .iter()
        .filter(|(_, entry)| span.count(entry) > 0)
        .collect();
    used.sort_by_key(|(_, entry)| std::cmp::Reverse(span.count(entry))); // equal ones stay in the order of their names
    let most = used.first().map_or(0, |(_, entry)| span.count(entry));
    let row = |(name, entry): &(&String, &Use)| {
        let by = match span {
            Span::Total => used_by(entry),
            _ => String::new(),
        };
        BoardRow {
            name: (*name).clone(),
            count: span.count(entry),
            share: (span.count(entry) as f64 / most as f64) as f32,
            details: joined(&[&by, &format!("last {}", ago_text(entry.last, now_ms))]),
            is_gone: !names.contains(&name.as_str()),
        }
    };
    let is_unused = |name: &&&str| !used.iter().any(|(other, _)| other == *name);
    Board {
        rows: used.iter().map(row).collect(),
        unused: names
            .iter()
            .filter(is_unused)
            .map(|name| (*name).to_owned())
            .collect(),
    }
}

/// What stands below the heading of the board. `what` is "skill" or "tool".
pub fn board_lead(what: &str, since_ms: f64, now_ms: f64) -> String {
    if since_ms == 0.0 {
        return format!(
            "Nothing is counted yet. The next {what} that an agent uses shows up here."
        );
    }
    let began = ago_text(since_ms, now_ms);
    format!("How often your agents used each {what}. Counting began {began}.")
}

pub fn matches_query(query: &str, texts: &[&str]) -> bool {
    let all = texts.join("\n").to_lowercase();
    let query = query.to_lowercase();
    query.split_whitespace().all(|word| all.contains(word))
}

/// A folder in the list beside the details.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Folder {
    pub id: String,
    pub title: String,
    /// What it says while there is nothing in it.
    pub empty: &'static str,
    pub rows: Vec<FileRow>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRow {
    pub key: String,
    pub title: String,
    /// It belongs to the skill above it.
    pub is_topic: bool,
    pub count: u64,
    pub is_unsaved: bool,
}

/// The rows that a folder shows, each with whether it has topics. A skill can hide its topics, just as a folder hides its
/// rows. `folded` has ids and keys.
pub fn shown_rows<'a>(folder: &'a Folder, folded: &BTreeSet<String>) -> Vec<(&'a FileRow, bool)> {
    if folded.contains(&folder.id) {
        return Vec::new();
    }
    let mut is_hidden = false;
    let mut shown = Vec::new();
    for (index, row) in folder.rows.iter().enumerate() {
        if !row.is_topic {
            is_hidden = folded.contains(&row.key);
        } else if is_hidden {
            continue;
        }
        let next = folder.rows.get(index + 1);
        shown.push((row, !row.is_topic && next.is_some_and(|next| next.is_topic)));
    }
    shown
}

/// What has to be unfolded before the row `key` shows: its folder and, for a topic, its skill.
pub fn places_above<'a>(folders: &'a [Folder], key: &str) -> Vec<&'a str> {
    for folder in folders {
        let Some(index) = folder.rows.iter().position(|row| row.key == key) else {
            continue;
        };
        let mut places = vec![folder.id.as_str()];
        if folder.rows[index].is_topic {
            let skill = folder.rows[..index].iter().rfind(|row| !row.is_topic);
            places.extend(skill.map(|row| row.key.as_str()));
        }
        return places;
    }
    Vec::new()
}
