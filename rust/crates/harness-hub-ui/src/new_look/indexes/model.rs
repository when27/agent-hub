//! The rules of the Indexes page. The browser has the same ones in `page/new-look/indexes-model.js`,
//! compared through `rust/fixtures/indexes.json`.

use super::super::library::model::{FileRow, Folder, ago_text, matches_query};
use serde::Deserialize;
use serde_json::Value;

const FOLDERS: [(&str, &str); 3] = [
    ("ready", "Projects"),
    ("gone", "Project folder is gone"),
    ("unreadable", "Can't be read"),
];

const RADIUS: f64 = 1000.0;
/// From the middle to the eye, in radii.
const EYE: f64 = 3.2;
/// What comes closer to the eye than this is not drawn.
const TOO_CLOSE: f64 = 0.35;
const FILL: f64 = 0.5;
const ZOOM_MIN: f64 = 0.5;
const ZOOM_MAX: f64 = 24.0;
const TILT_MAX: f64 = 1.5;
const TURN_PER_PIXEL: f64 = 0.0065;
/// How far from the middle of the project the middle of a view can be.
const AWAY_MAX: f64 = 1.2;

/// How to use the map, below [`IndexMap::lead`].
pub const HINT: &str = "Turn the map by dragging or with two fingers on a trackpad. Zoom with the mouse wheel or by pinching. Hold Shift to move the map instead of turning it. Click a point to see what is closest to it. With the keyboard: the arrow keys, + and -, and Enter for the point in the middle.";

/// The folders with a colour of their own, and the rest.
const GROUPS: usize = 7;

const READ_ERROR: &str = "Harness Hub sent a list that this window can't read.";

/// 12287 as "12,287", the same on every computer.
pub fn number_text(number: u64) -> String {
    let digits = number.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// Whole megabytes, or kilobytes below one.
pub fn disk_text(bytes: u64) -> String {
    let megabytes = (bytes as f64 / (1024.0 * 1024.0) + 0.5).floor();
    if megabytes >= 1.0 {
        format!("{} MB", number_text(megabytes as u64))
    } else {
        let kilobytes = (bytes as f64 / 1024.0 + 0.5).floor().max(1.0);
        format!("{} KB", number_text(kilobytes as u64))
    }
}

fn counted(count: u64, one: &str, many: &str) -> String {
    let unit = if count == 1 { one } else { many };
    format!("{} {unit}", number_text(count))
}

fn folder_title(state: &str) -> &'static str {
    FOLDERS
        .iter()
        .find(|(id, _)| *id == state)
        .map_or("", |(_, title)| title)
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Index {
    pub id: String,
    pub name: String,
    pub root: String,
    pub state: String,
    pub files: u64,
    pub symbols: u64,
    pub vectors: u64,
    pub pieces: u64,
    pub size_bytes: u64,
    pub refreshed_at: Option<f64>,
}

/// The answer of `GET /indexes`.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Indexes {
    pub indexes: Vec<Index>,
}

impl Indexes {
    pub fn parse(answer: Value) -> Result<Self, String> {
        serde_json::from_value(answer).map_err(|_| READ_ERROR.to_owned())
    }

    pub fn find(&self, id: &str) -> Option<&Index> {
        self.indexes.iter().find(|index| index.id == id)
    }

    /// The list beside the details: the indexes by whether their project is still there.
    pub fn folders(&self, query: &str) -> Vec<Folder> {
        FOLDERS
            .iter()
            .map(|&(id, title)| Folder {
                id: id.to_owned(),
                title: title.to_owned(),
                empty: "",
                rows: self
                    .indexes
                    .iter()
                    .filter(|index| {
                        index.state == id && matches_query(query, &[&index.name, &index.root])
                    })
                    .map(|index| FileRow {
                        key: index.id.clone(),
                        title: index.name.clone(),
                        is_topic: false,
                        count: 0,
                        is_unsaved: false,
                    })
                    .collect(),
            })
            .filter(|folder: &Folder| !folder.rows.is_empty())
            .collect()
    }

    /// The page that shows when no index is open, and a row for each index with its share of the
    /// largest.
    pub fn overview(&self, now_ms: f64) -> Overview {
        let bytes = self
            .indexes
            .iter()
            .fold(0_u64, |sum, index| sum.saturating_add(index.size_bytes));
        let most = self
            .indexes
            .iter()
            .map(|index| index.vectors)
            .max()
            .unwrap_or(0)
            .max(1);
        let lead = format!(
            "{} on this computer, {} in all.",
            counted(self.indexes.len() as u64, "index", "indexes"),
            disk_text(bytes)
        );
        let lead = if self.indexes.is_empty() {
            "Nothing is indexed yet. Ask an agent to index a project, and it shows up here."
                .to_owned()
        } else if self.indexes.len() == 1 {
            lead
        } else {
            format!("{lead} The bars compare how many vectors each one has.")
        };
        let mut sorted: Vec<&Index> = self.indexes.iter().collect();
        sorted.sort_by_key(|index| std::cmp::Reverse(index.vectors));
        let rows = sorted
            .into_iter()
            .map(|index| OverviewRow {
                key: index.id.clone(),
                name: index.name.clone(),
                count: number_text(index.vectors),
                share: (index.vectors as f64 / most as f64) as f32,
                details: if index.state == "ready" {
                    refreshed_text(index, now_ms)
                } else {
                    folder_title(&index.state).to_owned()
                },
            })
            .collect();
        Overview { lead, rows }
    }
}

impl Index {
    /// What stands below the name of an index: where its project is, then what is in it.
    pub fn facts(&self, now_ms: f64) -> Vec<String> {
        if self.state == "unreadable" {
            return vec![disk_text(self.size_bytes)];
        }
        vec![
            self.root.clone(),
            format!(
                "{} · {} · {} · {} · {}",
                counted(self.files, "file", "files"),
                counted(self.symbols, "symbol", "symbols"),
                counted(self.vectors, "vector", "vectors"),
                disk_text(self.size_bytes),
                refreshed_text(self, now_ms)
            ),
        ]
    }

    /// Something to know about an index before its map, or "".
    pub fn notice(&self) -> &'static str {
        match self.state.as_str() {
            "gone" => {
                "The project folder isn't there any more, or its drive isn't connected. The index still is."
            }
            "unreadable" => {
                "This index can't be read. An agent makes a new one when it indexes the project again."
            }
            _ => "",
        }
    }

    /// Its pieces are the points of the map.
    pub fn has_map(&self) -> bool {
        self.pieces > 1
    }

    /// Why there is no map, or "" when there is one or the notice says it.
    pub fn no_map_text(&self) -> &'static str {
        if self.state == "unreadable" || self.has_map() {
            return "";
        }
        if self.pieces == 1 {
            return "This index has a single piece, so there is nothing to compare it with.";
        }
        "This index has no vectors, so there is nothing to draw. Ask an agent to index the project with meaning search."
    }
}

fn refreshed_text(index: &Index, now_ms: f64) -> String {
    index.refreshed_at.map_or_else(
        || "never finished".to_owned(),
        |at| format!("read {}", ago_text(at, now_ms)),
    )
}

#[derive(Debug, Clone, PartialEq)]
pub struct Overview {
    pub lead: String,
    pub rows: Vec<OverviewRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OverviewRow {
    pub key: String,
    pub name: String,
    pub count: String,
    pub share: f32,
    pub details: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Group {
    pub name: String,
    pub count: u64,
    /// The number of its colour.
    pub group: usize,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MapFile {
    pub path: String,
    pub group: usize,
}

/// The lines from the middle of the map, before they part to the pieces: their folder's number, where
/// they bend and where they end.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Strands {
    pub group: Vec<usize>,
    pub via: Vec<f64>,
    pub end: Vec<f64>,
}

/// The answer of `GET /indexes/map?id=`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexMap {
    pub id: String,
    pub total: u64,
    pub groups: Vec<Group>,
    pub files: Vec<MapFile>,
    pub file: Vec<usize>,
    pub first: Vec<u64>,
    pub last: Vec<u64>,
    pub name: Vec<String>,
    pub near_count: usize,
    pub near: Vec<usize>,
    pub places: Vec<f64>,
    /// The number of each piece's strand.
    pub strand: Vec<usize>,
    pub strands: Strands,
}

impl IndexMap {
    pub fn parse(answer: Value) -> Result<Self, String> {
        let map: Self = serde_json::from_value(answer).map_err(|_| READ_ERROR.to_owned())?;
        if !map.is_valid() {
            return Err(READ_ERROR.to_owned());
        }
        Ok(map)
    }

    /// Whether every number in it points at something, so that nothing below needs to look.
    fn is_valid(&self) -> bool {
        let pieces = self.file.len();
        let strands = self.strands.group.len();
        let mut groups = (self.groups.iter().map(|it| it.group))
            .chain(self.files.iter().map(|it| it.group))
            .chain(self.strands.group.iter().copied());
        self.places.len() == pieces * 3
            && [
                self.first.len(),
                self.last.len(),
                self.name.len(),
                self.strand.len(),
            ] == [pieces; 4]
            && [self.strands.via.len(), self.strands.end.len()] == [strands * 3; 2]
            && self.strand.iter().all(|&strand| strand < strands)
            && Some(self.near.len()) == pieces.checked_mul(self.near_count)
            && self.file.iter().all(|&file| file < self.files.len())
            && self.near.iter().all(|&piece| piece < pieces)
            && groups.all(|group| group < GROUPS)
            && (0..pieces)
                .all(|piece| self.strands.group[self.strand[piece]] == self.group_of(piece))
    }

    pub fn group_of(&self, piece: usize) -> usize {
        self.files[self.file[piece]].group
    }

    /// What the map shows, below it while no point is chosen.
    pub fn lead(&self) -> String {
        let shown = if (self.file.len() as u64) < self.total {
            format!(
                "{} of {} pieces, evenly chosen",
                number_text(self.file.len() as u64),
                number_text(self.total)
            )
        } else {
            format!("{} of files", counted(self.total, "piece", "pieces"))
        };
        format!(
            "{shown}, each with a line to the middle of the project. The closer two points are, the more alike is what the pieces are about."
        )
    }

    /// The piece with number `piece`: its place in the project, what is declared there, and its
    /// folder's number.
    pub fn piece_facts(&self, piece: usize) -> PieceFacts {
        let MapFile { path, group } = &self.files[self.file[piece]];
        let (first, last) = (self.first[piece], self.last[piece]);
        let lines = if first == last {
            first.to_string()
        } else {
            format!("{first}-{last}")
        };
        PieceFacts {
            place: format!("{path}:{lines}"),
            name: self.name[piece].clone(),
            group: *group,
        }
    }

    /// The numbers of the pieces closest in meaning, closest first.
    pub fn closest_pieces(&self, piece: usize) -> &[usize] {
        &self.near[piece * self.near_count..][..self.near_count]
    }

    /// Where the piece is, as the middle of a view.
    pub fn middle_of(&self, piece: usize) -> [f64; 3] {
        [0, 1, 2].map(|axis| self.places[piece * 3 + axis] / RADIUS)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PieceFacts {
    pub place: String,
    pub name: String,
    pub group: usize,
}

// The camera. A view says how far the map is turned and tilted, how large it is, and which point
// of it is in the middle.

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct View {
    pub turn: f64,
    pub tilt: f64,
    pub zoom: f64,
    pub middle: [f64; 3],
}

impl Default for View {
    fn default() -> Self {
        start_view()
    }
}

pub fn start_view() -> View {
    View {
        turn: 0.6,
        tilt: 0.35,
        zoom: 1.0,
        middle: [0.0, 0.0, 0.0],
    }
}

pub fn turn_view(view: View, right: f64, down: f64) -> View {
    View {
        turn: view.turn + right * TURN_PER_PIXEL,
        tilt: (view.tilt + down * TURN_PER_PIXEL).clamp(-TILT_MAX, TILT_MAX),
        ..view
    }
}

pub fn zoom_view(view: View, factor: f64) -> View {
    View {
        zoom: (view.zoom * factor).clamp(ZOOM_MIN, ZOOM_MAX),
        ..view
    }
}

fn scale_of(zoom: f64, size: [f64; 2]) -> f64 {
    size[0].min(size[1]) * FILL * zoom
}

/// Moves the picture by so many pixels, on a map of this width and height.
pub fn move_view(view: View, right: f64, down: f64, size: [f64; 2]) -> View {
    let scale = scale_of(view.zoom, size);
    let (across, up) = (-right / scale, down / scale);
    let step = [
        across * view.turn.cos() + up * view.tilt.sin() * view.turn.sin(),
        up * view.tilt.cos(),
        across * view.turn.sin() - up * view.tilt.sin() * view.turn.cos(),
    ];
    let middle = [0, 1, 2].map(|axis| (view.middle[axis] + step[axis]).clamp(-AWAY_MAX, AWAY_MAX));
    View { middle, ..view }
}

/// Zooms so that what is at `at` stays there. The nearer it is to the eye, the larger is its `depth_size` and
/// the less it has to move.
pub fn zoom_at(view: View, factor: f64, at: [f64; 2], depth_size: f64, size: [f64; 2]) -> View {
    let zoomed = zoom_view(view, factor);
    let part = (1.0 - zoomed.zoom / view.zoom) / depth_size;
    let [right, down] = [0, 1].map(|axis| (at[axis] - size[axis] / 2.0) * part);
    move_view(zoomed, right, down, size)
}

/// Where every point is on a map of this size, as x, y, size and depth one after the other. Size
/// 1 is a point in the middle of the map, 0 is one that isn't drawn. Depth goes from 0 at the back
/// to 1 at the front.
pub fn project_points(places: &[f64], view: &View, width: f32, height: f32) -> Vec<f32> {
    let mut points = Vec::with_capacity(places.len() / 3 * 4);
    let scale = scale_of(view.zoom, [width.into(), height.into()]);
    let (turn_cos, turn_sin) = (view.turn.cos(), view.turn.sin());
    let (tilt_cos, tilt_sin) = (view.tilt.cos(), view.tilt.sin());
    let (half_width, half_height) = (f64::from(width) / 2.0, f64::from(height) / 2.0);
    for place in places.as_chunks::<3>().0 {
        let x = place[0] / RADIUS - view.middle[0];
        let y = place[1] / RADIUS - view.middle[1];
        let z = place[2] / RADIUS - view.middle[2];
        let across = x * turn_cos + z * turn_sin;
        let along = z * turn_cos - x * turn_sin;
        let up = y * tilt_cos - along * tilt_sin;
        let front = y * tilt_sin + along * tilt_cos;
        let size = if EYE - front > TOO_CLOSE {
            EYE / (EYE - front)
        } else {
            0.0
        };
        points.push((half_width + across * size * scale) as f32);
        points.push((half_height - up * size * scale) as f32);
        points.push(size as f32);
        points.push(((front + 1.0) / 2.0).clamp(0.0, 1.0) as f32);
    }
    points
}

/// The size of a piece's dot. Where there are many they are smaller, or they would hide each other and
/// the lines.
pub fn dot_radius(count: usize, zoom: f64) -> f64 {
    1.7 * (3500.0 / count as f64).sqrt().clamp(0.6, 1.0) * zoom.sqrt().min(2.2)
}

const CURVE_STEPS: usize = 10;

/// A strand as the points on its curve. `start` is the middle of the project in the picture, `vias`
/// and `ends` are those of all strands. It is empty when a part is too close to the eye.
pub fn strand_curve(start: &[f32], vias: &[f32], ends: &[f32], strand: usize) -> Vec<[f32; 2]> {
    let parts = [start, &vias[strand * 4..], &ends[strand * 4..]];
    if parts.iter().any(|part| part[2] == 0.0) {
        return Vec::new();
    }
    let curve = (0..=CURVE_STEPS).map(|step| {
        let share = step as f32 / CURVE_STEPS as f32;
        let left = 1.0 - share;
        let weights = [left * left, 2.0 * share * left, share * share];
        [0, 1].map(|axis| (0..3).map(|part| weights[part] * parts[part][axis]).sum())
    });
    curve.collect()
}

/// The number of the drawn point nearest to a place on the map, at most `reach` pixels away, or
/// -1. In a tie the front one.
pub fn nearest_point(points: &[f32], x: f64, y: f64, reach: f64) -> i32 {
    let mut found = -1;
    let mut best = reach * reach;
    let mut depth = 0.0;
    for (index, point) in points.as_chunks::<4>().0.iter().enumerate() {
        if point[2] == 0.0 {
            continue;
        }
        let far = (f64::from(point[0]) - x).powi(2) + (f64::from(point[1]) - y).powi(2);
        let point_depth = f64::from(point[3]);
        if far > best || (far == best && found >= 0 && point_depth <= depth) {
            continue;
        }
        found = index as i32;
        best = far;
        depth = point_depth;
    }
    found
}

/// The map turns round once when it opens, so that you see its depth.
pub const OPENING_MS: f64 = 14_000.0;

/// How far it has turned after this time, from 0 to a whole turn. It starts and ends gently.
pub fn opening_turn(passed_ms: f64) -> f64 {
    let share = (passed_ms / OPENING_MS).clamp(0.0, 1.0);
    share * share * (3.0 - 2.0 * share) * 2.0 * std::f64::consts::PI
}

/// The view on the way to `goal`, a middle, after a `share` of the way.
pub fn glide_view(view: View, from: [f64; 3], goal: [f64; 3], share: f64) -> View {
    let eased = 1.0 - (1.0 - share).powi(3);
    let middle = [0, 1, 2].map(|axis| from[axis] + (goal[axis] - from[axis]) * eased);
    View { middle, ..view }
}
