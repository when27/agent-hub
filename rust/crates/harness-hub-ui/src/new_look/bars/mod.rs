//! The fixed bars of the canvas: the top bar, the filter bar and the status bar.
//!
//! They draw what they are given and say what was asked for. What happens then is up to the window.

mod filter;
mod status;
#[cfg(test)]
mod tests;
mod top;

#[cfg(test)]
pub use filter::FILTERS;
pub use filter::FilterBar;
pub use status::StatusBar;
pub use top::TopBar;

use super::theme::Look;
use crate::canvas::filter::FilterPill;
use eframe::egui::{Rect, Ui};
use hub_protocol::{PresetId, ShowMode};

pub const TOP_HEIGHT: f32 = 52.0;
pub const FILTER_HEIGHT: f32 = 44.0;
pub const STATUS_HEIGHT: f32 = 30.0;
/// Bars below this width have less room at their ends.
const NARROW_BAR: f32 = 620.0;
const BUTTON_GAP: f32 = 4.0;

/// The room at both ends of a bar.
fn side_of(bar_width: f32) -> f32 {
    if bar_width < NARROW_BAR { 10.0 } else { 14.0 }
}

/// What was chosen or pressed in one of the bars.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// The full sidebar, not only its icons.
    ShowSidebar,
    Preset(Option<PresetId>),
    /// The place of a ready-made team in the list of them.
    Template(usize),
    Show(ShowMode),
    ClearFinished,
    Arrange,
    Fit,
    ZoomOut,
    ZoomIn,
    ResetZoom,
    Filter(FilterPill),
    /// Enter in the search field: select the first card that fits.
    OpenFirstMatch,
    /// Whether the canvas keeps fitting itself to the window.
    AutoFit(bool),
    Shortcuts,
    /// Reload what the current page shows.
    Refresh,
}

/// The separator at the lower or upper edge of a bar.
fn paint_edge(ui: &Ui, look: &Look, bar: Rect, is_below: bool) {
    let y = if is_below {
        bar.bottom() - 1.0..=bar.bottom()
    } else {
        bar.top()..=bar.top() + 1.0
    };
    let edge = Rect::from_x_y_ranges(bar.x_range(), y);
    ui.painter().rect_filled(edge, 0.0, look.line);
}
