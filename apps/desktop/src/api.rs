//! The public Kitman API calls the app makes, the same contract the CLI uses.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::config::Connection;
use crate::session::Credentials;

/// A DecisionRef (`packages/core/src/decision-ref.ts`): `"question"` or `"proposal"` and its id.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Subject {
    #[serde(rename = "ref")]
    pub ref_kind: String,
    pub id: String,
}

impl Subject {
    pub fn question(id: impl Into<String>) -> Self {
        Self {
            ref_kind: "question".into(),
            id: id.into(),
        }
    }

    pub fn proposal(id: impl Into<String>) -> Self {
        Self {
            ref_kind: "proposal".into(),
            id: id.into(),
        }
    }

    pub fn is_question(&self) -> bool {
        self.ref_kind == "question"
    }
}

/// A Mission referenced by id and name on a Decision Inbox row.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct MissionRef {
    pub id: String,
    pub name: String,
}

/// Who asked the decision: the asking Run, its Loop, and/or the Agent that asked.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskedBy {
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default, rename = "loop")]
    pub loop_name: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
}

/// One row from `GET /workspaces/:workspaceId/decision-inbox/needs-you`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionInboxRow {
    #[serde(rename = "ref")]
    pub ref_kind: String,
    pub id: String,
    pub title: String,
    pub ask: String,
    #[serde(default)]
    pub mission: Option<MissionRef>,
    #[serde(default)]
    pub kind: Option<String>,
    pub held_count: u32,
    pub asked_at: String,
    #[serde(default)]
    pub asked_by: AskedBy,
}

impl DecisionInboxRow {
    pub fn subject(&self) -> Subject {
        Subject {
            ref_kind: self.ref_kind.clone(),
            id: self.id.clone(),
        }
    }

    pub fn mission_name(&self) -> Option<&str> {
        self.mission.as_ref().map(|mission| mission.name.as_str())
    }

    pub fn run_id(&self) -> Option<&str> {
        self.asked_by.run_id.as_deref()
    }
}

/// The part of `GET /workspaces/:workspaceId/decision-inbox/needs-you` the app reads.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionInboxNeedsYou {
    pub items: Vec<DecisionInboxRow>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

/// `GET /workspaces/:workspaceId/decision-inbox/count`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct DecisionInboxCount {
    pub count: u32,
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

/// What the app needs from Kitman; the Decision Inbox loop and the UI depend on this, not on HTTP.
pub trait KitmanApi {
    fn needs_you(&self) -> Result<Vec<DecisionInboxRow>, ApiError>;
    fn needs_you_count(&self) -> Result<u32, ApiError>;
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

/// Percent-encodes one URL path or query component.
pub fn url_segment(value: &str) -> String {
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
        format!("/workspaces/{}", url_segment(&self.connection.workspace_id))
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
    fn needs_you(&self) -> Result<Vec<DecisionInboxRow>, ApiError> {
        let base = format!("{}/decision-inbox/needs-you", self.workspace());
        let mut all = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors = std::collections::HashSet::new();
        loop {
            let path = match &cursor {
                Some(cursor) => format!("{base}?cursor={}", url_segment(cursor)),
                None => base.clone(),
            };
            let page: DecisionInboxNeedsYou = self.get(&path)?;
            all.extend(page.items);
            match page.next_cursor {
                Some(next) if seen_cursors.insert(next.clone()) => cursor = Some(next),
                _ => return Ok(all),
            }
        }
    }

    fn needs_you_count(&self) -> Result<u32, ApiError> {
        Ok(self
            .get::<DecisionInboxCount>(&format!("{}/decision-inbox/count", self.workspace()))?
            .count)
    }

    fn run_questions(&self, run_id: &str) -> Result<Vec<Question>, ApiError> {
        Ok(self
            .get::<Items<Question>>(&format!("/runs/{}/questions", url_segment(run_id)))?
            .items)
    }

    fn run_overview(&self, run_id: &str) -> Result<RunOverview, ApiError> {
        self.get(&format!("/runs/{}/overview", url_segment(run_id)))
    }

    fn answer(&self, question: &Question, value: &str, attempt: &AnswerAttempt) -> Result<Question, ApiError> {
        self.post(
            &format!(
                "/runs/{}/questions/{}/answer",
                url_segment(&question.run_id),
                url_segment(&question.id)
            ),
            serde_json::json!({ "value": value, "idempotencyKey": attempt.key() }),
        )
    }
}
