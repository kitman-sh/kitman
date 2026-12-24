//! The public Kitman API calls the app makes, the same contract the CLI uses.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::config::Connection;
use crate::session::Credentials;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Subject {
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: String,
    pub kind: String,
    pub subject: Subject,
    pub title: String,
    pub body: String,
    pub link: String,
    pub created_at: String,
    #[serde(default)]
    pub read_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub subject: Subject,
    #[serde(default)]
    pub action: Option<String>,
    pub unread: u32,
    pub latest_at: String,
    pub notifications: Vec<Notification>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct InboxCounts {
    pub items: u32,
    pub unread: u32,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub run_id: String,
    pub prompt: String,
    pub status: String,
    #[serde(default)]
    pub options: Option<Vec<String>>,
    #[serde(default)]
    pub free_text: Option<bool>,
    #[serde(default)]
    pub recommended: Option<String>,
    #[serde(default)]
    pub recommendation_reason: Option<String>,
    #[serde(default)]
    pub split: Option<Box<QuestionSplit>>,
    /// Set for a Question that takes JSON its schema decodes.
    #[serde(default)]
    pub answer_schema: Option<serde_json::Value>,
    /// Set for a Question asked in the decision schema, which has none of the option fields above.
    #[serde(default)]
    pub decision: Option<Box<Decision>>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Decision {
    #[serde(default)]
    pub options: Vec<DecisionOption>,
    pub recommendation: DecisionRecommendation,
}

/// An option of a decision, answered by its id.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DecisionOption {
    pub id: String,
    pub label: String,
    pub consequence: String,
}

/// Recommends an option, a value its answer schema decodes, or, with neither, nothing.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DecisionRecommendation {
    #[serde(default)]
    pub option: Option<String>,
    #[serde(default)]
    pub value: Option<serde_json::Value>,
    pub why: String,
}

/// The split of a Run's Task that answering `Split` approves, as Kitman recorded it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionSplit {
    pub task_id: String,
    pub entries: Vec<SplitEntry>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SplitEntry {
    pub title: String,
    pub promise: String,
    pub criteria: Vec<String>,
}

impl Question {
    pub fn is_open(&self) -> bool {
        self.status == "open"
    }
}

/// How every surface shows a Run (ADR-0072): its state and what now.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RunDisplay {
    pub state: String,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunHeader {
    pub loop_title: String,
}

/// The part of `GET /runs/:id/overview` the window shows.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RunOverview {
    pub header: RunHeader,
    pub display: RunDisplay,
}

/// One of the person's web-push devices, as `GET /me/push` gives it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PushDevice {
    pub enabled: bool,
    pub events: Vec<String>,
}

#[derive(Deserialize)]
struct PushSettings {
    devices: Vec<PushDevice>,
}

#[derive(Deserialize)]
struct Items<T> {
    items: Vec<T>,
}

#[derive(Debug)]
pub struct ApiError(pub String);

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<ureq::Error> for ApiError {
    fn from(error: ureq::Error) -> Self {
        ApiError(error.to_string())
    }
}

/// What the app needs from Kitman; the Inbox loop and the UI depend on this, not on HTTP.
pub trait KitmanApi {
    fn inbox(&self) -> Result<Vec<InboxItem>, ApiError>;
    fn push_devices(&self) -> Result<Vec<PushDevice>, ApiError>;
    fn mark_read(&self, subjects: &[Subject]) -> Result<InboxCounts, ApiError>;
    fn mark_done(&self, subjects: &[Subject]) -> Result<InboxCounts, ApiError>;
    fn run_questions(&self, run_id: &str) -> Result<Vec<Question>, ApiError>;
    fn run_overview(&self, run_id: &str) -> Result<RunOverview, ApiError>;
    fn answer(&self, question: &Question, value: &str, attempt: &AnswerAttempt) -> Result<Question, ApiError>;
}

/// One person's attempt to answer a Question. The server takes a repeated key as the same answer, so keep one
/// attempt for the retries of a single submit and make a new one for each submit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnswerAttempt(String);

impl AnswerAttempt {
    pub fn new() -> Self {
        AnswerAttempt(format!("desktop:{}", uuid::Uuid::new_v4()))
    }

    pub fn key(&self) -> &str {
        &self.0
    }
}

impl Default for AnswerAttempt {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone)]
pub struct HttpApi {
    connection: Connection,
    credentials: Arc<dyn Credentials>,
    agent: ureq::Agent,
}

fn segment(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

type Response = ureq::http::Response<ureq::Body>;

impl HttpApi {
    pub fn new(connection: Connection, credentials: Arc<dyn Credentials>) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(std::time::Duration::from_secs(30)))
            .build()
            .new_agent();
        HttpApi {
            connection,
            credentials,
            agent,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}/v1{path}", self.connection.api_url)
    }

    fn workspace(&self) -> String {
        format!("/workspaces/{}", segment(&self.connection.workspace_id))
    }

    /// Sends with the current token, and once more with a renewed one if the API refuses it.
    fn authorized<T: DeserializeOwned>(
        &self,
        send: impl Fn(&str) -> Result<Response, ureq::Error>,
    ) -> Result<T, ApiError> {
        let token = self.credentials.access_token()?;
        let sent = match send(&format!("Bearer {token}")) {
            Err(ureq::Error::StatusCode(401)) => send(&format!("Bearer {}", self.credentials.renew(&token)?)),
            sent => sent,
        };
        Ok(sent?.body_mut().read_json()?)
    }

    fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, ApiError> {
        let url = self.url(path);
        self.authorized(|bearer| self.agent.get(&url).header("authorization", bearer).call())
    }

    fn post<T: DeserializeOwned>(&self, path: &str, body: serde_json::Value) -> Result<T, ApiError> {
        let url = self.url(path);
        self.authorized(|bearer| self.agent.post(&url).header("authorization", bearer).send_json(&body))
    }
}

impl KitmanApi for HttpApi {
    fn inbox(&self) -> Result<Vec<InboxItem>, ApiError> {
        Ok(self
            .get::<Items<InboxItem>>(&format!("{}/inbox", self.workspace()))?
            .items)
    }

    fn push_devices(&self) -> Result<Vec<PushDevice>, ApiError> {
        Ok(self.get::<PushSettings>("/me/push")?.devices)
    }

    fn mark_read(&self, subjects: &[Subject]) -> Result<InboxCounts, ApiError> {
        self.post(
            &format!("{}/inbox/read", self.workspace()),
            serde_json::json!({ "subjects": subjects }),
        )
    }

    fn mark_done(&self, subjects: &[Subject]) -> Result<InboxCounts, ApiError> {
        self.post(
            &format!("{}/inbox/done", self.workspace()),
            serde_json::json!({ "subjects": subjects }),
        )
    }

    fn run_questions(&self, run_id: &str) -> Result<Vec<Question>, ApiError> {
        Ok(self
            .get::<Items<Question>>(&format!("/runs/{}/questions", segment(run_id)))?
            .items)
    }

    fn run_overview(&self, run_id: &str) -> Result<RunOverview, ApiError> {
        self.get(&format!("/runs/{}/overview", segment(run_id)))
    }

    fn answer(&self, question: &Question, value: &str, attempt: &AnswerAttempt) -> Result<Question, ApiError> {
        self.post(
            &format!(
                "/runs/{}/questions/{}/answer",
                segment(&question.run_id),
                segment(&question.id)
            ),
            serde_json::json!({ "value": value, "idempotencyKey": attempt.key() }),
        )
    }
}
