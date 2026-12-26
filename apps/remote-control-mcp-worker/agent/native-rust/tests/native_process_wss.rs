//! Signed rc-v2 Unix loopback: one SQLite owner, OS-owned command,
//! no-replay operation receipts, and truthful Owner cleanup acknowledgements.
#![cfg(any(target_os = "linux", target_os = "macos"))]
mod common;

#[cfg(target_os = "macos")]
use rca_native_agent::darwin_managed::{DarwinManagedSessions as ManagedSessions, SessionState};
#[cfg(target_os = "linux")]
use rca_native_agent::linux_managed::{LinuxManagedSessions as ManagedSessions, SessionState};
use rca_native_agent::native_file::{run_native_managed_session, NativeFileError};
use rca_native_agent::receipts::ReceiptStore;
use rca_native_agent::session::{HeartbeatTiming, SessionError};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tungstenite::handshake::server::{Request, Response};
use tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL;
use tungstenite::protocol::{Message, WebSocket};

const DEVICE_ID: &str = "f4e1e64e-1e72-410e-8b51-181818181818";

struct StopOnPanic(Arc<AtomicBool>);
impl Drop for StopOnPanic {
    fn drop(&mut self) {
        if thread::panicking() {
            self.0.store(true, Ordering::Release);
        }
    }
}

fn accept_disposable(listener: &TcpListener) -> TcpStream {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                stream
                    .set_write_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                return stream;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(
                    Instant::now() < deadline,
                    "disposable Worker never connected"
                );
                thread::sleep(Duration::from_millis(20));
            }
            Err(error) => panic!("disposable Worker accept failed: {error}"),
        }
    }
}

fn managed() -> Arc<ManagedSessions> {
    #[cfg(target_os = "linux")]
    let helper = std::env::var("RCA_NATIVE_SUPERVISOR_BIN").expect("real Linux C helper required");
    #[cfg(target_os = "macos")]
    let helper = std::env::var("RCA_DARWIN_SUPERVISOR_BIN").expect("real Darwin C helper required");
    assert!(Path::new(&helper).is_file());
    Arc::new(
        ManagedSessions::new(
            Path::new(&helper),
            Path::new("/bin/sh"),
            Duration::from_secs(10),
        )
        .unwrap(),
    )
}

fn challenge(mut stream: TcpStream) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut first = String::new();
    reader.read_line(&mut first).unwrap();
    assert!(first.starts_with("POST /agent/session/challenge HTTP/1.1"));
    let mut len = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line == "\r\n" {
            break;
        }
        if line.to_ascii_lowercase().starts_with("content-length:") {
            len = line.split(':').nth(1).unwrap().trim().parse().unwrap();
        }
    }
    let mut body = vec![0; len];
    reader.read_exact(&mut body).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["device_id"],
        DEVICE_ID
    );
    let response = json!({"device_id":DEVICE_ID,"nonce":"ABCDEFGHIJKLMNOPQRSTUVWX"}).to_string();
    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",response.len(),response).unwrap();
}

#[allow(clippy::result_large_err)]
fn signed_socket(listener: TcpListener) -> WebSocket<TcpStream> {
    signed_socket_with_mcp(listener, false)
}

#[allow(clippy::result_large_err)]
fn signed_socket_with_mcp(listener: TcpListener, builtin: bool) -> WebSocket<TcpStream> {
    let http = accept_disposable(&listener);
    challenge(http);
    let ws = accept_disposable(&listener);
    ws.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let nonce = "ABCDEFGHIJKLMNOPQRSTUVWX";
    let proof =
        rca_native_agent::identity::signed_session_proof(&common::test_pem(), DEVICE_ID, nonce)
            .unwrap();
    let expected = format!("rc-v2, rcv2.{nonce}.{}", proof.proof);
    tungstenite::accept_hdr(ws, move |req: &Request, mut resp: Response| {
        assert_eq!(
            req.headers()
                .get(SEC_WEBSOCKET_PROTOCOL)
                .unwrap()
                .to_str()
                .unwrap(),
            expected
        );
        resp.headers_mut()
            .insert(SEC_WEBSOCKET_PROTOCOL, "rc-v2".parse().unwrap());
        if builtin {
            resp.headers_mut()
                .insert("x-rca-builtin-mcp", "curated-unattended".parse().unwrap());
            resp.headers_mut()
                .insert("x-rca-managed-browser", "1".parse().unwrap());
        }
        Ok(resp)
    })
    .unwrap()
}

fn operation(id: &str, tool: &str, args: Value) -> String {
    json!({"kind":"operation","request_id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        "operation_id":id,"tool":tool,"arguments":args})
    .to_string()
}
fn reply(socket: &mut WebSocket<TcpStream>, frame: String) -> Value {
    socket.send(Message::Text(frame.into())).unwrap();
    serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap()
}
fn read(socket: &mut WebSocket<TcpStream>, tool: &str, args: Value) -> Value {
    reply(
        socket,
        json!({"kind":"read","request_id":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        "tool":tool,"arguments":args})
        .to_string(),
    )
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn signed_managed_process_start_input_read_receipt_and_revoke() {
    let root = tempfile::tempdir().unwrap();
    let receipt_dir = root.path().join("receipts");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || {
        let _stop_on_panic = StopOnPanic(Arc::clone(&server_stop));
        let mut socket = signed_socket(listener);
        common::receive_device_info(&mut socket, true);
        assert_eq!(
            reply(
                &mut socket,
                operation(
                    "mcp-disabled",
                    "mcp_start",
                    json!({"mcp_id":"chrome_devtools"})
                )
            )["result"]["status"],
            "unavailable"
        );
        let args = json!({"command":"IFS= read -r v; printf '%s' \"$v\"","timeout_ms":0});
        let first = reply(
            &mut socket,
            operation("p-wss-start", "start_process", args.clone()),
        );
        assert_eq!(first["result"]["status"], "running");
        let sid = first["result"]["session_id"].as_str().unwrap().to_owned();
        let same = reply(&mut socket, operation("p-wss-start", "start_process", args));
        assert_eq!(same["result"]["session_id"], sid);
        let input = json!({"session_id":sid,"input":"中😀\n"});
        let sent = reply(
            &mut socket,
            operation("p-wss-input", "interact_with_process", input.clone()),
        );
        assert_eq!(sent["result"]["status"], "completed");
        assert_eq!(
            reply(
                &mut socket,
                operation("p-wss-input", "interact_with_process", input)
            )["result"]["status"],
            "completed"
        );
        assert_eq!(
            reply(
                &mut socket,
                operation(
                    "p-wss-input",
                    "interact_with_process",
                    json!({"session_id":sid,"input":"different\n"})
                )
            )["result"]["status"],
            "conflict"
        );

        let deadline = Instant::now() + Duration::from_secs(4);
        let output = loop {
            let result = read(
                &mut socket,
                "read_process_output",
                json!({"session_id":sid,"length":256}),
            );
            assert_eq!(result["status"], "completed");
            let page: Value = serde_json::from_str(result["text"].as_str().unwrap()).unwrap();
            if page["state"] == "completed" && page["output"] == "中😀" {
                break page;
            }
            assert!(
                Instant::now() < deadline,
                "process did not complete with expected output"
            );
            thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(output["exit_code"], 0);
        let status = reply(
            &mut socket,
            operation(
                "p-wss-start",
                "get_operation_status",
                json!({"operation_id":"p-wss-start"}),
            ),
        );
        assert_eq!(status["result"]["status"], "completed");
        assert_eq!(status["result"]["receipt"]["tool_name"], "start_process");
        let list = read(&mut socket, "list_sessions", json!({}));
        assert_eq!(list["status"], "completed");
        let sessions: Value = serde_json::from_str(list["text"].as_str().unwrap()).unwrap();
        assert_eq!(sessions.as_array().unwrap().len(), 1);
        let invalid = read(
            &mut socket,
            "read_process_output",
            json!({"session_id":sid,"length":65537}),
        );
        assert_eq!(invalid["status"], "failed");
        let revoke = reply(
            &mut socket,
            json!({"kind":"revoke_cleanup",
            "request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"})
            .to_string(),
        );
        assert_eq!(revoke["status"], "confirmed");
        server_stop.store(true, Ordering::Release);
    });
    let registry = managed();
    let result = run_native_managed_session(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        Arc::clone(&registry),
        &stop,
        HeartbeatTiming::default(),
    );
    server.join().unwrap();
    assert!(
        matches!(result, Err(NativeFileError::Session(SessionError::Policy))),
        "{result:?}"
    );
    assert_eq!(registry.list().len(), 1);
    let receipt = ReceiptStore::open(&receipt_dir)
        .unwrap()
        .get("p-wss-start")
        .unwrap()
        .unwrap();
    assert_eq!(receipt.state, "completed");
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn owner_revoke_terminates_active_owned_descendants_before_confirmed_ack() {
    let root = tempfile::tempdir().unwrap();
    let receipt_dir = root.path().join("receipts");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || {
        let _stop_on_panic = StopOnPanic(Arc::clone(&server_stop));
        let mut socket = signed_socket(listener);
        common::receive_device_info(&mut socket, true);
        let start = reply(
            &mut socket,
            operation(
                "p-wss-revoke",
                "start_process",
                json!({"command":"sleep 30","timeout_ms":0}),
            ),
        );
        assert_eq!(start["result"]["status"], "running");
        let ack = reply(
            &mut socket,
            json!({"kind":"revoke_cleanup",
            "request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"})
            .to_string(),
        );
        assert_eq!(ack["status"], "confirmed");
    });
    let registry = managed();
    let result = run_native_managed_session(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        Arc::clone(&registry),
        &stop,
        HeartbeatTiming::default(),
    );
    server.join().unwrap();
    assert!(
        matches!(result, Err(NativeFileError::Session(SessionError::Policy))),
        "{result:?}"
    );
    assert!(registry
        .list()
        .iter()
        .all(|entry| entry.state != SessionState::Running));
    let receipt = ReceiptStore::open(&receipt_dir)
        .unwrap()
        .get("p-wss-revoke")
        .unwrap()
        .unwrap();
    assert_eq!(
        receipt.state, "completed",
        "confirmed Owner cleanup must be persisted before SQLite owner exits"
    );
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn malformed_process_operation_stays_forbidden_with_policy_close_1008() {
    let root = tempfile::tempdir().unwrap();
    let receipt_dir = root.path().join("receipts");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || {
        let _stop_on_panic = StopOnPanic(Arc::clone(&server_stop));
        let mut socket = signed_socket(listener);
        common::receive_device_info(&mut socket, true);
        socket
            .send(Message::Text(
                operation(
                    "p-never",
                    "start_process",
                    json!({"command":"printf forbidden","extra":true}),
                )
                .into(),
            ))
            .unwrap();
        match socket.read().unwrap() {
            Message::Close(Some(frame)) => assert_eq!(
                frame.code,
                tungstenite::protocol::frame::coding::CloseCode::Policy
            ),
            other => panic!("expected 1008, got {other:?}"),
        }
    });
    let registry = managed();
    let result = run_native_managed_session(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        Arc::clone(&registry),
        &stop,
        HeartbeatTiming::default(),
    );
    server.join().unwrap();
    assert!(
        matches!(result, Err(NativeFileError::Session(SessionError::Policy))),
        "{result:?}"
    );
    assert!(registry.list().is_empty());
    assert!(ReceiptStore::open(&receipt_dir)
        .unwrap()
        .get("p-never")
        .unwrap()
        .is_none());
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn four_concurrent_long_process_starts_fit_worker_deadline() {
    let root = tempfile::tempdir().unwrap();
    let receipt_dir = root.path().join("receipts");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || {
        let _stop_on_panic = StopOnPanic(Arc::clone(&server_stop));
        let mut socket = signed_socket(listener);
        common::receive_device_info(&mut socket, true);
        socket
            .get_mut()
            .set_read_timeout(Some(Duration::from_secs(8)))
            .unwrap();
        let sent = Instant::now();
        for n in 1..=4 {
            let id = format!("00000000-0000-0000-0000-{n:012}");
            let frame = json!({"kind":"operation","request_id":id,"operation_id":format!("queue-{n}"),"tool":"start_process","arguments":{"command":"sleep 8","timeout_ms":1500}});
            socket
                .send(Message::Text(frame.to_string().into()))
                .unwrap();
        }
        let mut latencies = Vec::new();
        for _ in 0..4 {
            let response: Value =
                serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
            assert_eq!(response["result"]["status"], "running");
            latencies.push(sent.elapsed().as_millis());
        }
        eprintln!("four_start_latency_ms={latencies:?}");
        let revoke = reply(
            &mut socket,
            json!({"kind":"revoke_cleanup","request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"})
                .to_string(),
        );
        assert_eq!(revoke["status"], "confirmed");
        server_stop.store(true, Ordering::Release);
        assert!(
            latencies.iter().all(|&ms| ms < 5000),
            "Worker 5s deadline missed: {latencies:?}"
        );
    });
    let registry = managed();
    let result = run_native_managed_session(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        Arc::clone(&registry),
        &stop,
        HeartbeatTiming::default(),
    );
    server.join().unwrap();
    assert!(
        matches!(result, Err(NativeFileError::Session(SessionError::Policy))),
        "{result:?}"
    );
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn mixed_busy_worker_keeps_reads_status_and_owned_stop_available() {
    let root = tempfile::tempdir().unwrap();
    let receipt_dir = root.path().join("receipts");
    let files = root.path().join("files");
    std::fs::create_dir(&files).unwrap();
    for n in 0..16 {
        std::fs::write(files.join(format!("{n}.txt")), vec![b'x'; 2 * 1024 * 1024]).unwrap();
    }
    let sentinel = files.join("sentinel.txt");
    std::fs::write(&sentinel, "readable").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let registry = managed();
    let observed = Arc::clone(&registry);
    let server = thread::spawn(move || {
        let _stop_on_panic = StopOnPanic(Arc::clone(&server_stop));
        let mut socket = signed_socket(listener);
        common::receive_device_info(&mut socket, true);
        socket
            .get_mut()
            .set_read_timeout(Some(Duration::from_secs(7)))
            .unwrap();
        let initial = reply(
            &mut socket,
            operation(
                "owned-start",
                "start_process",
                json!({"command":"sleep 9","timeout_ms":0}),
            ),
        );
        assert_eq!(initial["result"]["status"], "running");
        let sid = initial["result"]["session_id"].as_str().unwrap().to_owned();
        let burst = Instant::now();
        for (n, kind, tool, args) in [
            (
                1,
                "operation",
                "start_process",
                json!({"command":"sleep 8","timeout_ms":1500}),
            ),
            (
                2,
                "operation",
                "start_process",
                json!({"command":"sleep 8","timeout_ms":1500}),
            ),
            (
                3,
                "read",
                "start_search",
                json!({"path":files,"pattern":"never-matches-914","search_type":"content"}),
            ),
            (4, "operation", "force_terminate", json!({"session_id":sid})),
        ] {
            let mut frame = json!({"kind":kind,"request_id":format!("00000000-0000-0000-0000-{n:012}"),"tool":tool,"arguments":args});
            if kind == "operation" {
                frame["operation_id"] = json!(format!("mixed-{n}"));
            }
            socket
                .send(Message::Text(frame.to_string().into()))
                .unwrap();
        }
        for n in 1..=4 {
            let response: Value =
                serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
            assert_eq!(
                response["request_id"],
                format!("00000000-0000-0000-0000-{n:012}")
            );
            assert!(
                burst.elapsed() < Duration::from_secs(5),
                "mixed reply {n} exceeded Worker budget"
            );
            if n == 3 {
                assert_eq!(response["status"], "completed");
            } else if n == 4 {
                assert!(matches!(
                    response["result"]["status"].as_str(),
                    Some("completed" | "unknown")
                ));
            } else {
                assert_eq!(response["result"]["status"], "running");
            }
        }
        assert_eq!(
            read(&mut socket, "read_file", json!({"path":sentinel}))["text"],
            "readable"
        );
        let status = reply(
            &mut socket,
            operation(
                "mixed-1",
                "get_operation_status",
                json!({"operation_id":"mixed-1"}),
            ),
        );
        assert_eq!(status["result"]["status"], "running");
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let snapshot = observed.get(&sid).unwrap();
            if snapshot.state != SessionState::Running {
                assert!(matches!(
                    snapshot.state,
                    SessionState::Completed | SessionState::Failed
                ));
                break;
            }
            assert!(Instant::now() < deadline, "owned stop did not complete");
            thread::sleep(Duration::from_millis(20));
        }
        let revoked = reply(
            &mut socket,
            json!({"kind":"revoke_cleanup","request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"})
                .to_string(),
        );
        assert_eq!(revoked["status"], "confirmed");
        server_stop.store(true, Ordering::Release);
    });
    let result = run_native_managed_session(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        registry,
        &stop,
        HeartbeatTiming::default(),
    );
    server.join().unwrap();
    assert!(
        matches!(result, Err(NativeFileError::Session(SessionError::Policy))),
        "{result:?}"
    );
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn device_info_is_reported_once_per_authenticated_managed_connection() {
    let root = tempfile::tempdir().unwrap();
    let receipt_dir = root.path().join("receipts");
    let target = root.path().join("ordinary");
    std::fs::write(&target, "metadata-reconnect").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || {
        let _stop = StopOnPanic(server_stop);
        let mut first = signed_socket(listener.try_clone().unwrap());
        let info = common::receive_device_info(&mut first, true);
        assert_eq!(
            read(&mut first, "read_file", json!({"path":target}))["text"],
            "metadata-reconnect"
        );
        first
            .close(Some(tungstenite::protocol::CloseFrame {
                code: tungstenite::protocol::frame::coding::CloseCode::Normal,
                reason: "transport restart".into(),
            }))
            .unwrap();
        drop(first);
        let mut second = signed_socket(listener);
        assert_eq!(common::receive_device_info(&mut second, true), info);
        assert_eq!(
            read(&mut second, "read_file", json!({"path":target}))["text"],
            "metadata-reconnect"
        );
        second
            .close(Some(tungstenite::protocol::CloseFrame {
                code: tungstenite::protocol::frame::coding::CloseCode::Policy,
                reason: "revoked".into(),
            }))
            .unwrap();
    });
    let result = run_native_managed_session(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        managed(),
        &stop,
        HeartbeatTiming::default(),
    );
    assert!(matches!(
        result,
        Err(NativeFileError::Session(SessionError::Policy))
    ));
    server.join().unwrap();
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires disposable Linux runner and real C helper"]
fn ubuntu_session_idle_protocol_preserves_activity_freeze_and_attempt() {
    use rca_native_agent::native_file::run_native_session_with_idle;
    use rca_native_agent::session_enrollment::SessionPhysicalAttempt;
    use std::os::unix::{fs::PermissionsExt, net::UnixStream};
    let root = tempfile::tempdir().unwrap();
    std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let key = root.path().join("identity.json");
    let path = root.path().join("upgrade.sock");
    let receipt_dir = root.path().join("receipts");
    let target = root.path().join("ordinary.txt");
    std::fs::write(&target, "idle-fixture").unwrap();
    let attempt = SessionPhysicalAttempt {
        attempt_id: "11111111-1111-4111-8111-111111111111".into(),
        github_run_id: 123,
        github_run_attempt: 2,
        workflow_name: "ubuntu".into(),
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || {
        let _stop = StopOnPanic(server_stop);
        let mut ws = signed_socket_with_mcp(listener, true);
        let info = common::receive_device_info(&mut ws, true);
        assert_eq!(info["builtin_mcp_protocol"], "curated-managed");
        let ipc = |cmd: &str| {
            let mut s = UnixStream::connect(&path).unwrap();
            s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            s.write_all(format!("{cmd}\n").as_bytes()).unwrap();
            let mut text = String::new();
            s.read_to_string(&mut text).unwrap();
            text
        };
        let status = || serde_json::from_str::<Value>(&ipc("idle-status")).unwrap();
        let initial = status();
        assert_eq!(initial.as_object().unwrap().len(), 6);
        assert_eq!(
            initial["attempt_id"],
            "11111111-1111-4111-8111-111111111111"
        );
        assert_eq!(initial["github_run_id"], 123);
        assert_eq!(initial["github_run_attempt"], 2);
        assert!(initial["observed_at_ms"].as_u64().unwrap() > 0);
        assert!(initial["last_activity_ms"].is_null());
        assert_eq!(initial["state"], "idle");
        assert_eq!(
            read(&mut ws, "list_sessions", json!({}))["status"],
            "completed"
        );
        assert!(status()["last_activity_ms"].is_null());
        assert_eq!(
            read(&mut ws, "read_file", json!({"path":target}))["text"],
            "idle-fixture"
        );
        let touched = status()["last_activity_ms"].as_u64().unwrap();
        assert_eq!(status()["state"], "idle");
        assert_eq!(ipc("idle-freeze"), "ready\n");
        assert_eq!(
            read(&mut ws, "read_file", json!({"path":target}))["status"],
            "failed"
        );
        assert_eq!(
            reply(
                &mut ws,
                operation(
                    "idle-frozen-write",
                    "write_file",
                    json!({"path":target,"content":"forbidden","mode":"rewrite"})
                )
            )["result"]["status"],
            "unavailable"
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "idle-fixture");
        assert_eq!(
            reply(
                &mut ws,
                operation(
                    "idle-frozen-mcp",
                    "mcp_start",
                    json!({"mcp_id":"chrome_devtools"})
                )
            )["result"]["status"],
            "unavailable"
        );
        assert_eq!(status()["last_activity_ms"], touched);
        assert_eq!(ipc("release"), "released\n");
        // Exercise the actual curated dispatcher without installing npm packages
        // or launching a real browser from this deterministic fixture.
        let invalid = reply(
            &mut ws,
            operation(
                "idle-retired-browser-mode",
                "mcp_start",
                json!({"mcp_id":"chrome_devtools","mode":"existing"}),
            ),
        );
        assert_eq!(invalid["result"]["status"], "unsupported_mode");
        assert_eq!(invalid["result"]["not_dispatched"], true);
        assert_eq!(status()["last_activity_ms"], touched);
        let started = reply(
            &mut ws,
            operation(
                "idle-owned-process",
                "start_process",
                json!({"command":"sleep 1","timeout_ms":0}),
            ),
        );
        assert_eq!(started["result"]["status"], "running");
        assert_eq!(status()["state"], "busy");
        assert_eq!(ipc("idle-freeze"), "busy\n");
        let admitted = status()["last_activity_ms"].as_u64().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let current = status();
            if current["state"] == "idle" {
                assert!(current["last_activity_ms"].as_u64().unwrap() > admitted);
                break;
            }
            assert!(Instant::now() < deadline, "{current}");
            thread::sleep(Duration::from_millis(50));
        }
        let terminal = status()["last_activity_ms"].clone();
        assert_eq!(
            reply(
                &mut ws,
                operation(
                    "idle-owned-process",
                    "start_process",
                    json!({"command":"sleep 1","timeout_ms":0})
                )
            )["result"]["status"],
            "completed"
        );
        assert_eq!(status()["last_activity_ms"], terminal);
        assert_eq!(ipc("idle-freeze"), "ready\n");
        assert_eq!(ipc("release"), "released\n");
        ws.close(Some(tungstenite::protocol::CloseFrame {
            code: tungstenite::protocol::frame::coding::CloseCode::Policy,
            reason: "disposable test".into(),
        }))
        .unwrap();
    });
    let result = run_native_session_with_idle(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        managed(),
        &stop,
        (&key, attempt, true),
    );
    server.join().unwrap();
    assert!(matches!(
        result,
        Err(NativeFileError::Session(SessionError::Policy))
    ));
    assert!(!root.path().join("upgrade.sock").exists());
    assert!(ReceiptStore::open(&receipt_dir)
        .unwrap()
        .get("idle-frozen-write")
        .unwrap()
        .is_none());
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn signed_managed_secure_input_suppresses_output_and_bypasses_receipts() {
    verify_signed_managed_secure_input(false);
}
#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn signed_managed_secure_input_form_delivers_complete_json_once() {
    verify_signed_managed_secure_input(true);
}
fn verify_signed_managed_secure_input(form: bool) {
    const MARKER: &str = "synthetic-wss-secret-中😀-f382";
    let secret = if form {
        json!({"PASS":MARKER, "USER":" 中文 "}).to_string()
    } else {
        MARKER.into()
    };
    const REQUEST: &str = "dededede-dede-4ede-8ede-dededededede";
    let root = tempfile::tempdir().unwrap();
    let receipt_dir = root.path().join("receipts");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || {
        let _stop_on_panic = StopOnPanic(Arc::clone(&server_stop));
        let mut socket = signed_socket(listener);
        common::receive_device_info(&mut socket, true);
        let started = reply(
            &mut socket,
            operation(
                "secure-wss-start",
                "start_process",
                json!({"command":if form {
                    r#"printf before; IFS= read -r v || exit 18; expected=$(printf '{"PASS":"synthetic-wss-%s-中😀-%s","USER":" 中文 "}' secret f382); test "$v" = "$expected" || exit 19; printf '%s' "$v"; printf '%s' "$v" >&2; exit 17"#
                } else {
                    r#"printf 'before'; IFS= read -r v || exit 18; test "$v" = "$(printf 'synthetic-wss-%s-中😀-%s' secret f382)" || exit 19; printf '%s' "$v"; printf '%s' "$v" >&2; exit 17"#
                },"timeout_ms":0}),
            ),
        );
        assert_eq!(started["result"]["status"], "running");
        let sid = started["result"]["session_id"].as_str().unwrap();
        let other = reply(
            &mut socket,
            operation(
                "secure-wss-other",
                "start_process",
                json!({"command":"printf unrelated","timeout_ms":0}),
            ),
        );
        let other_id = other["result"]["session_id"].as_str().unwrap();
        let target = if form {
            json!({"kind":"task_process","session_id":sid,"fields":[{"id":"USER","label":"账号","type":"text"},{"id":"PASS","label":"密码","type":"password"}]})
        } else {
            json!({"kind":"task_process","session_id":sid,"name":"FIXTURE"})
        };
        let preflight = |socket: &mut WebSocket<TcpStream>, target: Value| {
            reply(
                socket,
                json!({"kind":"secure_input_prepare","preflight_id":REQUEST,"target":target})
                    .to_string(),
            )
        };
        let missing = preflight(
            &mut socket,
            json!({"kind":"task_process","session_id":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","name":"FIXTURE"}),
        );
        assert_eq!(missing["status"], "failed");
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let before = read(
                &mut socket,
                "read_process_output",
                json!({"session_id":sid,"length":256}),
            );
            let page: Value = serde_json::from_str(before["text"].as_str().unwrap()).unwrap();
            if page["output"] == "before" {
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        let ready = preflight(&mut socket, target.clone());
        assert_eq!(ready["status"], "ready");
        assert!(ready.get("provider_principal").is_none());
        socket
            .send(Message::Text(
                json!({"kind":"secure_input","request_id":REQUEST,
            "target":target,"provider_principal":null,"secret":secret})
                .to_string()
                .into(),
            ))
            .unwrap();
        for kind in [
            "secure_input_ack",
            "secure_input_progress",
            "secure_input_result",
        ] {
            let wire = socket.read().unwrap().into_text().unwrap();
            assert!(!wire.contains(MARKER));
            let frame: Value = serde_json::from_str(&wire).unwrap();
            assert_eq!(frame["kind"], kind);
            assert_eq!(frame["request_id"], REQUEST);
            if kind == "secure_input_result" {
                assert_eq!(frame["status"], "succeeded");
                assert!(
                    frame.get("error_code").is_none(),
                    "success has no error code on the wire"
                );
            }
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let result = read(
                &mut socket,
                "read_process_output",
                json!({"session_id":sid,"length":256}),
            );
            assert!(!result.to_string().contains(MARKER));
            let page: Value = serde_json::from_str(result["text"].as_str().unwrap()).unwrap();
            assert_eq!(page["sensitive"], true);
            assert_eq!(
                page["output"],
                "[output suppressed after secure input was delivered]"
            );
            if page["state"] == "failed" {
                assert_eq!(page["exit_code"], 17);
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let result = read(
                &mut socket,
                "read_process_output",
                json!({"session_id":other_id,"length":256}),
            );
            let page: Value = serde_json::from_str(result["text"].as_str().unwrap()).unwrap();
            if page["state"] == "completed" && page["output"] == "unrelated" {
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        let unavailable = preflight(&mut socket, target);
        assert_eq!(unavailable["status"], "failed");
        server_stop.store(true, Ordering::Release);
    });
    let registry = managed();
    let result = run_native_managed_session(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        registry,
        &stop,
        HeartbeatTiming::default(),
    );
    server.join().unwrap();
    assert!(result.is_ok(), "{result:?}");
    let store = ReceiptStore::open(&receipt_dir).unwrap();
    assert!(store.get(REQUEST).unwrap().is_none());
    drop(store);
    for file in std::fs::read_dir(&receipt_dir).unwrap() {
        let file = file.unwrap();
        if file.file_type().unwrap().is_file() {
            let bytes = std::fs::read(file.path()).unwrap();
            assert!(!bytes.windows(MARKER.len()).any(|w| w == MARKER.as_bytes()));
        }
    }
}

// Exercise the native Darwin service entry, not the Node lifecycle manager.
// The shared session transport already supports a disposable IPv4 loopback
// fixture; no LaunchAgent, TLS policy, release channel or Owner grant is changed.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires disposable macOS runner and real C helper"]
fn darwin_service_binds_live_connection_evidence_to_native_generation() {
    use rca_native_agent::upgrade_control::{owner_gate, verify_online, UpgradeCommand};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Child, Command, Stdio};

    struct OwnedChild(Child);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            if !matches!(self.0.try_wait(), Ok(Some(_))) {
                let _ = self.0.kill();
            }
            let _ = self.0.wait();
        }
    }
    fn eventually(mut check: impl FnMut() -> bool, reason: &str) {
        let deadline = Instant::now() + Duration::from_secs(6);
        while !check() {
            assert!(Instant::now() < deadline, "{reason}");
            thread::sleep(Duration::from_millis(30));
        }
    }
    let root = tempfile::Builder::new()
        .prefix("rca-wss-")
        .tempdir_in("/tmp")
        .unwrap();
    let home = root.path().canonicalize().unwrap();
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
    let identity = home.join("i");
    fs::create_dir(&identity).unwrap();
    fs::set_permissions(&identity, fs::Permissions::from_mode(0o700)).unwrap();
    let key = identity.join("v2-identity.pem");
    let device = identity.join("v2-identity.pem.device-id");
    let marker = identity.join("macos-connection.json");
    let pem = common::test_pem();
    for (path, value) in [(&key, pem.clone()), (&device, format!("{DEVICE_ID}\n"))] {
        fs::write(path, value).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let helper = std::env::var("RCA_DARWIN_SUPERVISOR_BIN").expect("real Darwin C helper");
    let read_marker = || -> Option<Value> { serde_json::from_slice(&fs::read(&marker).ok()?).ok() };

    for (version, generation) in [
        ("v0.1.59", "11111111-1111-4111-8111-111111111111"),
        ("v0.1.60", "22222222-2222-4222-8222-222222222222"),
    ] {
        // Synthetic package metadata for version reporting; actual release
        // inventory and full native package validation remain separate gates.
        let package = home.join(version);
        let build = package.join("apps/remote-control-agent/.build");
        fs::create_dir_all(&build).unwrap();
        let bin = build.join("rca-standard-darwin-candidate");
        fs::copy(env!("CARGO_BIN_EXE_rca-standard-darwin-candidate"), &bin).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
        let supervisor = build.join("darwin-session-supervisor");
        fs::copy(&helper, &supervisor).unwrap();
        fs::set_permissions(&supervisor, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(
            package.join("bundle.json"),
            json!({"name":"remote-control-agent","version":version}).to_string(),
        )
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let mut child = OwnedChild(
            Command::new(&bin)
                .env_clear()
                .env("HOME", &home)
                .env("REMOTE_CONTROL_AGENT_KEY_PATH", &key)
                .args([
                    "--service",
                    "--endpoint",
                    &endpoint,
                    "--generation",
                    generation,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let pid = child.0.id();
        eventually(
            || matches!(verify_online(&key), Ok(false)),
            "service must refuse online evidence before signed handshake",
        );
        let mut socket = signed_socket(listener);
        let info = common::receive_device_info(&mut socket, true);
        assert_eq!(info["agent_version"], version);
        eventually(
            || {
                read_marker().is_some_and(|m| {
                    m["generation"] == generation
                        && m["version"] == version
                        && m["pid"] == pid
                        && m["state"] == "connected"
                }) && verify_online(&key).unwrap_or(false)
            },
            "native signed connection marker and live owner gate must agree",
        );
        assert_eq!(
            fs::metadata(&marker).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(owner_gate(&key, UpgradeCommand::Freeze).unwrap());
        assert!(owner_gate(&key, UpgradeCommand::VerifyFrozen).unwrap());
        assert!(owner_gate(&key, UpgradeCommand::Release).unwrap());
        assert!(!owner_gate(&key, UpgradeCommand::VerifyFrozen).unwrap());
        socket
            .close(Some(tungstenite::protocol::CloseFrame {
                code: tungstenite::protocol::frame::coding::CloseCode::Policy,
                reason: "disposable test".into(),
            }))
            .unwrap();
        drop(socket);
        eventually(
            || child.0.try_wait().unwrap().is_some(),
            "native service did not exit after policy close",
        );
        assert!(child.0.wait().unwrap().success());
        let disconnected = read_marker().expect("durable disconnect marker");
        assert_eq!(disconnected["generation"], generation);
        assert_eq!(disconnected["version"], version);
        assert_eq!(disconnected["pid"], pid);
        assert_eq!(disconnected["state"], "disconnected");
        assert!(!verify_online(&key).unwrap_or(false));
        assert_eq!(fs::read_to_string(&key).unwrap(), pem);
        assert_eq!(
            fs::read_to_string(&device).unwrap(),
            format!("{DEVICE_ID}\n")
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires disposable Linux runner and real native supervisor"]
fn signed_builtin_mcp_calls_settle_effect_receipts_and_page_native_results() {
    use rca_native_agent::builtin_mcp::{BuiltinMcp, BuiltinMcpLaunch, CHROME_DEVTOOLS};
    use rca_native_agent::native_file::{
        run_native_managed_session_with_builtin_mcp, BuiltinMcpRuntimeOptions,
    };
    const OTHER: BuiltinMcp = BuiltinMcp {
        id: "fixture_other",
        server_name: "other_server",
        npm_package: "fixture-only",
    };

    let root = tempfile::tempdir().unwrap();
    let receipt_dir = root.path().join("receipts");
    let fixture = root.path().join("fixture.py");
    std::fs::write(&fixture, r#"
import json,sys,time
count=0
for line in sys.stdin:
    m=json.loads(line)
    if 'id' not in m: continue
    method=m['method']
    if method=='initialize':
        result={'protocolVersion':'2025-11-25','capabilities':{'tools':{}},'serverInfo':{'name':sys.argv[1],'version':'fixture'}}
    elif method=='tools/list':
        result={'tools':[{'name':'take_screenshot','inputSchema':{'type':'object'}},{'name':'list_pages','inputSchema':{'type':'object'}},{'name':'rpc_error','inputSchema':{'type':'object'}}]}
    elif method=='tools/call':
        if m['params']['name']=='rpc_error':
            print(json.dumps({'jsonrpc':'2.0','id':m['id'],'error':{'code':-32603,'message':'fixture upstream error','data':{'cause':'fixture'}}}),flush=True)
            continue
        count+=1
        if m['params']['name']=='list_pages':
            from pathlib import Path
            Path(__file__).with_suffix('.dispatched').write_text('sent')
            time.sleep(30)
        time.sleep(1.2)
        result={'content':[{'type':'text','text':'中😀' * 20000},{'type':'image','mimeType':'image/png','data':'iVBORw0KGgo='}],'structuredContent':{'callCount':count,'server':sys.argv[1]}}
    else: raise RuntimeError(method)
    print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':result},ensure_ascii=False),flush=True)
"#).unwrap();
    let launch = |builtin: BuiltinMcp| BuiltinMcpLaunch::Fixture {
        builtin,
        command: format!(
            "exec python3 -u '{}' '{}'",
            fixture.display(),
            builtin.server_name
        ),
    };
    let launches = vec![launch(CHROME_DEVTOOLS), launch(OTHER)];
    let dispatched = fixture.with_extension("dispatched");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let registry = managed();
    let busy: Vec<_> = (0..10)
        .map(|_| registry.start("sleep 30").unwrap().session_id)
        .collect();
    let server_registry = Arc::clone(&registry);
    let server = thread::spawn(move || {
        use base64::Engine;
        let _stop_on_panic = StopOnPanic(Arc::clone(&server_stop));
        let mut socket = signed_socket(listener);
        common::receive_device_info(&mut socket, true);
        let wait = |socket: &mut WebSocket<TcpStream>, id: &str| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let result = reply(
                    socket,
                    operation(id, "get_operation_status", json!({"operation_id":id})),
                );
                let state = result["result"]["status"].as_str().unwrap();
                if !matches!(state, "running" | "admitted") {
                    return result["result"].clone();
                }
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(20));
            }
        };
        let payload = |socket: &mut WebSocket<TcpStream>, id: &str| {
            let mut result = Vec::new();
            loop {
                let frame = read(
                    socket,
                    "mcp_result",
                    json!({"operation_id":id,"offset":result.len()}),
                );
                assert_eq!(frame["status"], "completed");
                let page: Value = serde_json::from_str(frame["text"].as_str().unwrap()).unwrap();
                assert_eq!(page["status"], "available");
                assert_eq!(page["offset"], result.len());
                result.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(page["data"].as_str().unwrap())
                        .unwrap(),
                );
                assert_eq!(page["next_offset"], result.len());
                if page["eof"] == true {
                    break;
                }
            }
            serde_json::from_slice::<Value>(&result).unwrap()
        };
        assert_eq!(
            reply(
                &mut socket,
                operation("mcp-unlisted", "mcp_start", json!({"mcp_id":"not-curated"}))
            )["result"]["status"],
            "unavailable"
        );
        // Capacity rejection is known to precede OS launch. The same
        // receipt must not dispatch again, but a fresh intent can recover.
        let start_args = json!({"mcp_id":CHROME_DEVTOOLS.id});
        let blocked = reply(
            &mut socket,
            operation("mcp-capacity", "mcp_start", start_args.clone()),
        );
        assert_eq!(blocked["result"]["status"], "failed");
        assert_eq!(
            blocked["result"]["receipt"]["safe_result_summary"],
            "MCP launch rejected: session capacity exhausted."
        );
        assert!(server_registry.request_stop(&busy[0]));
        let deadline = Instant::now() + Duration::from_secs(5);
        while server_registry.get(&busy[0]).is_some_and(|s| {
            matches!(
                s.state,
                rca_native_agent::linux_managed::SessionState::Running
            )
        }) {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            reply(
                &mut socket,
                operation("mcp-capacity", "mcp_start", start_args)
            )["result"]["status"],
            "failed"
        );
        for id in &busy[1..] {
            assert!(server_registry.request_stop(id));
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while busy.iter().any(|id| {
            server_registry.get(id).is_some_and(|s| {
                matches!(
                    s.state,
                    rca_native_agent::linux_managed::SessionState::Running
                )
            })
        }) {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        let start = reply(
            &mut socket,
            operation(
                "mcp-start",
                "mcp_start",
                json!({"mcp_id":"chrome_devtools"}),
            ),
        );
        assert_eq!(start["result"]["status"], "running");
        let start = wait(&mut socket, "mcp-start");
        assert_eq!(start["status"], "completed");
        let catalog = payload(&mut socket, "mcp-start");
        let instance = catalog["instance_id"].as_str().unwrap();
        assert_eq!(catalog["tools"].as_array().unwrap().len(), 3);
        assert_eq!(catalog["mcp_id"], CHROME_DEVTOOLS.id);
        assert_eq!(catalog["serverInfo"]["name"], CHROME_DEVTOOLS.server_name);
        assert_eq!(
            reply(
                &mut socket,
                operation("other-start", "mcp_start", json!({"mcp_id":OTHER.id}))
            )["result"]["status"],
            "running"
        );
        assert_eq!(wait(&mut socket, "other-start")["status"], "completed");
        let other_catalog = payload(&mut socket, "other-start");
        let other_instance = other_catalog["instance_id"].as_str().unwrap();
        assert_ne!(other_instance, instance);
        assert_eq!(other_catalog["mcp_id"], OTHER.id);
        assert_eq!(other_catalog["serverInfo"]["name"], OTHER.server_name);
        assert_eq!(other_catalog["tools"], catalog["tools"]);
        assert_eq!(
            reply(
                &mut socket,
                operation("mcp-start", "mcp_start", json!({"mcp_id":OTHER.id}))
            )["result"]["status"],
            "conflict"
        );
        assert_eq!(
            reply(
                &mut socket,
                operation(
                    "wrong-instance",
                    "mcp_call",
                    json!({"mcp_id":OTHER.id,"instance_id":instance,"name":"take_screenshot","arguments":{}})
                )
            )["result"]["status"],
            "unavailable"
        );

        let args = json!({"mcp_id":"chrome_devtools","instance_id":instance,"name":"take_screenshot","arguments":{}});
        let first = reply(&mut socket, operation("mcp-call", "mcp_call", args.clone()));
        assert_eq!(first["result"]["status"], "running");
        // A slow browser call must not block the shared executor.
        let shell_start = Instant::now();
        assert_eq!(
            read(&mut socket, "list_sessions", json!({}))["status"],
            "completed"
        );
        assert!(shell_start.elapsed() < Duration::from_millis(900));
        assert_eq!(
            reply(&mut socket, operation("mcp-call", "mcp_call", args.clone()))["result"]["status"],
            "running"
        );
        assert_eq!(wait(&mut socket, "mcp-call")["status"], "completed");
        let result = payload(&mut socket, "mcp-call");
        assert_eq!(result["structuredContent"]["callCount"], 1);
        assert_eq!(result["content"][0]["text"], "中😀".repeat(20000));
        assert_eq!(result["content"][1]["type"], "image");
        assert_eq!(
            reply(&mut socket, operation("mcp-call", "mcp_call", args))["result"]["status"],
            "completed"
        );
        assert_eq!(
            reply(
                &mut socket,
                operation(
                    "mcp-call",
                    "mcp_call",
                    json!({"mcp_id":"chrome_devtools","instance_id":instance,"name":"list_pages","arguments":{}})
                )
            )["result"]["status"],
            "conflict"
        );
        assert_eq!(payload(&mut socket, "mcp-call"), result);
        assert_eq!(
            result["structuredContent"]["server"],
            CHROME_DEVTOOLS.server_name
        );
        let other_args = json!({"mcp_id":OTHER.id,"instance_id":other_instance,"name":"take_screenshot","arguments":{}});
        assert_eq!(
            reply(
                &mut socket,
                operation("mcp-call", "mcp_call", other_args.clone())
            )["result"]["status"],
            "conflict"
        );
        assert_eq!(
            reply(&mut socket, operation("other-call", "mcp_call", other_args))["result"]["status"],
            "running"
        );
        assert_eq!(wait(&mut socket, "other-call")["status"], "completed");
        let other_result = payload(&mut socket, "other-call");
        assert_eq!(other_result["structuredContent"]["callCount"], 1);
        assert_eq!(
            other_result["structuredContent"]["server"],
            OTHER.server_name
        );
        assert_eq!(other_result["content"], result["content"]);
        assert_eq!(payload(&mut socket, "mcp-call"), result);

        let rejected = reply(
            &mut socket,
            operation(
                "mcp-missing-tool",
                "mcp_call",
                json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":instance,"name":"not_listed","arguments":{}}),
            ),
        );
        assert_eq!(rejected["result"]["status"], "running");
        let rejected = wait(&mut socket, "mcp-missing-tool");
        assert_eq!(rejected["status"], "failed");
        assert_eq!(
            rejected["receipt"]["safe_result_summary"],
            "Tool not in current MCP catalog."
        );
        let rpc_args = json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":instance,"name":"rpc_error","arguments":{}});
        assert_eq!(
            reply(
                &mut socket,
                operation("mcp-rpc-error", "mcp_call", rpc_args.clone())
            )["result"]["status"],
            "running"
        );
        let rpc = wait(&mut socket, "mcp-rpc-error");
        assert_eq!(rpc["status"], "unknown");
        assert_eq!(
            rpc["receipt"]["safe_result_summary"],
            "Upstream MCP returned a JSON-RPC error; effect unconfirmed."
        );
        assert_eq!(
            payload(&mut socket, "mcp-rpc-error"),
            json!({"rpc_error":{"code":-32603,"message":"fixture upstream error","data":{"cause":"fixture"}}})
        );
        assert_eq!(
            reply(
                &mut socket,
                operation("mcp-rpc-error", "mcp_call", rpc_args)
            )["result"]["status"],
            "unknown"
        );
        let refresh = reply(
            &mut socket,
            operation(
                "mcp-refresh",
                "mcp_start",
                json!({"mcp_id":"chrome_devtools"}),
            ),
        );
        assert_eq!(refresh["result"]["status"], "running");
        assert_eq!(wait(&mut socket, "mcp-refresh")["status"], "completed");
        assert_eq!(payload(&mut socket, "mcp-refresh"), catalog);

        let next = reply(
            &mut socket,
            operation(
                "mcp-interrupted",
                "mcp_call",
                json!({"mcp_id":"chrome_devtools","instance_id":instance,"name":"list_pages","arguments":{}}),
            ),
        );
        assert_eq!(next["result"]["status"], "running");
        let deadline = Instant::now() + Duration::from_secs(3);
        while !dispatched.exists() {
            assert!(Instant::now() < deadline, "upstream call not dispatched");
            thread::sleep(Duration::from_millis(10));
        }
        let revoke = reply(
            &mut socket,
            json!({"kind":"revoke_cleanup","request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"})
                .to_string(),
        );
        assert_eq!(revoke["status"], "confirmed");
    });
    let agent = run_native_managed_session_with_builtin_mcp(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        registry,
        &stop,
        BuiltinMcpRuntimeOptions {
            timing: HeartbeatTiming::default(),
            launches,
        },
    );
    server.join().unwrap();
    assert!(
        matches!(agent, Err(NativeFileError::Session(SessionError::Policy))),
        "{agent:?}"
    );
    let receipts = ReceiptStore::open(&receipt_dir).unwrap();
    assert_eq!(
        receipts.get("mcp-call").unwrap().unwrap().state,
        "completed"
    );
    assert_eq!(
        receipts.get("mcp-interrupted").unwrap().unwrap().state,
        "unknown"
    );
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn secure_input_request_congestion_reconnects_without_stopping_transport() {
    use rca_native_agent::session::{
        maintain_native_managed_transport, ExecutionRequest, ManagedTransportConfig,
        SecureInputRequest,
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let (requests_tx, requests_rx) = std::sync::mpsc::sync_channel::<ExecutionRequest>(1);
    let (secure_tx, secure_rx) = std::sync::mpsc::sync_channel::<SecureInputRequest>(1);
    let server = thread::spawn(move || {
        let _stop = StopOnPanic(server_stop);
        let mut first = signed_socket(listener.try_clone().unwrap());
        common::receive_device_info(&mut first, true);
        let prepare = json!({"kind":"secure_input_prepare","preflight_id":"dededede-dede-4ede-8ede-dededededede",
            "target":{"kind":"task_process","session_id":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","name":"FIXTURE"}}).to_string();
        first.send(Message::Text(prepare.clone().into())).unwrap();
        first.send(Message::Text(prepare.into())).unwrap();
        let mut second = signed_socket(listener);
        common::receive_device_info(&mut second, true);
        drop(first);
        assert!(secure_rx.try_recv().is_ok());
        assert!(secure_rx.try_recv().is_err(), "overflow must not be queued");
        let frame = json!({"kind":"read","request_id":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            "tool":"get_file_info","arguments":{"path":"/tmp"}})
        .to_string();
        second.send(Message::Text(frame.clone().into())).unwrap();
        let fresh = requests_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(fresh.frame_if_active(), Some(frame.as_str()));
        second
            .close(Some(tungstenite::protocol::CloseFrame {
                code: tungstenite::protocol::frame::coding::CloseCode::Policy,
                reason: "revoked".into(),
            }))
            .unwrap();
    });
    let (_answers_tx, mut answers_rx) = tokio::sync::mpsc::channel(4);
    let result = maintain_native_managed_transport(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &stop,
        &requests_tx,
        &mut answers_rx,
        ManagedTransportConfig {
            builtin_mcp: false,
            shared_browser_mcp: false,
            receipt_health: Arc::new(AtomicBool::new(true)),
            timing: HeartbeatTiming::default(),
            managed: managed(),
            secure_input: secure_tx,
            on_connected: None,
            on_disconnected: None,
            on_diagnostic: None,
        },
    );
    assert!(matches!(result, Err(SessionError::Policy)), "{result:?}");
    server.join().unwrap();
}
