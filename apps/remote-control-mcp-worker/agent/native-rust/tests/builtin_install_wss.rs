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
fn signed_socket(listener: TcpListener, ubuntu_session: bool) -> WebSocket<TcpStream> {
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
        if ubuntu_session {
            resp.headers_mut()
                .insert("x-rca-wire", "bounded".parse().unwrap());
            resp.headers_mut()
                .insert("x-rca-managed-browser", "1".parse().unwrap());
            resp.headers_mut()
                .insert("x-rca-builtin-mcp", "curated-unattended".parse().unwrap());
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
#[ignore = "requires isolated Linux runner, official npm access, Chrome and native supervisor"]
fn signed_installed_mcp_starts_on_demand_and_calls_official_server() {
    installed_mcp_fixture(false);
}

#[test]
#[ignore = "requires isolated Linux runner, official npm access, Chrome and native supervisor"]
fn signed_ubuntu_session_installed_mcp_preserves_idle_control() {
    installed_mcp_fixture(true);
}

fn installed_mcp_fixture(ubuntu_session: bool) {
    use base64::Engine;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    let root = tempfile::tempdir().unwrap();
    let identity = root.path().canonicalize().unwrap();
    std::fs::set_permissions(&identity, std::fs::Permissions::from_mode(0o700)).unwrap();
    let receipt_dir = identity.join("receipts");
    if ubuntu_session {
        let root = identity.join("browser-data");
        let profile = root.join("browser-profile");
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .unwrap();
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&profile)
            .unwrap();
        // A restored, nonempty Profile must carry its actual Chrome version.
        // Use the disposable runner's installed browser, not a made-up marker.
        let output = std::process::Command::new("/usr/bin/google-chrome")
            .arg("--version")
            .output()
            .unwrap();
        assert!(output.status.success());
        let version = std::str::from_utf8(&output.stdout)
            .unwrap()
            .strip_prefix("Google Chrome ")
            .unwrap()
            .trim();
        std::fs::write(profile.join("Last Version"), version).unwrap();
        std::fs::write(profile.join("restored-fixture"), b"from-prior-run").unwrap();
    }
    let server_identity = identity.clone();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    // A fixed, disposable local origin. Its response never restores browser
    // state, so the post-restart assertion exercises Chrome persistence itself.
    let page_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    page_listener.set_nonblocking(true).unwrap();
    let page_url = format!("http://{}/", page_listener.local_addr().unwrap());
    let page_stop = Arc::clone(&stop);
    let page_server = thread::spawn(move || {
        while !page_stop.load(Ordering::Acquire) {
            match page_listener.accept() {
                Ok((mut stream, _)) => {
                    stream
                        .set_read_timeout(Some(Duration::from_secs(2)))
                        .unwrap();
                    let mut request = String::new();
                    let mut reader = BufReader::new(&mut stream);
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                            break;
                        }
                        request.push_str(&line);
                    }
                    if request.starts_with("GET ") {
                        let body = "<!doctype html><title>RCA persistence test</title>";
                        let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(20))
                }
                Err(e) => panic!("test page listener: {e}"),
            }
        }
    });
    let sessions = managed();
    let observed_sessions = Arc::clone(&sessions);
    let server = thread::spawn(move || {
        let _guard = StopOnPanic(server_stop);
        let mut socket = signed_socket(listener, ubuntu_session);
        let info = common::receive_device_info(&mut socket, true);
        assert!(info.get("browser_handoff_protocol").is_none());
        if ubuntu_session {
            socket.send(Message::Text("rc-v2:wire-ok".into())).unwrap();
        }
        let idle = |command: &str| {
            use std::os::unix::net::UnixStream;
            let mut stream = UnixStream::connect(server_identity.join("upgrade.sock")).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            writeln!(stream, "{command}").unwrap();
            let mut result = String::new();
            stream.read_to_string(&mut result).unwrap();
            result
        };
        if ubuntu_session {
            let state: Value = serde_json::from_str(&idle("idle-status")).unwrap();
            assert_eq!(state["state"], "idle");
            assert!(state["last_activity_ms"].is_null());
            assert_eq!(idle("idle-freeze"), "ready\n");
            assert_eq!(
                reply(
                    &mut socket,
                    operation(
                        "frozen-official-mcp",
                        "mcp_start",
                        json!({"mcp_id": CHROME_DEVTOOLS.id})
                    )
                )["result"]["status"],
                "unavailable"
            );
            assert_eq!(idle("release"), "released\n");
        }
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
        for mode in [
            "default",
            "existing",
            "isolated",
            "existing-system-default",
            "unreviewed",
        ] {
            let invalid = reply(
                &mut socket,
                operation(
                    &format!("invalid-mode-{mode}"),
                    "mcp_start",
                    json!({"mcp_id":CHROME_DEVTOOLS.id,"mode":mode}),
                ),
            );
            assert_eq!(invalid["result"]["status"], "unsupported_mode");
            assert_eq!(invalid["result"]["not_dispatched"], true);
        }
        assert!(!server_identity.join("builtin-mcp").exists());
        let dir = server_identity.join("builtin-mcp").join(CHROME_DEVTOOLS.id);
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
        if ubuntu_session {
            let state: Value = serde_json::from_str(&idle("idle-status")).unwrap();
            assert_eq!(state["state"], "busy");
            assert!(state["last_activity_ms"].as_u64().unwrap() > 0);
            assert_eq!(idle("idle-freeze"), "busy\n");
        }
        let catalog = payload(&mut socket, "install");
        assert_eq!(catalog["serverInfo"]["name"], CHROME_DEVTOOLS.server_name);
        assert!(catalog.get("mode").is_none());
        assert!(catalog.get("supported_modes").is_none());
        assert!(catalog["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "install_pwa"));
        for name in ["list_extensions", "configure_webauthn"] {
            assert!(
                catalog["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|t| t["name"] == name),
                "missing stable category tool {name}"
            );
        }
        let managed_args = json!({"mcp_id":CHROME_DEVTOOLS.id});
        let conflict = reply(
            &mut socket,
            operation(
                "mode-switch",
                "mcp_start",
                json!({"mcp_id":CHROME_DEVTOOLS.id,"mode":"isolated"}),
            ),
        );
        assert_eq!(conflict["result"]["status"], "unsupported_mode");
        assert_eq!(conflict["result"]["not_dispatched"], true);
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

        let browser_call = |socket: &mut WebSocket<TcpStream>,
                            id: &str,
                            instance: &Value,
                            name: &str,
                            arguments: Value| {
            let accepted = reply(
                socket,
                operation(
                    id,
                    "mcp_call",
                    json!({
                        "mcp_id": CHROME_DEVTOOLS.id, "instance_id": instance, "name": name, "arguments": arguments
                    }),
                ),
            );
            assert_eq!(accepted["result"]["status"], "running", "{accepted}");
            let finished = wait(socket, id);
            let result = payload(socket, id);
            assert_eq!(finished["status"], "completed", "{finished}: {result}");
            assert_ne!(result["isError"], true, "{result}");
            result
        };
        let page_id = |result: &Value| {
            result["structuredContent"]["pages"]
                .as_array()
                .and_then(|pages| pages.iter().find(|page| page["url"] == page_url))
                .and_then(|page| page["id"].as_u64())
                .or_else(|| {
                    result["content"]
                        .as_array()?
                        .iter()
                        .filter_map(|item| item["text"].as_str())
                        .flat_map(str::lines)
                        .find_map(|line| {
                            let (id, description) = line.split_once(": ")?;
                            description
                                .contains(&page_url)
                                .then(|| id.parse::<u64>().ok())
                                .flatten()
                        })
                })
                .unwrap_or_else(|| panic!("local page ID missing: {result}"))
        };
        let opened = browser_call(
            &mut socket,
            "persist-navigate",
            &catalog["instance_id"],
            "new_page",
            json!({"url":page_url}),
        );
        let initial_page = page_id(&opened);
        let written = browser_call(
            &mut socket,
            "persist-write",
            &catalog["instance_id"],
            "evaluate_script",
            json!({
                "pageId":initial_page,"function":"() => { localStorage.setItem('rca_test','persistent-profile-1079'); return localStorage.getItem('rca_test'); }"
            }),
        );
        assert!(written.to_string().contains("persistent-profile-1079"));
        // Chrome persists Local Storage asynchronously; allow its normal commit
        // window before stopping the owned process, without assuming tab restore.
        thread::sleep(Duration::from_secs(8));

        // The actual Chrome launched in the managed profile, outside the package slot.
        let profile = if ubuntu_session {
            server_identity.join("browser-data").join("browser-profile")
        } else {
            dir.join("browser-profile")
        };
        assert!(profile.join("Local State").is_file());
        if ubuntu_session {
            assert_eq!(
                std::fs::read(profile.join("restored-fixture")).unwrap(),
                b"from-prior-run"
            );
            assert!(!dir.join("browser-profile").exists());
        }
        let marker = profile.join("test-retention-marker");
        std::fs::write(&marker, b"retained").unwrap();

        // Keep the verified package as the previous slot and inject an
        // server with an incompatible catalog in the current slot, after confirmed stop.
        let stopped = reply(
            &mut socket,
            operation(
                "stop-managed",
                "force_terminate",
                json!({"session_id":catalog["instance_id"]}),
            ),
        );
        let stopped = if stopped["result"]["status"] == "running" {
            wait(&mut socket, "stop-managed")
        } else {
            stopped["result"].clone()
        };
        assert_eq!(stopped["status"], "completed", "{stopped}");
        let active_path = dir.join("active.json");
        let mut record: Value =
            serde_json::from_slice(&std::fs::read(&active_path).unwrap()).unwrap();
        let current = record["current"]["directory"].as_str().unwrap().to_owned();
        let prior = format!("package-{}", "f".repeat(32));
        assert_ne!(current, prior);
        std::fs::rename(dir.join(&current), dir.join(&prior)).unwrap();
        record["previous"] = record["current"].clone();
        record["previous"]["directory"] = json!(prior);
        let base = dir.join(&current);
        let package = base.join("node_modules").join(CHROME_DEVTOOLS.npm_package);
        std::fs::create_dir_all(&package).unwrap();
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::create_dir(base.join("probe-home")).unwrap();
        std::fs::set_permissions(
            base.join("probe-home"),
            std::fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        let version = record["current"]["version"].clone();
        let integrity = record["current"]["integrity"].clone();
        std::fs::write(
            package.join("package.json"),
            json!({
                "name":CHROME_DEVTOOLS.npm_package,"version":version,
                "bin":{"chrome-devtools-mcp":"fake.cjs"}
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(base.join("package-lock.json"), json!({
            "packages":{(format!("node_modules/{}",CHROME_DEVTOOLS.npm_package)):{"version":version,"integrity":integrity}}
        }).to_string()).unwrap();
        std::fs::write(
            package.join("fake.cjs"),
            r#"
const rl = require('node:readline').createInterface({input:process.stdin});
rl.on('line', line => {
 const req=JSON.parse(line);
 if (req.method === 'initialize') console.log(JSON.stringify({
  jsonrpc:'2.0',id:req.id,result:{protocolVersion:req.params.protocolVersion,
  capabilities:{tools:{}},serverInfo:{name:'chrome_devtools',version:'1'}}
 }));
 if (req.method === 'tools/list') console.log(JSON.stringify({
  jsonrpc:'2.0',id:req.id,result:{tools:null}
 }));
});
"#,
        )
        .unwrap();
        std::fs::write(&active_path, record.to_string()).unwrap();
        // A transport failure during startup may recover the previous installation
        // once, without permanently marking the current package incompatible.
        let bad_entry = package.join("fake.cjs");
        let incompatible_script = std::fs::read(&bad_entry).unwrap();
        std::fs::write(&bad_entry, "process.exit(1);").unwrap();
        let transient = reply(
            &mut socket,
            operation("recover-transport", "mcp_start", managed_args.clone()),
        );
        assert_eq!(transient["result"]["status"], "running");
        let recovered_transport = wait(&mut socket, "recover-transport");
        assert_eq!(
            recovered_transport["status"], "completed",
            "{recovered_transport}"
        );
        let transport_catalog = payload(&mut socket, "recover-transport");
        assert!(transport_catalog["installation"]["fallback"].is_string());
        let after_transport: Value =
            serde_json::from_slice(&std::fs::read(&active_path).unwrap()).unwrap();
        assert_eq!(after_transport["current"]["incompatible"], false);
        let stopped = reply(
            &mut socket,
            operation(
                "stop-transport",
                "force_terminate",
                json!({"session_id":transport_catalog["instance_id"]}),
            ),
        );
        let stopped = if stopped["result"]["status"] == "running" {
            wait(&mut socket, "stop-transport")
        } else {
            stopped["result"].clone()
        };
        assert_eq!(stopped["status"], "completed");
        std::fs::write(&bad_entry, incompatible_script).unwrap();
        let recovery = reply(
            &mut socket,
            operation("recover-managed", "mcp_start", managed_args.clone()),
        );
        assert_eq!(recovery["result"]["status"], "running", "{recovery}");
        let recovered = wait(&mut socket, "recover-managed");
        assert_eq!(recovered["status"], "completed", "{recovered}");
        let new_catalog = payload(&mut socket, "recover-managed");
        assert!(new_catalog.get("mode").is_none());
        assert!(new_catalog.get("supported_modes").is_none());
        assert_eq!(
            new_catalog["serverInfo"]["name"],
            CHROME_DEVTOOLS.server_name
        );
        assert_ne!(new_catalog["instance_id"], catalog["instance_id"]);
        assert!(new_catalog["installation"]["fallback"].is_string());
        let refresh = reply(
            &mut socket,
            operation("refresh-recovered", "mcp_start", managed_args.clone()),
        );
        assert_eq!(refresh["result"]["status"], "running", "{refresh}");
        let refreshed = wait(&mut socket, "refresh-recovered");
        assert_eq!(refreshed["status"], "completed", "{refreshed}");
        let refreshed_catalog = payload(&mut socket, "refresh-recovered");
        assert_eq!(refreshed_catalog["instance_id"], new_catalog["instance_id"]);
        assert_eq!(refreshed_catalog["serverInfo"], new_catalog["serverInfo"]);
        assert_eq!(
            refreshed_catalog["installation"],
            new_catalog["installation"]
        );
        assert!(new_catalog["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "install_pwa"));
        let recovered_call = json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":new_catalog["instance_id"],"name":"list_pages","arguments":{}});
        assert_eq!(
            reply(
                &mut socket,
                operation("recovered-call", "mcp_call", recovered_call)
            )["result"]["status"],
            "running"
        );
        assert_eq!(wait(&mut socket, "recovered-call")["status"], "completed");
        assert!(payload(&mut socket, "recovered-call")
            .to_string()
            .contains("about:blank"));
        let reopened = browser_call(
            &mut socket,
            "persist-reopen",
            &new_catalog["instance_id"],
            "new_page",
            json!({"url":page_url}),
        );
        let restored_page = page_id(&reopened);
        let retained_state = browser_call(
            &mut socket,
            "persist-read",
            &new_catalog["instance_id"],
            "evaluate_script",
            json!({
                "pageId":restored_page,"function":"() => localStorage.getItem('rca_test')"
            }),
        );
        assert!(
            retained_state
                .to_string()
                .contains("persistent-profile-1079"),
            "{retained_state}"
        );
        assert_eq!(std::fs::read(&marker).unwrap(), b"retained");
        let updated: Value = serde_json::from_slice(&std::fs::read(&active_path).unwrap()).unwrap();
        assert_eq!(updated["current"]["incompatible"], true);
        assert_eq!(updated["previous"]["directory"], prior);
        assert_eq!(
            reply(
                &mut socket,
                operation("recover-managed", "mcp_start", managed_args)
            )["result"]["status"],
            "completed"
        );
        if ubuntu_session {
            let instance = new_catalog["instance_id"].as_str().unwrap();
            let close_marker = profile.with_extension("clean-close");
            assert!(!close_marker.exists());
            assert!(profile.join("DevToolsActivePort").is_file());
            assert_eq!(idle("snapshot-freeze"), "draining\n");
            let deadline = Instant::now() + Duration::from_secs(12);
            loop {
                let state = idle("snapshot-freeze");
                if state == "ready\n" {
                    break;
                }
                assert_eq!(state, "draining\n");
                assert!(Instant::now() < deadline, "snapshot drain did not settle");
                thread::sleep(Duration::from_millis(100));
            }
            assert_eq!(std::fs::read(&close_marker).unwrap(), b"closed\n");
            assert!(std::fs::symlink_metadata(profile.join("SingletonLock")).is_err());
            let state = observed_sessions.get(instance).unwrap();
            assert_eq!(
                state.cleanup,
                Some(rca_native_agent::linux_supervisor::CleanupState::Confirmed)
            );
            assert_eq!(
                reply(
                    &mut socket,
                    operation(
                        "frozen-after-close",
                        "mcp_start",
                        json!({"mcp_id": CHROME_DEVTOOLS.id})
                    )
                )["result"]["status"],
                "unavailable"
            );
            assert_eq!(idle("release"), "released\n");
            assert_eq!(
                reply(
                    &mut socket,
                    operation(
                        "restart-after-close",
                        "mcp_start",
                        json!({"mcp_id": CHROME_DEVTOOLS.id})
                    )
                )["result"]["status"],
                "running"
            );
            assert_eq!(
                wait(&mut socket, "restart-after-close")["status"],
                "completed"
            );
            assert!(!close_marker.exists());
            assert_eq!(reply(&mut socket,json!({"kind":"revoke_cleanup","request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"}).to_string())["status"],"confirmed");
            return;
        }
        // Owner-local disable stops only the curated instance, not RCA.
        let instance = new_catalog["instance_id"].as_str().unwrap();
        rca_native_agent::builtin_install::disable(&server_identity, DEVICE_ID, CHROME_DEVTOOLS.id)
            .unwrap();
        let disabled_call = json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":instance,"name":"list_pages","arguments":{}});
        assert_eq!(
            reply(
                &mut socket,
                operation("disabled-call", "mcp_call", disabled_call)
            )["result"]["status"],
            "unavailable"
        );
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            use rca_native_agent::linux_managed::SessionState;
            if observed_sessions
                .get(instance)
                .is_none_or(|s| matches!(s.state, SessionState::Completed | SessionState::Failed))
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "disabled MCP cleanup not confirmed"
            );
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(
            read(&mut socket, "list_sessions", json!({}))["status"],
            "completed"
        );
        assert_eq!(payload(&mut socket, "recover-managed"), new_catalog);
        assert!(dir.join(&prior).is_dir());
        let denied = reply(
            &mut socket,
            operation(
                "disabled-start",
                "mcp_start",
                json!({"mcp_id":CHROME_DEVTOOLS.id}),
            ),
        );
        let denied = if denied["result"]["status"] == "running" {
            wait(&mut socket, "disabled-start")
        } else {
            denied["result"].clone()
        };
        assert_eq!(denied["status"], "failed", "{denied}");
        // Explicit local re-enable uses the previous package, without prompting.
        rca_native_agent::builtin_install::enable(&server_identity, DEVICE_ID, CHROME_DEVTOOLS.id)
            .unwrap();
        assert_eq!(
            reply(
                &mut socket,
                operation(
                    "reenabled-start",
                    "mcp_start",
                    json!({"mcp_id":CHROME_DEVTOOLS.id})
                )
            )["result"]["status"],
            "running"
        );
        assert_eq!(wait(&mut socket, "reenabled-start")["status"], "completed");
        assert_ne!(
            payload(&mut socket, "reenabled-start")["instance_id"],
            instance
        );
        // Even if the Agent misses the brief disabled interval, a new grant
        // generation must invalidate the old running instance.
        let reenabled = payload(&mut socket, "reenabled-start");
        let old_instance = reenabled["instance_id"].as_str().unwrap();
        rca_native_agent::builtin_install::disable(&server_identity, DEVICE_ID, CHROME_DEVTOOLS.id)
            .unwrap();
        rca_native_agent::builtin_install::enable(&server_identity, DEVICE_ID, CHROME_DEVTOOLS.id)
            .unwrap();
        let stale_call = reply(
            &mut socket,
            operation(
                "stale-generation",
                "mcp_call",
                json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":old_instance,"name":"list_pages","arguments":{}}),
            ),
        );
        assert_eq!(stale_call["result"]["status"], "unavailable");
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            use rca_native_agent::linux_managed::SessionState;
            if observed_sessions
                .get(old_instance)
                .is_some_and(|s| matches!(s.state, SessionState::Completed | SessionState::Failed))
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "old generation cleanup not confirmed"
            );
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(reply(&mut socket,json!({"kind":"revoke_cleanup","request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"}).to_string())["status"],"confirmed");
    });
    let agent = if ubuntu_session {
        use rca_native_agent::native_file::run_native_session_with_idle;
        use rca_native_agent::session_enrollment::SessionPhysicalAttempt;
        let key = identity.join("identity.json");
        run_native_session_with_idle(
            &endpoint,
            &common::test_pem(),
            DEVICE_ID,
            &receipt_dir,
            sessions,
            &stop,
            (
                &key,
                SessionPhysicalAttempt {
                    attempt_id: "11111111-1111-4111-8111-111111111111".into(),
                    github_run_id: 123,
                    github_run_attempt: 1,
                    workflow_name: "ubuntu".into(),
                },
                true,
            ),
        )
    } else {
        run_native_managed_session_with_builtin_mcp(
            &endpoint,
            &common::test_pem(),
            DEVICE_ID,
            &receipt_dir,
            sessions,
            &stop,
            BuiltinMcpRuntimeOptions {
                timing: HeartbeatTiming::default(),
                launches: vec![BuiltinMcpLaunch::Installed {
                    builtin: CHROME_DEVTOOLS,
                    identity_parent: identity,
                    device_id: DEVICE_ID.into(),
                }],
            },
        )
    };
    let server_result = server.join();
    stop.store(true, Ordering::Release);
    page_server.join().unwrap();
    server_result.unwrap();
    assert!(
        matches!(agent, Err(NativeFileError::Session(SessionError::Policy))),
        "{agent:?}"
    );
    let receipts = ReceiptStore::open(&receipt_dir).unwrap();
    assert_eq!(receipts.get("call").unwrap().unwrap().state, "completed");
}

#[test]
#[ignore = "requires disposable Linux Runner, Docker, Chrome and native supervisor"]
fn signed_ubuntu_manual_access_recovers_after_abrupt_disconnect() {
    use rca_native_agent::native_file::run_native_session_with_idle;
    use rca_native_agent::session_enrollment::SessionPhysicalAttempt;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::os::unix::net::UnixStream;
    let root = tempfile::tempdir().unwrap();
    let runtime = root.path().canonicalize().unwrap();
    let identity = runtime.join("session-rca");
    let tools = identity.join("browser-gui-tools");
    for dir in [&identity, &tools] {
        std::fs::DirBuilder::new().mode(0o700).create(dir).unwrap();
    }
    let source = std::path::PathBuf::from(std::env::var("RCA_GUI_HELPER_DIR").unwrap());
    for name in [
        "ubuntu_browser_gui.py",
        "start-chrome.sh",
        "start-tunnel.sh",
        "tunnel-diagnostics.py",
    ] {
        std::fs::copy(source.join(name), tools.join(name)).unwrap();
        std::fs::set_permissions(tools.join(name), std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let named_helper = source.join("session_tunnel.py").is_file();
    assert!(named_helper, "fixed Named Tunnel helper is required");
    if named_helper {
        let file = tools.join("session_tunnel.py");
        std::fs::copy(source.join("session_tunnel.py"), &file).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        let credentials = runtime.join("session-tunnel-credentials");
        std::fs::create_dir(&credentials).unwrap();
        std::fs::set_permissions(&credentials, std::fs::Permissions::from_mode(0o700)).unwrap();
        for (name, value) in [
            ("origin", "https://ubuntu.sessions.example.invalid\n"),
            ("token", "fixture-connector-token\n"),
        ] {
            let path = credentials.join(name);
            std::fs::write(&path, value).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    }
    assert!(
        source.join("web_session_gate.py").is_file(),
        "fixed Ubuntu GUI gate helper is required"
    );
    if source.join("web_session_gate.py").is_file() {
        let gate = tools.join("web_session_gate.py");
        std::fs::copy(source.join("web_session_gate.py"), &gate).unwrap();
        std::fs::set_permissions(&gate, std::fs::Permissions::from_mode(0o600)).unwrap();
        let identity_file = tools.join("session-identity.json");
        let deadline = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 1200;
        std::fs::write(
            &identity_file,
            json!({
                "attempt_id": "11111111-1111-4111-8111-111111111111",
                "run_id": 123,
                "run_attempt": 1,
                "deadline": deadline
            })
            .to_string(),
        )
        .unwrap();
        std::fs::set_permissions(identity_file, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    // The real signed Agent transport and actual container are under test.
    // Only the external protected Tunnel provider is replaced by a local fixture.
    std::fs::write(
        tools.join("start-tunnel.sh"),
        r#"#!/bin/bash
set -eu
umask 077
printf 'https://ubuntu.sessions.example.invalid\n' > "$RUNNER_TEMP/session-tunnel-url"
exec sleep 600
"#,
    )
    .unwrap();
    std::fs::write(tools.join("owner-email"), "ci@example.com").unwrap();
    std::fs::set_permissions(
        tools.join("owner-email"),
        std::fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    rca_native_agent::builtin_install::enable(&identity, DEVICE_ID, CHROME_DEVTOOLS.id).unwrap();
    struct Cleanup(std::path::PathBuf, std::path::PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let status = std::process::Command::new("/usr/bin/python3")
                .arg(&self.0)
                .arg("stop")
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("RUNNER_TEMP", &self.1)
                .status();
            assert!(status.is_ok_and(|s| s.success()));
        }
    }
    let _cleanup = Cleanup(tools.join("ubuntu_browser_gui.py"), runtime);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server_identity = identity.clone();
    let sessions = managed();
    let observed = Arc::clone(&sessions);
    let server = thread::spawn(move || {
        let _guard = StopOnPanic(Arc::clone(&server_stop));
        let control = |command: &str| {
            let mut stream = UnixStream::connect(server_identity.join("upgrade.sock")).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            writeln!(stream, "{command}").unwrap();
            let mut result = String::new();
            stream.read_to_string(&mut result).unwrap();
            result
        };
        let mut first = signed_socket(listener.try_clone().unwrap(), true);
        common::receive_device_info(&mut first, true);
        first.send(Message::Text("rc-v2:wire-ok".into())).unwrap();
        assert_eq!(control("browser-open"), "starting\n");
        let end = Instant::now() + Duration::from_secs(120);
        loop {
            let status = control("browser-status");
            if status.starts_with("ready ") {
                break;
            }
            assert!(Instant::now() < end && status == "starting\n", "{status}");
            thread::sleep(Duration::from_millis(100));
        }
        assert!(observed
            .list()
            .iter()
            .any(|s| s.state == rca_native_agent::linux_managed::SessionState::Running));
        // Drop actual signed WebSocket without a close handshake. Do not
        // accept the next challenge until the old manual writer is closed.
        drop(first);
        let end = Instant::now() + Duration::from_secs(45);
        loop {
            let status = control("browser-status");
            if status == "closed\n" {
                break;
            }
            assert!(Instant::now() < end, "disconnect recovery: {status}");
            thread::sleep(Duration::from_millis(100));
        }
        assert!(server_identity
            .join("browser-data/browser-profile.clean-close")
            .exists());
        assert!(!server_identity.join("browser-gui").exists());
        assert_eq!(control("browser-open"), "unavailable\n");
        let mut second = signed_socket(listener, true);
        common::receive_device_info(&mut second, true);
        second.send(Message::Text("rc-v2:wire-ok".into())).unwrap();
        assert_eq!(
            read(&mut second, "list_sessions", json!({}))["status"],
            "completed"
        );
        assert_eq!(control("browser-open"), "starting\n");
        let end = Instant::now() + Duration::from_secs(120);
        loop {
            let status = control("browser-status");
            if status.starts_with("ready ") {
                break;
            }
            assert!(Instant::now() < end && status == "starting\n", "{status}");
            thread::sleep(Duration::from_millis(100));
        }
        // Permanent device revocation terminates the owned ingress group.
        // It must not claim all processes stopped while the detached
        // container's physical cleanup is still outstanding.
        let ack = reply(
            &mut second,
            json!({"kind":"revoke_cleanup",
            "request_id":"cccccccc-cccc-cccc-cccc-cccccccccccc"})
            .to_string(),
        );
        assert_eq!(
            ack["status"], "uncertain",
            "manual container is still fenced"
        );
        assert!(server_identity.join("browser-gui").exists());
        assert!(!server_identity
            .join("browser-data/browser-profile.clean-close")
            .exists());
        println!(
            "Actual signed WSS disconnect/reconnect and truthful permanent revoke cleanup: PASS"
        );
    });
    let result = run_native_session_with_idle(
        &endpoint,
        &common::test_pem(),
        DEVICE_ID,
        &identity.join("receipts"),
        sessions,
        &stop,
        (
            &identity.join("identity.json"),
            SessionPhysicalAttempt {
                attempt_id: "11111111-1111-4111-8111-111111111111".into(),
                github_run_id: 123,
                github_run_attempt: 1,
                workflow_name: "ubuntu".into(),
            },
            true,
        ),
    );
    server.join().unwrap();
    assert!(
        matches!(result, Err(NativeFileError::Session(SessionError::Policy))),
        "{result:?}"
    );
}
