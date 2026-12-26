//! The CLI's login, kept current. Refresh tokens are single-use and the CLI rotates them under its own lock, so the
//! app never refreshes one itself: it rereads `auth.json`, and when the token there is spent it has the CLI renew it.

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;

use crate::api::ApiError;
use crate::config::{read_access_token, Connection};

pub trait Credentials: Send + Sync {
    fn access_token(&self) -> Result<String, ApiError>;
    /// A token other than `stale`, which the API refused, or an error when the login cannot be renewed.
    fn renew(&self, stale: &str) -> Result<String, ApiError>;
}

pub struct CliSession {
    api_url: String,
    auth_path: PathBuf,
    cli: OsString,
    renewing: Mutex<()>,
}

impl CliSession {
    /// `cli` is the `kitman` command; `kitman whoami` renews a session that needs it and stores it.
    pub fn new(connection: &Connection, cli: OsString) -> Self {
        CliSession {
            api_url: connection.api_url.clone(),
            auth_path: connection.auth_path.clone(),
            cli,
            renewing: Mutex::new(()),
        }
    }

    fn signed_out(&self) -> ApiError {
        ApiError(format!("Signed out of {}. Run `kitman login`.", self.api_url))
    }
}

impl Credentials for CliSession {
    fn access_token(&self) -> Result<String, ApiError> {
        read_access_token(&self.auth_path, &self.api_url).map_err(|error| ApiError(error.to_string()))
    }

    fn renew(&self, stale: &str) -> Result<String, ApiError> {
        let _one_at_a_time = self.renewing.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let current = self.access_token()?;
        if current != stale {
            return Ok(current);
        }
        let renewed = Command::new(&self.cli)
            .arg("whoami")
            .env("KITMAN_API_URL", &self.api_url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        match renewed {
            Ok(status) if status.success() => {}
            Ok(_) => return Err(self.signed_out()),
            Err(error) => {
                return Err(ApiError(format!(
                    "Cannot run `{} whoami` to renew the session: {error}. Set KITMAN_CLI to the kitman command.",
                    self.cli.to_string_lossy()
                )))
            }
        }
        let current = self.access_token()?;
        if current == stale {
            return Err(self.signed_out());
        }
        Ok(current)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// A session whose `kitman` runs `script`, with `$AUTH` set to the auth store's path.
    fn session_with(script: &str) -> (CliSession, PathBuf) {
        // Tests run at once and can start at the same clock reading, so a counter tells their folders apart.
        static SESSIONS: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "kitman-desktop-session-{}-{}",
            std::process::id(),
            SESSIONS.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let auth_path = dir.join("auth.json");
        fs::write(
            &auth_path,
            r#"{"sessions":{"https://kitman.example":{"accessToken":"old"}}}"#,
        )
        .unwrap();
        let cli = dir.join("kitman");
        // Another process writes the script: a test starting a process while this one held the script open for writing
        // would pass that handle on, and running the script would then fail with "Text file busy".
        let written = Command::new("sh")
            .args(["-c", r#"printf '%s\n' "$1" > "$0""#])
            .arg(&cli)
            .arg(format!("#!/bin/sh\nAUTH='{}'\n{script}", auth_path.display()))
            .status()
            .unwrap();
        assert!(written.success());
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
        let connection = Connection {
            api_url: "https://kitman.example".into(),
            workspace_id: "ws_1".into(),
            auth_path,
        };
        (CliSession::new(&connection, cli.into_os_string()), dir)
    }

    #[test]
    fn renews_a_spent_token_through_the_cli() {
        let (session, dir) = session_with(
            r#"test "$1" = whoami && test "$KITMAN_API_URL" = https://kitman.example && echo '{"sessions":{"https://kitman.example":{"accessToken":"new"}}}' > "$AUTH""#,
        );
        assert_eq!(session.access_token().unwrap(), "old");
        assert_eq!(session.renew("old").unwrap(), "new");
        assert_eq!(session.access_token().unwrap(), "new");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn takes_a_token_the_cli_already_renewed() {
        let (session, dir) = session_with("exit 1");
        assert_eq!(session.renew("older").unwrap(), "old");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn names_the_command_when_it_cannot_run() {
        let (mut session, dir) = session_with("exit 0");
        session.cli = dir.join("missing").into_os_string();
        let error = session.renew("old").unwrap_err().0;
        assert!(
            error.starts_with(&format!("Cannot run `{}/missing whoami`", dir.display())),
            "{error}"
        );
        assert!(error.ends_with("Set KITMAN_CLI to the kitman command."), "{error}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn says_to_sign_in_when_the_login_cannot_be_renewed() {
        let (session, dir) = session_with("exit 0");
        assert_eq!(
            session.renew("old").unwrap_err().0,
            "Signed out of https://kitman.example. Run `kitman login`."
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
