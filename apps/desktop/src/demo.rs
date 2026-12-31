//! Made-up Needs you decisions, for the headless scenes Rune renders (`kitman-desktop --snap out.png --scene question`)
//! and for the window's tests.

use crate::api::{
    AskedBy, Decision, DecisionInboxRow, DecisionOption, DecisionRecommendation, MissionRef, Question, QuestionSplit,
    RunDisplay, RunHeader, RunOverview, SplitEntry,
};
use crate::inbox::parse_rfc3339_secs;
use crate::ui::Ui;

type Scene = (&'static str, fn(&mut Ui));

pub const SCENES: &[Scene] = &[
    ("inbox", inbox),
    ("question", question),
    ("free-text", free_text),
    ("split", split),
];

const DEMO_NOW: &str = "2026-12-31T16:40:00.000Z";

pub fn items() -> Vec<DecisionInboxRow> {
    vec![
        DecisionInboxRow {
            ref_kind: "question".into(),
            id: "q_provider".into(),
            title: "Which identity provider should sign-in use?".into(),
            ask: "Which identity provider should sign-in use?".into(),
            mission: Some(MissionRef {
                id: "m_people".into(),
                name: "People decide".into(),
            }),
            kind: Some("approval".into()),
            held_count: 3,
            asked_at: "2026-12-31T14:40:00.000Z".into(),
            asked_by: AskedBy {
                run_id: Some("run_sso".into()),
                loop_name: Some("Build".into()),
                agent: None,
            },
        },
        DecisionInboxRow {
            ref_kind: "question".into(),
            id: "q_cache".into(),
            title: "Cache Kit sources between Builds?".into(),
            ask: "Should Builds share the fetched Kit cache across Runs?".into(),
            mission: Some(MissionRef {
                id: "m_cache".into(),
                name: "Faster builds".into(),
            }),
            kind: Some("design".into()),
            held_count: 1,
            asked_at: "2026-12-30T16:40:00.000Z".into(),
            asked_by: AskedBy {
                run_id: Some("run_cache".into()),
                loop_name: Some("Build".into()),
                agent: None,
            },
        },
        DecisionInboxRow {
            ref_kind: "proposal".into(),
            id: "p_docs".into(),
            title: "Approve the documentation Mission draft".into(),
            ask: "Approve this Mission draft so planning can begin.".into(),
            mission: None,
            kind: None,
            held_count: 0,
            asked_at: "2026-12-31T16:25:00.000Z".into(),
            asked_by: AskedBy::default(),
        },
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
    if let Some(now) = parse_rfc3339_secs(DEMO_NOW) {
        ui.set_now(now);
    }
    let rows = items();
    let count = rows.len() as u32;
    ui.polled(Ok((rows, count)));
}

pub fn question(ui: &mut Ui) {
    inbox(ui);
    let first = items().remove(0);
    let sso = first.subject();
    ui.select(&sso);
    if let Some(run_id) = first.run_id() {
        ui.run_loaded(run_id, Ok((sso_overview(), vec![sso_question()])));
    }
}

pub fn free_text(ui: &mut Ui) {
    inbox(ui);
    let first = items().remove(0);
    let sso = first.subject();
    ui.select(&sso);
    let mut question = sso_question();
    question.options = None;
    question.prompt = "Which database should the migration run against first?".into();
    question.recommended = Some("staging".into());
    question.recommendation_reason = Some("Production has no recent backup.".into());
    if let Some(run_id) = first.run_id() {
        ui.run_loaded(run_id, Ok((sso_overview(), vec![question])));
    }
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
    let first = items().remove(0);
    let sso = first.subject();
    ui.select(&sso);
    if let Some(run_id) = first.run_id() {
        ui.run_loaded(run_id, Ok((sso_overview(), vec![layout_question()])));
    }
}

pub fn split(ui: &mut Ui) {
    inbox(ui);
    let first = items().remove(0);
    let sso = first.subject();
    ui.select(&sso);
    if let Some(run_id) = first.run_id() {
        ui.run_loaded(run_id, Ok((sso_overview(), vec![split_question()])));
    }
}
