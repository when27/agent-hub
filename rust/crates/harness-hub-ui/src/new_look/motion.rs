//! Short movements. Something moves only when it has just changed in front of the user, and it asks for frames only
//! until it has arrived. The page does the same with `page/new-look/motion.js` and the transitions of its style sheets.

use eframe::egui::{Color32, Context, Id, Response};

/// Something under the pointer changes its colour.
const TONE_MS: f32 = 90.0;
/// The outline of what was just selected closes in.
pub const SELECT_MS: f32 = 120.0;
/// A helper joins: first its line, then its badge.
pub const JOIN_LINE_MS: f32 = 100.0;
pub const JOIN_MS: f32 = 180.0;
/// The outline moves to the chosen preset, and its badges line up.
pub const CHOOSE_MS: f32 = 200.0;
/// Everybody is done: the checks along the crew strip, then the spark.
pub const DONE_MS: f32 = 250.0;

fn reduced_id() -> Id {
    Id::unique("reduced-motion")
}

/// Whether everything changes at once, because the user asked the system for less motion.
pub fn is_reduced(ctx: &Context) -> bool {
    ctx.data(|data| data.get_temp(reduced_id()))
        .unwrap_or(false)
}

pub fn set_reduced(ctx: &Context, is_reduced: bool) {
    ctx.data_mut(|data| data.insert_temp(reduced_id(), is_reduced));
}

/// Takes over the choice of the system, without waiting for its answer.
pub fn follow_system(ctx: &Context) {
    let ctx = ctx.clone();
    std::thread::spawn(move || {
        if system_wants_less() {
            set_reduced(&ctx, true);
            ctx.request_repaint();
        }
    });
}

#[cfg(windows)]
fn system_wants_less() -> bool {
    use windows::UI::ViewManagement::UISettings;
    let settings = UISettings::new();
    settings
        .and_then(|settings| settings.AnimationsEnabled())
        .is_ok_and(|is_enabled| !is_enabled)
}

#[cfg(target_os = "macos")]
fn system_wants_less() -> bool {
    objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
}

/// GNOME and the desktops that share its settings. Elsewhere there is no such program, and things move.
#[cfg(not(any(windows, target_os = "macos")))]
fn system_wants_less() -> bool {
    let answer = std::process::Command::new("gsettings")
        .args(["get", "org.gnome.desktop.interface", "enable-animations"])
        .output();
    answer.is_ok_and(|answer| answer.stdout.trim_ascii() == b"false")
}

/// A colour that turns from `plain` into `lit` while the pointer is over its control, and back.
pub fn tone(ctx: &Context, id: Id, is_lit: bool, plain: Color32, lit: Color32) -> Color32 {
    let seconds = if is_reduced(ctx) {
        0.0
    } else {
        TONE_MS / 1000.0
    };
    let part = ctx.animate_bool_with_time(id.with("tone"), is_lit, seconds);
    plain.lerp_to_gamma(lit, part)
}

/// [`tone`] for a control that is lit while the pointer is over it.
pub fn hover(response: &Response, plain: Color32, lit: Color32) -> Color32 {
    tone(&response.ctx, response.id, response.hovered(), plain, lit)
}

/// A value that changed a moment ago.
#[derive(Debug, Clone, PartialEq)]
pub struct Change<T> {
    pub before: T,
    pub ms: f32,
}

#[derive(Clone)]
struct Seen<T> {
    value: T,
    before: T,
    changed_at: f64,
    frame: u64,
}

/// Looks whether `value` changed less than `length_ms` ago, and asks for the next frame then. Call it in every frame
/// that shows the value: what changed while it was out of sight, or is new, does not move.
pub fn change<T>(ctx: &Context, id: Id, value: T, length_ms: f32) -> Option<Change<T>>
where
    T: Clone + PartialEq + Send + Sync + 'static,
{
    let (time, frame) = (ctx.input(|input| input.time), ctx.cumulative_frame_nr());
    let last: Option<Seen<T>> = ctx.data(|data| data.get_temp(id));
    let mut seen = last
        .filter(|seen| frame <= seen.frame + 1)
        .unwrap_or_else(|| Seen {
            value: value.clone(),
            before: value.clone(),
            changed_at: f64::NEG_INFINITY,
            frame,
        });
    if seen.value != value {
        seen.before = std::mem::replace(&mut seen.value, value);
        seen.changed_at = time;
    }
    seen.frame = frame;
    let ms = ((time - seen.changed_at) * 1000.0) as f32;
    let before = seen.before.clone();
    ctx.data_mut(|data| data.insert_temp(id, seen));
    if ms >= length_ms || is_reduced(ctx) {
        return None;
    }
    ctx.request_repaint();
    Some(Change { before, ms })
}

/// How far a part of a movement is, from 0 at `start_ms` to 1 `length_ms` later: fast first, then slower.
pub fn part(ms: f32, start_ms: f32, length_ms: f32) -> f32 {
    let left = 1.0 - ((ms - start_ms) / length_ms).clamp(0.0, 1.0);
    1.0 - left.powi(3)
}

/// Like [`part`], but it goes a little too far and comes back.
pub fn pop(ms: f32, start_ms: f32, length_ms: f32) -> f32 {
    const TOO_FAR: f32 = 1.70158;
    let left = 1.0 - ((ms - start_ms) / length_ms).clamp(0.0, 1.0);
    1.0 - (TOO_FAR + 1.0) * left.powi(3) + TOO_FAR * left.powi(2)
}

/// When the turn of number `index` out of `count` comes, if the last one shall start at `last_ms`.
pub fn turn_ms(index: usize, count: usize, last_ms: f32) -> f32 {
    last_ms * index as f32 / count.saturating_sub(1).max(1) as f32
}

#[cfg(test)]
mod tests {
    use super::*;
    use eframe::egui::{RawInput, Ui};

    /// Shows one frame. Returns whether the next one shall come at once.
    fn frame(ctx: &Context, ms: f64, show: impl FnMut(&mut Ui)) -> bool {
        let input = RawInput {
            time: Some(ms / 1000.0),
            ..RawInput::default()
        };
        let output = ctx.run_ui(input, show);
        let delay = output.viewport_output[&eframe::egui::ViewportId::ROOT].repaint_delay;
        output.drop_without_applying_deltas();
        delay.is_zero()
    }

    fn moved(ctx: &Context, ms: f64, value: char) -> Option<Change<char>> {
        let mut moved = None;
        frame(ctx, ms, |ui| {
            moved = change(ui.ctx(), Id::unique("value"), value, 100.0);
        });
        moved
    }

    #[test]
    fn a_change_moves_until_it_has_arrived_and_then_the_window_rests() {
        let ctx = Context::default();
        let on_the_way = |ms| Some(Change { before: 'a', ms });
        assert_eq!(moved(&ctx, 100.0, 'a'), None, "it is new");
        assert_eq!(moved(&ctx, 110.0, 'a'), None);
        assert_eq!(moved(&ctx, 500.0, 'b'), on_the_way(0.0));
        assert_eq!(moved(&ctx, 550.0, 'b'), on_the_way(50.0));
        let show = |ms| {
            frame(&ctx, ms, |ui| {
                change(ui.ctx(), Id::unique("value"), 'b', 100.0);
            })
        };
        assert!(show(590.0));
        // egui adds a frame of its own to the last one that was asked for.
        show(601.0);
        assert!(!show(602.0) && !show(603.0));
    }

    #[test]
    fn what_changed_out_of_sight_does_not_move() {
        let ctx = Context::default();
        moved(&ctx, 100.0, 'a');
        frame(&ctx, 110.0, |_| {});
        assert_eq!(moved(&ctx, 120.0, 'b'), None);
        assert!(moved(&ctx, 130.0, 'a').is_some(), "it is in sight again");
    }

    #[test]
    fn a_colour_fades_and_with_less_motion_it_changes_at_once() {
        for is_reduced in [false, true] {
            let ctx = Context::default();
            set_reduced(&ctx, is_reduced);
            let shown = |ms, is_lit| {
                let mut color = Color32::PLACEHOLDER;
                frame(&ctx, ms, |ui| {
                    let (plain, lit) = (Color32::BLACK, Color32::WHITE);
                    color = tone(ui.ctx(), Id::unique("button"), is_lit, plain, lit);
                });
                color
            };
            shown(100.0, false);
            assert_eq!(shown(110.0, false), Color32::BLACK);
            shown(120.0, true);
            let between = shown(150.0, true);
            assert_eq!(between == Color32::WHITE, is_reduced, "{between:?}");
            for ms in [180.0, 210.0, 240.0] {
                shown(ms, true);
            }
            assert_eq!(shown(270.0, true), Color32::WHITE);
        }
    }

    #[test]
    fn with_less_motion_nothing_moves() {
        let ctx = Context::default();
        set_reduced(&ctx, true);
        moved(&ctx, 100.0, 'a');
        assert_eq!(moved(&ctx, 110.0, 'b'), None);
    }

    #[test]
    fn movements_start_and_end_where_they_should() {
        for movement in [part, pop] {
            assert!(movement(-5.0, 0.0, 80.0).abs() < 1e-6);
            assert_eq!(movement(200.0, 100.0, 80.0), 1.0);
            assert_eq!(movement(f32::INFINITY, 100.0, 80.0), 1.0);
        }
        assert!(pop(60.0, 0.0, 80.0) > 1.0, "a pop goes a little too far");
        let turns = [0, 1, 2].map(|index| turn_ms(index, 3, 100.0));
        assert_eq!(turns, [0.0, 50.0, 100.0]);
        assert_eq!(turn_ms(0, 1, 100.0), 0.0);
    }
}
