//! The app's state and actions, apart from any window: refresh the Inbox, badge and alert, open an item,
//! answer a Question.

use std::collections::{HashMap, HashSet};

use crate::api::{AnswerAttempt, ApiError, InboxItem, KitmanApi, Question, Subject};
use crate::inbox::{self, Alert, Alerter, Target};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Change {
    Read,
    Done,
}

/// A read or done the server may not show yet, for the item as it was at `latest_at`.
struct Local {
    change: Change,
    latest_at: String,
}

/// The Inbox as the app shows it: the server's items, with what was read or finished here laid over them.
#[derive(Default)]
pub struct InboxModel {
    items: Vec<InboxItem>,
    local: HashMap<Subject, Local>,
    alerter: Alerter,
}

#[derive(Debug, PartialEq)]
pub struct Refreshed {
    pub badge: usize,
    pub alerts: Vec<Alert>,
}

#[derive(Debug, PartialEq)]
pub struct Opened {
    pub target: Target,
    /// The item was unread, so the server has to be told it is read now.
    pub mark_read: bool,
}

impl InboxModel {
    /// The items that need the person, newest first.
    pub fn inbox(&self) -> Vec<&InboxItem> {
        inbox::needing_person(&self.items)
    }

    pub fn item(&self, subject: &Subject) -> Option<&InboxItem> {
        self.items.iter().find(|item| &item.subject == subject)
    }

    pub fn badge(&self) -> usize {
        inbox::badge_count(&self.items)
    }

    /// Takes an Inbox read elsewhere, such as on a polling thread, and alerts on the push `events` the person chose.
    /// A read or done made here outlasts a read that started before it, until the server agrees or the item has news.
    pub fn replace(&mut self, mut items: Vec<InboxItem>, events: &HashSet<String>) -> Refreshed {
        self.local.retain(|subject, local| {
            let Some(item) = items.iter().find(|item| &item.subject == subject) else {
                return false;
            };
            item.latest_at == local.latest_at && (local.change == Change::Done || item.unread > 0)
        });
        items.retain(|item| {
            self.local
                .get(&item.subject)
                .is_none_or(|local| local.change != Change::Done)
        });
        for item in &mut items {
            if self.local.contains_key(&item.subject) {
                item.unread = 0;
            }
        }
        self.items = items;
        Refreshed {
            badge: self.badge(),
            alerts: self.alerter.poll(&self.items, events),
        }
    }

    fn remember(&mut self, subject: &Subject, change: Change) {
        if let Some(item) = self.item(subject) {
            let latest_at = item.latest_at.clone();
            self.local.insert(subject.clone(), Local { change, latest_at });
        }
    }

    /// Opening an item reads it here at once, which takes it off the badge. The caller tells the server when
    /// `mark_read` says so, and calls `forget` if that fails.
    pub fn open(&mut self, subject: &Subject) -> Option<Opened> {
        let item = self.items.iter_mut().find(|item| &item.subject == subject)?;
        let opened = Opened {
            target: inbox::target_of(item),
            mark_read: item.unread > 0,
        };
        item.unread = 0;
        if opened.mark_read {
            self.remember(subject, Change::Read);
        }
        Some(opened)
    }

    /// Drops what was done here to the item, so the next refresh shows it as the server has it.
    pub fn forget(&mut self, subject: &Subject) {
        self.local.remove(subject);
    }

    /// The server has finished the item: it leaves the Inbox and the badge.
    pub fn finished(&mut self, subject: &Subject) {
        self.remember(subject, Change::Done);
        self.items.retain(|item| &item.subject != subject);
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
    /// With no open Question left, the Run's Inbox item was finished.
    pub fn finished_run(&self) -> bool {
        self.open.is_empty()
    }
}

pub fn run_subject(run_id: &str) -> Subject {
    Subject {
        kind: "run".into(),
        id: run_id.into(),
    }
}

pub fn open_questions(api: &impl KitmanApi, run_id: &str) -> Result<Vec<Question>, ApiError> {
    Ok(api
        .run_questions(run_id)?
        .into_iter()
        .filter(Question::is_open)
        .collect())
}

/// Answers the Question; when its Run has no open Question left, the Run's Inbox item is finished on the server.
pub fn answer_question(
    api: &impl KitmanApi,
    question: &Question,
    value: &str,
    attempt: &AnswerAttempt,
) -> Result<Answered, ApiError> {
    let answered = api.answer(question, value, attempt)?;
    let open = open_questions(api, &question.run_id)?;
    if open.is_empty() {
        api.mark_done(&[run_subject(&question.run_id)])?;
    }
    Ok(Answered {
        question: answered,
        open,
    })
}

#[cfg(test)]
pub(crate) mod fake {
    use std::cell::RefCell;

    use crate::api::{
        AnswerAttempt, ApiError, InboxCounts, InboxItem, KitmanApi, PushDevice, Question, RunDisplay, RunHeader,
        RunOverview, Subject,
    };

    #[derive(Default)]
    pub struct FakeApi {
        pub items: RefCell<Vec<InboxItem>>,
        pub questions: RefCell<Vec<Question>>,
        pub calls: RefCell<Vec<String>>,
    }

    impl FakeApi {
        fn counts(&self) -> InboxCounts {
            let items = self.items.borrow();
            InboxCounts {
                items: items.len() as u32,
                unread: items.iter().filter(|i| i.unread > 0).count() as u32,
            }
        }
    }

    impl KitmanApi for FakeApi {
        fn inbox(&self) -> Result<Vec<InboxItem>, ApiError> {
            Ok(self.items.borrow().clone())
        }
        fn push_devices(&self) -> Result<Vec<PushDevice>, ApiError> {
            Ok(Vec::new())
        }
        fn mark_read(&self, subjects: &[Subject]) -> Result<InboxCounts, ApiError> {
            self.calls.borrow_mut().push(format!("read {}", subjects[0].id));
            for item in self
                .items
                .borrow_mut()
                .iter_mut()
                .filter(|i| subjects.contains(&i.subject))
            {
                item.unread = 0;
            }
            Ok(self.counts())
        }
        fn mark_done(&self, subjects: &[Subject]) -> Result<InboxCounts, ApiError> {
            self.calls.borrow_mut().push(format!("done {}", subjects[0].id));
            self.items.borrow_mut().retain(|i| !subjects.contains(&i.subject));
            Ok(self.counts())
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
    use crate::inbox::chosen_push_events;
    use crate::inbox::fixtures::*;

    fn run(id: &str) -> Subject {
        Subject {
            kind: "run".into(),
            id: id.into(),
        }
    }

    /// A poll, as the app's polling thread makes it.
    fn refresh(model: &mut InboxModel, api: &FakeApi) -> Refreshed {
        let events = chosen_push_events(&api.push_devices().unwrap());
        model.replace(api.inbox().unwrap(), &events)
    }

    #[test]
    fn a_new_question_alerts_once_and_raises_the_badge() {
        let (mut model, api) = (InboxModel::default(), FakeApi::default());
        assert_eq!(
            refresh(&mut model, &api),
            Refreshed {
                badge: 0,
                alerts: vec![]
            }
        );

        api.items.borrow_mut().push(question_item("run_1", &["n1"]));
        let refreshed = refresh(&mut model, &api);
        assert_eq!(refreshed.badge, 1);
        assert_eq!(refreshed.alerts.len(), 1);
        assert_eq!(refreshed.alerts[0].subject, run("run_1"));

        assert!(refresh(&mut model, &api).alerts.is_empty());
    }

    #[test]
    fn opening_the_item_reads_it_and_clears_the_badge() {
        let (mut model, api) = (InboxModel::default(), FakeApi::default());
        api.items.borrow_mut().push(question_item("run_1", &["n1"]));
        refresh(&mut model, &api);

        assert_eq!(
            model.open(&run("run_1")),
            Some(Opened {
                target: Target::Questions { run_id: "run_1".into() },
                mark_read: true
            })
        );
        assert_eq!(model.badge(), 0);
        assert_eq!(
            refresh(&mut model, &api).badge,
            0,
            "a poll that started before the read reached the server"
        );

        api.mark_read(&[run("run_1")]).unwrap();
        assert_eq!(refresh(&mut model, &api).badge, 0, "the read stuck on the server");
        assert_eq!(model.open(&run("run_1")).map(|opened| opened.mark_read), Some(false));
    }

    #[test]
    fn news_after_a_read_raises_the_badge_again() {
        let (mut model, api) = (InboxModel::default(), FakeApi::default());
        api.items.borrow_mut().push(question_item("run_1", &["n1"]));
        refresh(&mut model, &api);
        model.open(&run("run_1"));

        let mut news = question_item("run_1", &["n2", "n1"]);
        news.latest_at = "2026-11-08T11:00:00.000Z".into();
        *api.items.borrow_mut() = vec![news];
        assert_eq!(refresh(&mut model, &api).badge, 1);
    }

    #[test]
    fn a_read_the_server_refused_is_forgotten() {
        let (mut model, api) = (InboxModel::default(), FakeApi::default());
        api.items.borrow_mut().push(question_item("run_1", &["n1"]));
        refresh(&mut model, &api);
        model.open(&run("run_1"));

        model.forget(&run("run_1"));
        assert_eq!(refresh(&mut model, &api).badge, 1);
    }

    #[test]
    fn a_finished_item_stays_gone_while_a_stale_poll_lands() {
        let (mut model, api) = (InboxModel::default(), FakeApi::default());
        let item = question_item("run_1", &["n1"]);
        api.items.borrow_mut().push(item.clone());
        refresh(&mut model, &api);

        model.finished(&run("run_1"));
        assert_eq!(model.replace(vec![item], &HashSet::new()).badge, 0);
        assert!(model.inbox().is_empty());
    }

    #[test]
    fn answering_the_last_question_finishes_the_item_on_the_server() {
        let api = FakeApi::default();
        api.items.borrow_mut().push(question_item("run_1", &["n1"]));
        api.questions.borrow_mut().push(question("q1", "run_1"));
        api.questions.borrow_mut().push(question("q2", "run_1"));

        let open = open_questions(&api, "run_1").unwrap();
        assert_eq!(open.len(), 2);
        let first = answer_question(&api, &open[0], "Okta", &AnswerAttempt::new()).unwrap();
        assert_eq!(first.question.status, "answered");
        assert_eq!(first.open, vec![open[1].clone()]);
        assert!(!first.finished_run());

        let last = answer_question(&api, &open[1], "Okta", &AnswerAttempt::new()).unwrap();
        assert!(last.finished_run());
        assert!(api.inbox().unwrap().is_empty());
        assert_eq!(
            *api.calls.borrow(),
            vec!["answer q1 Okta", "answer q2 Okta", "done run_1"]
        );
    }
}
