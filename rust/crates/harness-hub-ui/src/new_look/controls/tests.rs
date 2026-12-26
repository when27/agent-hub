use super::super::icon;
use super::super::tests::{click, context, key};
use super::super::theme::Look;
use super::*;
use eframe::egui::{self, Event, Key, Pos2, RawInput, Rect, Shape, Vec2, vec2};

const WIDE: Vec2 = vec2(800.0, 600.0);

struct Painted {
    texts: Vec<(String, Rect)>,
}

impl Painted {
    fn rects(&self, text: &str) -> Vec<Rect> {
        self.texts
            .iter()
            .filter(|(painted, rect)| painted == text && rect.is_positive())
            .map(|(_, rect)| *rect)
            .collect()
    }

    fn find(&self, text: &str) -> Rect {
        *self
            .rects(text)
            .first()
            .unwrap_or_else(|| panic!("{text:?} is not visibly painted"))
    }

    fn place(&self, text: &str) -> Pos2 {
        self.find(text).center()
    }

    fn lowest(&self, text: &str) -> Pos2 {
        self.rects(text)
            .into_iter()
            .max_by(|a, b| a.center().y.total_cmp(&b.center().y))
            .unwrap_or_else(|| panic!("{text:?} is not visibly painted"))
            .center()
    }

    fn shows(&self, text: &str) -> bool {
        !self.rects(text).is_empty()
    }
}

fn run<R>(
    ctx: &egui::Context,
    size: Vec2,
    events: Vec<Event>,
    mut add_contents: impl FnMut(&mut egui::Ui) -> R,
) -> (R, Painted) {
    let input = RawInput {
        screen_rect: Some(Rect::from_min_size(Pos2::ZERO, size)),
        events,
        ..Default::default()
    };
    let mut result = None;
    let output = ctx.run_ui(input, |ui| {
        result = Some(add_contents(ui));
    });
    let texts: Vec<(String, Rect)> = output
        .shapes
        .iter()
        .filter_map(|clipped| match &clipped.shape {
            Shape::Text(text) => {
                let rect = text.galley.rect.translate(text.pos.to_vec2());
                Some((
                    text.galley.job.text.clone(),
                    rect.intersect(clipped.clip_rect),
                ))
            }
            _ => None,
        })
        .collect();
    output.drop_without_applying_deltas();
    (result.expect("egui ran the ui closure"), Painted { texts })
}

fn render_list<'a>(
    ctx: &'a egui::Context,
    choices: &'a [&'a str],
) -> impl Fn(usize, Vec<Event>) -> (Option<usize>, Painted) + 'a {
    move |chosen, events| {
        run(ctx, WIDE, events, |ui| {
            let look = Look::of(ui.ctx().theme());
            list(ui, look, "Model", choices, chosen, 210.0)
        })
    }
}

fn text_event(text: &str) -> Vec<Event> {
    vec![Event::Text(text.to_owned())]
}

#[test]
fn buttons_are_30_or_24_high_and_icon_buttons_are_square() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let mut text = String::new();
    let (sizes, _) = run(&ctx, WIDE, vec![], |ui| {
        let main = Button::main("Update now").with_icon(icon::UPDATE).size(ui);
        let plain = Button::plain("Reset").size(ui);
        let quiet = Button::quiet("Clear finished").size(ui);
        let small = Button::quiet("Copy").with_icon(icon::COPY).small().size(ui);
        let icon_only = Button::icon(icon::PLUS, "Zoom in").size(ui);
        let icon_small = Button::icon(icon::CLOSE, "Close").small().size(ui);
        let field = Field::new("Port", &mut text).width(210.0).show(ui, look);
        let shown = Button::main("Update now").show(ui, look);
        (
            main,
            plain,
            quiet,
            small,
            icon_only,
            icon_small,
            field.rect.size(),
            shown.rect.size(),
        )
    });
    assert_eq!(sizes.0.y, 30.0);
    assert_eq!(sizes.1.y, 30.0);
    assert_eq!(sizes.2.y, 30.0);
    assert_eq!(sizes.3.y, 24.0);
    assert_eq!(sizes.4, vec2(30.0, 30.0));
    assert_eq!(sizes.5, vec2(24.0, 24.0));
    assert_eq!(sizes.6.y, 30.0);
    assert_eq!(sizes.7.y, 30.0);
}

#[test]
fn a_click_on_a_switch_returns_the_new_choice_and_none_for_the_chosen_one() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let choices = ["One", "Two", "Three"];
    let render = |chosen: usize, events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            switch(ui, look, "Pick", &choices, chosen, SwitchKind::Normal)
        })
    };
    let (result, texts) = render(1, vec![]);
    assert_eq!(result, None);
    let one = texts.place("One");
    let two = texts.place("Two");
    let (result, _) = render(1, click(two));
    assert_eq!(result, None, "clicking the chosen choice changes nothing");
    let (result, _) = render(1, click(one));
    assert_eq!(result, Some(0));
}

#[test]
fn arrow_keys_go_round_a_switch_and_keep_one_tab_stop() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let choices = ["One", "Two", "Three"];
    let render = |chosen: usize, events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            let result = switch(ui, look, "Pick", &choices, chosen, SwitchKind::Normal);
            let after = Button::plain("After").show(ui, look);
            (result, after.id)
        })
    };
    let focused = || ctx.memory(|memory| memory.focused());

    let ((_, after_id), _) = render(0, vec![]);
    assert_eq!(focused(), None);

    let ((result, _), _) = render(0, key(Key::Tab));
    assert_eq!(result, None);
    let switch_focus = focused().expect("Tab focuses the switch");
    assert_ne!(Some(switch_focus), Some(after_id));

    let ((result, _), _) = render(0, key(Key::ArrowLeft));
    assert_eq!(result, Some(2), "left goes round to the last choice");
    assert_eq!(focused(), Some(switch_focus));

    let ((result, _), _) = render(2, key(Key::ArrowUp));
    assert_eq!(result, Some(1), "up goes back");
    assert_eq!(focused(), Some(switch_focus));

    let ((result, _), _) = render(1, key(Key::ArrowDown));
    assert_eq!(result, Some(2), "down goes forward");
    assert_eq!(focused(), Some(switch_focus));

    let ((result, _), _) = render(2, key(Key::ArrowRight));
    assert_eq!(result, Some(0), "right goes round to the first choice");
    assert_eq!(focused(), Some(switch_focus));

    let ((_, after_id), _) = render(0, key(Key::Tab));
    assert_eq!(focused(), Some(after_id), "the switch is only one tab stop");
}

#[test]
fn the_width_of_a_switch_does_not_change_with_the_choice() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let choices = ["A", "A much longer choice", "Mid"];
    let render = |chosen: usize| {
        run(&ctx, WIDE, vec![], |ui| {
            ui.horizontal(|ui| {
                switch(ui, look, "Pick", &choices, chosen, SwitchKind::Normal);
                Button::plain("After").show(ui, look);
            });
        })
    };
    let mut lefts = Vec::new();
    for chosen in 0..choices.len() {
        let (_, texts) = render(chosen);
        lefts.push(texts.find("After").left());
    }
    assert!(
        lefts.windows(2).all(|pair| pair[0] == pair[1]),
        "the switch width changed with the choice: {lefts:?}"
    );
}

#[test]
fn a_disabled_control_reacts_to_nothing_and_takes_no_focus() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let render = |events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            let reactions = ui.add_enabled_ui(false, |ui| {
                let button = Button::main("Disabled").show(ui, look);
                let is_on = on_off(ui, look, "Off", true);
                let picked = switch(ui, look, "Pick", &["One", "Two"], 0, SwitchKind::Normal);
                let chosen = list(ui, look, "Model", &["Alpha", "Beta"], 0, 210.0);
                let has_reacted = button.hovered() || button.clicked() || button.enabled();
                (has_reacted, is_on, picked, chosen)
            });
            let enabled = Button::plain("Enabled").show(ui, look);
            (reactions.inner, enabled.id)
        })
    };
    let (_, texts) = render(vec![]);
    for name in ["Disabled", icon::CHECK.glyph, "Two", "Alpha"] {
        let ((reactions, _), _) = render(click(texts.place(name)));
        assert_eq!(reactions, (false, None, None, None), "a click on {name}");
    }
    let (_, after) = render(vec![]);
    assert!(!after.shows("Beta"), "a disabled list stays closed");
    let ((_, enabled_id), _) = render(key(Key::Tab));
    let focus = ctx.memory(|memory| memory.focused());
    assert_eq!(focus, Some(enabled_id), "Tab skips disabled controls");
}

#[test]
fn an_on_off_switch_changes_by_click_and_by_key() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let render = |events: Vec<Event>| {
        let (result, texts) = run(&ctx, WIDE, events, |ui| on_off(ui, look, "Sounds", true));
        (result, texts)
    };
    let (result, texts) = render(vec![]);
    assert_eq!(result, None);
    let (result, _) = render(click(texts.place(icon::CHECK.glyph)));
    assert_eq!(result, Some(false));
    render(key(Key::Tab));
    let (result, _) = render(key(Key::Space));
    assert_eq!(result, Some(false));
}

#[test]
fn typing_changes_the_field() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let mut text = String::new();
    let render = |text: &mut String, events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            let response = Field::new("Port", text)
                .hint("Type a port")
                .width(210.0)
                .show(ui, look);
            (response.changed(), response.has_focus())
        })
    };
    let ((_, _), texts) = render(&mut text, vec![]);
    let hint = texts.place("Type a port");
    let ((_, focused), _) = render(&mut text, click(hint));
    assert!(focused);

    let ((changed, _), _) = render(&mut text, text_event("81"));
    assert_eq!(text, "81");
    assert!(changed, "typing marks the field changed");

    let ((changed, _), _) = render(&mut text, text_event("你好"));
    assert_eq!(text, "81你好");
    assert!(changed);
}

#[test]
fn the_clear_button_empties_the_field_and_keeps_the_keyboard() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let mut text = "checkout".to_owned();
    let render = |text: &mut String, events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            let response = Field::search("Search cards", text)
                .hint("Search")
                .width(210.0)
                .show(ui, look);
            (response.changed(), response.has_focus())
        })
    };
    let ((_, _), texts) = render(&mut text, vec![]);
    let field_at = texts.place("checkout");
    let clear_at = texts.find(icon::CLOSE.glyph).center();
    let ((_, focused), _) = render(&mut text, click(field_at));
    assert!(focused);

    let ((changed, _), _) = render(&mut text, click(clear_at));
    assert_eq!(text, "");
    assert!(changed, "clearing marks the field changed");
    let ((_, focused_after), texts) = render(&mut text, vec![]);
    assert!(focused_after, "the field keeps the keyboard after clearing");
    assert!(texts.shows("Search"), "the hint returns after clearing");

    let ((changed, _), _) = render(&mut text, text_event("x"));
    assert_eq!(text, "x");
    assert!(changed, "the field still takes typing after clearing");
}

#[test]
fn a_list_opens_chooses_by_click_and_clicking_the_chosen_one_returns_none() {
    let ctx = context(egui::Theme::Dark);
    let render = render_list(&ctx, &["Alpha", "Beta", "Gamma"]);
    let (result, texts) = render(0, vec![]);
    assert_eq!(result, None);
    let field_at = texts.place("Alpha");
    let (result, _) = render(0, click(field_at));
    assert_eq!(result, None);

    let (_, texts) = render(0, vec![]);
    assert!(texts.shows("Gamma"), "the open list shows all choices");
    let beta = texts.place("Beta");
    let (result, _) = render(0, click(beta));
    assert_eq!(result, Some(1));

    let (_, texts) = render(1, vec![]);
    assert!(!texts.shows("Gamma"), "the list closes after choosing");
    let field_at = texts.place("Beta");
    render(1, click(field_at));
    let (_, texts) = render(1, vec![]);
    assert!(texts.shows("Gamma"));
    let chosen_beta = texts.lowest("Beta");
    let (result, _) = render(1, click(chosen_beta));
    assert_eq!(result, None, "clicking the chosen choice returns nothing");
    let (_, texts) = render(1, vec![]);
    assert!(
        !texts.shows("Gamma"),
        "the list closes after clicking the chosen choice"
    );
}

#[test]
fn a_list_chooses_by_keys_and_escape_keeps_the_old_choice() {
    let ctx = context(egui::Theme::Dark);
    let render = render_list(&ctx, &["Alpha", "Beta", "Gamma"]);
    let (_, texts) = render(0, vec![]);
    let field_at = texts.place("Alpha");
    render(0, click(field_at));
    let (_, texts) = render(0, vec![]);
    assert!(texts.shows("Gamma"));

    let (result, _) = render(0, key(Key::ArrowDown));
    assert_eq!(result, None);
    let (result, _) = render(0, key(Key::Enter));
    assert_eq!(result, Some(1));
    let (_, texts) = render(1, vec![]);
    assert!(!texts.shows("Gamma"), "choosing by keys closes the list");

    let field_at = texts.place("Beta");
    render(1, click(field_at));
    let (_, texts) = render(1, vec![]);
    assert!(texts.shows("Gamma"));
    let (result, _) = render(1, key(Key::Escape));
    assert_eq!(result, None);
    let (_, texts) = render(1, vec![]);
    assert!(!texts.shows("Gamma"), "Escape closes the list");
    assert!(texts.shows("Beta"), "Escape keeps the old choice");
}

#[test]
fn a_list_opens_from_the_keyboard_and_chooses_with_space() {
    let ctx = context(egui::Theme::Dark);
    let render = render_list(&ctx, &["Alpha", "Beta"]);
    render(0, key(Key::Tab));
    let (result, _) = render(0, key(Key::Space));
    assert_eq!(result, None);
    let (_, texts) = render(0, vec![]);
    assert!(
        texts.shows("Beta"),
        "Space opens the list from the keyboard"
    );
    let (result, _) = render(0, key(Key::ArrowDown));
    assert_eq!(result, None);
    let (result, _) = render(0, key(Key::Space));
    assert_eq!(result, Some(1));
}

#[test]
fn an_arrow_key_opens_a_list_and_leaves_the_keyboard_on_it() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let render = |events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            list(ui, look, "Model", &["Alpha", "Beta"], 0, 210.0);
            Button::plain("Below").show(ui, look).has_focus()
        })
    };
    render(key(Key::Tab));
    let focused = ctx.memory(|memory| memory.focused());
    render(key(Key::ArrowDown));
    let (is_below_focused, texts) = render(vec![]);
    assert!(texts.shows("Beta"), "down opens the list");
    assert!(!is_below_focused, "down does not move on to what is below");
    render(key(Key::Escape));
    let (_, texts) = render(vec![]);
    assert!(!texts.shows("Beta"));
    assert_eq!(ctx.memory(|memory| memory.focused()), focused);
}

#[test]
fn a_long_error_is_shown_whole_and_moves_what_is_below() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let error = "Use a number from 1 to 65535 that no other program on this computer uses.";
    let mut text = "81x3".to_owned();
    let mut below = |error| {
        let (_, texts) = run(&ctx, WIDE, vec![], |ui| {
            Field::new("Port", &mut text)
                .width(210.0)
                .error(error)
                .show(ui, look);
            Button::plain("Below").show(ui, look);
        });
        (
            texts.find("Below").top(),
            texts.rects(error.unwrap_or("Below"))[0],
        )
    };
    let (without, _) = below(None);
    let (with, error_rect) = below(Some(error));
    assert!(
        error_rect.height() > 2.0 * 15.0,
        "it takes more than one line"
    );
    assert!(error_rect.width() <= 210.0);
    assert!(with > error_rect.bottom() && with > without);
}

#[test]
fn screen_readers_hear_the_chosen_one_and_the_error() {
    let ctx = context(egui::Theme::Dark);
    ctx.enable_accesskit();
    let look = Look::of(ctx.theme());
    let mut text = "81x3".to_owned();
    let output = ctx.run_ui(RawInput::default(), |ui| {
        switch(ui, look, "Show", &["All", "Running"], 1, SwitchKind::Normal);
        list(ui, look, "Model", &["Alpha", "Beta"], 1, 210.0);
        let error = Some("Use a number.");
        Field::new("Port", &mut text).error(error).show(ui, look);
    });
    let update = output.platform_output.accesskit_update.as_ref();
    let nodes = &update.expect("the tree for screen readers").nodes;
    let value = |name: &str| {
        let found = nodes.iter().find(|(_, node)| node.label() == Some(name));
        let (_, node) = found.unwrap_or_else(|| panic!("nothing is called {name:?}"));
        node.value().map(str::to_owned)
    };
    assert_eq!(value("Show").as_deref(), Some("Running"));
    assert_eq!(value("Model").as_deref(), Some("Beta"));
    assert_eq!(value("Port. Use a number.").as_deref(), Some("81x3"));
    output.drop_without_applying_deltas();
}

#[test]
fn push_id_keeps_two_fields_with_the_same_name_apart() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let mut values = [String::new(), String::new()];
    let render = |values: &mut [String; 2], events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            ui.horizontal(|ui| {
                for (index, value) in values.iter_mut().enumerate() {
                    ui.push_id(index, |ui| {
                        Field::new("Field", value)
                            .hint("Type")
                            .width(160.0)
                            .show(ui, look);
                    });
                }
            });
        })
    };
    let (_, texts) = render(&mut values, vec![]);
    let first_at = texts
        .rects("Type")
        .into_iter()
        .map(|rect| rect.center())
        .min_by(|a, b| a.x.total_cmp(&b.x))
        .expect("both hints are painted");
    render(&mut values, click(first_at));
    render(&mut values, text_event("z"));
    assert_eq!(values[0], "z");
    assert_eq!(values[1], "");
}

#[test]
fn controls_do_not_panic_in_a_60_by_40_window() {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        let ctx = context(theme);
        let look = Look::of(ctx.theme());
        let mut search = "checkout a very long non-Latin name 你好".to_owned();
        let mut port = "81x3".to_owned();
        let mut plain = String::new();
        let long = "A model with a name that is much too long for this list and Привет, 你好";
        let choices_long = [long, "Short"];
        let choices_empty: [&str; 0] = [];
        for events in [
            Vec::<Event>::new(),
            click(Pos2::new(30.0, 20.0)),
            key(Key::Tab),
            key(Key::ArrowDown),
            key(Key::ArrowUp),
            key(Key::Enter),
            key(Key::Space),
            key(Key::Escape),
        ] {
            run(&ctx, vec2(60.0, 40.0), events, |ui| {
                let _ = Button::main("Update now")
                    .with_icon(icon::UPDATE)
                    .show(ui, look);
                let _ = Button::plain("Reset").show(ui, look);
                let _ = Button::quiet("Clear finished").small().show(ui, look);
                let _ = Button::icon(icon::CLOSE, "Close").small().show(ui, look);
                let _ = switch(
                    ui,
                    look,
                    "Pick",
                    &["None", "Low", "Medium", "High"],
                    99,
                    SwitchKind::Main,
                );
                let _ = switch(ui, look, "Long", &choices_long, 0, SwitchKind::Normal);
                let _ = switch(ui, look, "Empty", &choices_empty, 3, SwitchKind::Normal);
                let _ = on_off(ui, look, "On", true);
                let _ = on_off(ui, look, "Off", false);
                let _ = Field::search("Search zero", &mut search)
                    .hint("Search cards")
                    .width(0.0)
                    .show(ui, look);
                let _ = Field::search("Search full", &mut search)
                    .hint("Search cards")
                    .width(210.0)
                    .show(ui, look);
                let _ = Field::new("Port", &mut port)
                    .width(0.0)
                    .error(Some("Use a number from 1 to 65535."))
                    .show(ui, look);
                let _ = Field::new("Plain", &mut plain)
                    .width(210.0)
                    .error(Some(long))
                    .show(ui, look);
                let _ = list(ui, look, "List zero", &choices_long, 0, 0.0);
                let _ = list(ui, look, "List full", &choices_long, 0, 210.0);
                let _ = list(ui, look, "List empty", &choices_empty, 5, 210.0);
                let _ = list(ui, look, "List off", &choices_long, 9, 0.0);
            });
        }
    }
}

#[test]
fn an_open_list_closes_without_a_change_on_tab_another_click_elsewhere_or_disabling() {
    #[derive(Clone, Copy, Debug)]
    enum Closing {
        Tab,
        Click,
        Elsewhere,
        Disabled,
    }
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let choices = ["Alpha", "Beta", "Gamma"];
    let render = |events: Vec<Event>, is_enabled: bool| {
        run(&ctx, WIDE, events, |ui| {
            if !is_enabled {
                ui.disable();
            }
            list(ui, look, "Model", &choices, 0, 210.0)
        })
    };
    let (_, texts) = render(vec![], true);
    let field_at = texts.place("Alpha");
    for closing in [
        Closing::Tab,
        Closing::Click,
        Closing::Elsewhere,
        Closing::Disabled,
    ] {
        let (result, _) = render(click(field_at), true);
        assert_eq!(result, None, "{closing:?}: the list opens");
        let (result, texts) = render(vec![], true);
        assert_eq!(result, None, "{closing:?}");
        assert!(texts.shows("Gamma"), "{closing:?}: the list stays open");
        let (result, _) = match closing {
            Closing::Tab => render(key(Key::Tab), true),
            Closing::Click => render(click(field_at), true),
            Closing::Elsewhere => render(click(Pos2::new(500.0, 500.0)), true),
            Closing::Disabled => render(vec![], false),
        };
        assert_eq!(result, None, "{closing:?} makes no change");
        let (_, texts) = render(vec![], true);
        assert!(!texts.shows("Gamma"), "{closing:?} closes the list");
    }
}

#[test]
fn reopening_a_list_after_escape_starts_the_mark_on_the_chosen_row_again() {
    let ctx = context(egui::Theme::Dark);
    let render = render_list(&ctx, &["Alpha", "Beta", "Gamma"]);
    let (_, texts) = render(0, vec![]);
    let field_at = texts.place("Alpha");
    let (result, _) = render(0, click(field_at));
    assert_eq!(result, None);
    let (result, _) = render(0, key(Key::ArrowDown));
    assert_eq!(result, None);
    let (result, _) = render(0, key(Key::ArrowDown));
    assert_eq!(result, None);
    let (result, _) = render(0, key(Key::Escape));
    assert_eq!(result, None);
    let (_, texts) = render(0, vec![]);
    assert!(!texts.shows("Gamma"), "Escape closes the list");
    let (result, _) = render(0, click(field_at));
    assert_eq!(result, None);
    let (_, texts) = render(0, vec![]);
    assert!(texts.shows("Gamma"), "the list opens again");
    let (result, _) = render(0, key(Key::Enter));
    assert_eq!(result, None, "the chosen row is marked again");
    let (_, texts) = render(0, vec![]);
    assert!(!texts.shows("Gamma"), "Enter closes the list");
}

#[test]
fn a_long_list_opens_on_its_chosen_row_shows_at_most_eight_rows_and_scrolls_to_the_first() {
    let ctx = context(egui::Theme::Dark);
    ctx.style_mut_of(egui::Theme::Dark, |style| {
        style.scroll_animation = egui::style::ScrollAnimation::none();
    });
    let look = Look::of(ctx.theme());
    let names: Vec<String> = (0..12).map(|index| format!("Choice {index}")).collect();
    let choices: Vec<&str> = names.iter().map(String::as_str).collect();
    let render = |events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            list(ui, look, "Model", &choices, 11, 210.0)
        })
    };
    let (_, texts) = render(vec![]);
    let field = texts.find("Choice 11");
    let field_at = field.center();
    let (result, _) = render(click(field_at));
    assert_eq!(result, None);
    render(vec![]);
    let (_, texts) = render(vec![]);
    let is_row_visible = |texts: &Painted, name: &str| {
        texts
            .rects(name)
            .into_iter()
            .any(|rect| rect.top() > field.bottom())
    };
    assert!(
        is_row_visible(&texts, "Choice 11"),
        "the chosen row is in view"
    );
    assert!(
        !is_row_visible(&texts, "Choice 0"),
        "the list opened scrolled down"
    );
    let visible_rows = names
        .iter()
        .filter(|name| is_row_visible(&texts, name.as_str()))
        .count();
    assert!(
        visible_rows <= 8,
        "at most 8 rows are shown, got {visible_rows}"
    );
    for _ in 0..11 {
        let (result, _) = render(key(Key::ArrowUp));
        assert_eq!(result, None);
    }
    render(vec![]);
    let (_, texts) = render(vec![]);
    assert!(
        is_row_visible(&texts, "Choice 0"),
        "the first row is scrolled into view"
    );
    assert!(
        !is_row_visible(&texts, "Choice 11"),
        "the last row is scrolled out of view"
    );
}

#[test]
fn a_list_with_no_choices_does_not_open_by_click_or_by_key() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let choices: [&str; 0] = [];
    let render = |events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            list(ui, look, "Empty", &choices, 0, 210.0)
        })
    };
    let (result, texts) = render(vec![]);
    assert_eq!(result, None);
    let field_at = texts.place(icon::CARET_DOWN.glyph);
    let (result, _) = render(click(field_at));
    assert_eq!(result, None);
    assert!(
        !egui::Popup::is_any_open(&ctx),
        "a click does not open an empty list"
    );
    let (result, _) = render(key(Key::Tab));
    assert_eq!(result, None);
    assert!(!egui::Popup::is_any_open(&ctx));
    for pressed in [
        Key::ArrowDown,
        Key::ArrowUp,
        Key::ArrowLeft,
        Key::ArrowRight,
        Key::Space,
        Key::Enter,
    ] {
        let (result, _) = render(key(pressed));
        assert_eq!(result, None, "{pressed:?}");
        assert!(
            !egui::Popup::is_any_open(&ctx),
            "{pressed:?} does not open an empty list"
        );
    }
}

#[test]
fn a_list_with_chosen_out_of_range_marks_the_last_row() {
    let ctx = context(egui::Theme::Dark);
    let render = render_list(&ctx, &["Alpha", "Beta", "Gamma"]);
    let (_, texts) = render(5, vec![]);
    let field_at = texts.place(icon::CARET_DOWN.glyph);
    let (result, _) = render(5, click(field_at));
    assert_eq!(result, None);
    let (_, texts) = render(5, vec![]);
    assert!(texts.shows("Gamma"), "the list opens");
    let (result, _) = render(5, key(Key::ArrowUp));
    assert_eq!(result, None);
    let (result, _) = render(5, key(Key::Enter));
    assert_eq!(result, Some(1), "the last row was marked");
}

#[test]
fn the_arrow_keys_never_choose_what_a_switch_does_not_have() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let render = |choices: &[&str], chosen: usize, events: Vec<Event>| {
        let show =
            |ui: &mut egui::Ui| switch(ui, look, "Pick", choices, chosen, SwitchKind::Normal);
        run(&ctx, WIDE, events, show).0
    };
    render(&[], 0, key(Key::Tab));
    let focus = ctx.memory(|memory| memory.focused());
    assert!(focus.is_some());
    for arrow in [
        Key::ArrowUp,
        Key::ArrowDown,
        Key::ArrowLeft,
        Key::ArrowRight,
    ] {
        for chosen in [0, 3, 99] {
            assert_eq!(render(&[], chosen, key(arrow)), None, "{chosen}, {arrow:?}");
            let picked = render(&["One", "Two", "Three"], chosen, key(arrow));
            let picked = picked.expect("an arrow key chooses another one");
            assert!(picked < 3, "{chosen}, {arrow:?}: {picked}");
            assert_eq!(ctx.memory(|memory| memory.focused()), focus);
        }
    }
}

#[test]
fn a_disabled_search_field_takes_no_typing_and_its_clear_button_does_nothing() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let mut text = "checkout".to_owned();
    let render = |text: &mut String, events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            ui.add_enabled_ui(false, |ui| {
                let response = Field::search("Search cards", text)
                    .hint("Search")
                    .width(210.0)
                    .show(ui, look);
                (response.changed(), response.has_focus())
            })
            .inner
        })
    };
    let ((changed, focused), texts) = render(&mut text, vec![]);
    assert!(!changed);
    assert!(!focused);
    let field_at = texts.place("checkout");
    let clear_at = texts.find(icon::CLOSE.glyph).center();
    let ((_, focused), _) = render(&mut text, click(field_at));
    assert!(!focused, "a disabled field takes no focus");
    let ((changed, _), _) = render(&mut text, text_event("x"));
    assert_eq!(text, "checkout", "a disabled field takes no typing");
    assert!(!changed);
    let ((changed, _), _) = render(&mut text, click(clear_at));
    assert_eq!(text, "checkout", "the disabled clear button does nothing");
    assert!(!changed);
}

#[test]
fn arrow_left_and_right_move_an_open_list_and_keep_its_focus() {
    let ctx = context(egui::Theme::Dark);
    let look = Look::of(ctx.theme());
    let choices = ["Alpha", "Beta", "Gamma"];
    let render = |chosen: usize, events: Vec<Event>| {
        run(&ctx, WIDE, events, |ui| {
            let result = list(ui, look, "Model", &choices, chosen, 210.0);
            let after = Button::plain("After").show(ui, look);
            (result, after.id)
        })
    };
    let (_, texts) = render(1, vec![]);
    let field_at = texts.place("Beta");
    let ((result, after_id), _) = render(1, click(field_at));
    assert_eq!(result, None);
    let (_, texts) = render(1, vec![]);
    assert!(texts.shows("Gamma"));
    let focus = ctx
        .memory(|memory| memory.focused())
        .expect("opening takes the keyboard");
    assert_ne!(focus, after_id);
    let ((result, _), _) = render(1, key(Key::ArrowLeft));
    assert_eq!(result, None);
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(focus));
    let ((result, _), _) = render(1, key(Key::Enter));
    assert_eq!(result, Some(0), "left moves back one choice");
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(focus));

    let (_, texts) = render(0, vec![]);
    assert!(!texts.shows("Gamma"), "the list closes after choosing");
    let field_at = texts.place("Alpha");
    let ((result, _), _) = render(0, click(field_at));
    assert_eq!(result, None);
    let (_, texts) = render(0, vec![]);
    assert!(texts.shows("Gamma"), "the list opens again");
    let ((result, _), _) = render(0, key(Key::ArrowRight));
    assert_eq!(result, None);
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(focus));
    let ((result, _), _) = render(0, key(Key::Enter));
    assert_eq!(result, Some(1), "right moves on one choice");
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(focus));
}
