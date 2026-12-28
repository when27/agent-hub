//! The rules of the Tools page. The browser has the same ones in `page/new-look/tools-model.js`, compared through
//! `rust/fixtures/tools.json`.

use super::super::library::model::{FileRow, Folder, Uses, matches_query};
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Param {
    pub name: String,
    pub description: String,
    pub is_required: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Tool {
    pub name: String,
    pub title: String,
    pub description: String,
    pub params: Vec<Param>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
struct Group {
    id: String,
    title: String,
    tools: Vec<Tool>,
}

/// The answer of `GET /tools`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Tools {
    groups: Vec<Group>,
    #[serde(default)]
    pub uses: Uses,
}

impl Tools {
    pub fn parse(answer: Value) -> Result<Self, String> {
        serde_json::from_value(answer)
            .map_err(|_| "Harness Hub sent a list that this window can't read.".to_owned())
    }

    fn tools(&self) -> impl Iterator<Item = &Tool> {
        self.groups.iter().flat_map(|group| &group.tools)
    }

    pub fn names(&self) -> Vec<&str> {
        self.tools().map(|tool| tool.name.as_str()).collect()
    }

    pub fn find(&self, name: &str) -> Option<&Tool> {
        self.tools().find(|tool| tool.name == name)
    }

    /// The list beside the details: the hub's tools by what they are for.
    pub fn folders(&self, query: &str) -> Vec<Folder> {
        let row = |tool: &Tool| FileRow {
            key: tool.name.clone(),
            title: tool.name.clone(),
            is_topic: false,
            count: self.uses.tools.get(&tool.name).map_or(0, |used| used.total),
            is_unsaved: false,
        };
        let is_found =
            |tool: &&Tool| matches_query(query, &[&tool.name, &tool.title, &tool.description]);
        self.groups
            .iter()
            .map(|group| Folder {
                id: group.id.clone(),
                title: group.title.clone(),
                empty: "",
                rows: group.tools.iter().filter(is_found).map(row).collect(),
            })
            .filter(|folder| !folder.rows.is_empty())
            .collect()
    }
}
