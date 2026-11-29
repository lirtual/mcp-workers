//! Signed rc-v2 Unix loopback: one SQLite owner, OS-owned command,
//! no-replay operation receipts, and truthful Owner cleanup acknowledgements.
#![cfg(target_os = "linux")]
mod common;

use rca_native_agent::builtin_mcp::{BuiltinMcpLaunch, CHROME_DEVTOOLS};
#[cfg(target_os = "macos")]
use rca_native_agent::darwin_managed::DarwinManagedSessions as ManagedSessions;
#[cfg(target_os = "linux")]
use rca_native_agent::linux_managed::LinuxManagedSessions as ManagedSessions;
use rca_native_agent::native_file::{
    run_native_managed_session_with_builtin_mcp, BuiltinMcpRuntimeOptions, NativeFileError,
};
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
            Duration::from_secs(180),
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
#[ignore = "requires isolated Linux runner, official npm access, Chrome and native supervisor"]
fn signed_installed_mcp_requires_owner_and_calls_official_server() {
    use base64::Engine;
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let identity = root.path().canonicalize().unwrap();
    std::fs::set_permissions(&identity, std::fs::Permissions::from_mode(0o700)).unwrap();
    let receipt_dir = identity.join("receipts");
    let server_identity = identity.clone();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || {
        let _guard = StopOnPanic(server_stop);
        let mut socket = signed_socket(listener);
        common::receive_device_info(&mut socket, true);
        let wait = |socket: &mut WebSocket<TcpStream>, id: &str| {
            let deadline = Instant::now() + Duration::from_secs(180);
            loop {
                let r = reply(
                    socket,
                    operation(id, "get_operation_status", json!({"operation_id":id})),
                );
                if !matches!(
                    r["result"]["status"].as_str().unwrap(),
                    "running" | "admitted"
                ) {
                    return r["result"].clone();
                }
                assert!(Instant::now() < deadline, "{id}: {r}");
                thread::sleep(Duration::from_millis(100));
            }
        };
        let payload = |socket: &mut WebSocket<TcpStream>, id: &str| {
            let mut bytes = Vec::new();
            loop {
                let frame = read(
                    socket,
                    "mcp_result",
                    json!({"operation_id":id,"offset":bytes.len()}),
                );
                assert_eq!(frame["status"], "completed", "{frame}");
                let page: Value = serde_json::from_str(frame["text"].as_str().unwrap()).unwrap();
                assert_eq!(page["status"], "available");
                bytes.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(page["data"].as_str().unwrap())
                        .unwrap(),
                );
                assert_eq!(page["next_offset"], bytes.len());
                if page["eof"] == true {
                    break;
                }
            }
            serde_json::from_slice::<Value>(&bytes).unwrap()
        };
        let args = json!({"mcp_id":CHROME_DEVTOOLS.id});
        let denied = reply(&mut socket, operation("denied", "mcp_start", args.clone()));
        let denied = if denied["result"]["status"] == "running" {
            wait(&mut socket, "denied")
        } else {
            denied["result"].clone()
        };
        assert_eq!(denied["status"], "failed", "{denied}");
        assert!(!server_identity.join("builtin-mcp").exists());
        // Test-only fixture for the attended local Owner decision.
        let base = server_identity.join("builtin-mcp");
        let dir = base.join(CHROME_DEVTOOLS.id);
        for path in [&base, &dir] {
            std::fs::create_dir(path).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let consent = dir.join("owner.json");
        std::fs::write(&consent,json!({"device_id":DEVICE_ID,"mcp_id":CHROME_DEVTOOLS.id,"package":CHROME_DEVTOOLS.npm_package}).to_string()).unwrap();
        std::fs::set_permissions(consent, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            reply(&mut socket, operation("denied", "mcp_start", args.clone()))["result"]["status"],
            "failed"
        );
        assert_eq!(
            reply(&mut socket, operation("install", "mcp_start", args))["result"]["status"],
            "running"
        );
        assert_eq!(
            read(&mut socket, "list_sessions", json!({}))["status"],
            "completed"
        );
        let installed = wait(&mut socket, "install");
        assert_eq!(installed["status"], "completed", "{installed}");
        let catalog = payload(&mut socket, "install");
        assert_eq!(catalog["serverInfo"]["name"], CHROME_DEVTOOLS.server_name);
        assert!(catalog["installation"]["version"].is_string(), "{catalog}");
        assert!(catalog["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "list_pages"));
        let call = json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":catalog["instance_id"],"name":"list_pages","arguments":{}});
        assert_eq!(
            reply(&mut socket, operation("call", "mcp_call", call.clone()))["result"]["status"],
            "running"
        );
        assert_eq!(wait(&mut socket, "call")["status"], "completed");
        assert!(payload(&mut socket, "call")
            .to_string()
            .contains("about:blank"));
        assert_eq!(
            reply(&mut socket, operation("call", "mcp_call", call))["result"]["status"],
            "completed"
        );
        assert_eq!(reply(&mut socket,json!({"kind":"revoke_cleanup","request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"}).to_string())["status"],"confirmed");
    });
    let agent = run_native_managed_session_with_builtin_mcp(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &receipt_dir,
        managed(),
        &stop,
        BuiltinMcpRuntimeOptions {
            timing: HeartbeatTiming::default(),
            launches: vec![BuiltinMcpLaunch::Installed {
                builtin: CHROME_DEVTOOLS,
                identity_parent: identity,
                device_id: DEVICE_ID.into(),
            }],
        },
    );
    server.join().unwrap();
    assert!(
        matches!(agent, Err(NativeFileError::Session(SessionError::Policy))),
        "{agent:?}"
    );
    let receipts = ReceiptStore::open(&receipt_dir).unwrap();
    assert_eq!(receipts.get("call").unwrap().unwrap().state, "completed");
}
