//! The window's state and what each action does to it, apart from how it is drawn (`view.rs`). Anything that
//! blocks, such as an API call, goes to the `Shell` as a `Request`, and its answer comes back through a method
//! here, on the UI thread.

use rune::TextEdit;

use crate::api::{AnswerAttempt, ApiError, DecisionInboxRow, Question, RunOverview, Subject};
use crate::app::{Answered, InboxModel};
use crate::inbox::{decision_url, format_age, held_label, now_unix_secs, Alert};
use crate::tray::{Health, Status};

/// Work the window hands off, because it blocks or leaves the window.
#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    LoadRun {
        run_id: String,
    },
    Answer {
        question: Box<Question>,
        value: String,
        attempt: AnswerAttempt,
    },
    OpenUrl(String),
}

/// What the window asks of the rest of the app: the network, the tray and OS notifications.
pub trait Shell {
    fn request(&self, request: Request);
    fn status(&self, status: &Status);
    fn alert(&self, alert: &Alert);
    /// The Decision Inbox stopped being readable; said once until a poll works again.
    fn problem(&self, problem: &str);
}

/// A shell that does nothing, for a window with no Kitman behind it, such as a headless render.
pub struct NoShell;

impl Shell for NoShell {
    fn request(&self, _: Request) {}
    fn status(&self, _: &Status) {}
    fn alert(&self, _: &Alert) {}
    fn problem(&self, _: &str) {}
}

/// One line of the Needs you list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub subject: Subject,
    pub title: String,
    pub ask: String,
    pub mission: Option<String>,
    pub held_count: u32,
    pub held_label: String,
    pub age: String,
    pub selected: bool,
}

/// A Run's display state (ADR-0072) in words.
pub fn run_state_label(state: &str) -> &'static str {
    match state {
        "queued" => "Queued",
        "running" => "Running",
        "needs_you" => "Needs you",
        "blocked" => "Blocked",
        "failed" => "Failed",
        "stopped" => "Stopped",
        "succeeded" => "Succeeded",
        "partial" => "Partial",
        _ => "Unknown",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    /// What picking it sends.
    pub value: String,
    pub label: String,
    /// What choosing it does.
    pub consequence: Option<String>,
    pub recommended: bool,
}

/// What a Question offers, in either shape it was asked in.
struct Offered {
    choices: Vec<Choice>,
    takes_text: bool,
    recommended: Option<String>,
}

fn offered(question: &Question) -> Offered {
    if let Some(decision) = &question.decision {
        let recommendation = &decision.recommendation;
        let choices = decision.options.iter().map(|option| Choice {
            value: option.id.clone(),
            label: option.label.clone(),
            consequence: Some(option.consequence.clone()),
            recommended: recommendation.option.as_ref() == Some(&option.id),
        });
        return Offered {
            choices: choices.collect(),
            takes_text: question.answer_schema.is_some(),
            recommended: recommendation
                .option
                .clone()
                .or_else(|| recommendation.value.as_ref().map(|value| value.to_string())),
        };
    }
    let options = question.options.clone().unwrap_or_default();
    Offered {
        takes_text: options.is_empty() || question.free_text == Some(true),
        choices: options
            .into_iter()
            .map(|option| Choice {
                recommended: question.recommended.as_ref() == Some(&option),
                label: option.clone(),
                value: option,
                consequence: None,
            })
            .collect(),
        recommended: question.recommended.clone(),
    }
}

/// An open Question and the answer being given to it.
pub struct QuestionForm {
    pub question: Question,
    /// The recommended answer: an option's value, or one typed for the person.
    recommended: Option<String>,
    /// The options, the recommended one first.
    pub choices: Vec<Choice>,
    pub chosen: Option<String>,
    /// The typed answer, when the Question takes free text.
    pub free: Option<TextEdit>,
    pub sending: bool,
    pub error: Option<String>,
    /// The value last sent and its attempt, so sending the same answer again after a failure is a retry.
    attempt: Option<(String, AnswerAttempt)>,
}

impl QuestionForm {
    pub fn new(question: Question) -> Self {
        let Offered {
            mut choices,
            takes_text,
            recommended,
        } = offered(&question);
        choices.sort_by_key(|choice| !choice.recommended);
        let chosen = choices
            .iter()
            .find(|choice| choice.recommended)
            .map(|choice| choice.value.clone());
        let free = takes_text.then(|| {
            let suggested = match &chosen {
                Some(_) => String::new(),
                None => recommended.clone().unwrap_or_default(),
            };
            TextEdit::new(suggested)
        });
        QuestionForm {
            chosen,
            recommended,
            question,
            choices,
            free,
            sending: false,
            error: None,
            attempt: None,
        }
    }

    /// The answer to send: typed text wins over a picked option.
    pub fn value(&self) -> Option<String> {
        let typed = self.free.as_ref().map(|free| free.text.trim().to_string());
        typed.filter(|text| !text.is_empty()).or_else(|| self.chosen.clone())
    }

    /// Why the recommendation is what it is, when the Question recommends one.
    pub fn recommendation(&self) -> Option<(&str, Option<&str>)> {
        let recommended = self.recommended.as_deref()?;
        let label = self
            .choices
            .iter()
            .find(|choice| choice.value == recommended)
            .map_or(recommended, |choice| choice.label.as_str());
        let reason = match &self.question.decision {
            Some(decision) => Some(decision.recommendation.why.as_str()),
            None => self.question.recommendation_reason.as_deref(),
        };
        Some((label, reason))
    }
}

pub enum RunPane {
    /// The decision has no asking Run to load (for example, a Proposal).
    None,
    Loading,
    Failed(String),
    Loaded {
        overview: RunOverview,
        forms: Vec<QuestionForm>,
        /// The last open Question was answered here, leaving nothing else waiting in this Run.
        all_answered: bool,
    },
}

pub struct Detail {
    pub subject: Subject,
    pub title: String,
    pub ask: String,
    pub mission: Option<String>,
    pub held_label: String,
    pub age: String,
    /// Where "Open in browser" goes: `<web_url>/inbox/<decision>`.
    pub url: String,
    pub run_id: Option<String>,
    pub run: RunPane,
    /// The decision's `asked_at` when it was loaded, for computing its age.
    asked_at: String,
}

pub struct Ui {
    model: InboxModel,
    web_url: String,
    health: Health,
    now_override: Option<i64>,
    pub problem: Option<String>,
    pub detail: Option<Detail>,
    shell: Box<dyn Shell>,
    /// What a text field edits once its Question has gone, as a field always edits some `TextEdit`.
    spare: TextEdit,
}

impl Ui {
    pub fn new(web_url: impl Into<String>, shell: Box<dyn Shell>) -> Self {
        Ui {
            model: InboxModel::default(),
            web_url: web_url.into(),
            health: Health::default(),
            now_override: None,
            problem: None,
            detail: None,
            shell,
            spare: TextEdit::new(""),
        }
    }

    /// Pins the clock used to compute relative ages (for demo scenes and tests).
    pub fn set_now(&mut self, unix_secs: i64) {
        self.now_override = Some(unix_secs);
    }

    fn now(&self) -> i64 {
        self.now_override.unwrap_or_else(now_unix_secs)
    }

    pub fn badge(&self) -> usize {
        self.model.badge()
    }

    pub fn rows(&self) -> Vec<Row> {
        let now = self.now();
        let selected = self.detail.as_ref().map(|detail| &detail.subject);
        self.model
            .needs_you()
            .iter()
            .map(|item| {
                let subject = item.subject();
                Row {
                    selected: selected == Some(&subject),
                    subject,
                    title: item.title.clone(),
                    ask: item.ask.clone(),
                    mission: item.mission_name().map(str::to_string),
                    held_count: item.held_count,
                    held_label: held_label(item.held_count),
                    age: format_age(&item.asked_at, now),
                }
            })
            .collect()
    }

    fn show_count(&self) {
        if !self.health.failing() {
            self.shell.status(&Status::Count(self.badge()));
        }
    }

    pub fn polled(&mut self, polled: Result<(Vec<DecisionInboxRow>, u32), ApiError>) {
        match polled {
            Ok((items, count)) => {
                self.health.polled(None);
                self.problem = None;
                let refreshed = self.model.replace(items, count as usize);
                self.shell.status(&Status::Count(refreshed.badge));
                for alert in &refreshed.alerts {
                    self.shell.alert(alert);
                }
                self.refresh_detail_age();
            }
            Err(error) => {
                let problem = error.to_string();
                if let Some(problem) = self.health.polled(Some(&problem)) {
                    self.shell.problem(&problem);
                }
                self.shell.status(&Status::Problem(problem.clone()));
                self.problem = Some(problem);
            }
        }
    }

    fn refresh_detail_age(&mut self) {
        let now = self.now();
        if let Some(detail) = self.detail.as_mut() {
            detail.age = format_age(&detail.asked_at, now);
        }
    }

    /// Shows the decision. One that has left Needs you, such as from an old notification, opens in the browser.
    pub fn select(&mut self, subject: &Subject) {
        let Some(item) = self.model.item(subject).cloned() else {
            let url = decision_url(subject, &self.web_url);
            self.shell.request(Request::OpenUrl(url));
            return;
        };
        if self.detail.as_ref().is_some_and(|detail| &detail.subject == subject) {
            // Already shown: refreshed in place, so an answer being typed or sent is kept.
            self.reload_run();
            return;
        }
        let run_id = subject
            .is_question()
            .then(|| item.run_id().map(str::to_string))
            .flatten();
        let run = match &run_id {
            Some(run_id) => {
                self.shell.request(Request::LoadRun { run_id: run_id.clone() });
                RunPane::Loading
            }
            None => RunPane::None,
        };
        let age = format_age(&item.asked_at, self.now());
        self.detail = Some(Detail {
            subject: subject.clone(),
            title: item.title.clone(),
            ask: item.ask.clone(),
            mission: item.mission_name().map(str::to_string),
            held_label: held_label(item.held_count),
            age,
            url: decision_url(subject, &self.web_url),
            run_id,
            run,
            asked_at: item.asked_at,
        });
    }

    /// Asks again for the shown Run's status and Questions.
    fn reload_run(&self) {
        if let Some(run_id) = self.detail.as_ref().and_then(|detail| detail.run_id.as_deref()) {
            self.shell.request(Request::LoadRun {
                run_id: run_id.to_string(),
            });
        }
    }

    fn detail_of_run(&mut self, run_id: &str) -> Option<&mut Detail> {
        self.detail
            .as_mut()
            .filter(|detail| detail.run_id.as_deref() == Some(run_id))
    }

    pub fn run_loaded(&mut self, run_id: &str, loaded: Result<(RunOverview, Vec<Question>), ApiError>) {
        let Some(detail) = self.detail_of_run(run_id) else {
            return;
        };
        let (mut kept, was_all_answered) = match std::mem::replace(&mut detail.run, RunPane::Loading) {
            RunPane::Loaded {
                forms, all_answered, ..
            } => (forms, all_answered),
            _ => (Vec::new(), false),
        };
        detail.run = match loaded {
            Ok((overview, questions)) => RunPane::Loaded {
                overview,
                all_answered: was_all_answered && questions.is_empty(),
                forms: questions
                    .into_iter()
                    .map(
                        |question| match kept.iter().position(|form| form.question.id == question.id) {
                            Some(at) => kept.swap_remove(at),
                            None => QuestionForm::new(question),
                        },
                    )
                    .collect(),
            },
            Err(error) => RunPane::Failed(error.to_string()),
        };
    }

    fn forms_mut(&mut self) -> Option<&mut Vec<QuestionForm>> {
        match &mut self.detail.as_mut()?.run {
            RunPane::Loaded { forms, .. } => Some(forms),
            _ => None,
        }
    }

    fn form_mut(&mut self, question_id: &str) -> Option<&mut QuestionForm> {
        self.forms_mut()?
            .iter_mut()
            .find(|form| form.question.id == question_id)
    }

    pub fn forms(&self) -> &[QuestionForm] {
        match self.detail.as_ref().map(|detail| &detail.run) {
            Some(RunPane::Loaded { forms, .. }) => forms,
            _ => &[],
        }
    }

    pub fn choose(&mut self, question_id: &str, value: &str) {
        if let Some(form) = self.form_mut(question_id) {
            form.chosen = Some(value.to_string());
            form.error = None;
        }
    }

    /// The text field of the Question at `index`, for the view to bind.
    pub fn free_text_mut(&mut self, index: usize) -> &mut TextEdit {
        let free = match &mut self.detail {
            Some(Detail {
                run: RunPane::Loaded { forms, .. },
                ..
            }) => forms.get_mut(index).and_then(|form| form.free.as_mut()),
            _ => None,
        };
        match free {
            Some(free) => free,
            None => &mut self.spare,
        }
    }

    pub fn submit(&mut self, question_id: &str) {
        let Some(form) = self.form_mut(question_id) else {
            return;
        };
        if form.sending {
            return;
        }
        let Some(value) = form.value() else {
            form.error = Some("Pick or type an answer first.".into());
            return;
        };
        let attempt = match &form.attempt {
            Some((sent, attempt)) if *sent == value => attempt.clone(),
            _ => AnswerAttempt::new(),
        };
        form.attempt = Some((value.clone(), attempt.clone()));
        form.sending = true;
        form.error = None;
        let question = form.question.clone();
        self.shell.request(Request::Answer {
            question: Box::new(question),
            value,
            attempt,
        });
    }

    pub fn answered(&mut self, question: &Question, answered: Result<Answered, ApiError>) {
        let answered = match answered {
            Ok(answered) => answered,
            Err(error) => {
                if let Some(form) = self.form_mut(&question.id) {
                    form.sending = false;
                    form.error = Some(error.to_string());
                }
                return;
            }
        };
        if answered.settled_question() {
            self.model.finished(&Subject::question(&question.id));
            self.show_count();
        }
        let Some(detail) = self.detail_of_run(&question.run_id) else {
            return;
        };
        if let RunPane::Loaded {
            forms, all_answered, ..
        } = &mut detail.run
        {
            let mut kept: Vec<QuestionForm> = std::mem::take(forms)
                .into_iter()
                .filter(|form| answered.open.iter().any(|open| open.id == form.question.id))
                .collect();
            for open in &answered.open {
                if !kept.iter().any(|form| form.question.id == open.id) {
                    kept.push(QuestionForm::new(open.clone()));
                }
            }
            *forms = kept;
            *all_answered = answered.finished_run();
        }
        self.reload_run();
    }

    pub fn open_in_browser(&mut self) {
        if let Some(detail) = &self.detail {
            self.shell.request(Request::OpenUrl(detail.url.clone()));
        }
    }
}

#[cfg(test)]
pub(crate) mod testing {
    use std::cell::RefCell;
    use std::rc::Rc;

    use super::*;

    #[derive(Debug, Clone, PartialEq)]
    pub enum Effect {
        Request(Request),
        Status(Status),
        Alert(Subject),
        Problem(String),
    }

    /// Records what the window asked of the shell.
    #[derive(Clone, Default)]
    pub struct Recorder(pub Rc<RefCell<Vec<Effect>>>);

    impl Recorder {
        pub fn take(&self) -> Vec<Effect> {
            std::mem::take(&mut self.0.borrow_mut())
        }

        /// The one answer sent since the last look, with its attempt.
        pub fn answer(&self) -> (String, AnswerAttempt) {
            match self.requests().as_slice() {
                [Request::Answer { value, attempt, .. }] => (value.clone(), attempt.clone()),
                requests => panic!("one answer is sent, not {requests:?}"),
            }
        }

        pub fn requests(&self) -> Vec<Request> {
            self.take()
                .into_iter()
                .filter_map(|effect| match effect {
                    Effect::Request(request) => Some(request),
                    _ => None,
                })
                .collect()
        }
    }

    impl Shell for Recorder {
        fn request(&self, request: Request) {
            self.0.borrow_mut().push(Effect::Request(request));
        }
        fn status(&self, status: &Status) {
            self.0.borrow_mut().push(Effect::Status(status.clone()));
        }
        fn alert(&self, alert: &Alert) {
            self.0.borrow_mut().push(Effect::Alert(alert.subject.clone()));
        }
        fn problem(&self, problem: &str) {
            self.0.borrow_mut().push(Effect::Problem(problem.into()));
        }
    }

    pub fn ui() -> (Ui, Recorder) {
        let recorder = Recorder::default();
        let mut ui = Ui::new("https://kitman.test", Box::new(recorder.clone()));
        ui.set_now(crate::inbox::fixtures::now_secs());
        (ui, recorder)
    }

    pub fn overview() -> RunOverview {
        RunOverview {
            header: crate::api::RunHeader {
                loop_title: "Build".into(),
            },
            display: crate::api::RunDisplay {
                state: "needs_you".into(),
                summary: Some("Which provider?".into()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;
    use crate::app::fake::question;
    use crate::inbox::fixtures::*;

    fn old_choice(option: &str, recommended: bool) -> Choice {
        Choice {
            value: option.into(),
            label: option.into(),
            consequence: None,
            recommended,
        }
    }

    fn showing(questions: Vec<Question>) -> (Ui, Recorder) {
        let (mut ui, recorder) = ui();
        let rows = vec![question_row("q1", "run_1", 2)];
        ui.polled(Ok((rows, 1)));
        ui.select(&Subject::question("q1"));
        ui.run_loaded("run_1", Ok((overview(), questions)));
        recorder.take();
        (ui, recorder)
    }

    #[test]
    fn the_list_shows_needs_you_rows_with_mission_held_tasks_and_age() {
        let (mut ui, recorder) = ui();
        ui.polled(Ok((vec![question_row("q_1", "run_1", 3), proposal_row("p_1")], 2)));

        let rows = ui.rows();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].subject, Subject::question("q_1"));
        assert_eq!(rows[0].mission.as_deref(), Some("Single sign-on"));
        assert_eq!(rows[0].held_count, 3);
        assert_eq!(rows[0].held_label, "3 Tasks held");
        assert_eq!(rows[0].age, "2h");
        assert!(!rows[0].selected);

        assert_eq!(rows[1].subject, Subject::proposal("p_1"));
        assert_eq!(rows[1].mission, None);
        assert_eq!(rows[1].held_count, 0);
        assert_eq!(rows[1].held_label, "No Tasks held");
        assert_eq!(rows[1].age, "15m");

        assert_eq!(recorder.take(), vec![Effect::Status(Status::Count(2))]);
    }

    #[test]
    fn a_new_decision_alerts_once() {
        let (mut ui, recorder) = ui();
        ui.polled(Ok((vec![], 0)));
        ui.polled(Ok((vec![question_row("q_1", "run_1", 2)], 1)));
        assert_eq!(
            recorder.take(),
            vec![
                Effect::Status(Status::Count(0)),
                Effect::Status(Status::Count(1)),
                Effect::Alert(Subject::question("q_1"))
            ]
        );
    }

    #[test]
    fn selecting_a_question_loads_its_run_and_opens_at_inbox_decision() {
        let (mut ui, recorder) = ui();
        ui.polled(Ok((vec![question_row("q_1", "run_1", 2)], 1)));
        recorder.take();

        ui.select(&Subject::question("q_1"));
        assert_eq!(
            recorder.take(),
            vec![Effect::Request(Request::LoadRun { run_id: "run_1".into() })]
        );
        assert!(ui.rows()[0].selected);
        let detail = ui.detail.as_ref().unwrap();
        assert!(matches!(detail.run, RunPane::Loading));
        assert_eq!(detail.url, "https://kitman.test/inbox/q_1");

        ui.run_loaded("run_1", Ok((overview(), vec![question("q_1", "run_1")])));
        let RunPane::Loaded { overview, forms, .. } = &ui.detail.as_ref().unwrap().run else {
            panic!("the Run loaded");
        };
        assert_eq!(run_state_label(&overview.display.state), "Needs you");
        assert_eq!(forms.len(), 1);
    }

    #[test]
    fn a_proposal_has_no_run_and_opens_at_inbox_decision() {
        let (mut ui, recorder) = ui();
        ui.polled(Ok((vec![proposal_row("p_1")], 1)));
        recorder.take();

        ui.select(&Subject::proposal("p_1"));
        assert!(recorder.requests().is_empty());
        let detail = ui.detail.as_ref().unwrap();
        assert!(matches!(detail.run, RunPane::None));
        assert_eq!(detail.url, "https://kitman.test/inbox/p_1");

        ui.open_in_browser();
        assert_eq!(
            recorder.requests(),
            vec![Request::OpenUrl("https://kitman.test/inbox/p_1".into())]
        );
    }

    #[test]
    fn a_run_that_loads_after_another_was_selected_is_dropped() {
        let (mut ui, _) = ui();
        let items = vec![question_row("q_1", "run_1", 2), question_row("q_2", "run_2", 1)];
        ui.polled(Ok((items, 2)));
        ui.select(&Subject::question("q_1"));
        ui.select(&Subject::question("q_2"));

        ui.run_loaded("run_1", Ok((overview(), vec![question("q_1", "run_1")])));
        assert!(matches!(ui.detail.as_ref().unwrap().run, RunPane::Loading));
    }

    #[test]
    fn a_run_that_cannot_load_says_why() {
        let (mut ui, _) = ui();
        ui.polled(Ok((vec![question_row("q_1", "run_1", 2)], 1)));
        ui.select(&Subject::question("q_1"));
        ui.run_loaded("run_1", Err(ApiError("Kitman is unreachable".into())));
        assert!(matches!(&ui.detail.as_ref().unwrap().run, RunPane::Failed(why) if why == "Kitman is unreachable"));
    }

    #[test]
    fn the_recommended_answer_comes_first_and_is_picked() {
        let mut q = question("q1", "run_1");
        q.options = Some(vec!["Entra ID".into(), "Okta".into(), "Google".into()]);
        let form = QuestionForm::new(q);
        assert_eq!(
            form.choices,
            vec![
                old_choice("Okta", true),
                old_choice("Entra ID", false),
                old_choice("Google", false),
            ]
        );
        assert_eq!(form.chosen.as_deref(), Some("Okta"));
        assert_eq!(form.value().as_deref(), Some("Okta"));
        assert_eq!(form.recommendation(), Some(("Okta", Some("It is already used."))));
        assert!(form.free.is_none());
    }

    #[test]
    fn a_decision_offers_labels_with_consequences_and_sends_the_option_id() {
        let mut form = QuestionForm::new(crate::demo::layout_question());
        let offered: Vec<_> = form
            .choices
            .iter()
            .map(|choice| {
                (
                    choice.value.as_str(),
                    choice.label.as_str(),
                    choice.consequence.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            offered,
            [
                ("new", "New layout", Some("Every page changes.")),
                ("old", "Old layout", Some("Nothing changes.")),
            ]
        );
        assert_eq!(form.recommendation(), Some(("New layout", Some("It fits a phone."))));
        assert_eq!(form.value().as_deref(), Some("new"));
        assert!(form.free.is_none());
        form.chosen = Some("old".into());
        assert_eq!(form.value().as_deref(), Some("old"));
    }

    #[test]
    fn a_decision_with_an_answer_schema_starts_with_its_recommended_json_typed() {
        let q: Question = serde_json::from_str(
            r#"{"id":"q1","runId":"run_1","prompt":"Which Secret?","status":"open","answerSchema":{"type":"string"},
                "decision":{"recommendation":{"value":"staging","why":"It has a backup."}}}"#,
        )
        .unwrap();
        let form = QuestionForm::new(q);
        assert!(form.choices.is_empty());
        assert_eq!(form.value().as_deref(), Some("\"staging\""));
        assert_eq!(form.recommendation(), Some(("\"staging\"", Some("It has a backup."))));
    }

    #[test]
    fn a_free_text_question_starts_with_its_recommendation_typed() {
        let mut q = question("q1", "run_1");
        q.options = None;
        q.recommended = Some("Use the staging database".into());
        let form = QuestionForm::new(q);
        assert!(form.choices.is_empty());
        assert_eq!(form.free.as_ref().unwrap().text, "Use the staging database");
        assert_eq!(form.value().as_deref(), Some("Use the staging database"));
    }

    #[test]
    fn without_a_recommendation_nothing_is_picked() {
        let mut q = question("q1", "run_1");
        q.recommended = None;
        q.recommendation_reason = None;
        let form = QuestionForm::new(q);
        assert_eq!(form.choices[0].value, "Okta");
        assert!(!form.choices[0].recommended);
        assert_eq!(form.value(), None);
        assert_eq!(form.recommendation(), None);
    }

    #[test]
    fn typed_text_wins_over_a_picked_option() {
        let mut q = question("q1", "run_1");
        q.free_text = Some(true);
        let mut form = QuestionForm::new(q);
        assert_eq!(
            form.free.as_ref().unwrap().text,
            "",
            "the recommendation is an option, so it is picked"
        );
        assert_eq!(form.value().as_deref(), Some("Okta"));
        form.free.as_mut().unwrap().replace_text("  Keycloak ");
        assert_eq!(form.value().as_deref(), Some("Keycloak"));
    }

    #[test]
    fn answering_sends_the_pick_and_retries_with_the_same_attempt() {
        let (mut ui, recorder) = showing(vec![question("q1", "run_1")]);
        ui.choose("q1", "Entra ID");
        ui.submit("q1");
        let (value, attempt) = recorder.answer();
        assert_eq!(value, "Entra ID");
        assert!(ui.forms()[0].sending);

        ui.submit("q1");
        assert!(
            recorder.requests().is_empty(),
            "a second press while sending sends nothing"
        );

        let q1 = ui.forms()[0].question.clone();
        ui.answered(&q1, Err(ApiError("timed out".into())));
        assert_eq!(ui.forms()[0].error.as_deref(), Some("timed out"));
        assert!(!ui.forms()[0].sending);

        ui.submit("q1");
        let (_, retry) = recorder.answer();
        assert_eq!(retry, attempt, "the same answer again is a retry of one submit");

        ui.answered(&q1, Err(ApiError("timed out".into())));
        ui.choose("q1", "Okta");
        ui.submit("q1");
        let (_, other) = recorder.answer();
        assert_ne!(other, attempt, "another answer is another submit");
    }

    #[test]
    fn an_answer_is_needed_before_sending() {
        let mut q = question("q1", "run_1");
        q.recommended = None;
        let (mut ui, recorder) = showing(vec![q]);
        ui.submit("q1");
        assert!(recorder.requests().is_empty());
        assert_eq!(ui.forms()[0].error.as_deref(), Some("Pick or type an answer first."));
    }

    #[test]
    fn answering_the_decision_removes_it_and_survives_a_stale_poll() {
        let (mut ui, recorder) = showing(vec![question("q1", "run_1")]);
        let q1 = ui.forms()[0].question.clone();

        ui.answered(
            &q1,
            Ok(Answered {
                question: q1.clone(),
                open: vec![],
            }),
        );
        assert!(ui.rows().is_empty());
        assert_eq!(ui.badge(), 0);
        assert!(matches!(
            ui.detail.as_ref().unwrap().run,
            RunPane::Loaded { all_answered: true, .. }
        ));
        assert_eq!(
            recorder.take(),
            vec![
                Effect::Status(Status::Count(0)),
                Effect::Request(Request::LoadRun { run_id: "run_1".into() }),
            ]
        );

        ui.polled(Ok((vec![question_row("q1", "run_1", 2)], 1)));
        assert!(
            ui.rows().is_empty(),
            "a poll that started before the answer does not bring it back"
        );
        assert_eq!(ui.badge(), 0);
    }

    #[test]
    fn a_question_asked_meanwhile_joins_the_form() {
        let (mut ui, _) = showing(vec![question("q1", "run_1")]);
        let q1 = ui.forms()[0].question.clone();
        ui.answered(
            &q1,
            Ok(Answered {
                question: q1.clone(),
                open: vec![question("q3", "run_1")],
            }),
        );
        assert_eq!(ui.forms().len(), 1);
        assert_eq!(ui.forms()[0].question.id, "q3");
    }

    #[test]
    fn choosing_the_shown_decision_again_keeps_an_answer_being_sent() {
        let (mut ui, recorder) = showing(vec![question("q1", "run_1"), question("q2", "run_1")]);
        ui.choose("q1", "Entra ID");
        ui.submit("q1");
        let (_, attempt) = recorder.answer();

        ui.select(&Subject::question("q1"));
        assert_eq!(recorder.requests(), vec![Request::LoadRun { run_id: "run_1".into() }]);
        assert!(matches!(ui.detail.as_ref().unwrap().run, RunPane::Loaded { .. }));

        ui.run_loaded(
            "run_1",
            Ok((overview(), vec![question("q1", "run_1"), question("q2", "run_1")])),
        );
        assert!(ui.forms()[0].sending, "still sending");
        ui.submit("q1");
        assert!(recorder.requests().is_empty(), "no second answer while sending");

        let q1 = ui.forms()[0].question.clone();
        ui.answered(&q1, Err(ApiError("timed out".into())));
        ui.submit("q1");
        assert_eq!(
            recorder.answer(),
            ("Entra ID".into(), attempt),
            "a retry of the same submit"
        );
    }

    #[test]
    fn a_decision_gone_from_needs_you_opens_in_the_browser() {
        let (mut ui, recorder) = ui();
        ui.select(&Subject::question("q_9"));
        assert_eq!(
            recorder.requests(),
            vec![Request::OpenUrl("https://kitman.test/inbox/q_9".into())]
        );
        assert!(ui.detail.is_none());
    }

    #[test]
    fn a_failed_poll_greys_the_tray_and_tells_once() {
        let (mut ui, recorder) = ui();
        ui.polled(Err(ApiError("Signed out".into())));
        ui.polled(Err(ApiError("Signed out".into())));
        assert_eq!(ui.problem.as_deref(), Some("Signed out"));
        assert_eq!(
            recorder.take(),
            vec![
                Effect::Problem("Signed out".into()),
                Effect::Status(Status::Problem("Signed out".into())),
                Effect::Status(Status::Problem("Signed out".into())),
            ]
        );
        ui.polled(Ok((vec![], 0)));
        assert_eq!(ui.problem, None);
    }
}
