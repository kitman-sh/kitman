//! Made-up Inbox items, for the headless scenes Rune renders (`kitman-desktop --snap out.png --scene question`)
//! and for the window's tests.

use std::collections::HashSet;

use crate::api::{
    Decision, DecisionOption, DecisionRecommendation, InboxItem, Notification, Question, QuestionSplit, RunDisplay,
    RunHeader, RunOverview, SplitEntry, Subject,
};
use crate::ui::Ui;

type Scene = (&'static str, fn(&mut Ui));

pub const SCENES: &[Scene] = &[
    ("inbox", inbox),
    ("question", question),
    ("free-text", free_text),
    ("split", split),
];

fn item(run_id: &str, action: &str, kind: &str, title: &str, body: &str, unread: u32) -> InboxItem {
    let subject = Subject {
        kind: "run".into(),
        id: run_id.into(),
    };
    InboxItem {
        notifications: vec![Notification {
            id: format!("n-{run_id}"),
            kind: kind.into(),
            subject: subject.clone(),
            title: title.into(),
            body: body.into(),
            link: format!("/runs/{run_id}"),
            created_at: "2026-11-08T10:00:00.000Z".into(),
            read_at: None,
        }],
        subject,
        action: Some(action.into()),
        unread,
        latest_at: "2026-11-08T10:00:00.000Z".into(),
    }
}

pub fn items() -> Vec<InboxItem> {
    vec![
        item(
            "run_sso",
            "answer",
            "question_waiting",
            "Build is waiting on your answer",
            "The Question \"provider\" is open.",
            1,
        ),
        item(
            "run_cache",
            "review",
            "review_ready",
            "KIT-41 is ready for review",
            "Cache the Kit sources between Builds.",
            1,
        ),
        item(
            "run_docs",
            "retry",
            "run_failed",
            "Errand failed",
            "The typecheck failed on apps/web.",
            0,
        ),
    ]
}

pub fn sso_question() -> Question {
    Question {
        id: "q_provider".into(),
        run_id: "run_sso".into(),
        prompt: "Which identity provider should sign-in use?".into(),
        status: "open".into(),
        options: Some(vec!["Entra ID".into(), "Okta".into(), "Google Workspace".into()]),
        free_text: Some(true),
        recommended: Some("Okta".into()),
        recommendation_reason: Some("The Team already signs in to GitLab with it.".into()),
        split: None,
        answer_schema: None,
        decision: None,
    }
}

pub fn sso_overview() -> RunOverview {
    RunOverview {
        header: RunHeader {
            loop_title: "Build".into(),
        },
        display: RunDisplay {
            state: "needs_you".into(),
            summary: Some("Which identity provider should sign-in use?".into()),
        },
    }
}

pub fn inbox(ui: &mut Ui) {
    ui.polled(Ok((items(), HashSet::new())));
}

pub fn question(ui: &mut Ui) {
    inbox(ui);
    let sso = items().remove(0).subject;
    ui.select(&sso);
    ui.run_loaded(&sso.id, Ok((sso_overview(), vec![sso_question()])));
}

pub fn free_text(ui: &mut Ui) {
    inbox(ui);
    let sso = items().remove(0).subject;
    ui.select(&sso);
    let mut question = sso_question();
    question.options = None;
    question.prompt = "Which database should the migration run against first?".into();
    question.recommended = Some("staging".into());
    question.recommendation_reason = Some("Production has no recent backup.".into());
    ui.run_loaded(&sso.id, Ok((sso_overview(), vec![question])));
}

pub fn split_question() -> Question {
    Question {
        id: "q_split".into(),
        run_id: "run_sso".into(),
        prompt: "# Split this Task?\n\n- It serves two promises".into(),
        status: "open".into(),
        options: Some(vec!["Split".into(), "Build it whole".into()]),
        free_text: Some(false),
        recommended: Some("Split".into()),
        recommendation_reason: Some("The sign-in and the audit log are separate promises.".into()),
        split: Some(Box::new(QuestionSplit {
            task_id: "task_sso".into(),
            entries: vec![SplitEntry {
                title: "# Record sign-ins".into(),
                promise: "- The audit log *records* each sign-in.".into(),
                criteria: vec![
                    "A sign-in is logged.\nIts time is kept.".into(),
                    "[Export](https://example.com) it.".into(),
                ],
            }],
        })),
        answer_schema: None,
        decision: None,
    }
}

pub fn layout_question() -> Question {
    let option = |id: &str, label: &str, consequence: &str| DecisionOption {
        id: id.into(),
        label: label.into(),
        consequence: consequence.into(),
    };
    Question {
        id: "q_layout".into(),
        run_id: "run_sso".into(),
        prompt: "Which layout ships?".into(),
        status: "open".into(),
        options: None,
        free_text: None,
        recommended: None,
        recommendation_reason: None,
        split: None,
        answer_schema: None,
        decision: Some(Box::new(Decision {
            options: vec![
                option("old", "Old layout", "Nothing changes."),
                option("new", "New layout", "Every page changes."),
            ],
            recommendation: DecisionRecommendation {
                option: Some("new".into()),
                value: None,
                why: "It fits a phone.".into(),
            },
        })),
    }
}

pub fn decision(ui: &mut Ui) {
    inbox(ui);
    let sso = items().remove(0).subject;
    ui.select(&sso);
    ui.run_loaded(&sso.id, Ok((sso_overview(), vec![layout_question()])));
}

pub fn split(ui: &mut Ui) {
    inbox(ui);
    let sso = items().remove(0).subject;
    ui.select(&sso);
    ui.run_loaded(&sso.id, Ok((sso_overview(), vec![split_question()])));
}
