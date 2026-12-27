use super::{ROW_HEIGHT, show_tabs};
use crate::new_look::{init, theme::Look};
use eframe::egui::{Theme, vec2};
use egui_kittest::Harness;
use egui_kittest::kittest::Queryable;
use hub_terminal::{TabAction, TabFacts};
use std::cell::RefCell;
use std::rc::Rc;

/// Draws `count` tabs in `width` and collects what they ask for.
fn tabs(count: u64, width: f32) -> (Harness<'static>, Rc<RefCell<Vec<TabAction>>>) {
    let asked = Rc::new(RefCell::new(Vec::new()));
    let sink = Rc::clone(&asked);
    let names: Vec<String> = (0..count).map(|id| format!("powershell {id}")).collect();
    let mut harness = Harness::builder()
        .with_size(vec2(width, 300.0))
        .with_theme(Theme::Dark)
        .with_context_setup(init)
        .build_ui(move |ui| {
            let facts: Vec<TabFacts<'_>> = (0..count)
                .zip(&names)
                .map(|(id, name)| TabFacts {
                    id: 10 + id,
                    name,
                    is_active: id == 0,
                    has_new_output: id == 1,
                })
                .collect();
            sink.borrow_mut()
                .extend(show_tabs(ui, Look::of(Theme::Dark), &facts));
        });
    harness.run();
    (harness, asked)
}

#[test]
fn a_tab_is_chosen_by_its_place_and_closed_by_its_id() {
    let (mut harness, asked) = tabs(3, 900.0);
    harness.get_by_label("powershell 2").click();
    harness.run();
    harness.get_by_label("Close powershell 1").click();
    harness.run();
    let asked = asked.borrow();
    assert!(
        matches!(asked[..], [TabAction::Select(2), TabAction::Close(11)]),
        "{} actions",
        asked.len()
    );
}

#[test]
fn eight_tabs_take_more_rows_in_a_narrow_window_and_none_covers_another() {
    for (width, rows) in [(1600.0, 1), (480.0, 3)] {
        let (harness, _) = tabs(8, width);
        let places = (0..8).map(|id| harness.get_by_label(&format!("powershell {id}")).rect());
        let places: Vec<_> = places.collect();
        let last = places[7];
        let row = ((last.top() - places[0].top()) / ROW_HEIGHT).round() as i32;
        assert_eq!(row + 1, rows, "{width} wide");
        for (index, place) in places.iter().enumerate() {
            assert!(place.right() <= width, "tab {index} is cut off at {width}");
            for other in &places[index + 1..] {
                let shared = place.intersect(*other);
                assert!(
                    shared.width() < 0.5 || shared.height() < 0.5,
                    "tabs overlap"
                );
            }
        }
    }
}
