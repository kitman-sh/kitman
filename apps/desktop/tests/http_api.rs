use std::sync::{mpsc, Arc, Mutex};
use std::thread;

use kitman_desktop::api::{AnswerAttempt, ApiError, HttpApi, KitmanApi, PushDevice, Subject};
use kitman_desktop::config::Connection;
use kitman_desktop::session::Credentials;

struct Seen {
    method: String,
    url: String,
    authorization: String,
    body: serde_json::Value,
}

/// Answers each request with the next reply, `(status, body)`, and reports what it received.
fn stub_with(replies: Vec<(u16, String)>) -> (String, mpsc::Receiver<Seen>) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr().to_ip().unwrap());
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        for (status, reply) in replies {
            let mut request = server.recv().unwrap();
            let mut body = String::new();
            request.as_reader().read_to_string(&mut body).unwrap();
            let authorization = request
                .headers()
                .iter()
                .find(|h| h.field.equiv("authorization"))
                .map(|h| h.value.to_string())
                .unwrap_or_default();
            sender
                .send(Seen {
                    method: request.method().to_string(),
                    url: request.url().into(),
                    authorization,
                    body: serde_json::from_str(&body).unwrap_or(serde_json::Value::Null),
                })
                .unwrap();
            let header = tiny_http::Header::from_bytes("content-type", "application/json").unwrap();
            request
                .respond(
                    tiny_http::Response::from_string(reply)
                        .with_status_code(status)
                        .with_header(header),
                )
                .unwrap();
        }
    });
    (url, receiver)
}

fn stub(replies: Vec<String>) -> (String, mpsc::Receiver<Seen>) {
    stub_with(replies.into_iter().map(|reply| (200, reply)).collect())
}

/// Hands out `tok`, and `renewed` once asked to renew it.
#[derive(Default)]
struct Tokens {
    renewed: Mutex<bool>,
}

impl Credentials for Tokens {
    fn access_token(&self) -> Result<String, ApiError> {
        Ok(if *self.renewed.lock().unwrap() {
            "renewed"
        } else {
            "tok"
        }
        .into())
    }
    fn renew(&self, stale: &str) -> Result<String, ApiError> {
        assert_eq!(stale, "tok");
        *self.renewed.lock().unwrap() = true;
        self.access_token()
    }
}

fn api(url: String) -> HttpApi {
    // The stub is local, so the Runner's proxy must not carry these requests.
    std::env::set_var("NO_PROXY", "127.0.0.1");
    HttpApi::new(
        Connection {
            api_url: url,
            workspace_id: "ws 1".into(),
            auth_path: "unused".into(),
        },
        Arc::new(Tokens::default()),
    )
}

const INBOX: &str = r#"{"items":[{"subject":{"kind":"run","id":"run_1"},"action":"answer","unread":1,
  "latestAt":"2026-11-08T10:00:00.000Z","notifications":[{"id":"n1","workspaceId":"ws_1","recipientUserId":"u1",
  "kind":"question_waiting","subject":{"kind":"run","id":"run_1"},"payload":{"cause":"provider"},
  "title":"Build is waiting on your answer","body":"The Question \"provider\" is open.","link":"/runs/run_1",
  "createdAt":"2026-11-08T10:00:00.000Z"}]}]}"#;

const QUESTION: &str = r#"{"id":"q 1","workspaceId":"ws_1","runId":"run_1","stepKey":"provider","waitId":"w1",
  "prompt":"Which provider?","options":["Okta","Entra ID"],"recommended":"Okta","recommendationReason":"In use.",
  "responderPolicy":"run_requester","status":"open","createdAt":"2026-11-08T10:00:00.000Z",
  "updatedAt":"2026-11-08T10:00:00.000Z"}"#;

#[test]
fn reads_the_inbox_and_marks_an_item_read_and_done() {
    let (url, seen) = stub(vec![
        INBOX.into(),
        r#"{"items":1,"unread":0}"#.into(),
        r#"{"items":0,"unread":0}"#.into(),
    ]);
    let api = api(url);

    let items = api.inbox().unwrap();
    assert_eq!(items[0].notifications[0].title, "Build is waiting on your answer");
    let request = seen.recv().unwrap();
    assert_eq!(
        (request.method.as_str(), request.url.as_str()),
        ("GET", "/v1/workspaces/ws%201/inbox")
    );
    assert_eq!(request.authorization, "Bearer tok");

    let subject = Subject {
        kind: "run".into(),
        id: "run_1".into(),
    };
    assert_eq!(api.mark_read(std::slice::from_ref(&subject)).unwrap().unread, 0);
    let request = seen.recv().unwrap();
    assert_eq!(
        (request.method.as_str(), request.url.as_str()),
        ("POST", "/v1/workspaces/ws%201/inbox/read")
    );
    assert_eq!(
        request.body,
        serde_json::json!({ "subjects": [{ "kind": "run", "id": "run_1" }] })
    );

    assert_eq!(api.mark_done(&[subject]).unwrap().items, 0);
    assert_eq!(seen.recv().unwrap().url, "/v1/workspaces/ws%201/inbox/done");
}

#[test]
fn each_answer_attempt_has_its_own_key() {
    let answered = QUESTION.replace(r#""status":"open""#, r#""status":"answered""#);
    let (url, seen) = stub(vec![
        format!(r#"{{"items":[{QUESTION}]}}"#),
        answered.clone(),
        answered.clone(),
        answered,
    ]);
    let api = api(url);

    let questions = api.run_questions("run_1").unwrap();
    assert_eq!(seen.recv().unwrap().url, "/v1/runs/run_1/questions");
    assert_eq!(questions[0].recommended.as_deref(), Some("Okta"));

    let attempt = AnswerAttempt::new();
    assert_eq!(api.answer(&questions[0], "Okta", &attempt).unwrap().status, "answered");
    let request = seen.recv().unwrap();
    assert_eq!(request.url, "/v1/runs/run_1/questions/q%201/answer");
    assert_eq!(
        request.body,
        serde_json::json!({ "value": "Okta", "idempotencyKey": attempt.key() })
    );

    api.answer(&questions[0], "Okta", &attempt).unwrap();
    assert_eq!(
        seen.recv().unwrap().body["idempotencyKey"],
        attempt.key(),
        "a retry of the same submit"
    );
    api.answer(&questions[0], "Entra ID", &AnswerAttempt::new()).unwrap();
    assert_ne!(
        seen.recv().unwrap().body["idempotencyKey"],
        attempt.key(),
        "another submit, by this person or someone else"
    );
}

#[test]
fn renews_a_refused_token_and_sends_again() {
    let (url, seen) = stub_with(vec![
        (401, r#"{"error":{"code":"UNAUTHORIZED"}}"#.into()),
        (200, INBOX.into()),
        (200, r#"{"items":1,"unread":0}"#.into()),
    ]);
    let api = api(url);

    assert_eq!(api.inbox().unwrap().len(), 1);
    assert_eq!(seen.recv().unwrap().authorization, "Bearer tok");
    assert_eq!(seen.recv().unwrap().authorization, "Bearer renewed");

    api.mark_read(&[Subject {
        kind: "run".into(),
        id: "run_1".into(),
    }])
    .unwrap();
    assert_eq!(seen.recv().unwrap().authorization, "Bearer renewed");
}

#[test]
fn reads_the_push_devices() {
    let (url, seen) = stub(vec![
        r#"{"publicKey":"k","devices":[{"id":"d1","label":"Phone","enabled":true,"events":["question_asked","run_done"],
          "endpointHash":"h","createdAt":"2026-11-08T10:00:00.000Z"}]}"#
            .into(),
    ]);
    assert_eq!(
        api(url).push_devices().unwrap(),
        vec![PushDevice {
            enabled: true,
            events: vec!["question_asked".into(), "run_done".into()]
        }]
    );
    assert_eq!(seen.recv().unwrap().url, "/v1/me/push");
}

#[test]
fn reads_a_runs_status() {
    let (url, seen) = stub(vec![r#"{"run":{"id":"run 1"},"header":{"loopTitle":"Build"},
      "display":{"state":"needs_you","retried":false,"summary":"Which provider?"},"graph":{"columns":[],"needs":[]}}"#
        .into()]);
    let overview = api(url).run_overview("run 1").unwrap();
    assert_eq!(seen.recv().unwrap().url, "/v1/runs/run%201/overview");
    assert_eq!(overview.header.loop_title, "Build");
    assert_eq!(overview.display.state, "needs_you");
    assert_eq!(overview.display.summary.as_deref(), Some("Which provider?"));
}

#[test]
fn reads_the_split_a_question_records() {
    let question = r#"{"id":"q 1","runId":"run_1","prompt":"Split?","status":"open","options":["Split","Build it whole"],
      "split":{"taskId":"task_1","entries":[{"title":"Audit","promise":"It logs.","criteria":["One.\nTwo."]}]}}"#;
    let (url, _seen) = stub(vec![format!(r#"{{"items":[{question}]}}"#)]);
    let questions = api(url).run_questions("run_1").unwrap();
    let split = questions[0].split.as_deref().unwrap();
    assert_eq!(split.task_id, "task_1");
    assert_eq!(split.entries[0].title, "Audit");
    assert_eq!(split.entries[0].promise, "It logs.");
    assert_eq!(split.entries[0].criteria, ["One.\nTwo."]);
}
