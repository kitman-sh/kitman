//! What the Decision Inbox shows, how rows read (held Tasks, age), where decisions open, and which new decisions
//! raise an OS notification.

use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::api::{url_segment, DecisionInboxRow, Subject};

/// The web-app path for opening a decision.
pub fn decision_path(subject: &Subject) -> String {
    format!("/inbox/{}", url_segment(&subject.id))
}

/// The full URL where a decision opens in the browser: `<web_url>/inbox/<decision>`.
pub fn decision_url(subject: &Subject, web_url: &str) -> String {
    format!("{}{}", web_url.trim_end_matches('/'), decision_path(subject))
}

/// Human-readable held Tasks count for a decision row.
pub fn held_label(held_count: u32) -> String {
    match held_count {
        0 => "No Tasks held".into(),
        1 => "1 Task held".into(),
        n => format!("{n} Tasks held"),
    }
}

/// Current Unix timestamp in seconds.
pub fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

/// Relative age of an ISO 8601 / RFC 3339 timestamp against `now_unix_secs`.
pub fn format_age(asked_at: &str, now_unix_secs: i64) -> String {
    let Some(asked_secs) = parse_rfc3339_secs(asked_at) else {
        return String::new();
    };
    let elapsed = now_unix_secs.saturating_sub(asked_secs);
    if elapsed < 60 {
        "just now".into()
    } else if elapsed < 3_600 {
        format!("{}m", elapsed / 60)
    } else if elapsed < 86_400 {
        format!("{}h", elapsed / 3_600)
    } else {
        format!("{}d", elapsed / 86_400)
    }
}

/// Parses `YYYY-MM-DDTHH:MM:SS(.frac)?(Z|±HH:MM)` into Unix seconds.
pub fn parse_rfc3339_secs(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() < 20 || (bytes[10] != b'T' && bytes[10] != b' ') {
        return None;
    }
    let digits = |start: usize, end: usize| -> Option<i64> {
        let slice = value.get(start..end)?;
        if !slice.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        slice.parse().ok()
    };
    if bytes[4] != b'-' || bytes[7] != b'-' || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year = digits(0, 4)?;
    let month = digits(5, 7)?;
    let day = digits(8, 10)?;
    let hour = digits(11, 13)?;
    let minute = digits(14, 16)?;
    let second = digits(17, 19)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let rest = &value[19..];
    let tz = &rest[rest.find(['Z', 'z', '+', '-'])?..];
    let offset_secs = match tz.as_bytes() {
        [b'Z' | b'z'] => 0,
        [sign @ (b'+' | b'-'), h1, h2, b':', m1, m2] => {
            let hh = std::str::from_utf8(&[*h1, *h2]).ok()?.parse::<i64>().ok()?;
            let mm = std::str::from_utf8(&[*m1, *m2]).ok()?.parse::<i64>().ok()?;
            if hh > 23 || mm > 59 {
                return None;
            }
            let mag = hh * 3_600 + mm * 60;
            if *sign == b'+' {
                mag
            } else {
                -mag
            }
        }
        _ => return None,
    };
    let days = days_from_civil(year, month, day)?;
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second - offset_secs)
}

/// Converts a proleptic Gregorian date to days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    if day > max_day {
        return None;
    }
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Alert {
    pub subject: Subject,
    pub title: String,
    pub body: String,
}

/// Remembers which decisions have already appeared in Needs you, so each newly appearing decision alerts once.
#[derive(Default)]
pub struct Alerter {
    seen: Option<HashSet<Subject>>,
}

impl Alerter {
    /// One alert per decision that newly appears in Needs you since the last poll; nothing else alerts.
    /// The first poll only learns what is already there, so starting the app does not replay Needs you.
    pub fn poll(&mut self, items: &[DecisionInboxRow]) -> Vec<Alert> {
        let Some(seen) = self.seen.as_mut() else {
            self.seen = Some(items.iter().map(DecisionInboxRow::subject).collect());
            return Vec::new();
        };

        let mut alerts = Vec::new();
        for item in items {
            let subject = item.subject();
            if seen.insert(subject.clone()) {
                alerts.push(Alert {
                    subject,
                    title: item.title.clone(),
                    body: item.ask.clone(),
                });
            }
        }
        alerts
    }
}

#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;
    use crate::api::{AskedBy, MissionRef};

    pub const NOW_ISO: &str = "2026-12-31T16:40:00.000Z";

    pub fn now_secs() -> i64 {
        parse_rfc3339_secs(NOW_ISO).unwrap()
    }

    pub fn question_row(id: &str, run_id: &str, held_count: u32) -> DecisionInboxRow {
        DecisionInboxRow {
            ref_kind: "question".into(),
            id: id.into(),
            title: format!("Decision {id}"),
            ask: "Which provider should sign-in use?".into(),
            mission: Some(MissionRef {
                id: "m_sso".into(),
                name: "Single sign-on".into(),
            }),
            kind: Some("approval".into()),
            held_count,
            asked_at: "2026-12-31T14:40:00.000Z".into(),
            asked_by: AskedBy {
                run_id: Some(run_id.into()),
                loop_name: Some("Build".into()),
                agent: None,
            },
        }
    }

    pub fn proposal_row(id: &str) -> DecisionInboxRow {
        DecisionInboxRow {
            ref_kind: "proposal".into(),
            id: id.into(),
            title: format!("Proposal {id}"),
            ask: "Approve this Mission draft?".into(),
            mission: None,
            kind: None,
            held_count: 0,
            asked_at: "2026-12-31T16:25:00.000Z".into(),
            asked_by: AskedBy::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::*;
    use super::*;

    #[test]
    fn a_new_decision_in_needs_you_alerts_once_and_nothing_else_alerts() {
        let mut alerter = Alerter::default();
        assert!(
            alerter.poll(&[question_row("q_1", "run_1", 2)]).is_empty(),
            "first poll only learns"
        );

        let items = vec![
            question_row("q_1", "run_1", 2),
            question_row("q_2", "run_2", 1),
            proposal_row("p_1"),
        ];
        let alerts = alerter.poll(&items);
        assert_eq!(alerts.len(), 2);
        assert_eq!(alerts[0].subject, Subject::question("q_2"));
        assert_eq!(alerts[0].title, "Decision q_2");
        assert_eq!(alerts[0].body, "Which provider should sign-in use?");
        assert_eq!(alerts[1].subject, Subject::proposal("p_1"));

        assert!(alerter.poll(&items).is_empty(), "not again on the next poll");

        let mut updated = items;
        updated[0].held_count = 5;
        updated[0].ask = "Updated ask?".into();
        assert!(
            alerter.poll(&updated).is_empty(),
            "changes to an existing decision do not re-alert"
        );
    }

    #[test]
    fn a_decision_with_the_same_id_but_different_ref_is_distinct() {
        let mut alerter = Alerter::default();
        alerter.poll(&[question_row("d_1", "run_1", 1)]);
        let alerts = alerter.poll(&[question_row("d_1", "run_1", 1), proposal_row("d_1")]);
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].subject, Subject::proposal("d_1"));
    }

    #[test]
    fn a_decision_opens_at_inbox_decision_on_the_web_app() {
        assert_eq!(
            decision_url(&Subject::question("q_1"), "https://kitman.sh/app/"),
            "https://kitman.sh/app/inbox/q_1"
        );
        assert_eq!(
            decision_url(&Subject::proposal("prop 1"), "https://kitman.example"),
            "https://kitman.example/inbox/prop%201"
        );
    }

    #[test]
    fn formats_held_task_counts() {
        assert_eq!(held_label(0), "No Tasks held");
        assert_eq!(held_label(1), "1 Task held");
        assert_eq!(held_label(4), "4 Tasks held");
    }

    #[test]
    fn formats_relative_ages_and_timezone_offsets() {
        let now = now_secs();
        assert_eq!(format_age("2026-12-31T16:39:30.000Z", now), "just now");
        assert_eq!(format_age("2026-12-31T16:45:00.000Z", now), "just now");
        assert_eq!(format_age("2026-12-31T16:25:00.000Z", now), "15m");
        assert_eq!(format_age("2026-12-31T14:40:00.000Z", now), "2h");
        assert_eq!(format_age("2026-12-29T16:40:00.000Z", now), "2d");
        assert_eq!(format_age("2026-12-31T17:25:00+01:00", now), "15m");
        assert_eq!(format_age("not-a-timestamp", now), "");
        assert_eq!(format_age("2026-02-29T12:00:00Z", now), "");
    }
}
