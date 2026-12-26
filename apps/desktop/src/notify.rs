//! OS notifications through notify-rust: libnotify over D-Bus on Linux, the notification centre on macOS,
//! toasts on Windows. Clicking one reports its subject so the app can open the item.

use notify_rust::NotificationResponse;

use crate::api::Subject;
use crate::inbox::Alert;

/// A click on the notification's body or its Open button opens the item; closing it does not.
pub fn opens_item(response: &NotificationResponse) -> bool {
    matches!(
        response,
        NotificationResponse::Default | NotificationResponse::Action(_)
    )
}

/// The body as the daemon is to show it. A Linux notification daemon may read markup in a body, such as a link or an
/// image, and others wrote these words. The summary is plain text everywhere, so it stays as it is.
pub fn literal_body(body: &str) -> String {
    if cfg!(any(target_os = "macos", target_os = "windows")) {
        return body.to_owned();
    }
    body.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// A notification whose words are shown as written.
fn notification(summary: &str, body: &str) -> notify_rust::Notification {
    let mut notification = notify_rust::Notification::new();
    notification
        .appname("Kitman")
        .summary(summary)
        .body(&literal_body(body));
    notification
}

pub trait Notifier {
    /// Shows `alert` and calls `on_open` with its subject if the person clicks it.
    fn show(&self, alert: &Alert, on_open: Box<dyn FnOnce(Subject) + Send>);
}

pub struct OsNotifier;

/// Shows `message` with nothing to open, such as that the app is signed out.
pub fn show_problem(message: &str) {
    if let Err(error) = notification("Kitman cannot read your Inbox", message).show() {
        eprintln!("kitman-desktop: could not show a notification: {error}");
    }
}

impl Notifier for OsNotifier {
    fn show(&self, alert: &Alert, on_open: Box<dyn FnOnce(Subject) + Send>) {
        let alert = alert.clone();
        // Waiting for the click blocks, so each notification waits on its own thread.
        std::thread::spawn(move || {
            let shown = notification(&alert.title, &alert.body).action("default", "Open").show();
            let waited = shown.and_then(|handle| {
                handle.wait_for_response(|response: &NotificationResponse| {
                    if opens_item(response) {
                        on_open(alert.subject);
                    }
                })
            });
            if let Err(error) = waited {
                eprintln!("kitman-desktop: could not show a notification: {error}");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use notify_rust::CloseReason;

    use super::*;

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    #[test]
    fn a_body_others_wrote_reaches_the_daemon_as_text() {
        let body = notification("Task", r#"<a href="https://example.com">A & B</a>"#).body;
        assert_eq!(body, r#"&lt;a href="https://example.com"&gt;A &amp; B&lt;/a&gt;"#);
    }

    #[test]
    fn a_click_on_the_body_or_the_button_opens_the_item() {
        assert!(opens_item(&NotificationResponse::Default));
        assert!(opens_item(&NotificationResponse::Action("default".into())));
        assert!(!opens_item(&NotificationResponse::Closed(CloseReason::Dismissed)));
        assert!(!opens_item(&NotificationResponse::Closed(CloseReason::Expired)));
    }
}
