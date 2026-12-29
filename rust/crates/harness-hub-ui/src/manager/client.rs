//! Talks to the manager server on 127.0.0.1 from one thread, with tokio and reqwest.

use super::process::Ready;
use serde_json::Value;
use std::sync::Arc;
use std::sync::mpsc::Receiver;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

pub(crate) const MAX_REQUEST_BYTES: usize = 2048;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const QUICK_TIMEOUT: Duration = Duration::from_secs(30);
const ACTION_TIMEOUT: Duration = Duration::from_secs(41 * 60);
const SETUP_TIMEOUT: Duration = Duration::from_secs(81 * 60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
pub(crate) const HIDDEN_KEY: &str = "[hidden]";

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Reply {
    pub(crate) status: u16,
    pub(crate) body: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Call {
    pub(crate) id: u64,
    pub(crate) payload: Value,
}

/// The answer to the call with this id, or a sentence that says why there is none.
pub(crate) type Answer = (u64, Result<Reply, String>);

pub(crate) struct ClientHandle {
    commands: UnboundedSender<Call>,
    pub(crate) events: Receiver<Answer>,
}

impl ClientHandle {
    pub(crate) fn send(&self, call: Call) {
        let _ = self.commands.send(call);
    }
}

pub(crate) fn start(
    ready: &Ready,
    wake: Arc<dyn Fn() + Send + Sync>,
) -> std::io::Result<ClientHandle> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(std::io::Error::other)?;
    let ready = Arc::new(ready.clone());
    let (events_tx, events_rx) = std::sync::mpsc::channel();
    let (commands_tx, mut commands_rx) = tokio::sync::mpsc::unbounded_channel::<Call>();
    std::thread::Builder::new()
        .name("agent-hub-manager-client".to_string())
        .spawn(move || {
            runtime.block_on(async move {
                while let Some(call) = commands_rx.recv().await {
                    let (client, ready) = (client.clone(), Arc::clone(&ready));
                    let (events_tx, wake) = (events_tx.clone(), Arc::clone(&wake));
                    tokio::spawn(async move {
                        let result = send_call(&client, &ready, &call.payload).await;
                        let result = redact_answer(result, &ready.key);
                        if events_tx.send((call.id, result)).is_ok() {
                            wake();
                        }
                    });
                }
            });
        })?;
    Ok(ClientHandle {
        commands: commands_tx,
        events: events_rx,
    })
}

pub(crate) fn timeout_for(payload: &Value) -> Duration {
    match payload.get("action").and_then(Value::as_str).unwrap_or("") {
        "setup" => SETUP_TIMEOUT,
        "doctor" | "check" | "update" | "install" | "repair" | "cleanup" | "rollback"
        | "uninstall" | "rea" => ACTION_TIMEOUT,
        _ => QUICK_TIMEOUT,
    }
}

/// Remove the run key from anything a server answer or transport error can carry.
pub(crate) fn redact_answer(answer: Result<Reply, String>, key: &str) -> Result<Reply, String> {
    answer
        .map(|mut reply| {
            if let Some(body) = reply.body.take()
                && let Ok(text) = serde_json::to_string(&body)
            {
                reply.body = serde_json::from_str(&redact_text(text, key)).ok();
            }
            reply
        })
        .map_err(|message| redact_text(message, key))
}

fn redact_text(text: String, key: &str) -> String {
    if key.is_empty() {
        text
    } else {
        text.replace(key, HIDDEN_KEY)
    }
}

fn transport_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "The manager took too long to answer."
    } else {
        "Could not reach the manager."
    }
    .to_string()
}

async fn send_call(
    client: &reqwest::Client,
    Ready { origin, key }: &Ready,
    payload: &Value,
) -> Result<Reply, String> {
    let body =
        serde_json::to_vec(payload).map_err(|_| "Could not send the request.".to_string())?;
    if body.len() > MAX_REQUEST_BYTES {
        return Err("The request is too large.".to_string());
    }
    let response = client
        .post(format!("{origin}/run"))
        .header(reqwest::header::ORIGIN, origin)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .timeout(timeout_for(payload))
        .send()
        .await
        .map_err(transport_error)?;
    let status = response.status().as_u16();
    let bytes = read_bounded(response).await?;
    let body = (!bytes.is_empty())
        .then(|| serde_json::from_slice::<Value>(&bytes).ok())
        .flatten();
    Ok(Reply { status, body })
}

async fn read_bounded(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
    {
        return Err("The manager sent an answer that is too large.".to_string());
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                    return Err("The manager sent an answer that is too large.".to_string());
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => return Ok(body),
            Err(error) => return Err(transport_error(error)),
        }
    }
}
