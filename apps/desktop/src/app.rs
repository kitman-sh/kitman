//! The app's state and actions, apart from any window: refresh Needs you, badge and alert, open a decision,
//! answer a Question.

use std::collections::HashSet;

use crate::api::{AnswerAttempt, ApiError, DecisionInboxRow, KitmanApi, Question, Subject};
use crate::inbox::{Alert, Alerter};

/// The Needs you queue as the app shows it: the server's rows and exact count, minus decisions answered here that
/// a poll started before the answer may still list.
#[derive(Default)]
pub struct InboxModel {
    items: Vec<DecisionInboxRow>,
    count: usize,
    answered: HashSet<Subject>,
    alerter: Alerter,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Refreshed {
    pub badge: usize,
    pub alerts: Vec<Alert>,
}

impl InboxModel {
    /// The decisions that need the person, in the order the API ranks them (held Tasks, then age).
    pub fn needs_you(&self) -> &[DecisionInboxRow] {
        &self.items
    }

    pub fn item(&self, subject: &Subject) -> Option<&DecisionInboxRow> {
        self.items.iter().find(|item| item.subject() == *subject)
    }

    pub fn badge(&self) -> usize {
        self.count
    }

    /// Takes a Needs you list and exact count read elsewhere, such as on a polling thread, and alerts on each
    /// decision that newly appears in Needs you.
    pub fn replace(&mut self, mut items: Vec<DecisionInboxRow>, server_count: usize) -> Refreshed {
        let still_listed: HashSet<Subject> = items.iter().map(DecisionInboxRow::subject).collect();
        self.answered.retain(|subject| still_listed.contains(subject));
        let stale_answered = items
            .iter()
            .filter(|item| self.answered.contains(&item.subject()))
            .count();
        items.retain(|item| !self.answered.contains(&item.subject()));
        self.count = server_count.saturating_sub(stale_answered);
        self.items = items;
        Refreshed {
            badge: self.count,
            alerts: self.alerter.poll(&self.items),
        }
    }

    /// A decision was answered here: drop it from the list and the badge right away.
    pub fn finished(&mut self, subject: &Subject) {
        let before = self.items.len();
        self.items.retain(|item| item.subject() != *subject);
        if self.items.len() < before {
            self.answered.insert(subject.clone());
            self.count = self.count.saturating_sub(before - self.items.len());
        }
    }
}

/// What answering a Question did on the server.
#[derive(Debug, Clone, PartialEq)]
pub struct Answered {
    pub question: Question,
    /// The Questions of its Run still open.
    pub open: Vec<Question>,
}

impl Answered {
    /// Whether the answered Question is no longer open.
    pub fn settled_question(&self) -> bool {
        !self.open.iter().any(|open| open.id == self.question.id)
    }

    /// With no open Question left, nothing else in this Run waits on the person.
    pub fn finished_run(&self) -> bool {
        self.open.is_empty()
    }
}

pub fn open_questions(api: &impl KitmanApi, run_id: &str) -> Result<Vec<Question>, ApiError> {
    Ok(api
        .run_questions(run_id)?
        .into_iter()
        .filter(Question::is_open)
        .collect())
}

/// Answers the Question and returns the remaining open Questions of its Run.
pub fn answer_question(
    api: &impl KitmanApi,
    question: &Question,
    value: &str,
    attempt: &AnswerAttempt,
) -> Result<Answered, ApiError> {
    let answered = api.answer(question, value, attempt)?;
    let open = open_questions(api, &question.run_id)?;
    Ok(Answered {
        question: answered,
        open,
    })
}

#[cfg(test)]
pub(crate) mod fake {
    use std::cell::RefCell;

    use crate::api::{
        AnswerAttempt, ApiError, DecisionInboxRow, KitmanApi, Question, RunDisplay, RunHeader, RunOverview,
    };

    #[derive(Default)]
    pub struct FakeApi {
        pub items: RefCell<Vec<DecisionInboxRow>>,
        pub count_override: RefCell<Option<u32>>,
        pub questions: RefCell<Vec<Question>>,
        pub calls: RefCell<Vec<String>>,
    }

    impl KitmanApi for FakeApi {
        fn needs_you(&self) -> Result<Vec<DecisionInboxRow>, ApiError> {
            Ok(self.items.borrow().clone())
        }
        fn needs_you_count(&self) -> Result<u32, ApiError> {
            Ok(self.count_override.borrow().unwrap_or(self.items.borrow().len() as u32))
        }
        fn run_questions(&self, run_id: &str) -> Result<Vec<Question>, ApiError> {
            Ok(self
                .questions
                .borrow()
                .iter()
                .filter(|q| q.run_id == run_id)
                .cloned()
                .collect())
        }
        fn run_overview(&self, run_id: &str) -> Result<RunOverview, ApiError> {
            Ok(RunOverview {
                header: RunHeader {
                    loop_title: format!("Build {run_id}"),
                },
                display: RunDisplay {
                    state: "needs_you".into(),
                    summary: Some("Which provider?".into()),
                },
            })
        }
        fn answer(&self, question: &Question, value: &str, _attempt: &AnswerAttempt) -> Result<Question, ApiError> {
            self.calls.borrow_mut().push(format!("answer {} {value}", question.id));
            let mut questions = self.questions.borrow_mut();
            let stored = questions.iter_mut().find(|q| q.id == question.id).unwrap();
            stored.status = "answered".into();
            Ok(stored.clone())
        }
    }

    pub fn question(id: &str, run_id: &str) -> Question {
        Question {
            id: id.into(),
            run_id: run_id.into(),
            prompt: "Which provider?".into(),
            status: "open".into(),
            options: Some(vec!["Okta".into(), "Entra ID".into()]),
            free_text: None,
            recommended: Some("Okta".into()),
            recommendation_reason: Some("It is already used.".into()),
            split: None,
            answer_schema: None,
            decision: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;
    use crate::inbox::fixtures::*;

    /// A poll, as the app's polling thread makes it.
    fn refresh(model: &mut InboxModel, api: &FakeApi) -> Refreshed {
        model.replace(api.needs_you().unwrap(), api.needs_you_count().unwrap() as usize)
    }

    #[test]
    fn a_new_decision_alerts_once_and_raises_the_badge() {
        let (mut model, api) = (InboxModel::default(), FakeApi::default());
        assert_eq!(
            refresh(&mut model, &api),
            Refreshed {
                badge: 0,
                alerts: vec![]
            }
        );

        api.items.borrow_mut().push(question_row("q_1", "run_1", 2));
        let refreshed = refresh(&mut model, &api);
        assert_eq!(refreshed.badge, 1);
        assert_eq!(refreshed.alerts.len(), 1);
        assert_eq!(refreshed.alerts[0].subject, Subject::question("q_1"));

        assert!(refresh(&mut model, &api).alerts.is_empty());
    }

    #[test]
    fn badge_uses_the_server_count() {
        let (mut model, api) = (InboxModel::default(), FakeApi::default());
        api.items.borrow_mut().push(question_row("q_1", "run_1", 2));
        *api.count_override.borrow_mut() = Some(4);
        assert_eq!(refresh(&mut model, &api).badge, 4);
    }

    #[test]
    fn an_answered_decision_stays_gone_while_a_stale_poll_lands() {
        let (mut model, api) = (InboxModel::default(), FakeApi::default());
        let row = question_row("q_1", "run_1", 2);
        api.items.borrow_mut().push(row.clone());
        refresh(&mut model, &api);

        model.finished(&Subject::question("q_1"));
        assert_eq!(model.badge(), 0);
        assert_eq!(model.replace(vec![row], 1).badge, 0);
        assert!(model.needs_you().is_empty());

        assert_eq!(model.replace(vec![], 0).badge, 0);
    }

    #[test]
    fn answering_the_last_question_returns_no_open_questions() {
        let api = FakeApi::default();
        api.questions.borrow_mut().push(question("q1", "run_1"));
        api.questions.borrow_mut().push(question("q2", "run_1"));

        let open = open_questions(&api, "run_1").unwrap();
        assert_eq!(open.len(), 2);
        let first = answer_question(&api, &open[0], "Okta", &AnswerAttempt::new()).unwrap();
        assert_eq!(first.question.status, "answered");
        assert_eq!(first.open, vec![open[1].clone()]);
        assert!(first.settled_question());
        assert!(!first.finished_run());

        let last = answer_question(&api, &open[1], "Okta", &AnswerAttempt::new()).unwrap();
        assert!(last.finished_run());
        assert_eq!(*api.calls.borrow(), vec!["answer q1 Okta", "answer q2 Okta"]);
    }
}
