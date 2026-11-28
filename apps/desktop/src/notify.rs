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

pub trait Notifier {
    /// Shows `alert` and calls `on_open` with its subject if the person clicks it.
    fn show(&self, alert: &Alert, on_open: Box<dyn FnOnce(Subject) + Send>);
}

pub struct OsNotifier;

/// Shows `message` with nothing to open, such as that the app is signed out.
pub fn show_problem(message: &str) {
    if let Err(error) = notify_rust::Notification::new()
        .appname("Kitman")
        .summary("Kitman cannot read your Inbox")
        .body(message)
        .show()
    {
        eprintln!("kitman-desktop: could not show a notification: {error}");
    }
}

impl Notifier for OsNotifier {
    fn show(&self, alert: &Alert, on_open: Box<dyn FnOnce(Subject) + Send>) {
        let alert = alert.clone();
        // Waiting for the click blocks, so each notification waits on its own thread.
        std::thread::spawn(move || {
            let shown = notify_rust::Notification::new()
                .appname("Kitman")
                .summary(&alert.title)
                .body(&alert.body)
                .action("default", "Open")
                .show();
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

    #[test]
    fn a_click_on_the_body_or_the_button_opens_the_item() {
        assert!(opens_item(&NotificationResponse::Default));
        assert!(opens_item(&NotificationResponse::Action("default".into())));
        assert!(!opens_item(&NotificationResponse::Closed(CloseReason::Dismissed)));
        assert!(!opens_item(&NotificationResponse::Closed(CloseReason::Expired)));
    }
}
