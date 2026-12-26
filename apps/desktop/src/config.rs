//! Reads the Kitman CLI's own config and session, so the app signs in as `kitman login` did.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;

const DEFAULT_API_URL: &str = "https://api.kitman.sh";

/// The web app that goes with `DEFAULT_API_URL`.
const DEFAULT_WEB_URL: &str = "https://kitman.sh/app";

/// The API's `KITMAN_WEB_URL` default (apps/api/src/infra/config.ts).
const LOCAL_WEB_URL: &str = "http://localhost:3010";

/// Where the app talks to. The access token is read from `auth_path` on each call, so a session the CLI renews is
/// picked up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connection {
    pub api_url: String,
    pub workspace_id: String,
    pub auth_path: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ConfigError {
    NoWorkspace,
    NotSignedIn { api_url: String },
    NoWebUrl { api_url: String },
    Unreadable(String),
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConfigError::NoWorkspace => write!(f, "No Workspace chosen. Run `kitman init` first."),
            ConfigError::NotSignedIn { api_url } if api_url == DEFAULT_API_URL => write!(
                f,
                "Not signed in. The hosted Kitman isn't open yet: run your own, then `kitman login --api-url <its API's address>`."
            ),
            ConfigError::NotSignedIn { api_url } => {
                write!(f, "Not signed in to {api_url}. Run `kitman login` first.")
            }
            ConfigError::NoWebUrl { api_url } => write!(
                f,
                "Set KITMAN_WEB_URL to the Kitman web app that goes with {api_url}, so items open there."
            ),
            ConfigError::Unreadable(why) => write!(f, "Cannot read the Kitman config: {why}"),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CliConfig {
    api_url: Option<String>,
    active_workspace_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    access_token: String,
}

#[derive(Deserialize, Default)]
struct AuthStore {
    #[serde(default)]
    sessions: std::collections::HashMap<String, StoredSession>,
}

/// `$XDG_CONFIG_HOME/kitman`, else `~/.config/kitman`, as the CLI uses.
pub fn kitman_config_dir() -> Option<PathBuf> {
    if let Some(xdg) = env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(xdg).join("kitman"));
    }
    let home = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".config").join("kitman"))
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> Result<T, ConfigError> {
    match fs::read_to_string(path) {
        Ok(text) => {
            serde_json::from_str(&text).map_err(|error| ConfigError::Unreadable(format!("{}: {error}", path.display())))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(ConfigError::Unreadable(format!("{}: {error}", path.display()))),
    }
}

fn normalize_api_url(api_url: &str) -> String {
    api_url.trim_end_matches('/').to_string()
}

/// The access token `auth.json` keeps for `api_url` now.
pub fn read_access_token(auth_path: &Path, api_url: &str) -> Result<String, ConfigError> {
    let auth: AuthStore = read_json(auth_path)?;
    auth.sessions
        .get(api_url)
        .map(|session| session.access_token.clone())
        .ok_or_else(|| ConfigError::NotSignedIn {
            api_url: api_url.to_string(),
        })
}

/// The CLI's connection: `KITMAN_API_URL` over `config.json`, and a session in `auth.json` for that API.
pub fn load_connection(dir: &Path, api_url_from_env: Option<String>) -> Result<Connection, ConfigError> {
    let config: CliConfig = read_json(&dir.join("config.json"))?;
    let api_url = normalize_api_url(
        &api_url_from_env
            .or(config.api_url)
            .unwrap_or_else(|| DEFAULT_API_URL.to_string()),
    );
    let auth_path = dir.join("auth.json");
    read_access_token(&auth_path, &api_url)?;
    let workspace_id = config.active_workspace_id.ok_or(ConfigError::NoWorkspace)?;

    Ok(Connection {
        api_url,
        workspace_id,
        auth_path,
    })
}

fn is_local(api_url: &str) -> bool {
    let authority = api_url.split("://").nth(1).unwrap_or(api_url);
    let host = authority.split(['/', ':']).next().unwrap_or_default();
    matches!(host, "localhost" | "127.0.0.1")
}

/// The web app items open in: `KITMAN_WEB_URL`, else the one that goes with the hosted API or a local one. Nothing the
/// API or CLI config publishes names it, so any other API needs `KITMAN_WEB_URL`.
pub fn web_url(api_url: &str, web_url_from_env: Option<String>) -> Result<String, ConfigError> {
    match web_url_from_env.filter(|url| !url.trim().is_empty()) {
        Some(url) => Ok(normalize_api_url(url.trim())),
        None if api_url == DEFAULT_API_URL => Ok(DEFAULT_WEB_URL.to_string()),
        None if is_local(api_url) => Ok(LOCAL_WEB_URL.to_string()),
        None => Err(ConfigError::NoWebUrl {
            api_url: api_url.to_string(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    fn dir_with(config: &str, auth: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "kitman-desktop-config-{}-{}",
            std::process::id(),
            next_suffix()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("config.json"), config).unwrap();
        fs::write(dir.join("auth.json"), auth).unwrap();
        dir
    }

    /// Tests run at once and can start at the same clock reading, so a counter tells their folders apart.
    fn next_suffix() -> usize {
        static FOLDERS: AtomicUsize = AtomicUsize::new(0);
        FOLDERS.fetch_add(1, Ordering::Relaxed)
    }

    #[test]
    fn takes_the_session_for_the_configured_api() {
        let dir = dir_with(
            r#"{"apiUrl":"https://kitman.example/","activeWorkspaceId":"ws_1"}"#,
            r#"{"sessions":{"https://kitman.example":{"accessToken":"tok"}}}"#,
        );
        assert_eq!(
            load_connection(&dir, None),
            Ok(Connection {
                api_url: "https://kitman.example".into(),
                workspace_id: "ws_1".into(),
                auth_path: dir.join("auth.json"),
            })
        );
        assert_eq!(
            read_access_token(&dir.join("auth.json"), "https://kitman.example"),
            Ok("tok".into())
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_environment_overrides_the_config() {
        let dir = dir_with(
            r#"{"apiUrl":"https://kitman.example","activeWorkspaceId":"ws_1"}"#,
            r#"{"sessions":{"http://localhost:3000":{"accessToken":"local"}}}"#,
        );
        let connection = load_connection(&dir, Some("http://localhost:3000/".into())).unwrap();
        assert_eq!(connection.api_url, "http://localhost:3000");
        assert_eq!(
            read_access_token(&connection.auth_path, &connection.api_url),
            Ok("local".into())
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn says_to_sign_in_without_a_session() {
        let dir = dir_with(r#"{"activeWorkspaceId":"ws_1"}"#, r#"{"sessions":{}}"#);
        assert_eq!(
            load_connection(&dir, None),
            Err(ConfigError::NotSignedIn {
                api_url: DEFAULT_API_URL.into()
            })
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn says_how_to_name_your_own_kitman_until_the_hosted_one_opens() {
        let dir = dir_with("{}", "{}");
        let error = load_connection(&dir, None).unwrap_err().to_string();
        assert!(error.contains("isn't open yet"), "{error}");
        assert!(error.contains("--api-url"), "{error}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_web_url_comes_from_the_environment_or_a_known_api() {
        assert_eq!(
            web_url("https://api.kitman.sh", Some("https://kitman.example/app/".into())),
            Ok("https://kitman.example/app".into())
        );
        assert_eq!(
            web_url("http://localhost:3000", None),
            Ok("http://localhost:3010".into())
        );
        assert_eq!(
            web_url("https://api.kitman.sh", None),
            Ok("https://kitman.sh/app".into())
        );
        assert_eq!(
            web_url("https://api.kitman.example", None),
            Err(ConfigError::NoWebUrl {
                api_url: "https://api.kitman.example".into()
            })
        );
    }
}
