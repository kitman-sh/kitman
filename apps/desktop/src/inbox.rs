//! What the Inbox shows, what the badge counts and which new items raise an OS notification.

use std::collections::HashSet;

use crate::api::{InboxItem, Notification, PushDevice, Subject};

/// An item needs the person while it asks them for an action: answer, review, decide, retry and so on.
pub fn needs_person(item: &InboxItem) -> bool {
    item.action.is_some()
}

/// The items the app lists, newest first, as the API returns them.
pub fn needing_person(items: &[InboxItem]) -> Vec<&InboxItem> {
    items.iter().filter(|item| needs_person(item)).collect()
}

/// Items that need the person and that they have not read. Reading or finishing one takes it off.
pub fn badge_count(items: &[InboxItem]) -> usize {
    items
        .iter()
        .filter(|item| needs_person(item) && item.unread > 0)
        .count()
}

/// Where opening an item goes: a Run's waiting Questions, which the window answers, or the item's own link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Questions { run_id: String },
    Link { link: String },
}

pub fn target_of(item: &InboxItem) -> Target {
    if item.subject.kind == "run" && item.action.as_deref() == Some("answer") {
        return Target::Questions {
            run_id: item.subject.id.clone(),
        };
    }
    Target::Link {
        link: item.notifications[0].link.clone(),
    }
}

/// Where a notification opens once its item has left the app's list, such as after it was finished on the web.
pub fn target_of_subject(subject: &Subject) -> Target {
    let link = match subject.kind.as_str() {
        "run" => format!("/runs/{}", subject.id),
        _ => "/inbox".into(),
    };
    Target::Link { link }
}

/// The page `target` opens. A Notification's link is a web-app path, or absolute, such as a ChangeRequest's URL.
pub fn url_of(target: &Target, web_url: &str) -> String {
    let web_url = web_url.trim_end_matches('/');
    match target {
        Target::Questions { run_id } => format!("{web_url}/runs/{run_id}"),
        Target::Link { link } if link.starts_with("https://") || link.starts_with("http://") => link.clone(),
        Target::Link { link } => format!("{web_url}/{}", link.trim_start_matches('/')),
    }
}

/// The web-push event a Notification kind is sent under, as `pushEventKinds` in packages/core/src/push.ts.
pub fn push_event_of(kind: &str) -> Option<&'static str> {
    match kind {
        "question_waiting" => Some("question_asked"),
        "run_failed" => Some("run_failed"),
        "run_finished" | "review_ready" => Some("run_done"),
        _ => None,
    }
}

/// The events the person gets pushed on their enabled devices, so the desktop alerts as their phone does. With no
/// device enabled, the events a new device starts with (`defaultPushEvents`).
pub fn chosen_push_events(devices: &[PushDevice]) -> HashSet<String> {
    let chosen: HashSet<String> = devices
        .iter()
        .filter(|device| device.enabled)
        .flat_map(|device| device.events.iter().cloned())
        .collect();
    if devices.iter().any(|device| device.enabled) {
        chosen
    } else {
        HashSet::from(["question_asked".to_string()])
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Alert {
    pub subject: Subject,
    pub title: String,
    pub body: String,
}

/// Remembers which Notifications the person has been told about, so each new item alerts once.
#[derive(Default)]
pub struct Alerter {
    seen: Option<HashSet<String>>,
}

impl Alerter {
    /// One alert per item that got an unread Notification since the last poll of an event in `events`.
    /// The first poll only learns what is there, so starting the app does not replay the Inbox.
    pub fn poll(&mut self, items: &[InboxItem], events: &HashSet<String>) -> Vec<Alert> {
        let Some(seen) = self.seen.as_mut() else {
            self.seen = Some(ids_of(items).collect());
            return Vec::new();
        };

        let mut alerts = Vec::new();
        for item in items {
            let newest = item.notifications.iter().find(|n: &&Notification| {
                !seen.contains(&n.id)
                    && n.read_at.is_none()
                    && push_event_of(&n.kind).is_some_and(|event| events.contains(event))
            });
            if let Some(newest) = newest {
                alerts.push(Alert {
                    subject: item.subject.clone(),
                    title: newest.title.clone(),
                    body: newest.body.clone(),
                });
            }
        }
        seen.extend(ids_of(items));
        alerts
    }
}

fn ids_of(items: &[InboxItem]) -> impl Iterator<Item = String> + '_ {
    items
        .iter()
        .flat_map(|item| item.notifications.iter().map(|n| n.id.clone()))
}

#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;

    pub fn notification(id: &str, kind: &str, subject: &Subject) -> Notification {
        Notification {
            id: id.into(),
            kind: kind.into(),
            subject: subject.clone(),
            title: format!("{kind} {id}"),
            body: "The Question \"which\" is open.".into(),
            link: format!("/runs/{}", subject.id),
            created_at: "2026-11-08T10:00:00.000Z".into(),
            read_at: None,
        }
    }

    pub fn question_item(run_id: &str, notification_ids: &[&str]) -> InboxItem {
        let subject = Subject {
            kind: "run".into(),
            id: run_id.into(),
        };
        InboxItem {
            notifications: notification_ids
                .iter()
                .map(|id| notification(id, "question_waiting", &subject))
                .collect(),
            subject,
            action: Some("answer".into()),
            unread: notification_ids.len() as u32,
            latest_at: "2026-11-08T10:00:00.000Z".into(),
        }
    }

    pub fn defaults() -> HashSet<String> {
        chosen_push_events(&[])
    }

    pub fn item_of(kind: &str, action: Option<&str>, run_id: &str, notification_id: &str) -> InboxItem {
        let subject = Subject {
            kind: "run".into(),
            id: run_id.into(),
        };
        InboxItem {
            notifications: vec![notification(notification_id, kind, &subject)],
            subject,
            action: action.map(Into::into),
            unread: 1,
            latest_at: "2026-11-08T10:00:00.000Z".into(),
        }
    }

    pub fn news_item(task_id: &str, notification_id: &str) -> InboxItem {
        let subject = Subject {
            kind: "task".into(),
            id: task_id.into(),
        };
        InboxItem {
            notifications: vec![notification(notification_id, "commented", &subject)],
            subject,
            action: None,
            unread: 1,
            latest_at: "2026-11-08T10:00:00.000Z".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::*;
    use super::*;

    #[test]
    fn the_badge_counts_unread_items_that_need_the_person() {
        let mut read = question_item("run_2", &["n2"]);
        read.unread = 0;
        let items = vec![question_item("run_1", &["n1"]), read, news_item("task_1", "n3")];
        assert_eq!(badge_count(&items), 1);
    }

    #[test]
    fn reading_or_finishing_the_item_clears_the_badge() {
        let mut items = vec![question_item("run_1", &["n1"])];
        assert_eq!(badge_count(&items), 1);
        items[0].unread = 0;
        assert_eq!(badge_count(&items), 0, "read");
        assert_eq!(badge_count(&[]), 0, "done items leave the Inbox");
    }

    #[test]
    fn a_new_item_that_needs_the_person_alerts_once() {
        let mut alerter = Alerter::default();
        assert!(
            alerter.poll(&[question_item("run_1", &["n1"])], &defaults()).is_empty(),
            "first poll only learns"
        );

        let items = vec![question_item("run_2", &["n3", "n2"]), question_item("run_1", &["n1"])];
        let alerts = alerter.poll(&items, &defaults());
        assert_eq!(
            alerts.len(),
            1,
            "one alert for the new item, however many Notifications it has"
        );
        assert_eq!(alerts[0].subject.id, "run_2");
        assert_eq!(alerts[0].title, "question_waiting n3");

        assert!(
            alerter.poll(&items, &defaults()).is_empty(),
            "not again on the next poll"
        );
    }

    #[test]
    fn news_that_asks_nothing_does_not_alert() {
        let mut alerter = Alerter::default();
        alerter.poll(&[], &defaults());
        assert!(alerter.poll(&[news_item("task_1", "n1")], &defaults()).is_empty());
    }

    #[test]
    fn alerts_on_the_events_web_push_sends_the_person() {
        let items = [
            item_of("review_ready", Some("review"), "run_1", "n1"),
            item_of("run_failed", Some("retry"), "run_2", "n2"),
            item_of("run_finished", None, "run_3", "n3"),
        ];
        let alerted = |events: &HashSet<String>| {
            let mut alerter = Alerter::default();
            alerter.poll(&[], events);
            alerter
                .poll(&items, events)
                .into_iter()
                .map(|alert| alert.subject.id)
                .collect::<Vec<_>>()
        };

        assert!(alerted(&defaults()).is_empty(), "by default only a Question alerts");

        let phone = PushDevice {
            enabled: true,
            events: vec!["question_asked".into(), "run_done".into()],
        };
        let off = PushDevice {
            enabled: false,
            events: vec!["run_failed".into()],
        };
        assert_eq!(alerted(&chosen_push_events(&[phone, off])), vec!["run_1", "run_3"]);
    }

    #[test]
    fn with_no_device_enabled_a_question_alerts() {
        let off = PushDevice {
            enabled: false,
            events: vec![],
        };
        assert_eq!(chosen_push_events(&[off]), defaults());
        assert_eq!(defaults(), HashSet::from(["question_asked".to_string()]));
    }

    #[test]
    fn a_link_opens_on_the_web_app_unless_it_is_absolute() {
        let path = Target::Link {
            link: "/tasks/task_1".into(),
        };
        let absolute = Target::Link {
            link: "https://gitlab.com/kitman/merge_requests/5".into(),
        };
        assert_eq!(
            url_of(&path, "https://kitman.example/"),
            "https://kitman.example/tasks/task_1"
        );
        assert_eq!(
            url_of(&absolute, "https://kitman.sh/app"),
            "https://gitlab.com/kitman/merge_requests/5"
        );
        assert_eq!(
            url_of(&Target::Questions { run_id: "run_1".into() }, "https://kitman.sh/app/"),
            "https://kitman.sh/app/runs/run_1"
        );
    }

    #[test]
    fn an_item_no_longer_listed_opens_its_run_or_the_inbox() {
        let subject = |kind: &str| Subject {
            kind: kind.into(),
            id: "x_1".into(),
        };
        assert_eq!(
            url_of(&target_of_subject(&subject("run")), "https://kitman.sh/app"),
            "https://kitman.sh/app/runs/x_1"
        );
        assert_eq!(
            url_of(&target_of_subject(&subject("task")), "https://kitman.sh/app"),
            "https://kitman.sh/app/inbox"
        );
    }

    #[test]
    fn a_question_opens_its_questions_and_other_items_their_link() {
        assert_eq!(
            target_of(&question_item("run_1", &["n1"])),
            Target::Questions { run_id: "run_1".into() }
        );
        assert_eq!(
            target_of(&news_item("task_1", "n1")),
            Target::Link {
                link: "/runs/task_1".into()
            }
        );
    }
}
