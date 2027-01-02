//! How the window draws `Ui`: the Needs you decisions on the left; on the right the chosen decision, its asking
//! Run's status and open Questions (when it has one), the recommended answer first.

use rune::tok::{radius, space, type_, Theme};
use rune::{col, el, row, text, text_input, Color, Cx, El, ScrollSpec, Tx};

use crate::api::QuestionSplit;
use crate::brand;
use crate::ui::{run_state_label, Detail, QuestionForm, Row, RunPane, Ui};

pub const SIZE: (f32, f32) = (880.0, 600.0);
const LIST_WIDTH: f32 = 340.0;

fn button(key: String, label: &str, t: Theme, primary: bool, enabled: bool, press: impl Fn(&mut Ui) + 'static) -> El {
    let fill = if primary { t.text } else { t.card };
    let colour = if primary { t.bg } else { t.text };
    let mut button = row()
        .key(key)
        .role("button")
        .label(label)
        .focusable(enabled)
        .disabled(!enabled)
        .h(30.0)
        .px(space::S3)
        .center()
        .radius(radius::MD)
        .fill(fill)
        .border(1.0, t.card_border)
        .opacity(if enabled { 1.0 } else { 0.5 })
        .child(text(label).font(type_::LABEL).color(colour));
    if enabled {
        button = button.hover(t.hover).on_press(press);
    }
    button
}

fn inbox_row(r: &Row, t: Theme) -> El {
    let subject = r.subject.clone();
    let heading = row()
        .gap(space::S2)
        .items_center()
        .child(text(&r.title).font(type_::TITLE).color(t.text).truncate().grow(1.0))
        .child(text(&r.age).font(type_::LABEL).color(t.text_secondary));
    let mut meta = row().gap(space::S2).items_center();
    if let Some(mission) = &r.mission {
        meta = meta.child(text(mission).font(type_::LABEL).color(t.text_secondary).truncate());
    }
    meta = meta.child(text(&r.held_label).font(type_::LABEL).color(t.text_secondary));
    col()
        .key(format!("row:{}:{}", r.subject.ref_kind, r.subject.id))
        .role("button")
        .label(&r.title)
        .focusable(true)
        .w_full()
        .px(space::S3)
        .py(space::S2)
        .gap(space::S1)
        .radius(radius::MD)
        .fill(if r.selected { t.press } else { t.bg })
        .hover(t.hover)
        .on_press(move |ui: &mut Ui| ui.select(&subject))
        .child(heading)
        .child(meta)
}

fn inbox(ui: &Ui, t: Theme) -> El {
    let rows = ui.rows();
    let title = match ui.badge() {
        0 => "0 decisions need you".to_string(),
        1 => "1 decision needs you".to_string(),
        n => format!("{n} decisions need you"),
    };
    let mut list = col().key("rows").w_full().gap(space::S1);
    for r in &rows {
        list = list.child(inbox_row(r, t));
    }
    let mut pane = col()
        .key("inbox")
        .w(LIST_WIDTH)
        .h_full()
        .min_h(0.0)
        .padding(space::S3)
        .gap(space::S2)
        .fill(t.bg)
        .child(text(title).key("inbox-title").font(type_::TITLE).color(t.text));
    if let Some(problem) = &ui.problem {
        pane = pane.child(
            text(format!("Cannot read your Inbox: {problem}"))
                .key("problem")
                .font(type_::BODY)
                .color(t.text_secondary)
                .wrap(),
        );
    }
    pane.child(
        col()
            .key("rows-scroll")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec { stick_bottom: false })
            .child(list),
    )
}

fn choice(form: &QuestionForm, index: usize, t: Theme) -> El {
    let choice = &form.choices[index];
    let chosen = form.chosen.as_deref() == Some(choice.value.as_str());
    let id = form.question.id.clone();
    let value = choice.value.clone();
    let mark = el()
        .size(14.0, 14.0)
        .radius(7.0)
        .border(1.0, t.indicator)
        .fill(if chosen { t.text } else { t.card });
    let mut line = row()
        .gap(space::S2)
        .items_center()
        .child(mark)
        .child(text(&choice.label).font(type_::BODY).color(t.text));
    if choice.recommended {
        line = line.child(
            row()
                .px(space::S2)
                .radius(radius::MD)
                .fill(brand::butter())
                .child(text("Recommended").font(type_::LABEL).color(brand::ink())),
        );
    }
    let mut words = col().w_full().gap(space::S1).child(line);
    if let Some(consequence) = &choice.consequence {
        words = words.child(text(consequence).font(type_::BODY).color(t.text_secondary).wrap());
    }
    row()
        .key(format!("choice:{}:{index}", form.question.id))
        .role("radio")
        .label(&choice.label)
        .checked(chosen)
        .focusable(!form.sending)
        .w_full()
        .px(space::S2)
        .py(space::S2)
        .radius(radius::MD)
        .fill(if chosen { t.press } else { t.card })
        .hover(t.hover)
        .on_press(move |ui: &mut Ui| ui.choose(&id, &value))
        .child(words)
}

/// One value of a split, a text per line, so its line breaks show and none of it reads as markup.
fn split_value(key: String, value: &str, t: Theme) -> El {
    let mut lines = col().key(key).pl(space::S3);
    for line in value.split("\r\n").flat_map(|line| line.split(['\r', '\n'])) {
        lines = lines.child(text(line).font(type_::BODY).color(t.text).wrap());
    }
    lines
}

fn split_label(words: String, t: Theme) -> El {
    text(words).font(type_::LABEL).color(t.text_secondary)
}

/// What answering `Split` approves, drawn from the recorded proposal outside the prompt.
fn split_proposal(id: &str, split: &QuestionSplit, t: Theme) -> El {
    let mut block = col().key(format!("split:{id}")).w_full().gap(space::S2).child(
        text("Split would move these acceptance criteria to new Tasks")
            .font(type_::LABEL)
            .color(t.text),
    );
    let count = split.entries.len();
    for (n, entry) in split.entries.iter().enumerate() {
        let mut item = col()
            .key(format!("split:{id}:{n}"))
            .w_full()
            .padding(space::S2)
            .gap(space::S1)
            .radius(radius::MD)
            .border(1.0, t.card_border)
            .child(
                text(format!("New Task {} of {count}", n + 1))
                    .font(type_::LABEL)
                    .color(t.text),
            )
            .child(split_label("Title".into(), t))
            .child(split_value(format!("split:{id}:{n}:title"), &entry.title, t))
            .child(split_label("Promise".into(), t))
            .child(split_value(format!("split:{id}:{n}:promise"), &entry.promise, t))
            .child(split_label("Criteria".into(), t));
        let criteria = entry.criteria.len();
        for (m, criterion) in entry.criteria.iter().enumerate() {
            item = item
                .child(split_label(format!("{} of {criteria}", m + 1), t))
                .child(split_value(format!("split:{id}:{n}:criterion:{m}"), criterion, t));
        }
        block = block.child(item);
    }
    block
}

fn question(form: &QuestionForm, index: usize, t: Theme, error_colour: Color) -> El {
    let id = form.question.id.clone();
    let mut card = col()
        .key(format!("question:{}", form.question.id))
        .w_full()
        .padding(space::S3)
        .gap(space::S2)
        .radius(radius::LG)
        .fill(t.card)
        .border(1.0, t.card_border)
        .child(text(&form.question.prompt).font(type_::TITLE).color(t.text).wrap());
    if let Some(split) = &form.question.split {
        card = card.child(split_proposal(&form.question.id, split, t));
    }
    if let Some((recommended, reason)) = form.recommendation() {
        let why = match reason {
            Some(reason) => format!("Recommended: {recommended}. {reason}"),
            None => format!("Recommended: {recommended}."),
        };
        card = card.child(
            text(why)
                .key(format!("why:{}", form.question.id))
                .font(type_::BODY)
                .color(t.text_secondary)
                .wrap(),
        );
    }
    for i in 0..form.choices.len() {
        card = card.child(choice(form, i, t));
    }
    if let Some(free) = &form.free {
        let placeholder = if form.choices.is_empty() {
            "Type your answer"
        } else {
            "Or type another answer"
        };
        card = card.child(
            el().w_full()
                .h(32.0)
                .px(space::S2)
                .radius(radius::MD)
                .fill(t.bg)
                .border(1.0, t.card_border)
                .center_y()
                .child(
                    text_input(free, type_::BODY)
                        .key(format!("free:{}", form.question.id))
                        .single_line()
                        .placeholder(placeholder, t.text_secondary)
                        .color(t.text)
                        .on_edit(move |ui: &mut Ui| ui.free_text_mut(index))
                        .on_submit({
                            let id = id.clone();
                            move |ui: &mut Ui, _: &mut Tx| ui.submit(&id)
                        }),
                ),
        );
    }
    if let Some(error) = &form.error {
        card = card.child(
            text(error)
                .key(format!("error:{}", form.question.id))
                .font(type_::BODY)
                .color(error_colour)
                .wrap(),
        );
    }
    let label = if form.sending { "Sending…" } else { "Answer" };
    card.child(row().child(button(
        format!("answer:{}", form.question.id),
        label,
        t,
        true,
        !form.sending,
        move |ui| ui.submit(&id),
    )))
}

fn run_pane(run: &RunPane, t: Theme, error_colour: Color) -> El {
    let note = |key: &str, words: String| text(words).key(key).font(type_::BODY).color(t.text_secondary).wrap();
    match run {
        RunPane::None => col(),
        RunPane::Loading => col().child(note("run-loading", "Loading the Run…".into())),
        RunPane::Failed(why) => col().child(note("run-failed", format!("Cannot load the Run: {why}"))),
        RunPane::Loaded {
            overview,
            forms,
            all_answered,
        } => {
            let status = row()
                .key("run-status")
                .gap(space::S2)
                .items_center()
                .child(text(&overview.header.loop_title).font(type_::TITLE).color(t.text))
                .child(
                    text(run_state_label(&overview.display.state))
                        .key("run-state")
                        .font(type_::LABEL)
                        .color(t.text_secondary),
                );
            let mut pane = col().key("run").w_full().gap(space::S3).child(status);
            if let Some(summary) = &overview.display.summary {
                pane = pane.child(note("run-summary", summary.clone()));
            }
            for (i, form) in forms.iter().enumerate() {
                pane = pane.child(question(form, i, t, error_colour));
            }
            if *all_answered {
                pane = pane.child(note(
                    "all-answered",
                    "Answered. Nothing else in this Run waits on you.".into(),
                ));
            } else if forms.is_empty() {
                pane = pane.child(note("no-questions", "No Question of this Run is open.".into()));
            }
            pane
        }
    }
}

fn detail(detail: Option<&Detail>, t: Theme, error_colour: Color) -> El {
    let pane = col()
        .key("detail")
        .grow(1.0)
        .h_full()
        .min_h(0.0)
        .fill(t.card)
        .border(1.0, t.card_border);
    let Some(detail) = detail else {
        return pane.center().child(
            text("Choose a decision to see it here.")
                .key("empty")
                .font(type_::BODY)
                .color(t.text_secondary),
        );
    };
    let mut meta = row().key("detail-meta").gap(space::S2).items_center();
    if let Some(mission) = &detail.mission {
        meta = meta.child(text(mission).font(type_::LABEL).color(t.text_secondary));
    }
    meta = meta.child(text(&detail.held_label).font(type_::LABEL).color(t.text_secondary));
    if !detail.age.is_empty() {
        meta = meta.child(text(&detail.age).font(type_::LABEL).color(t.text_secondary));
    }
    let actions = row()
        .gap(space::S2)
        .child(button("open-web".into(), "Open in browser", t, false, true, |ui| {
            ui.open_in_browser()
        }));
    let body = col()
        .key("detail-body")
        .w_full()
        .padding(space::S6)
        .gap(space::S3)
        .child(
            text(&detail.title)
                .key("detail-title")
                .font(type_::TITLE)
                .color(t.text)
                .wrap(),
        )
        .child(meta)
        .child(text(&detail.ask).font(type_::BODY).color(t.text_secondary).wrap())
        .child(run_pane(&detail.run, t, error_colour))
        .child(actions);
    pane.child(
        col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec { stick_bottom: false })
            .child(body),
    )
}

pub fn view(ui: &Ui, cx: &mut Cx<Ui>) -> El {
    let dark = cx.system_dark();
    let t = brand::theme(dark);
    row()
        .key("window")
        .w_full()
        .h_full()
        .fill(t.bg)
        .child(inbox(ui, t))
        .child(detail(ui.detail.as_ref(), t, brand::error(dark)))
}

#[cfg(test)]
mod tests {
    use rune::{Env, Key, KeyEvent, Mods, Runtime};

    use super::*;
    use crate::demo;
    use crate::ui::testing::{ui, Recorder};
    use crate::ui::Request;

    fn runtime(scene: fn(&mut Ui)) -> (Runtime<Ui>, Recorder) {
        let (mut state, recorder) = ui();
        scene(&mut state);
        recorder.take();
        let mut rt = Runtime::new(
            state,
            view,
            SIZE,
            Env {
                system_dark: true,
                scale: 2.0,
            },
        );
        settle(&mut rt);
        (rt, recorder)
    }

    fn settle(rt: &mut Runtime<Ui>) {
        for _ in 0..30 {
            rt.frame(1.0 / 60.0);
        }
    }

    fn tap(rt: &mut Runtime<Ui>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} is on screen"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    fn press(rt: &mut Runtime<Ui>, key: Key) {
        rt.key(KeyEvent {
            key,
            mods: Mods::default(),
        });
        settle(rt);
    }

    /// Every text drawn inside the element keyed `key`, in tree order.
    fn texts(rt: &Runtime<Ui>, key: &str) -> Vec<String> {
        let elements = rt.elements();
        let Some(root) = elements.iter().find(|e| e.key.as_deref() == Some(key)) else {
            return Vec::new();
        };
        elements
            .iter()
            .filter(|e| e.path.starts_with(&root.path))
            .filter_map(|e| e.text.clone())
            .collect()
    }

    #[test]
    fn the_window_lists_decisions_with_mission_held_tasks_and_age() {
        let (rt, _) = runtime(demo::inbox);
        assert_eq!(texts(&rt, "inbox-title"), ["3 decisions need you"]);
        assert_eq!(
            texts(&rt, "row:question:q_provider"),
            [
                "Which identity provider should sign-in use?",
                "2h",
                "People decide",
                "3 Tasks held"
            ]
        );
        assert_eq!(
            texts(&rt, "row:proposal:p_docs"),
            ["Approve the documentation Mission draft", "15m", "No Tasks held"]
        );
        assert_eq!(texts(&rt, "empty"), ["Choose a decision to see it here."]);
    }

    #[test]
    fn choosing_a_question_shows_its_run_and_opens_in_browser_at_inbox_decision() {
        let (mut rt, recorder) = runtime(demo::inbox);
        tap(&mut rt, "row:question:q_provider");
        assert_eq!(
            texts(&rt, "detail-title"),
            ["Which identity provider should sign-in use?"]
        );
        assert_eq!(texts(&rt, "detail-meta"), ["People decide", "3 Tasks held", "2h"]);
        assert_eq!(texts(&rt, "run-loading"), ["Loading the Run…"]);
        assert_eq!(
            recorder.requests(),
            vec![Request::LoadRun {
                run_id: "run_sso".into()
            }]
        );

        tap(&mut rt, "open-web");
        assert_eq!(
            recorder.requests(),
            vec![Request::OpenUrl("https://kitman.test/inbox/q_provider".into())]
        );

        rt.update(|ui, _| ui.run_loaded("run_sso", Ok((demo::sso_overview(), vec![demo::sso_question()]))));
        settle(&mut rt);
        assert_eq!(texts(&rt, "run-status"), ["Build", "Needs you"]);
        assert!(rt.find("question:q_provider").is_some());
    }

    #[test]
    fn choosing_a_proposal_opens_it_in_browser_without_loading_a_run() {
        let (mut rt, recorder) = runtime(demo::inbox);
        tap(&mut rt, "row:proposal:p_docs");
        assert_eq!(texts(&rt, "detail-title"), ["Approve the documentation Mission draft"]);
        assert!(rt.find("run-loading").is_none());
        assert!(recorder.requests().is_empty());

        tap(&mut rt, "open-web");
        assert_eq!(
            recorder.requests(),
            vec![Request::OpenUrl("https://kitman.test/inbox/p_docs".into())]
        );
    }

    #[test]
    fn the_recommended_answer_is_first_picked_and_explained() {
        let (rt, _) = runtime(demo::question);
        assert_eq!(texts(&rt, "choice:q_provider:0"), ["Okta", "Recommended"]);
        assert_eq!(texts(&rt, "choice:q_provider:1"), ["Entra ID"]);
        assert_eq!(
            texts(&rt, "why:q_provider"),
            ["Recommended: Okta. The Team already signs in to GitLab with it."]
        );
        assert_eq!(rt.state.forms()[0].chosen.as_deref(), Some("Okta"));
    }

    #[test]
    fn a_decision_shows_each_consequence_and_sends_the_id_of_the_picked_option() {
        let (mut rt, recorder) = runtime(demo::decision);
        assert_eq!(
            texts(&rt, "choice:q_layout:0"),
            ["New layout", "Recommended", "Every page changes."]
        );
        assert_eq!(texts(&rt, "choice:q_layout:1"), ["Old layout", "Nothing changes."]);
        assert_eq!(
            texts(&rt, "why:q_layout"),
            ["Recommended: New layout. It fits a phone."]
        );
        tap(&mut rt, "choice:q_layout:1");
        tap(&mut rt, "answer:q_layout");
        assert_eq!(recorder.answer().0, "old");
    }

    #[test]
    fn a_split_question_shows_the_recorded_proposal_under_labels_before_its_choices() {
        let (rt, _) = runtime(demo::split);
        assert_eq!(
            texts(&rt, "split:q_split"),
            [
                "Split would move these acceptance criteria to new Tasks",
                "New Task 1 of 1",
                "Title",
                "# Record sign-ins",
                "Promise",
                "- The audit log *records* each sign-in.",
                "Criteria",
                "1 of 2",
                "A sign-in is logged.",
                "Its time is kept.",
                "2 of 2",
                "[Export](https://example.com) it.",
            ]
        );
        assert_eq!(
            texts(&rt, "split:q_split:0:criterion:0"),
            ["A sign-in is logged.", "Its time is kept."]
        );
        assert!(rt.find("choice:q_split:0").is_some());
    }

    #[test]
    fn answering_with_the_recommendation_takes_one_press() {
        let (mut rt, recorder) = runtime(demo::question);
        tap(&mut rt, "answer:q_provider");
        let (value, _) = recorder.answer();
        assert_eq!(value, "Okta");
        assert_eq!(texts(&rt, "answer:q_provider"), ["Sending…"]);
    }

    #[test]
    fn another_option_can_be_picked_and_sent() {
        let (mut rt, recorder) = runtime(demo::question);
        tap(&mut rt, "choice:q_provider:2");
        tap(&mut rt, "answer:q_provider");
        let (value, _) = recorder.answer();
        assert_eq!(value, "Google Workspace");
    }

    #[test]
    fn a_typed_answer_is_sent_with_enter() {
        let (mut rt, recorder) = runtime(demo::free_text);
        assert_eq!(texts(&rt, "free:q_provider"), ["staging"]);
        tap(&mut rt, "free:q_provider");
        press(&mut rt, Key::Command('a'));
        press(&mut rt, Key::Text("production".into()));
        press(&mut rt, Key::Enter);
        let (value, _) = recorder.answer();
        assert_eq!(value, "production");
    }

    #[test]
    fn answering_the_decision_updates_the_count_and_list() {
        let (mut rt, _) = runtime(demo::question);
        let question = demo::sso_question();
        let answered = crate::app::Answered {
            question: question.clone(),
            open: vec![],
        };
        rt.update(move |ui, _| ui.answered(&question, Ok(answered)));
        settle(&mut rt);
        assert_eq!(texts(&rt, "inbox-title"), ["2 decisions need you"]);
        assert_eq!(
            texts(&rt, "all-answered"),
            ["Answered. Nothing else in this Run waits on you."]
        );
        assert!(rt.find("row:question:q_provider").is_none());
    }
}
