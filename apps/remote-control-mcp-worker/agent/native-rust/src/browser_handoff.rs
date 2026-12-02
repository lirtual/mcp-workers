//! Fixed Ubuntu Session browser control. Only the verified, already owned
//! Chromium instance is reachable. CDP events and input never enter receipts.
use crate::session::{ExecutionLease, ExecutionResponse};
use crate::session_browser::Browser;
use base64::Engine as _;
use serde_json::{json, Value};
use std::io;
use std::net::TcpStream;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, SyncSender, TryRecvError},
    Arc,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::Sender;
use tungstenite::{Message, WebSocket};

const FRAME_MAX: usize = crate::protocol_limits::BROWSER_JPEG_BYTES;
const HANDOFF_LIMIT: Duration = Duration::from_secs(600);
const FRAME_ACK_LIMIT: Duration = Duration::from_secs(10);
const COMMAND_LIMIT: Duration = Duration::from_secs(2);

pub(crate) fn valid_control(action: &str, seq: u32, payload: &Value) -> bool {
    let Some(o) = payload.as_object() else {
        return false;
    };
    let exact = |keys: &[&str]| o.len() == keys.len() && keys.iter().all(|k| o.contains_key(*k));
    let unit = |key: &str| {
        o.get(key)
            .and_then(Value::as_f64)
            .is_some_and(|v| (0.0..=1.0).contains(&v))
    };
    let one = |key: &str, options: &[&str]| {
        o.get(key)
            .and_then(Value::as_str)
            .is_some_and(|v| options.contains(&v))
    };
    let text = |key: &str, max| {
        o.get(key)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.is_empty() && v.len() <= max)
    };
    if action == "start" {
        return seq == 0 && o.is_empty();
    }
    if seq == 0 {
        return false;
    }
    match action {
        "frame_ack" | "return" | "cancel" => o.is_empty(),
        "pointer" => {
            exact(&["phase", "x", "y", "button", "pointer_type"])
                && unit("x")
                && unit("y")
                && one("phase", &["down", "move", "up"])
                && one("button", &["none", "left", "middle", "right"])
                && one("pointer_type", &["mouse", "touch"])
        }
        "scroll" => {
            exact(&["x", "y", "delta_x", "delta_y"])
                && unit("x")
                && unit("y")
                && ["delta_x", "delta_y"].iter().all(|k| {
                    o.get(*k)
                        .and_then(Value::as_f64)
                        .is_some_and(|v| v.abs() <= 4000.0)
                })
        }
        "key" => {
            exact(&["phase", "key", "code"])
                && one("phase", &["down", "up"])
                && text("key", 64)
                && o.get("code")
                    .and_then(Value::as_str)
                    .is_some_and(|v| v.len() <= 64)
        }
        "insert_text" => exact(&["text"]) && text("text", 4096),
        "select_tab" => {
            exact(&["target_id"])
                && o.get("target_id").and_then(Value::as_str).is_some_and(|v| {
                    (16..=64).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_hexdigit())
                })
        }
        _ => false,
    }
}

struct Control {
    seq: u32,
    action: String,
    payload: Value,
}
#[derive(PartialEq, Eq)]
pub(crate) enum End {
    Returned,
    Unconfirmed(&'static str),
}
pub(crate) struct Handoff {
    id: String,
    tx: SyncSender<Control>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<End>>,
    last_seq: u32,
}
impl Handoff {
    pub(crate) fn start(
        browser: Browser,
        id: String,
        lease: ExecutionLease,
        replies: Sender<ExecutionResponse>,
    ) -> Option<Self> {
        let (tx, rx) = mpsc::sync_channel(8);
        let stop = Arc::new(AtomicBool::new(false));
        let (worker_stop, request_id) = (stop.clone(), id.clone());
        let thread = thread::Builder::new().name("rca-browser-owner".into()).spawn(move || {
            let outcome = run(browser, &request_id, &lease, &replies, rx, &worker_stop);
            if let End::Unconfirmed(code) = &outcome {
                crate::session::report_diagnostic(code);
                if lease.is_active() {
                    let _ = send(&lease, &replies, json!({"kind":"browser_handoff_failed","request_id":request_id,"code":lease.handoff_failure_code(code)}));
                }
            }
            outcome
        }).ok()?;
        Some(Self {
            id,
            tx,
            stop,
            thread: Some(thread),
            last_seq: 0,
        })
    }
    pub(crate) fn id(&self) -> &str {
        &self.id
    }
    pub(crate) fn control(&mut self, action: String, seq: u32, payload: Value) -> bool {
        if action == "cancel" {
            self.stop.store(true, Ordering::Release);
            return true;
        }
        if action != "frame_ack" && seq != self.last_seq.saturating_add(1) {
            return false;
        }
        let ordered = action != "frame_ack";
        if self
            .tx
            .try_send(Control {
                seq,
                action,
                payload,
            })
            .is_err()
        {
            self.stop.store(true, Ordering::Release);
            return false;
        }
        if ordered {
            self.last_seq = seq;
        }
        true
    }
    pub(crate) fn finished(&self) -> bool {
        self.thread.as_ref().is_none_or(JoinHandle::is_finished)
    }
    pub(crate) fn finish(&mut self) -> End {
        self.stop.store(true, Ordering::Release);
        self.thread
            .take()
            .and_then(|t| t.join().ok())
            .unwrap_or(End::Unconfirmed("handoff_thread_failed"))
    }
}
impl Drop for Handoff {
    fn drop(&mut self) {
        self.finish();
    }
}
fn send(lease: &ExecutionLease, replies: &Sender<ExecutionResponse>, value: Value) -> bool {
    lease.is_active() && replies.try_send(lease.response(value.to_string())).is_ok()
}

struct Cdp {
    ws: WebSocket<TcpStream>,
    next: u64,
    latest: Option<Value>,
    session: Option<String>,
}
impl Cdp {
    fn receive(&mut self) -> Result<Option<Value>, ()> {
        match self.ws.read() {
            Ok(Message::Text(t)) => serde_json::from_str(t.as_str()).map(Some).map_err(|_| ()),
            Ok(Message::Close(_)) => Err(()),
            Ok(_) => Ok(None),
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                Ok(None)
            }
            Err(_) => Err(()),
        }
    }
    fn write(&mut self, method: &str, params: Value, session: Option<&str>) -> Result<u64, ()> {
        self.next += 1;
        let mut msg = json!({"id":self.next,"method":method,"params":params});
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        self.ws
            .send(Message::Text(msg.to_string().into()))
            .map_err(|_| ())?;
        Ok(self.next)
    }
    fn event(&mut self, value: Value) -> Result<(), ()> {
        if value["sessionId"].as_str() != self.session.as_deref() {
            return Ok(());
        }
        if value["method"] == "Page.screencastFrame" {
            if let Some(old) = self.latest.replace(value) {
                self.ack(&old)?;
            }
        }
        Ok(())
    }
    fn ack(&mut self, frame: &Value) -> Result<(), ()> {
        let id = frame["params"]["sessionId"].as_u64().ok_or(())?;
        let session = self.session.clone();
        self.write(
            "Page.screencastFrameAck",
            json!({"sessionId":id}),
            session.as_deref(),
        )?;
        Ok(())
    }
    fn call(&mut self, method: &str, params: Value, page: bool) -> Result<Value, ()> {
        let session = if page { self.session.clone() } else { None };
        let id = self.write(method, params, session.as_deref())?;
        let end = Instant::now() + COMMAND_LIMIT;
        while Instant::now() < end {
            if let Some(v) = self.receive()? {
                if v["id"].as_u64() == Some(id) {
                    return if v.get("error").is_some() {
                        Err(())
                    } else {
                        Ok(v["result"].clone())
                    };
                }
                self.event(v)?;
            }
        }
        Err(())
    }
}

fn tabs(cdp: &mut Cdp) -> Result<Vec<Value>, ()> {
    let targets = cdp.call(
        "Target.getTargets",
        json!({"filter":[{"type":"tab"},{"type":"page"}]}),
        false,
    )?;
    let infos = targets["targetInfos"].as_array().ok_or(())?;
    let mut result = infos
        .iter()
        .filter(|v| v["type"] == "page")
        .take(32)
        .filter_map(|v| {
            let id = v["targetId"].as_str()?;
            if !(16..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            let url = v["url"]
                .as_str()
                .and_then(|s| url::Url::parse(s).ok())
                .map(|u| {
                    if matches!(u.scheme(), "http" | "https") {
                        u.origin().ascii_serialization()
                    } else {
                        format!("{}:", u.scheme())
                    }
                })
                .unwrap_or_default();
            let title: String = v["title"]
                .as_str()
                .unwrap_or("Untitled")
                .chars()
                .filter(|c| !c.is_control())
                .take(128)
                .collect();
            Some(json!({"target_id":id,"title":title,"url":url}))
        })
        .collect::<Vec<_>>();
    // Chrome 150+ exposes native tab activity on tab targets. Match only a
    // unique page in the same browser context; never expose raw URLs or guess
    // identity when duplicate tabs have indistinguishable metadata.
    let mut active_pages = infos
        .iter()
        .filter(|tab| tab["type"] == "tab" && tab["embedderData"]["tabActive"] == true)
        .filter_map(|tab| {
            let mut pages = infos.iter().filter(|page| {
                page["type"] == "page"
                    && page["browserContextId"] == tab["browserContextId"]
                    && page["url"] == tab["url"]
                    && page["title"] == tab["title"]
            });
            let page = pages.next()?;
            if pages.next().is_some() {
                return None;
            }
            page["targetId"].as_str()
        });
    let selected = active_pages
        .next()
        .filter(|_| active_pages.next().is_none());
    let index = selected
        .and_then(|id| result.iter().position(|v| v["target_id"] == id))
        .or_else(|| {
            result
                .iter()
                .position(|v| v["title"] != "about:blank" && v["url"] != "about:")
        });
    if let Some(index) = index {
        result.swap(0, index);
    }
    if result.is_empty() {
        Err(())
    } else {
        Ok(result)
    }
}
fn attach(cdp: &mut Cdp, target: &str) -> Result<(), ()> {
    if let Some(session) = cdp.session.clone() {
        cdp.call("Page.stopScreencast", json!({}), true)?;
        cdp.call(
            "Target.detachFromTarget",
            json!({"sessionId":session}),
            false,
        )?;
        cdp.session = None;
        cdp.latest = None;
    }
    cdp.call("Target.activateTarget", json!({"targetId":target}), false)?;
    let result = cdp.call(
        "Target.attachToTarget",
        json!({"targetId":target,"flatten":true}),
        false,
    )?;
    cdp.session = Some(result["sessionId"].as_str().ok_or(())?.to_owned());
    cdp.call("Page.enable", json!({}), true)?;
    cdp.call(
        "Page.startScreencast",
        json!({"format":"jpeg","quality":50,"maxWidth":800,"maxHeight":600,"everyNthFrame":1}),
        true,
    )?;
    Ok(())
}
fn jpeg_size(jpeg: &[u8]) -> Option<(u16, u16)> {
    if jpeg.len() < 4 || jpeg[..2] != [255, 216] || jpeg[jpeg.len() - 2..] != [255, 217] {
        return None;
    }
    let mut i = 2;
    while i + 4 <= jpeg.len() && jpeg[i] == 255 {
        while i < jpeg.len() && jpeg[i] == 255 {
            i += 1;
        }
        let tag = *jpeg.get(i)?;
        i += 1;
        if tag == 0xda || tag == 0xd9 {
            break;
        }
        let n = u16::from_be_bytes([*jpeg.get(i)?, *jpeg.get(i + 1)?]) as usize;
        if n < 2 || i + n > jpeg.len() {
            return None;
        }
        if matches!(
            tag,
            0xc0 | 0xc1
                | 0xc2
                | 0xc3
                | 0xc5
                | 0xc6
                | 0xc7
                | 0xc9
                | 0xca
                | 0xcb
                | 0xcd
                | 0xce
                | 0xcf
        ) && n >= 8
        {
            let h = u16::from_be_bytes([jpeg[i + 3], jpeg[i + 4]]);
            let w = u16::from_be_bytes([jpeg[i + 5], jpeg[i + 6]]);
            return (w > 0 && w <= 1600 && h > 0 && h <= 1200).then_some((w, h));
        }
        i += n;
    }
    None
}
fn encoded_frame(id: &str, seq: u32, jpeg: &[u8]) -> Option<Vec<u8>> {
    if jpeg.len() > FRAME_MAX {
        return None;
    }
    let (w, h) = jpeg_size(jpeg)?;
    let compact = id.replace('-', "");
    if compact.len() != 32 {
        return None;
    }
    let mut frame = Vec::with_capacity(28 + jpeg.len());
    frame.extend_from_slice(b"RCH1");
    for pair in compact.as_bytes().as_chunks::<2>().0 {
        frame.push(u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?);
    }
    frame.extend_from_slice(&seq.to_be_bytes());
    frame.extend_from_slice(&w.to_be_bytes());
    frame.extend_from_slice(&h.to_be_bytes());
    frame.extend_from_slice(jpeg);
    Some(frame)
}
#[derive(Default)]
struct Input {
    buttons: u8,
    touch: bool,
    keys: std::collections::HashSet<String>,
}
impl Input {
    fn clear(&self) -> bool {
        self.buttons == 0 && !self.touch && self.keys.is_empty()
    }
    fn dispatch(
        &mut self,
        cdp: &mut Cdp,
        action: &str,
        p: &Value,
        size: (f64, f64),
    ) -> Result<(), ()> {
        let (x, y) = (
            p["x"].as_f64().unwrap_or(0.0) * size.0,
            p["y"].as_f64().unwrap_or(0.0) * size.1,
        );
        let phase = p["phase"].as_str().unwrap_or("");
        let (method, params) = match action {
            "pointer" if p["pointer_type"] == "touch" => {
                match phase {
                    "down" if !self.touch => self.touch = true,
                    "move" if self.touch => {}
                    "up" if self.touch => self.touch = false,
                    _ => return Err(()),
                }
                let typ = match phase {
                    "down" => "touchStart",
                    "up" => "touchEnd",
                    _ => "touchMove",
                };
                let points = if self.touch {
                    json!([{"x":x,"y":y,"id":0}])
                } else {
                    json!([])
                };
                (
                    "Input.dispatchTouchEvent",
                    json!({"type":typ,"touchPoints":points}),
                )
            }
            "pointer" => {
                let button = p["button"].as_str().ok_or(())?;
                let bit = match button {
                    "left" => 1,
                    "right" => 2,
                    "middle" => 4,
                    _ => 0,
                };
                let typ = match phase {
                    "down" if bit != 0 && self.buttons & bit == 0 => {
                        self.buttons |= bit;
                        "mousePressed"
                    }
                    "up" if bit != 0 && self.buttons & bit != 0 => {
                        self.buttons &= !bit;
                        "mouseReleased"
                    }
                    "move" => "mouseMoved",
                    _ => return Err(()),
                };
                (
                    "Input.dispatchMouseEvent",
                    json!({"type":typ,"x":x,"y":y,
                    "button":button,"buttons":self.buttons,
                    "clickCount":if phase=="move"{0}else{1}}),
                )
            }
            "scroll" => (
                "Input.dispatchMouseEvent",
                json!({"type":"mouseWheel","x":x,"y":y,
                "deltaX":p["delta_x"],"deltaY":p["delta_y"]}),
            ),
            "key" => {
                let key = p["key"].as_str().ok_or(())?;
                let code = p["code"].as_str().ok_or(())?;
                let identity = if code.is_empty() { key } else { code };
                let down = phase == "down";
                if down {
                    self.keys.insert(identity.to_owned());
                } else if !self.keys.remove(identity) {
                    // The Owner may acquire focus after a local keydown or
                    // lose it while an OS shortcut is active. An unmatched
                    // release has no remote effect; never dispatch or replay
                    // it, and keep the ordered control channel alive.
                    return Ok(());
                }
                let printable = down
                    && key.chars().count() == 1
                    && !self.keys.iter().any(|v| {
                        v.starts_with("Control") || v.starts_with("Meta") || v.starts_with("Alt")
                    });
                let mut params =
                    json!({"type":if down{"keyDown"}else{"keyUp"},"key":key,"code":code});
                if printable {
                    params["text"] = json!(key);
                }
                ("Input.dispatchKeyEvent", params)
            }
            "insert_text" => ("Input.insertText", json!({"text":p["text"]})),
            _ => return Err(()),
        };
        cdp.call(method, params, true)?;
        Ok(())
    }
}

fn run(
    browser: Browser,
    id: &str,
    lease: &ExecutionLease,
    replies: &Sender<ExecutionResponse>,
    controls: Receiver<Control>,
    stop: &AtomicBool,
) -> End {
    let result = (|| -> Result<(), &'static str> {
        let mut cdp = Cdp {
            ws: browser.connect_cdp().ok_or("handoff_cdp_connect_failed")?,
            next: 0,
            latest: None,
            session: None,
        };
        let mut available = tabs(&mut cdp).map_err(|_| "handoff_target_failed")?;
        let target = available[0]["target_id"]
            .as_str()
            .ok_or("handoff_target_failed")?
            .to_owned();
        attach(&mut cdp, &target).map_err(|_| "handoff_attach_failed")?;
        if !send(
            lease,
            replies,
            json!({"kind":"browser_handoff_ready","request_id":id,"tabs":available}),
        ) {
            return Err("handoff_ready_send_failed");
        }
        let deadline = Instant::now() + HANDOFF_LIMIT;
        let mut pending: Option<(u32, Value, Instant)> = None;
        let mut acknowledged = false;
        // A tab change waits for the last old frame's acknowledgement. No
        // frame from the new target can arrive before the ready transition.
        let mut deferred: Option<Control> = None;
        let mut seq = 0u32;
        let mut input = Input::default();
        let mut size = (0.0, 0.0);
        let mut verify_at = Instant::now();
        while lease.is_active() && !stop.load(Ordering::Acquire) && Instant::now() < deadline {
            if verify_at.elapsed() >= Duration::from_secs(1) {
                if !browser.verified() {
                    return Err("handoff_ownership_lost");
                }
                verify_at = Instant::now();
            }
            if pending
                .as_ref()
                .is_some_and(|(_, _, at)| at.elapsed() >= FRAME_ACK_LIMIT)
            {
                return Err("handoff_frame_ack_timeout");
            }
            let next = if pending.is_none() && deferred.is_some() {
                Ok(deferred.take().expect("deferred input"))
            } else {
                controls.try_recv()
            };
            match next {
                Ok(c) if c.action == "frame_ack" => {
                    if pending.as_ref().is_some_and(|(n, _, _)| *n == c.seq) {
                        let (_, frame, _) = pending.take().ok_or("handoff_frame_ack_failed")?;
                        cdp.ack(&frame).map_err(|_| "handoff_frame_ack_failed")?;
                        let metrics = cdp
                            .call("Page.getLayoutMetrics", json!({}), true)
                            .map_err(|_| "handoff_viewport_failed")?;
                        let viewport = &metrics["cssVisualViewport"];
                        size = (
                            viewport["clientWidth"]
                                .as_f64()
                                .ok_or("handoff_viewport_failed")?,
                            viewport["clientHeight"]
                                .as_f64()
                                .ok_or("handoff_viewport_failed")?,
                        );
                        if size.0 <= 0.0 || size.1 <= 0.0 {
                            return Err("handoff_viewport_failed");
                        }
                        acknowledged = true;
                    }
                }
                Ok(c) => {
                    if !lease.is_active() || stop.load(Ordering::Acquire) || !browser.verified() {
                        return Err("handoff_ownership_lost");
                    }
                    if c.action == "return" {
                        if !input.clear() {
                            return Err("handoff_input_held");
                        }
                        cdp.call("Page.stopScreencast", json!({}), true)
                            .map_err(|_| "handoff_return_failed")?;
                        let session = cdp.session.clone().ok_or("handoff_return_failed")?;
                        cdp.call(
                            "Target.detachFromTarget",
                            json!({"sessionId":session}),
                            false,
                        )
                        .map_err(|_| "handoff_return_failed")?;
                        return if send(
                            lease,
                            replies,
                            json!({"kind":"browser_handoff_returned","request_id":id}),
                        ) {
                            Ok(())
                        } else {
                            Err("handoff_return_failed")
                        };
                    }
                    if deferred.is_some() {
                        return Err("handoff_control_failed");
                    }
                    if c.action == "select_tab" {
                        if !input.clear() {
                            return Err("handoff_input_held");
                        }
                        if pending.is_some() {
                            deferred = Some(c);
                            continue;
                        }
                        available = tabs(&mut cdp).map_err(|_| "handoff_target_failed")?;
                        let chosen = c.payload["target_id"]
                            .as_str()
                            .ok_or("handoff_target_failed")?;
                        let index = available
                            .iter()
                            .position(|v| v["target_id"] == chosen)
                            .ok_or("handoff_target_failed")?;
                        available.swap(0, index);
                        attach(&mut cdp, chosen).map_err(|_| "handoff_attach_failed")?;
                        acknowledged = false;
                        if !send(
                            lease,
                            replies,
                            json!({"kind":"browser_handoff_ready","request_id":id,"tabs":available}),
                        ) {
                            return Err("handoff_control_failed");
                        }
                    } else {
                        if !acknowledged {
                            return Err("handoff_control_failed");
                        }
                        input
                            .dispatch(&mut cdp, &c.action, &c.payload, size)
                            .map_err(|_| "handoff_input_failed")?;
                    }
                    if !send(
                        lease,
                        replies,
                        json!({"kind":"browser_handoff_control_result","request_id":id,"seq":c.seq,"status":"accepted"}),
                    ) {
                        return Err("handoff_control_failed");
                    }
                }
                Err(TryRecvError::Disconnected) => return Err("handoff_cancelled"),
                Err(TryRecvError::Empty) => {}
            }
            if let Some(v) = cdp.receive().map_err(|_| "handoff_cdp_receive_failed")? {
                cdp.event(v).map_err(|_| "handoff_cdp_receive_failed")?;
            }
            if pending.is_none() && deferred.is_none() {
                if let Some(frame) = cdp.latest.take() {
                    let data = frame["params"]["data"]
                        .as_str()
                        .ok_or("handoff_frame_invalid")?;
                    let jpeg = base64::engine::general_purpose::STANDARD
                        .decode(data)
                        .map_err(|_| "handoff_frame_invalid")?;
                    seq = seq.checked_add(1).ok_or("handoff_frame_invalid")?;
                    let Some(bytes) = encoded_frame(id, seq, &jpeg) else {
                        // No silent infinite black-screen or unbounded retry.
                        return Err("handoff_frame_invalid");
                    };
                    if !lease.is_active() || stop.load(Ordering::Acquire) {
                        return Err("handoff_control_failed");
                    }
                    if replies.try_send(lease.binary_response(bytes)).is_ok() {
                        pending = Some((seq, frame, Instant::now()));
                    } else {
                        cdp.ack(&frame).map_err(|_| "handoff_frame_ack_failed")?;
                    }
                }
            }
        }
        Err(if Instant::now() >= deadline {
            "handoff_deadline"
        } else {
            "handoff_cancelled"
        })
    })();
    match result {
        Ok(()) => End::Returned,
        Err(code) => End::Unconfirmed(code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn control_validation_and_binary_header() {
        assert!(valid_control("insert_text", 1, &json!({"text":"中文"})));
        assert!(!valid_control("insert_text", 0, &json!({"text":"x"})));
        assert!(!valid_control(
            "pointer",
            1,
            &json!({"phase":"down","x":1.1,"y":0,"button":"left","pointer_type":"mouse"})
        ));
        assert!(!valid_control("cdp", 1, &json!({})));
        assert!(!valid_control("return", 1, &json!({"unexpected":true})));
        let jpeg = [255, 216, 255, 192, 0, 8, 8, 0, 2, 0, 3, 1, 255, 217];
        let frame = encoded_frame("11111111-1111-4111-8111-111111111111", 7, &jpeg).unwrap();
        assert_eq!(&frame[..4], b"RCH1");
        assert_eq!(&frame[20..28], &[0, 0, 0, 7, 0, 3, 0, 2]);
        assert_eq!(&frame[28..], &jpeg);
        assert!(encoded_frame("bad", 1, &jpeg).is_none());
    }
}
