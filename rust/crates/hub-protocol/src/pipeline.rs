//! Reading `GET /pipeline`: only what the window shows about a run.

use crate::settings::trim_js;
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StageState {
    Done,
    Active,
    Pending,
    Failed,
}

const PIPELINE_STAGE_IDS: [&str; 7] = [
    "plan",
    "implement",
    "compile",
    "billboard",
    "reconcile",
    "debloat",
    "verify_push",
];

fn is_finished(value: &str) -> bool {
    matches!(
        value,
        "ready_to_push"
            | "completed"
            | "complete"
            | "done"
            | "finished"
            | "success"
            | "succeeded"
            | "passed"
    )
}

fn is_failed(value: &str) -> bool {
    matches!(
        value,
        "escalated" | "failed" | "error" | "errored" | "timeout"
    )
}

/// `resolvePipelineStages`: the seven display stages for a backend stage id and run status.
pub fn resolve_pipeline_stages(stage: Option<&str>, status: Option<&str>) -> [StageState; 7] {
    let stage_id = stage.map(trim_js).unwrap_or("").to_lowercase();
    let run_status = status.map(trim_js).unwrap_or("").to_lowercase();

    if is_finished(&stage_id) || is_finished(&run_status) {
        return [StageState::Done; 7];
    }
    if is_failed(&stage_id) || is_failed(&run_status) {
        let known_index = PIPELINE_STAGE_IDS
            .iter()
            .position(|id| *id == stage_id.as_str());
        let failed_index = known_index.unwrap_or(PIPELINE_STAGE_IDS.len() - 1);
        let mut states = [StageState::Pending; 7];
        for (index, state) in states.iter_mut().enumerate() {
            *state = if index < failed_index {
                StageState::Done
            } else if index == failed_index {
                StageState::Failed
            } else {
                StageState::Pending
            };
        }
        return states;
    }

    let known_index = PIPELINE_STAGE_IDS
        .iter()
        .position(|id| *id == stage_id.as_str());
    let active_index = known_index.unwrap_or(0);
    let mut states = [StageState::Pending; 7];
    for (index, state) in states.iter_mut().enumerate() {
        *state = if index < active_index {
            StageState::Done
        } else if index == active_index {
            StageState::Active
        } else {
            StageState::Pending
        };
    }
    states
}

/// `pipelineRunKey`: unique across project folders, or empty when the run has no usable id.
pub fn pipeline_run_key(run: &Value) -> String {
    let Value::Object(record) = run else {
        return String::new();
    };
    if let Some(key) = record
        .get("key")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())
    {
        return key.to_owned();
    }
    let Some(id) = record
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return String::new();
    };
    if let Some(folder) = record
        .get("folder")
        .and_then(Value::as_str)
        .filter(|folder| !folder.is_empty())
    {
        return format!("{folder}:{id}");
    }
    id.to_owned()
}
